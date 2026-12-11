import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { LocalArchive } from '../src/archive/local.js';
import { LocalResourceStore } from '../src/archive/local-resources.js';
import { createPsd, createReports, createShowcase } from '../src/app.js';
import { LocalPsdStore } from '../src/psd/local-store.js';
import type { PsdService } from '../src/services/psd.js';
import type { PlaylistApi, PlaylistItem, ShowcaseService } from '../src/services/showcase.js';
import { loadConfig } from '../src/config.js';
import type { AppContext, BotBridge } from '../src/context.js';
import { type Db, openDb } from '../src/db/index.js';
import { DEFAULT_TAGS } from '../src/constants.js';
import { migrate } from '../src/db/migrate.js';
import { BoardService } from '../src/services/boards.js';
import { CommunityService } from '../src/services/community.js';
import { EditService } from '../src/services/edits.js';
import { ImportService } from '../src/services/importer.js';
import { ReferenceService } from '../src/services/references.js';
import type { ReportService } from '../src/services/reports.js';
import { ResourceService } from '../src/services/resources.js';
import { VideoService } from '../src/services/videos.js';
import { YoutubeKeyStore } from '../src/services/youtube-key.js';
import { SiteStats } from '../src/services/site-stats.js';
import { UserError } from '../src/util/errors.js';
import { LocalStorage } from '../src/storage/local.js';
import type { UserInfo } from '../src/types.js';

let sharedDb: Db | null = null;

/** 테스트용 유튜브 재생목록 (ID → 영상들). YOUTUBE_API_KEY 를 넣은 컨텍스트에서만 쓰임 */
export const testPlaylists = new Map<string, { title: string; items: PlaylistItem[] }>();
const fakePlaylistApi: PlaylistApi = {
  async info(id) {
    const p = testPlaylists.get(id);
    return p ? { title: p.title, channelName: '테스트 채널', itemCount: p.items.length } : null;
  },
  async *pages(id) {
    const items = testPlaylists.get(id)?.items ?? [];
    for (let i = 0; i < items.length; i += 50) yield items.slice(i, i + 50);
  },
};

/** 테스트 사이에 DB 를 비우고 기본 태그만 남김 (PGlite 를 매번 새로 띄우면 느려서 재사용) */
async function freshDb(): Promise<Db> {
  if (!sharedDb) {
    sharedDb = await openDb({ pgliteDir: 'memory' });
    await migrate(sharedDb);
  }
  await sharedDb.exec(`
    TRUNCATE psd_downloads, psd_access, psd_parts, psds, audit_log, site_stats_daily, showcase_removed, showcases, showcase_requests, ref_videos, reports, resource_tag_links, resource_tags, resources, board_items, boards, edit_proposals, import_items, refs, ref_tags, reactions, users, score_adjustments, api_tokens, device_codes, kv, tags RESTART IDENTITY CASCADE;
    ${DEFAULT_TAGS.map((t) => `INSERT INTO tags (grp, name, description, created_by) VALUES ('gd', '${t.name}', '${t.description}', 'system'), ('nongd', '${t.name}', '${t.description}', 'system');`).join('\n')}
  `);
  return sharedDb;
}

