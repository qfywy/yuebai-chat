// 桌角小玩具（plugins/toys）— 前端独立空间模块
// 包含：桌角小零食罐 / SVG 灵魂涂鸦板（含她画你猜）/ 异步消消井字棋
// 完全解耦：删掉本文件不影响聊天主链路与其他侧栏空间。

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

function fmtShortTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

/* ── 手绘图标集合（零食 + 棋子：暖橘小橘子 vs 蓝鲸小尾巴） ── */
const SNACK_ICONS = {
  tangerine: '<svg viewBox="0 0 24 24"><path d="M12.2 8.2 C16.2 8.0, 18.8 10.6, 18.6 14.1 C18.4 17.5, 15.6 19.6, 11.9 19.5 C8.2 19.4, 5.5 17.1, 5.7 13.7 C5.9 10.3, 8.5 8.4, 12.2 8.2 Z"/><path d="M12.1 8.2 C12.0 6.5, 12.6 5.4, 13.5 4.8"/><path d="M12.3 7.6 C14.2 6.0, 16.5 6.1, 17.2 7.5 C15.6 8.4, 13.6 8.3, 12.3 7.6 Z"/></svg>',
  onigiri: '<svg viewBox="0 0 24 24"><path d="M12 5.2 C14.6 5.4, 18.8 12.4, 19.1 16.4 C19.3 18.6, 17.1 19.4, 12 19.4 C6.9 19.4, 4.7 18.6, 4.9 16.4 C5.2 12.4, 9.4 5.4, 12 5.2 Z"/><path d="M8.8 19.3 L9.1 14.8 Q12 14.3 14.9 14.8 L15.2 19.3"/></svg>',
  fish: '<svg viewBox="0 0 24 24"><path d="M5.2 12.2 C7.8 8.4, 12.6 7.8, 16.2 10.8 L19.4 8.6 L18.5 12.2 L19.4 15.8 L16.2 13.6 C12.6 16.6, 7.8 16.0, 5.2 12.2 Z"/><circle cx="9.2" cy="11.5" r=".8" fill="currentColor" stroke="none"/></svg>',
  mint: '<svg viewBox="0 0 24 24"><path d="M12 7.5 C15.2 7.4, 17.2 9.4, 17.1 12.1 C17.0 14.8, 14.9 16.8, 11.9 16.7 C8.9 16.6, 6.9 14.6, 7.0 11.9 C7.1 9.2, 9.1 7.6, 12 7.5 Z"/><path d="M7.2 10.2 L4.4 8.6 L5.2 12 L4.4 15.2 L7.2 13.8 M16.8 10.2 L19.6 8.6 L18.8 12 L19.6 15.2 L16.8 13.8"/></svg>',
  mochi: '<svg viewBox="0 0 24 24"><path d="M5.4 14.6 C5.6 9.8, 8.6 7.8, 12.1 7.9 C15.6 8.0, 18.6 10.0, 18.7 14.6 C18.8 17.6, 16.2 18.8, 12.0 18.8 C7.8 18.8, 5.3 17.6, 5.4 14.6 Z"/><path d="M9.6 11.5 Q12 10.4 14.4 11.5" opacity=".6"/></svg>',
  strawberry: '<svg viewBox="0 0 24 24"><path d="M12 7.8 C16.0 7.6, 18.0 10.4, 16.6 14.2 C15.3 17.7, 13.3 19.6, 12 19.6 C10.7 19.6, 8.7 17.7, 7.4 14.2 C6.0 10.4, 8.0 7.6, 12 7.8 Z"/><path d="M9.4 7.6 Q12 5.4 14.6 7.6 M12 5.2 L12 7.4"/><circle cx="10.4" cy="12" r=".6" fill="currentColor" stroke="none"/><circle cx="13.6" cy="12.2" r=".6" fill="currentColor" stroke="none"/><circle cx="12" cy="15.2" r=".6" fill="currentColor" stroke="none"/></svg>',
  default: '<svg viewBox="0 0 24 24"><path d="M12.2 6.6 C16.0 6.4, 18.4 9.0, 18.3 12.4 C18.2 15.8, 15.6 18.4, 11.9 18.3 C8.2 18.2, 5.8 15.6, 5.9 12.2 C6.0 8.8, 8.6 6.8, 12.2 6.6 Z"/><path d="M9.5 11.8 Q12 13.8 14.5 11.8"/></svg>',
};

