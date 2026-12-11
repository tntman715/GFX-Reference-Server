import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../src/api/app.js';
import type { BotBridge } from '../src/context.js';
import type { ImportSource, SourceMessage } from '../src/services/importer.js';
import { AUTO_TAG } from '../src/services/references.js';
import type { UserInfo } from '../src/types.js';
import { alice, bob, file, makeContext, makeImage } from './helpers.js';

// 자동 분류: 관리자가 정한 태그로 레퍼런스 봇이 올리고 auto-tagged 를 붙임.
// 사람이 고치면 auto-tagged 가 빠지고, 관리자가 아닌 사람의 수정은 관리자 승인을 거침.

const refBot: UserInfo = { id: '900000000000000009', username: 'gfx-ref-bot', displayName: '레퍼런스 봇' };

type Ctx = Awaited<ReturnType<typeof makeContext>>;
let ctx: Ctx;
let images: Record<string, Buffer>;
let adminNotices: string[];
let dms: { userId: string; content: string }[];

const msg = (id: string, content: string, attachmentId: string): SourceMessage => ({
  id,
  channelId: '900',
  authorId: bob.id,
  authorName: 'bob',
  content,
  postedAt: new Date(Date.UTC(2025, 0, Number(id))),
  mentions: [],
  attachments: [{ id: attachmentId, filename: `${attachmentId}.png`, contentType: 'image/png', size: 1000, width: 640, height: 360 }],
});

const messages = [msg('1', 'Bloodbath by Riot', 'a1'), msg('2', 'Sonic Wave by', 'a2'), msg('3', 'Tartarus by Dolphy', 'a3')];

const source: ImportSource = {
  listChannels: async () => [],
  fetchMessages: async (_ch, before) => (before ? [] : [...messages].reverse()),
  fetchAttachment: async (_ch, _m, id) => (images[id] ? { buffer: images[id], filename: `${id}.png`, contentType: 'image/png' } : null),
};

const bot: BotBridge = {
  isOnline: () => true,
  sendOriginalDm: async () => undefined,
  isGuildAdmin: async (id) => id === alice.id,
  isGuildMember: async (id) => id === alice.id || id === bob.id,
  selfUser: () => refBot,
  postAdminNotice: async (content) => {
    adminNotices.push(content);
  },
  notifyUser: async (userId, content) => {
    dms.push({ userId, content });
  },
  importSource: source,
};

beforeEach(async () => {
  ctx = await makeContext({}, bot);
  adminNotices = [];
  dms = [];
  images = {
    a1: await makeImage('#050505', '#ff2030'),
    a2: await makeImage('#0a0a30', '#3060ff', { shape: 'stripes' }),
    a3: await makeImage('#103010', '#30ff60', { shape: 'text' }),
  };
  await ctx.importer.runScan(source, '900');
});
afterEach(async () => {
  await ctx.db.close();
});

