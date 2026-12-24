// 左侧功能栏「轻日常陪伴生态」— 前端独立模块
// 扁平解耦：不侵入 chat.html 的 SSE 与聊天主逻辑；新增空间只需在 SPACES 注册表里添一项。

import { mountJournalView } from '/journal.js';
import { mountProfileStats } from '/profile-stats.js';

/* 初见基准日：优先读 config.json 的 about.firstMeet（YYYY-MM-DD，按北京时间算）；
   没配就取本机第一次打开信息页那天，记在 localStorage 里。不在代码里写死任何人的日期。 */
const ABOUT_FIRST_MEET_KEY = 'yuebai-first-meet';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { cache: 'no-store', ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error ?? `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** 北京时间「今天」对应的 UTC 零点时间戳（只按自然日做差）。 */
function bjTodayUtcMs() {
  const nowBj = new Date(Date.now() + 8 * 3600 * 1000);
  return Date.UTC(nowBj.getUTCFullYear(), nowBj.getUTCMonth(), nowBj.getUTCDate());
}

/** 北京时间的今天 → 「YYYY-MM-DD」。 */
function bjTodayDateStr() {
  const nowBj = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${nowBj.getUTCFullYear()}-${pad(nowBj.getUTCMonth() + 1)}-${pad(nowBj.getUTCDate())}`;
}

/** 「YYYY-MM-DD」→ UTC 零点时间戳；格式不对返回 null。 */
function parseDayUtcMs(dayStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr ?? '').trim());
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

let firstMeetDayResolved = null;
async function resolveFirstMeetDay(fallbackDay = '') {
  if (firstMeetDayResolved) return firstMeetDayResolved;
  let day = '';
  try {
    const data = await fetchJson('/api/config');
    const cfgDay = String(data?.config?.about?.firstMeet ?? '').trim();
    if (parseDayUtcMs(cfgDay) !== null) day = cfgDay;
  } catch { /* 配置接口拿不到就走统计首日或本机记录 */ }
  if (!day && parseDayUtcMs(fallbackDay) !== null) {
    day = String(fallbackDay).trim();
  }
  if (!day) {
    try { day = localStorage.getItem(ABOUT_FIRST_MEET_KEY) || ''; } catch { day = ''; }
    if (parseDayUtcMs(day) === null) {
      day = bjTodayDateStr();
      try { localStorage.setItem(ABOUT_FIRST_MEET_KEY, day); } catch { /* 写不了就每次按今天算 */ }
    }
  }
  firstMeetDayResolved = day;
  return day;
}

/** 按北京时间自然日算「相识第 N 天」（初见当天算第 1 天）。 */
function daysSince(meetUtc) {
  return Math.max(1, Math.floor((bjTodayUtcMs() - meetUtc) / 86400000) + 1);
}

const WEEKDAY_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** 1970 起的 UTC 时间戳 → 「YYYY 年 M 月 D 日」。 */
function fmtMeetDate(utcMs) {
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()} 年 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}

/** 相识纪念日候选（天）；365 天的一周年由单独一张卡展示，不放在这里以免重复。 */
const MEET_MILESTONES = [30, 50, 100, 200, 300, 500, 520, 730, 1000, 1314, 2000, 3000, 5000];

/** 算下一个「相识第 N 天」纪念日：日期 + 还剩几天 + 已经走过的进度百分比。 */
function nextMeetMilestone(dayN, meetUtc) {
  const next = MEET_MILESTONES.find((m) => m > dayN) ?? Math.ceil((dayN + 1) / 100) * 100;
  const atUtc = meetUtc + (next - 1) * 86400000;
  const pct = ((dayN - 1) / Math.max(1, next - 1)) * 100;
  return {
    days: next,
    label: next === 520 ? '相识第 520 天' : `相识第 ${next} 天`,
    atUtc,
    left: next - dayN,
    pct: Math.max(0, Math.min(100, pct)),
  };
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function fmtDateShort(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey ?? ''));
  if (!m) return String(dayKey ?? '');
  return `${Number(m[2])}月${Number(m[3])}日`;
}

function fmtMonthLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym ?? ''));
  if (!m) return String(ym ?? '');
  return `${m[1]}年${Number(m[2])}月`;
}

