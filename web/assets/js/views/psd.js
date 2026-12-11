import { api, ApiError } from '../api.js';
import { emptyState, handleApiError, openOverlay, requireLogin, ResultsGrid } from '../components.js';
import { avatarSrc, clear, debounce, fmtBytes, fmtDate, h, spinner, toast } from '../dom.js';
import { t } from '../i18n.js';
import { store } from '../store.js';

/**
 * PSD 원본. PSD 는 레퍼런스나 에셋에 붙고, 미리보기 · 제목은 그쪽 것을 씀.
 * 파일은 텔레그램 비공개 채널에 보관되고, 받을 때 서버가 꺼내서 전달.
 */

const VIS_ICON = { public: '🌐', members: '👥', roles: '🏅', users: '✋', request: '📨', private: '🔒' };
const VISIBILITIES = ['public', 'members', 'roles', 'users', 'request', 'private'];
/** 큰 파일 크기는 GB 로 (4096MB → 4GB) */
const size = (n) => (n >= 1024 ** 3 ? `${+(n / 1024 ** 3).toFixed(n % 1024 ** 3 ? 1 : 0)}GB` : fmtBytes(n));
const visLabel = (v) => `${VIS_ICON[v] ?? ''} ${t(`psd.vis.${v}`)}`;

export const psdInfo = () => store.meta?.psd ?? null;
const extOf = (name) => (/\.[^.]+$/.exec(name ?? '')?.[0] ?? '').toLowerCase();
const fileExt = (p) => (extOf(p.file?.name).slice(1) || 'psd').toUpperCase();

/** PSD 로 받을 수 있는 파일인지 (아니면 오류 문구) */
export function psdFileProblem(f) {
  const info = psdInfo();
  if (!info?.enabled) return t('psd.off');
  if (!(info.extensions ?? []).includes(extOf(f.name))) return t('psd.badType');
  if (f.size > info.maxBytes) return t('psd.tooBig', { max: size(info.maxBytes) });
  return null;
}

/** PSD · PSB 파일인지 (압축 파일은 아님) */
export const isPsdFile = (f) => ['.psd', '.psb'].includes(extOf(f?.name));

/** 관리자는 모든 PSD 를 볼 수 있다는 안내 (공개 범위를 좁힐 때 보여 줌) */
function adminNotice() {
  return h('p.psd-notice', t('psd.adminNotice'));
}

// ── 목록 (#/psd) ────────────────────────────────────────

function psdCard(p) {
  const tg = p.target;
  const thumb = tg?.preview ? h('img', { src: tg.preview.url, alt: '', loading: 'lazy', decoding: 'async' }) : h('span.res-ext', fileExt(p));
  const state = p.status === 'storing' ? h('span.psd-state', t('psd.storingShort')) : p.status === 'failed' ? h('span.psd-state.bad', t('psd.failedShort')) : null;
  const creators = tg?.creators?.length ? tg.creators.map((c) => c.name).join(', ') : (p.uploader.name ?? '');
  return h(
    'a.res-card',
    { href: tg?.path ?? '#/psd', title: p.title },
    h(
      'div.res-thumb',
      ...[thumb, state, h('span.psd-vis-badge', { title: t(`psd.vis.${p.visibility}`) }, VIS_ICON[p.visibility] ?? ''), h('span.res-badge', `${fileExt(p)} · ${size(p.file.size)}`)].filter(Boolean),
    ),
    h('div.res-body', h('div.res-title', p.title), h('div.res-meta', creators, h('span.faint', ` · ${tg?.type === 'resource' ? 'Asset' : 'Reference'} · ⬇ ${p.downloads}`))),
  );
}

export function mountPsdList(root, params) {
  document.title = 'PSD · GFX References';
  const info = psdInfo();
  const state = { q: params.get('q') ?? '', mine: params.get('mine') === '1' };
  let grid = null;
  const search = h('input.form-input', { type: 'search', value: state.q, placeholder: t('psd.search'), 'aria-label': t('psd.search') });
  const mineSeg = h('div.segmented');
  const results = h('div');
  const bulk = info?.enabled ? h('button.btn', { type: 'button', onclick: () => openPsdBulk() }, t('psd.bulk.open')) : null;
  root.append(h('div.page-head', h('div', h('h1', 'PSD'), h('p', t('psd.lead', { max: size(info?.maxBytes ?? 0) }))), bulk ?? ''), h('div.res-toolbar', search, mineSeg), results);
  if (!info?.enabled) {
    results.append(emptyState(t('psd.off')));
    return {};
  }

  const syncUrl = () => {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.mine) p.set('mine', '1');
    const qs = p.toString();
    history.replaceState(null, '', `#/psd${qs ? `?${qs}` : ''}`);
  };
  const reload = () => {
    grid?.destroy();
    clear(results);
    grid = new ResultsGrid({
      layout: 'grid',
      gridClass: 'res-grid',
      card: psdCard,
      load: (page) => api.get('/api/psd', { q: state.q, mine: state.mine ? '1' : '', page, limit: 24 }),
      empty: () => emptyState(state.q ? t('psd.noMatch') : state.mine ? t('psd.noMine') : t('psd.empty')),
    });
    results.append(grid.el);
  };
  const renderMine = () => {
    clear(mineSeg);
    for (const [mine, label] of [
      [false, t('psd.all')],
      [true, t('psd.mine')],
    ]) {
      mineSeg.append(
        h(
          'button',
          {
            class: state.mine === mine ? 'on' : '',
            onclick: () => {
              if (mine && !requireLogin(t('psd.loginReason'))) return;
              state.mine = mine;
              renderMine();
              syncUrl();
              reload();
            },
          },
          label,
        ),
      );
    }
  };
  search.addEventListener(
    'input',
    debounce(() => {
      state.q = search.value.trim();
      syncUrl();
      reload();
    }, 300),
  );
  renderMine();
  reload();
  // 올리기 목록에서 PSD 를 다 올리면 목록을 새로 읽음
  const onChanged = debounce(reload, 800);
  window.addEventListener('psd:changed', onChanged);
  return {
    destroy: () => {
      grid?.destroy();
      window.removeEventListener('psd:changed', onChanged);
    },
  };
}

