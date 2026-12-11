import { Api, TelegramClient } from 'telegram';
import { CustomFile } from 'telegram/client/uploads.js';
import { returnBigInt } from 'telegram/Helpers.js';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { StringSession } from 'telegram/sessions/index.js';
import { logger } from '../util/log.js';
import type { PsdFileStore, PsdPartRef } from './types.js';

const log = logger('telegram');

/** 한 번에 받아 오는 크기 (텔레그램 최대 1MB, 512KB 면 메모리도 적게 씀) */
const REQUEST_BYTES = 512 * 1024;
/** 텔레그램 봇이 올릴 수 있는 파일 하나의 최대 크기는 2000MB — 여유를 두고 1900MB 씩 나눔 */
const MAX_PART_BYTES = 1900 * 1024 * 1024;

export interface TelegramStoreOptions {
  apiId: number;
  apiHash: string;
  botToken: string;
  /** 파일을 보관할 비공개 채널 ID (-100 으로 시작). 비우면 채널에 글이 올라올 때 ID 를 기록에 남김 */
  channelId?: string;
  /** 로그인 정보(세션)를 다시 쓰기 위해 DB 에 보관 */
  loadSession(): Promise<string | null>;
  saveSession(session: string): Promise<void>;
}

/**
 * PSD 파일을 텔레그램 비공개 채널에 보관.
 * 봇 계정으로 텔레그램(MTProto)에 직접 접속하므로 파일 하나에 2000MB 까지 올릴 수 있고, 크기 제한 없이 받을 수 있음.
 * 받는 사람은 텔레그램이 필요 없음: 이 서버가 꺼내서 사이트로 전달.
 */
export class TelegramPsdStore implements PsdFileStore {
  readonly kind = 'telegram' as const;
  readonly maxPartBytes = MAX_PART_BYTES;
  private client: TelegramClient | null = null;
  private peer: Api.TypeInputPeer | null = null;
  /** 메시지의 파일 정보 (파일 참조값은 시간이 지나면 만료돼서 잠깐만 보관) */
  private media = new Map<string, { media: Api.TypeMessageMedia; at: number }>();

  constructor(private readonly opts: TelegramStoreOptions) {}

  isAvailable(): boolean {
    return !!this.client?.connected && !!this.peer;
  }

  async start(): Promise<void> {
    const saved = await this.opts.loadSession().catch(() => null);
    const client = new TelegramClient(new StringSession(saved ?? ''), this.opts.apiId, this.opts.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
    });
    client.setLogLevel(LogLevel.ERROR);
    await client.start({ botAuthToken: this.opts.botToken });
    this.client = client;
    const session = client.session.save() as unknown as string;
    if (session && session !== saved) await this.opts.saveSession(session).catch((err) => log.warn('텔레그램 세션 저장 실패', err));
    const me = await client.getMe();
    log.info(`텔레그램 봇 접속: @${(me as Api.User).username ?? me.id}`);

    // 채널 ID 를 모르면, 봇이 들어가 있는 채널에 글이 올라올 때 그 채널 ID 를 기록에 남김
    client.addEventHandler((update: unknown) => {
      if (this.peer) return;
      if (update instanceof Api.UpdateNewChannelMessage && update.message instanceof Api.Message) {
        const peer = update.message.peerId;
        if (peer instanceof Api.PeerChannel) log.info(`텔레그램 채널에 새 글: 채널 ID -100${peer.channelId.toString()} — .env 의 TELEGRAM_CHANNEL_ID 에 넣어 주세요.`);
      }
    });

    if (!this.opts.channelId) {
      log.warn('TELEGRAM_CHANNEL_ID 가 없어 PSD 보관을 쓸 수 없어요. 봇을 관리자로 넣은 비공개 채널에 아무 글이나 올리면 채널 ID 가 기록에 나와요.');
      return;
    }
    try {
      this.peer = await client.getInputEntity(returnBigInt(this.opts.channelId));
      log.info(`PSD 보관 채널 연결: ${this.opts.channelId}`);
    } catch (err) {
      log.error(`텔레그램 채널 ${this.opts.channelId} 을(를) 찾지 못했어요. 봇이 그 채널의 관리자인지, ID 가 -100 으로 시작하는지 확인해 주세요.`, err);
    }
  }

  async stop(): Promise<void> {
    await this.client?.destroy().catch(() => undefined);
    this.client = null;
  }

  private ready(): { client: TelegramClient; peer: Api.TypeInputPeer } {
    if (!this.client || !this.peer) throw new Error('텔레그램 보관소에 연결돼 있지 않아요.');
    return { client: this.client, peer: this.peer };
  }

  async putPart(opts: { filePath: string; size: number; name: string }) {
    const { client, peer } = this.ready();
    const msg = await client.sendFile(peer, {
      file: new CustomFile(opts.name, opts.size, opts.filePath),
      forceDocument: true,
      caption: opts.name,
      workers: 4,
    });
    return { chatId: this.opts.channelId!, messageId: String(msg.id) };
  }

  private async mediaOf(messageId: string, fresh = false): Promise<Api.TypeMessageMedia> {
    const hit = this.media.get(messageId);
    if (!fresh && hit && Date.now() - hit.at < 20 * 60_000) return hit.media;
    const { client, peer } = this.ready();
    const [msg] = await client.getMessages(peer, { ids: [Number(messageId)] });
    if (!msg?.media) throw new Error(`텔레그램 메시지 ${messageId} 에 파일이 없어요 (지워졌을 수 있어요).`);
    if (this.media.size > 500) this.media.clear();
    this.media.set(messageId, { media: msg.media, at: Date.now() });
    return msg.media;
  }

  async *readPart(part: PsdPartRef, offset: number, length: number): AsyncIterable<Buffer> {
    const { client } = this.ready();
    let pos = offset;
    let left = length;
    let retried = false;
    while (left > 0) {
      const media = await this.mediaOf(part.messageId, retried);
      try {
        const iter = client.iterDownload({
          file: media,
          offset: returnBigInt(pos),
          requestSize: REQUEST_BYTES,
          limit: Math.ceil(left / REQUEST_BYTES) + 1,
        });
        for await (const chunk of iter) {
          if (!chunk.length) break;
          const piece = chunk.length > left ? chunk.subarray(0, left) : chunk;
          pos += piece.length;
          left -= piece.length;
          yield Buffer.from(piece);
          if (left <= 0) break;
        }
        if (left > 0) throw new Error(`텔레그램에서 파일이 덜 왔어요 (${left}바이트 모자람).`);
      } catch (err) {
        // 파일 참조값이 만료되면 메시지를 다시 읽어서 이어 받기 (한 번만)
        if (!retried && /FILE_REFERENCE/i.test(String((err as Error)?.message ?? err))) {
          retried = true;
          continue;
        }
        throw err;
      }
    }
  }

  async removePart(part: PsdPartRef): Promise<void> {
    const { client, peer } = this.ready();
    await client.deleteMessages(peer, [Number(part.messageId)], { revoke: true });
    this.media.delete(part.messageId);
  }
}
