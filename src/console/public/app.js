// 前端壳：拉面板注册表 → 动态 import → 左侧列表 → 点谁渲染谁。
//
// 面板自己声明 title / order / render(el, api)。切走时调它的 dispose()（如果实现了），
// 否则那些 setInterval 会越积越多 —— 一边看日志一边切面板，很快就满屏闪。

const mainEl = document.getElementById('main');
const navList = document.getElementById('nav-list');
const navFoot = document.getElementById('nav-foot');
const bridgeDot = document.getElementById('bridge-dot');
const backChatLink = document.querySelector('.back-chat');
const WAIT_FLAG_KEY = 'yuebai-ob-waiting';

const api = {
  async get(path) {
    const res = await fetch(path, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
    return data;
  },
  async put(path, body) {
    const res = await fetch(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
    return data;
  },
  async post(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
    return data;
  },
};

window.yuebaiChat = api;

let currentDispose = null;

async function boot() {
  let panels = [];
  try {
    ({ panels } = await api.get('/api/panels'));
  } catch (error) {
    mainEl.innerHTML = `<div class="empty">拉不到面板列表：${escapeHtml(error.message)}<br>控制台后端在跑吗？</div>`;
    return;
  }

  const loaded = [];
  for (const entry of panels) {
    try {
      const mod = await import(`${entry.url}?v=${Date.now()}`);
      const def = mod.default ?? mod;
      loaded.push({ id: entry.id, url: entry.url, ...def });
    } catch (error) {
      console.error(`面板 ${entry.id} 加载失败`, error);
    }
  }

  loaded.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));

const NAV_ICONS = {
  overview: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" rx="2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="2"/></svg>',
  persona: '<svg viewBox="0 0 24 24"><path d="M12.2 4.8 C14.6 4.7, 15.7 6.5, 15.4 8.6 C15.1 10.6, 13.4 11.4, 11.6 11.2 C9.6 11, 8.6 9.3, 8.9 7.3 C9.2 5.4, 10.5 4.9, 12.2 4.8 Z"/><path d="M5.6 19.4 C6.1 15.6, 8.9 14.1, 12.1 14.2 C15.4 14.3, 18.1 15.9, 18.6 19.2"/></svg>',
  ledger: '<svg viewBox="0 0 24 24"><path d="M6.5 4.6 H17.5 C18.1 7.6, 18.0 15.6, 17.5 19.4 H6.5 C6.0 15.6, 6.1 7.6, 6.5 4.6 Z"/><path d="M9.2 9.2 H14.8 M9.2 12.8 H14.8 M9.2 16.2 H12.4"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><path d="M4.5 7.5 H19.5 M4.5 12 H19.5 M4.5 16.5 H19.5"/><circle cx="9" cy="7.5" r="2" fill="var(--nav-bg)"/><circle cx="15" cy="12" r="2" fill="var(--nav-bg)"/><circle cx="10.5" cy="16.5" r="2" fill="var(--nav-bg)"/></svg>',
  control: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="14" rx="3"/><path d="M8 10 L10.8 12.2 L8 14.4 M12.5 14.5 H16"/></svg>',
  platform: '<svg viewBox="0 0 24 24"><path d="M5.2 6.8 C5.5 4.9, 18.2 4.6, 19.1 6.5 C20 8.5, 19.6 15.2, 18.4 16.7 C17.3 18.1, 11.2 17.9, 9.2 18.1 L5.6 20.4 C5.4 18.8, 5.6 17.5, 5.1 16.5 C4.2 14.8, 4.7 8.8, 5.2 6.8 Z"/></svg>',
  plugins: '<svg viewBox="0 0 24 24"><path d="M12 4.5 L19 8.4 L19 15.6 L12 19.5 L5 15.6 L5 8.4 Z"/><path d="M5 8.4 L12 12.2 L19 8.4 M12 12.2 V19.5"/></svg>',
};
const FALLBACK_ICON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="6.5"/></svg>';

// 侧栏分组：面板可自己声明 navGroup；内置面板走默认映射，新丢进来的面板归到「其他面板」，不改 app.js 也能显示。
const NAV_GROUP_OF = {
  overview: '运行状态', control: '运行状态', ledger: '运行状态',
  persona: '对话与个性', settings: '对话与个性', platform: '对话与个性',
  plugins: '扩展插件',
};
const GROUP_ORDER = ['运行状态', '对话与个性', '扩展插件'];
const groupOf = (p) => p.navGroup || NAV_GROUP_OF[p.id] || '其他面板';

  const groups = new Map();
  for (const panel of loaded) {
    const g = groupOf(panel);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(panel);
  }
  const groupNames = [
    ...GROUP_ORDER.filter((g) => groups.has(g)),
    ...[...groups.keys()].filter((g) => !GROUP_ORDER.includes(g)).sort((a, b) => a.localeCompare(b, 'zh-CN')),
  ];

  navList.innerHTML = '';
  for (const g of groupNames) {
    const label = document.createElement('div');
    label.className = 'nav-group-t';
    label.textContent = g;
    navList.append(label);
    for (const panel of groups.get(g)) {
      const btn = document.createElement('button');
      btn.className = 'nv';
      btn.type = 'button';
      btn.innerHTML = `${NAV_ICONS[panel.id] ?? FALLBACK_ICON}<span>${escapeHtml(panel.title ?? panel.id)}</span>`;
      btn.dataset.id = panel.id;
      btn.addEventListener('click', () => show(panel));
      navList.append(btn);
    }
  }

  navFoot.textContent = '连接检测中…';

  const initialId = decodeURIComponent((location.hash || '').slice(1));
  if (loaded[0]) show(loaded.find((p) => p.id === initialId) ?? loaded[0]);
  window.addEventListener('hashchange', () => {
    const target = loaded.find((p) => p.id === location.hash.slice(1));
    if (target && document.querySelector(`.nv[data-id="${CSS.escape(target.id)}"]`)?.dataset.active !== 'true') {
      show(target, { updateHash: false });
    }
  });

  syncBackLink();
  refreshBridgeDot();
  setInterval(refreshBridgeDot, 5000);
}