/** 예전 주소 (#/psd/:id, 디스코드 DM) → 붙은 레퍼런스 · 에셋 화면으로 */
export function mountPsd(root, _params, { id, navigate }) {
  root.append(spinner());
  api
    .get(`/api/psd/${id}`)
    .then(({ item }) => navigate(item.target?.path ?? '#/psd'))
    .catch((err) => clear(root).append(emptyState(err.message)));
  return {};
}

// ── 받기 ────────────────────────────────────────────────

/** 큰 파일이라 브라우저가 직접 받게 함 (이어받기 됨). 먼저 HEAD 로 권한 · 혼잡을 확인 */
async function startDownload(p, btn) {
  btn.disabled = true;
  try {
    const href = api.url(`/api/psd/${p.id}/download`);
    const res = await fetch(href, { method: 'HEAD', credentials: 'include' });
    if (!res.ok) {
      let msg = t('error.download', { status: res.status });
      if (res.status === 429) msg = t('psd.busy');
      else if (res.status === 403) msg = t('psd.noAccess');
      else if (res.status === 409) msg = t('psd.storing');
      throw new ApiError(msg, res.status);
    }
    const a = h('a', { href, download: p.file.name, hidden: true });
    document.body.append(a);
    a.click();
    a.remove();
    toast(t('psd.downloadStarted'), 'ok');
  } catch (err) {
    handleApiError(err);
  } finally {
    setTimeout(() => (btn.disabled = false), 1500);
  }
}

function accessBox(p, rerender) {
  const a = p.access ?? { canDownload: false, reason: 'login' };
  const box = h('div.psd-access');
  if (a.canDownload) {
    const btn = h('button.btn.primary', { onclick: () => startDownload(p, btn) }, t('psd.download'), h('span.faint', ` ${size(p.file.size)}`));
    box.append(btn);
    if (a.reason === 'admin') box.append(h('p.psd-lock.soft', t('psd.reason.admin')));
    return box;
  }
  const lock = (text) => box.append(h('p.psd-lock', text));
  switch (a.reason) {
    case 'login':
      box.append(h('button.btn', { onclick: () => requireLogin(t('psd.loginReason')) }, t('psd.loginToDownload')));
      break;
    case 'not_ready':
      lock(p.status === 'failed' ? `⚠️ ${p.statusError ?? t('psd.failedShort')}` : t('psd.storing'));
      break;
    case 'members_only':
      lock(t('psd.reason.members'));
      break;
    case 'roles_only':
      lock(t('psd.reason.roles', { roles: p.roles.map((r) => r.name).join(', ') }));
      break;
    case 'pending':
      lock(t('psd.reason.pending'));
      break;
    case 'denied':
      lock(t('psd.reason.denied'));
      break;
    case 'private':
      lock(t('psd.reason.private'));
      break;
    default:
      if (!a.canRequest) lock(t('psd.reason.users'));
  }
  if (a.canRequest) {
    const note = h('textarea.form-input.area', { rows: 2, maxlength: 300, placeholder: t('psd.requestNote') });
    const send = h(
      'button.btn.primary',
      {
        onclick: async () => {
          send.disabled = true;
          try {
            await api.post(`/api/psd/${p.id}/request`, { note: note.value });
            toast(t('psd.requested'), 'ok');
            p.access = { ...a, canRequest: false, reason: 'pending' };
            rerender();
          } catch (err) {
            handleApiError(err);
            send.disabled = false;
          }
        },
      },
      t('psd.request'),
    );
    box.append(h('p.psd-lock', t('psd.reason.request')), note, send);
  }
  return box;
}

// ── 레퍼런스 · 에셋 화면의 PSD 칸 ───────────────────────

/**
 * type: 'ref' | 'resource'. 붙은 PSD 가 있으면 받기 · 신청 · 관리, 없으면 (붙일 수 있는 사람에게) 붙이기 버튼.
 * 돌려준 요소의 dataset.has 가 '1' 이면 PSD 가 붙어 있음 (지울 때 안내용).
 */