/* 6 种固定手账心情枚举 → 手绘小鱼印章 */
const MOOD_MAP = {
  lazy: {
    label: '摸鱼躺平',
    tone: '',
    svg: '<svg viewBox="0 0 18 18"><path d="M3 10.5 Q7 7.5 11.5 9.5 Q13.5 10.2 15 8.2 Q14.2 11.5 15.2 13 Q13 11.6 11.2 12 Q7 13.4 3 10.5 Z"/><path d="M5.5 6 Q9 5 12 6" opacity=".6"/></svg>',
  },
  happy: {
    label: '开心撒欢',
    tone: 'warm',
    svg: '<svg viewBox="0 0 18 18"><path d="M9 3.2 L10.6 6.8 L14.6 7.3 L11.6 9.9 L12.4 13.8 L9 11.8 L5.6 13.8 L6.4 9.9 L3.4 7.3 L7.4 6.8 Z"/></svg>',
  },
  quiet: {
    label: '安静发呆',
    tone: 'quiet',
    svg: '<svg viewBox="0 0 18 18"><circle cx="9" cy="9" r="5.5"/><path d="M6.8 9.2 Q9 10.6 11.2 9.2"/></svg>',
  },
  poke: {
    label: '使坏记仇',
    tone: 'warm',
    svg: '<svg viewBox="0 0 18 18"><path d="M9.5 3.2 L5.2 9.6 L9 9.6 L8.3 14.8 L13 8.3 L9.3 8.3 Z"/></svg>',
  },
  miss: {
    label: '惦记想念',
    tone: '',
    svg: '<svg viewBox="0 0 18 18"><path d="M9 14.4 C6 12.1 3.8 10 3.8 7.4 C3.8 5.6 5.2 4.3 6.8 4.3 C7.9 4.3 8.7 4.9 9 5.8 C9.3 4.9 10.1 4.3 11.2 4.3 C12.8 4.3 14.2 5.6 14.2 7.4 C14.2 10 12 12.1 9 14.4 Z"/></svg>',
  },
  sigh: {
    label: '有点叹气',
    tone: 'quiet',
    svg: '<svg viewBox="0 0 18 18"><path d="M4.2 11.2 Q6.6 9.4 9 11.2 T13.8 11.2"/><path d="M5.4 7.4 Q9 5.6 12.6 7.4" opacity=".65"/></svg>',
  },
};

function makeMoodStamp(mood) {
  const m = MOOD_MAP[mood];
  if (!m) return null;
  const badge = el('span', `mood-stamp${m.tone ? ` ${m.tone}` : ''}`);
  badge.innerHTML = m.svg;
  badge.append(el('span', '', m.label));
  return badge;
}

/* ── 空间：我们的小档案（信息页：相识第 N 天 / 初见与纪念日；以后新增模块直接往 inner 里 append） ── */
function makeMeetTile(kicker, value, sub, pct = null) {
  const tile = el('div', 'meet-tile');
  tile.append(el('div', 'meet-tile-k', kicker));
  tile.append(el('div', 'meet-tile-v', value));
  if (sub) tile.append(el('div', 'meet-tile-sub', sub));
  if (pct !== null) {
    const bar = el('div', 'meet-bar');
    const fill = el('i');
    fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
    bar.append(fill);
    tile.append(bar);
  }
  return tile;
}

function createAboutSpace(ctx) {
  let profileStatsInst = null;

  function teardownStats() {
    if (profileStatsInst) {
      profileStatsInst.destroy();
      profileStatsInst = null;
    }
  }

  return {
    id: 'about',
    title: '我们的小档案',
    sub: '相识的日子',
    icon: '<svg viewBox="0 0 24 24"><path d="M12 19.0 C8.3 16.3 5.0 13.4 5.0 9.9 C5.0 7.5 6.7 5.7 8.9 5.7 C10.3 5.7 11.5 6.5 12 7.7 C12.5 6.5 13.7 5.7 15.1 5.7 C17.3 5.7 19.0 7.5 19.0 9.9 C19.0 13.4 15.7 16.3 12 19.0 Z"/><path d="M7.6 8.8 C8.0 7.9 8.8 7.6 9.5 7.9" opacity=".6"/></svg>',
    cleanup() {
      teardownStats();
    },
    async render(root) {
      teardownStats();
      root.textContent = '';
      const inner = el('div', 'space-inner');

      const pMeta = ctx.getPrimaryPersona?.() || { name: '月白', avatarUrl: '/assets/yuebai-face.png' };
      const pName = pMeta.name || '月白';
      let statsPayload = null;
      try {
        const res = await fetch('/api/profile/stats', { cache: 'no-store' });
        if (res.ok) statsPayload = await res.json();
      } catch { /* 后端未重启时优雅降级 */ }
      const firstMeetDay = await resolveFirstMeetDay(statsPayload?.stats?.firstMetDate || '');
      const meetUtc = parseDayUtcMs(firstMeetDay) ?? bjTodayUtcMs();
      const dayN = daysSince(meetUtc);

      // 顶部名片：头像 + 名字 + 相识第 N 天
      const hero = el('section', 'meet-hero');
      const ava = el('div', 'meet-ava');
      const img = document.createElement('img');
      img.src = pMeta.avatarUrl || '/assets/yuebai-face.png';
      img.onerror = () => { if (!img.src.endsWith('/assets/yuebai-face.png')) img.src = '/assets/yuebai-face.png'; };
      img.alt = pName;
      ava.append(img);
      const info = el('div', 'meet-info');
      const row1 = el('div', 'meet-row1');
      row1.append(el('span', 'meet-name', pName));
      row1.append(el('span', 'meet-day', `相识第 ${dayN} 天`));
      const meta = el('div', 'meet-meta', `初见于 ${fmtMeetDate(meetUtc)}`);
      info.append(row1, meta);
      hero.append(ava, info);
      inner.append(hero);

      // 名片副行：小本本几条 · 表情包几枚（两边接口独立，谁不可用就不显示谁）
      (async () => {
        const [jotsRes, stickersRes] = await Promise.allSettled([
          fetchJson('/api/notebook/jots?limit=1'),
          fetchJson(`${ctx.getStickerBase()}/stickers?meta=1`),
        ]);
        const parts = [];
        if (jotsRes.status === 'fulfilled' && jotsRes.value?.available) {
          parts.push(`${Number(jotsRes.value.total) || 0} 条小本本`);
        }
        if (stickersRes.status === 'fulfilled') {
          const v = stickersRes.value;
          parts.push(`${Number(v?.total ?? v?.items?.length) || 0} 枚表情`);
        }
        if (parts.length) meta.textContent = parts.join(' · ');
      })();

      // 一起走过的日子：初见那天 / 下一个纪念日 / 一周年
      const section = el('section', 'meet-section');
      section.append(el('div', 'meet-sec-title', '一起走过的日子'));
      const grid = el('div', 'meet-grid');

      const weekday = WEEKDAY_CN[new Date(meetUtc).getUTCDay()];
      grid.append(makeMeetTile('初见那天', fmtMeetDate(meetUtc), weekday));

      const ms = nextMeetMilestone(dayN, meetUtc);
      grid.append(makeMeetTile('下一个纪念日', ms.label, `${fmtMeetDate(ms.atUtc)} · 还有 ${ms.left} 天`, ms.pct));

      const d = new Date(meetUtc);
      const annivUtc = Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate());
      const annivLeft = Math.round((annivUtc - bjTodayUtcMs()) / 86400000);
      const annivSub = annivLeft > 0 ? `还有 ${annivLeft} 天` : annivLeft === 0 ? '就是今天' : '已经一起走过一周年';
      grid.append(makeMeetTile('相识一周年', fmtMeetDate(annivUtc), annivSub));

      section.append(grid);
      inner.append(section);

      // 日常足迹 · 手账月历 / 常聊时段 / 聊天小统计（独立轻量模块）
      const statsHost = el('div', 'meet-stats-host');
      inner.append(statsHost);
      profileStatsInst = mountProfileStats(statsHost, {
        firstMeetDay,
        initialData: statsPayload,
        openJournalDate: typeof ctx.onJumpSpace === 'function'
          ? (dateKey) => ctx.onJumpSpace('corner', { tab: 'entries', bizDate: dateKey })
          : null,
      });

      root.append(inner);
    },
  };
}

