// 茶水间（Beta 群聊框架）前端模块：空态创建卡、成员槽位弹窗、顶栏齿轮管理与删除、重启 DSH 提示条。
// 约定：同一时间只有一间茶水间；1–3 位 AI（roles/*.md 角色卡）+ 你；群聊不挂插件与记忆库。
import { friendHue } from '/friends.js';

export function createTeaRoomUI(hooks = {}) {
  let status = null; // GET /api/tea-room 返回的快照
  let lastFetchAt = 0;
  let pollingTimer = null;
  let bannerHost = document.getElementById('roomBannerHost');
  const gearBtn = document.getElementById('roomGearBtn');

  async function api(path, options = {}) {
    const res = await fetch(path, {
      cache: 'no-store',
      ...options,
      headers: options.body ? { 'content-type': 'application/json', ...(options.headers || {}) } : options.headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
    return data;
  }

  const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });

  async function refresh(force = false) {
    if (!force && Date.now() - lastFetchAt < 1500) return status;
    lastFetchAt = Date.now();
    try {
      status = await api('/api/tea-room');
    } catch (error) {
      status = { ...(status ?? {}), exists: Boolean(status?.exists), bridgeOnline: false, bridgeError: String(error?.message ?? error) };
    }
    renderBanner();
    if (gearBtn) gearBtn.hidden = !(hooks.isActive?.() && status?.exists);
    return status;
  }

  function exists() { return Boolean(status?.exists); }

  function needsRestart() { return Boolean(status?.exists && status?.needsDshRestart); }

  function canCompose() {
    return Boolean(status?.exists) && !needsRestart() && status?.bridgeOnline !== false;
  }

  function displayName() {
    return (status?.exists && status.room?.name) ? status.room.name : '茶水间';
  }

  function subText() {
    if (!status || !status.exists) return '空房间 · 点击创建群聊（Beta）';
    const labels = (status.room?.members ?? []).map((m) => m.label).filter(Boolean);
    return labels.length ? `${labels.join(' · ')} 和你` : '群聊测试版';
  }

  function placeholder() {
    if (!status || status.bridgeOnline === false) return '茶水间服务未连接（可先点上方重试）';
    if (!status.exists) return '先点上方「创建茶水间群聊」把屋子搭起来…';
    if (needsRestart()) return '先重启一次 DSH，再点上方「我已重启 DSH」开始聊';
    return '给屋里递句话…';
  }

  function previewText() {
    if (!status?.exists) return '多 AI 群聊框架 · 点这里创建';
    if (status.needsDshRestart) return '已创建 · 重启一次 DSH 即可开聊';
    return '群里安静也很正常';
  }

  function renderMemberDots(container) {
    if (!container) return false;
    container.textContent = '';
    if (!status?.exists) return false;
    const members = status.room?.members ?? [];
    for (const m of members) {
      const d = document.createElement('span');
      d.title = `${m.label}（${m.card || ''}）`;
      d.textContent = String(m.label || '?').slice(0, 1);
      d.style.background = `hsl(${friendHue(m.label)} 38% 70%)`;
      container.append(d);
    }
    return true;
  }

  function makeButton(text, className, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = text;
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }

  /* ── 顶部提示条 ── */
  function renderBanner() {
    bannerHost = bannerHost || document.getElementById('roomBannerHost');
    if (!bannerHost) return;
    bannerHost.textContent = '';
    if (!hooks.isActive?.() || !status) return;

    if (status.bridgeOnline === false) {
      const bar = document.createElement('div');
      bar.className = 'tr-banner warn';
      const text = document.createElement('div');
      text.className = 'tr-banner-text';
      const strong = document.createElement('strong');
      strong.textContent = '茶水间管理服务暂时连不上桥';
      const desc = document.createElement('div');
      desc.textContent = status.bridgeError
        ? `${status.bridgeError}（若刚更新过代码，请先重启桥与控制台）`
        : '若刚更新过代码，请先重启桥与控制台；配置文件的修改仍显示在下方。';
      text.append(strong, desc);
      const retry = makeButton('重试连接', 'fr-btn ghost', async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true;
        await refresh(true);
        b.disabled = false;
      });
      bar.append(text, retry);
      bannerHost.append(bar);
      return;
    }

    if (!status.exists) return;

    if (status.patchAllReady === false) {
      const bar = document.createElement('div');
      bar.className = 'tr-banner warn';
      const text = document.createElement('div');
      text.className = 'tr-banner-text';
      text.textContent = '这间茶水间有 preset 文件缺失或未在 DSH 里登记，成员可能叫不醒。可在右上角齿轮里解散后重新创建。';
      bar.append(text);
      bannerHost.append(bar);
    }

    if (needsRestart()) {
      const bar = document.createElement('div');
      bar.className = 'tr-banner';
      const text = document.createElement('div');
      text.className = 'tr-banner-text';
      const strong = document.createElement('strong');
      strong.textContent = '茶水间已建好，还差一步：重启一次 DSH';
      const desc = document.createElement('div');
      desc.textContent = 'DSH 只在启动时扫描新的群聊 preset（桥本身已经热加载，不用重启）。重启 DSH 后回来点右边按钮，屋里人就能被叫醒了。';
      text.append(strong, desc);
      const btn = makeButton('我已重启 DSH', 'fr-btn', async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true;
        try {
          const r = await post('/api/tea-room/ack-restart');
          if (r.status) status = r.status;
          else await refresh(true);
          hooks.refreshView?.();
          hooks.flash?.('好，茶水间可以开聊了');
        } catch (error) {
          hooks.say?.(`确认失败：${error.message}`);
        } finally {
          b.disabled = false;
        }
      });
      bar.append(text, btn);
      bannerHost.append(bar);
    }
  }

  /* ── 消息区空态 / 房间说明卡 ── */
  function renderEmpty(streamEl) {
    const wrap = document.createElement('div');
    wrap.className = 'empty';
    wrap.id = 'emptyTip';
    const card = document.createElement('div');
    card.className = 'tr-card';

    if (!status?.exists) {
      const h = document.createElement('h3');
      h.textContent = '茶水间（Beta）';
      const pill = document.createElement('span');
      pill.className = 'tr-beta-pill';
      pill.textContent = '群聊框架';
      h.append(pill);
      const lead = document.createElement('p');
      lead.className = 'tr-lead';
      lead.textContent = status?.bridgeOnline === false
        ? '这里是一间多 AI 群聊测试屋。当前还没连上桥的茶水间服务（可点上方「重试连接」，或先刷新页面）。'
        : '现在是一间空屋子。挑 1–3 张角色卡，搭一间属于你们的群聊。';
      const ul = document.createElement('ul');
      ul.className = 'tr-points';
      for (const t of [
        '最多 3 位 AI + 一个你，各自读 roles/ 里的角色卡、各有自己的群聊 preset。',
        '同一时间只能有一间茶水间；不满意可解散后再重开。',
        '测试版：屋里不开 memory-v2 和其他插件，不写插件记忆库。',
        '她们各自按节奏醒、轮流接话，也会沉默 —— 不是每句话都有人回。',
        '没有角色卡也能上手：创建弹窗里可一键「导入示例卡」或现场新建一张。',
      ]) {
        const li = document.createElement('li');
        li.textContent = t;
        ul.append(li);
      }
      const cta = document.createElement('div');
      cta.className = 'tr-card-cta';
      const createBtn = makeButton('创建茶水间群聊', 'fr-btn', () => openCreateModal());
      createBtn.disabled = status?.bridgeOnline === false;
      cta.append(createBtn);
      card.append(h, lead, ul, cta);
      wrap.append(card);
      streamEl.append(wrap);
      return;
    }

    const h = document.createElement('h3');
    h.textContent = status.room?.name || '茶水间';
    const lead = document.createElement('p');
    lead.className = 'tr-lead';
    lead.textContent = '这间屋子已经搭好了。在下面说句话她们就会陆续醒过来；没人说话的时候，安静也很正常。';
    const chips = document.createElement('div');
    chips.className = 'tr-member-chips';
    for (const m of status.room?.members ?? []) {
      const chip = document.createElement('div');
      chip.className = 'tr-member-chip';
      const av = document.createElement('span');
      av.className = 'tr-ava';
      av.style.background = `hsl(${friendHue(m.label)} 42% 66%)`;
      av.textContent = String(m.label || '?').slice(0, 1);
      const labelSpan = document.createElement('span');
      labelSpan.textContent = m.label;
      const sub = document.createElement('span');
      sub.className = 'tr-sub';
      sub.textContent = String(m.card ?? '').replace(/^roles[\\/]/, '').replace(/\.md$/i, '');
      chip.append(av, labelSpan, sub);
      chips.append(chip);
    }
    const foot = document.createElement('div');
    foot.className = 'tr-card-foot';
    foot.textContent = '想换人、改群名或重来：点顶栏右侧的齿轮（可解散并清空本群历史，不影响角色卡与私聊）。';
    card.append(h, lead, chips, foot);
    wrap.append(card);
    streamEl.append(wrap);
  }

  function guardSend() {
    if (!status || status.bridgeOnline === false) {
      refresh(true);
      hooks.say?.('茶水间服务还没连上，正在重试连接，请稍后再发');
      return false;
    }
    if (!status.exists) {
      hooks.say?.('茶水间还是空的，先创建一间群聊再说话');
      openCreateModal();
      return false;
    }
    if (needsRestart()) {
      hooks.say?.('先重启一次 DSH，再点上方提示条的「我已重启 DSH」');
      return false;
    }
    return true;
  }

  function handleSystemEvent(entry) {
    if (entry?.kind !== 'room-cleared' || String(entry.room || 'main') !== 'main') return false;
    hooks.clearLocalRoom?.();
    refresh(true);
    return true;
  }

  /* ── 弹窗基础骨架 ── */
  function createModal({ title, sub }) {
    const backdrop = document.createElement('div');
    backdrop.className = 'fr-backdrop';
    const modal = document.createElement('div');
    modal.className = 'fr-modal';
    modal.style.width = 'min(540px,100%)';

    const head = document.createElement('div');
    head.className = 'fr-head';
    const h2 = document.createElement('h2');
    h2.textContent = title;
    head.append(h2);
    if (sub) {
      const s = document.createElement('span');
      s.className = 'fr-sub';
      s.textContent = sub;
      head.append(s);
    }
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'fr-close';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', '关闭');
    head.append(closeBtn);

    const body = document.createElement('div');
    body.className = 'fr-body';
    const foot = document.createElement('div');
    foot.className = 'fr-foot';

    modal.append(head, body, foot);
    backdrop.append(modal);
    document.body.append(backdrop);

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('mousedown', (ev) => { if (ev.target === backdrop) close(); });
    document.addEventListener('keydown', onKey);
    return { body, foot, close };
  }

  /* ── 创建弹窗 ── */
  async function openCreateModal() {
    try { await refresh(true); } catch { /* 离线也可展示卡片缓存 */ }
    if (status?.exists) {
      hooks.flash?.('茶水间已经有一间了，想重建请先点顶栏齿轮解散');
      hooks.refreshView?.();
      return;
    }

    const { body, foot, close } = createModal({ title: '创建茶水间群聊', sub: 'Beta · 1–3 位 AI + 你' });
    const state = {
      name: '茶水间',
      slots: [],
    };
    const cards = Array.isArray(status?.cards) ? status.cards : [];

    const nameSec = document.createElement('div');
    nameSec.className = 'fr-sec';
    const nameLabel = document.createElement('div');
    nameLabel.className = 'fr-label';
    nameLabel.textContent = '群聊名称';
    const nameInput = document.createElement('input');
    nameInput.className = 'fr-input';
    nameInput.maxLength = 32;
    nameInput.value = state.name;
    nameInput.addEventListener('input', () => { state.name = nameInput.value; });
    nameSec.append(nameLabel, nameInput);

    const membersSec = document.createElement('div');
    membersSec.className = 'fr-sec';
    const membersLabelRow = document.createElement('div');
    membersLabelRow.className = 'fr-label-row';
    const membersLabel = document.createElement('span');
    membersLabel.className = 'fr-label';
    membersLabel.textContent = '屋里都有谁（1–3 位，不同角色卡）';
    const labelBtns = document.createElement('div');
    labelBtns.style.display = 'flex';
    labelBtns.style.gap = '6px';
    const importBtn = makeButton('导入示例卡', 'fr-mini-btn', async () => {
      importBtn.disabled = true;
      try {
        const r = await post('/api/tea-room/import-examples');
        if (r.status) status = r.status;
        const freshCards = Array.isArray(status?.cards) ? status.cards : [];
        cards.splice(0, cards.length, ...freshCards);
        state.slots = [];
        for (let i = 0; i < Math.min(2, cards.length); i += 1) {
          state.slots.push({ card: cards[i].file, label: cards[i].name, labelEdited: false });
        }
        if (!state.slots.length && cards[0]) state.slots.push({ card: cards[0].file, label: cards[0].name, labelEdited: false });
        renderSlots();
        hooks.flash?.(r.imported?.length ? `已复制 ${r.imported.length} 张示例卡到 roles/` : '示例卡已经在 roles/ 里了');
      } catch (error) {
        errBox.textContent = `导入示例卡失败：${error.message}`;
      } finally {
        importBtn.disabled = false;
      }
    });
    const addBtn = makeButton('+ 再加一位', 'fr-mini-btn', () => {
      if (state.slots.length >= 3) return;
      const used = new Set(state.slots.map((s) => s.card));
      const nextCard = cards.find((c) => !used.has(c.file)) ?? cards[0];
      state.slots.push({ card: nextCard?.file ?? '', label: nextCard?.name ?? '', labelEdited: false });
      renderSlots();
    });
    labelBtns.append(importBtn, addBtn);
    membersLabelRow.append(membersLabel, labelBtns);

    const slotsBox = document.createElement('div');
    slotsBox.className = 'tr-slots';
    const errBox = document.createElement('div');
    errBox.className = 'tr-err';
    membersSec.append(membersLabelRow, slotsBox, errBox);

    function cardByFile(file) { return cards.find((c) => c.file === file) ?? null; }

    function renderSlots() {
      slotsBox.textContent = '';
      errBox.textContent = '';
      addBtn.disabled = state.slots.length >= 3;
      if (!cards.length) {
        const empty = document.createElement('div');
        empty.className = 'fr-preview';
        empty.textContent = `还没有可用角色卡。请到 ${status?.rolesDir ?? 'roles 目录'} 放 .md 角色卡，或用下方「新建角色卡」先写一张。`;
        slotsBox.append(empty);
        return;
      }
      state.slots.forEach((slot, idx) => {
        if (!slot.card || !cards.some((c) => c.file === slot.card)) slot.card = cards[idx % cards.length]?.file || '';
        const box = document.createElement('div');
        box.className = 'tr-slot';
        const top = document.createElement('div');
        top.className = 'tr-slot-top';
        const no = document.createElement('span');
        no.className = 'tr-slot-no';
        no.textContent = `成员 ${idx + 1}`;
        const sel = document.createElement('select');
        sel.className = 'fr-select';
        for (const c of cards) {
          const opt = document.createElement('option');
          opt.value = c.file;
          opt.textContent = `${c.name}（${c.file}）`;
          sel.append(opt);
        }
        sel.value = slot.card;
        sel.addEventListener('change', () => {
          slot.card = sel.value;
          const c = cardByFile(slot.card);
          if (!slot.labelEdited && c) slot.labelInput.value = c.name;
          slot.label = slot.labelInput.value;
          preview.textContent = c ? c.preview : '';
        });
        const rmBtn = makeButton('移除', 'tr-remove-btn', () => {
          if (state.slots.length <= 1) return;
          state.slots.splice(idx, 1);
          renderSlots();
        });
        rmBtn.disabled = state.slots.length <= 1;
        top.append(no, sel, rmBtn);

        const labelRow = document.createElement('label');
        labelRow.className = 'tr-slot-label';
        labelRow.append(document.createTextNode('群昵称'));
        const labelInput = document.createElement('input');
        labelInput.className = 'fr-input';
        labelInput.maxLength = 16;
        labelInput.placeholder = '群里怎么称呼她';
        labelInput.value = slot.label;
        labelInput.addEventListener('input', () => {
          slot.labelEdited = true;
          slot.label = labelInput.value;
        });
        slot.labelInput = labelInput;
        labelRow.append(labelInput);

        const preview = document.createElement('div');
        preview.className = 'tr-preview-mini';
        preview.textContent = cardByFile(slot.card)?.preview ?? '';

        box.append(top, labelRow, preview);
        slotsBox.append(box);
      });
    }

    // 新建角色卡折叠区
    const cardDetails = document.createElement('details');
    cardDetails.className = 'fr-details';
    const summary = document.createElement('summary');
    summary.textContent = '没有合适的角色卡？新建一张（存到 roles/）';
    cardDetails.append(summary);
    const newCardBox = document.createElement('div');
    newCardBox.className = 'fr-newcard';
    newCardBox.style.border = 'none';
    newCardBox.style.borderTop = '1px solid var(--line)';
    newCardBox.style.borderRadius = '0';
    const ncName = document.createElement('input');
    ncName.className = 'fr-input';
    ncName.placeholder = '角色名（例如：林夏，会存为 roles/林夏.md）';
    const ncText = document.createElement('textarea');
    ncText.className = 'fr-textarea';
    ncText.placeholder = '写她的人格、说话方式、习惯……（Markdown 格式）';
    const ncFoot = document.createElement('div');
    ncFoot.style.display = 'flex';
    ncFoot.style.justifyContent = 'flex-end';
    const ncSave = makeButton('保存角色卡', 'fr-btn ghost', async () => {
      ncSave.disabled = true;
      try {
        const r = await post('/api/tea-room/cards', { name: ncName.value, text: ncText.value });
        if (r.status) status = r.status;
        await refresh(true);
        const freshCards = Array.isArray(status?.cards) ? status.cards : [];
        cards.splice(0, cards.length, ...freshCards);
        const createdFile = r.file;
        const createdLabel = r.cardName || r.file?.replace(/^roles[\\/]/, '').replace(/\.md$/i, '') || '';
        const freeSlot = state.slots.find((s) => !s.card) ?? null;
        if (freeSlot) {
          freeSlot.card = createdFile;
          freeSlot.label = createdLabel || freeSlot.label;
          freeSlot.labelEdited = false;
        } else if (state.slots[0]) {
          state.slots[0].card = createdFile;
          state.slots[0].label = createdLabel || state.slots[0].label;
          state.slots[0].labelEdited = false;
        }
        ncName.value = '';
        ncText.value = '';
        cardDetails.open = false;
        renderSlots();
        hooks.flash?.('角色卡已存进 roles/，以后建好友也能用');
      } catch (error) {
        errBox.textContent = `保存角色卡失败：${error.message}`;
      } finally {
        ncSave.disabled = false;
      }
    });
    ncFoot.append(ncSave);
    newCardBox.append(ncName, ncText, ncFoot);
    cardDetails.append(newCardBox);

    const note = document.createElement('div');
    note.className = 'tr-note';
    note.textContent = '创建后会按所选角色卡生成独立的群聊 preset（只开放发消息、看/发表情、休息四个工具，不开记忆库与其他插件），并热装配进桥；首次发言前需重启一次 DSH。';

    body.append(nameSec, membersSec, cardDetails, note);

    // 预填默认槽位：优先填 2 位不同角色，卡不足 2 张就填 1 位
    const initialCount = cards.length >= 2 ? 2 : 1;
    for (let i = 0; i < initialCount; i += 1) {
      const c = cards[i] ?? cards[0];
      state.slots.push({ card: c?.file ?? '', label: c?.name ?? '', labelEdited: false });
    }
    renderSlots();

    foot.append(
      makeButton('取消', 'fr-btn ghost', close),
    );
    const submitBtn = makeButton('创建茶水间', 'fr-btn', async () => {
      errBox.textContent = '';
      const members = state.slots.map((s) => ({ card: s.card, label: String(s.label || '').trim() }));
      if (members.length < 1 || members.length > 3) { errBox.textContent = '成员人数需要是 1–3 位。'; return; }
      if (members.some((m) => !m.card)) { errBox.textContent = '每位成员都要选一张角色卡。'; return; }
      const cardSet = new Set(members.map((m) => m.card));
      if (cardSet.size !== members.length) { errBox.textContent = '同一张角色卡只能选一次，请换不同的角色。'; return; }
      if (members.some((m) => !m.label)) { errBox.textContent = '群昵称不能留空。'; return; }
      if (new Set(members.map((m) => m.label)).size !== members.length) { errBox.textContent = '群昵称不能重复。'; return; }

      submitBtn.disabled = true;
      submitBtn.textContent = '正在搭屋子…';
      try {
        const r = await post('/api/tea-room/create', { name: nameInput.value.trim() || '茶水间', members });
        if (r.status) status = r.status;
        else await refresh(true);
        close();
        hooks.refreshView?.();
        hooks.say?.(r.message || '茶水间已创建。首次发言前请先重启一次 DSH。');
      } catch (error) {
        errBox.textContent = error.message;
        submitBtn.disabled = false;
        submitBtn.textContent = '创建茶水间';
      }
    });
    foot.append(submitBtn);
  }

  /* ── 齿轮管理 / 删除弹窗 ── */
  async function openManageModal() {
    if (!gearBtn.hidden) gearBtn.disabled = true;
    try { await refresh(true); } finally { if (gearBtn) gearBtn.disabled = false; }
    if (!status?.exists) {
      hooks.refreshView?.();
      hooks.flash?.('茶水间已经不在了（可能刚被解散）');
      return;
    }

    const { body, foot, close } = createModal({ title: `${status.room?.name || '茶水间'} · 群聊设置`, sub: 'Beta' });

    const memberSec = document.createElement('div');
    memberSec.className = 'fr-sec';
    const memberLabel = document.createElement('div');
    memberLabel.className = 'fr-label';
    memberLabel.textContent = `屋里的人（${status.room?.members?.length ?? 0} 位 AI + 你）`;
    const list = document.createElement('ul');
    list.className = 'tr-info-list';
    for (const m of status.room?.members ?? []) {
      const li = document.createElement('li');
      const k = document.createElement('span');
      k.textContent = m.label;
      const v = document.createElement('span');
      v.textContent = `${String(m.card ?? '').replace(/^roles[\\/]/, '')} · ${m.preset}`;
      li.append(k, v);
      list.append(li);
    }
    memberSec.append(memberLabel, list);

    // 运行期状态（谁歇着、谁马上要醒）
    const runtimeMembers = status.runtime?.members ?? [];
    if (runtimeMembers.length) {
      const rtLine = document.createElement('div');
      rtLine.className = 'tr-runtime-line';
      const parts = [];
      for (const rm of runtimeMembers) {
        if (rm.restingReason) parts.push(`${rm.label}在歇业`);
        else if (Number.isFinite(Number(rm.nextInMs))) parts.push(`${rm.label}${Math.max(0, Math.round(rm.nextInMs / 1000))} 秒后看群里动静`);
      }
      if (parts.length) rtLine.textContent = `当前状态：${parts.join('；')}`;
      memberSec.append(rtLine);
    }

    const betaNote = document.createElement('div');
    betaNote.className = 'fr-preview';
    betaNote.textContent = '茶水间目前是测试版：群聊里不开 memory-v2 和其他插件（只保留说话、表情、休息工具）。这里的对话不进私聊记忆库。';
    body.append(memberSec, betaNote);

    const dangerBox = document.createElement('div');
    dangerBox.className = 'fr-sec';
    dangerBox.style.paddingTop = '4px';
    dangerBox.style.borderTop = '1px solid var(--line)';
    const dTitle = document.createElement('div');
    dTitle.className = 'fr-label';
    dTitle.style.color = '#D45B4B';
    dTitle.textContent = '解散这间茶水间';
    const dDesc = document.createElement('div');
    dDesc.className = 'tr-note';
    dDesc.textContent = '会解散房间并停止唤醒、删除本群的全部聊天记录与昨日回顾缓存、清除群聊会话映射，并删除本次生成的 room-* preset。不会删除 roles/ 里的角色卡原文件，也不会动你的私聊记录和私聊记忆。';
    const confirmLabel = document.createElement('label');
    confirmLabel.className = 'fr-check-inline';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    confirmLabel.append(cb, document.createTextNode('我确认删除这间茶水间以及它的群聊历史'));

    const errLine = document.createElement('div');
    errLine.className = 'tr-err';
    const delBtn = makeButton('删除茶水间', 'fr-btn danger', async () => {
      if (!cb.checked) return;
      delBtn.disabled = true;
      delBtn.textContent = '正在拆除…';
      try {
        const r = await post('/api/tea-room/delete', { confirm: true });
        if (r.status) status = r.status;
        else await refresh(true);
        close();
        hooks.clearLocalRoom?.();
        hooks.refreshView?.();
        hooks.flash?.('茶水间已解散，群聊历史与 preset 已清理，随时可以重新创建');
      } catch (error) {
        errLine.textContent = error.message;
        delBtn.disabled = false;
        delBtn.textContent = '删除茶水间';
      }
    });
    delBtn.disabled = true;
    cb.addEventListener('change', () => { delBtn.disabled = !cb.checked; });
    dangerBox.append(dTitle, dDesc, confirmLabel, delBtn, errLine);
    body.append(dangerBox);

    foot.append(makeButton('关闭', 'fr-btn ghost', close));
  }

  gearBtn?.addEventListener('click', openManageModal);

  return {
    refresh,
    exists,
    needsRestart,
    canCompose,
    displayName,
    subText,
    placeholder,
    previewText,
    renderMemberDots,
    renderBanner,
    renderEmpty,
    guardSend,
    handleSystemEvent,
    openCreateModal,
    openManageModal,
    start() {
      refresh(false).then(() => {
        hooks.applyTitle?.();
        hooks.renderConvList?.();
        if (hooks.isActive?.()) replaySafe();
      });
      if (pollingTimer) clearInterval(pollingTimer);
      pollingTimer = setInterval(() => {
        if (hooks.isActive?.()) refresh(false).then(() => { hooks.applyTitle?.(); });
      }, 25000);
    },
  };

  function replaySafe() {
    hooks.replayCurrent?.();
  }
}
