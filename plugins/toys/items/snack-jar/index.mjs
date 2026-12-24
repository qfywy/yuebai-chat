// 独立子玩具：桌角小零食罐（plugins/toys/items/snack-jar）
// 数据全存在自身目录 data/jar.json，停用或删除目录即零残留。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function readPersonaNames(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(String(root || ''), 'state', 'persona.json'), 'utf8').replace(/^\uFEFF/, ''));
    const card = String(raw?.card ?? '');
    const isLegacy = /大肥鱼|月白/.test(card);
    return {
      name: String(raw?.name ?? '').trim() || (isLegacy ? '月白' : '伙伴'),
      userCall: String(raw?.userCall ?? '').trim() || (isLegacy ? '老大' : '你'),
    };
  } catch {
    return { name: '伙伴', userCall: '你' };
  }
}

export const SNACK_PRESETS = [
  { name: '砂糖橘', icon: 'tangerine' },
  { name: '白米饭团', icon: 'onigiri' },
  { name: '小鱼干', icon: 'fish' },
  { name: '薄荷糖', icon: 'mint' },
  { name: '抹茶大福', icon: 'mochi' },
  { name: '草莓', icon: 'strawberry' },
];

const BJ_OFFSET_MS = 8 * 3600_000;
const MAX_LOGS = 50;

function bjDayKey(ms = Date.now()) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function loadJar(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    return {
      version: 1,
      items: Array.isArray(data?.items) ? data.items : [],
      logs: Array.isArray(data?.logs) ? data.logs : [],
      unseenFeeds: Array.isArray(data?.unseenFeeds) ? data.unseenFeeds : [],
      lastEatAt: Number(data?.lastEatAt) || 0,
    };
  } catch {
    return { version: 1, items: [], logs: [], unseenFeeds: [], lastEatAt: 0 };
  }
}