export function psdBox(type, id) {
  const el = h('div.psd-box', { hidden: true });
  if (!psdInfo()?.enabled) return el;
  let poll = null;
  let last = null;
  let seen = false;
  const load = async () => {
    clearTimeout(poll);
    try {
      render((last = await api.get(`/api/psd/for/${type}/${id}`)));
    } catch {
      el.hidden = true;
    }
  };
  // 올리기 목록이 바뀌면 다시 그리고, 이곳에 붙일 PSD 를 다 올리면 다시 읽음 (화면을 떠나면 그만 들음)
  const onQueue = (e) => {
    seen ||= el.isConnected;
    if (seen && !el.isConnected) {
      window.removeEventListener('psd:queue', onQueue);
      window.removeEventListener('psd:changed', onQueue);
      return;
    }
    if (e.type === 'psd:changed') {
      if (e.detail?.key === `${type}:${id}`) load();
    } else if (last && !last.item) {
      render(last);
    }
  };
  window.addEventListener('psd:queue', onQueue);
  window.addEventListener('psd:changed', onQueue);
  function render({ item, canAttach, title }) {
    clear(el);
    el.dataset.has = item ? '1' : '';
    const queued = !item && queuedFor(type, id);
    if (!item && !canAttach && !queued) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    if (queued) {
      el.dataset.has = '1';
      el.append(h('div.field-label', 'PSD'), h('p.hint', t('psd.q.here', { name: queued.file.name })));
      return;
    }
    if (!item) {
      el.append(
        h('div.field-label', 'PSD'),
        h('p.hint', t('psd.attachHint')),
        h('button.btn.sm', { onclick: () => openPsdAttach(type, id, { title }) }, t('psd.attach')),
      );
      return;
    }
    const p = item;
    const head = h(
      'div.psd-box-head',
      ...[
        h('b', `${fileExt(p)} · ${size(p.file.size)}`),
        h('span.psd-chip', { title: t(`psd.visHint.${p.visibility}`) }, visLabel(p.visibility)),
        p.visibility === 'roles' && p.roles.length ? h('span.faint', p.roles.map((r) => r.name).join(', ')) : null,
        h('span.faint', `⬇ ${p.downloads}`),
      ].filter(Boolean),
    );
    el.append(
      ...[
        h('div.field-label', 'PSD'),
        head,
        accessBox(p, () => render({ item: p, canAttach: false })),
        p.visibility !== 'public' ? adminNotice() : null,
        p.access?.canManage ? h('button.btn.sm', { onclick: () => openPsdManage(p, { onChange: load }) }, t('psd.manage')) : null,
      ].filter(Boolean),
    );
    // 텔레그램에 보관하는 동안은 5초마다 다시 확인
    if (p.status === 'storing') poll = setTimeout(() => el.isConnected && load(), 5000);
  }
  load();
  return el;
}

// ── 관리: 공개 범위, 받을 사람, 기록, 지우기 ─────────────

function openPsdManage(p, { onChange }) {
  openOverlay(
    (close) => {
      const wrap = h('div.psd-manage', h('h3', t('psd.manageTitle', { title: p.title })), h('p.hint', `${p.file.name} · ${size(p.file.size)}`));

      // 공개 범위
      const vis = visibilityPicker(p.visibility, p.roleIds);
      const save = h(
        'button.btn.primary',
        {
          type: 'button',
          onclick: async () => {
            save.disabled = true;
            try {
              await api.post(`/api/psd/${p.id}`, { visibility: vis.value(), roleIds: vis.roles() });
              toast(t('psd.saved'), 'ok');
              onChange?.();
            } catch (err) {
              handleApiError(err);
            } finally {
              save.disabled = false;
            }
          },
        },
        t('psd.save'),
      );
      wrap.append(field('Access', vis.el), h('div.row.form-actions', save));

      // 받을 수 있는 사람 (지정 · 신청)
      const people = h('div.psd-people', spinner());
      const refreshPeople = async () => {
        try {
          const { items } = await api.get(`/api/psd/${p.id}/access`);
          clear(people);
          if (!items.length) people.append(h('p.faint', t('psd.noPeople')));
          for (const it of items) {
            const act = (action) => async () => {
              try {
                await api.post(`/api/psd/${p.id}/access`, { userId: it.user.id, action });
                refreshPeople();
              } catch (err) {
                handleApiError(err);
              }
            };
            people.append(
              h(
                'div.psd-person',
                ...[
                  h('img', { src: avatarSrc(it.user.avatarUrl), alt: '' }),
                  h('div.psd-person-name', ...[h('b', it.user.name ?? it.user.id), it.note ? h('span.faint', `“${it.note}”`) : null].filter(Boolean)),
                  h('span', { class: `psd-status ${it.status}` }, t(`psd.status.${it.status}`)),
                  it.status !== 'granted' ? h('button.btn.sm.primary', { type: 'button', onclick: act('grant') }, t('psd.grant')) : null,
                  it.status === 'pending' ? h('button.btn.sm', { type: 'button', onclick: act('deny') }, t('psd.deny')) : null,
                  h('button.btn.sm.ghost', { type: 'button', onclick: act('remove'), title: t('psd.remove') }, '×'),
                ].filter(Boolean),
              ),
            );
          }
        } catch (err) {
          clear(people).append(h('p.faint', err.message));
        }
      };
      const picker = userPicker(async (u) => {
        try {
          await api.post(`/api/psd/${p.id}/access`, { userId: u.id, action: 'grant' });
          refreshPeople();
        } catch (err) {
          handleApiError(err);
        }
      });
      wrap.append(h('h4', t('psd.people')), h('p.hint', t('psd.peopleHint')), picker, people);
      refreshPeople();

      // 다운로드 기록
      const log = h('div.psd-log');
      const showLog = async () => {
        clear(log).append(spinner());
        try {
          const { items } = await api.get(`/api/psd/${p.id}/downloads`);
          clear(log);
          if (!items.length) log.append(h('p.faint', t('psd.noLog')));
          for (const it of items) log.append(h('div.psd-log-row', h('img', { src: avatarSrc(it.user.avatarUrl), alt: '' }), h('span', it.user.name ?? it.user.id), h('span.faint', fmtDate(it.at))));
        } catch (err) {
          clear(log).append(h('p.faint', err.message));
        }
      };
      log.append(h('button.btn.sm', { type: 'button', onclick: showLog }, t('psd.showLog')));
      wrap.append(h('h4', t('psd.log')), h('p.hint', t('psd.logHint')), log);

      // PSD 만 지우기 (레퍼런스 · 에셋은 그대로)
      wrap.append(
        h(
          'div.row.form-actions',
          h(
            'button.btn.danger',
            {
              type: 'button',
              onclick: async () => {
                if (!window.confirm(t('psd.deleteConfirm'))) return;
                try {
                  await api.post(`/api/psd/${p.id}/delete`);
                  toast(t('psd.deleted'), 'ok');
                  close();
                  onChange?.();
                } catch (err) {
                  handleApiError(err);
                }
              },
            },
            t('psd.deletePsd'),
          ),
        ),
      );
      return wrap;
    },
    { className: 'panel' },
  );
}

