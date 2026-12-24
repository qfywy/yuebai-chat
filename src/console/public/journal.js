// 月白手账：纯 CSS 3D 纸品书架 → 180° 平摊双页手账本
// 6 面真实 CSS 3D 书本、纯垂直两段抽书、单段连续 3D 翻页、无滚动条自动续页、100% 真实接口数据

const PAGE_W = 360;
const PAGE_H = 500;
const SHELF_SCALE = 0.56;
const JOURNAL_STATE_KEY = 'yuebai-journal-state';

/** 记住上次退出时停在哪本书、哪一跨页、是否摊开（切标签 / 退出空间再回来时恢复）。 */
function readSavedJournalState() {
  try {
    const raw = localStorage.getItem(JOURNAL_STATE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    const ym = String(s?.ym ?? '');
    if (!/^\d{4}-\d{2}$/.test(ym)) return null;
    const stage = s?.stage === 'open' ? 'open' : s?.stage === 'held' ? 'held' : 'shelf';
    const spreadIdx = Number.isFinite(Number(s?.spreadIdx)) ? Math.max(0, Math.floor(Number(s.spreadIdx))) : 0;
    return { ym, stage, spreadIdx };
  } catch { return null; }
}

function writeSavedJournalState(state) {
  try {
    if (!state) localStorage.removeItem(JOURNAL_STATE_KEY);
    else localStorage.setItem(JOURNAL_STATE_KEY, JSON.stringify(state));
  } catch { /* 写不了就当作不记忆 */ }
}

const CN_MONTHS = [
  '', '一月', '二月', '三月', '四月', '五月', '六月',
  '七月', '八月', '九月', '十月', '十一月', '十二月',
];
const EN_MONTHS = [
  '', 'Jan.', 'Feb.', 'Mar.', 'Apr.', 'May', 'Jun.',
  'Jul.', 'Aug.', 'Sep.', 'Oct.', 'Nov.', 'Dec.',
];
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 12 个月低饱和莫兰迪棉纸色系（按明度配字色 + 专属和纸/水彩点缀）
const MONTH_PALETTE = {
  1:  { bg: '#5B6D82', ink: '#F4EFE6', accent: '#4E637A', washi: 'rgba(116, 138, 166, 0.28)', hl: 'rgba(136, 156, 182, 0.26)' },
  2:  { bg: '#C8B7BE', ink: '#3A3236', accent: '#7D636E', washi: 'rgba(176, 146, 158, 0.28)', hl: 'rgba(192, 166, 176, 0.26)' },
  3:  { bg: '#D8CBC7', ink: '#3B3431', accent: '#8A7068', washi: 'rgba(186, 160, 152, 0.28)', hl: 'rgba(202, 178, 170, 0.26)' },
  4:  { bg: '#B8C7BA', ink: '#343B35', accent: '#5E755B', washi: 'rgba(142, 166, 138, 0.28)', hl: 'rgba(158, 182, 154, 0.26)' },
  5:  { bg: '#9FB1A4', ink: '#2B362E', accent: '#4F6956', washi: 'rgba(132, 160, 140, 0.28)', hl: 'rgba(148, 176, 156, 0.26)' },
  6:  { bg: '#8FA6B8', ink: '#F4EFE6', accent: '#4D7387', washi: 'rgba(122, 162, 172, 0.28)', hl: 'rgba(138, 176, 186, 0.26)' },
  7:  { bg: '#8FA6B8', ink: '#F4EFE6', accent: '#4D7387', washi: 'rgba(122, 162, 172, 0.28)', hl: 'rgba(138, 176, 186, 0.26)' },
  8:  { bg: '#6E8499', ink: '#F4EFE6', accent: '#4C647A', washi: 'rgba(114, 142, 168, 0.28)', hl: 'rgba(134, 160, 184, 0.26)' },
  9:  { bg: '#D2C6AE', ink: '#3D372C', accent: '#827154', washi: 'rgba(182, 164, 132, 0.28)', hl: 'rgba(198, 180, 148, 0.28)' },
  10: { bg: '#CFC3B2', ink: '#3A3631', accent: '#85705B', washi: 'rgba(176, 152, 126, 0.28)', hl: 'rgba(192, 168, 142, 0.28)' },
  11: { bg: '#5B6D82', ink: '#F4EFE6', accent: '#4E637A', washi: 'rgba(116, 138, 166, 0.28)', hl: 'rgba(136, 156, 182, 0.26)' },
  12: { bg: '#C9D3DC', ink: '#343A43', accent: '#5C738E', washi: 'rgba(138, 166, 192, 0.28)', hl: 'rgba(154, 180, 204, 0.26)' },
};

const WEATHER_SVGS = {
  sun: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2"/></svg>',
  cloud: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6.5 18h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 8.5 3.8 3.8 0 0 0 6.5 18z"/></svg>',
  rain: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6.5 15h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 5.5 3.8 3.8 0 0 0 6.5 15z"/><path d="M9 18l-1 3M13 18l-1 3M17 18l-1 3"/></svg>',
  moon: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M15.5 4.5a7.5 7.5 0 1 0 4 13.5A6.2 6.2 0 0 1 15.5 4.5z"/></svg>',
};

const PENCIL_CIRCLE = '<svg class="jb-w-circle" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><path d="M16 4C23.5 3.6 28.4 9.5 27.6 16.5C26.9 23.2 21.3 28.2 14.5 27.7C7.6 27.2 3.5 21.6 4.4 14.8C5.2 8.8 10.6 4.9 18.2 5.4"/></svg>';

const DOODLE_SVGS = [
  '<svg width="30" height="20" viewBox="0 0 42 26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14c3-6 11-8 18-5 4 1.6 6 4 6 5s-2 3.4-6 5c-7 3-15 1-18-5z"/><path d="M10 14L4 9.5v9L10 14z"/><circle cx="28" cy="12.5" r="1" fill="currentColor" stroke="none"/></svg>',
  '<svg width="24" height="22" viewBox="0 0 28 26" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 11h13v6a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6v-6z"/><path d="M18 12.5h2.5a2.2 2.2 0 0 1 0 4.4H18"/><path d="M9 7.5c0-1.4 1.1-2 1.1-3.4M13.5 7.5c0-1.4 1.1-2 1.1-3.4"/></svg>',
  '<svg width="24" height="22" viewBox="0 0 32 28" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"><circle cx="13" cy="11" r="3"/><circle cx="19" cy="11" r="3"/><circle cx="16" cy="7.5" r="3"/><circle cx="16" cy="14.5" r="3"/><path d="M16 17.8v7"/></svg>',
  '<svg width="26" height="20" viewBox="0 0 36 24" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"><path d="M13 6a5.5 5.5 0 1 0 3 9.8A4.6 4.6 0 0 1 13 6z"/><path d="M24 7v4M22 9h4M29 14v3M27.5 15.5h3"/></svg>',
];

const BOOKEND_WHALE_SVG = '<svg width="46" height="44" viewBox="0 0 56 52" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M8 50V14c0-2 1.2-3 2.5-3h1.5v39"/><path d="M4 50h46"/>'
  + '<path d="M16 49c0-10 6-17 15-17 7 0 12 4 13 10 2-1.5 4.5-3.5 5.5-6.5 1 3.5 0 7.5-2.5 10.5 2 1 3 2 3 3H16z"/>'
  + '<circle cx="24" cy="40" r="1.2" fill="currentColor" stroke="none"/>'
  + '</svg>';

const EXLIBRIS_WHALE_SVG = '<svg width="28" height="26" viewBox="0 0 36 32" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M18 27c0-6.5-1.6-10.5-5.6-13.2C8.8 11.4 6 11.6 4.6 13.5c2.4 1.3 3.7 3.2 4 5.6 3-1.2 6-.4 9.4 2.4"/>'
  + '<path d="M18 27c0-6.5 1.6-10.5 5.6-13.2 3.6-2.4 6.4-2.2 7.8-.3-2.4 1.3-3.7 3.2-4 5.6-3-1.2-6-.4-9.4 2.4"/>'
  + '<path d="M21.5 4.2a4.6 4.6 0 1 0 2.6 8.2A3.8 3.8 0 0 1 21.5 4.2z"/>'
  + '</svg>';

const BLANK_TAIL_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.55">'
  + '<path d="M12 20c0-5-1.2-8-4.2-10C5.2 8.5 3.2 8.6 2.2 10c1.8 1 2.8 2.4 3 4.2 2.2-.9 4.5-.3 6.8 1.8"/>'
  + '<path d="M12 20c0-5 1.2-8 4.2-10 2.6-1.5 4.6-1.4 5.6 0-1.8 1-2.8 2.4-3 4.2-2.2-.9-4.5-.3-6.8 1.8"/>'
  + '</svg>';

const COVER_MOON_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><path d="M15.5 4.5a7.5 7.5 0 1 0 4 13.5A6.2 6.2 0 0 1 15.5 4.5z"/></svg>';

const LAMP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
  + '<path d="M8 10.5 L10 5.5 H14 L16 10.5 Z"/>'
  + '<path d="M12 10.5 V18.5"/>'
  + '<path d="M8.5 18.5 H15.5"/>'
  + '<g class="jb-lamp-rays">'
  + '<path d="M12 12.6 V14.4"/>'
  + '<path d="M8.6 12.8 L7.5 14.3"/>'
  + '<path d="M15.4 12.8 L16.5 14.3"/>'
  + '</g>'
  + '</svg>';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function getBeijingYM() {
  const nowBj = new Date(Date.now() + 8 * 3600 * 1000);
  return `${nowBj.getUTCFullYear()}-${String(nowBj.getUTCMonth() + 1).padStart(2, '0')}`;
}

function parseYM(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym ?? ''));
  if (!m) return { year: '', monthNum: '12', monthInt: 12, monthCn: String(ym ?? '') };
  const monthInt = Number(m[2]);
  return { year: m[1], monthNum: m[2], monthInt, monthCn: CN_MONTHS[monthInt] || `${monthInt}月` };
}

