// 「我们的小档案」增量模块：日常足迹 · 手账月历 / 常聊时段 / 聊天小统计
// 零重型依赖、本地时区安全（绝不使用 toISOString）、仅读 /api/profile/stats 缓存。

const CN_MONTH_NAMES = [
  '', '一月', '二月', '三月', '四月', '五月', '六月',
  '七月', '八月', '九月', '十月', '十一月', '十二月',
];
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

const SEASON_ICONS = {
  spring: '<svg class="cal-season-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 17V9"/><path d="M10 11C10 7.5 13 5 16 5C16 8.5 13.5 11 10 11Z"/><path d="M10 13C10 10 7.5 8 5 8C5 11 7.2 13 10 13Z"/></svg>',
  summer: '<svg class="cal-season-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3.4"/><path d="M10 3.2V5M10 15V16.8M3.2 10H5M15 10H16.8M5.2 5.2L6.5 6.5M13.5 13.5L14.8 14.8M14.8 5.2L13.5 6.5M6.5 13.5L5.2 14.8"/></svg>',
  autumn: '<svg class="cal-season-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 15C5 8.5 9.5 4.5 15.5 4.5C15.5 10.5 11.5 15 5 15Z"/><path d="M5 15L12.5 7.5"/></svg>',
  winter: '<svg class="cal-season-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M14.8 12.2A5.6 5.6 0 0 1 7.8 5.2A5.7 5.7 0 1 0 14.8 12.2Z"/></svg>',
};

const SEASON_PHRASES = {
  spring: '春日新芽',
  summer: '夏日微风',
  autumn: '秋日焙茶',
  winter: '冬日热茶',
};

const PENCIL_RING_SVG = '<svg class="cal-pencil-ring" viewBox="0 0 38 38" aria-hidden="true"><path d="M19.5 3.2C27.8 2.9 34.4 8.6 34.9 17.6C35.4 26.8 29.2 34.5 19.2 34.8C9.8 35.1 3.1 28.4 3.3 19.1C3.5 10.2 10.3 3.7 19.5 3.2Z" stroke-dasharray="92 4"/><path d="M17.2 3.8C26.2 2.4 34.1 8.9 34.4 18.8C34.7 27.6 28.1 34.2 18.4 34.4" opacity=".42"/></svg>';
const STAR_SVG = '<svg class="cal-first-star" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2L9.9 5.6L14.6 6.1L11.1 9.2L12.1 13.8L8 11.4L3.9 13.8L4.9 9.2L1.4 6.1L6.1 5.6Z"/></svg>';
const CUP_SVG = '<svg class="cal-cup-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 9.5H13.5V13C13.5 15.2 11.8 16.5 9 16.5C6.2 16.5 4.5 15.2 4.5 13V9.5Z"/><path d="M13.5 10.5H14.8C16 10.5 16.8 11.2 16.8 12.2C16.8 13.2 16 13.9 14.8 13.9H13.5"/><path d="M7.2 6.8C7 5.8 7.8 5.2 7.5 4.2M10.8 6.8C10.6 5.8 11.4 5.2 11.1 4.2"/></svg>';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** 本地时区 YYYY-MM-DD（严禁使用 toISOString()）。 */
function formatLocalDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function monthKeyOf(y, m1) {
  return `${y}-${String(m1).padStart(2, '0')}`;
}

function parseDateParts(dateKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey ?? '').trim());
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function seasonOf(monthInt) {
  if (monthInt >= 3 && monthInt <= 5) return 'spring';
  if (monthInt >= 6 && monthInt <= 8) return 'summer';
  if (monthInt >= 9 && monthInt <= 11) return 'autumn';
  return 'winter';
}

