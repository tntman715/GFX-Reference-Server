import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../src/api/app.js';
import { ConfigError, loadConfig } from '../src/config.js';
import type { BotBridge } from '../src/context.js';
import type { Psd } from '../src/services/psd.js';
import type { UserInfo } from '../src/types.js';
import { alice, bob, carol, file, makeContext, makeImage } from './helpers.js';

// alice: 관리자 · bob: 올리는 사람 · carol: 서버 멤버 (역할 VIP) · dave: 로그인은 했지만 서버 멤버가 아님
const dave: UserInfo = { id: '100000000000000004', username: 'dave', displayName: '데이브' };
const VIP = '900000000000000001';
const dms: { to: string; text: string }[] = [];
const requests: { psd: Psd; requester: UserInfo; note: string | null }[] = [];

const fakeBot: BotBridge = {
  isOnline: () => true,
  sendOriginalDm: async () => undefined,
  isGuildAdmin: async (id) => id === alice.id,
  isGuildMember: async (id) => id !== dave.id,
  memberRoleIds: async (id) => (id === dave.id ? null : id === carol.id ? [VIP] : []),
  guildRoles: async () => [{ id: VIP, name: 'VIP', color: 0xffaa00 }],
  memberInfo: async (id) => (id === '100000000000000009' ? { id, username: 'erin', displayName: '에린' } : null),
  notifyUser: async (to, text) => void dms.push({ to, text }),
  psdAccessRequest: async (psd, requester, note) => void requests.push({ psd, requester, note }),
};

/** 진짜 PSD 처럼 8BPS 로 시작하는 파일 */
function fakePsd(size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) % 251;
  b.write('8BPS', 0, 'latin1');
  return b;
}

let ctx: Awaited<ReturnType<typeof makeContext>>;
let app: ReturnType<typeof createApi>;

async function call(user: UserInfo | null, p: string, init: { method?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (user) headers.authorization = `Bearer ${await ctx.community.createSession(user, 'plugin')}`;
  let body = init.body;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  return app.request(p, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body });
}

let colorSeed = 0;
/** PSD 를 붙일 레퍼런스 (기본: bob 이 올림) */
async function makeRef(uploader: UserInfo = bob, creators: { name: string; id: string | null }[] | null = null) {
  colorSeed++;
  const bg = `#${(colorSeed * 2654435761).toString(16).slice(-6).padStart(6, '0')}`;
  const ref = await ctx.refs.create(
    { file: file(await makeImage(bg, '#ffffff', { shape: colorSeed % 2 ? 'stripes' : 'circle' })), category: 'gm_thumbnail', mapName: `맵 ${colorSeed}`, creators, uploader },
    { allowDuplicate: true },
  );
  return ref.id;
}

type Target = { refId?: number; resourceId?: number };

async function startUpload(user: UserInfo, size: number, target: Target, fileName = 'my work.psd') {
  return call(user, '/api/psd/uploads', { json: { fileName, size, ...target } });
}

/** 사이트처럼 조각으로 나눠 올리기. target 을 안 주면 bob 의 새 레퍼런스에 붙임 */
async function upload(user: UserInfo, data: Buffer, fields: Record<string, unknown> = {}, target?: Target, fileName = 'my work.psd') {
  const to = target ?? { refId: await makeRef(user) };
  const start = await startUpload(user, data.length, to, fileName);
  expect(start.status, await start.clone().text()).toBe(200);
  const { id, chunkBytes } = (await start.json()) as { id: string; chunkBytes: number };
  for (let off = 0; off < data.length; off += chunkBytes) {
    const res = await call(user, `/api/psd/uploads/${id}/chunk?offset=${off}`, { method: 'POST', body: new Uint8Array(data.subarray(off, off + chunkBytes)) });
    expect(res.status).toBe(200);
  }
  const done = await call(user, `/api/psd/uploads/${id}/finish`, { json: fields });
  expect(done.status, await done.clone().text()).toBe(200);
  const { item } = (await done.json()) as { item: { id: number; status: string } };
  await ctx.psd.idle();
  return item.id;
}