const setup = () => {
  const app = createApi(ctx);
  const as = async (user: UserInfo, path: string, body?: unknown) => {
    const token = await ctx.community.createSession(user, 'plugin');
    return app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
  return { app, as };
};

async function autoRef(as: ReturnType<typeof setup>['as']) {
  const [first] = await ctx.importer.list('pending');
  const res = await as(alice, `/api/admin/import/items/${first.id}/auto`, { tags: ['glow', '3d'], category: 'gm_thumbnail' });
  expect(res.status).toBe(200);
  return ctx.refs.require((await res.json()).ref.id);
}

describe('자동 분류로 저장', () => {
  it('관리자만 · 올린 사람은 레퍼런스 봇 · auto-tagged 가 붙고 봇은 점수에서 빠짐', async () => {
    const { as } = setup();
    const [first] = await ctx.importer.list('pending');
    expect((await as(bob, `/api/admin/import/items/${first.id}/auto`, { tags: ['glow'] })).status).toBe(403);

    const ref = await autoRef(as);
    expect(ref.uploaderId).toBe(refBot.id);
    expect(ref.tags.sort()).toEqual(['3d', AUTO_TAG, 'glow'].sort());
    expect(ref.mapName).toBe('Bloodbath');
    expect((await ctx.importer.get(first.id)).status).toBe('imported');
    // 날짜는 원래 채팅에 올린 날짜
    expect(new Date(ref.createdAt).getUTCFullYear()).toBe(2025);
    expect(await ctx.community.score(refBot.id)).toBeNull();
  });

  it('제작자를 모르면 저장하지 않고 후보로 남김 (다른 사람이 바로 이어서 할 수 있음)', async () => {
    const { as } = setup();
    const item = (await ctx.importer.list('pending')).find((i) => i.attachmentId === 'a2')!;
    const res = await as(alice, `/api/admin/import/items/${item.id}/auto`, { tags: ['glow'] });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('creator_required');
    const after = await ctx.importer.get(item.id);
    expect(after).toMatchObject({ status: 'pending', claimedBy: null });
    await expect(ctx.importer.claim(item.id, bob.id)).resolves.toMatchObject({ claimedBy: bob.id });
  });

  it('비슷한 이미지가 이미 있으면 409 로 알려주고 후보로 남김', async () => {
    const { as } = setup();
    await ctx.refs.create({ file: file(images.a1), category: 'gm_thumbnail', mapName: 'Bloodbath', tags: ['glow'], uploader: alice });
    const [first] = await ctx.importer.list('pending');
    const res = await as(alice, `/api/admin/import/items/${first.id}/auto`, { tags: ['glow'] });
    expect(res.status).toBe(409);
    expect((await ctx.importer.get(first.id)).status).toBe('pending');
  });
});

describe('사람이 고치면 auto-tagged 가 빠짐', () => {
  it('멤버의 수정은 관리자에게 제안으로 가고, 받아들이면 auto-tagged 가 빠지고 제안한 사람이 점수를 받음', async () => {
    const { as } = setup();
    const ref = await autoRef(as);

    const res = await as(bob, `/api/refs/${ref.id}/edit`, { tags: [...ref.tags, 'grunge'] });
    expect((await res.json()).mode).toBe('proposed');
    // 봇에게 DM 을 보내지 않고 관리자 채널로
    expect(dms).toHaveLength(0);
    expect(adminNotices).toHaveLength(1);
    expect(adminNotices[0]).toContain('관리자 승인');

    // 관리자의 "받은 제안"과 메뉴 숫자에 보임, 일반 멤버에게는 안 보임
    const received = await (await as(alice, '/api/edits/received')).json();
    expect(received.items).toHaveLength(1);
    expect((await (await as(alice, '/api/auth/me')).json()).user.pendingEdits).toBe(1);
    expect((await (await as(bob, '/api/edits/received')).json()).items).toHaveLength(0);

    await as(alice, `/api/edits/${received.items[0].id}/accept`, {});
    const after = await ctx.refs.require(ref.id);
    expect(after.tags).toContain('grunge');
    expect(after.tags).not.toContain(AUTO_TAG);
    expect((await ctx.community.score(bob.id))!.acceptedEdits).toBe(1);
  });

  it('auto-tagged 만 빼는 제안 = 확인했다는 뜻', async () => {
    const { as } = setup();
    const ref = await autoRef(as);
    const res = await as(bob, `/api/refs/${ref.id}/edit`, { tags: ref.tags.filter((t) => t !== AUTO_TAG) });
    const { proposal } = await res.json();
    expect(proposal.changes).toEqual({ removeTags: [AUTO_TAG] });
  });

  it('관리자가 바로 고치면 (제목만이라도) auto-tagged 가 빠짐', async () => {
    const { as } = setup();
    const ref = await autoRef(as);
    const res = await as(alice, `/api/refs/${ref.id}/edit`, { title: '새 제목' });
    expect((await res.json()).mode).toBe('applied');
    expect((await ctx.refs.require(ref.id)).tags).not.toContain(AUTO_TAG);
  });

  it('이름 통일처럼 한꺼번에 바꿀 때는 그대로 둠', async () => {
    const { as } = setup();
    const ref = await autoRef(as);
    await ctx.importer.renameAll('map', ['Bloodbath'], 'Blood Bath', { id: alice.id, isAdmin: true });
    const after = await ctx.refs.require(ref.id);
    expect(after.mapName).toBe('Blood Bath');
    expect(after.tags).toContain(AUTO_TAG);
  });

  it('사람은 auto-tagged 를 붙일 수 없음', async () => {
    const { as } = setup();
    await autoRef(as); // 태그가 만들어지도록
    const mine = await ctx.refs.create({ file: file(images.a3), category: 'gm_thumbnail', mapName: 'X', tags: ['glow', AUTO_TAG], uploader: bob });
    expect(mine.tags).toEqual(['glow']);
    const updated = await ctx.refs.update(mine.id, { addTags: [AUTO_TAG] }, { id: bob.id, isAdmin: false });
    expect(updated.tags).toEqual(['glow']);
  });
});