// ── 고르기 도구 ─────────────────────────────────────────

/** 공개 범위 + (역할을 고르는 경우) 역할 */
function visibilityPicker(initial = 'members', initialRoles = [], onChange = () => undefined) {
  let value = initial;
  const roles = new Set(initialRoles);
  const list = h('div.psd-vis');
  const roleRow = h('div.tag-list.psd-roles');
  const notice = adminNotice();
  const render = () => {
    clear(list);
    for (const v of VISIBILITIES) {
      list.append(
        h(
          'button',
          {
            type: 'button',
            class: v === value ? 'on' : '',
            onclick: () => {
              value = v;
              render();
            },
          },
          h('b', visLabel(v)),
          h('span', t(`psd.visHint.${v}`)),
        ),
      );
    }
    roleRow.hidden = value !== 'roles';
    notice.hidden = value === 'public';
    onChange(value);
  };
  api
    .get('/api/psd/roles')
    .then(({ roles: all }) => {
      clear(roleRow);
      if (!all.length) roleRow.append(h('span.faint', t('psd.noRoles')));
      for (const r of all) {
        const chip = h(
          'button.chip',
          {
            type: 'button',
            class: roles.has(r.id) ? 'on' : '',
            style: r.color ? { '--role': `#${r.color.toString(16).padStart(6, '0')}` } : null,
            onclick: () => {
              if (roles.has(r.id)) roles.delete(r.id);
              else roles.add(r.id);
              chip.classList.toggle('on', roles.has(r.id));
            },
          },
          r.name,
        );
        roleRow.append(chip);
      }
    })
    .catch(() => clear(roleRow).append(h('span.faint', t('psd.noRoles'))));
  render();
  return { el: h('div', list, roleRow, notice), value: () => value, roles: () => [...roles] };
}

/** 디스코드 서버 멤버를 이름으로 찾아 고르기 */
function userPicker(onPick) {
  const input = h('input.form-input', { type: 'search', placeholder: t('psd.findPeople'), 'aria-label': t('psd.findPeople') });
  const out = h('div.psd-found');
  input.addEventListener(
    'input',
    debounce(async () => {
      const q = input.value.trim();
      clear(out);
      if (!q) return;
      try {
        const { users } = await api.get('/api/psd/members', { q });
        if (!users.length) out.append(h('span.faint', t('psd.noFound')));
        for (const u of users) {
          out.append(
            h(
              'button.psd-found-item',
              {
                type: 'button',
                onclick: () => {
                  onPick(u);
                  input.value = '';
                  clear(out);
                },
              },
              h('img', { src: avatarSrc(u.avatarUrl), alt: '' }),
              h('b', u.name),
              h('span.faint', `@${u.username}`),
            ),
          );
        }
      } catch (err) {
        out.append(h('span.faint', err.message));
      }
    }, 300),
  );
  return h('div.psd-picker', input, out);
}

/**
 * 공개 범위 + 받을 사람 입력칸 (붙이기 창, 레퍼런스 · 에셋 올리기 창에서 같이 씀).
 * value() 는 { visibility, roleIds, userIds }, check() 는 문제가 있으면 오류 문구.
 */