/* ── 空间 1：月白的小角落（正式手账 / 零碎小本本 / 表情包，三区独立分表） ── */
function createCornerSpace(ctx) {
  let tab = 'entries';
  let query = '';
  let searchTimer = null;
  let stickersCache = null;
  let journalInst = null;
  let mountedRoot = null;

  function teardownJournal() {
    if (journalInst) {
      journalInst.destroy();
      journalInst = null;
    }
    if (mountedRoot) mountedRoot.classList.remove('is-journal-mode');
  }

  return {
    id: 'corner',
    get title() { return `${ctx.getPrimaryPersona?.()?.name || '月白'}的小角落`; },
    sub: '正式手账、零碎小本本与常用表情',
    icon: '<svg viewBox="0 0 24 24"><path d="M12 6.7 C10.3 5.7 7.9 5.4 4.9 5.8 C4.5 9.0 4.6 13.5 4.9 17.4 C7.9 17.1 10.3 17.4 12 18.4 C13.7 17.4 16.1 17.1 19.1 17.4 C19.4 13.5 19.5 9.0 19.1 5.8 C16.1 5.4 13.7 5.7 12 6.7 Z"/><path d="M12 6.7 C12.1 10.5 12.1 14.5 12 18.4"/><path d="M7.2 9.5 C8.3 9.3 9.3 9.4 10.2 9.7 M7.3 12.4 C8.3 12.2 9.3 12.3 10.1 12.6" opacity=".7"/></svg>',
    cleanup() {
      clearTimeout(searchTimer);
      teardownJournal();
      mountedRoot = null;
    },
    async render(root, opts = null) {
      teardownJournal();
      mountedRoot = root;
      if (opts?.tab === 'entries' || opts?.tab === 'jots' || opts?.tab === 'stickers') {
        tab = opts.tab;
      }
      if (opts?.entryId || opts?.bizDate || opts?.jotId) {
        query = '';
      }
      root.textContent = '';
      const inner = el('div', 'space-inner');

      // 顶部名片已挪到信息页「我们的小档案」，这里只保留标签栏 + 搜索 + 内容
      // 小本本 / 表情包的数量以角标形式留在各自标签上

      // 三标签切换条 + 轻搜索框
      const bar = el('div', 'sp-bar');
      const tabs = el('div', 'sp-tabs');
      const tabDefs = [
        { id: 'entries', label: '手账', ph: '搜全部手账里的字…' },
        { id: 'jots', label: '小本本', ph: '搜小本本里的碎碎念…' },
        { id: 'stickers', label: '表情包', ph: '搜表情说明或标签…' },
      ];
      const tabBtns = new Map();
      const tabCounts = new Map();
      const setTabCount = (id, n) => {
        const node = tabCounts.get(id);
        if (!node) return;
        node.textContent = String(Math.max(0, Number(n) || 0));
        node.hidden = false;
      };
      for (const td of tabDefs) {
        const b = el('button', `sp-tab${tab === td.id ? ' on' : ''}`);
        b.type = 'button';
        b.append(el('span', '', td.label));
        const cnt = el('span', 'sp-tab-cnt', '');
        cnt.hidden = true;
        b.append(cnt);
        tabBtns.set(td.id, b);
        tabCounts.set(td.id, cnt);
        tabs.append(b);
      }

      const searchBox = el('div', 'sp-search');
      searchBox.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>';
      const input = document.createElement('input');
      input.type = 'search';
      input.value = query;
      input.placeholder = tabDefs.find((t) => t.id === tab)?.ph ?? '搜索…';
      searchBox.append(input);
      bar.append(tabs, searchBox);

      const body = el('div', 'corner-body-slot');
      body.style.display = 'flex';
      body.style.flexDirection = 'column';
      body.style.gap = '12px';

      inner.append(bar, body);
      root.append(inner);

      // 标签角标：小本本几条、表情包几枚（先拉一次，不用切到对应标签才显示）
      (async () => {
        try {
          const d = await fetchJson('/api/notebook/jots?limit=1');
          if (d.available) setTabCount('jots', d.total ?? 0);
        } catch { /* 接口不通就不显示角标 */ }
        try {
          const base = ctx.getStickerBase();
          const d = await fetchJson(`${base}/stickers?meta=1`);
          setTabCount('stickers', d.total ?? stickersCache?.length ?? 0);
        } catch { /* 接口不通就不显示角标 */ }
      })();

      // 从搜索等入口带进来的定位参数只消费一次；之后切标签回来走「恢复上次阅读状态」
      let pendingJump = (opts?.entryId || opts?.bizDate || opts?.month) ? { ...opts } : null;

      /* 3.1 正式手账：按月分册书架 → 180° 平摊手账本（独立模块 journal.js） */
      async function loadEntries() {
        teardownJournal();
        root.classList.add('is-journal-mode');
        journalInst = mountJournalView(body, {
          fetchJson,
          MOOD_MAP,
          makeMoodStamp,
          fmtTime,
          fmtDateShort,
          fmtMonthLabel,
          flash: ctx.flash,
          getQuery: () => query,
        });
        await journalInst.ready;
        const jump = pendingJump;
        pendingJump = null;
        if (jump) await journalInst.jumpTo(jump);
        else await journalInst.restoreLast();
      }

      /* 3.2 零碎小本本（独立标签，不与正式手账混排） */
      async function loadJots() {
        body.textContent = '';
        body.append(el('div', 'sp-empty', '翻看小本本…'));
        try {
          const d = await fetchJson('/api/notebook/jots?limit=80');
          body.textContent = '';

          if (!d.available) {
            const em = el('div', 'sp-empty', '手账插件还没开启');
            em.append(el('span', 'sp-empty-sub', '可在左下角设置齿轮的「插件」里开启 fish-notebook'));
            body.append(em);
            return;
          }

          const allJots = Array.isArray(d.jots) ? d.jots : [];
          setTabCount('jots', d.total ?? allJots.length);

          const kw = query.trim().toLowerCase();
          const jots = kw
            ? allJots.filter((j) => String(j.text ?? '').toLowerCase().includes(kw))
            : allJots;

          if (!jots.length) {
            const em = el('div', 'sp-empty', kw ? '小本本里没搜到这一句' : '小本本现在还是空的');
            if (!kw) {
              em.append(el('span', 'sp-empty-sub', '她白天聊嗨了随手记下的小念头、小记仇会躺在这里'));
            }
            body.append(em);
            return;
          }

          const list = el('div', 'jot-list');
          for (const j of jots) {
            const card = el('article', 'jot-card');
            if (j.id != null) card.dataset.jotId = String(j.id);
            const head = el('div', 'jot-head');
            head.append(el('span', 'jot-date', fmtTime(j.createdAt) || fmtDateShort(j.bizDate)));
            const stamp = makeMoodStamp(j.mood);
            if (stamp) {
              stamp.style.marginLeft = '0';
              head.append(stamp);
            }
            const del = el('button', 'jot-del', '×');
            del.type = 'button';
            del.title = '删掉这条小本本记录';
            del.addEventListener('click', async () => {
              try {
                await fetchJson('/api/notebook/jots/delete', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ id: j.id }),
                });
                ctx.flash?.('已从小本本撕掉');
                loadJots();
              } catch (err) {
                ctx.flash?.(`删除失败：${err.message}`);
              }
            });
            head.append(del);
            card.append(head, el('div', 'jot-body', j.text ?? ''));
            list.append(card);
          }
          body.append(list);
        } catch (err) {
          body.textContent = '';
          const em = el('div', 'sp-empty', '小本本暂时读不出来');
          em.append(el('span', 'sp-empty-sub', err.message));
          body.append(em);
        }
      }

      /* 3.3 表情包 */
      async function loadStickers() {
        body.textContent = '';
        body.append(el('div', 'sp-empty', '打开表情柜中…'));
        try {
          const base = ctx.getStickerBase();
          if (!stickersCache) {
            const d = await fetchJson(`${base}/stickers`);
            stickersCache = Array.isArray(d.items) ? d.items : [];
          }
          setTabCount('stickers', stickersCache.length);
          body.textContent = '';

          const kw = query.trim().toLowerCase();
          const filtered = kw
            ? stickersCache.filter((s) =>
                String(s.caption ?? '').toLowerCase().includes(kw) ||
                String(s.tag ?? '').toLowerCase().includes(kw) ||
                String(s.id ?? '').toLowerCase().includes(kw))
            : stickersCache;

          if (!filtered.length) {
            body.append(el('div', 'sp-empty', kw ? '没有找到匹配的表情' : '表情柜是空的'));
            return;
          }

          const grid = el('div', 'sticker-grid');
          for (const s of filtered) {
            const card = el('div', 'st-item');
            const src = `${base}/sticker-file?id=${encodeURIComponent(s.id)}`;
            const im = document.createElement('img');
            im.src = src;
            im.alt = s.caption || s.tag || '';
            im.loading = 'lazy';
            im.decoding = 'async';
            card.title = s.caption || s.tag || s.id;
            card.append(im, el('span', 'st-cap', s.caption || s.tag || '表情'));

            const sendBtn = el('button', 'st-send', '发');
            sendBtn.type = 'button';
            sendBtn.title = '在私聊里发出这枚表情';
            sendBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              ctx.onSendSticker?.(s.id);
            });
            card.append(sendBtn);

            card.addEventListener('click', () => ctx.onOpenImage?.(src));
            grid.append(card);
          }
          body.append(grid);
        } catch (err) {
          body.textContent = '';
          const em = el('div', 'sp-empty', '表情柜暂时连不上');
          em.append(el('span', 'sp-empty-sub', `需确认网页聊天桥已开启（${err.message}）`));
          body.append(em);
        }
      }

      const loadCurrent = () => {
        if (tab === 'entries') return loadEntries();
        teardownJournal();
        if (tab === 'jots') return loadJots();
        return loadStickers();
      };

      for (const td of tabDefs) {
        tabBtns.get(td.id).addEventListener('click', () => {
          if (tab === td.id) return;
          tab = td.id;
          for (const [id, b] of tabBtns.entries()) b.classList.toggle('on', id === tab);
          input.placeholder = td.ph;
          loadCurrent();
        });
      }
      let searchComposing = false;
      input.addEventListener('compositionstart', () => { searchComposing = true; });
      input.addEventListener('compositionend', () => {
        searchComposing = false;
        query = input.value;
        clearTimeout(searchTimer);
        if (tab === 'entries' && journalInst) journalInst.setQuery(query);
        else searchTimer = setTimeout(loadCurrent, 180);
      });
      input.addEventListener('input', () => {
        if (searchComposing) return;
        query = input.value;
        clearTimeout(searchTimer);
        if (tab === 'entries' && journalInst) {
          searchTimer = setTimeout(() => journalInst?.setQuery(query), 160);
        } else {
          searchTimer = setTimeout(loadCurrent, 220);
        }
      });

      await loadCurrent();
      if (opts?.jotId) {
        focusJumpTarget(body, `[data-jot-id="${CSS.escape(String(opts.jotId))}"]`);
      }
    },
  };
}

