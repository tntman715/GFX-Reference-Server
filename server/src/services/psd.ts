import crypto from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { PsdFileStore, PsdPartRef } from '../psd/types.js';
import { auditRepo } from '../repos/audit.js';
import { usersRepo } from '../repos/users.js';
import type { PreviewStorage } from '../storage/types.js';
import type { Actor, Creator, UserInfo } from '../types.js';
import { ForbiddenError, NotFoundError, UserError } from '../util/errors.js';
import { logger } from '../util/log.js';

const log = logger('psd');

/**
 * 공개 범위
 * - public: 로그인한 누구나 · members: 디스코드 서버 멤버 · roles: 고른 역할이 있는 멤버
 * - users: 제작자가 고른 사람만 · request: 고른 사람 + 신청해서 승인받은 사람 · private: 올린 사람만
 * 서버 관리자는 공개 범위와 관계없이 모두 받을 수 있음 (사이트에 그렇게 안내함)
 */
export const PSD_VISIBILITIES = ['public', 'members', 'roles', 'users', 'request', 'private'] as const;
export type PsdVisibility = (typeof PSD_VISIBILITIES)[number];
export function isPsdVisibility(v: unknown): v is PsdVisibility {
  return typeof v === 'string' && (PSD_VISIBILITIES as readonly string[]).includes(v);
}

export const PSD_LIMITS = {
  users: 100,
  roles: 20,
  note: 300,
  /** 사이트가 한 번에 보내는 조각 크기 */
  chunkBytes: 8 * 1024 * 1024,
  /** 동시에 올리는 중일 수 있는 파일 수 (서버 전체) */
  activeUploads: 3,
  /** 올리다 멈춘 파일을 지우기까지 */
  idleMs: 6 * 60 * 60_000,
};