/** psdPartBytes: 테스트에서 큰 파일 나누기를 보려고 조각 크기를 작게 */
export async function makeContext(env: Record<string, string> = {}, bot: BotBridge | null = null, opts: { psdPartBytes?: number } = {}): Promise<AppContext & { tmp: string }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gfx-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    BOT_ENABLED: 'false',
    DATA_DIR: tmp,
    WEB_DIR: path.resolve(import.meta.dirname, '../../web'),
    PUBLIC_BASE_URL: 'http://localhost:3000',
    PSD_TEMP_DIR: path.join(tmp, 'psd-tmp'),
    ...env,
  });
  const realDb = await freshDb();
  // 테스트에서 close() 를 불러도 공유 DB 는 닫지 않음
  const db: Db = Object.assign(Object.create(Object.getPrototypeOf(realDb)), realDb, { close: async () => undefined });
  const storage = new LocalStorage(path.join(tmp, 'previews'));
  const archive = new LocalArchive(path.join(tmp, 'originals'));
  const refs = new ReferenceService(db, storage, archive, config);
  const community = new CommunityService(db, config);
  const ctx = { config, db, storage, refs, community, bot, tmp, importer: null! as ImportService, edits: null! as EditService, boards: new BoardService(db),
    resources: new ResourceService(db, storage, new LocalResourceStore(path.join(tmp, 'resources')), config),
    reports: null! as ReportService,
    showcase: null! as ShowcaseService,
    psd: null! as PsdService,
    siteStats: new SiteStats(db, { timezone: config.timezone }),
    // 테스트에서는 키를 유튜브에 확인하지 않음 ('bad' 가 들어간 키는 안 되는 키)
    youtubeKey: new YoutubeKeyStore(db, config.youtube.apiKey, {
      make: () => fakePlaylistApi,
      check: async (key) => {
        if (key.includes('bad')) throw new UserError('이 키로는 유튜브 API 를 쓸 수 없어요: API key not valid.', { code: 'youtube_key_invalid' });
      },
    }),
    // 테스트에서는 유튜브에 묻지 않음 ('notfound000' 은 없는 영상)
    videos: new VideoService(db, refs, async (id) => (id === 'notfound000' ? { ok: false } : { ok: true, title: `영상 ${id}` })),
  };
  // 테스트에서는 유튜브에 묻지 않음 ('notfound000' 은 없는 영상)
  ctx.showcase = createShowcase(ctx, {
    lookup: async (id) => (id === 'notfound000' ? { ok: false } : { ok: true, title: `영상 ${id}`, author: `채널 ${id.slice(0, 3)}`, authorUrl: null }),
  });
  await ctx.youtubeKey.load();
  ctx.reports = createReports(ctx);
  ctx.psd = createPsd(ctx, new LocalPsdStore(path.join(tmp, 'psd-store'), opts.psdPartBytes));
  ctx.importer = new ImportService(db, refs, () => ctx.bot?.importSource ?? null);
  ctx.edits = new EditService(
    db,
    refs,
    () => (ctx.bot?.notifyUser ? ctx.bot.notifyUser.bind(ctx.bot) : null),
    (p) => `${config.publicBaseUrl}/${p}`,
    () => (ctx.bot?.postAdminNotice ? ctx.bot.postAdminNotice.bind(ctx.bot) : null),
  );
  return ctx;
}

export const alice: UserInfo = { id: '100000000000000001', username: 'alice', displayName: '앨리스' };
export const bob: UserInfo = { id: '100000000000000002', username: 'bob', displayName: '밥' };
export const carol: UserInfo = { id: '100000000000000003', username: 'carol', displayName: '캐롤' };

/** 단색 배경 + 가운데 원 이미지 */
export async function makeImage(bg: string, fg?: string, opts: { w?: number; h?: number; shape?: 'circle' | 'stripes' | 'text' } = {}) {
  const w = opts.w ?? 640;
  const h = opts.h ?? 360;
  let inner = '';
  if (fg && (opts.shape ?? 'circle') === 'circle') inner = `<circle cx="${w / 2}" cy="${h / 2}" r="${Math.min(w, h) / 3}" fill="${fg}"/>`;
  if (fg && opts.shape === 'stripes')
    inner = Array.from({ length: 8 }, (_, i) => `<rect x="${(i * w) / 8}" y="0" width="${w / 16}" height="${h}" fill="${fg}"/>`).join('');
  if (fg && opts.shape === 'text') inner = `<rect x="${w * 0.1}" y="${h * 0.6}" width="${w * 0.3}" height="${h * 0.3}" fill="${fg}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${bg}"/>${inner}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export function file(buffer: Buffer, filename = 'image.png') {
  return { buffer, filename, contentType: 'image/png' };
}