/* ── 空间 2：碎碎念剪报夹（气泡右键收藏） ──────────────────────────────── */
function createBookmarksSpace(ctx) {
  let query = '';
  let searchTimer = null;

  return {
    id: 'bookmarks',
    title: '碎碎念剪报夹',
    sub: '随手剪下来的聊天片段',
    icon: '<svg viewBox="0 0 24 24"><path d="M12 4.4 C12.5 6.2 13.2 8.0 14.2 9.2 C15.5 9.1 17.2 9.3 19.3 9.8 C18.0 11.2 16.8 12.5 15.8 13.8 C16.2 15.5 16.5 17.2 16.5 18.9 C14.8 18.0 13.4 17.0 12 16.0 C10.6 17.0 9.2 18.0 7.5 18.9 C7.5 17.2 7.8 15.5 8.2 13.8 C7.2 12.5 6.0 11.2 4.7 9.8 C6.8 9.3 8.5 9.1 9.8 9.2 C10.8 8.0 11.5 6.2 12 4.4 Z"/></svg>',
    async render(root, opts = null) {
      if (opts?.id || opts?.at) query = '';
      root.textContent = '';
      const inner = el('div', 'space-inner');

      const bar = el('div', 'sp-bar');
      const searchBox = el('div', 'sp-search');
      searchBox.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>';
      const input = document.createElement('input');
      input.type = 'search';
      input.value = query;
      input.placeholder = '搜收藏的话或前一句上下文…';
      searchBox.append(input);

      const countEl = el('span', 'sp-count', '');
      bar.append(searchBox, countEl);

      const listWrap = el('div');
      inner.append(bar, listWrap);
      root.append(inner);

      async function load() {
        listWrap.textContent = '';
        listWrap.append(el('div', 'sp-empty', '翻开剪报夹…'));
        try {
          const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
          const d = await fetchJson(`/api/bookmarks${qs}`);
          const items = Array.isArray(d.items) ? d.items : [];
          countEl.textContent = `共 ${d.total ?? items.length} 条`;
          listWrap.textContent = '';

          if (!items.length) {
            const em = el('div', 'sp-empty', query.trim() ? '没找到匹配的碎碎念' : '剪报夹还是空的');
            if (!query.trim()) {
              em.append(el('span', 'sp-empty-sub', '在聊天页右键任意一句气泡点「收藏」，就会安静收在这里'));
            }
            listWrap.append(em);
            return;
          }

          const list = el('div', 'bm-list');
          for (const item of items) {
            const isUser = item.role === 'user';
            const card = el('article', `bm-card${isUser ? ' user' : ''}`);
            if (item.id != null) card.dataset.bmId = String(item.id);
            if (item.at != null) card.dataset.bmAt = String(item.at);
            const head = el('div', 'bm-head');
            head.append(el('span', 'bm-who', item.speaker || (isUser ? '我' : '月白')));
            head.append(el('span', 'bm-time', fmtTime(item.at || item.savedAt)));
            if (item.tag) head.append(el('span', 'bm-tag', item.tag));

            const del = el('button', 'bm-del', '×');
            del.type = 'button';
            del.title = '从剪报夹移出';
            del.addEventListener('click', async () => {
              try {
                await fetchJson('/api/bookmarks/delete', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ id: item.id }),
                });
                ctx.flash?.('已从剪报夹移出');
                load();
              } catch (err) {
                ctx.flash?.(`移出失败：${err.message}`);
              }
            });
            head.append(del);

            card.append(head, el('div', 'bm-text', item.text ?? ''));

            if (item.context?.text) {
              const cw = el('div', 'bm-ctx-wrap');
              const toggle = el('button', 'bm-ctx-toggle', '展开前一句 ▾');
              toggle.type = 'button';
              const box = el('div', 'bm-ctx', `${item.context.speaker || (item.context.role === 'user' ? '我' : '月白')}：${item.context.text}`);
              box.hidden = true;
              toggle.addEventListener('click', () => {
                box.hidden = !box.hidden;
                toggle.textContent = box.hidden ? '展开前一句 ▾' : '收起前一句 ▴';
              });
              cw.append(toggle, box);
              card.append(cw);
            }
            list.append(card);
          }
          listWrap.append(list);
        } catch (err) {
          listWrap.textContent = '';
          const em = el('div', 'sp-empty', '剪报夹读不出来');
          em.append(el('span', 'sp-empty-sub', err.message));
          listWrap.append(em);
        }
      }

      input.addEventListener('input', () => {
        query = input.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(load, 220);
      });

      await load();
      if (opts?.id) {
        if (!focusJumpTarget(listWrap, `[data-bm-id="${CSS.escape(String(opts.id))}"]`) && opts?.at) {
          focusJumpTarget(listWrap, `[data-bm-at="${CSS.escape(String(opts.at))}"]`);
        }
      } else if (opts?.at) {
        focusJumpTarget(listWrap, `[data-bm-at="${CSS.escape(String(opts.at))}"]`);
      }
    },
  };
}

