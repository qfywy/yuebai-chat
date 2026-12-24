// 「申请好友 / 多角色私聊」— 前端独立弹窗模块
// 扁平解耦：所有角色卡、动态能力勾选、申请与好友管理封装于此，chat.html 只保留频道与消息路由。

const KNOWN_HUES = { 月白: 214, 顾澄: 280, 周念: 158 };

export function friendHue(name) {
  const s = String(name ?? '').trim();
  if (!s) return 200;
  if (KNOWN_HUES[s] !== undefined) return KNOWN_HUES[s];
  let sum = 0;
  for (const ch of s) sum += ch.charCodeAt(0) * 17;
  return sum % 360;
}

export function friendAvatarBg(name) {
  const h = friendHue(name);
  return `linear-gradient(135deg, hsl(${h} 36% 72%), hsl(${h} 30% 56%))`;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { cache: 'no-store', ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function buildCapabilitySection(caps, currentPlugins = null, currentFeatures = null, { open = false } = {}) {
  const details = document.createElement('details');
  details.className = 'fr-details';
  if (open) details.open = true;

  const plugins = Array.isArray(caps?.plugins) ? caps.plugins : [];
  const features = Array.isArray(caps?.features) ? caps.features : [];
  const summary = el('summary');
  summary.append(el('span', '', `给 TA 开通的能力（${plugins.length + features.length} 项）`));
  summary.append(el('span', '', open ? '收起' : '按需勾选 ▾'));
  details.addEventListener('toggle', () => {
    summary.lastChild.textContent = details.open ? '收起 ▴' : '按需勾选 ▾';
  });

  const list = el('div', 'fr-cap-list');
  const pluginChecks = new Map();
  const featureChecks = new Map();

  for (const p of plugins) {
    const label = el('label', 'fr-cap-item');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = currentPlugins ? Boolean(currentPlugins[p.id]) : (p.defaultOn !== false);
    pluginChecks.set(p.id, cb);
    const info = el('div');
    info.append(el('span', '', p.name || p.id));
    if (p.description) info.append(el('span', 'fr-cap-desc', p.description));
    label.append(cb, info);
    list.append(label);
  }

  for (const f of features) {
    const label = el('label', 'fr-cap-item');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = currentFeatures ? Boolean(currentFeatures[f.id]) : (f.defaultOn !== false);
    featureChecks.set(f.id, cb);
    const info = el('div');
    info.append(el('span', '', f.name || f.id));
    if (f.description) info.append(el('span', 'fr-cap-desc', f.description));
    label.append(cb, info);
    list.append(label);
  }

  if (!plugins.length && !features.length) {
    list.append(el('div', 'fr-cap-desc', '暂无可配置能力'));
  }

  details.append(summary, list);

  return {
    el: details,
    read() {
      const pOut = {};
      for (const [id, cb] of pluginChecks.entries()) pOut[id] = cb.checked;
      const fOut = {};
      for (const [id, cb] of featureChecks.entries()) fOut[id] = cb.checked;
      return { plugins: pOut, features: fOut };
    },
  };
}

function createModalShell(title, sub) {
  const backdrop = el('div', 'fr-backdrop');
  const modal = el('div', 'fr-modal');
  const head = el('div', 'fr-head');
  head.append(el('h2', '', title));
  if (sub) head.append(el('span', 'fr-sub', sub));
  const closeBtn = el('button', 'fr-close', '×');
  closeBtn.type = 'button';
  closeBtn.title = '关闭';
  head.append(closeBtn);

  const body = el('div', 'fr-body');
  const foot = el('div', 'fr-foot');
  modal.append(head, body, foot);
  backdrop.append(modal);
  document.body.append(backdrop);

  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('pointerdown', (e) => { if (e.target === backdrop) close(); });

  return { backdrop, modal, body, foot, close };
}

/* ── 1. 申请好友弹窗 ─────────────────────────────────────────────────── */
export async function openApplyFriendModal({ onCreated, flash }) {
  const { body, foot, close } = createModalShell('申请好友', '挑一张角色卡，发一句招呼');
  body.append(el('div', 'fr-preview', '正在读取角色卡与可用能力…'));

  let cards = [];
  let caps = { plugins: [], features: [] };
  try {
    const [cRes, capRes] = await Promise.all([
      fetchJson('/api/friends/cards'),
      fetchJson('/api/friends/capabilities'),
    ]);
    cards = Array.isArray(cRes.cards) ? cRes.cards : [];
    caps = capRes;
  } catch (err) {
    body.textContent = '';
    body.append(el('div', 'fr-preview', `加载失败：${err.message}`));
    const cancelBtn = el('button', 'fr-btn ghost', '关闭');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', close);
    foot.append(cancelBtn);
    return;
  }

  body.textContent = '';

  // 1) 选择或现场新建角色卡
  const cardSec = el('div', 'fr-sec');
  const cardHead = el('div', 'fr-label-row');
  cardHead.append(el('span', 'fr-label', '选择角色卡（roles/*.md）'));
  const newCardToggle = el('button', 'fr-mini-btn', '+ 现场写一张卡');
  newCardToggle.type = 'button';
  cardHead.append(newCardToggle);

  const cardsRow = el('div', 'fr-cards');
  const previewBox = el('div', 'fr-preview', '点选一张角色卡查看设定预览');

  // 现场新建角色卡内联表单
  const newCardBox = el('div', 'fr-newcard');
  newCardBox.hidden = true;
  const ncName = el('input', 'fr-input');
  ncName.placeholder = '新角色卡名字（如：林夏）';
  const ncText = el('textarea', 'fr-textarea');
  ncText.placeholder = '# 林夏\n写几句 TA 的性格、说话习惯和背景…';
  const ncActs = el('div', 'fr-danger-box');
  const ncSave = el('button', 'fr-btn', '保存角色卡');
  ncSave.type = 'button';
  const ncCancel = el('button', 'fr-btn ghost', '取消');
  ncCancel.type = 'button';
  ncActs.append(ncSave, ncCancel);
  newCardBox.append(ncName, ncText, ncActs);

  cardSec.append(cardHead, cardsRow, newCardBox, previewBox);

  // 2) 昵称与验证消息
  const nameSec = el('div', 'fr-sec');
  nameSec.append(el('span', 'fr-label', '好友昵称'));
  const nameInput = el('input', 'fr-input');
  nameInput.placeholder = '比如：顾澄';
  let nameDirty = false;
  nameInput.addEventListener('input', () => { nameDirty = true; });
  nameSec.append(nameInput);

  const greetSec = el('div', 'fr-sec');
  const greetHead = el('div', 'fr-label-row');
  greetHead.append(el('span', 'fr-label', '验证消息（首句开场白）'));
  const sendGreetLabel = el('label', 'fr-check-inline');
  const sendGreetCb = document.createElement('input');
  sendGreetCb.type = 'checkbox';
  sendGreetCb.checked = true;
  sendGreetLabel.append(sendGreetCb, el('span', '', '申请后立刻发给 TA'));
  greetHead.append(sendGreetLabel);

  const greetInput = el('input', 'fr-input');
  greetInput.value = '你好呀，加个好友吧';
  greetInput.placeholder = '写一句通过申请的招呼…';
  greetSec.append(greetHead, greetInput);

  // 3) 动态能力勾选
  const capSection = buildCapabilitySection(caps, null, null, { open: false });

  body.append(cardSec, nameSec, greetSec, capSection.el);

  let selectedCard = null;
  function selectCard(c) {
    selectedCard = c;
    for (const btn of cardsRow.querySelectorAll('.fr-card-chip')) {
      btn.classList.toggle('on', btn.dataset.file === c.file);
    }
    previewBox.textContent = c.preview || c.text?.slice(0, 260) || '（空白角色卡）';
    if (!nameDirty || !nameInput.value.trim()) {
      nameInput.value = c.name || '';
      nameDirty = false;
    }
  }

  function renderCardChips() {
    cardsRow.textContent = '';
    if (!cards.length) {
      previewBox.textContent = 'roles/ 目录下还没有 .md 角色卡，点右上「+ 现场写一张卡」直接建一张吧';
      return;
    }
    for (const c of cards) {
      const btn = el('button', 'fr-card-chip');
      btn.type = 'button';
      btn.dataset.file = c.file;
      const dot = el('span', 'fc-dot', (c.name || '?').slice(0, 1));
      dot.style.background = friendAvatarBg(c.name);
      btn.append(dot, el('span', '', c.name), el('span', 'fc-sz', `${c.chars ?? 0}字`));
      btn.addEventListener('click', () => selectCard(c));
      cardsRow.append(btn);
    }
    if (!selectedCard && cards.length) {
      // 尽量避开大肥鱼自己，优先默认选中别的角色卡
      const pick = cards.find((c) => !/大肥鱼|月白/.test(c.name)) ?? cards[0];
      selectCard(pick);
    } else if (selectedCard) {
      const hit = cards.find((c) => c.file === selectedCard.file);
      if (hit) selectCard(hit);
    }
  }
  renderCardChips();

  newCardToggle.addEventListener('click', () => {
    newCardBox.hidden = !newCardBox.hidden;
    if (!newCardBox.hidden) ncName.focus();
  });
  ncCancel.addEventListener('click', () => { newCardBox.hidden = true; });
  ncSave.addEventListener('click', async () => {
    const n = ncName.value.trim();
    const t = ncText.value.trim();
    if (!n || !t) { flash?.('角色名和设定内容都要填一下'); return; }
    ncSave.disabled = true;
    try {
      const r = await fetchJson('/api/friends/cards', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: n, text: t }),
      });
      const latest = await fetchJson('/api/friends/cards');
      cards = Array.isArray(latest.cards) ? latest.cards : cards;
      selectedCard = cards.find((c) => c.file === r.file) ?? { file: r.file, name: r.name, chars: r.chars, preview: t.slice(0, 200) };
      nameDirty = false;
      renderCardChips();
      ncName.value = '';
      ncText.value = '';
      newCardBox.hidden = true;
      flash?.(`角色卡「${r.name}」已保存`);
    } catch (err) {
      flash?.(`保存角色卡失败：${err.message}`);
    } finally {
      ncSave.disabled = false;
    }
  });

  // 底部按钮
  const cancelBtn = el('button', 'fr-btn ghost', '算了');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', close);

  const submitBtn = el('button', 'fr-btn', '发送好友申请');
  submitBtn.type = 'button';
  submitBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    if (!selectedCard?.file) { flash?.('先挑一张角色卡'); return; }
    if (!name) { flash?.('先起个昵称'); nameInput.focus(); return; }
    submitBtn.disabled = true;
    submitBtn.textContent = '申请中…';
    try {
      const { plugins, features } = capSection.read();
      const greeting = greetInput.value.trim();
      const sendGreeting = sendGreetCb.checked && Boolean(greeting);
      const r = await fetchJson('/api/friends/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          card: selectedCard.file,
          avatar: '',
          greeting,
          sendGreeting,
          plugins,
          features,
        }),
      });
      close();
      onCreated?.(r);
    } catch (err) {
      flash?.(`申请失败：${err.message}`);
      submitBtn.disabled = false;
      submitBtn.textContent = '发送好友申请';
    }
  });

  foot.append(cancelBtn, submitBtn);
}