export function psdAccessFields() {
  const chosen = new Map();
  const chosenRow = h('div.tag-list');
  const renderChosen = () => {
    clear(chosenRow);
    for (const u of chosen.values()) {
      chosenRow.append(
        h(
          'button.chip.on',
          {
            type: 'button',
            title: t('psd.remove'),
            onclick: () => {
              chosen.delete(u.id);
              renderChosen();
            },
          },
          `${u.name} ×`,
        ),
      );
    }
  };
  const peopleField = field(
    'People',
    h(
      'div',
      userPicker((u) => {
        chosen.set(u.id, u);
        renderChosen();
      }),
      chosenRow,
    ),
    t('psd.peopleUploadHint'),
  );
  const vis = visibilityPicker('members', [], (v) => {
    peopleField.hidden = v !== 'users' && v !== 'request';
  });
  return {
    el: h('div.psd-fields', field('PSD access', vis.el), peopleField),
    value: () => ({ visibility: vis.value(), roleIds: vis.roles(), userIds: [...chosen.keys()] }),
    check: () => (vis.value() === 'roles' && !vis.roles().length ? t('psd.needRoles') : null),
  };
}

/**
 * PSD 를 조각으로 나눠 올리고 레퍼런스 · 에셋에 붙임.
 * target: { refId } 또는 { resourceId }. job.cancelled 를 true 로 바꾸면 멈춤.
 */