/* ── 空间 3：窗边记事板（悬着的事 + 闹钟便条 + 逐日摘要 + 记住的事，支持多联系人切换） ── */
function createBoardSpace(ctx) {
  let subTab = 'digests';
  let activeScope = '';

  return {
    id: 'board',
    title: '窗边记事板',
    sub: '悬着的事、闹钟便条与逐日小记',
    icon: '<svg viewBox="0 0 24 24"><path d="M5.7 5.4 C9.0 5.0 15.0 5.1 18.3 5.6 C18.7 9.2 18.7 14.6 18.3 18.2 C15.0 18.6 9.0 18.5 5.7 18.1 C5.3 14.6 5.3 9.0 5.7 5.4 Z"/><path d="M12 5.3 C12.1 9.0 12.1 14.6 12 18.4"/><path d="M5.6 11.8 C9.0 11.6 15.0 11.6 18.4 11.9"/></svg>',
    setScope(scope) { activeScope = String(scope ?? ''); },
    async render(root, opts = null) {
      if (opts && 'scope' in opts) activeScope = String(opts.scope ?? '');
      if (opts?.tab === 'digests') subTab = 'digests';
      else if (opts?.tab === 'items' || opts?.tab === 'resident') subTab = 'resident';
      root.textContent = '';
      const inner = el('div', 'space-inner');

      // 顶部便签区（悬着的事 + 闹钟）
      const pinHead = el('div', 'sp-sec-head');
      pinHead.append(el('span', 'sp-sec-title', '钉在窗边的便签'));
      const addBtn = el('button', 'sp-btn', '+ 贴张便条');
      addBtn.type = 'button';
      pinHead.append(addBtn);

      const form = el('form', 'pin-form');
      form.hidden = true;
      const modeSel = document.createElement('select');
      modeSel.innerHTML = '<option value="after">几分钟后</option><option value="at">指定时刻</option>';
      const valInput = document.createElement('input');
      valInput.className = 'pf-val';
      valInput.value = '30';
      valInput.placeholder = '分钟数';
      const noteInput = document.createElement('input');
      noteInput.className = 'pf-note';
      noteInput.placeholder = '写一句提醒（比如：催我早点睡）';
      const subBtn = el('button', 'sp-btn', '贴上');
      subBtn.type = 'submit';
      const cancelBtn = el('button', 'sp-btn ghost', '算了');
      cancelBtn.type = 'button';
      form.append(modeSel, valInput, noteInput, subBtn, cancelBtn);

      modeSel.addEventListener('change', () => {
        if (modeSel.value === 'after') {
          valInput.placeholder = '分钟数';
          valInput.value = '30';
        } else {
          valInput.placeholder = '22:30';
          valInput.value = '';
        }
      });
      addBtn.addEventListener('click', () => {
        form.hidden = !form.hidden;
        if (!form.hidden) noteInput.focus();
      });
      cancelBtn.addEventListener('click', () => { form.hidden = true; });

      const pinBody = el('div');

      // 下方记忆区
      const memHead = el('div', 'sp-sec-head');
      const tabs = el('div', 'sp-tabs');
      const tabDigests = el('button', `sp-tab${subTab === 'digests' ? ' on' : ''}`, '逐日小记');
      const tabResident = el('button', `sp-tab${subTab === 'resident' ? ' on' : ''}`, '记住的事');
      tabDigests.type = tabResident.type = 'button';
      tabs.append(tabDigests, tabResident);

      const memRight = el('div');
      memRight.style.display = 'flex';
      memRight.style.alignItems = 'center';
      memRight.style.gap = '8px';
      const scopeSel = document.createElement('select');
      scopeSel.className = 'sp-scope-sel';
      scopeSel.title = '切换查看哪位联系人的记忆';
      scopeSel.hidden = true;
      const memCount = el('span', 'sp-count', '');
      memRight.append(scopeSel, memCount);
      memHead.append(tabs, memRight);

      const memBody = el('div');

      inner.append(pinHead, form, pinBody, memHead, memBody);
      root.append(inner);

      let memData = null;
      let memErr = null;
      let alarmData = null;
      let alarmErr = null;

      function paintPins() {
        pinBody.textContent = '';
        const pendingAlarms = Array.isArray(alarmData?.pending) ? alarmData.pending : [];
        const openLoops = Array.isArray(memData?.openLoops)
          ? memData.openLoops.filter((l) => l.status === 'open')
          : [];

        if (!pendingAlarms.length && !openLoops.length) {
          const msg = (alarmErr && memErr)
            ? '记事与闹钟插件均未开启，可在左下角设置齿轮中查看'
            : '窗边干干净净，暂时没有悬着的事或待响便条';
          pinBody.append(el('div', 'sp-empty', msg));
          return;
        }

        const grid = el('div', 'pin-grid');
        for (const a of pendingAlarms) {
          const card = el('div', 'pin-card alarm');
          const top = el('div', 'pin-top');
          top.append(el('span', 'pin-badge', a.source === 'model' ? '她记的闹钟' : '闹钟便条'));
          top.append(el('span', 'pin-when', a.remainText || a.fireShort || ''));
          const x = el('button', 'pin-x', '×');
          x.type = 'button';
          x.title = '取消这条闹钟';
          x.addEventListener('click', async () => {
            try {
              await fetchJson('/api/plugins/heartbeat/cancel', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: a.id }),
              });
              ctx.flash?.('已撕掉这条闹钟便条');
              await reloadAlarms();
              paintPins();
            } catch (err) {
              ctx.flash?.(`取消失败：${err.message}`);
            }
          });
          top.append(x);
          card.append(top);
          card.append(el('div', 'pin-title', a.note || '到点叫我一声'));
          if (a.fireShort) card.append(el('div', 'pin-detail', `预计 ${a.fireShort}`));
          grid.append(card);
        }

        for (const l of openLoops) {
          const card = el('div', 'pin-card loop');
          if (l.id != null) card.dataset.loopId = String(l.id);
          const top = el('div', 'pin-top');
          top.append(el('span', 'pin-badge', '悬着的事'));
          card.append(top, el('div', 'pin-title', l.title || '未命名'));
          if (l.detail) card.append(el('div', 'pin-detail', l.detail));
          grid.append(card);
        }
        pinBody.append(grid);
      }

      function paintMemory() {
        memBody.textContent = '';
        if (memErr) {
          const em = el('div', 'sp-empty', '记忆插件暂未开启或还没建库');
          em.append(el('span', 'sp-empty-sub', '可在左下角设置齿轮的「插件」里开启 memory-v2'));
          memBody.append(em);
          memCount.textContent = '';
          return;
        }

        if (subTab === 'digests') {
          const digests = Array.isArray(memData?.digests) ? memData.digests : [];
          memCount.textContent = `最近 ${digests.length} 天`;
          if (!digests.length) {
            memBody.append(el('div', 'sp-empty', '还没有逐日小记'));
            return;
          }
          const list = el('div', 'digest-list');
          for (const d of digests) {
            const item = el('article', 'digest-item');
            if (d.dayKey) item.dataset.digestDay = String(d.dayKey);
            item.append(el('div', 'digest-day', fmtDateShort(d.dayKey)));
            item.append(el('div', 'digest-txt', d.summary ?? ''));
            list.append(item);
          }
          memBody.append(list);
          return;
        }

        const residents = Array.isArray(memData?.items)
          ? memData.items.filter((m) => m.state === '常驻')
          : [];
        memCount.textContent = `${residents.length} 条常驻`;
        if (!residents.length) {
          memBody.append(el('div', 'sp-empty', '还没有常驻记忆'));
          return;
        }
        const list = el('div', 'mem-list');
        for (const m of residents) {
          const card = el('article', 'mem-card');
          if (m.id != null) card.dataset.memId = String(m.id);
          const meta = el('div', 'mem-meta');
          if (m.kind) meta.append(el('span', 'mem-kind', m.kind));
          if (m.key) meta.append(el('span', '', m.key));
          if (m.at) meta.append(el('span', '', String(m.at).slice(0, 10)));
          card.append(meta, el('div', 'mem-txt', m.text ?? ''));
          list.append(card);
        }
        memBody.append(list);
      }

      async function reloadAlarms() {
        alarmErr = null;
        try {
          alarmData = await fetchJson('/api/plugins/heartbeat/alarms');
        } catch (err) {
          alarmErr = err;
          alarmData = null;
        }
      }

      function syncScopeSelect() {
        const scopes = Array.isArray(memData?.scopes) ? memData.scopes : [];
        if (scopes.length <= 1) {
          scopeSel.hidden = true;
          return;
        }
        scopeSel.textContent = '';
        const cur = activeScope || memData?.scope || scopes[0]?.scope || '';
        for (const s of scopes) {
          const opt = document.createElement('option');
          opt.value = s.scope;
          opt.textContent = s.label || s.scope;
          if (s.scope === cur) opt.selected = true;
          scopeSel.append(opt);
        }
        scopeSel.hidden = false;
      }

      async function reloadMemory() {
        memErr = null;
        try {
          const qs = activeScope ? `?scope=${encodeURIComponent(activeScope)}` : '';
          memData = await fetchJson(`/api/plugins/memory-v2/content${qs}`);
          syncScopeSelect();
        } catch (err) {
          memErr = err;
          memData = null;
          scopeSel.hidden = true;
        }
      }

      scopeSel.addEventListener('change', async () => {
        activeScope = scopeSel.value;
        await reloadMemory();
        paintPins();
        paintMemory();
      });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const note = noteInput.value.trim();
        const rawVal = valInput.value.trim();
        if (!rawVal) { ctx.flash?.('先填一个时间或分钟数'); return; }
        const payload = modeSel.value === 'after'
          ? { afterMinutes: Number(rawVal), note }
          : { at: rawVal, note };
        try {
          const r = await fetchJson('/api/plugins/heartbeat/alarms', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          ctx.flash?.(r.message || '便条贴好啦');
          noteInput.value = '';
          form.hidden = true;
          await reloadAlarms();
          paintPins();
        } catch (err) {
          ctx.flash?.(`贴便条失败：${err.message}`);
        }
      });

      tabDigests.addEventListener('click', () => {
        if (subTab === 'digests') return;
        subTab = 'digests';
        tabDigests.classList.add('on');
        tabResident.classList.remove('on');
        paintMemory();
      });
      tabResident.addEventListener('click', () => {
        if (subTab === 'resident') return;
        subTab = 'resident';
        tabResident.classList.add('on');
        tabDigests.classList.remove('on');
        paintMemory();
      });

      pinBody.append(el('div', 'sp-empty', '整理便签中…'));
      memBody.append(el('div', 'sp-empty', '翻看记忆中…'));
      await Promise.all([reloadAlarms(), reloadMemory()]);
      paintPins();
      paintMemory();
      if (opts?.tab === 'loops' && opts?.id) {
        focusJumpTarget(pinBody, `[data-loop-id="${CSS.escape(String(opts.id))}"]`);
      } else if (opts?.tab === 'digests' && opts?.dayKey) {
        focusJumpTarget(memBody, `[data-digest-day="${CSS.escape(String(opts.dayKey))}"]`);
      } else if ((opts?.tab === 'items' || opts?.tab === 'resident') && opts?.id) {
        focusJumpTarget(memBody, `[data-mem-id="${CSS.escape(String(opts.id))}"]`);
      }
    },
  };
}