function buildMonthList(firstMetDate, todayKey) {
  const t = parseDateParts(todayKey) || {
    y: new Date().getFullYear(),
    m: new Date().getMonth() + 1,
    d: new Date().getDate(),
  };
  const s = parseDateParts(firstMetDate) || t;
  const startY = s.y;
  const startM = s.m;
  const list = [];
  let y = startY;
  let m = startM;
  let guard = 0;
  while ((y < t.y || (y === t.y && m <= t.m)) && guard < 240) {
    list.push({ y, m, ym: monthKeyOf(y, m) });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  if (!list.length) list.push({ y: t.y, m: t.m, ym: monthKeyOf(t.y, t.m) });
  return list;
}

function washClassOf(msgCount) {
  if (msgCount >= 60) return 'wash-3';
  if (msgCount >= 20) return 'wash-2';
  if (msgCount >= 1) return 'wash-1';
  return '';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function findPeakWindow(hourly) {
  let bestStart = 0;
  let bestSum = 0;
  for (let h = 0; h < 24; h += 1) {
    const next = (h + 1) % 24;
    const sum = (Number(hourly[h]) || 0) + (Number(hourly[next]) || 0);
    if (sum > bestSum) {
      bestSum = sum;
      bestStart = h;
    }
  }
  return {
    start: bestStart,
    end: (bestStart + 2) % 24,
    sum: bestSum,
  };
}

/**
 * 挂载「日常足迹 · 手账月历」「常聊时段」「聊天小统计」到「我们的小档案」下方。
 * 返回 { destroy }。
 */
export function mountProfileStats(container, opts = {}) {
  const { firstMeetDay = null, openJournalDate = null, initialData = null } = opts;
  let destroyed = false;
  let switchTimer = null;

  const wrap = el('div', 'ps-wrap');
  const loadingEl = el('div', 'ps-loading', '正在翻阅日常足迹…');
  wrap.append(loadingEl);
  container.append(wrap);

  // 全局单实例轻量 Tooltip（挂载在 body，避开容器 overflow 裁切）
  const tip = el('div', 'ps-tooltip');
  tip.setAttribute('role', 'tooltip');
  document.body.append(tip);

  function showTip(targetEl, text) {
    if (!targetEl || !text || destroyed) return;
    const rect = targetEl.getBoundingClientRect();
    tip.textContent = text;
    tip.style.left = `${rect.left + rect.width / 2}px`;
    tip.style.top = `${rect.top}px`;
    tip.classList.add('is-show');
  }

  function hideTip() {
    tip.classList.remove('is-show');
  }

  function onScrollHide() {
    hideTip();
  }
  window.addEventListener('scroll', onScrollHide, true);

  function renderAll(stats, todayKey) {
    if (destroyed) return;
    wrap.textContent = '';

    const effectiveFirstMet = stats.firstMetDate || firstMeetDay || todayKey;
    const daily = stats.daily && typeof stats.daily === 'object' ? stats.daily : {};
    const hourly = Array.isArray(stats.hourly) && stats.hourly.length === 24
      ? stats.hourly.map((v) => Math.max(0, Number(v) || 0))
      : new Array(24).fill(0);
    const totalMessages = Math.max(0, Number(stats.totalMessages) || 0);
    const totalJournals = Math.max(0, Number(stats.totalJournals) || 0);

    // ── 模块 A：日常足迹 · 手账月历 ──
    const months = buildMonthList(effectiveFirstMet, todayKey);
    let monthIdx = months.length - 1; // 默认当前月

    const calCard = el('section', 'ps-card cal-card');
    calCard.append(el('div', 'ps-washi'));

    const calHead = el('div', 'cal-head');
    const headL = el('div', 'cal-head-l');
    const kickerEl = el('div', 'cal-kicker');
    const monthRow = el('div', 'cal-month-row');
    const monthLabelEl = el('div', 'cal-month-label');
    const seasonIconSlot = document.createElement('span');
    seasonIconSlot.style.display = 'inline-flex';
    monthRow.append(monthLabelEl, seasonIconSlot);
    headL.append(kickerEl, monthRow);

    const headR = el('div', 'cal-head-r');
    const summaryEl = el('div', 'cal-summary');
    const nav = el('div', 'cal-nav');
    const prevBtn = el('button', 'cal-nav-btn', '‹');
    prevBtn.type = 'button';
    prevBtn.setAttribute('aria-label', '上一个月');
    const nextBtn = el('button', 'cal-nav-btn', '›');
    nextBtn.type = 'button';
    nextBtn.setAttribute('aria-label', '下一个月');
    nav.append(prevBtn, nextBtn);
    headR.append(summaryEl, nav);
    calHead.append(headL, headR);

    const wdRow = el('div', 'cal-weekdays');
    WEEKDAYS.forEach((w, i) => {
      wdRow.append(el('div', `cal-wd${i >= 5 ? ' is-weekend' : ''}`, w));
    });

    const calBody = el('div', 'cal-body');

    const calFoot = el('div', 'cal-foot');
    const legend = el('div', 'cal-legend');
    const mkLeg = (cls, label) => {
      const item = el('span', 'cal-leg-item');
      item.append(el('span', `cal-leg-sw ${cls}`), el('span', '', label));
      return item;
    };
    legend.append(mkLeg('w1', '聊过天'), mkLeg('w3', '聊得很尽兴'), mkLeg('jdot', '写了手账'));
    const seasonPhraseEl = el('div', 'cal-season-phrase');
    calFoot.append(legend, seasonPhraseEl);

    calCard.append(calHead, wdRow, calBody, calFoot);

    function paintMonth(idx, animate = false) {
      const item = months[idx];
      if (!item) return;
      const { y, m } = item;
      const season = seasonOf(m);

      kickerEl.textContent = `日常足迹 · ${y}`;
      monthLabelEl.textContent = CN_MONTH_NAMES[m] || `${m}月`;
      seasonIconSlot.innerHTML = SEASON_ICONS[season];
      seasonPhraseEl.innerHTML = `${CUP_SVG}<span>${SEASON_PHRASES[season]}</span>`;

      prevBtn.disabled = idx <= 0;
      nextBtn.disabled = idx >= months.length - 1;

      const buildGrid = () => {
        calBody.textContent = '';
        hideTip();
        const firstDayOfMonth = new Date(y, m - 1, 1);
        const startOffset = (firstDayOfMonth.getDay() + 6) % 7; // 周一为 0
        const daysInMonth = new Date(y, m, 0).getDate();

        for (let i = 0; i < startOffset; i += 1) {
          calBody.append(el('div', 'cal-cell-empty'));
        }

        let chattedDays = 0;
        let journalCount = 0;

        for (let d = 1; d <= daysInMonth; d += 1) {
          const dk = `${y}-${pad2(m)}-${pad2(d)}`;
          const colIdx = (startOffset + d - 1) % 7;
          const isWeekend = colIdx >= 5;
          const isOut = (effectiveFirstMet && dk < effectiveFirstMet) || dk > todayKey;
          const isToday = dk === todayKey;
          const isFirst = Boolean(effectiveFirstMet && dk === effectiveFirstMet);

          const rec = daily[dk];
          const msgCount = Array.isArray(rec) ? Math.max(0, Number(rec[0]) || 0) : 0;
          const jCount = Array.isArray(rec) ? Math.max(0, Number(rec[1]) || 0) : 0;

          if (!isOut) {
            if (msgCount > 0) chattedDays += 1;
            if (jCount > 0) journalCount += jCount;
          }

          const cell = document.createElement('button');
          cell.type = 'button';
          const cls = ['cal-day'];
          if (isWeekend) cls.push('is-weekend');
          if (isOut) cls.push('is-out');
          const wash = isOut ? '' : washClassOf(msgCount);
          if (wash) cls.push(wash);
          if (!isOut && jCount > 0) cls.push('has-journal');
          cell.className = cls.join(' ');
          if (isOut) {
            cell.disabled = true;
            cell.tabIndex = -1;
          }

          const disc = el('div', 'cal-day-disc');
          disc.append(el('span', 'cal-num', d));
          if (!isOut && msgCount >= 60) {
            disc.insertAdjacentHTML('beforeend', PENCIL_RING_SVG);
          }
          if (!isOut && jCount > 0) {
            disc.append(el('span', 'cal-journal-dot'));
          }
          if (!isOut && isFirst) {
            disc.insertAdjacentHTML('beforeend', STAR_SVG);
          }
          cell.append(disc);

          if (!isOut && isToday) {
            cell.append(el('span', 'cal-today-bar'));
          }

          if (!isOut) {
            const parts = [`${m}月${d}日`];
            if (isFirst) parts.push('初见那天');
            parts.push(msgCount > 0 ? `聊了 ${msgCount} 句` : '这天没聊天');
            if (jCount > 0) parts.push(`写了 ${jCount} 篇手账`);
            const canJump = jCount > 0 && typeof openJournalDate === 'function';
            const tipText = canJump ? `${parts.join(' · ')} · 点击查看` : parts.join(' · ');
            cell.setAttribute('aria-label', tipText);
            if (canJump) cell.title = '点击查看这天的手账';
            cell.addEventListener('mouseenter', () => showTip(disc, tipText));
            cell.addEventListener('mouseleave', hideTip);
            cell.addEventListener('focus', () => showTip(disc, tipText));
            cell.addEventListener('blur', hideTip);

            if (canJump) {
              cell.addEventListener('click', () => {
                hideTip();
                openJournalDate(dk);
              });
            }
          }

          calBody.append(cell);
        }

        summaryEl.textContent = journalCount > 0
          ? `聊了 ${chattedDays} 天 · ${journalCount} 篇手账`
          : `聊了 ${chattedDays} 天`;
      };

      if (animate) {
        clearTimeout(switchTimer);
        calBody.classList.add('is-switching');
        switchTimer = setTimeout(() => {
          if (destroyed) return;
          buildGrid();
          calBody.classList.remove('is-switching');
        }, 140);
      } else {
        buildGrid();
      }
    }

    prevBtn.addEventListener('click', () => {
      if (monthIdx <= 0) return;
      monthIdx -= 1;
      paintMonth(monthIdx, true);
    });
    nextBtn.addEventListener('click', () => {
      if (monthIdx >= months.length - 1) return;
      monthIdx += 1;
      paintMonth(monthIdx, true);
    });

    paintMonth(monthIdx, false);
    wrap.append(calCard);

    // ── 底部双栏 ──
    const bottomGrid = el('div', 'ps-bottom-grid');

    // 模块 B：常聊时段（24 小时纯 CSS Flex 柱图）
    const hrCard = el('section', 'ps-card');
    const hrHead = el('div', 'ps-sub-head');
    hrHead.append(el('span', 'ps-sub-title', '常聊时段'));
    const peak = findPeakWindow(hourly);
    const hasHourlyData = hourly.some((v) => v > 0);
    const peakHint = hasHourlyData && peak.sum > 0
      ? `${pad2(peak.start)}:00–${pad2(peak.end)}:00 最常聊天`
      : '还没攒够记录';
    hrHead.append(el('span', 'ps-sub-hint', peakHint));

    const hrChart = el('div', 'hr-chart');
    const maxVal = Math.max(1, ...hourly);
    const peakA = peak.start;
    const peakB = (peak.start + 1) % 24;

    for (let h = 0; h < 24; h += 1) {
      const val = hourly[h];
      const barWrap = document.createElement('button');
      barWrap.type = 'button';
      barWrap.className = 'hr-bar-wrap';
      const bar = el('span', 'hr-bar');
      if (val === 0) {
        bar.style.height = '3px';
        bar.classList.add('is-zero');
      } else {
        bar.style.height = `${Math.max(6, Math.round((val / maxVal) * 100))}%`;
        if (hasHourlyData && (h === peakA || h === peakB)) {
          bar.classList.add('is-peak');
        }
      }
      const nextH = (h + 1) % 24;
      const tipText = `${pad2(h)}:00–${pad2(nextH)}:00 · 共 ${val.toLocaleString()} 句`;
      barWrap.setAttribute('aria-label', tipText);
      barWrap.addEventListener('mouseenter', () => showTip(bar, tipText));
      barWrap.addEventListener('mouseleave', hideTip);
      barWrap.addEventListener('focus', () => showTip(bar, tipText));
      barWrap.addEventListener('blur', hideTip);
      barWrap.append(bar);
      hrChart.append(barWrap);
    }

    const hrTicks = el('div', 'hr-ticks');
    ['00', '06', '12', '18', '23'].forEach((t) => hrTicks.append(el('span', '', t)));
    hrCard.append(hrHead, hrChart, hrTicks);

    // 模块 C：聊天小统计（3 项真实衍生指标）
    const statCard = el('section', 'ps-card');
    const statHead = el('div', 'ps-sub-head');
    statHead.append(el('span', 'ps-sub-title', '聊天小统计'));

    const chattedDayCount = Object.values(daily).filter((v) => Array.isArray(v) && Number(v[0]) > 0).length;
    const statList = el('div', 'stat-list');
    const mkStatRow = (label, value, unit) => {
      const row = el('div', 'stat-row');
      row.append(el('span', 'stat-label', label));
      const vw = el('span', 'stat-val-wrap');
      vw.append(el('span', 'stat-val', value), el('span', 'stat-unit', unit));
      row.append(vw);
      return row;
    };
    statList.append(
      mkStatRow('聊过天的日子', chattedDayCount.toLocaleString(), '天'),
      mkStatRow('累计对话', totalMessages.toLocaleString(), '句'),
      mkStatRow('写下的手账', totalJournals.toLocaleString(), '篇'),
    );
    statCard.append(statHead, statList);

    bottomGrid.append(hrCard, statCard);
    wrap.append(bottomGrid);
  }

  (async () => {
    const todayKey = formatLocalDateKey(new Date());
    if (initialData?.stats) {
      renderAll(initialData.stats, initialData.todayKey || todayKey);
      return;
    }
    try {
      const res = await fetch('/api/profile/stats', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.stats) throw new Error(data?.error || `HTTP ${res.status}`);
      renderAll(data.stats, data.todayKey || todayKey);
    } catch {
      // 后端接口尚未重启或离线时，优雅降级为空态（不报错、不白屏）
      renderAll({
        version: 1,
        firstMetDate: firstMeetDay || todayKey,
        totalMessages: 0,
        totalJournals: 0,
        hourly: new Array(24).fill(0),
        daily: {},
      }, todayKey);
    }
  })();

  return {
    destroy() {
      destroyed = true;
      clearTimeout(switchTimer);
      window.removeEventListener('scroll', onScrollHide, true);
      tip.remove();
    },
  };
}
