// Ctrl+K 全屋极简快搜（纯前端独立模块）
// 依赖控制台聚合只读接口：
//   GET /api/search?q=...&type=all|chat|notebook|jot|bookmark|memory&limit=30
//   GET /api/search/context?file=turns.jsonl&line=184&radius=2
// 零双写、零外部依赖，通过回调与 chat.html / spaces.js 轻量桥接。

const RECENT_KEY = 'yuebai-search-recent-v1';
const MAX_RECENTS = 6;
const DEBOUNCE_MS = 185;

const CATEGORIES = [
  { id: 'all',      label: '全部' },
  { id: 'chat',     label: '聊天' },
  { id: 'notebook', label: '手账' },
  { id: 'jot',      label: '小本本' },
  { id: 'bookmark', label: '剪报' },
  { id: 'memory',   label: '记忆' },
];

const TYPE_LABEL = {
  chat: '聊天',
  notebook: '手账',
  jot: '小本本',
  bookmark: '剪报',
  memory: '记忆',
};

function loadRecents() {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.trim()).slice(0, MAX_RECENTS) : [];
  } catch {
    return [];
  }
}

function saveRecent(q) {
  const clean = String(q ?? '').trim();
  if (!clean) return;
  const list = loadRecents().filter((s) => s !== clean);
  list.unshift(clean);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENTS)));
  } catch { /* ignore */ }
}

function clearRecents() {
  try { localStorage.removeItem(RECENT_KEY); } catch { /* ignore */ }
}

/** 安全高亮：严格按纯文本切分 DOM 节点并套 <mark>，绝不拼接 innerHTML 防 XSS。 */
function appendHighlighted(container, text, terms) {
  const str = String(text ?? '');
  const cleanTerms = (Array.isArray(terms) ? terms : [])
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!str || !cleanTerms.length) {
    container.append(document.createTextNode(str));
    return;
  }

  const lower = str.toLowerCase();
  const lowTerms = cleanTerms.map((t) => t.toLowerCase());
  let cursor = 0;

  while (cursor < str.length) {
    let bestIdx = -1;
    let bestLen = 0;
    for (let i = 0; i < lowTerms.length; i += 1) {
      const idx = lower.indexOf(lowTerms[i], cursor);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestLen = lowTerms[i].length;
      }
    }
    if (bestIdx < 0) {
      container.append(document.createTextNode(str.slice(cursor)));
      break;
    }
    if (bestIdx > cursor) {
      container.append(document.createTextNode(str.slice(cursor, bestIdx)));
    }
    const mk = document.createElement('mark');
    mk.className = 'ks-mark';
    mk.textContent = str.slice(bestIdx, bestIdx + bestLen);
    container.append(mk);
    cursor = bestIdx + bestLen;
  }
}

