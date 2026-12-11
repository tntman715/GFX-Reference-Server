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
  root.append(h('div.page-head', h('div', h('h1', 'PSD'), h('p', t('psd.lead', { max: size(info?.maxBytes ?? 0) })))), h('div.res-toolbar', search, mineSeg), results);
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
  return { destroy: () => grid?.destroy() };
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
  const load = async () => {
    clearTimeout(poll);
    try {
      render(await api.get(`/api/psd/for/${type}/${id}`));
    } catch {
      el.hidden = true;
    }
  };
  function render({ item, canAttach }) {
    clear(el);
    el.dataset.has = item ? '1' : '';
    if (!item && !canAttach) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    if (!item) {
      el.append(
        h('div.field-label', 'PSD'),
        h('p.hint', t('psd.attachHint')),
        h('button.btn.sm', { onclick: () => openPsdAttach(type, id, { onDone: load }) }, t('psd.attach')),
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

/** 진행 막대 */
export function psdProgress() {
  const bar = h('div.psd-bar', h('i'));
  const label = h('span.hint');
  const el = h('div.psd-progress', { hidden: true }, bar, label);
  return {
    el,
    set(done, total, text) {
      el.hidden = false;
      bar.firstChild.style.width = `${Math.round((done / Math.max(total, 1)) * 100)}%`;
      label.textContent = text ?? `${size(done)} / ${size(total)} (${Math.round((done / Math.max(total, 1)) * 100)}%)`;
    },
    hide() {
      el.hidden = true;
    },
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

/** 이미 있는 레퍼런스 · 에셋에 PSD 붙이기 */
export function openPsdAttach(type, id, { onDone } = {}) {
  if (!requireLogin(t('psd.loginReason'))) return;
  const info = psdInfo();
  if (!info?.available) return void toast(t('psd.unavailable'), 'error');
  const job = {};
  openOverlay(
    (close) => {
      const picker = psdFilePicker();
      const access = psdAccessFields();
      const progress = psdProgress();
      const submit = h('button.btn.primary', { type: 'submit' }, t('psd.submit'));
      return h(
        'form.edit-form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            if (submit.disabled) return;
            const file = picker.file();
            if (!file) return toast(t('psd.needFile'), 'error');
            const problem = access.check();
            if (problem) return toast(problem, 'error');
            submit.disabled = true;
            submit.textContent = t('psd.sending');
            try {
              const item = await uploadPsd(type === 'ref' ? { refId: id } : { resourceId: id }, file, access.value(), { progress, job });
              toast(t('psd.done', { id: item.id }), 'ok');
              close();
              onDone?.(item);
            } catch (err) {
              if (err?.message !== 'cancelled') handleApiError(err);
              progress.hide();
            } finally {
              submit.disabled = false;
              submit.textContent = t('psd.submit');
            }
          },
        },
        h('h3', t('psd.attachTitle')),
        h('p.muted', t('psd.uploadLead')),
        picker.el,
        access.el,
        progress.el,
        h(
          'div.row.form-actions',
          h(
            'button.btn',
            {
              type: 'button',
              onclick: () => {
                if (job.id && !window.confirm(t('psd.cancelConfirm'))) return;
                close();
              },
            },
            t('edit.cancel'),
          ),
          submit,
        ),
      );
    },
    {
      className: 'panel',
      onClose: () => {
        job.cancelled = true;
      },
    },
  );
}

function field(label, control, hint) {
  const tag = control.matches('input, textarea, select') ? 'label.form-field' : 'div.form-field';
  return h(tag, h('span.form-label', label), control, hint ? h('span.hint', hint) : null);
}