export function saveJar(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = {
    version: 1,
    items: (state.items ?? []).slice(0, 20),
    logs: (state.logs ?? []).slice(0, MAX_LOGS),
    unseenFeeds: (state.unseenFeeds ?? []).slice(-10),
    lastEatAt: Number(state.lastEatAt) || 0,
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return clean;
}

/** 汇总当前罐子库存（按名字分组计数）。 */
export function summarizeItems(items) {
  const counts = new Map();
  for (const it of items ?? []) {
    const key = String(it?.name ?? '').trim();
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => `${name}×${count}`);
}

function guessIcon(name, explicitIcon = '') {
  if (explicitIcon) return String(explicitIcon).trim().slice(0, 24);
  const hit = SNACK_PRESETS.find((p) => p.name === name || name.includes(p.name));
  return hit ? hit.icon : 'snack';
}

export function feedSnack(file, { name, icon = '', note = '', count = 1, maxCapacity = 8, now = Date.now() } = {}) {
  const cleanName = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
  if (!cleanName) return { ok: false, error: '零食名字不能为空' };
  const cap = Math.max(1, Math.min(20, Number(maxCapacity) || 8));
  const addNum = Math.max(1, Math.min(5, Math.round(Number(count) || 1)));
  const cleanNote = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const resolvedIcon = guessIcon(cleanName, icon);

  const state = loadJar(file);
  const room = cap - state.items.length;
  if (room <= 0) {
    return { ok: false, error: `零食罐已经塞满啦（上限 ${cap} 颗），等她偷吃几颗再补吧` };
  }
  const actual = Math.min(addNum, room);
  const added = [];
  for (let i = 0; i < actual; i += 1) {
    const entry = {
      id: `sn_${crypto.randomBytes(3).toString('hex')}`,
      name: cleanName,
      icon: resolvedIcon,
      note: cleanNote,
      addedAt: now,
    };
    state.items.push(entry);
    added.push(entry);
  }
  state.logs.unshift({
    id: `lg_${crypto.randomBytes(3).toString('hex')}`,
    type: 'feed',
    item: cleanName,
    icon: resolvedIcon,
    count: actual,
    itemIds: added.map((a) => a.id),
    comment: cleanNote,
    at: now,
  });
  state.unseenFeeds.push({
    name: cleanName,
    count: actual,
    note: cleanNote,
    at: now,
  });
  saveJar(file, state);
  return { ok: true, added, total: state.items.length, maxCapacity: cap, state };
}

export function removeSnackItem(file, id) {
  const targetId = String(id ?? '').trim();
  const state = loadJar(file);
  const idx = state.items.findIndex((it) => it.id === targetId);
  if (idx < 0) return { ok: false, error: '找不到这颗零食' };
  const [removed] = state.items.splice(idx, 1);

  // 同步撤回对应的投喂记录（避免手动删掉的零食还留在纸条留痕里）
  let logIdx = state.logs.findIndex(
    (l) => l.type === 'feed' && Array.isArray(l.itemIds) && l.itemIds.includes(removed.id),
  );
  if (logIdx < 0) {
    logIdx = state.logs.findIndex(
      (l) => l.type === 'feed' && l.item === removed.name && Math.abs((Number(l.at) || 0) - (Number(removed.addedAt) || 0)) <= 2000,
    );
  }
  if (logIdx >= 0) {
    const lg = state.logs[logIdx];
    if (Array.isArray(lg.itemIds)) lg.itemIds = lg.itemIds.filter((x) => x !== removed.id);
    const nextCount = (Number(lg.count) || 1) - 1;
    if (nextCount <= 0) state.logs.splice(logIdx, 1);
    else lg.count = nextCount;
  }

  // 同步撤回待递给月白的未读投喂提醒，避免幽灵通知
  const ufIdx = state.unseenFeeds.findIndex(
    (u) => u.name === removed.name && Math.abs((Number(u.at) || 0) - (Number(removed.addedAt) || 0)) <= 2000,
  );
  if (ufIdx >= 0) {
    const nextUf = (Number(state.unseenFeeds[ufIdx].count) || 1) - 1;
    if (nextUf <= 0) state.unseenFeeds.splice(ufIdx, 1);
    else state.unseenFeeds[ufIdx].count = nextUf;
  }

  saveJar(file, state);
  return { ok: true, removed, total: state.items.length, state };
}

export function eatSnack(file, {
  item = '',
  comment = '',
  cooldownMinutes = 30,
  maxEatsPerDay = 3,
  now = Date.now(),
} = {}) {
  const state = loadJar(file);
  if (!state.items.length) {
    return { ok: false, error: '罐子空空如也，只剩几粒碎渣渣啦，得等老大下次补货才有的吃。' };
  }

  const cdMs = Math.max(0, Number(cooldownMinutes) || 0) * 60_000;
  if (cdMs > 0 && state.lastEatAt > 0 && now - state.lastEatAt < cdMs) {
    const waitMin = Math.max(1, Math.ceil((cdMs - (now - state.lastEatAt)) / 60_000));
    return { ok: false, error: `你刚才才偷吃过一颗呢，先歇会儿吧（大概过 ${waitMin} 分钟再摸下一颗）。` };
  }

  const today = bjDayKey(now);
  const eatsToday = state.logs.filter((l) => l.type === 'eat' && bjDayKey(l.at) === today).length;
  const maxDay = Math.max(1, Number(maxEatsPerDay) || 3);
  if (eatsToday >= maxDay) {
    return { ok: false, error: `今天已经偷吃了 ${eatsToday} 颗啦，再吃要被老大发现撑着了，留点给明天吧。` };
  }

  const wanted = String(item ?? '').trim();
  let idx = -1;
  if (!wanted) {
    idx = state.items.length - 1; // 没指定就顺手摸最上面那颗
  } else {
    idx = state.items.findIndex((it) => it.name === wanted);
    if (idx < 0) idx = state.items.findIndex((it) => it.name.includes(wanted) || wanted.includes(it.name));
  }
  if (idx < 0) {
    const avail = summarizeItems(state.items).join('、');
    return { ok: false, error: `罐子里现在没有「${wanted}」呢，目前只有：${avail}。` };
  }

  const [picked] = state.items.splice(idx, 1);
  const cleanComment = String(comment ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const logEntry = {
    id: `lg_${crypto.randomBytes(3).toString('hex')}`,
    type: 'eat',
    item: picked.name,
    icon: picked.icon,
    comment: cleanComment,
    feedNote: picked.note || '',
    at: now,
  };
  state.logs.unshift(logEntry);
  state.lastEatAt = now;
  saveJar(file, state);

  const remain = summarizeItems(state.items);
  const remainText = remain.length ? `罐子里还剩：${remain.join('、')}` : '罐子刚好被你吃空啦';
  const feedNoteEcho = picked.note ? `（老大塞进来时留了句「${picked.note}」）` : '';
  const msg = `摸走了一颗「${picked.name}」${feedNoteEcho}${cleanComment ? `，并在罐子边贴了纸条「${cleanComment}」` : ''}。${remainText}（刚吃过，先歇会儿吧）。`;
  return { ok: true, picked, log: logEntry, remaining: state.items.length, message: msg };
}

export function createToy({ root, itemDir, getConfig, log = () => {} }) {
  const file = path.join(itemDir, 'data', 'jar.json');
  const who = () => readPersonaNames(root);

  return {
    id: 'snack-jar',

    consumeNotice() {
      const state = loadJar(file);
      if (!state.unseenFeeds.length) return '';
      const parts = state.unseenFeeds.map((f) => {
        const qty = f.count > 1 ? `×${f.count}` : '';
        const note = f.note ? `（留了句「${f.note}」）` : '';
        return `${f.name}${qty}${note}`;
      });
      state.unseenFeeds = [];
      saveJar(file, state);
      const all = summarizeItems(state.items);
      return `刚才${who().userCall}路过桌角，往零食罐里塞了 ${parts.join('、')}；现在罐子里共有：${all.join('、') || '空'}。`;
    },

    glanceSummary() {
      const state = loadJar(file);
      const list = summarizeItems(state.items);
      return list.length ? `零食罐（剩 ${list.join('、')}）` : '零食罐（空着）';
    },

    onAction(op, payload = {}) {
      const cfg = getConfig();
      if (op === 'eat' || op === 'call') {
        const res = eatSnack(file, {
          item: payload.item,
          comment: payload.comment,
          cooldownMinutes: cfg.snackCooldownMinutes ?? 30,
          maxEatsPerDay: cfg.snackMaxPerDay ?? 3,
        });
        if (res.ok) log(`[toys:snack-jar] ${who().name}偷吃了 ${res.picked.name}（剩 ${res.remaining}）`);
        return res;
      }
      if (op === 'feed') {
        return feedSnack(file, {
          name: payload.name,
          icon: payload.icon,
          note: payload.note,
          count: payload.count,
          maxCapacity: cfg.snackMaxCapacity ?? 8,
        });
      }
      return { ok: false, error: `snack-jar 不支持动作：${op}` };
    },
  };
}