async function download(user: UserInfo | null, id: number, range?: string) {
  return call(user, `/api/psd/${id}/download`, { headers: range ? { range } : {} });
}

beforeEach(async () => {
  dms.length = 0;
  requests.length = 0;
  ctx = await makeContext({}, fakeBot, { psdPartBytes: 1000 });
  await ctx.psd.start();
  app = createApi(ctx);
});

afterEach(async () => {
  await ctx.psd.stop();
});

describe('PSD 올리기 · 보관 · 받기', () => {
  it('조각으로 올리고, 1000바이트씩 나눠 보관하고, 그대로 이어 붙여 받음 (이어받기 포함)', async () => {
    const data = fakePsd(2500);
    const id = await upload(bob, data, { visibility: 'public' });
    const psd = (await ctx.psd.get(id))!;
    expect(psd.status).toBe('ready');
    const parts = await ctx.db.query<{ size: string }>('SELECT size FROM psd_parts WHERE psd_id = $1 ORDER BY idx', [id]);
    expect(parts.map((p) => Number(p.size))).toEqual([1000, 1000, 500]);
    // 임시 파일은 다 지워짐
    expect(fs.readdirSync(ctx.config.psd.tempDir)).toEqual([]);
    // 올린 사람에게 준비됐다고 DM
    expect(dms.some((d) => d.to === bob.id && d.text.includes('준비됐어요'))).toBe(true);

    const full = await download(carol, id);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-length')).toBe('2500');
    expect(full.headers.get('content-disposition')).toContain('my%20work.psd');
    expect(Buffer.from(await full.arrayBuffer()).equals(data)).toBe(true);

    // 조각 경계를 넘는 이어받기
    const part = await download(carol, id, 'bytes=900-2099');
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 900-2099/2500');
    expect(Buffer.from(await part.arrayBuffer()).equals(data.subarray(900, 2100))).toBe(true);
    const tail = await download(carol, id, 'bytes=-100');
    expect(Buffer.from(await tail.arrayBuffer()).equals(data.subarray(2400))).toBe(true);
    expect((await download(carol, id, 'bytes=3000-')).status).toBe(416);
  });

  it('PSD 가 아닌 파일 · 형식이 다른 파일 · 너무 큰 파일은 거절', async () => {
    const refId = await makeRef();
    expect((await startUpload(bob, 10, { refId }, 'virus.exe')).status).toBe(400);
    expect((await startUpload(bob, ctx.config.psd.maxBytes + 1, { refId }, 'big.psd')).status).toBe(413);
    const start = (await (await startUpload(bob, 20, { refId }, 'fake.psd')).json()) as { id: string };
    const bad = await call(bob, `/api/psd/uploads/${start.id}/chunk?offset=0`, { method: 'POST', body: new Uint8Array(Buffer.from('PK not a psd at all!')) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code: string }).code).toBe('bad_type');
    // 서버 멤버가 아니면 올릴 수 없음
    expect((await startUpload(dave, 10, { refId })).status).toBe(403);
    // 어디에 붙일지 안 고르면 거절
    expect((await call(bob, '/api/psd/uploads', { json: { fileName: 'a.psd', size: 10 } })).status).toBe(400);
  });

  it('끊겼다 다시 보내도 됨: 같은 조각은 무시, 건너뛰면 409, 다 받기 전에는 끝낼 수 없음', async () => {
    const data = fakePsd(100);
    const { id } = (await (await startUpload(bob, 100, { refId: await makeRef() })).json()) as { id: string };
    const chunk = (off: number, len: number) => call(bob, `/api/psd/uploads/${id}/chunk?offset=${off}`, { method: 'POST', body: new Uint8Array(data.subarray(off, off + len)) });
    expect(((await (await chunk(0, 40)).json()) as { received: number }).received).toBe(40);
    expect(((await (await chunk(0, 40)).json()) as { received: number }).received).toBe(40);
    expect((await chunk(60, 40)).status).toBe(409);
    expect((await call(bob, `/api/psd/uploads/${id}/finish`, { json: {} })).status).toBe(409);
    await chunk(40, 60);
    // 다른 사람은 남의 올리기에 끼어들 수 없음
    expect((await call(carol, `/api/psd/uploads/${id}/chunk?offset=0`, { method: 'POST', body: new Uint8Array(data.subarray(0, 10)) })).status).toBe(404);
  });

  it('지우면 보관한 조각도 지움', async () => {
    const id = await upload(bob, fakePsd(1500), { visibility: 'public' });
    const store = path.join(ctx.tmp, 'psd-store');
    expect(fs.readdirSync(store)).toHaveLength(2);
    expect((await call(carol, `/api/psd/${id}/delete`, { method: 'POST' })).status).toBe(403);
    expect((await call(bob, `/api/psd/${id}/delete`, { method: 'POST' })).status).toBe(200);
    expect(fs.readdirSync(store)).toHaveLength(0);
    expect(await ctx.psd.get(id)).toBeNull();
  });

  it('서버가 다시 켜질 때: 임시 파일이 있으면 이어서 보관, 없으면 실패로 표시', async () => {
    const id = await upload(bob, fakePsd(500), { visibility: 'public' });
    await ctx.db.query(`UPDATE psds SET status = 'storing' WHERE id = $1`, [id]);
    await ctx.db.query('DELETE FROM psd_parts WHERE psd_id = $1', [id]);
    fs.writeFileSync(path.join(ctx.config.psd.tempDir, `psd-${id}.bin`), fakePsd(500));
    const id2 = await upload(bob, fakePsd(300), { visibility: 'public' });
    await ctx.db.query(`UPDATE psds SET status = 'storing' WHERE id = $1`, [id2]);
    await ctx.psd.start();
    await ctx.psd.idle();
    expect((await ctx.psd.get(id))!.status).toBe('ready');
    expect((await ctx.psd.get(id2))!.status).toBe('failed');
  });
});