async function syncBackLink() {
  if (!backChatLink) return;
  let waiting = false;
  try { waiting = sessionStorage.getItem(WAIT_FLAG_KEY) === '1'; } catch {}
  if (!waiting) return;
  const label = backChatLink.querySelector('span');
  try {
    const st = await api.get('/api/onboarding/status');
    if (st?.dsh?.ready) {
      try { sessionStorage.removeItem(WAIT_FLAG_KEY); } catch {}
      backChatLink.href = '/';
      if (label) label.textContent = '回到聊天';
    } else {
      backChatLink.href = '/onboarding.html';
      if (label) label.textContent = '回到等待页';
    }
  } catch {
    backChatLink.href = '/onboarding.html';
    if (label) label.textContent = '回到等待页';
  }
}

async function show(panel, { updateHash = true } = {}) {
  // 面板返回值就是它的清理函数（停定时器）。不返回就说明它自己管。
  if (typeof currentDispose === 'function') {
    try {
      currentDispose();
    } catch {
      /* 面板没收干净不怪它 */
    }
  }
  currentDispose = null;

  for (const btn of navList.querySelectorAll('.nv')) {
    btn.dataset.active = String(btn.dataset.id === panel.id);
  }
  if (updateHash && location.hash !== `#${panel.id}`) {
    try { history.replaceState(null, '', `#${panel.id}`); } catch { /* file:// 等环境忽略 */ }
  }

  mainEl.innerHTML = '';
  mainEl.scrollTop = 0;
  const container = document.createElement('div');
  mainEl.append(container);

  try {
    const cleanup = await panel.render(container, api);
    if (typeof cleanup === 'function') currentDispose = cleanup;
  } catch (error) {
    container.innerHTML = `<div class="empty">渲染出错：${escapeHtml(error.message)}</div>`;
    console.error(error);
  }
}

async function refreshBridgeDot() {
  try {
    const snap = await api.get('/api/snapshot');
    const cs = snap.codeState ?? {};
    const stale = Boolean(cs.bridgeStale || cs.consoleStale);
    if (!snap.bridge?.running) {
      bridgeDot.dataset.state = 'down';
      bridgeDot.title = '桥接未运行';
      navFoot.textContent = '桥未运行';
    } else if (stale) {
      bridgeDot.dataset.state = 'stale';
      const who = [cs.bridgeStale ? '桥' : '', cs.consoleStale ? '控制台' : ''].filter(Boolean).join('和');
      const files = [...(cs.bridgeUpdatedFiles ?? []), ...(cs.consoleUpdatedFiles ?? [])].slice(0, 3).join('、');
      bridgeDot.title = `代码已更新，需重启${who}生效${files ? `（${files}）` : ''}`;
      navFoot.textContent = '待重启生效';
    } else {
      bridgeDot.dataset.state = 'up';
      bridgeDot.title = '桥接运行中（代码已是最新）';
      navFoot.textContent = '桥运行中';
    }
  } catch {
    bridgeDot.dataset.state = 'unknown';
    bridgeDot.title = '桥接运行状态未知';
    navFoot.textContent = '状态未知';
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

boot();