export async function uploadPsd(target, file, access, { progress, job = {} } = {}) {
  const { id, chunkBytes } = await api.post('/api/psd/uploads', { fileName: file.name, size: file.size, ...target });
  job.id = id;
  const leave = (e) => {
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', leave);
  try {
    let offset = 0;
    const started = Date.now();
    progress?.set(0, file.size);
    while (offset < file.size) {
      if (job.cancelled) throw new Error('cancelled');
      const end = Math.min(offset + chunkBytes, file.size);
      let tries = 0;
      for (;;) {
        try {
          const res = await fetch(api.url(`/api/psd/uploads/${id}/chunk`, { offset }), {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file.slice(offset, end),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new ApiError(data?.error || t('error.request', { status: res.status }), res.status, data?.code);
          offset = data.received;
          break;
        } catch (err) {
          // 잠깐 끊긴 거면 같은 조각을 다시 보냄 (서버는 같은 조각을 두 번 받아도 괜찮음)
          const retry = !(err instanceof ApiError) || err.status >= 500;
          if (!retry || ++tries > 5 || job.cancelled) throw err;
          progress?.set(offset, file.size, t('psd.retrying', { n: tries }));
          await new Promise((r) => setTimeout(r, 2000 * tries));
        }
      }
      const secs = (Date.now() - started) / 1000;
      const speed = offset / Math.max(secs, 0.5);
      const left = Math.max(0, (file.size - offset) / Math.max(speed, 1));
      progress?.set(offset, file.size, `PSD ${size(offset)} / ${size(file.size)} · ${fmtBytes(speed)}/s · ${t('psd.left', { m: Math.ceil(left / 60) })}`);
    }
    progress?.set(file.size, file.size, t('psd.finishing'));
    const { item } = await api.post(`/api/psd/uploads/${id}/finish`, access);
    job.id = null;
    return item;
  } catch (err) {
    if (job.id) api.post(`/api/psd/uploads/${job.id}/cancel`).catch(() => undefined);
    job.id = null;
    throw err;
  } finally {
    window.removeEventListener('beforeunload', leave);
  }
}

/** 드롭 존 하나: 누르거나 끌어다 놓아서 PSD 고르기 */
export function psdFilePicker(onPick) {
  const info = psdInfo();
  const exts = info?.extensions ?? ['.psd', '.psb', '.zip', '.7z', '.rar'];
  let file = null;
  const input = h('input', { type: 'file', accept: exts.join(','), hidden: true });
  const inner = h('div.drop-inner');
  const zone = h('button.drop-zone.psd-drop', { type: 'button', onclick: () => input.click() }, inner);
  const render = () =>
    clear(inner).append(
      file ? h('b', `${file.name} · ${size(file.size)}`) : h('b', t('psd.pickFile')),
      h('span.hint', file ? t('psd.change') : t('psd.fileHint', { exts: exts.join(' '), max: size(info?.maxBytes ?? 0) })),
    );
  const set = (f) => {
    if (!f) return;
    const problem = psdFileProblem(f);
    if (problem) return toast(problem, 'error');
    file = f;
    render();
    onPick?.(f);
  };
  input.addEventListener('change', () => set(input.files?.[0]));
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    zone.classList.remove('over');
    set(e.dataTransfer?.files?.[0]);
  });
  render();
  return { el: h('div', input, zone), file: () => file };
}

// ── 올리기 목록: 뒤에서 하나씩 차례로 올림 ──────────────
// 창을 닫거나 다른 페이지로 옮겨도 계속 올라감 (브라우저 탭만 열려 있으면 됨). 오른쪽 아래에 진행 상황.

const queue = { jobs: [], running: false, panel: null, collapsed: false };
const ACTIVE = new Set(['waiting', 'uploading']);
const keyOf = (target) => (target.refId ? `ref:${target.refId}` : `resource:${target.resourceId}`);

function leaveGuard(e) {
  e.preventDefault();
  e.returnValue = '';
}

function queueChanged() {
  const busy = queue.jobs.some((j) => ACTIVE.has(j.state));
  window.removeEventListener('beforeunload', leaveGuard);
  if (busy) window.addEventListener('beforeunload', leaveGuard);
  // 다 끝나면 몇 초 뒤 접어서 화면을 덜 가림 (실패한 게 있으면 펼친 채로)
  clearTimeout(queue.foldTimer);
  if (!busy && queue.jobs.length && !queue.jobs.some((j) => j.state === 'failed')) {
    queue.foldTimer = setTimeout(() => {
      queue.collapsed = true;
      renderQueue();
    }, 6000);
  }
  renderQueue();
  window.dispatchEvent(new CustomEvent('psd:queue'));
}

/** 이 레퍼런스 · 에셋에 붙이려고 올리는 중이거나 차례를 기다리는 PSD */
export const queuedFor = (type, id) => queue.jobs.find((j) => j.key === `${type}:${id}` && ACTIVE.has(j.state)) ?? null;

/** PSD 를 올리기 목록에 넣음. target: { refId } 또는 { resourceId } */
export function queuePsd(target, file, access, { title, path } = {}) {
  queue.jobs.push({ key: keyOf(target), target, file, access, title: title || file.name, path, state: 'waiting', done: 0, text: '', ctl: {}, waits: 0 });
  queue.collapsed = false;
  queueChanged();
  runQueue();
}

async function runQueue() {
  if (queue.running) return;
  queue.running = true;
  try {
    for (let job; (job = queue.jobs.find((j) => j.state === 'waiting')); ) {
      job.state = 'uploading';
      job.ctl = {};
      job.done = 0;
      job.text = '';
      queueChanged();
      try {
        job.item = await uploadPsd(job.target, job.file, job.access, {
          job: job.ctl,
          progress: {
            set(done, _total, text) {
              job.done = done;
              job.text = text ?? '';
              updateRow(job);
            },
            hide() {},
          },
        });
        job.state = 'done';
        window.dispatchEvent(new CustomEvent('psd:changed', { detail: { key: job.key } }));
      } catch (err) {
        if (job.ctl.cancelled || err?.message === 'cancelled') {
          job.state = 'cancelled';
        } else if (err instanceof ApiError && err.status === 429 && job.waits < 30) {
          // 너무 자주 올리거나 다른 사람들이 올리는 중이면 잠깐 기다렸다가 다시
          job.waits++;
          job.state = 'waiting';
          job.text = t('psd.q.busy');
          queueChanged();
          await new Promise((r) => setTimeout(r, 20_000));
          continue;
        } else {
          job.state = 'failed';
          // 서버가 거절한 이유는 그대로, 그 밖(연결 끊김, 파일을 못 읽음)은 알아듣기 쉬운 말로
          job.error = err instanceof ApiError ? err.message : t('psd.q.netFail');
        }
      }
      queueChanged();
    }
  } finally {
    queue.running = false;
  }
}

function cancelJob(job) {
  if (job.state === 'uploading') {
    if (!window.confirm(t('psd.cancelConfirm'))) return;
    job.ctl.cancelled = true;
    job.text = t('psd.q.cancelling');
    updateRow(job);
  } else if (job.state === 'waiting') {
    job.state = 'cancelled';
    queueChanged();
  }
}

function retryJob(job) {
  Object.assign(job, { state: 'waiting', error: null, done: 0, text: '', waits: 0 });
  queueChanged();
  runQueue();
}

function statusText(job) {
  switch (job.state) {
    case 'waiting':
      return job.text || t('psd.q.waiting');
    case 'uploading':
      return job.text || t('psd.sending');
    case 'done':
      return t('psd.q.done');
    case 'cancelled':
      return t('psd.q.cancelled');
    default:
      return `⚠️ ${job.error ?? ''}`;
  }
}

function updateRow(job) {
  if (!job.ui) return;
  job.ui.bar.hidden = job.state !== 'uploading';
  job.ui.bar.firstChild.style.width = `${Math.round((job.done / Math.max(job.file.size, 1)) * 100)}%`;
  job.ui.status.textContent = statusText(job);
}

function queueRow(job) {
  const bar = h('div.psd-bar', h('i'));
  const status = h('span.psd-queue-status');
  job.ui = { bar, status };
  const name = job.path && job.state === 'done' ? h('a', { href: job.path }, job.title) : h('b', job.title);
  const actions = [];
  if (ACTIVE.has(job.state)) actions.push(h('button.btn.sm.ghost', { type: 'button', title: t('psd.q.cancel'), 'aria-label': t('psd.q.cancel'), onclick: () => cancelJob(job) }, '×'));
  if (job.state === 'failed' || job.state === 'cancelled') actions.push(h('button.btn.sm', { type: 'button', onclick: () => retryJob(job) }, t('psd.q.retry')));
  const row = h(
    'div.psd-queue-row',
    { dataset: { state: job.state } },
    h('div.psd-queue-top', h('div.psd-queue-name', name, h('span.faint', `${job.file.name} · ${size(job.file.size)}`)), ...actions),
    bar,
    status,
  );
  updateRow(job);
  return row;
}

function renderQueue() {
  const jobs = queue.jobs;
  if (!jobs.length) {
    queue.panel?.remove();
    queue.panel = null;
    return;
  }
  if (!queue.panel) {
    queue.panel = h('section.psd-queue', { 'aria-label': t('psd.q.title') });
    document.body.append(queue.panel);
  }
  const busy = jobs.filter((j) => ACTIVE.has(j.state)).length;
  const done = jobs.filter((j) => j.state === 'done').length;
  const failed = jobs.filter((j) => j.state === 'failed').length;
  const head = h(
    'div.psd-queue-head',
    h(
      'button.psd-queue-toggle',
      {
        type: 'button',
        'aria-expanded': String(!queue.collapsed),
        onclick: () => {
          queue.collapsed = !queue.collapsed;
          renderQueue();
        },
      },
      h('b', t('psd.q.title')),
      h('span.faint', busy ? t('psd.q.count', { done, all: done + busy }) : failed ? t('psd.q.someFailed', { n: failed }) : t('psd.q.allDone')),
      h('span.psd-queue-caret', queue.collapsed ? '▴' : '▾'),
    ),
    busy
      ? null
      : h(
          'button.btn.sm.ghost',
          {
            type: 'button',
            title: t('psd.q.close'),
            'aria-label': t('psd.q.close'),
            onclick: () => {
              queue.jobs = [];
              queueChanged();
            },
          },
          '×',
        ),
  );
  const body = h('div.psd-queue-body', { hidden: queue.collapsed }, h('div.psd-queue-list', ...jobs.map(queueRow)), busy ? h('p.psd-queue-note', t('psd.q.keepTab')) : null);
  clear(queue.panel).append(head, body);
}

// ── 이미 있는 레퍼런스 · 에셋에 PSD 하나 붙이기 ─────────

export function openPsdAttach(type, id, { title, onDone } = {}) {
  if (!requireLogin(t('psd.loginReason'))) return;
  const info = psdInfo();
  if (!info?.available) return void toast(t('psd.unavailable'), 'error');
  openOverlay(
    (close) => {
      const picker = psdFilePicker();
      const access = psdAccessFields();
      return h(
        'form.edit-form',
        {
          onsubmit: (e) => {
            e.preventDefault();
            const file = picker.file();
            if (!file) return toast(t('psd.needFile'), 'error');
            const problem = access.check();
            if (problem) return toast(problem, 'error');
            if (queuedFor(type, id)) return toast(t('psd.q.already'), 'error');
            queuePsd(type === 'ref' ? { refId: id } : { resourceId: id }, file, access.value(), {
              title: title || `#${id}`,
              path: type === 'ref' ? `#/ref/${id}` : `#/res/${id}`,
            });
            toast(t('psd.q.added'), 'ok');
            close();
            onDone?.();
          },
        },
        h('h3', t('psd.attachTitle')),
        h('p.muted', t('psd.uploadLead')),
        picker.el,
        access.el,
        h('div.row.form-actions', h('button.btn', { type: 'button', onclick: close }, t('edit.cancel')), h('button.btn.primary', { type: 'submit' }, t('psd.submit'))),
      );
    },
    { className: 'panel' },
  );
}

// ── PSD 여러 개 한꺼번에 붙이기 ─────────────────────────

/** 파일 이름과 제목이 얼마나 비슷한지 (0 ~ 1) */
const normName = (s) =>
  (s ?? '')
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
function nameScore(fileName, title) {
  const a = normName(fileName);
  const b = normName(title);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = a.replace(/ /g, '');
  const B = b.replace(/ /g, '');
  if (A === B) return 1;
  if (Math.min(A.length, B.length) >= 3 && (A.includes(B) || B.includes(A))) return 0.8;
  const ta = new Set(a.split(' ').filter((w) => w.length > 1));
  const tb = new Set(b.split(' ').filter((w) => w.length > 1));
  if (!ta.size || !tb.size) return 0;
  return [...ta].filter((w) => tb.has(w)).length / Math.max(ta.size, tb.size);
}

export function openPsdBulk() {
  if (!requireLogin(t('psd.loginReason'))) return;
  const info = psdInfo();
  if (!info?.available) return void toast(t('psd.unavailable'), 'error');
  openOverlay(
    (close) => {
      const exts = info.extensions ?? ['.psd', '.psb'];
      const rows = [];
      let targets = null;
      const tKey = (tg) => `${tg.type}:${tg.id}`;
      const list = h('div.psd-bulk-list');
      const access = psdAccessFields();
      const submit = h('button.btn.primary', { type: 'submit', disabled: true }, t('psd.bulk.submit', { n: 0 }));
      const input = h('input', { type: 'file', multiple: true, accept: exts.join(','), hidden: true });
      const zone = h(
        'button.drop-zone.psd-drop',
        { type: 'button', onclick: () => input.click() },
        h('div.drop-inner', h('b', t('psd.bulk.pick')), h('span.hint', t('psd.fileHint', { exts: exts.join(' '), max: size(info.maxBytes ?? 0) }))),
      );
      const body = h('div', spinner());

      const label = (tg) => `${tg.type === 'ref' ? 'Reference' : 'Asset'} #${tg.id} · ${tg.title || t('psd.bulk.untitled')}`;
      const used = (except) => new Set(rows.filter((r) => r !== except && r.select.value).map((r) => r.select.value));

      const refresh = () => {
        const counts = new Map();
        for (const r of rows) if (r.select.value) counts.set(r.select.value, (counts.get(r.select.value) ?? 0) + 1);
        for (const r of rows) {
          const tg = targets.find((x) => tKey(x) === r.select.value);
          clear(r.thumb).append(tg?.preview ? h('img', { src: tg.preview.url, alt: '' }) : h('span.res-ext', tg ? '—' : '?'));
          r.row.classList.toggle('bad', !r.select.value || counts.get(r.select.value) > 1);
        }
        submit.disabled = !rows.length;
        submit.textContent = t('psd.bulk.submit', { n: rows.length });
      };

      const addFiles = (files) => {
        for (const f of files) {
          const problem = psdFileProblem(f);
          if (problem) {
            toast(`${f.name}: ${problem}`, 'error');
            continue;
          }
          if (rows.some((r) => r.file.name === f.name && r.file.size === f.size)) continue;
          const select = h('select.form-input', { 'aria-label': t('psd.bulk.choose') }, h('option', { value: '' }, t('psd.bulk.choose')), ...targets.map((tg) => h('option', { value: tKey(tg) }, label(tg))));
          // 파일 이름과 제목이 비슷한 곳을 미리 골라 둠 (다른 파일이 고른 곳은 빼고)
          const taken = used(null);
          let best = null;
          let bestScore = 0.5;
          for (const tg of targets) {
            if (taken.has(tKey(tg))) continue;
            const sc = nameScore(f.name, tg.title);
            if (sc > bestScore) [best, bestScore] = [tg, sc];
          }
          if (best) select.value = tKey(best);
          const r = { file: f, select, thumb: h('div.psd-bulk-thumb') };
          r.row = h(
            'div.psd-bulk-row',
            r.thumb,
            h('div.psd-bulk-main', h('div.psd-bulk-file', h('b', f.name), h('span.faint', ` ${size(f.size)}`)), select),
            h(
              'button.btn.sm.ghost',
              {
                type: 'button',
                title: t('psd.remove'),
                'aria-label': t('psd.remove'),
                onclick: () => {
                  rows.splice(rows.indexOf(r), 1);
                  r.row.remove();
                  refresh();
                },
              },
              '×',
            ),
          );
          select.addEventListener('change', refresh);
          rows.push(r);
          list.append(r.row);
        }
        refresh();
      };

      input.addEventListener('change', () => {
        addFiles([...(input.files ?? [])]);
        input.value = '';
      });
      zone.addEventListener('dragover', (e) => {
        e.preventDefault();
        zone.classList.add('over');
      });
      zone.addEventListener('dragleave', () => zone.classList.remove('over'));
      zone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.remove('over');
        addFiles([...(e.dataTransfer?.files ?? [])]);
      });

      api
        .get('/api/psd/targets')
        .then(({ items }) => {
          // 지금 올리기 목록에 있는 곳은 뺌
          targets = items.filter((tg) => !queuedFor(tg.type, tg.id));
          if (!targets.length) return void clear(body).append(emptyState(t('psd.bulk.none')));
          clear(body).append(zone, input, list, access.el, h('p.hint', t('psd.bulk.accessHint')));
        })
        .catch((err) => clear(body).append(emptyState(err.message)));

      return h(
        'form.edit-form.psd-bulk',
        {
          onsubmit: (e) => {
            e.preventDefault();
            if (!rows.length) return;
            refresh();
            if (rows.some((r) => !r.select.value)) return toast(t('psd.bulk.needTarget'), 'error');
            if (new Set(rows.map((r) => r.select.value)).size !== rows.length) return toast(t('psd.bulk.sameTarget'), 'error');
            const problem = access.check();
            if (problem) return toast(problem, 'error');
            const value = access.value();
            for (const r of rows) {
              const tg = targets.find((x) => tKey(x) === r.select.value);
              queuePsd(tg.type === 'ref' ? { refId: tg.id } : { resourceId: tg.id }, r.file, value, { title: tg.title || `#${tg.id}`, path: tg.path });
            }
            toast(t('psd.bulk.queued', { n: rows.length }), 'ok');
            close();
          },
        },
        h('h3', t('psd.bulk.title')),
        h('p.muted', t('psd.bulk.lead')),
        body,
        h('div.row.form-actions', h('button.btn', { type: 'button', onclick: close }, t('edit.cancel')), submit),
      );
    },
    { className: 'panel' },
  );
}

function field(label, control, hint) {
  const tag = control.matches('input, textarea, select') ? 'label.form-field' : 'div.form-field';
  return h(tag, h('span.form-label', label), control, hint ? h('span.hint', hint) : null);
}