function fmtDateLabel(item) {
  if (item?.date) return item.date;
  const at = Number(item?.at);
  if (!Number.isFinite(at) || at <= 0) return '';
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtTimeClock(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function actionHintOf(item) {
  const k = item?.meta?.jump?.kind;
  if (k === 'chat-bubble') return '跳原气泡';
  if (k === 'chat-archive') return '看上下文';
  if (k === 'memory' && item?.meta?.jump?.tab === 'items' && item?.meta?.state !== 'resident') {
    return '看全文';
  }
  return '跳转';
}

export function mountQuickSearch({
  triggerEl = null,
  onJumpChat = null,
  onJumpSpace = null,
  flash = null,
} = {}) {
  const backdrop = document.createElement('div');
  backdrop.className = 'ks-backdrop';
  backdrop.id = 'quickSearchBackdrop';
  backdrop.hidden = true;

  backdrop.innerHTML = `
    <div class="ks-modal" role="dialog" aria-modal="true" aria-label="全屋快搜">
      <div class="ks-head">
        <span class="ks-head-ic" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M10.8 4.8 C14.4 4.6, 17.0 7.4, 16.9 10.9 C16.8 14.3, 14.1 17.0, 10.6 16.9 C7.2 16.8, 4.6 14.1, 4.8 10.7 C4.9 7.3, 7.5 4.9, 10.8 4.8 Z"/>
            <path d="M15.6 15.6 L19.6 19.5"/>
          </svg>
        </span>
        <input class="ks-input" id="ksInput" type="text" autocomplete="off" spellcheck="false"
               placeholder="搜聊天、手账、小本本、剪报或记忆…（空格可搜多词）">
        <button class="ks-clear" id="ksClear" type="button" title="清空" aria-label="清空" hidden>×</button>
        <span class="ks-kbd">Esc</span>
      </div>
      <div class="ks-tabs" id="ksTabs" role="tablist"></div>
      <div class="ks-body" id="ksBody"></div>
      <div class="ks-foot">
        <div class="ks-keys">
          <span><kbd class="ks-kbd">↑↓</kbd> 选择</span>
          <span><kbd class="ks-kbd">Enter</kbd> 打开</span>
          <span><kbd class="ks-kbd">Tab</kbd> 切分类</span>
        </div>
        <span class="ks-stat" id="ksStat">Ctrl+K 随时呼出</span>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const inputEl = backdrop.querySelector('#ksInput');
  const clearBtn = backdrop.querySelector('#ksClear');
  const tabsEl = backdrop.querySelector('#ksTabs');
  const bodyEl = backdrop.querySelector('#ksBody');
  const statEl = backdrop.querySelector('#ksStat');

  let open = false;
  let activeType = 'all';
  let activeIndex = 0;
  let composing = false;
  let debounceTimer = null;
  let abortCtl = null;
  let reqSeq = 0;

  let lastData = {
    query: '',
    terms: [],
    total: 0,
    tookMs: 0,
    counts: { chat: 0, notebook: 0, jot: 0, bookmark: 0, memory: 0 },
    items: [],
  };

  // 二级阅读视图状态：null | { kind: 'archive', item, file, line, radius, loading, turns, error } | { kind: 'detail', item }
  let reader = null;

  function renderTabs() {
    tabsEl.textContent = '';
    const c = lastData.counts || {};
    const totalAll = (c.chat || 0) + (c.notebook || 0) + (c.jot || 0) + (c.bookmark || 0) + (c.memory || 0);
    const hasQuery = Boolean(inputEl.value.trim());

    for (const cat of CATEGORIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ks-tab${activeType === cat.id ? ' on' : ''}`;
      btn.dataset.type = cat.id;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(activeType === cat.id));

      const lbl = document.createElement('span');
      lbl.textContent = cat.label;
      btn.append(lbl);

      if (hasQuery) {
        const n = cat.id === 'all' ? totalAll : (c[cat.id] || 0);
        const cnt = document.createElement('span');
        cnt.className = 'ks-tab-n';
        cnt.textContent = String(n);
        btn.append(cnt);
      }

      btn.addEventListener('click', () => {
        if (activeType === cat.id && !reader) return;
        activeType = cat.id;
        reader = null;
        activeIndex = 0;
        renderTabs();
        if (inputEl.value.trim()) runSearch(inputEl.value);
        else renderBody();
        inputEl.focus();
      });
      tabsEl.append(btn);
    }
  }

  function renderIdle() {
    bodyEl.textContent = '';
    const wrap = document.createElement('div');
    wrap.className = 'ks-idle';

    const recents = loadRecents();
    if (recents.length) {
      const rw = document.createElement('div');
      rw.className = 'ks-recents-wrap';
      const hd = document.createElement('div');
      hd.className = 'ks-recents-hd';
      const hdTxt = document.createElement('span');
      hdTxt.textContent = '最近搜过';
      const clr = document.createElement('button');
      clr.type = 'button';
      clr.className = 'ks-recents-clr';
      clr.textContent = '清空';
      clr.addEventListener('click', () => {
        clearRecents();
        renderIdle();
        inputEl.focus();
      });
      hd.append(hdTxt, clr);

      const chips = document.createElement('div');
      chips.className = 'ks-recents';
      for (const word of recents) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ks-chip';
        chip.textContent = word;
        chip.addEventListener('click', () => {
          inputEl.value = word;
          clearBtn.hidden = false;
          reader = null;
          runSearch(word);
          inputEl.focus();
        });
        chips.append(chip);
      }
      rw.append(hd, chips);
      wrap.append(rw);
    }

    const tip = document.createElement('div');
    tip.className = 'ks-idle-tip';
    tip.textContent = '输入任意词即可同时翻找聊天记录、手账、小本本、剪报夹与记忆 · 用空格隔开可多词组合搜索（如「橘子 下雨」）';
    wrap.append(tip);
    bodyEl.append(wrap);
    statEl.textContent = 'Ctrl+K 随时呼出';
  }

  function renderReader() {
    bodyEl.textContent = '';
    if (!reader) return;

    const bar = document.createElement('div');
    bar.className = 'ks-reader-bar';

    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'ks-back';
    back.textContent = '← 返回结果';
    back.addEventListener('click', () => {
      reader = null;
      renderBody();
      inputEl.focus();
    });

    const meta = document.createElement('span');
    meta.className = 'ks-reader-meta';
    meta.textContent = reader.kind === 'archive'
      ? `往日对话切片 · ${fmtDateLabel(reader.item) || reader.file}`
      : `${reader.item.title || '完整内容'} · ${fmtDateLabel(reader.item)}`;
    bar.append(back, meta);

    // 非-常驻记忆或详情预览也提供一个去记事板的出口
    if (reader.kind === 'detail' && reader.item?.type === 'memory') {
      const goBoard = document.createElement('button');
      goBoard.type = 'button';
      goBoard.className = 'ks-reader-act';
      goBoard.textContent = '打开记事板';
      goBoard.addEventListener('click', () => {
        closeModal();
        onJumpSpace?.('board', { tab: 'resident' });
      });
      bar.append(goBoard);
    }

    bodyEl.append(bar);

    if (reader.kind === 'detail') {
      const card = document.createElement('div');
      card.className = 'ks-detail-card';
      appendHighlighted(card, reader.item.fullText || reader.item.snippet || '', lastData.terms);
      bodyEl.append(card);
      if (reader.item.type === 'memory' && reader.item?.meta?.state && reader.item.meta.state !== 'resident') {
        const note = document.createElement('div');
        note.className = 'ks-detail-note';
        note.textContent = '这条是按需召回的活跃事件记忆（不占用记事板的常驻记忆栏）。';
        bodyEl.append(note);
      }
      statEl.textContent = '按 Esc 返回搜索结果';
      return;
    }

    // 往日对话归档切片（turns.jsonl ±radius）
    if (reader.loading && !reader.turns?.length) {
      const em = document.createElement('div');
      em.className = 'ks-empty';
      em.textContent = '翻找往日对话片段…';
      bodyEl.append(em);
      return;
    }
    if (reader.error) {
      const em = document.createElement('div');
      em.className = 'ks-empty';
      em.textContent = `片段读取失败：${reader.error}`;
      bodyEl.append(em);
      return;
    }

    const list = document.createElement('div');
    list.className = 'ks-turns';
    let targetEl = null;

    for (const t of reader.turns || []) {
      const box = document.createElement('div');
      box.className = `ks-turn${t.isTarget ? ' is-target' : ''}`;
      if (t.isTarget) targetEl = box;

      const dt = document.createElement('div');
      dt.className = 'ks-turn-date';
      const tm = document.createElement('span');
      tm.textContent = fmtTimeClock(t.at) || t.date || `第 ${t.line} 轮`;
      dt.append(tm);
      if (t.isTarget) {
        const tag = document.createElement('span');
        tag.className = 'ks-turn-tag';
        tag.textContent = '命中这一轮';
        dt.append(tag);
      }
      box.append(dt);

      if (t.userText) {
        const u = document.createElement('div');
        u.className = 'ks-line me';
        appendHighlighted(u, t.userText, lastData.terms);
        box.append(u);
      }
      if (t.agentText) {
        const a = document.createElement('div');
        a.className = 'ks-line her';
        appendHighlighted(a, t.agentText, lastData.terms);
        box.append(a);
      }
      list.append(box);
    }
    bodyEl.append(list);

    if (reader.radius < 6) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'ks-more-ctx';
      more.disabled = Boolean(reader.loading);
      more.textContent = reader.loading ? '展开中…' : `前后再多看 2 轮（当前 ±${reader.radius} 轮）`;
      more.addEventListener('click', () => loadArchiveContext(reader.item, Math.min(6, reader.radius + 2)));
      bodyEl.append(more);
    }

    statEl.textContent = `前后 ±${reader.radius} 轮 · 按 Esc 返回列表`;
    if (targetEl) {
      requestAnimationFrame(() => targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    }
  }

  async function loadArchiveContext(item, radius = 2) {
    const jump = item?.meta?.jump || {};
    reader = {
      kind: 'archive',
      item,
      file: jump.file,
      line: jump.line,
      radius,
      loading: true,
      turns: reader?.kind === 'archive' && reader.item?.id === item.id ? reader.turns : [],
      error: null,
    };
    renderReader();

    try {
      const qs = new URLSearchParams({
        file: String(jump.file || ''),
        line: String(jump.line || ''),
        radius: String(radius),
      });
      const res = await fetch(`/api/search/context?${qs.toString()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!reader || reader.kind !== 'archive' || reader.item?.id !== item.id) return;
      reader.loading = false;
      reader.turns = Array.isArray(data.turns) ? data.turns : [];
      renderReader();
    } catch (err) {
      if (!reader || reader.kind !== 'archive' || reader.item?.id !== item.id) return;
      reader.loading = false;
      reader.error = err?.message || String(err);
      renderReader();
    }
  }

  function renderBody() {
    if (reader) {
      renderReader();
      return;
    }
    const q = inputEl.value.trim();
    if (!q) {
      renderIdle();
      return;
    }

    bodyEl.textContent = '';
    const items = lastData.items || [];
    if (!items.length) {
      const em = document.createElement('div');
      em.className = 'ks-empty';
      em.textContent = activeType === 'all' ? `没有找到「${q}」` : `当前分类下没有「${q}」`;
      const sub = document.createElement('span');
      sub.className = 'ks-empty-sub';
      sub.textContent = activeType === 'all'
        ? '试试减少空格词数，或换个更短的词'
        : '点上方「全部」或其他分类胶囊看看';
      em.append(sub);
      bodyEl.append(em);
      statEl.textContent = `0 条 · ${lastData.tookMs ?? 0}ms`;
      return;
    }

    if (activeIndex >= items.length) activeIndex = items.length - 1;
    if (activeIndex < 0) activeIndex = 0;

    const list = document.createElement('div');
    list.className = 'ks-list';

    items.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ks-item${idx === activeIndex ? ' sel' : ''}`;
      btn.dataset.idx = String(idx);

      const top = document.createElement('div');
      top.className = 'ks-item-top';

      const badge = document.createElement('span');
      badge.className = `ks-badge t-${item.type}`;
      badge.textContent = TYPE_LABEL[item.type] || item.type;

      const title = document.createElement('span');
      title.className = 'ks-item-title';
      appendHighlighted(title, item.title || '', lastData.terms);

      const hint = document.createElement('span');
      hint.className = 'ks-item-hint';
      hint.textContent = actionHintOf(item);

      const date = document.createElement('span');
      date.className = 'ks-item-date';
      date.textContent = fmtDateLabel(item);

      top.append(badge, title, hint, date);

      const snip = document.createElement('div');
      snip.className = 'ks-snippet';
      appendHighlighted(snip, item.snippet || item.fullText || '', lastData.terms);

      btn.append(top, snip);
      btn.addEventListener('mouseenter', () => {
        if (activeIndex === idx) return;
        activeIndex = idx;
        syncSelectionHighlight(false);
      });
      btn.addEventListener('click', () => activateItem(item));
      list.append(btn);
    });

    bodyEl.append(list);
    const showing = items.length < (lastData.total || 0)
      ? `显示前 ${items.length} / 共 ${lastData.total} 条`
      : `共 ${lastData.total} 条`;
    statEl.textContent = `${showing} · ${lastData.tookMs ?? 0}ms`;
  }

  function syncSelectionHighlight(scrollIntoView = true) {
    const btns = bodyEl.querySelectorAll('.ks-item');
    btns.forEach((el, i) => {
      const on = i === activeIndex;
      el.classList.toggle('sel', on);
      if (on && scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    });
  }

  async function activateItem(item) {
    if (!item) return;
    saveRecent(inputEl.value);
    const jump = item.meta?.jump || {};

    if (jump.kind === 'chat-archive') {
      loadArchiveContext(item, 2);
      return;
    }

    if (jump.kind === 'chat-bubble') {
      if (typeof onJumpChat === 'function') {
        const ok = await onJumpChat(jump, item);
        if (ok) {
          closeModal();
          return;
        }
      }
      // 极少数场景（如历史已被清理）：回退到浮层内直接展示全文，不让用户扑空
      reader = { kind: 'detail', item };
      renderReader();
      return;
    }

    if (jump.kind === 'notebook') {
      closeModal();
      onJumpSpace?.('corner', {
        tab: 'entries',
        entryId: jump.entryId,
        bizDate: jump.bizDate || '',
        month: String(jump.bizDate || '').slice(0, 7),
      });
      return;
    }

    if (jump.kind === 'jot') {
      closeModal();
      onJumpSpace?.('corner', {
        tab: 'jots',
        jotId: jump.jotId,
        bizDate: jump.bizDate || '',
      });
      return;
    }

    if (jump.kind === 'bookmark') {
      closeModal();
      onJumpSpace?.('bookmarks', {
        id: jump.id,
        at: jump.at,
      });
      return;
    }

    if (jump.kind === 'memory') {
      // 非-常驻事件记忆不在记事板常驻列表里，直接在快搜浮层内展示全文最稳妥
      if (jump.tab === 'items' && item.meta?.state !== 'resident') {
        reader = { kind: 'detail', item };
        renderReader();
        return;
      }
      closeModal();
      onJumpSpace?.('board', {
        scope: '',
        tab: jump.tab || 'digests',
        dayKey: jump.dayKey || '',
        id: jump.id || null,
      });
      return;
    }

    reader = { kind: 'detail', item };
    renderReader();
  }

  async function runSearch(rawQuery) {
    const q = String(rawQuery ?? '').trim();
    clearBtn.hidden = !q;
    if (!q) {
      abortCtl?.abort();
      lastData = {
        query: '',
        terms: [],
        total: 0,
        tookMs: 0,
        counts: { chat: 0, notebook: 0, jot: 0, bookmark: 0, memory: 0 },
        items: [],
      };
      reader = null;
      renderTabs();
      renderBody();
      return;
    }

    abortCtl?.abort();
    abortCtl = new AbortController();
    const mySeq = ++reqSeq;
    statEl.textContent = '翻找中…';

    try {
      const qs = new URLSearchParams({ q, type: activeType, limit: '30' });
      const res = await fetch(`/api/search?${qs.toString()}`, {
        cache: 'no-store',
        signal: abortCtl.signal,
      });
      const data = await res.json();
      if (mySeq !== reqSeq) return;
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      lastData = data;
      activeIndex = 0;
      renderTabs();
      renderBody();
    } catch (err) {
      if (err?.name === 'AbortError' || mySeq !== reqSeq) return;
      bodyEl.textContent = '';
      const em = document.createElement('div');
      em.className = 'ks-empty';
      em.textContent = '搜索接口暂时连不上';
      const sub = document.createElement('span');
      sub.className = 'ks-empty-sub';
      sub.textContent = `${err?.message || err}（如刚更新接口，重启一次控制台即可）`;
      em.append(sub);
      bodyEl.append(em);
      statEl.textContent = '搜索失败';
      flash?.('搜索暂时不可用');
    }
  }

  function scheduleSearch() {
    clearTimeout(debounceTimer);
    const val = inputEl.value;
    clearBtn.hidden = !val.trim();
    if (!val.trim()) {
      runSearch('');
      return;
    }
    debounceTimer = setTimeout(() => runSearch(inputEl.value), DEBOUNCE_MS);
  }

  function openModal() {
    if (open) {
      inputEl.focus();
      inputEl.select();
      return;
    }
    open = true;
    reader = null;
    backdrop.hidden = false;
    renderTabs();
    renderBody();
    requestAnimationFrame(() => {
      backdrop.classList.add('show');
      inputEl.focus();
      if (inputEl.value.trim()) inputEl.select();
    });
  }

  function closeModal() {
    if (!open) return;
    open = false;
    reader = null;
    abortCtl?.abort();
    backdrop.classList.remove('show');
    setTimeout(() => { if (!open) backdrop.hidden = true; }, 160);
  }

  // ── 事件绑定 ──
  inputEl.addEventListener('compositionstart', () => { composing = true; });
  inputEl.addEventListener('compositionend', () => {
    composing = false;
    reader = null;
    scheduleSearch();
  });
  inputEl.addEventListener('input', () => {
    reader = null;
    if (!composing) scheduleSearch();
    else clearBtn.hidden = !inputEl.value.trim();
  });

  clearBtn.addEventListener('click', () => {
    inputEl.value = '';
    reader = null;
    runSearch('');
    inputEl.focus();
  });

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });

  // 模态框内部键盘操控：↑↓ 选条目、Enter 打开、Tab 循环切分类、Esc 逐级返回/关闭
  backdrop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (reader) {
        reader = null;
        renderBody();
        inputEl.focus();
      } else {
        closeModal();
      }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const idx = CATEGORIES.findIndex((c) => c.id === activeType);
      const next = (idx + (e.shiftKey ? -1 : 1) + CATEGORIES.length) % CATEGORIES.length;
      activeType = CATEGORIES[next].id;
      reader = null;
      activeIndex = 0;
      renderTabs();
      if (inputEl.value.trim()) runSearch(inputEl.value);
      else renderBody();
      return;
    }
    if (reader) return;
    const items = lastData.items || [];
    if (!items.length) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % items.length;
      syncSelectionHighlight(true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + items.length) % items.length;
      syncSelectionHighlight(true);
    } else if (e.key === 'Enter' && !composing) {
      e.preventDefault();
      activateItem(items[activeIndex]);
    }
  });

  // 全局 Ctrl+K / Cmd+K 呼出或收起
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (open) closeModal();
      else openModal();
    }
  });

  if (triggerEl) {
    triggerEl.addEventListener('click', () => openModal());
  }

  return {
    open: openModal,
    close: closeModal,
    isOpen: () => open,
  };
}