/** 받을 수 있는 파일 (첫 몇 바이트로 진짜 그 형식인지 확인) */
const FORMATS: Record<string, { label: string; magic: (b: Buffer) => boolean }> = {
  '.psd': { label: 'PSD', magic: (b) => b.subarray(0, 4).toString('latin1') === '8BPS' },
  '.psb': { label: 'PSB', magic: (b) => b.subarray(0, 4).toString('latin1') === '8BPS' },
  '.zip': { label: 'ZIP', magic: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.7z': { label: '7Z', magic: (b) => b.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) },
  '.rar': { label: 'RAR', magic: (b) => b.subarray(0, 4).toString('latin1') === 'Rar!' },
};
export const PSD_EXTENSIONS = Object.keys(FORMATS);

export type PsdStatus = 'storing' | 'ready' | 'failed';
export type AccessStatus = 'granted' | 'pending' | 'denied';

/** PSD 가 붙은 곳: 레퍼런스 또는 에셋 */
export type PsdTargetType = 'ref' | 'resource';

export interface PsdTarget {
  type: PsdTargetType;
  id: number;
  title: string;
  creators: Creator[];
  uploaderId: string;
  previewKey: string | null;
  previewWidth: number | null;
  previewHeight: number | null;
}

export interface Psd {
  id: number;
  /** 붙은 레퍼런스 · 에셋의 제목 (지워졌으면 파일 이름) */
  title: string;
  target: PsdTarget | null;
  uploaderId: string;
  uploaderName: string | null;
  uploaderAvatar: string | null;
  fileName: string;
  fileSize: number;
  visibility: PsdVisibility;
  roleIds: string[];
  status: PsdStatus;
  statusError: string | null;
  downloads: number;
  createdAt: Date;
  updatedAt: Date;
}

/** 디스코드 서버에서 그 사람의 역할 (서버 멤버가 아니면 null) */
export interface PsdGuild {
  roleIds(userId: string): Promise<string[] | null>;
  /** 디스코드 서버에서 사람 정보 (지정한 사람 추가할 때 이름을 알아 두려고) */
  memberInfo?(userId: string): Promise<UserInfo | null>;
}

export interface PsdNotifier {
  /** 신청이 들어오면 올린 사람에게 DM (승인 / 거절 버튼) */
  psdAccessRequest?(psd: Psd, requester: UserInfo, note: string | null, siteUrl: string): Promise<void>;
  notifyUser?(userId: string, content: string): Promise<void>;
}

export interface PsdServiceOptions {
  guild: () => PsdGuild | null;
  notifier: () => PsdNotifier | null;
  siteUrl: (p: string) => string;
}

export type AccessReason =
  | 'admin'
  | 'owner'
  | 'public'
  | 'member'
  | 'role'
  | 'granted'
  | 'login'
  | 'not_ready'
  | 'members_only'
  | 'roles_only'
  | 'not_granted'
  | 'pending'
  | 'denied'
  | 'private';

export interface PsdAccess {
  canDownload: boolean;
  reason: AccessReason;
  /** 신청할 수 있는지 (공개 범위가 request 이고 아직 승인 전) */
  canRequest: boolean;
  canManage: boolean;
}

interface UploadSession {
  id: string;
  userId: string;
  target: { type: PsdTargetType; id: number };
  fileName: string;
  size: number;
  received: number;
  file: string;
  touchedAt: number;
}

export interface PsdAccessInput {
  visibility?: string | null;
  roleIds?: string[];
  userIds?: string[];
}

type Row = Record<string, any>;

const SELECT = `
  SELECT p.*, u.username AS uploader_username, u.display_name AS uploader_display_name, u.avatar_url AS uploader_avatar,
    r.title AS ref_title, r.creators AS ref_creators, r.uploader_id AS ref_uploader_id,
    r.preview_key AS ref_preview_key, r.preview_width AS ref_preview_width, r.preview_height AS ref_preview_height,
    s.title AS res_title, s.creators AS res_creators, s.uploader_id AS res_uploader_id,
    s.preview_key AS res_preview_key, s.preview_width AS res_preview_width, s.preview_height AS res_preview_height
  FROM psds p
  LEFT JOIN users u ON u.discord_id = p.uploader_id
  LEFT JOIN refs r ON r.id = p.ref_id
  LEFT JOIN resources s ON s.id = p.resource_id`;

function json<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function mapTarget(r: Row): PsdTarget | null {
  const pick = (type: PsdTargetType, id: unknown, p: 'ref' | 'res'): PsdTarget => ({
    type,
    id: Number(id),
    title: r[`${p}_title`] ?? '',
    creators: json(r[`${p}_creators`], []),
    uploaderId: r[`${p}_uploader_id`],
    previewKey: r[`${p}_preview_key`] ?? null,
    previewWidth: num(r[`${p}_preview_width`]),
    previewHeight: num(r[`${p}_preview_height`]),
  });
  if (r.ref_id !== null && r.ref_id !== undefined) return pick('ref', r.ref_id, 'ref');
  if (r.resource_id !== null && r.resource_id !== undefined) return pick('resource', r.resource_id, 'res');
  return null;
}

function mapRow(r: Row): Psd {
  const target = mapTarget(r);
  return {
    id: Number(r.id),
    title: target?.title || r.file_name,
    target,
    uploaderId: r.uploader_id,
    uploaderName: r.uploader_display_name ?? r.uploader_username ?? null,
    uploaderAvatar: r.uploader_avatar ?? null,
    fileName: r.file_name,
    fileSize: Number(r.file_size),
    visibility: r.visibility,
    roleIds: json(r.role_ids, []),
    status: r.status,
    statusError: r.status_error ?? null,
    downloads: Number(r.downloads ?? 0),
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
  };
}

function clean(v: string | null | undefined, max: number): string {
  return (v ?? '').replace(/[ \t]+/g, ' ').trim().slice(0, max);
}

const snowflake = (v: unknown): v is string => typeof v === 'string' && /^\d{15,22}$/.test(v);

export function fmtMb(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)}GB` : `${Math.round(bytes / 1024 / 1024)}MB`;
}

/**
 * PSD 공유. PSD 는 레퍼런스나 에셋에 붙음 (미리보기 · 제목은 그쪽 것을 씀)
 * 1) 사이트가 파일을 8MB 조각으로 나눠 보내면 서버의 임시 폴더에 이어 붙임
 * 2) 다 받으면 공개 범위를 저장하고, 뒤에서 텔레그램 채널에 (1900MB 씩 나눠) 올린 뒤 임시 파일을 지움
 * 3) 받을 때는 공개 범위를 확인하고, 텔레그램에서 꺼내 그대로 흘려 보냄 (서버에 쌓아 두지 않음)
 */
export class PsdService {
  private uploads = new Map<string, UploadSession>();
  private queue: Promise<void> = Promise.resolve();
  private storing = new Set<number>();
  private roleCache = new Map<string, { roles: string[] | null; at: number }>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Db,
    private readonly storage: PreviewStorage,
    private store: PsdFileStore | null,
    private readonly config: Config,
    private readonly opts: PsdServiceOptions,
  ) {}

  get enabled(): boolean {
    return !!this.store;
  }

  get available(): boolean {
    return !!this.store?.isAvailable();
  }

  get maxBytes(): number {
    return this.config.psd.maxBytes;
  }

  private requireStore(): PsdFileStore {
    if (!this.store) throw new UserError('PSD 공유가 아직 설정되지 않았어요.', { status: 503, code: 'psd_off' });
    if (!this.store.isAvailable()) throw new UserError('PSD 보관소(텔레그램)에 연결돼 있지 않아요. 잠시 후 다시 시도해 주세요.', { status: 503, code: 'psd_unavailable' });
    return this.store;
  }

  // ── 시작 / 정리 ─────────────────────────────────────────

  /** 텔레그램 연결, 남은 임시 파일 정리, 올리다 끊긴 파일 이어서 보관 */
  async start(): Promise<void> {
    await fs.mkdir(this.config.psd.tempDir, { recursive: true });
    // 사이트에서 올리던 중이던 조각 파일은 서버가 다시 켜지면 이어 갈 수 없음
    for (const name of await fs.readdir(this.config.psd.tempDir).catch(() => [] as string[])) {
      if (name.startsWith('up-') || /\.p\d+$/.test(name)) await fs.rm(path.join(this.config.psd.tempDir, name), { force: true });
    }
    if (this.store?.start) {
      await this.store.start().catch((err) => log.error('PSD 보관소(텔레그램) 연결 실패', err));
    }
    const rows = await this.db.query<{ id: number }>(`SELECT id FROM psds WHERE status = 'storing' ORDER BY id`);
    for (const r of rows) {
      const id = Number(r.id);
      if (await this.exists(this.tempFile(id))) this.enqueue(id);
      else await this.fail(id, '서버가 다시 켜지는 동안 올리던 파일이 사라졌어요. 다시 올려 주세요.');
    }
    await this.removeOrphans();
    this.sweeper = setInterval(() => void this.sweep(), 10 * 60_000);
    this.sweeper.unref();
  }

  async stop(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await this.store?.stop?.().catch(() => undefined);
  }

  /** 오래 멈춘 올리기와, 붙어 있던 레퍼런스 · 에셋이 지워진 PSD 를 지움 */
  async sweep(now = Date.now()): Promise<void> {
    await this.removeOrphans().catch((err) => log.warn('주인 잃은 PSD 정리 실패', err));
    for (const s of [...this.uploads.values()]) {
      if (now - s.touchedAt > PSD_LIMITS.idleMs) {
        this.uploads.delete(s.id);
        await fs.rm(s.file, { force: true });
      }
    }
  }

  private async exists(p: string): Promise<boolean> {
    return fs.stat(p).then(
      () => true,
      () => false,
    );
  }

  private tempFile(id: number): string {
    return path.join(this.config.psd.tempDir, `psd-${id}.bin`);
  }

  // ── 올리기 (조각으로) ───────────────────────────────────

  // ── 붙일 곳 (레퍼런스 · 에셋) ───────────────────────────

  async target(type: PsdTargetType, id: number): Promise<PsdTarget | null> {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const table = type === 'ref' ? 'refs' : 'resources';
    const rows = await this.db.query<Row>(
      `SELECT id, title, creators, uploader_id, preview_key, preview_width, preview_height${type === 'resource' ? ', kind' : ''} FROM ${table} WHERE id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r) return null;
    // 에셋 탭 자료에만 붙임 (플러그인 · 텍스처 팩은 PSD 가 아님)
    if (type === 'resource' && r.kind !== 'asset') return null;
    return {
      type,
      id: Number(r.id),
      title: r.title ?? '',
      creators: json(r.creators, []),
      uploaderId: r.uploader_id,
      previewKey: r.preview_key ?? null,
      previewWidth: num(r.preview_width),
      previewHeight: num(r.preview_height),
    };
  }

  /** 붙일 수 있는 사람: 그 레퍼런스 · 에셋을 올린 사람, 제작자로 연결된 사람, 관리자 */
  canAttach(target: PsdTarget, actor: Actor | null): boolean {
    if (!actor) return false;
    return actor.isAdmin || target.uploaderId === actor.id || target.creators.some((c) => c.id === actor.id);
  }

  async forTarget(type: PsdTargetType, id: number): Promise<Psd | null> {
    const rows = await this.db.query<Row>(`${SELECT} WHERE ${type === 'ref' ? 'p.ref_id' : 'p.resource_id'} = $1`, [id]);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  /**
   * PSD 를 여러 개 한꺼번에 붙일 때 고를 곳: 내가 올렸거나 제작자로 연결된 레퍼런스 · 에셋 중 아직 PSD 가 없는 것 (최근 것부터).
   * 관리자도 자기 것만 (다른 사람 것에는 그 화면에서 하나씩 붙임).
   */
  async attachTargets(actor: Actor, limit = 500) {
    const rows = await this.db.query<Row>(
      `SELECT * FROM (
         SELECT 'ref' AS type, r.id, r.title, r.preview_key, r.preview_width, r.preview_height, r.created_at, r.uploader_id, r.creators
         FROM refs r WHERE NOT EXISTS (SELECT 1 FROM psds p WHERE p.ref_id = r.id)
         UNION ALL
         SELECT 'resource' AS type, s.id, s.title, s.preview_key, s.preview_width, s.preview_height, s.created_at, s.uploader_id, s.creators
         FROM resources s WHERE s.kind = 'asset' AND NOT EXISTS (SELECT 1 FROM psds p WHERE p.resource_id = s.id)
       ) x
       WHERE x.uploader_id = $1 OR x.creators @> $2::jsonb
       ORDER BY x.created_at DESC
       LIMIT $3`,
      [actor.id, JSON.stringify([{ id: actor.id }]), limit],
    );
    return rows.map((r) => ({
      type: r.type as PsdTargetType,
      id: Number(r.id),
      title: r.title ?? '',
      path: r.type === 'ref' ? `#/ref/${r.id}` : `#/res/${r.id}`,
      preview: r.preview_key ? { url: this.imageUrl(r.preview_key), width: num(r.preview_width) ?? 16, height: num(r.preview_height) ?? 9 } : null,
    }));
  }

  private async attachable(type: PsdTargetType, id: number, actor: Actor): Promise<PsdTarget> {
    const target = await this.target(type, id);
    if (!target) throw new NotFoundError(type === 'ref' ? `레퍼런스 #${id} 을(를) 찾을 수 없어요.` : `에셋 #${id} 을(를) 찾을 수 없어요.`);
    if (!this.canAttach(target, actor)) throw new ForbiddenError('올린 사람, 제작자, 관리자만 PSD 를 붙일 수 있어요.');
    if (await this.forTarget(type, id)) throw new UserError('이미 PSD 가 붙어 있어요. 바꾸려면 먼저 지워 주세요.', { status: 409, code: 'has_psd' });
    return target;
  }

  // ── 올리기 (조각으로) ───────────────────────────────────

  async startUpload(
    user: UserInfo,
    actor: Actor,
    input: { fileName?: string; size?: number; refId?: number | null; resourceId?: number | null },
  ): Promise<{ id: string; chunkBytes: number }> {
    this.requireStore();
    const type: PsdTargetType | null = input.refId ? 'ref' : input.resourceId ? 'resource' : null;
    if (!type) throw new UserError('PSD 를 붙일 레퍼런스나 에셋을 골라 주세요.');
    const targetId = Number(type === 'ref' ? input.refId : input.resourceId);
    await this.attachable(type, targetId, actor);
    const fileName = path.basename(clean(input.fileName, 200));
    const ext = path.extname(fileName).toLowerCase();
    if (!fileName || !FORMATS[ext]) throw new UserError(`PSD · PSB 파일이나 압축 파일(zip · 7z · rar)만 올릴 수 있어요.`, { code: 'bad_type' });
    const size = Number(input.size);
    if (!Number.isSafeInteger(size) || size <= 0) throw new UserError('파일 크기를 알 수 없어요.');
    if (size > this.config.psd.maxBytes) {
      throw new UserError(`파일이 너무 커요. 최대 ${fmtMb(this.config.psd.maxBytes)} 까지 올릴 수 있어요.`, { status: 413, code: 'too_large' });
    }
    // 같은 사람이 올리던 것은 새로 올리면 취소
    for (const s of [...this.uploads.values()]) if (s.userId === user.id) await this.cancelUpload(user, s.id);
    if (this.uploads.size >= PSD_LIMITS.activeUploads) {
      throw new UserError('지금 다른 사람들이 PSD 를 올리는 중이에요. 잠시 후 다시 시도해 주세요.', { status: 429, code: 'busy' });
    }
    await fs.mkdir(this.config.psd.tempDir, { recursive: true });
    // 디스크가 모자라면 미리 거절 (텔레그램에 올리는 동안 잠깐 두 배까지 씀)
    const st = await fs.statfs(this.config.psd.tempDir).catch(() => null);
    if (st) {
      const free = Number(st.bavail) * Number(st.bsize);
      // 올리는 중인 것 + 다 받고 텔레그램 차례를 기다리는 것 (여러 개를 이어서 올릴 때 쌓일 수 있음)
      let pending = [...this.uploads.values()].reduce((a, s) => a + s.size, 0);
      for (const psdId of this.storing) pending += (await fs.stat(this.tempFile(psdId)).catch(() => null))?.size ?? 0;
      const need = size + Math.min(size, this.store!.maxPartBytes) + pending + 1024 ** 3;
      if (free < need) throw new UserError('서버에 잠시 둘 공간이 모자라요. 잠시 후 다시 시도해 주세요.', { status: 507, code: 'no_space' });
    }
    const id = crypto.randomBytes(12).toString('hex');
    const file = path.join(this.config.psd.tempDir, `up-${id}.bin`);
    await fs.writeFile(file, Buffer.alloc(0));
    this.uploads.set(id, { id, userId: user.id, target: { type, id: targetId }, fileName, size, received: 0, file, touchedAt: Date.now() });
    log.info(`PSD 올리기 시작: ${fileName} (${fmtMb(size)}) → ${type} #${targetId} by ${user.username}`);
    return { id, chunkBytes: PSD_LIMITS.chunkBytes };
  }

  private session(user: UserInfo, id: string): UploadSession {
    const s = this.uploads.get(id);
    if (!s || s.userId !== user.id) throw new NotFoundError('올리던 파일을 찾을 수 없어요. 처음부터 다시 올려 주세요.');
    return s;
  }

  /** 조각 이어 붙이기. 같은 조각을 다시 보내도 괜찮음 (끊겼다 다시 보낼 때) */
  async writeChunk(user: UserInfo, id: string, offset: number, data: Uint8Array): Promise<{ received: number; size: number }> {
    const s = this.session(user, id);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new UserError('잘못된 위치예요.');
    if (data.length > PSD_LIMITS.chunkBytes) throw new UserError('조각이 너무 커요.', { status: 413, code: 'too_large' });
    if (offset + data.length <= s.received) return { received: s.received, size: s.size };
    if (offset !== s.received) {
      throw new UserError(`${s.received} 바이트부터 보내 주세요.`, { status: 409, code: 'offset_mismatch' });
    }
    if (offset + data.length > s.size) throw new UserError('처음에 알려 준 파일 크기보다 커요.');
    if (offset === 0) {
      const ext = path.extname(s.fileName).toLowerCase();
      if (!FORMATS[ext].magic(Buffer.from(data.subarray(0, 8)))) {
        await this.cancelUpload(user, id);
        throw new UserError(`진짜 ${FORMATS[ext].label} 파일이 아닌 것 같아요. 파일을 확인해 주세요.`, { code: 'bad_type' });
      }
    }
    const fh = await fs.open(s.file, 'r+');
    try {
      await fh.write(data, 0, data.length, offset);
    } finally {
      await fh.close();
    }
    s.received = offset + data.length;
    s.touchedAt = Date.now();
    return { received: s.received, size: s.size };
  }

  async cancelUpload(user: UserInfo, id: string): Promise<void> {
    const s = this.uploads.get(id);
    if (!s || s.userId !== user.id) return;
    this.uploads.delete(id);
    await fs.rm(s.file, { force: true });
  }

  private cleanAccess(input: PsdAccessInput, current?: { visibility: PsdVisibility; roleIds: string[] }) {
    const visibility = input.visibility ?? current?.visibility ?? 'members';
    if (!isPsdVisibility(visibility)) throw new UserError('공개 범위를 골라 주세요.');
    const roleIds = [...new Set((input.roleIds ?? current?.roleIds ?? []).filter(snowflake))].slice(0, PSD_LIMITS.roles);
    if (visibility === 'roles' && !roleIds.length) throw new UserError('받을 수 있는 역할을 하나 이상 골라 주세요.');
    const userIds = [...new Set((input.userIds ?? []).filter(snowflake))];
    if (userIds.length > PSD_LIMITS.users) throw new UserError(`받을 사람은 최대 ${PSD_LIMITS.users}명까지 고를 수 있어요.`);
    return { visibility, roleIds, userIds };
  }

  /** 다 받은 뒤: 공개 범위를 저장하고 텔레그램에 올리기 시작 */
  async finishUpload(user: UserInfo, actor: Actor, id: string, input: PsdAccessInput): Promise<Psd> {
    this.requireStore();
    const s = this.session(user, id);
    if (s.received !== s.size) throw new UserError(`아직 다 받지 못했어요 (${fmtMb(s.received)} / ${fmtMb(s.size)}).`, { status: 409, code: 'incomplete' });
    const meta = this.cleanAccess(input);
    // 올리는 사이에 레퍼런스가 지워졌거나 다른 PSD 가 먼저 붙었을 수 있음
    await this.attachable(s.target.type, s.target.id, actor);
    let psdId: number;
    try {
      psdId = await this.db.tx(async (q) => {
        await usersRepo.upsert(q, user);
        const rows = await q.query<{ id: number }>(
          `INSERT INTO psds (ref_id, resource_id, uploader_id, file_name, file_size, visibility, role_ids)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING id`,
          [
            s.target.type === 'ref' ? s.target.id : null,
            s.target.type === 'resource' ? s.target.id : null,
            user.id,
            s.fileName,
            s.size,
            meta.visibility,
            JSON.stringify(meta.roleIds),
          ],
        );
        const newId = Number(rows[0].id);
        for (const uid of meta.userIds) {
          if (uid === user.id) continue;
          await q.query(`INSERT INTO psd_access (psd_id, user_id, status, decided_at) VALUES ($1, $2, 'granted', now())`, [newId, uid]);
        }
        return newId;
      });
    } catch (err) {
      // 동시에 두 사람이 같은 곳에 붙이면 하나만 됨
      if (String((err as Error)?.message).includes('unique')) {
        throw new UserError('이미 PSD 가 붙어 있어요. 바꾸려면 먼저 지워 주세요.', { status: 409, code: 'has_psd' });
      }
      throw err;
    }
    this.uploads.delete(id);
    await fs.rename(s.file, this.tempFile(psdId));
    await this.rememberUsers(meta.userIds);
    log.info(`PSD #${psdId} 등록: ${s.target.type} #${s.target.id} (${fmtMb(s.size)}, ${meta.visibility}) by ${user.username}`);
    this.enqueue(psdId);
    return (await this.get(psdId))!;
  }

  /** 지정한 사람 이름을 사이트에 보여 줄 수 있도록 디스코드에서 알아 둠 */
  private async rememberUsers(ids: string[]): Promise<void> {
    const guild = this.opts.guild();
    if (!guild?.memberInfo) return;
    for (const uid of ids) {
      const known = await this.db.query('SELECT 1 FROM users WHERE discord_id = $1', [uid]);
      if (known.length) continue;
      const info = await guild.memberInfo(uid).catch(() => null);
      if (info) await usersRepo.upsert(this.db, info).catch(() => undefined);
    }
  }

  // ── 텔레그램에 보관 (한 번에 하나씩) ─────────────────────

  private enqueue(id: number): void {
    if (this.storing.has(id)) return;
    this.storing.add(id);
    this.queue = this.queue
      .then(() => this.storeFile(id))
      .catch((err) => log.error(`PSD #${id} 보관 중 오류`, err))
      .finally(() => this.storing.delete(id));
  }

  /** 테스트용: 보관이 다 끝날 때까지 기다림 */
  async idle(): Promise<void> {
    while (this.storing.size) await this.queue;
  }

  private async storeFile(id: number): Promise<void> {
    const temp = this.tempFile(id);
    const psd = await this.get(id);
    if (!psd) {
      await fs.rm(temp, { force: true });
      return;
    }
    const stored: PsdPartRef[] = [];
    try {
      const store = this.store;
      if (!store) throw new Error('PSD 보관소가 꺼져 있어요.');
      // 텔레그램이 잠깐 끊겨 있으면 1분까지 기다림
      for (let i = 0; i < 12 && !store.isAvailable(); i++) await new Promise((r) => setTimeout(r, 5000));
      if (!store.isAvailable()) throw new Error('텔레그램에 연결돼 있지 않아요.');
      await this.db.query('DELETE FROM psd_parts WHERE psd_id = $1', [id]);
      const partBytes = store.maxPartBytes;
      const count = Math.max(1, Math.ceil(psd.fileSize / partBytes));
      for (let idx = 0; idx < count; idx++) {
        const start = idx * partBytes;
        const size = Math.min(partBytes, psd.fileSize - start);
        // 한 조각이면 파일 그대로, 여러 조각이면 그 부분만 잠깐 따로 떼어 냄
        const partFile = count === 1 ? temp : `${temp}.p${idx}`;
        if (count > 1) await pipeline(createReadStream(temp, { start, end: start + size - 1 }), createWriteStream(partFile));
        try {
          const name = `psd-${id}${count > 1 ? `.part${idx + 1}of${count}` : ''}${path.extname(psd.fileName).toLowerCase()}`;
          let ref: { chatId: string; messageId: string } | null = null;
          for (let attempt = 1; !ref; attempt++) {
            try {
              ref = await store.putPart({ filePath: partFile, size, name });
            } catch (err) {
              if (attempt >= 3) throw err;
              log.warn(`PSD #${id} 조각 ${idx + 1}/${count} 올리기 실패 — 다시 시도 (${attempt}/3)`, err);
              await new Promise((r) => setTimeout(r, 5000 * attempt));
            }
          }
          const part = { idx, size, chatId: ref.chatId, messageId: ref.messageId };
          stored.push(part);
          await this.db.query('INSERT INTO psd_parts (psd_id, idx, size, chat_id, message_id) VALUES ($1, $2, $3, $4, $5)', [id, idx, size, part.chatId, part.messageId]);
        } finally {
          if (count > 1) await fs.rm(partFile, { force: true });
        }
      }
      // 보관하는 사이에 지워졌으면 올린 조각도 치움
      const still = await this.db.query<{ id: number }>(`UPDATE psds SET status = 'ready', status_error = NULL, updated_at = now() WHERE id = $1 RETURNING id`, [id]);
      if (!still.length) {
        for (const p of stored) await this.store?.removePart(p).catch(() => undefined);
        return;
      }
      log.info(`PSD #${id} 보관 끝 (${count}조각)`);
      void this.notify(psd.uploaderId, `✅ PSD **#${id} · ${psd.title}** 이(가) 준비됐어요. 이제 받을 수 있어요.\n${this.siteUrl(psd)}`);
    } catch (err) {
      log.error(`PSD #${id} 보관 실패`, err);
      for (const p of stored) await this.store?.removePart(p).catch(() => undefined);
      await this.db.query('DELETE FROM psd_parts WHERE psd_id = $1', [id]).catch(() => undefined);
      await this.fail(id, '파일을 보관하지 못했어요. 다시 올려 주세요.');
      void this.notify(psd.uploaderId, `⚠️ PSD **#${id} · ${psd.title}** 을(를) 보관하지 못했어요. 사이트에서 지우고 다시 올려 주세요.\n${this.siteUrl(psd)}`);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  private async fail(id: number, message: string): Promise<void> {
    await this.db.query(`UPDATE psds SET status = 'failed', status_error = $2, updated_at = now() WHERE id = $1`, [id, message]);
  }

  private async notify(userId: string, content: string): Promise<void> {
    const n = this.opts.notifier();
    if (!n?.notifyUser) return;
    await n.notifyUser(userId, content).catch(() => undefined);
  }

  // ── 조회 ────────────────────────────────────────────────

  async get(id: number): Promise<Psd | null> {
    const rows = await this.db.query<Row>(`${SELECT} WHERE p.id = $1`, [id]);
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async require(id: number): Promise<Psd> {
    const p = await this.get(id);
    if (!p) throw new NotFoundError(`PSD #${id} 을(를) 찾을 수 없어요.`);
    return p;
  }

  /** 준비된 PSD + 내가 올리고 있는 PSD */
  async list(opts: { q?: string; viewerId?: string | null; uploaderId?: string; limit?: number; offset?: number }): Promise<{ items: Psd[]; total: number }> {
    const where: string[] = [];
    const values: unknown[] = [];
    const add = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };
    where.push('(p.ref_id IS NOT NULL OR p.resource_id IS NOT NULL)');
    where.push(opts.viewerId ? `(p.status = 'ready' OR p.uploader_id = ${add(opts.viewerId)})` : `p.status = 'ready'`);
    if (opts.uploaderId) where.push(`p.uploader_id = ${add(opts.uploaderId)}`);
    for (const word of (opts.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
      const like = add(`%${word.replace(/[\\%_]/g, (m) => '\\' + m)}%`);
      const idMatch = /^#?(\d{1,9})$/.exec(word);
      where.push(
        `(r.title ILIKE ${like} OR s.title ILIKE ${like} OR r.creators::text ILIKE ${like} OR s.creators::text ILIKE ${like} OR p.file_name ILIKE ${like} OR u.display_name ILIKE ${like} OR u.username ILIKE ${like}${idMatch ? ` OR p.ref_id = ${add(Number(idMatch[1]))}` : ''})`,
      );
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = Number(
      (await this.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM psds p LEFT JOIN users u ON u.discord_id = p.uploader_id LEFT JOIN refs r ON r.id = p.ref_id LEFT JOIN resources s ON s.id = p.resource_id ${whereSql}`, values))[0]?.n ?? 0,
    );
    if (!total) return { items: [], total };
    const limit = Math.min(Math.max(opts.limit ?? 24, 1), 60);
    const rows = await this.db.query<Row>(
      `${SELECT} ${whereSql} ORDER BY p.created_at DESC, p.id DESC LIMIT ${add(limit)} OFFSET ${add(Math.max(opts.offset ?? 0, 0))}`,
      values,
    );
    return { items: rows.map(mapRow), total };
  }

  // ── 공개 범위 ────────────────────────────────────────────

  private async rolesOf(userId: string): Promise<string[] | null> {
    const hit = this.roleCache.get(userId);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.roles;
    const guild = this.opts.guild();
    if (!guild) return null;
    const roles = await guild.roleIds(userId).catch(() => null);
    if (this.roleCache.size > 2000) this.roleCache.clear();
    this.roleCache.set(userId, { roles, at: Date.now() });
    return roles;
  }

  private async grantOf(psdId: number, userId: string): Promise<AccessStatus | null> {
    const rows = await this.db.query<{ status: AccessStatus }>('SELECT status FROM psd_access WHERE psd_id = $1 AND user_id = $2', [psdId, userId]);
    return rows[0]?.status ?? null;
  }

  /** 이 사람이 받을 수 있는지. viewer 가 null 이면 로그인 안 함 */
  async access(psd: Psd, viewer: Actor | null): Promise<PsdAccess> {
    const no = (reason: AccessReason, canRequest = false): PsdAccess => ({ canDownload: false, reason, canRequest, canManage: false });
    if (!viewer) return no('login');
    const canManage = viewer.isAdmin || viewer.id === psd.uploaderId;
    const yes = (reason: AccessReason): PsdAccess => ({ canDownload: psd.status === 'ready', reason: psd.status === 'ready' ? reason : 'not_ready', canRequest: false, canManage });
    if (viewer.id === psd.uploaderId) return yes('owner');
    if (viewer.isAdmin) return yes('admin');
    if (psd.status !== 'ready') return no('not_ready');
    switch (psd.visibility) {
      case 'public':
        return yes('public');
      case 'members':
        return (await this.rolesOf(viewer.id)) ? yes('member') : no('members_only');
      case 'roles': {
        const roles = await this.rolesOf(viewer.id);
        return roles?.some((r) => psd.roleIds.includes(r)) ? yes('role') : no('roles_only');
      }
      case 'users':
      case 'request': {
        const grant = await this.grantOf(psd.id, viewer.id);
        if (grant === 'granted') return yes('granted');
        if (grant === 'pending') return no('pending');
        if (grant === 'denied') return no('denied', psd.visibility === 'request');
        return no('not_granted', psd.visibility === 'request');
      }
      default:
        return no('private');
    }
  }

  // ── 받기 ────────────────────────────────────────────────

  private async parts(id: number): Promise<PsdPartRef[]> {
    const rows = await this.db.query<Row>('SELECT idx, size, chat_id, message_id FROM psd_parts WHERE psd_id = $1 ORDER BY idx', [id]);
    return rows.map((r) => ({ idx: Number(r.idx), size: Number(r.size), chatId: r.chat_id, messageId: String(r.message_id) }));
  }

  /**
   * 파일 내용 (start ~ end, 끝 포함). 이어받기(Range)도 됨.
   * 권한 확인은 부르는 쪽에서 access() 로 먼저 해야 함.
   */
  async open(psd: Psd, range?: { start: number; end: number }): Promise<{ start: number; end: number; total: number; body: AsyncIterable<Buffer> }> {
    const store = this.requireStore();
    if (psd.status !== 'ready') throw new UserError('아직 보관 중인 파일이에요. 잠시 후 다시 시도해 주세요.', { status: 409, code: 'not_ready' });
    const parts = await this.parts(psd.id);
    const total = parts.reduce((a, p) => a + p.size, 0);
    if (!parts.length || total !== psd.fileSize) throw new NotFoundError('파일 조각이 모자라요. 올린 사람에게 다시 올려 달라고 해 주세요.');
    const start = range?.start ?? 0;
    const end = range?.end ?? total - 1;
    if (start < 0 || end >= total || start > end) throw new UserError('잘못된 범위예요.', { status: 416, code: 'bad_range' });
    async function* body(): AsyncIterable<Buffer> {
      let base = 0;
      for (const p of parts) {
        const pStart = base;
        const pEnd = base + p.size - 1;
        base += p.size;
        if (pEnd < start || pStart > end) continue;
        const from = Math.max(start, pStart) - pStart;
        const to = Math.min(end, pEnd) - pStart;
        yield* store.readPart(p, from, to - from + 1);
      }
    }
    return { start, end, total, body: body() };
  }

  /** 받은 횟수 + 기록 (관리자와 올린 사람 본인은 남기지 않음, 같은 사람은 1시간에 한 번만) */
  async recordDownload(psd: Psd, viewer: Actor): Promise<void> {
    if (viewer.isAdmin || viewer.id === psd.uploaderId) return;
    const recent = await this.db.query(`SELECT 1 FROM psd_downloads WHERE psd_id = $1 AND user_id = $2 AND at > now() - interval '1 hour'`, [psd.id, viewer.id]);
    if (recent.length) return;
    await this.db.query('INSERT INTO psd_downloads (psd_id, user_id) VALUES ($1, $2)', [psd.id, viewer.id]);
    await this.db.query('UPDATE psds SET downloads = downloads + 1 WHERE id = $1', [psd.id]);
  }

  async downloadLog(psd: Psd, actor: Actor) {
    this.mustManage(psd, actor);
    const rows = await this.db.query<Row>(
      `SELECT d.user_id, d.at, u.username, u.display_name, u.avatar_url FROM psd_downloads d LEFT JOIN users u ON u.discord_id = d.user_id
       WHERE d.psd_id = $1 ORDER BY d.at DESC LIMIT 200`,
      [psd.id],
    );
    return rows.map((r) => ({ user: { id: r.user_id, name: r.display_name ?? r.username ?? null, avatarUrl: r.avatar_url ?? null }, at: new Date(r.at).toISOString() }));
  }

  // ── 신청 · 승인 ─────────────────────────────────────────

  private mustManage(psd: Psd, actor: Actor): void {
    if (!actor.isAdmin && actor.id !== psd.uploaderId) throw new ForbiddenError('올린 사람이나 관리자만 할 수 있어요.');
  }

  async requestAccess(psdId: number, user: UserInfo, note?: string | null): Promise<AccessStatus> {
    const psd = await this.require(psdId);
    if (psd.status !== 'ready') throw new UserError('아직 보관 중인 파일이에요.', { status: 409, code: 'not_ready' });
    if (psd.uploaderId === user.id) throw new UserError('직접 올린 파일이에요.');
    if (psd.visibility !== 'request') throw new UserError('이 PSD 는 신청을 받지 않아요.', { code: 'no_requests' });
    const rows = await this.db.query<Row>('SELECT status, decided_at FROM psd_access WHERE psd_id = $1 AND user_id = $2', [psd.id, user.id]);
    const cur = rows[0];
    if (cur?.status === 'granted') return 'granted';
    if (cur?.status === 'pending') return 'pending';
    if (cur?.status === 'denied' && cur.decided_at && Date.now() - new Date(cur.decided_at).getTime() < 24 * 60 * 60_000) {
      throw new UserError('거절된 신청은 하루 뒤에 다시 할 수 있어요.', { status: 429, code: 'denied_recently' });
    }
    const text = clean(note, PSD_LIMITS.note) || null;
    await usersRepo.upsert(this.db, user);
    await this.db.query(
      `INSERT INTO psd_access (psd_id, user_id, status, note) VALUES ($1, $2, 'pending', $3)
       ON CONFLICT (psd_id, user_id) DO UPDATE SET status = 'pending', note = EXCLUDED.note, created_at = now(), decided_at = NULL`,
      [psd.id, user.id, text],
    );
    log.info(`PSD #${psd.id} 받기 신청 by ${user.username}`);
    const n = this.opts.notifier();
    if (n?.psdAccessRequest) {
      await n.psdAccessRequest(psd, user, text, this.siteUrl(psd)).catch((err) => log.warn(`PSD #${psd.id} 신청 DM 실패`, err));
    }
    return 'pending';
  }

  /** 승인 / 거절 / 목록에서 빼기 (올린 사람 또는 관리자) */
  async decide(psdId: number, userId: string, action: 'grant' | 'deny' | 'remove', actor: Actor): Promise<{ psd: Psd; status: AccessStatus | null; changed: boolean }> {
    const psd = await this.require(psdId);
    this.mustManage(psd, actor);
    if (!snowflake(userId)) throw new UserError('사람을 골라 주세요.');
    if (userId === psd.uploaderId) throw new UserError('올린 사람은 언제나 받을 수 있어요.');
    const before = await this.grantOf(psd.id, userId);
    if (action === 'remove') {
      await this.db.query('DELETE FROM psd_access WHERE psd_id = $1 AND user_id = $2', [psd.id, userId]);
      return { psd, status: null, changed: before !== null };
    }
    const status: AccessStatus = action === 'grant' ? 'granted' : 'denied';
    await this.db.query(
      `INSERT INTO psd_access (psd_id, user_id, status, decided_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (psd_id, user_id) DO UPDATE SET status = EXCLUDED.status, decided_at = now()`,
      [psd.id, userId, status],
    );
    if (before !== 'pending' && action === 'grant') await this.rememberUsers([userId]);
    if (before === 'pending') {
      void this.notify(
        userId,
        action === 'grant'
          ? `✅ PSD **#${psd.id} · ${psd.title}** 받기 신청이 승인됐어요. 이제 받을 수 있어요.\n${this.siteUrl(psd)}`
          : `🙅 PSD **#${psd.id} · ${psd.title}** 받기 신청이 거절됐어요.`,
      );
    }
    return { psd, status, changed: before !== status };
  }

  async accessList(psdId: number, actor: Actor) {
    const psd = await this.require(psdId);
    this.mustManage(psd, actor);
    const rows = await this.db.query<Row>(
      `SELECT a.user_id, a.status, a.note, a.created_at, a.decided_at, u.username, u.display_name, u.avatar_url
       FROM psd_access a LEFT JOIN users u ON u.discord_id = a.user_id
       WHERE a.psd_id = $1 ORDER BY (a.status = 'pending') DESC, a.created_at DESC`,
      [psd.id],
    );
    return rows.map((r) => ({
      user: { id: r.user_id, name: r.display_name ?? r.username ?? null, avatarUrl: r.avatar_url ?? null },
      status: r.status as AccessStatus,
      note: r.note ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
    }));
  }

  // ── 고치기 / 지우기 ─────────────────────────────────────

  async update(psdId: number, actor: Actor, input: PsdAccessInput): Promise<Psd> {
    const psd = await this.require(psdId);
    this.mustManage(psd, actor);
    const meta = this.cleanAccess({ visibility: input.visibility, roleIds: input.roleIds }, psd);
    await this.db.query(`UPDATE psds SET visibility = $2, role_ids = $3::jsonb, updated_at = now() WHERE id = $1`, [psd.id, meta.visibility, JSON.stringify(meta.roleIds)]);
    if (actor.id !== psd.uploaderId) {
      await auditRepo.add(this.db, { actorId: actor.id, action: 'psd.update', targetType: 'psd', targetId: psd.id, summary: `다른 사람의 PSD #${psd.id} '${psd.title}' 공개 범위 수정` });
    }
    return (await this.get(psd.id))!;
  }

  private async removeRow(psd: Psd): Promise<void> {
    const parts = await this.parts(psd.id);
    await this.db.query('DELETE FROM psds WHERE id = $1', [psd.id]);
    for (const p of parts) await this.store?.removePart(p).catch((err) => log.warn(`PSD #${psd.id} 조각 삭제 실패`, err));
    if (!this.storing.has(psd.id)) await fs.rm(this.tempFile(psd.id), { force: true });
  }

  /** 붙어 있던 레퍼런스 · 에셋이 지워진 PSD 를 텔레그램 조각까지 지움 */
  async removeOrphans(): Promise<number> {
    const rows = await this.db.query<Row>(`${SELECT} WHERE p.ref_id IS NULL AND p.resource_id IS NULL`);
    for (const r of rows) {
      const psd = mapRow(r);
      await this.removeRow(psd);
      log.info(`PSD #${psd.id} 삭제 (붙어 있던 레퍼런스 · 에셋이 지워짐)`);
    }
    return rows.length;
  }

  async delete(psdId: number, actor: Actor): Promise<Psd> {
    const psd = await this.require(psdId);
    this.mustManage(psd, actor);
    await this.removeRow(psd);
    log.info(`PSD #${psd.id} 삭제 by ${actor.id}`);
    if (actor.id !== psd.uploaderId) {
      await auditRepo.add(this.db, {
        actorId: actor.id,
        action: 'psd.delete',
        targetType: 'psd',
        targetId: psd.id,
        summary: `다른 사람의 PSD #${psd.id} '${psd.title}' 삭제`,
        detail: { uploaderId: psd.uploaderId },
      });
    }
    return psd;
  }

  // ── 내보내기 ────────────────────────────────────────────

  /** 붙은 레퍼런스 · 에셋의 사이트 주소 */
  sitePath(psd: Pick<Psd, 'target'>): string {
    const t = psd.target;
    return t ? (t.type === 'ref' ? `#/ref/${t.id}` : `#/res/${t.id}`) : '#/psd';
  }

  siteUrl(psd: Pick<Psd, 'target'>): string {
    return this.opts.siteUrl(this.sitePath(psd));
  }

  private imageUrl(key: string): string {
    return this.storage.publicUrl(key) ?? `${this.config.publicBaseUrl}/api/previews/${key}`;
  }

  toPublic(psd: Psd, access?: PsdAccess) {
    const t = psd.target;
    return {
      id: psd.id,
      title: psd.title,
      target: t
        ? {
            type: t.type,
            id: t.id,
            title: t.title,
            creators: t.creators,
            path: this.sitePath(psd),
            preview: t.previewKey ? { url: this.imageUrl(t.previewKey), width: t.previewWidth ?? 16, height: t.previewHeight ?? 9 } : null,
          }
        : null,
      uploader: { id: psd.uploaderId, name: psd.uploaderName, avatarUrl: psd.uploaderAvatar },
      file: { name: psd.fileName, size: psd.fileSize },
      visibility: psd.visibility,
      roleIds: psd.roleIds,
      status: psd.status,
      statusError: psd.statusError,
      downloads: psd.downloads,
      siteUrl: this.siteUrl(psd),
      createdAt: psd.createdAt.toISOString(),
      ...(access ? { access } : {}),
    };
  }
}
