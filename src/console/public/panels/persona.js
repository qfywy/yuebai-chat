// 人格：从 roles/ 里挑一张卡、改它、然后把这张卡拼进 preset。
// 这里只负责「看得见、改得动、知道有没有真的进 preset」三件事。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const chars = (text) => [...String(text ?? '')].length;

export default {
  id: 'persona',
  title: '人格',
  order: 2,

  async render(el, api) {
    el.innerHTML = `
      <h1>人格</h1>
      <div class="sub" id="pn-sub">读取中…</div>
      <div id="pn-msg" class="msg"></div>
      <div id="pn-stale" class="msg warn"></div>

      <div class="sticky-bar">
        <button class="act primary" id="pn-save">保存</button>
        <button class="act" id="pn-save-rebuild">保存并重建 preset</button>
        <button class="act" id="pn-reload">丢弃改动</button>
      </div>

      <div class="panel-card">
        <div class="panel-card-head">
          <span class="panel-card-title">选择要导入 preset 的角色卡</span>
          <span style="font-size:12px;color:var(--dim)">roles/*.md</span>
        </div>
        <div class="pn-cards" id="pn-cards" style="margin:0"></div>
      </div>

      <div class="panel-card">
        <div class="panel-card-head">
          <span class="panel-card-title">角色卡正文</span>
          <span class="tag" id="pn-card-len">0 字</span>
        </div>
        <div class="pn-field" style="margin:0">
          <textarea id="pn-card" class="pn-card" spellcheck="false" placeholder="她会怎么想、怎么说话，都在这张卡里"></textarea>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-card-head">
          <span class="panel-card-title">说话契约</span>
          <span class="tag" id="pn-contract-len">0 字</span>
        </div>
        <div class="pn-field" style="margin:0">
          <textarea id="pn-contract" class="pn-contract" spellcheck="false" placeholder="只有几句：出口是 send、正文等于白说、表情怎么挑"></textarea>
        </div>
      </div>

      <div class="sub" id="pn-tip" style="margin-top:6px"></div>
    `;

    const sub = el.querySelector('#pn-sub');
    const msg = el.querySelector('#pn-msg');
    const staleBox = el.querySelector('#pn-stale');
    const cardsEl = el.querySelector('#pn-cards');
    const cardEl = el.querySelector('#pn-card');
    const contractEl = el.querySelector('#pn-contract');
    const tip = el.querySelector('#pn-tip');

    let state = null;
    let currentFile = null;

    function say(text, kind = 'ok') {
      msg.className = `msg show ${kind}`;
      msg.textContent = text;
    }

    function clearSay() {
      msg.className = 'msg';
      msg.textContent = '';
    }

    function fmtTime(iso) {
      if (!iso) return '—';
      try {
        return new Date(iso).toLocaleString('zh-CN', { hour12: false });
      } catch {
        return iso;
      }
    }

    function paintCards() {
      if (!state) return;
      if (!state.cards.length) {
        cardsEl.innerHTML = '<div class="empty">roles/ 里没有 .md，放一张卡进去再刷新。</div>';
        return;
      }
      cardsEl.innerHTML = state.cards.map((c) => `
        <button class="pn-chip" type="button" data-file="${esc(c.file)}" data-active="${c.file === currentFile}">
          ${esc(c.name)}<span>${c.chars} 字</span>
        </button>`).join('');
    }

    function paintMeta() {
      if (!state) return;

      const c = chars(cardEl.value);
      const t = chars(contractEl.value);
      const cLenEl = el.querySelector('#pn-card-len');
      const tLenEl = el.querySelector('#pn-contract-len');
      if (cLenEl) cLenEl.textContent = `${c} 字`;
      if (tLenEl) tLenEl.textContent = `${t} 字`;
      sub.textContent = `${state.cards.length} 张卡 · 角色卡 ${c} 字 · 契约 ${t} 字 · preset ${state.target.exists ? `${state.target.lines} 行` : '还没有'}`;

      const warns = [];
      if (state.mismatch) {
        warns.push(
          `dsh 现在读的是 ${state.active.id}${state.active.exists ? '' : '（文件还不存在）'}，重建却只写 ${state.target.id}。`
          + `要么把 config 里 agents.dsh.agentPreset 改成 ${state.target.id}，要么手工把改动同步到 ${state.active.id} —— 不然保存了也进不了聊天。`,
        );
      }
      if (state.card.file !== currentFile) {
        warns.push(`选的是 ${currentFile}，还没保存 —— 点「保存」，这张卡才会被重建用上。`);
      }
      if (state.stale) {
        warns.push('源文件比 preset 新：现在聊天里用的还是旧的。点「重建 preset」。');
      }

      staleBox.className = warns.length ? 'msg warn show' : 'msg';
      staleBox.innerHTML = warns.map((w) => `<div>${esc(w)}</div>`).join('');

      tip.textContent = `角色卡在 roles/ 里挑，读写只碰这个目录 ｜ 重建写入 ${state.target.file}`
        + (state.target.exists ? `（上次 ${fmtTime(state.target.mtime)}）` : '')
        + ' ｜ 保存前自动备份到 state/persona.bak，生效还要重启 dsh。';
    }

    async function load() {
      clearSay();
      try {
        state = await api.get('/api/persona');
        currentFile = state.card.file;
        cardEl.value = state.card.text;
        contractEl.value = state.contract.text;
        paintCards();
        paintMeta();
      } catch (error) {
        say(`读不到人格文件：${error.message}`, 'bad');
        sub.textContent = '读取失败';
      }
    }

    async function save() {
      try {
        const r = await api.put('/api/persona', {
          cardFile: currentFile,
          card: cardEl.value,
          contract: contractEl.value,
        });
        state = await api.get('/api/persona');
        currentFile = state.card.file;
        cardEl.value = state.card.text;
        contractEl.value = state.contract.text;
        paintCards();
        paintMeta();
        say(r.note ?? '已保存', 'ok');
        return true;
      } catch (error) {
        say(`保存失败：${error.message}`, 'bad');
        return false;
      }
    }

    async function saveAndRebuild() {
      if (!(await save())) return;
      try {
        const r = await api.post('/api/persona/rebuild', {});
        state = await api.get('/api/persona');
        paintCards();
        paintMeta();
        say(r.note ?? 'preset 已重建', 'ok');
        if (r.output) console.log('[persona] rebuild:', r.output);
      } catch (error) {
        say(`重建失败：${error.message}`, 'bad');
      }
    }

    cardsEl.addEventListener('click', (event) => {
      const chip = event.target.closest('.pn-chip');
      if (!chip) return;
      const file = chip.dataset.file;
      if (file === currentFile) return;
      const src = state.cards.find((c) => c.file === file);
      currentFile = file;
      cardEl.value = src?.text ?? '';
      clearSay();
      paintCards();
      paintMeta();
    });

    el.querySelector('#pn-save').addEventListener('click', save);
    el.querySelector('#pn-save-rebuild').addEventListener('click', saveAndRebuild);
    el.querySelector('#pn-reload').addEventListener('click', load);

    cardEl.addEventListener('input', paintMeta);
    contractEl.addEventListener('input', paintMeta);

    await load();

    // 没有定时器，返回空清理函数让壳放心切走。
    return () => {};
  },
};