const USER_PIECE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.2 8.2 C16.2 8.0, 18.8 10.6, 18.6 14.1 C18.4 17.5, 15.6 19.6, 11.9 19.5 C8.2 19.4, 5.5 17.1, 5.7 13.7 C5.9 10.3, 8.5 8.4, 12.2 8.2 Z" fill="currentColor" fill-opacity=".16"/><path d="M12.1 8.2 C12.0 6.5, 12.6 5.4, 13.5 4.8"/><path d="M12.3 7.6 C14.2 6.0, 16.5 6.1, 17.2 7.5 C15.6 8.4, 13.6 8.3, 12.3 7.6 Z"/></svg>';
const AGENT_PIECE_SVG = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M13.3 18.6 C13.0 15.6 12.6 13.4 11.9 11.7 C9.6 12.0 6.5 11.4 4.1 9.5 C3.4 8.9 3.7 7.8 4.6 7.7 C7.2 7.5 9.6 8.1 11.4 9.5 C12.4 7.0 14.4 5.1 17.5 4.4 C18.4 4.2 19.1 5.0 18.7 5.8 C17.5 8.1 15.8 9.8 14.0 10.7 C14.6 13.0 15.6 15.6 16.5 18.4 C15.4 18.9 14.2 18.9 13.3 18.6 Z"/><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity=".6" d="M6.8 19.8 Q12.4 18.4 18.2 19.8"/></svg>';

function snackSvg(icon) {
  return SNACK_ICONS[icon] ?? SNACK_ICONS.default;
}