describe('PSD 공개 범위', () => {
  const can = async (user: UserInfo | null, id: number) => (await download(user, id)).status;

  it('public: 로그인한 누구나 · 로그인 안 하면 401', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'public' });
    expect(await can(dave, id)).toBe(200);
    expect(await can(null, id)).toBe(401);
  });

  it('members: 서버 멤버만', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'members' });
    expect(await can(carol, id)).toBe(200);
    expect(await can(dave, id)).toBe(403);
  });

  it('roles: 고른 역할이 있는 사람만, 목록에 역할 이름이 나옴', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'roles', roleIds: [VIP] });
    expect(await can(carol, id)).toBe(200);
    expect(await can(dave, id)).toBe(403);
    const other = { ...dave, id: '100000000000000005', username: 'frank' };
    expect(await can(other, id)).toBe(403);
    const { item } = (await (await call(carol, `/api/psd/${id}`)).json()) as any;
    expect(item.roles).toEqual([{ id: VIP, name: 'VIP', color: 0xffaa00 }]);
    expect(item.access).toMatchObject({ canDownload: true, reason: 'role' });
    // 역할을 안 고르면 거절
    const start = (await (await startUpload(bob, 10, { refId: await makeRef() })).json()) as { id: string };
    await call(bob, `/api/psd/uploads/${start.id}/chunk?offset=0`, { method: 'POST', body: new Uint8Array(fakePsd(10)) });
    expect((await call(bob, `/api/psd/uploads/${start.id}/finish`, { json: { visibility: 'roles' } })).status).toBe(400);
  });

  it('users: 고른 사람만 (디스코드에서 이름을 알아 둠)', async () => {
    const erin = '100000000000000009';
    const id = await upload(bob, fakePsd(200), { visibility: 'users', userIds: [carol.id, erin] });
    expect(await can(carol, id)).toBe(200);
    expect(await can({ id: erin, username: 'erin' }, id)).toBe(200);
    expect(await can(dave, id)).toBe(403);
    const { items } = (await (await call(bob, `/api/psd/${id}/access`)).json()) as any;
    expect(items.map((i: any) => i.user.name).sort()).toEqual(['에린', '캐롤']);
    // 신청은 받지 않음
    expect((await call(dave, `/api/psd/${id}/request`, { json: {} })).status).toBe(400);
  });

  it('request: 신청 → 올린 사람에게 DM → 승인하면 받을 수 있고, 신청한 사람에게 알림', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'request' });
    let item = ((await (await call(dave, `/api/psd/${id}`)).json()) as any).item;
    expect(item.access).toMatchObject({ canDownload: false, canRequest: true, reason: 'not_granted' });
    expect(((await (await call(dave, `/api/psd/${id}/request`, { json: { note: '공부용으로 보고 싶어요' } })).json()) as any).status).toBe('pending');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ note: '공부용으로 보고 싶어요', requester: { id: dave.id } });
    item = ((await (await call(dave, `/api/psd/${id}`)).json()) as any).item;
    expect(item.access).toMatchObject({ canDownload: false, canRequest: false, reason: 'pending' });
    expect(await can(dave, id)).toBe(403);
    // 다른 사람은 승인할 수 없음
    expect((await call(carol, `/api/psd/${id}/access`, { json: { userId: dave.id, action: 'grant' } })).status).toBe(403);
    expect((await call(bob, `/api/psd/${id}/access`, { json: { userId: dave.id, action: 'grant' } })).status).toBe(200);
    expect(dms.some((d) => d.to === dave.id && d.text.includes('승인'))).toBe(true);
    expect(await can(dave, id)).toBe(200);
  });

  it('request: 거절되면 하루 동안 다시 신청할 수 없음, 목록에서 빼면 다시 못 받음', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'request' });
    await call(dave, `/api/psd/${id}/request`, { json: {} });
    await ctx.psd.decide(id, dave.id, 'deny', { id: bob.id, isAdmin: false });
    expect(dms.some((d) => d.to === dave.id && d.text.includes('거절'))).toBe(true);
    expect((await call(dave, `/api/psd/${id}/request`, { json: {} })).status).toBe(429);
    await ctx.psd.decide(id, carol.id, 'grant', { id: bob.id, isAdmin: false });
    expect(await can(carol, id)).toBe(200);
    await ctx.psd.decide(id, carol.id, 'remove', { id: bob.id, isAdmin: false });
    expect(await can(carol, id)).toBe(403);
  });

  it('private: 올린 사람만. 관리자는 공개 범위와 관계없이 받고, 기록이 남지 않음', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'private' });
    expect(await can(carol, id)).toBe(403);
    expect(await can(bob, id)).toBe(200);
    expect(await can(alice, id)).toBe(200);
    const { item } = (await (await call(alice, `/api/psd/${id}`)).json()) as any;
    expect(item.access).toMatchObject({ canDownload: true, reason: 'admin', canManage: true });
    expect((await ctx.psd.get(id))!.downloads).toBe(0);
    const log = (await (await call(bob, `/api/psd/${id}/downloads`)).json()) as any;
    expect(log.items).toEqual([]);
  });

  it('다운로드 기록: 일반 사람은 남고 (1시간에 한 번), 제작자만 볼 수 있음', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'public' });
    await can(carol, id);
    await can(carol, id);
    await can(dave, id);
    // 이어받기(중간부터)는 세지 않음
    await download(dave, id, 'bytes=100-');
    expect((await ctx.psd.get(id))!.downloads).toBe(2);
    const log = (await (await call(bob, `/api/psd/${id}/downloads`)).json()) as any;
    expect(log.items.map((i: any) => i.user.id).sort()).toEqual([carol.id, dave.id].sort());
    expect((await call(carol, `/api/psd/${id}/downloads`)).status).toBe(403);
  });

  it('공개 범위 바꾸기: 올린 사람 · 관리자만, 바꾸면 바로 적용', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'public' });
    expect(await can(dave, id)).toBe(200);
    expect((await call(carol, `/api/psd/${id}`, { json: { visibility: 'private' } })).status).toBe(403);
    const res = await call(bob, `/api/psd/${id}`, { json: { visibility: 'members' } });
    expect(((await res.json()) as any).item).toMatchObject({ visibility: 'members' });
    expect(await can(dave, id)).toBe(403);
  });

  it('보관 중인 PSD 는 올린 사람에게만 목록에 보이고, 아무도 받을 수 없음', async () => {
    const id = await upload(bob, fakePsd(200), { visibility: 'public' });
    await ctx.db.query(`UPDATE psds SET status = 'storing' WHERE id = $1`, [id]);
    const mine = (await (await call(bob, '/api/psd')).json()) as any;
    const others = (await (await call(carol, '/api/psd')).json()) as any;
    expect(mine.items.map((i: any) => i.id)).toContain(id);
    expect(others.items.map((i: any) => i.id)).not.toContain(id);
    expect((await call(carol, `/api/psd/${id}`)).status).toBe(404);
    expect(await can(bob, id)).toBe(409);
  });

  it('사이트 정보(/api/meta)에 PSD 설정이 나옴', async () => {
    const meta = (await (await call(null, '/api/meta')).json()) as any;
    expect(meta.psd).toMatchObject({ enabled: true, available: true, extensions: ['.psd', '.psb', '.zip', '.7z', '.rar'] });
  });
});