function getBookDepth(count) {
  return Math.min(64, Math.max(46, 44 + (Number(count) || 1) * 4));
}

function fmtDateWithWeekday(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey ?? ''));
  if (!m) return String(dayKey ?? '');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${m[2]}月${m[3]}日 · ${WEEKDAYS[d.getUTCDay()] || ''}`;
}

function fmtQuoteDate(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey ?? ''));
  if (!m) return String(dayKey ?? '');
  return `${EN_MONTHS[Number(m[2])] || m[2]} ${m[3]}`;
}

function detectWeatherKey(entry) {
  const raw = String(entry?.weather ?? entry?.meta?.weather ?? '').toLowerCase();
  if (!raw) return '';
  if (raw.includes('晴') || raw.includes('sun') || raw.includes('clear')) return 'sun';
  if (raw.includes('雨') || raw.includes('rain')) return 'rain';
  if (raw.includes('夜') || raw.includes('月') || raw.includes('night') || raw.includes('moon')) return 'moon';
  if (raw.includes('阴') || raw.includes('云') || raw.includes('cloud')) return 'cloud';
  return '';
}

function firstSentenceOf(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const m = s.match(/^(.{6,64}?[。！？…!?])/);
  if (m) return m[1];
  return s.length > 52 ? `${s.slice(0, 52)}…` : s;
}

function appendHighlighted(parent, text, kw) {
  const src = String(text ?? '');
  const needle = String(kw ?? '').trim();
  if (!needle) {
    parent.textContent = src;
    return;
  }
  const lowerSrc = src.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let pos = 0;
  let idx = lowerSrc.indexOf(lowerNeedle, pos);
  while (idx !== -1) {
    if (idx > pos) parent.append(document.createTextNode(src.slice(pos, idx)));
    const mk = document.createElement('mark');
    mk.textContent = src.slice(idx, idx + needle.length);
    parent.append(mk);
    pos = idx + needle.length;
    idx = lowerSrc.indexOf(lowerNeedle, pos);
  }
  if (pos < src.length) parent.append(document.createTextNode(src.slice(pos)));
}

export function mountJournalView(container, ctx) {
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches || false;

  // 真实数据状态
  let destroyed = false;
  let available = true;
  let allLoadedEntries = [];
  let entriesByMonth = new Map();
  let monthVolumes = []; // [{ ym, count, hasNotes }] 最新月排最左
  let query = String(ctx.getQuery?.() ?? '');

  // 状态机: 'shelf' | 'pulling' | 'straightening' | 'held' | 'opening' | 'open' | 'flipping' | 'closing' | 'returning' | 'inserting'
  let stage = 'shelf';
  let activeBook = null;      // { ym, year, monthNum, monthCn, pal, count, hasNotes, isCurrent, entries }
  let activeSlotEl = null;
  let originCenter = { x: 0, y: 0 };
  let spreadList = [];
  let entryStartSpread = [];
  let currentSpreadIdx = 0;
  let timers = [];
  let skipAction = null;

  function saveReadingState(stageOverride = null) {
    if (!activeBook) { writeSavedJournalState(null); return; }
    const st = stageOverride || (stage === 'open' || stage === 'flipping' ? 'open' : 'held');
    writeSavedJournalState({ ym: activeBook.ym, stage: st, spreadIdx: currentSpreadIdx });
  }

  function clearTimers() {
    for (const t of timers) clearTimeout(t);
    timers = [];
    skipAction = null;
  }
  function later(ms, fn) {
    const t = setTimeout(() => { if (!destroyed) fn(); }, reducedMotion ? 0 : ms);
    timers.push(t);
    return t;
  }

  // ── 构建 DOM 结构 ──
  const root = el('div', 'jb-root');

  // 1. 书架舞台
  const shelfScene = el('section', 'jb-shelf-scene');
  const shelfHeader = el('div', 'jb-shelf-header');
  const shelfYear = el('span', 'jb-shelf-year', '');
  const shelfMeta = el('span', 'jb-shelf-meta', '');
  shelfHeader.append(shelfYear, shelfMeta);

  const shelfRowWrap = el('div', 'jb-shelf-row-wrap');
  const shelfBooks = el('div', 'jb-shelf-books');
  const shelfLedge = el('div', 'jb-shelf-ledge');
  shelfRowWrap.append(shelfBooks, shelfLedge);

  const shelfCaption = el('div', 'jb-shelf-caption', '悬停书脊垂直上提 · 点一下向上抽出并转正封面');
  shelfScene.append(shelfHeader, shelfRowWrap, shelfCaption);

  // 2. 背景遮罩 + 唯一 3D 书本浮动层
  const stageOverlay = el('div', 'jb-overlay');
  const stageBackdrop = el('div', 'jb-backdrop');
  stageOverlay.append(stageBackdrop);

  const actorWrap = el('div', 'jb-actor-wrap');

  // 3. 居中持书态底部栏
  const heldBar = el('div', 'jb-bottom-bar');
  const btnOpenBook = el('button', 'jb-action-chip primary', '翻开手账');
  btnOpenBook.type = 'button';
  const btnReturnFromHeld = el('button', 'jb-action-chip', '放回书架');
  btnReturnFromHeld.type = 'button';
  heldBar.append(btnOpenBook, btnReturnFromHeld);

  // 4. 平摊翻阅态底部栏（独立「合上书」与「放回书架」）
  const openBar = el('div', 'jb-bottom-bar');
  const btnPrev = el('button', 'jb-action-chip', '← 上一页');
  btnPrev.type = 'button';
  const spreadCounter = el('span', 'jb-spread-counter', '第 1 / 1 跨页');
  const btnNext = el('button', 'jb-action-chip', '下一页 →');
  btnNext.type = 'button';
  const btnCloseOnly = el('button', 'jb-action-chip primary', '合上书');
  btnCloseOnly.type = 'button';
  const btnReturnFromOpen = el('button', 'jb-action-chip', '放回书架');
  btnReturnFromOpen.type = 'button';
  openBar.append(btnPrev, spreadCounter, btnNext, btnCloseOnly, btnReturnFromOpen);

  // 5. 桌角阅读小台灯（点击亮起暖光，深夜护眼照亮书页）
  let lampOn = false;
  try { lampOn = localStorage.getItem('yuebai-journal-lamp') === '1'; } catch {}
  const lampGlow = el('div', 'jb-lamp-glow');
  const lampBtn = el('button', 'jb-lamp-btn');
  lampBtn.type = 'button';
  const lampLabel = el('span', '', '');
  lampBtn.innerHTML = LAMP_SVG;
  lampBtn.append(lampLabel);
  function syncLamp() {
    root.classList.toggle('is-lamp-on', lampOn);
    lampBtn.setAttribute('aria-pressed', lampOn ? 'true' : 'false');
    lampBtn.title = lampOn ? '关掉阅读小灯' : '点亮阅读小灯（深夜阅读更清晰）';
    lampLabel.textContent = lampOn ? '小灯已亮' : '小灯';
  }
  syncLamp();
  lampBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    lampOn = !lampOn;
    try { localStorage.setItem('yuebai-journal-lamp', lampOn ? '1' : '0'); } catch {}
    syncLamp();
  });

  // 6. 搜索命中下拉 & 居中提示 & 离屏测量框
  const searchHitsEl = el('div', 'jb-search-hits');
  searchHitsEl.hidden = true;

  const centerNotice = el('div', 'jb-center-notice');
  const noticeCard = el('div', 'jb-center-card', '整理书架中…');
  centerNotice.append(noticeCard);

  const measureBox = el('div', 'jb-measure-box');
  measureBox.setAttribute('aria-hidden', 'true');

  root.append(shelfScene, stageOverlay, lampGlow, actorWrap, lampBtn, heldBar, openBar, searchHitsEl, centerNotice, measureBox);
  container.textContent = '';
  container.append(root);

  // ── 视口比例计算（相对右侧主容器 .jb-root） ──
  function getHeldScale() {
    const availW = (root.clientWidth || 820) - 56;
    const availH = (root.clientHeight || 620) - 120;
    return Math.min(0.86, availW / (PAGE_W + 30), availH / PAGE_H);
  }
  function getOpenScale() {
    const availW = (root.clientWidth || 820) - 44;
    const availH = (root.clientHeight || 620) - 96; // 约占容器高度 84%~86%
    return Math.min(1.12, availW / (PAGE_W * 2 + 24), availH / PAGE_H);
  }
  function getStageCenter() {
    return {
      x: (root.clientWidth || 820) / 2,
      y: (root.clientHeight || 620) / 2 - 10,
    };
  }

  // ── 离屏实测自动续页引擎（彻底消灭滚动条） ──
  function measureParagraphsHeight(paragraphs) {
    measureBox.textContent = '';
    for (const p of paragraphs) {
      const pEl = document.createElement('p');
      pEl.textContent = p;
      measureBox.append(pEl);
    }
    return measureBox.scrollHeight;
  }

  function measureTailReserve(entry) {
    const probe = el('div');
    probe.style.width = '299px';
    probe.style.display = 'flex';
    probe.style.flexDirection = 'column';
    probe.style.alignItems = 'flex-end';
    probe.style.gap = '7px';
    if (entry.psNote) {
      probe.append(el('div', 'jb-entry-ps', `P.S. ${entry.psNote}`));
    }
    const notes = Array.isArray(entry.userNotes) ? entry.userNotes : [];
    for (const n of notes) {
      const sn = el('div', 'jb-sticky-note');
      sn.append(el('div', 'jb-sticky-main', `${n.text ?? ''}\n刚刚`));
      probe.append(sn);
    }
    probe.append(el('div', 'jb-note-trigger', '+ 页角贴纸条'));
    measureBox.textContent = '';
    measureBox.append(probe);
    return measureBox.scrollHeight + 12;
  }

  function paginateBook(book) {
    const physicalPages = [];
    const startPageIdxByEntry = [];

    const FIRST_MAX_H = 314;
    const CONT_MAX_H = 374;

    book.entries.forEach((entry, eIdx) => {
      startPageIdxByEntry[eIdx] = physicalPages.length;
      const tailReserve = measureTailReserve(entry);

      const rawParas = String(entry.content ?? '')
        .replace(/\r\n/g, '\n')
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const remaining = rawParas.length ? [...rawParas] : [''];
      let isFirst = true;

      while (remaining.length > 0) {
        const baseMax = isFirst ? FIRST_MAX_H : CONT_MAX_H;
        const currentParas = [];

        while (remaining.length > 0) {
          const nextPara = remaining[0];
          const candidate = [...currentParas, nextPara];
          const limit = remaining.length === 1 ? Math.max(80, baseMax - tailReserve) : baseMax;

          if (measureParagraphsHeight(candidate) <= limit) {
            currentParas.push(remaining.shift());
          } else {
            let lo = 1;
            let hi = nextPara.length;
            let best = 0;
            while (lo <= hi) {
              const mid = (lo + hi) >> 1;
              if (measureParagraphsHeight([...currentParas, nextPara.slice(0, mid)]) <= baseMax) {
                best = mid;
                lo = mid + 1;
              } else {
                hi = mid - 1;
              }
            }
            if (best >= 10 || (currentParas.length === 0 && best >= 1)) {
              currentParas.push(nextPara.slice(0, best));
              remaining[0] = nextPara.slice(best).trimStart();
              if (!remaining[0]) remaining.shift();
            } else if (currentParas.length === 0) {
              currentParas.push(remaining.shift());
            }
            break;
          }
        }

        const isLast = remaining.length === 0;
        if (isLast && tailReserve > 0 && measureParagraphsHeight(currentParas) > (baseMax - tailReserve)) {
          physicalPages.push({ type: 'entry', entry, paragraphs: currentParas, isFirst, isLast: false });
          physicalPages.push({ type: 'entry', entry, paragraphs: [], isFirst: false, isLast: true });
        } else {
          physicalPages.push({ type: 'entry', entry, paragraphs: currentParas, isFirst, isLast });
        }
        isFirst = false;
      }
    });

    const spreads = [];
    spreads.push({
      left: { type: 'title', book, num: '01' },
      right: physicalPages[0] ? { ...physicalPages[0], num: '02' } : { type: 'blank', num: '02', isCurrent: book.isCurrent },
    });

    for (let i = 1; i < physicalPages.length; i += 2) {
      const leftNum = String(i + 2).padStart(2, '0');
      const rightNum = String(i + 3).padStart(2, '0');
      spreads.push({
        left: { ...physicalPages[i], num: leftNum },
        right: physicalPages[i + 1]
          ? { ...physicalPages[i + 1], num: rightNum }
          : { type: 'blank', num: rightNum, isCurrent: book.isCurrent, total: book.entries.length },
      });
    }

    entryStartSpread = startPageIdxByEntry.map((pIdx) => (pIdx === 0 ? 0 : Math.floor((pIdx + 1) / 2)));
    return spreads;
  }

  // ── 数据加载（优先后端 monthStats，自带纯前端聚合兜底） ──
  async function loadInitialData() {
    centerNotice.hidden = false;
    noticeCard.textContent = '整理书架中…';
    try {
      const d = await ctx.fetchJson('/api/notebook/entries?limit=200');
      if (destroyed) return;
      if (!d.available) {
        available = false;
        ctx.onMetaUpdate?.('手账插件未启用');
        noticeCard.textContent = '手账插件还没开启';
        noticeCard.append(el('span', '', '可在左下角设置齿轮的「插件」里开启 fish-notebook'));
        return;
      }

      available = true;
      allLoadedEntries = Array.isArray(d.entries) ? d.entries : [];
      const months = Array.isArray(d.months) ? d.months : [];

      entriesByMonth = new Map();
      for (const e of allLoadedEntries) {
        const ym = String(e.bizDate ?? '').slice(0, 7);
        if (!ym) continue;
        if (!entriesByMonth.has(ym)) entriesByMonth.set(ym, []);
        entriesByMonth.get(ym).push(e);
      }

      const statsMap = new Map();
      if (Array.isArray(d.monthStats) && d.monthStats.length) {
        for (const st of d.monthStats) {
          if (!st?.month) continue;
          statsMap.set(String(st.month), {
            count: Number(st.count) || 0,
            hasNotes: Boolean(st.hasNotes),
          });
        }
      }

      const orderedMonths = months.length
        ? [...months].sort((a, b) => String(b).localeCompare(String(a)))
        : [...entriesByMonth.keys()].sort((a, b) => b.localeCompare(a));

      monthVolumes = orderedMonths.map((ym) => {
        const localList = entriesByMonth.get(ym) || [];
        const stat = statsMap.get(ym);
        return {
          ym,
          count: stat ? stat.count : localList.length,
          hasNotes: stat
            ? stat.hasNotes
            : localList.some((e) => Array.isArray(e.userNotes) && e.userNotes.length > 0),
        };
      });

      const totalEntries = statsMap.size
        ? [...statsMap.values()].reduce((s, v) => s + v.count, 0)
        : (d.total ?? allLoadedEntries.length);
      ctx.onMetaUpdate?.(`${totalEntries} 篇手账`);

      if (!monthVolumes.length) {
        shelfYear.textContent = getBeijingYM().slice(0, 4);
        shelfMeta.textContent = '0 册 · 0 篇手账';
        noticeCard.textContent = '书架上还是空的';
        noticeCard.append(el('span', '', '每天最多落笔一篇，等月白哪天兴致来了自己写下来'));
        renderShelf(null);
        return;
      }

      centerNotice.hidden = true;
      renderShelf(null);
      handleSearch(query);
    } catch (err) {
      if (destroyed) return;
      noticeCard.textContent = '手账暂时读不出来';
      noticeCard.append(el('span', '', err.message || '请稍后再试'));
    }
  }

  async function ensureMonthEntries(ym) {
    const vol = monthVolumes.find((v) => v.ym === ym);
    const cached = entriesByMonth.get(ym);
    if (cached && (!vol || cached.length >= vol.count)) return cached;
    const d = await ctx.fetchJson(`/api/notebook/entries?month=${encodeURIComponent(ym)}&limit=60`);
    const list = Array.isArray(d.entries) ? d.entries : [];
    entriesByMonth.set(ym, list);
    if (vol) {
      vol.count = Math.max(vol.count, list.length);
      vol.hasNotes = list.some((e) => Array.isArray(e.userNotes) && e.userNotes.length > 0);
    }
    return list;
  }

  // ── 渲染书架（严格直立，无占位册，右侧直立小鲸鱼书立） ──
  function renderShelf(highlightYMs) {
    const totalEntries = monthVolumes.reduce((s, v) => s + v.count, 0);
    const years = [...new Set(monthVolumes.map((v) => v.ym.slice(0, 4)))];
    shelfYear.textContent = years.length > 1 ? `${years[years.length - 1]} – ${years[0]}` : (years[0] || '');
    shelfMeta.textContent = `${monthVolumes.length} 册 · ${totalEntries} 篇手账`;

    shelfBooks.textContent = '';
    for (const vol of monthVolumes) {
      const { year, monthNum, monthInt, monthCn } = parseYM(vol.ym);
      const pal = MONTH_PALETTE[monthInt] || MONTH_PALETTE[12];
      const depth = getBookDepth(vol.count);
      const slotW = Math.round(depth * SHELF_SCALE);
      const slotH = Math.round(PAGE_H * SHELF_SCALE);

      const slot = el('div', 'jb-slot');
      if (highlightYMs && !highlightYMs.has(vol.ym)) slot.classList.add('is-dimmed');
      slot.dataset.ym = vol.ym;
      slot.style.setProperty('--slot-w', `${slotW}px`);
      slot.style.setProperty('--slot-h', `${slotH}px`);
      slot.style.setProperty('--cover-bg', pal.bg);
      slot.style.setProperty('--cover-ink', pal.ink);
      slot.setAttribute('role', 'button');
      slot.setAttribute('tabindex', '0');
      slot.setAttribute('aria-label', `翻开 ${year}年${monthNum}月手账，共${vol.count}篇`);

      slot.append(
        el('span', 'jb-slot-tip', `翻开 · ${year}年${monthNum}月`),
        el('div', 'jb-slot-shadow'),
      );

      const visual = el('div', 'jb-spine-visual jb-cotton');
      if (vol.hasNotes) {
        const st = el('div', 'jb-spine-sticky');
        st.title = '夹着页角留言';
        visual.append(st);
      }
      visual.append(
        el('span', 'jb-spine-year', year),
        el('span', 'jb-spine-tag', monthCn),
        el('span', 'jb-spine-count', `共${vol.count}篇`),
      );
      slot.append(visual);

      slot.addEventListener('click', () => {
        if (stage === 'shelf') pullBookUp(vol.ym, slot, null);
      });
      slot.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && stage === 'shelf') {
          e.preventDefault();
          pullBookUp(vol.ym, slot, null);
        }
      });
      shelfBooks.append(slot);
    }

    // 右侧极简手绘小鲸鱼书立
    const bookend = el('div', 'jb-bookend');
    bookend.innerHTML = BOOKEND_WHALE_SVG;
    shelfBooks.append(bookend);
  }

  // ── 构建 6 面真实 CSS 3D 书本 DOM ──
  let domRefs = {};

  function buildBook3D(book) {
    const depth = getBookDepth(book.entries.length);
    const book3d = el('div', 'jb-book-3d');
    book3d.style.setProperty('--w', `${PAGE_W}px`);
    book3d.style.setProperty('--h', `${PAGE_H}px`);
    book3d.style.setProperty('--d', `${depth}px`);
    book3d.style.setProperty('--cover-bg', book.pal.bg);
    book3d.style.setProperty('--cover-ink', book.pal.ink);
    book3d.style.setProperty('--book-accent', book.pal.accent);
    book3d.style.setProperty('--book-washi', book.pal.washi);
    book3d.style.setProperty('--book-hl', book.pal.hl);

    book3d.append(el('div', 'jb-actor-shadow'));

    // 左侧 3D 书脊
    const spine = el('div', 'jb-face-spine jb-cotton');
    if (book.hasNotes) spine.append(el('div', 'jb-spine-sticky'));
    spine.append(
      el('span', 'jb-spine-year', book.year),
      el('span', 'jb-spine-tag', book.monthCn),
      el('span', 'jb-spine-count', `共${book.entries.length}篇`),
    );

    // 封底与三面纸口
    const back = el('div', 'jb-face-back jb-cotton');
    const fore = el('div', 'jb-face-fore');
    const topEdge = el('div', 'jb-face-top');
    const botEdge = el('div', 'jb-face-bottom');

    // 右页底板
    const rightBase = el('div', 'jb-right-base jb-cotton');
    const paperRight = el('div', 'jb-paper-sheet jb-paper-right');
    const rightPageInner = el('div', 'jb-page-inner');
    const cornerRight = el('div', 'jb-corner-hit jb-corner-right');
    cornerRight.title = '点击翻到下一页';
    cornerRight.append(el('span', 'jb-corner-tip', '下一页'), el('div', 'jb-corner-curl'));
    paperRight.append(rightPageInner, cornerRight);
    rightBase.append(paperRight);
    const stackRight = el('div', 'jb-stack-right');

    // 3D 单页翻动纸片
    const flipSheet = el('div', 'jb-flip-sheet');
    const flipFrontWrap = el('div', 'jb-flip-front');
    const flipFront = el('div', 'jb-page-inner');
    flipFrontWrap.append(flipFront, el('div', 'jb-flip-shade'));
    const flipBackWrap = el('div', 'jb-flip-back');
    const flipBack = el('div', 'jb-page-inner');
    flipBackWrap.append(flipBack, el('div', 'jb-flip-shade'));
    flipSheet.append(flipFrontWrap, flipBackWrap);

    // 右上角无遮挡丝带「目录」签
    const ribbonWrap = el('div', 'jb-ribbon-wrap');
    const ribbonBtn = el('button', 'jb-ribbon-btn');
    ribbonBtn.type = 'button';
    ribbonBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><line x1="2.5" y1="4" x2="13.5" y2="4"/><line x1="2.5" y1="8" x2="13.5" y2="8"/><line x1="2.5" y1="12" x2="10" y2="12"/></svg>';
    ribbonBtn.append(el('span', '', '目录'));
    const tocDrop = el('div', 'jb-toc-drop');
    tocDrop.hidden = true;
    ribbonWrap.append(ribbonBtn, tocDrop);

    // 双面 3D 封面铰链（正面=哑光棉纸封面，背面=真实左页 + 左侧书边纸叠）
    const coverLeaf = el('div', 'jb-cover-leaf');
    const coverFront = el('div', 'jb-cover-front jb-cotton');
    coverFront.append(el('div', 'jb-cover-groove-1'), el('div', 'jb-cover-groove-2'));

    const label = el('div', 'jb-cover-label');
    label.append(
      el('div', 'jb-cover-label-ym', `${book.year} · ${book.monthNum}`),
      el('div', 'jb-cover-label-mon', book.monthCn),
      el('div', 'jb-cover-label-rule'),
      el('div', 'jb-cover-label-sub', `月白手账 · 共 ${book.entries.length} 篇`),
    );
    const cFoot = el('div', 'jb-cover-footer');
    cFoot.innerHTML = COVER_MOON_SVG;
    cFoot.append(el('span', 'jb-cover-footer-hint', '点击封面翻开'));
    coverFront.append(label, cFoot);

    const coverInside = el('div', 'jb-cover-inside jb-cotton');
    const stackLeft = el('div', 'jb-stack-left');
    const paperLeft = el('div', 'jb-paper-sheet jb-paper-left');
    const leftPageInner = el('div', 'jb-page-inner');
    const cornerLeft = el('div', 'jb-corner-hit jb-corner-left');
    cornerLeft.title = '点击翻回上一页';
    cornerLeft.append(el('div', 'jb-corner-curl'), el('span', 'jb-corner-tip', '上一页'));
    paperLeft.append(leftPageInner, cornerLeft);
    coverInside.append(stackLeft, paperLeft);

    coverLeaf.append(coverFront, coverInside);

    book3d.append(
      spine, back, fore, topEdge, botEdge,
      rightBase, stackRight,
      flipSheet, ribbonWrap, coverLeaf,
    );

    // 绑定书内事件
    ribbonBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      tocDrop.hidden = !tocDrop.hidden;
    });
    tocDrop.addEventListener('click', (e) => e.stopPropagation());
    cornerLeft.addEventListener('click', (e) => {
      e.stopPropagation();
      flipToSpread(currentSpreadIdx - 1);
    });
    cornerRight.addEventListener('click', (e) => {
      e.stopPropagation();
      flipToSpread(currentSpreadIdx + 1);
    });

    domRefs = {
      book3d, coverLeaf, leftPageInner, rightPageInner,
      cornerLeft, cornerRight, stackLeft, stackRight,
      flipSheet, flipFront, flipBack, ribbonBtn, tocDrop,
    };

    actorWrap.textContent = '';
    actorWrap.append(book3d);
  }

  // ── 渲染单页内容（藏书票扉页 / 首篇页 / 续页 / 空白页 + 真实互动页角便签） ──
  function refreshMonthHasNotes(ym) {
    const list = entriesByMonth.get(ym) || [];
    const hasNotes = list.some((e) => Array.isArray(e.userNotes) && e.userNotes.length > 0);
    const vol = monthVolumes.find((v) => v.ym === ym);
    if (vol && vol.hasNotes !== hasNotes) {
      vol.hasNotes = hasNotes;
      const slot = shelfBooks.querySelector(`.jb-slot[data-ym="${CSS.escape(ym)}"] .jb-spine-visual`);
      if (slot) {
        const old = slot.querySelector('.jb-spine-sticky');
        if (hasNotes && !old) slot.prepend(el('div', 'jb-spine-sticky'));
        if (!hasNotes && old) old.remove();
      }
    }
  }

  function renderSlotInto(targetEl, slot, isRight, { interactive = true } = {}) {
    targetEl.textContent = '';

    if (!slot || slot.type === 'blank') {
      const blank = el('div', 'jb-blank-page');
      blank.innerHTML = BLANK_TAIL_SVG;
      blank.append(el('span', '', slot?.isCurrent ? '今天还没落笔…' : `本月至此 · 共 ${slot?.total ?? 0} 篇`));
      const foot = el('div', 'jb-page-foot');
      foot.append(el('span'), el('span', 'jb-page-num', slot?.num || ''));
      targetEl.append(blank, foot);
      return;
    }

    if (slot.type === 'title') {
      const b = slot.book;
      const wrap = el('div', 'jb-title-wrap');

      const exWrap = el('div', 'jb-ex-wrap');
      exWrap.append(el('div', 'jb-washi'));
      const card = el('div', 'jb-ex-card');
      const emblem = el('div');
      emblem.style.cssText = 'color:var(--book-accent);display:flex;justify-content:center;opacity:0.82;';
      emblem.innerHTML = EXLIBRIS_WHALE_SVG;
      card.append(
        emblem,
        el('div', 'jb-ex-kicker', 'EX LIBRIS · 月白手账'),
        el('div', 'jb-ex-ym', `${b.year} · ${b.monthCn}`),
        el('div', 'jb-ex-vol', `共 ${b.entries.length} 篇`),
      );
      exWrap.append(card);
      wrap.append(exWrap);

      // 中部摘录本月最新 P.S.（无则取首篇首句）+ 水彩刷色底纹
      let quote = '';
      let quoteDate = '';
      for (let i = b.entries.length - 1; i >= 0; i--) {
        if (b.entries[i].psNote && String(b.entries[i].psNote).trim()) {
          quote = String(b.entries[i].psNote).trim();
          quoteDate = fmtQuoteDate(b.entries[i].bizDate);
          break;
        }
      }
      if (!quote && b.entries.length) {
        quote = firstSentenceOf(b.entries[0].content);
        quoteDate = fmtQuoteDate(b.entries[0].bizDate);
      }
      if (quote) {
        const qa = el('div', 'jb-quote-area');
        const qt = el('div', 'jb-quote-text');
        qt.append(document.createTextNode('“'), el('span', 'jb-watercolor', quote), document.createTextNode('”'));
        qa.append(qt, el('div', 'jb-quote-date', `—— ${quoteDate}`));
        wrap.append(qa);
      }

      const foot = el('div', 'jb-page-foot');
      foot.style.width = '100%';
      foot.append(el('span', 'jb-page-num', slot.num), el('span'));
      wrap.append(foot);
      targetEl.append(wrap);
      return;
    }

    // 正式手账页（首篇页 / 自动续页）
    const e = slot.entry;
    if (slot.isFirst) {
      const head = el('div', 'jb-entry-head');
      head.append(el('span', 'jb-entry-date', fmtDateWithWeekday(e.bizDate)));
      const wStrip = el('div', 'jb-weather-strip');
      const activeW = detectWeatherKey(e);
      for (const wk of ['sun', 'cloud', 'rain', 'moon']) {
        const wEl = el('span', `jb-w-icon${wk === activeW ? ' active' : ''}`);
        wEl.innerHTML = WEATHER_SVGS[wk] + (wk === activeW ? PENCIL_CIRCLE : '');
        wStrip.append(wEl);
      }
      head.append(wStrip);
      targetEl.append(head);

      const tRow = el('div', 'jb-title-row');
      const h2 = el('h2', 'jb-entry-title');
      appendHighlighted(h2, e.title || '无题', query);
      tRow.append(h2);
      const moodInfo = ctx.MOOD_MAP?.[e.mood];
      if (moodInfo) {
        tRow.append(el('span', 'jb-mood-stamp', moodInfo.label));
      }
      targetEl.append(tRow);
    } else {
      const ch = el('div', 'jb-cont-head');
      ch.append(
        el('span', '', `续 · ${ctx.fmtDateShort(e.bizDate)}`),
        el('span', '', e.title || ''),
      );
      targetEl.append(ch);
    }

    const bodyEl = el('div', 'jb-entry-body');
    for (const para of slot.paragraphs) {
      const p = document.createElement('p');
      appendHighlighted(p, para, query);
      bodyEl.append(p);
    }
    targetEl.append(bodyEl);

    // 浮贴 P.S. 与页角留言便签（永远跟随该篇最后一页）
    if (slot.isLast) {
      const tail = el('div', 'jb-tail-float');
      if (e.psNote) {
        const psEl = el('div', 'jb-entry-ps');
        appendHighlighted(psEl, `P.S. ${e.psNote}`, query);
        tail.append(psEl);
      }

      if (!Array.isArray(e.userNotes)) e.userNotes = [];
      const notes = e.userNotes;
      const notesStack = el('div', 'jb-notes-stack');

      function paintNotes() {
        notesStack.textContent = '';
        notesStack.hidden = notes.length === 0;
        for (const n of notes) {
          const sn = el('div', 'jb-sticky-note');
          const main = el('div', 'jb-sticky-main');
          main.append(el('div', '', n.text ?? ''));
          const meta = el('div', 'jb-sticky-meta');
          meta.append(el('span', '', ctx.fmtTime(n.createdAt) || '刚刚'));
          if (n.seen) meta.append(el('span', 'jb-seen-chip', '她看过了 ✓'));
          main.append(meta);
          sn.append(main);

          if (interactive) {
            const del = el('button', 'jb-sticky-del', '×');
            del.type = 'button';
            del.title = '撕掉这张页角纸条';
            del.addEventListener('click', async (ev) => {
              ev.stopPropagation();
              try {
                await ctx.fetchJson('/api/notebook/entries/note/delete', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ id: n.id }),
                });
                const idx = notes.findIndex((x) => x.id === n.id);
                if (idx >= 0) notes.splice(idx, 1);
                refreshMonthHasNotes(activeBook.ym);
                repaginateActive(e.id);
                ctx.flash?.('已撕掉这张纸条');
              } catch (err) {
                ctx.flash?.(`删除失败：${err.message}`);
              }
            });
            sn.append(del);
          }
          notesStack.append(sn);
        }
      }
      paintNotes();
      tail.append(notesStack);

      if (interactive) {
        const trigger = el('button', 'jb-note-trigger', '+ 页角贴纸条');
        trigger.type = 'button';

        const form = el('form', 'jb-note-form');
        form.hidden = true;
        const nInput = document.createElement('input');
        nInput.type = 'text';
        nInput.maxLength = 200;
        nInput.placeholder = '留一句批注，下次聊天她会看到…';
        let ime = false;
        nInput.addEventListener('compositionstart', () => { ime = true; });
        nInput.addEventListener('compositionend', () => { ime = false; });
        nInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' && (ime || ev.isComposing)) ev.preventDefault();
        });
        const okBtn = el('button', 'jb-note-btn', '贴上');
        okBtn.type = 'submit';
        const noBtn = el('button', 'jb-note-btn ghost', '算了');
        noBtn.type = 'button';
        form.append(nInput, okBtn, noBtn);

        trigger.addEventListener('click', (ev) => {
          ev.stopPropagation();
          trigger.hidden = true;
          form.hidden = false;
          nInput.focus();
        });
        noBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          form.hidden = true;
          trigger.hidden = false;
        });
        form.addEventListener('click', (ev) => ev.stopPropagation());
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (ime) return;
          const txt = nInput.value.trim();
          if (!txt) return;
          okBtn.disabled = true;
          try {
            const r = await ctx.fetchJson('/api/notebook/entries/note', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ entryId: e.id, text: txt }),
            });
            if (r.note) notes.push(r.note);
            nInput.value = '';
            form.hidden = true;
            trigger.hidden = false;
            refreshMonthHasNotes(activeBook.ym);
            repaginateActive(e.id);
            ctx.flash?.('纸条贴在页角啦，下次聊天她会看到');
          } catch (err) {
            ctx.flash?.(`贴纸条失败：${err.message}`);
          } finally {
            okBtn.disabled = false;
          }
        });
        tail.append(trigger, form);
      }

      targetEl.append(tail);
    }

    const foot = el('div', 'jb-page-foot');
    const doodleSpan = el('span', slot.isLast ? 'jb-corner-doodle' : '');
    if (slot.isLast) {
      doodleSpan.innerHTML = DOODLE_SVGS[(Number(e.id) || 0) % DOODLE_SVGS.length];
    }
    const numSpan = el('span', 'jb-page-num', slot.num);
    if (isRight) foot.append(doodleSpan, numSpan);
    else foot.append(numSpan, doodleSpan);
    targetEl.append(foot);
  }

  function renderSpreadIntoBook(idx) {
    const sp = spreadList[idx];
    if (!sp || !domRefs.leftPageInner) return;

    renderSlotInto(domRefs.leftPageInner, sp.left, false, { interactive: true });
    renderSlotInto(domRefs.rightPageInner, sp.right, true, { interactive: true });

    domRefs.cornerLeft.classList.toggle('disabled', idx <= 0);
    domRefs.cornerRight.classList.toggle('disabled', idx >= spreadList.length - 1);

    // 左右纸叠厚度随翻页进度动态一厚一薄
    const total = Math.max(1, spreadList.length - 1);
    const ratio = spreadList.length === 1 ? 0.5 : idx / total;
    const maxRim = Math.min(12, Math.max(4, spreadList.length * 3));
    const lw = Math.max(2, Math.round(2 + maxRim * ratio));
    const rw = Math.max(2, Math.round(2 + maxRim * (1 - ratio)));
    domRefs.stackLeft.style.width = `${lw}px`;
    domRefs.stackLeft.style.left = `${-lw}px`;
    domRefs.stackRight.style.width = `${rw}px`;
    domRefs.stackRight.style.right = `${-rw}px`;

    spreadCounter.textContent = `第 ${idx + 1} / ${spreadList.length} 跨页`;
    btnPrev.disabled = idx <= 0;
    btnNext.disabled = idx >= spreadList.length - 1;
    renderTocDropdown();
  }

  function renderTocDropdown() {
    if (!domRefs.tocDrop || !activeBook) return;
    domRefs.tocDrop.textContent = '';

    const homeBtn = el('button', `jb-toc-item${currentSpreadIdx === 0 ? ' is-cur' : ''}`);
    homeBtn.type = 'button';
    homeBtn.append(el('span', 'jb-toc-title', '回到扉页'), el('span', 'jb-toc-date', '01'));
    homeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      domRefs.tocDrop.hidden = true;
      flipToSpread(0);
    });
    domRefs.tocDrop.append(homeBtn);

    activeBook.entries.forEach((entry, i) => {
      const spIdx = entryStartSpread[i] || 0;
      const btn = el('button', `jb-toc-item${currentSpreadIdx === spIdx ? ' is-cur' : ''}`);
      btn.type = 'button';
      btn.append(
        el('span', 'jb-toc-title', entry.title || '无题'),
        el('span', 'jb-toc-date', ctx.fmtDateShort(entry.bizDate)),
      );
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        domRefs.tocDrop.hidden = true;
        flipToSpread(spIdx);
      });
      domRefs.tocDrop.append(btn);
    });
  }

  function repaginateActive(focusEntryId = null) {
    if (!activeBook) return;
    spreadList = paginateBook(activeBook);
    if (focusEntryId != null) {
      let hitSp = currentSpreadIdx;
      for (let s = 0; s < spreadList.length; s++) {
        if (String(spreadList[s].left?.entry?.id) === String(focusEntryId) ||
            String(spreadList[s].right?.entry?.id) === String(focusEntryId)) {
          hitSp = s;
        }
      }
      currentSpreadIdx = Math.min(hitSp, spreadList.length - 1);
    } else {
      currentSpreadIdx = Math.min(currentSpreadIdx, spreadList.length - 1);
    }
    renderSpreadIntoBook(currentSpreadIdx);
  }

  // ── 两段式纯垂直抽书 (0.65s 上抽 -> 0.08s 轻顿 -> 0.85s 居中转正) ──
  async function pullBookUp(ym, slotEl, targetEntryOpts) {
    const vol = monthVolumes.find((v) => v.ym === ym);
    if (!vol) return;

    let rawEntries;
    try {
      rawEntries = await ensureMonthEntries(ym);
    } catch (err) {
      ctx.flash?.(`读取手账失败：${err.message}`);
      return;
    }
    if (destroyed) return;

    const sorted = [...rawEntries].sort((a, b) => {
      const da = String(a.bizDate ?? '');
      const db = String(b.bizDate ?? '');
      if (da !== db) return da.localeCompare(db);
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });

    const { year, monthNum, monthInt, monthCn } = parseYM(ym);
    activeBook = {
      ym,
      year,
      monthNum,
      monthCn,
      pal: MONTH_PALETTE[monthInt] || MONTH_PALETTE[12],
      count: sorted.length,
      hasNotes: sorted.some((e) => Array.isArray(e.userNotes) && e.userNotes.length > 0),
      isCurrent: ym === getBeijingYM(),
      entries: sorted,
    };
    activeSlotEl = slotEl || shelfBooks.querySelector(`.jb-slot[data-ym="${CSS.escape(ym)}"]`);

    const rootRect = root.getBoundingClientRect();
    const slotRect = activeSlotEl
      ? activeSlotEl.getBoundingClientRect()
      : { left: rootRect.left + rootRect.width / 2, top: rootRect.top + rootRect.height / 2, width: 30, height: 280 };
    originCenter = {
      x: slotRect.left - rootRect.left + slotRect.width / 2,
      y: slotRect.top - rootRect.top + slotRect.height / 2,
    };

    buildBook3D(activeBook);
    actorWrap.className = 'jb-actor-wrap';

    spreadList = paginateBook(activeBook);
    let targetEntryIdx = null;
    if (targetEntryOpts && (targetEntryOpts.entryId || targetEntryOpts.bizDate)) {
      const idx = activeBook.entries.findIndex((e) =>
        (targetEntryOpts.entryId && String(e.id) === String(targetEntryOpts.entryId)) ||
        (targetEntryOpts.bizDate && String(e.bizDate) === String(targetEntryOpts.bizDate)));
      if (idx >= 0) targetEntryIdx = idx;
    }

    if (typeof targetEntryOpts?.restoreSpreadIdx === 'number') {
      // 恢复上次阅读：停在上次那一跨页（越界就夹回范围内）
      currentSpreadIdx = Math.max(0, Math.min(spreadList.length - 1, targetEntryOpts.restoreSpreadIdx));
    } else if (typeof targetEntryIdx === 'number' && entryStartSpread[targetEntryIdx] !== undefined) {
      currentSpreadIdx = entryStartSpread[targetEntryIdx];
    } else {
      // 当月在写册子自动落到最新写完的一页；往月归档册停在第 1 跨页（扉页 + 第 1 篇）
      currentSpreadIdx = activeBook.isCurrent ? spreadList.length - 1 : 0;
    }

    renderSpreadIntoBook(currentSpreadIdx);
    searchHitsEl.hidden = true;

    actorWrap.style.transition = 'none';
    actorWrap.style.left = `${originCenter.x - PAGE_W / 2}px`;
    actorWrap.style.top = `${originCenter.y - PAGE_H / 2}px`;
    actorWrap.style.transform = `translate3d(0px, -16px, 0px) scale(${SHELF_SCALE})`;

    domRefs.book3d.style.transition = 'none';
    domRefs.book3d.style.transform = 'rotateY(90deg) rotateX(0deg) rotateZ(0deg)';

    if (activeSlotEl) activeSlotEl.classList.add('is-taken');
    stageOverlay.classList.add('active');
    void actorWrap.offsetWidth;

    const finishToHeld = () => {
      clearTimers();
      shelfScene.classList.add('receded');
      const center = getStageCenter();
      const heldScale = getHeldScale();
      actorWrap.style.transition = 'none';
      domRefs.book3d.style.transition = 'none';
      actorWrap.style.transform = `translate3d(${(center.x - originCenter.x).toFixed(1)}px, ${(center.y - originCenter.y).toFixed(1)}px, 0px) scale(${heldScale.toFixed(4)})`;
      domRefs.book3d.style.transform = 'rotateY(0deg) rotateX(0deg) rotateZ(0deg)';
      stage = 'held';
      actorWrap.classList.add('is-held');
      heldBar.classList.add('visible');
      saveReadingState('held');
      if (typeof targetEntryIdx === 'number') openBook();
    };

    if (targetEntryOpts?.instantOpen || targetEntryOpts?.instantHeld || reducedMotion) {
      finishToHeld();
      if (targetEntryOpts?.instantOpen) openBook(true);
      return;
    }

    stage = 'pulling';
    skipAction = finishToHeld;

    // 阶段 1 (0.65s)：纯垂直向上抽出书架
    actorWrap.style.transition = 'transform 0.65s cubic-bezier(0.22, 0.82, 0.32, 1)';
    actorWrap.style.transform = `translate3d(0px, -148px, 30px) scale(${SHELF_SCALE})`;

    // 停顿 0.08s → 阶段 2 (0.85s)：移至中央并转正封面
    later(730, () => {
      if (stage !== 'pulling') return;
      stage = 'straightening';
      shelfScene.classList.add('receded');
      const center = getStageCenter();
      const heldScale = getHeldScale();
      actorWrap.style.transition = 'transform 0.85s cubic-bezier(0.28, 0.08, 0.22, 1)';
      domRefs.book3d.style.transition = 'transform 0.85s cubic-bezier(0.28, 0.08, 0.22, 1)';
      actorWrap.style.transform = `translate3d(${(center.x - originCenter.x).toFixed(1)}px, ${(center.y - originCenter.y).toFixed(1)}px, 0px) scale(${heldScale.toFixed(4)})`;
      domRefs.book3d.style.transform = 'rotateY(0deg) rotateX(0deg) rotateZ(0deg)';

      later(860, () => {
        if (stage !== 'straightening') return;
        finishToHeld();
      });
    });
  }

  // ── 180° 平摊翻开 (0.85s) & 两级退回 ──
  function openBook(instant = false) {
    if (stage !== 'held' || !activeBook) return;
    clearTimers();
    stage = 'opening';
    heldBar.classList.remove('visible');
    actorWrap.classList.remove('is-held');

    const center = getStageCenter();
    const openScale = getOpenScale();
    const dx = center.x - originCenter.x + (PAGE_W / 2) * openScale;
    const dy = center.y - originCenter.y + 8;

    const finishOpen = () => {
      clearTimers();
      actorWrap.style.transition = 'none';
      domRefs.coverLeaf.style.transition = 'none';
      actorWrap.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${openScale.toFixed(4)})`;
      domRefs.coverLeaf.style.transform = 'translateZ(calc(var(--d) * 0.5)) rotateY(-180deg)';
      stage = 'open';
      actorWrap.classList.add('is-open');
      openBar.classList.add('visible');
      saveReadingState('open');
    };

    if (instant || reducedMotion) {
      finishOpen();
      return;
    }

    skipAction = finishOpen;
    actorWrap.style.transition = 'transform 0.85s cubic-bezier(0.32, 0.06, 0.24, 1)';
    domRefs.book3d.style.transition = 'transform 0.35s ease';
    domRefs.coverLeaf.style.transition = 'transform 0.85s cubic-bezier(0.32, 0.06, 0.24, 1)';
    actorWrap.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${openScale.toFixed(4)})`;
    domRefs.book3d.style.transform = 'rotateY(0deg) rotateX(0deg) rotateZ(0deg)';
    domRefs.coverLeaf.style.transform = 'translateZ(calc(var(--d) * 0.5)) rotateY(-180deg)';

    later(860, () => {
      if (stage === 'opening') finishOpen();
    });
  }

  function closeToHeld(onComplete) {
    if (stage !== 'open') {
      if (onComplete) onComplete();
      return;
    }
    clearTimers();
    stage = 'closing';
    openBar.classList.remove('visible');
    actorWrap.classList.remove('is-open');
    if (domRefs.tocDrop) domRefs.tocDrop.hidden = true;

    const center = getStageCenter();
    const heldScale = getHeldScale();
    const dx = center.x - originCenter.x;
    const dy = center.y - originCenter.y;
    const dur = onComplete ? 560 : 700;

    const finishClose = () => {
      clearTimers();
      actorWrap.style.transition = 'none';
      domRefs.coverLeaf.style.transition = 'none';
      actorWrap.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${heldScale.toFixed(4)})`;
      domRefs.coverLeaf.style.transform = 'translateZ(calc(var(--d) * 0.5)) rotateY(0deg)';
      if (onComplete) {
        onComplete();
      } else {
        stage = 'held';
        actorWrap.classList.add('is-held');
        heldBar.classList.add('visible');
        saveReadingState('held');
      }
    };

    skipAction = finishClose;
    actorWrap.style.transition = `transform ${dur / 1000}s cubic-bezier(0.32, 0.06, 0.24, 1)`;
    domRefs.coverLeaf.style.transition = `transform ${dur / 1000}s cubic-bezier(0.32, 0.06, 0.24, 1)`;
    actorWrap.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${heldScale.toFixed(4)})`;
    domRefs.coverLeaf.style.transform = 'translateZ(calc(var(--d) * 0.5)) rotateY(0deg)';

    later(dur + 20, () => {
      if (stage === 'closing') finishClose();
    });
  }

  function returnToShelf() {
    if (!activeBook) return;
    if (stage !== 'held' && stage !== 'open') return;

    const doReturn = () => {
      clearTimers();
      stage = 'returning';
      heldBar.classList.remove('visible');
      actorWrap.classList.remove('is-held');
      shelfScene.classList.remove('receded');
      stageOverlay.classList.remove('active');

      const finishReturn = () => {
        clearTimers();
        if (activeSlotEl) activeSlotEl.classList.remove('is-taken');
        actorWrap.textContent = '';
        actorWrap.className = 'jb-actor-wrap';
        activeBook = null;
        activeSlotEl = null;
        domRefs = {};
        stage = 'shelf';
        writeSavedJournalState(null);
        handleSearch(query);
      };

      skipAction = finishReturn;

      // 逆向阶段 2 (0.70s)：移回槽位上方并转回书脊
      actorWrap.style.transition = 'transform 0.70s cubic-bezier(0.28, 0.08, 0.22, 1)';
      domRefs.book3d.style.transition = 'transform 0.70s cubic-bezier(0.28, 0.08, 0.22, 1)';
      actorWrap.style.transform = `translate3d(0px, -148px, 30px) scale(${SHELF_SCALE})`;
      domRefs.book3d.style.transform = 'rotateY(90deg) rotateX(0deg) rotateZ(0deg)';

      // 逆向阶段 1 (0.55s)：垂直向下插回原位
      later(720, () => {
        if (stage !== 'returning') return;
        stage = 'inserting';
        actorWrap.style.transition = 'transform 0.55s cubic-bezier(0.22, 0.82, 0.32, 1)';
        actorWrap.style.transform = `translate3d(0px, 0px, 0px) scale(${SHELF_SCALE})`;
        later(560, () => {
          if (stage === 'inserting') finishReturn();
        });
      });
    };

    if (stage === 'open') closeToHeld(doReturn);
    else doReturn();
  }

  // ── 单段连续 3D 翻页 (0.68s，严禁 50% 停顿帧) ──
  function flipToSpread(targetIdx) {
    if (stage !== 'open' || targetIdx === currentSpreadIdx) return;
    if (targetIdx < 0 || targetIdx >= spreadList.length) return;

    if (domRefs.tocDrop) domRefs.tocDrop.hidden = true;
    if (reducedMotion || !domRefs.flipSheet) {
      currentSpreadIdx = targetIdx;
      renderSpreadIntoBook(currentSpreadIdx);
      saveReadingState('open');
      return;
    }

    stage = 'flipping';
    const dir = targetIdx > currentSpreadIdx ? 'next' : 'prev';
    const oldSp = spreadList[currentSpreadIdx];
    const newSp = spreadList[targetIdx];

    if (dir === 'next') {
      renderSlotInto(domRefs.flipFront, oldSp.right, true, { interactive: false });
      renderSlotInto(domRefs.flipBack, newSp.left, false, { interactive: false });
      renderSlotInto(domRefs.rightPageInner, newSp.right, true, { interactive: true });
    } else {
      renderSlotInto(domRefs.flipFront, newSp.right, true, { interactive: false });
      renderSlotInto(domRefs.flipBack, oldSp.left, false, { interactive: false });
      renderSlotInto(domRefs.leftPageInner, newSp.left, false, { interactive: true });
    }

    domRefs.flipSheet.className = 'jb-flip-sheet';
    void domRefs.flipSheet.offsetWidth;
    domRefs.flipSheet.className = `jb-flip-sheet ${dir === 'next' ? 'turn-next' : 'turn-prev'}`;

    let done = false;
    const commit = (ev) => {
      if (ev && ev.target !== domRefs.flipSheet) return;
      if (done) return;
      done = true;
      domRefs.flipSheet.removeEventListener('animationend', commit);
      currentSpreadIdx = targetIdx;
      renderSpreadIntoBook(currentSpreadIdx);
      domRefs.flipSheet.className = 'jb-flip-sheet';
      stage = 'open';
      saveReadingState('open');
    };
    domRefs.flipSheet.addEventListener('animationend', commit);
    later(740, () => commit());
  }

  // ── 搜索联动（书架过滤 + 下拉直达具体篇目；摊开态高亮正文） ──
  function handleSearch(rawQ) {
    query = String(rawQ ?? '');
    const q = query.trim().toLowerCase();

    if (stage === 'open') {
      renderSpreadIntoBook(currentSpreadIdx);
      return;
    }

    if (!q) {
      searchHitsEl.hidden = true;
      searchHitsEl.textContent = '';
      renderShelf(null);
      return;
    }

    const matchedYMs = new Set();
    const hits = [];
    for (const e of allLoadedEntries) {
      const full = `${e.title ?? ''} ${e.content ?? ''} ${e.psNote ?? ''} ${(e.userNotes || []).map((n) => n.text).join(' ')}`.toLowerCase();
      if (full.includes(q)) {
        const ym = String(e.bizDate ?? '').slice(0, 7);
        if (ym) matchedYMs.add(ym);
        hits.push({ ym, entry: e });
      }
    }

    renderShelf(matchedYMs);
    searchHitsEl.textContent = '';
    if (!hits.length) {
      const empty = el('div', '', `没有找到包含「${query.trim()}」的手账`);
      empty.style.cssText = 'padding:10px;font-size:12px;color:var(--jb-text-faint);text-align:center;';
      searchHitsEl.append(empty);
    } else {
      for (const h of hits.slice(0, 12)) {
        const { monthCn } = parseYM(h.ym);
        const btn = el('button', 'jb-search-item');
        btn.type = 'button';
        const titleRow = el('div', 'jb-search-item-title');
        titleRow.append(
          el('span', '', h.entry.title || '无题'),
          el('span', 'jb-toc-date', monthCn),
        );
        btn.append(
          titleRow,
          el('div', 'jb-search-item-snippet', String(h.entry.content ?? '').replace(/\s+/g, ' ').slice(0, 56)),
        );
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          searchHitsEl.hidden = true;
          if (stage === 'shelf') {
            const slot = shelfBooks.querySelector(`.jb-slot[data-ym="${CSS.escape(h.ym)}"]`);
            pullBookUp(h.ym, slot, { entryId: h.entry.id, bizDate: h.entry.bizDate });
          }
        });
        searchHitsEl.append(btn);
      }
    }
    searchHitsEl.hidden = false;
  }

  // ── 全局事件绑定 ──
  actorWrap.addEventListener('click', (e) => {
    if (skipAction) {
      e.stopPropagation();
      skipAction();
      return;
    }
    if (stage === 'held') {
      e.stopPropagation();
      openBook();
    }
  });

  btnOpenBook.addEventListener('click', (e) => { e.stopPropagation(); openBook(); });
  btnReturnFromHeld.addEventListener('click', (e) => { e.stopPropagation(); returnToShelf(); });
  btnCloseOnly.addEventListener('click', (e) => { e.stopPropagation(); closeToHeld(); });
  btnReturnFromOpen.addEventListener('click', (e) => { e.stopPropagation(); returnToShelf(); });
  btnPrev.addEventListener('click', (e) => { e.stopPropagation(); flipToSpread(currentSpreadIdx - 1); });
  btnNext.addEventListener('click', (e) => { e.stopPropagation(); flipToSpread(currentSpreadIdx + 1); });

  stageBackdrop.addEventListener('click', () => {
    if (skipAction) { skipAction(); return; }
    if (stage === 'open') closeToHeld();
    else if (stage === 'held') returnToShelf();
  });

  function onDocClick(e) {
    if (domRefs.tocDrop && !domRefs.tocDrop.hidden && !domRefs.tocDrop.contains(e.target) && !domRefs.ribbonBtn?.contains(e.target)) {
      domRefs.tocDrop.hidden = true;
    }
  }
  document.addEventListener('click', onDocClick);

  function onKeyDown(e) {
    if (destroyed) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;

    if (e.key === 'Escape') {
      if (domRefs.tocDrop && !domRefs.tocDrop.hidden) { e.preventDefault(); domRefs.tocDrop.hidden = true; }
      else if (skipAction) { e.preventDefault(); skipAction(); }
      else if (stage === 'open') { e.preventDefault(); closeToHeld(); }
      else if (stage === 'held') { e.preventDefault(); returnToShelf(); }
      return;
    }
    if (stage === 'held' && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openBook();
      return;
    }
    if (stage === 'open') {
      if (e.key === 'ArrowLeft') { e.preventDefault(); flipToSpread(currentSpreadIdx - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); flipToSpread(currentSpreadIdx + 1); }
    }
  }
  document.addEventListener('keydown', onKeyDown);

  // 窗口缩放时重算居中/缩放与自动续页（200ms 防抖）
  let resizeTimer = null;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (destroyed || !activeBook) return;
      const center = getStageCenter();
      if (stage === 'held') {
        const hs = getHeldScale();
        actorWrap.style.transition = 'none';
        actorWrap.style.transform = `translate3d(${(center.x - originCenter.x).toFixed(1)}px, ${(center.y - originCenter.y).toFixed(1)}px, 0px) scale(${hs.toFixed(4)})`;
      } else if (stage === 'open') {
        const os = getOpenScale();
        const dx = center.x - originCenter.x + (PAGE_W / 2) * os;
        const dy = center.y - originCenter.y + 8;
        actorWrap.style.transition = 'none';
        actorWrap.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0px) scale(${os.toFixed(4)})`;
      }
    }, 200);
  }) : null;
  ro?.observe(root);

  if (document.fonts?.ready) {
    document.fonts.ready.then(() => {
      if (!destroyed && activeBook && (stage === 'open' || stage === 'held')) {
        repaginateActive();
      }
    });
  }

  const readyPromise = loadInitialData();

  return {
    ready: readyPromise,
    setQuery(nextKw) {
      handleSearch(nextKw);
    },
    async jumpTo(opts = {}) {
      await readyPromise;
      if (destroyed || !available) return;
      let targetYM = opts.month ? String(opts.month) : '';
      if (!targetYM && opts.bizDate) targetYM = String(opts.bizDate).slice(0, 7);
      if (!targetYM && opts.entryId) {
        const hit = allLoadedEntries.find((e) => String(e.id) === String(opts.entryId));
        if (hit?.bizDate) targetYM = String(hit.bizDate).slice(0, 7);
      }
      if (!targetYM && monthVolumes.length) targetYM = monthVolumes[0].ym;
      if (!targetYM) return;
      const slot = shelfBooks.querySelector(`.jb-slot[data-ym="${CSS.escape(targetYM)}"]`);
      await pullBookUp(targetYM, slot, { entryId: opts.entryId, bizDate: opts.bizDate, instantOpen: true });
    },
    /** 回到手账标签/空间时，恢复上次退出时停着的书、跨页和摊开状态（无动画直达）。 */
    async restoreLast() {
      await readyPromise;
      if (destroyed || !available || stage !== 'shelf') return;
      const saved = readSavedJournalState();
      if (!saved || saved.stage === 'shelf') return;
      if (!monthVolumes.some((v) => v.ym === saved.ym)) {
        writeSavedJournalState(null);
        return;
      }
      const slot = shelfBooks.querySelector(`.jb-slot[data-ym="${CSS.escape(saved.ym)}"]`);
      await pullBookUp(saved.ym, slot, {
        restoreSpreadIdx: saved.spreadIdx,
        ...(saved.stage === 'open' ? { instantOpen: true } : { instantHeld: true }),
      });
    },
    destroy() {
      if (activeBook && stage !== 'shelf' && stage !== 'returning' && stage !== 'inserting') {
        saveReadingState(stage === 'open' || stage === 'flipping' ? 'open' : 'held');
      }
      destroyed = true;
      clearTimers();
      clearTimeout(resizeTimer);
      ro?.disconnect();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    },
  };
}