export function createToysSpace(ctx) {
  let activeTab = 'snack';
  let highlightDoodleId = null;
  let pollTimer = null;
  let pollLeft = 0;

  function stopPoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollLeft = 0;
  }

  const space = {
    id: 'toys',
    title: '桌角小玩具',
    sub: '零食罐、灵魂涂鸦与消消井字棋',
    icon: '<svg viewBox="0 0 24 24"><circle cx="7.3" cy="7.6" r="2.1"/><circle cx="16.7" cy="7.6" r="2.1"/><path d="M12 6.4 C15.4 6.2 17.8 8.8 17.7 12.1 C17.6 15.4 15.2 17.8 12 17.8 C8.8 17.8 6.4 15.4 6.3 12.1 C6.2 8.8 8.6 6.6 12 6.4 Z"/><circle cx="9.8" cy="11.4" r=".6" fill="currentColor" stroke="none"/><circle cx="14.2" cy="11.4" r=".6" fill="currentColor" stroke="none"/><path d="M12 13.2 C11.2 13.2 10.8 13.7 10.9 14.3 C11.0 14.9 11.5 15.2 12 15.2 C12.5 15.2 13.0 14.9 13.1 14.3 C13.2 13.7 12.8 13.2 12 13.2 Z"/></svg>',
    cleanup: stopPoll,
    setTarget(tabName, hlId = null) {
      if (tabName) activeTab = tabName;
      highlightDoodleId = hlId;
    },
    async render(root) {
      stopPoll();
      root.textContent = '';
      const inner = el('div', 'space-inner');
      inner.append(el('div', 'sp-empty', '整理桌角中…'));
      root.append(inner);

      let overview = null;
      try {
        overview = await fetchJson('/api/toys/overview');
      } catch (err) {
        inner.textContent = '';
        const em = el('div', 'sp-empty', '桌角小玩具接口暂未连接');
        em.append(el('span', 'sp-empty-sub', err.message));
        inner.append(em);
        return;
      }

      if (!overview?.available) {
        inner.textContent = '';
        const em = el('div', 'sp-empty', '桌角小玩具插件尚未开启');
        em.append(el('span', 'sp-empty-sub', '可在左下角设置齿轮的「插件」中启用 toys'));
        inner.append(em);
        return;
      }

      const enabled = overview.enabled ?? {};
      const allTabs = [
        { id: 'snack', key: 'snack-jar', label: '零食罐' },
        { id: 'doodle', key: 'doodle-board', label: '涂鸦墙' },
        { id: 'ttt', key: 'vanish-ttt', label: '消消井字棋' },
      ].filter((t) => enabled[t.key] !== false);

      if (!allTabs.length) {
        inner.textContent = '';
        inner.append(el('div', 'sp-empty', '三个桌角小玩具目前都已停用'));
        return;
      }
      if (!allTabs.some((t) => t.id === activeTab)) activeTab = allTabs[0].id;

      inner.textContent = '';
      const bar = el('div', 'sp-bar');
      const tabsEl = el('div', 'sp-tabs');
      const tabBtns = new Map();
      for (const td of allTabs) {
        const b = el('button', `sp-tab${activeTab === td.id ? ' on' : ''}`, td.label);
        b.type = 'button';
        tabBtns.set(td.id, b);
        tabsEl.append(b);
      }
      const refreshBtn = el('button', 'sp-btn ghost', '刷新');
      refreshBtn.type = 'button';
      refreshBtn.style.marginLeft = 'auto';
      bar.append(tabsEl, refreshBtn);

      const body = el('div');
      body.style.display = 'flex';
      body.style.flexDirection = 'column';
      body.style.gap = '14px';

      inner.append(bar, body);

      let snackState = overview.snack ?? null;
      let doodleState = overview.doodle ?? null;
      let tttState = overview.ttt ?? null;
      let pickedSnackName = null;
      let pickedSnackIcon = null;

      /* ── 1. 桌角小零食罐 ── */
      function paintSnack(data) {
        body.textContent = '';
        const maxCap = Number(data?.maxCapacity) || 8;
        const items = Array.isArray(data?.items) ? data.items : [];
        const presets = Array.isArray(data?.presets) ? data.presets : [];
        const logs = Array.isArray(data?.logs) ? data.logs : [];

        const shell = el('div', 'jar-shell');
        const top = el('div', 'jar-top');
        top.append(el('span', 'sp-sec-title', '桌角小零食罐'));
        top.append(el('span', 'jar-cap-pill', `${items.length} / ${maxCap}`));
        top.append(el('span', 'jar-hint', '塞进去不会吵醒她，她路过自己顺走吃'));
        shell.append(top);

        const grid = el('div', 'jar-grid');
        for (const it of items) {
          const slot = el('div', 'jar-slot');
          const ic = el('div', 'sn-ic');
          ic.innerHTML = snackSvg(it.icon);
          slot.append(ic, el('div', 'sn-nm', it.name ?? '零食'));
          if (it.note) slot.append(el('div', 'sn-note', it.note));
          const rm = el('button', 'sn-rm', '×');
          rm.type = 'button';
          rm.title = '先拿出来';
          rm.addEventListener('click', async () => {
            try {
              await fetchJson('/api/toys/snack/remove', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: it.id }),
              });
              ctx.flash?.(`已从罐子里取出 ${it.name}`);
              snackState = await fetchJson('/api/toys/snack');
              paintSnack(snackState);
            } catch (err) {
              ctx.flash?.(`取出失败：${err.message}`);
            }
          });
          slot.append(rm);
          grid.append(slot);
        }
        for (let i = items.length; i < maxCap; i += 1) {
          grid.append(el('div', 'jar-slot empty', ''));
        }
        shell.append(grid);

        // 投喂区（记住上次选中的零食，连塞多颗时不跳回砂糖橘）
        if (pickedSnackName === null) {
          pickedSnackName = presets[0]?.name ?? '砂糖橘';
          pickedSnackIcon = presets[0]?.icon ?? 'tangerine';
        }
        const presetRow = el('div', 'jar-presets');
        const form = el('form', 'jar-feed-form');
        const nameIn = document.createElement('input');
        nameIn.className = 'jf-name';
        nameIn.placeholder = '零食名（可自填）';
        nameIn.value = pickedSnackName;
        const noteIn = document.createElement('input');
        noteIn.className = 'jf-note';
        noteIn.placeholder = '附一句小便签（可选，比如：刚剥好的）';
        const feedBtn = el('button', 'sp-btn', '+ 塞进罐子');
        feedBtn.type = 'submit';
        form.append(nameIn, noteIn, feedBtn);

        const pBtns = [];
        for (const p of presets) {
          const b = el('button', `jar-preset${p.name === nameIn.value ? ' on' : ''}`);
          b.type = 'button';
          b.innerHTML = snackSvg(p.icon);
          b.append(el('span', '', p.name));
          b.addEventListener('click', () => {
            nameIn.value = p.name;
            pickedSnackName = p.name;
            pickedSnackIcon = p.icon;
            for (const x of pBtns) x.classList.toggle('on', x === b);
            noteIn.focus();
          });
          pBtns.push(b);
          presetRow.append(b);
        }
        nameIn.addEventListener('input', () => {
          const cur = nameIn.value.trim();
          pickedSnackName = nameIn.value;
          const hit = presets.find((p) => p.name === cur);
          pickedSnackIcon = hit ? hit.icon : 'default';
          for (let i = 0; i < presets.length; i += 1) {
            pBtns[i].classList.toggle('on', presets[i].name === cur);
          }
        });
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const name = nameIn.value.trim();
          if (!name) { ctx.flash?.('先写个零食名字呀'); return; }
          pickedSnackName = name;
          feedBtn.disabled = true;
          try {
            const r = await fetchJson('/api/toys/snack/feed', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name, icon: pickedSnackIcon || 'default', note: noteIn.value.trim(), count: 1 }),
            });
            snackState = { ...snackState, items: r.items, logs: r.logs, maxCapacity: r.maxCapacity };
            noteIn.value = '';
            ctx.flash?.(`往罐子里塞了一颗「${name}」`);
            paintSnack(snackState);
          } catch (err) {
            ctx.flash?.(err.message);
          } finally {
            feedBtn.disabled = false;
          }
        });

        shell.append(presetRow, form);
        body.append(shell);

        // 罐子边的纸条留痕：和零食罐拆成独立的第二张卡片，互不挤占
        const traces = el('section', 'jar-traces');
        const logHead = el('div', 'jar-traces-head');
        logHead.append(el('span', 'sp-sec-title', '罐子边的纸条留痕'));
        logHead.append(el('span', 'jar-count-pill', `${logs.length} 条`));
        traces.append(logHead);
        traces.append(el('div', 'jar-traces-hint', '你塞进去时留的便签放左边，她顺走吃时说的话放右边，两边分开夹好'));
        body.append(traces);

        // 我塞进去的 / 月白顺走的 分成两组，各占一边不混排
        const feeds = logs.filter((lg) => lg.type !== 'eat');
        const eats = logs.filter((lg) => lg.type === 'eat');

        const makeFeedCard = (lg) => {
          const row = el('div', 'jar-log feed');
          const h = el('div', 'jar-log-head');
          h.append(el('span', 'jar-log-who', `塞进一颗「${lg.item ?? ''}」`));
          h.append(el('span', 'jar-log-time', fmtShortTime(lg.at)));
          row.append(h);
          if (lg.note) row.append(el('div', 'jar-log-sub', `便签：${lg.note}`));
          return row;
        };
        const makeEatCard = (lg) => {
          const row = el('div', 'jar-log');
          const h = el('div', 'jar-log-head');
          h.append(el('span', 'jar-log-who', `月白顺走了一颗「${lg.item ?? ''}」`));
          h.append(el('span', 'jar-log-time', fmtShortTime(lg.at)));
          row.append(h);
          if (lg.comment) row.append(el('div', 'jar-log-txt', `“${lg.comment}”`));
          if (lg.feedNote) row.append(el('div', 'jar-log-sub', `你留的便签：${lg.feedNote}`));
          return row;
        };
        const buildGroup = (cls, title, items, emptyText, makeCard) => {
          const g = el('div', `jar-trace-group ${cls}`);
          const gh = el('div', 'jar-group-head');
          gh.append(el('span', 'jar-group-title', title));
          gh.append(el('span', 'jar-group-count', `${items.length}`));
          g.append(gh);
          if (!items.length) {
            g.append(el('div', 'jar-group-empty', emptyText));
          } else {
            const list = el('div', 'jar-group-list');
            for (const it of items.slice(0, 24)) list.append(makeCard(it));
            g.append(list);
          }
          return g;
        };

        const groups = el('div', 'jar-trace-groups');
        groups.append(buildGroup('feed', '我塞进去的', feeds, '还没往罐子里塞过零食', makeFeedCard));
        groups.append(buildGroup('eat', '月白顺走的', eats, '她还没来顺走过零食', makeEatCard));
        traces.append(groups);
      }

      /* ── 2. SVG 灵魂涂鸦板 & 她画你猜 ── */
      function paintDoodle(data) {
        body.textContent = '';
        const list = Array.isArray(data?.doodles) ? data.doodles : [];
        const head = el('div', 'sp-sec-head');
        head.append(el('span', 'sp-sec-title', '灵魂涂鸦拍立得墙'));
        head.append(el('span', 'sp-count', `共 ${data?.total ?? list.length} 幅`));
        body.append(head);

        if (!list.length) {
          const em = el('div', 'sp-empty', '涂鸦墙还是空的');
          em.append(el('span', 'sp-empty-sub', '哪天聊天让她给你画个小东西，或者玩一局「她画你猜」就会挂上来'));
          body.append(em);
          return;
        }

        const grid = el('div', 'doodle-grid');
        let hlCard = null;
        for (const d of list) {
          const card = el('article', `polaroid${highlightDoodleId && d.id === highlightDoodleId ? ' hl' : ''}`);
          if (highlightDoodleId && d.id === highlightDoodleId) hlCard = card;

          const paper = el('div', 'polaroid-paper');
          const img = document.createElement('img');
          img.src = d.svgUrl || `/api/toys/doodle/svg?id=${encodeURIComponent(d.id)}`;
          img.alt = d.title || '灵魂涂鸦';
          img.loading = 'lazy';
          img.decoding = 'async';
          paper.append(img);
          paper.addEventListener('click', () => ctx.onOpenImage?.(img.src));

          const del = el('button', 'polaroid-del', '×');
          del.type = 'button';
          del.title = '收掉这幅涂鸦';
          del.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
              await fetchJson('/api/toys/doodle/delete', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: d.id }),
              });
              ctx.flash?.('已从涂鸦墙收掉');
              doodleState = await fetchJson('/api/toys/doodle');
              paintDoodle(doodleState);
            } catch (err) {
              ctx.flash?.(`删除失败：${err.message}`);
            }
          });
          paper.append(del);
          card.append(paper);

          const foot = el('div', 'polaroid-foot');
          if (d.isGuessGame && !d.revealed) {
            const scratch = el('button', 'scratch-bar', '猜猜画的啥？（点此偷看谜底）');
            scratch.type = 'button';
            scratch.addEventListener('click', async () => {
              scratch.disabled = true;
              try {
                const r = await fetchJson('/api/toys/doodle/reveal', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ id: d.id }),
                });
                ctx.flash?.(`谜底揭晓：${r.doodle?.title || '无题'}`);
                doodleState = await fetchJson('/api/toys/doodle');
                paintDoodle(doodleState);
              } catch (err) {
                ctx.flash?.(`翻牌失败：${err.message}`);
                scratch.disabled = false;
              }
            });
            foot.append(scratch);
          } else {
            const ph = el('div', 'polaroid-head');
            if (d.title) ph.append(el('span', 'polaroid-title', d.title));
            ph.append(el('span', 'polaroid-time', fmtShortTime(d.createdAt)));
            foot.append(ph);
          }

          if (d.caption) foot.append(el('div', 'polaroid-cap', d.caption));

          const guesses = Array.isArray(d.guesses) ? d.guesses : [];
          if (guesses.length) {
            const gl = el('div', 'guess-list');
            for (const g of guesses.slice(-3)) {
              gl.append(el('div', 'guess-item', `你猜：${g.text}`));
            }
            foot.append(gl);
          }

          const gForm = el('form', 'guess-form');
          const gIn = document.createElement('input');
          gIn.type = 'text';
          gIn.maxLength = 120;
          gIn.placeholder = d.isGuessGame && !d.revealed ? '写句猜词留给她看…' : '顺手吐槽一句…';
          const gBtn = el('button', '', '留一句');
          gBtn.type = 'submit';
          gForm.append(gIn, gBtn);
          gForm.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const txt = gIn.value.trim();
            if (!txt) return;
            gBtn.disabled = true;
            try {
              await fetchJson('/api/toys/doodle/guess', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: d.id, text: txt }),
              });
              ctx.flash?.('留好啦，下次聊天她会看到');
              doodleState = await fetchJson('/api/toys/doodle');
              paintDoodle(doodleState);
            } catch (err) {
              ctx.flash?.(`发送失败：${err.message}`);
            } finally {
              gBtn.disabled = false;
            }
          });
          foot.append(gForm);

          card.append(foot);
          grid.append(card);
        }
        body.append(grid);
        if (hlCard) {
          highlightDoodleId = null;
          setTimeout(() => hlCard.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
        }
      }

      /* ── 3. 异步消消井字棋 ── */
      function startTttPoll() {
        stopPoll();
        pollLeft = 8; // 约 20 秒自动停止
        pollTimer = setInterval(async () => {
          pollLeft -= 1;
          try {
            const r = await fetchJson('/api/toys/ttt');
            tttState = r.state ?? r;
            if (activeTab === 'ttt') paintTtt(tttState);
            if (!tttState || tttState.turn === 'user' || tttState.status === 'finished' || pollLeft <= 0) {
              stopPoll();
            }
          } catch {
            if (pollLeft <= 0) stopPoll();
          }
        }, 2500);
      }

      function paintTtt(raw) {
        body.textContent = '';
        const st = raw?.state ?? raw ?? {};
        const status = st.status ?? 'idle';
        const turn = st.turn ?? 'user';
        const userPieces = Array.isArray(st.userPieces) ? st.userPieces : [];
        const agentPieces = Array.isArray(st.agentPieces) ? st.agentPieces : [];
        const winLine = Array.isArray(st.winLine) ? st.winLine : [];
        const canUserMove = status === 'idle' || status === 'finished' || (status === 'playing' && turn === 'user');

        const wrap = el('div', 'ttt-wrap');
        const board = el('div', 'ttt-board');

        for (let pos = 1; pos <= 9; pos += 1) {
          const isUser = userPieces.includes(pos);
          const isAgent = agentPieces.includes(pos);
          const isEmpty = !isUser && !isAgent;
          const isWin = winLine.includes(pos);
          const cell = el('button', 'ttt-cell');
          cell.type = 'button';

          if (isWin) cell.classList.add(st.winner === 'user' ? 'win-user' : 'win-agent');
          if (isEmpty && canUserMove) {
            cell.classList.add('clickable');
            cell.title = `落在第 ${pos} 格`;
            cell.addEventListener('click', async () => {
              cell.disabled = true;
              try {
                const r = await fetchJson('/api/toys/ttt/move', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ pos }),
                });
                tttState = r.state;
                paintTtt(tttState);
                if (tttState?.winner === 'user') ctx.flash?.('赢下这一局！');
              } catch (err) {
                ctx.flash?.(err.message);
                cell.disabled = false;
              }
            });
          } else {
            cell.classList.add('disabled');
          }

          if (isUser || isAgent) {
            const vanishing = (isUser && st.nextVanishUser === pos) || (isAgent && st.nextVanishAgent === pos);
            const piece = el('div', `ttt-piece ${isUser ? 'user' : 'agent'}${vanishing ? ' vanish' : ''}`);
            piece.innerHTML = isUser ? USER_PIECE_SVG : AGENT_PIECE_SVG;
            cell.append(piece);
            if (vanishing) cell.append(el('span', 'ttt-vanish-tag', '将消失'));
          }
          board.append(cell);
        }

        const side = el('div', 'ttt-side');
        const score = el('div', 'ttt-score');
        const sRow = el('div', 'ttt-score-row');
        let stLabel = '点任意空格，先落一子';
        if (status === 'finished') {
          stLabel = st.winner === 'user' ? '这局你赢了 🍊' : '这局月白赢了 🐋';
        } else if (status === 'playing') {
          stLabel = turn === 'user' ? '轮到你落子了' : (pollTimer ? '正在喊月白看棋盘…' : '等月白落子（可先去忙）');
        }
        sRow.append(el('span', 'ttt-status', stLabel));

        const tally = el('span', 'ttt-tally');
        const uw = Number(st.stats?.userWins) || 0;
        const aw = Number(st.stats?.agentWins) || 0;
        tally.innerHTML = `我 <span class="tu">${uw}</span> : <span class="ta">${aw}</span> 月白`;
        sRow.append(tally);
        score.append(sRow);
        score.append(el('div', 'ttt-rule', '规则：每人场上最多留 3 颗子（小橘子 vs 小鲸鱼尾），落第 4 颗时最早那颗自动消失，永不和棋。'));
        side.append(score);

        if (st.lastMove?.comment) {
          const note = el('div', 'ttt-bubble-note');
          note.append(el('div', 'tbn-who', st.lastMove.by === 'agent' ? '月白嘴硬道：' : '你留了一句：'));
          note.append(el('div', '', `“${st.lastMove.comment}”`));
          side.append(note);
        }

        const acts = el('div', 'ttt-actions');
        if (status === 'playing' && turn === 'agent') {
          const nudgeBtn = el('button', 'sp-btn', pollTimer ? '正喊她过来…' : '喊她下棋');
          nudgeBtn.type = 'button';
          nudgeBtn.disabled = Boolean(pollTimer);
          nudgeBtn.addEventListener('click', async () => {
            nudgeBtn.disabled = true;
            nudgeBtn.textContent = '正喊她过来…';
            try {
              const r = await fetchJson('/api/toys/ttt/nudge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              });
              if (r.ok === false) {
                ctx.flash?.(r.error || '她这会儿正忙，稍后再喊');
                nudgeBtn.disabled = false;
                nudgeBtn.textContent = '喊她下棋';
                return;
              }
              ctx.flash?.('已经戳她来看棋盘啦');
              startTttPoll();
            } catch (err) {
              ctx.flash?.(err.message);
              nudgeBtn.disabled = false;
              nudgeBtn.textContent = '喊她下棋';
            }
          });
          acts.append(nudgeBtn);
        }

        const resetMe = el('button', 'sp-btn ghost', '重开（我先手）');
        resetMe.type = 'button';
        resetMe.addEventListener('click', async () => {
          stopPoll();
          try {
            const r = await fetchJson('/api/toys/ttt/reset', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ firstTurn: 'user' }),
            });
            tttState = r.state;
            paintTtt(tttState);
            ctx.flash?.('棋盘已清空，你先手');
          } catch (err) {
            ctx.flash?.(err.message);
          }
        });
        acts.append(resetMe);

        const resetHer = el('button', 'sp-btn ghost', '让她先手');
        resetHer.type = 'button';
        resetHer.addEventListener('click', async () => {
          stopPoll();
          try {
            const r = await fetchJson('/api/toys/ttt/reset', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ firstTurn: 'agent' }),
            });
            tttState = r.state;
            paintTtt(tttState);
            ctx.flash?.('已重开，轮到月白先手（可点「喊她下棋」）');
          } catch (err) {
            ctx.flash?.(err.message);
          }
        });
        acts.append(resetHer);

        side.append(acts);
        wrap.append(board, side);
        body.append(wrap);
      }

      async function loadTab(fresh = false) {
        stopPoll();
        if (activeTab === 'snack') {
          if (fresh || !snackState) snackState = await fetchJson('/api/toys/snack');
          paintSnack(snackState);
        } else if (activeTab === 'doodle') {
          if (fresh || !doodleState) doodleState = await fetchJson('/api/toys/doodle');
          paintDoodle(doodleState);
        } else {
          if (fresh || !tttState) tttState = (await fetchJson('/api/toys/ttt')).state;
          paintTtt(tttState);
        }
      }

      for (const td of allTabs) {
        tabBtns.get(td.id).addEventListener('click', () => {
          if (activeTab === td.id) return;
          activeTab = td.id;
          for (const [id, b] of tabBtns.entries()) b.classList.toggle('on', id === activeTab);
          loadTab(false).catch((e) => ctx.flash?.(e.message));
        });
      }
      refreshBtn.addEventListener('click', () => {
        loadTab(true).then(() => ctx.flash?.('已刷新')).catch((e) => ctx.flash?.(e.message));
      });

      await loadTab(false);
    },
  };

  return space;
}