/* ── 2. 好友资料与管理抽屉 ───────────────────────────────────────────── */
export async function openFriendManageModal({ friend, onUpdated, onReset, onDeleted, onOpenMemory, flash }) {
  const { body, foot, close } = createModalShell(`${friend.name} · 好友设置`, friend.card || '');
  body.append(el('div', 'fr-preview', '读取角色卡与能力配置…'));

  let cards = [];
  let caps = { plugins: [], features: [] };
  try {
    const [cRes, capRes] = await Promise.all([
      fetchJson('/api/friends/cards'),
      fetchJson('/api/friends/capabilities'),
    ]);
    cards = Array.isArray(cRes.cards) ? cRes.cards : [];
    caps = capRes;
  } catch (err) {
    body.textContent = '';
    body.append(el('div', 'fr-preview', `加载失败：${err.message}`));
    return;
  }

  body.textContent = '';

  const nameSec = el('div', 'fr-sec');
  nameSec.append(el('span', 'fr-label', '好友昵称'));
  const nameIn = el('input', 'fr-input');
  nameIn.value = friend.name || '';
  nameSec.append(nameIn);

  const cardSec = el('div', 'fr-sec');
  cardSec.append(el('span', 'fr-label', '绑定角色卡'));
  const cardSel = el('select', 'fr-select');
  for (const c of cards) {
    const opt = document.createElement('option');
    opt.value = c.file;
    opt.textContent = `${c.name}（${c.file}）`;
    if (c.file === friend.card) opt.selected = true;
    cardSel.append(opt);
  }
  if (!cards.some((c) => c.file === friend.card) && friend.card) {
    const opt = document.createElement('option');
    opt.value = friend.card;
    opt.textContent = friend.card;
    opt.selected = true;
    cardSel.prepend(opt);
  }
  cardSec.append(cardSel);

  const capSection = buildCapabilitySection(caps, friend.plugins ?? {}, friend.features ?? {}, { open: true });

  // 会话与记忆快捷操作
  const opsSec = el('div', 'fr-sec');
  opsSec.append(el('span', 'fr-label', '会话与记忆'));
  const opsRow = el('div', 'fr-danger-box');

  if (friend.memoryScope && onOpenMemory) {
    const memBtn = el('button', 'fr-btn ghost', '查看 TA 的记忆');
    memBtn.type = 'button';
    memBtn.addEventListener('click', () => {
      close();
      onOpenMemory(friend.memoryScope);
    });
    opsRow.append(memBtn);
  }

  const resetBtn = el('button', 'fr-btn ghost', '重置 DSH 会话');
  resetBtn.type = 'button';
  resetBtn.title = '清空上下文，下一句按最新角色卡重新开聊（不删聊天记录）';
  resetBtn.addEventListener('click', async () => {
    resetBtn.disabled = true;
    try {
      await fetchJson('/api/friends/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: friend.id, clearHistory: false }),
      });
      flash?.(`已重置「${friend.name}」的会话，下一句将按最新角色卡开场`);
      onReset?.(friend.id);
    } catch (err) {
      flash?.(`重置失败：${err.message}`);
    } finally {
      resetBtn.disabled = false;
    }
  });
  opsRow.append(resetBtn);

  // 删除好友（两步确认 + 可选清记录/记忆）
  const delWrap = el('div', 'fr-sec');
  const delToggle = el('button', 'fr-btn danger', '删除好友');
  delToggle.type = 'button';
  opsRow.append(delToggle);

  const delConfirmBox = el('div', 'fr-newcard');
  delConfirmBox.hidden = true;
  delConfirmBox.append(el('div', 'fr-cap-desc', `确定要删除好友「${friend.name}」吗？`));
  const chkHist = el('label', 'fr-check-inline');
  const cbHist = document.createElement('input'); cbHist.type = 'checkbox';
  chkHist.append(cbHist, el('span', '', '同时清理聊天记录'));
  const chkMem = el('label', 'fr-check-inline');
  const cbMem = document.createElement('input'); cbMem.type = 'checkbox';
  chkMem.append(cbMem, el('span', '', '同时清理 TA 的记忆库'));
  const delBtns = el('div', 'fr-danger-box');
  const delDo = el('button', 'fr-btn danger', '确认删除');
  delDo.type = 'button';
  const delNo = el('button', 'fr-btn ghost', '取消');
  delNo.type = 'button';
  delBtns.append(delDo, delNo);
  delConfirmBox.append(chkHist, chkMem, delBtns);

  delToggle.addEventListener('click', () => { delConfirmBox.hidden = !delConfirmBox.hidden; });
  delNo.addEventListener('click', () => { delConfirmBox.hidden = true; });
  delDo.addEventListener('click', async () => {
    delDo.disabled = true;
    try {
      await fetchJson('/api/friends/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: friend.id,
          clearHistory: cbHist.checked,
          clearMemory: cbMem.checked,
        }),
      });
      close();
      onDeleted?.(friend.id);
    } catch (err) {
      flash?.(`删除失败：${err.message}`);
      delDo.disabled = false;
    }
  });

  opsSec.append(opsRow, delConfirmBox);
  body.append(nameSec, cardSec, capSection.el, opsSec, delWrap);

  const cancelBtn = el('button', 'fr-btn ghost', '取消');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', close);

  const saveBtn = el('button', 'fr-btn', '保存设置');
  saveBtn.type = 'button';
  saveBtn.addEventListener('click', async () => {
    const newName = nameIn.value.trim();
    if (!newName) { flash?.('昵称不能为空'); return; }
    saveBtn.disabled = true;
    try {
      const { plugins, features } = capSection.read();
      const r = await fetchJson('/api/friends/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: friend.id,
          name: newName,
          card: cardSel.value,
          plugins,
          features,
        }),
      });
      close();
      flash?.(r.cardChanged ? (r.note || '已换卡，如需立刻生效可点「重置会话」') : '好友设置已保存');
      onUpdated?.(r.friend);
    } catch (err) {
      flash?.(`保存失败：${err.message}`);
      saveBtn.disabled = false;
    }
  });

  foot.append(cancelBtn, saveBtn);
}