describe('PSD 붙이기 (레퍼런스 · 에셋)', () => {
  it('레퍼런스의 제목 · 미리보기를 쓰고, 레퍼런스 화면에서 붙은 PSD 를 알 수 있음', async () => {
    const refId = await makeRef();
    const before = (await (await call(bob, `/api/psd/for/ref/${refId}`)).json()) as any;
    expect(before).toMatchObject({ item: null, canAttach: true, title: expect.any(String) });
    expect(((await (await call(carol, `/api/psd/for/ref/${refId}`)).json()) as any).canAttach).toBe(false);
    const id = await upload(bob, fakePsd(300), { visibility: 'public' }, { refId });
    const after = (await (await call(carol, `/api/psd/for/ref/${refId}`)).json()) as any;
    expect(after.canAttach).toBe(false);
    expect(after.item).toMatchObject({ id, title: '맵 ' + colorSeed, target: { type: 'ref', id: refId, path: `#/ref/${refId}` } });
    expect(after.item.target.preview.url).toContain('/api/previews/');
    const list = (await (await call(carol, '/api/psd?q=' + encodeURIComponent('맵 ' + colorSeed))).json()) as any;
    expect(list.items.map((i: any) => i.id)).toEqual([id]);
    // 승인 DM 의 주소도 레퍼런스 화면
    expect(dms.find((d) => d.to === bob.id)?.text).toContain(`#/ref/${refId}`);
  });

  it('붙일 수 있는 사람: 올린 사람 · 제작자로 연결된 사람 · 관리자. 한 곳에 하나만', async () => {
    const refId = await makeRef(bob, [{ name: '캐롤', id: carol.id }]);
    const other = await makeRef(bob);
    expect((await startUpload(carol, 10, { refId: other })).status).toBe(403);
    expect((await startUpload(carol, 10, { refId })).status).toBe(200);
    expect((await startUpload(alice, 10, { refId: other })).status).toBe(200);
    expect((await startUpload(bob, 10, { refId: 999999 })).status).toBe(404);
    await upload(carol, fakePsd(100), { visibility: 'public' }, { refId });
    const again = await startUpload(bob, 10, { refId });
    expect(again.status).toBe(409);
    expect(((await again.json()) as any).code).toBe('has_psd');
  });

  it('레퍼런스를 지우면 붙은 PSD 와 보관한 조각도 지움', async () => {
    const refId = await makeRef();
    const id = await upload(bob, fakePsd(1500), { visibility: 'public' }, { refId });
    const store = path.join(ctx.tmp, 'psd-store');
    expect(fs.readdirSync(store)).toHaveLength(2);
    expect((await call(bob, `/api/refs/${refId}/delete`, { method: 'POST' })).status).toBe(200);
    await ctx.psd.removeOrphans();
    expect(await ctx.psd.get(id)).toBeNull();
    expect(fs.readdirSync(store)).toHaveLength(0);
  });

  it('에셋: 파일 없이 "PSD 를 붙일게요" 로 만들고 PSD 를 붙임. 플러그인에는 못 붙임', async () => {
    const form = new FormData();
    form.append('kind', 'asset');
    form.append('title', '썸네일 템플릿');
    form.append('withPsd', '1');
    const made = await call(bob, '/api/resources', { method: 'POST', body: form });
    expect(made.status, await made.clone().text()).toBe(200);
    const resourceId = ((await made.json()) as any).item.id as number;
    const id = await upload(bob, fakePsd(400), { visibility: 'members' }, { resourceId });
    const { item } = (await (await call(carol, `/api/psd/${id}`)).json()) as any;
    expect(item).toMatchObject({ title: '썸네일 템플릿', target: { type: 'resource', id: resourceId, path: `#/res/${resourceId}` } });
    expect(((await (await call(carol, `/api/psd/for/resource/${resourceId}`)).json()) as any).item.id).toBe(id);

    // withPsd 없이 파일 · 링크도 없으면 여전히 거절
    const empty = new FormData();
    empty.append('kind', 'asset');
    expect((await call(bob, '/api/resources', { method: 'POST', body: empty })).status).toBe(400);
    const plugin = new FormData();
    plugin.append('kind', 'plugin');
    plugin.append('linkUrl', 'https://example.com/p.zip');
    const pid = ((await (await call(bob, '/api/resources', { method: 'POST', body: plugin })).json()) as any).item.id;
    expect((await startUpload(bob, 10, { resourceId: pid })).status).toBe(404);
  });

  it('여러 개 붙이기 목록: 내가 올렸거나 제작자인 레퍼런스 · 에셋 중 PSD 가 없는 것만 (최근 것부터)', async () => {
    const own = await makeRef(bob);
    const withPsd = await makeRef(bob);
    const asCreator = await makeRef(alice, [{ name: '밥', id: bob.id }]);
    const others = await makeRef(alice);
    await upload(bob, fakePsd(100), { visibility: 'public' }, { refId: withPsd });
    const form = new FormData();
    form.append('kind', 'asset');
    form.append('title', '템플릿');
    form.append('withPsd', '1');
    const assetId = ((await (await call(bob, '/api/resources', { method: 'POST', body: form })).json()) as any).item.id as number;

    const res = await call(bob, '/api/psd/targets');
    expect(res.status).toBe(200);
    const items = ((await res.json()) as any).items as { type: string; id: number; path: string; preview: unknown }[];
    expect(items.map((i) => `${i.type}:${i.id}`)).toEqual([`resource:${assetId}`, `ref:${asCreator}`, `ref:${own}`]);
    expect(items.find((i) => i.type === 'ref' && i.id === own)).toMatchObject({ path: `#/ref/${own}`, preview: { url: expect.any(String) } });
    expect(items.some((i) => i.type === 'ref' && (i.id === others || i.id === withPsd))).toBe(false);
    expect((await call(null, '/api/psd/targets')).status).toBe(401);
  });
});

describe('PSD 환경 변수', () => {
  const base = { NODE_ENV: 'test', BOT_ENABLED: 'false', ARCHIVE_DRIVER: 'local', DATA_DIR: './x' };
  it('.env.example 처럼 빈 줄로 두면 꺼진 상태로 켜짐', () => {
    const c = loadConfig({ ...base, TELEGRAM_API_ID: '', TELEGRAM_API_HASH: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHANNEL_ID: '', PSD_STORE: '' });
    expect(c.psd.store).toBe('off');
  });
  it('세 값이 있으면 텔레그램, 채널 ID 모양이 틀리면 오류', () => {
    const tg = { ...base, TELEGRAM_API_ID: '123', TELEGRAM_API_HASH: 'h', TELEGRAM_BOT_TOKEN: 't' };
    expect(loadConfig(tg).psd.store).toBe('telegram');
    expect(loadConfig({ ...tg, TELEGRAM_CHANNEL_ID: '-1001234567890' }).psd.telegram?.channelId).toBe('-1001234567890');
    expect(() => loadConfig({ ...tg, TELEGRAM_CHANNEL_ID: '12345' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, PSD_STORE: 'telegram' })).toThrow(ConfigError);
  });
});