function focusJumpTarget(container, selector) {
  if (!container || !selector) return false;
  const target = container.querySelector(selector);
  if (!target) return false;
  requestAnimationFrame(() => {
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.remove('sp-jump-flash');
    void target.offsetWidth;
    target.classList.add('sp-jump-flash');
    setTimeout(() => target.classList.remove('sp-jump-flash'), 1700);
  });
  return true;
}

/* ── 统一挂载入口：保持扁平注册表，支持 extraSpaces 自由扩展 ───────────── */
export function mountSpaces(ctx) {
  const registry = {
    about: createAboutSpace(ctx),
    corner: createCornerSpace(ctx),
    bookmarks: createBookmarksSpace(ctx),
    board: createBoardSpace(ctx),
  };
  for (const sp of ctx.extraSpaces ?? []) {
    if (sp?.id) registry[sp.id] = sp;
  }

  let activeId = null;

  function cleanupActive() {
    if (activeId && typeof registry[activeId]?.cleanup === 'function') {
      registry[activeId].cleanup();
    }
  }

  function open(id, opts = null) {
    const sp = registry[id];
    if (!sp) return false;
    cleanupActive();
    activeId = id;
    ctx.onShowSpace?.(sp);
    ctx.scrollEl.textContent = '';
    sp.render(ctx.scrollEl, opts);
    return true;
  }

  function close() {
    if (!activeId) return;
    cleanupActive();
    activeId = null;
    ctx.onHideSpace?.();
  }

  return {
    open,
    close,
    registerExtra(sp) {
      if (sp?.id) registry[sp.id] = sp;
    },
    get(id) { return registry[id] ?? null; },
    get activeId() { return activeId; },
    has(id) { return Boolean(registry[id]); },
  };
}
