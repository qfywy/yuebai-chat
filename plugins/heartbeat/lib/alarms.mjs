// 自定闹钟的纯逻辑与持久化存储（插件自包含：data/alarms.json）。
// 所有时间计算严格按北京时间（UTC+8），不依赖本机系统时区。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULTS = Object.freeze({
  dndEnabled: true,
  dndStart: '01:30',
  dndEnd: '08:00',
  maxPending: 3,
  minAfterMinutes: 5,
  maxAfterHours: 72,
  expireMinutes: 120,
  avoidPeak: false, // 默认关 = 高峰期照常响
});

const DEFAULT_PEAK_WINDOWS = [[9, 12], [14, 18]];
const DEFAULT_PEAK_WEEKDAYS = [1, 2, 3, 4, 5];
const BJ_OFFSET_MS = 8 * 3600_000;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function readHeartbeatConfig(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(String(root), 'config.json'), 'utf8'));
    const raw = cfg?.plugins?.heartbeat;
    const params = { ...DEFAULTS };
    if (raw && typeof raw === 'object') {
      if (raw.dndEnabled !== undefined) params.dndEnabled = raw.dndEnabled === true || Number(raw.dndEnabled) === 1;
      if (raw.avoidPeak !== undefined) params.avoidPeak = raw.avoidPeak === true || Number(raw.avoidPeak) === 1;
      if (typeof raw.dndStart === 'string' && HHMM_RE.test(raw.dndStart.trim())) params.dndStart = padHHMM(raw.dndStart.trim());
      if (typeof raw.dndEnd === 'string' && HHMM_RE.test(raw.dndEnd.trim())) params.dndEnd = padHHMM(raw.dndEnd.trim());
      for (const k of ['maxPending', 'minAfterMinutes', 'maxAfterHours', 'expireMinutes']) {
        const n = Number(raw[k]);
        if (Number.isFinite(n) && n >= 0) params[k] = Math.round(n);
      }
    }
    params.maxPending = Math.max(1, Math.min(20, params.maxPending));
    params.minAfterMinutes = Math.max(1, Math.min(120, params.minAfterMinutes));
    params.maxAfterHours = Math.max(1, Math.min(168, params.maxAfterHours));
    params.expireMinutes = Math.max(1, Math.min(720, params.expireMinutes));
    return { params, pricing: cfg?.pricing ?? null };
  } catch {
    return { params: { ...DEFAULTS }, pricing: null };
  }
}

export function padHHMM(s) {
  const m = String(s ?? '').trim().match(HHMM_RE);
  if (!m) return '';
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}

function hhmmToMin(s) {
  const m = String(s ?? '').trim().match(HHMM_RE);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 北京时间各字段。 */
export function bjParts(ms = Date.now()) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(), // 0=周日 .. 6=周六
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function formatBjClock(ms) {
  const p = bjParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.month}月${p.day}日 ${pad(p.hour)}:${pad(p.minute)}（${WEEKDAY_ZH[p.weekday]}）`;
}

export function formatBjShort(ms) {
  const p = bjParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

export function formatDurationZh(ms) {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 1) return '不到 1 分钟';
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  if (h < 24) return rem ? `${h} 小时 ${rem} 分钟` : `${h} 小时`;
  const days = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${days} 天 ${rh} 小时` : `${days} 天`;
}

/** 判断某时刻（北京时间）是否落在勿扰时段内；支持跨午夜（如 01:30–08:00）与同日（如 13:00–14:30）。 */
export function isInDnd(ms, params = DEFAULTS) {
  if (!params?.dndEnabled) return false;
  const start = hhmmToMin(params.dndStart);
  const end = hhmmToMin(params.dndEnd);
  if (start === null || end === null || start === end) return false;
  const p = bjParts(ms);
  const cur = p.hour * 60 + p.minute;
  if (start < end) return cur >= start && cur < end;
  // 跨午夜：如 23:30 ~ 08:00
  return cur >= start || cur < end;
}

export function isPeakHour(ms = Date.now(), pricing = null) {
  const p = bjParts(ms);
  const weekdays = Array.isArray(pricing?.peakWeekdays) ? pricing.peakWeekdays : DEFAULT_PEAK_WEEKDAYS;
  if (!weekdays.includes(p.weekday)) return false;
  const windows = Array.isArray(pricing?.peakWindows) ? pricing.peakWindows : DEFAULT_PEAK_WINDOWS;
  return windows.some(([s, e]) => p.hour >= Number(s) && p.hour < Number(e));
}

/**
 * 解析目标时刻（北京时间）：
 *   - afterMinutes: 相对分钟数
 *   - at: "22:30" | "12-20 09:00" | "2026-12-20 09:00" | ISO
 * 若只给了 HH:mm 且今天此刻已过（<= now + 30s），自动顺延到明天。
 */
export function parseFireAt({ afterMinutes, at, now = Date.now() } = {}) {
  const base = Number(now) || Date.now();
  if (afterMinutes !== undefined && afterMinutes !== null && String(afterMinutes).trim() !== '') {
    const mins = Number(afterMinutes);
    if (!Number.isFinite(mins) || mins <= 0) {
      return { ok: false, error: 'afterMinutes 必须是大于 0 的数字（分钟）' };
    }
    return { ok: true, fireAt: Math.round(base + mins * 60_000) };
  }

  const raw = String(at ?? '').trim();
  if (!raw) return { ok: false, error: '请提供 afterMinutes（多少分钟后）或 at（北京时间，如 22:30）' };

  const cur = bjParts(base);
  const pad = (n) => String(n).padStart(2, '0');

  // 1. 纯 HH:mm 或 HH:mm:ss
  const hm = raw.match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
  if (hm) {
    const iso = `${cur.year}-${pad(cur.month)}-${pad(cur.day)}T${pad(Number(hm[1]))}:${hm[2]}:${hm[3] ?? '00'}+08:00`;
    let ms = Date.parse(iso);
    if (ms <= base + 30_000) ms += 86_400_000; // 今天已过则顺延到明天
    return { ok: true, fireAt: ms };
  }

  // 2. MM-DD HH:mm 或 YYYY-MM-DD HH:mm（支持 / 或 -，空格或 T）
  const full = raw.match(/^(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})[\sT]+([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
  if (full) {
    const year = full[1] ? Number(full[1]) : cur.year;
    const mm = pad(Number(full[2]));
    const dd = pad(Number(full[3]));
    const hh = pad(Number(full[4]));
    const mi = full[5];
    const ss = full[6] ?? '00';
    let ms = Date.parse(`${year}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`);
    if (!Number.isFinite(ms)) return { ok: false, error: `时间格式无效：${raw}` };
    // 没写年份且算出来比现在早超过 1 天，按明年处理（如 12-31 定 01-01）
    if (!full[1] && ms < base - 86_400_000) {
      ms = Date.parse(`${year + 1}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`);
    }
    return { ok: true, fireAt: ms };
  }

  // 3. 标准 ISO 字符串兜底
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return { ok: true, fireAt: parsed };
  return { ok: false, error: `看不懂的时间格式：「${raw}」（支持如 "22:30"、"12-20 09:00" 或 afterMinutes）` };
}

export function loadAlarmsFile(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    return {
      version: 1,
      alarms: Array.isArray(data?.alarms) ? data.alarms : [],
      missedNotices: Array.isArray(data?.missedNotices) ? data.missedNotices : [],
    };
  } catch {
    return { version: 1, alarms: [], missedNotices: [] };
  }
}

const MISSED_TTL_MS = 24 * 3600_000;

export function saveAlarmsFile(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = Date.now();
  // 保留全部待响 + 最近 20 条历史，防文件无限增长
  const list = Array.isArray(store?.alarms) ? store.alarms : [];
  const pending = list.filter((a) => a && a.status === 'pending').sort((a, b) => a.fireAt - b.fireAt);
  const history = list
    .filter((a) => a && a.status !== 'pending')
    .sort((a, b) => (b.doneAt || b.fireAt || 0) - (a.doneAt || a.fireAt || 0))
    .slice(0, 20);
  const missedNotices = (Array.isArray(store?.missedNotices) ? store.missedNotices : [])
    .filter((n) => n && now - (Number(n.expiredAt) || 0) <= MISSED_TTL_MS)
    .slice(-5);
  const out = { version: 1, alarms: [...pending, ...history], missedNotices };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return out;
}

export function pushMissedNotice(store, alarm, now = Date.now()) {
  if (!store || !alarm) return;
  if (!Array.isArray(store.missedNotices)) store.missedNotices = [];
  if (store.missedNotices.some((n) => n?.id === alarm.id)) return;
  store.missedNotices.push({
    id: alarm.id,
    key: String(alarm.key || ''),
    fireAt: Number(alarm.fireAt) || now,
    note: String(alarm.note || ''),
    source: alarm.source === 'user' ? 'user' : 'model',
    expiredAt: now,
  });
}

export function consumeMissedNotices({ file, key = '', now = Date.now() } = {}) {
  const store = loadAlarmsFile(file);
  const all = Array.isArray(store.missedNotices) ? store.missedNotices : [];
  if (!all.length) return [];
  const matched = [];
  const kept = [];
  for (const n of all) {
    if (!n || now - (Number(n.expiredAt) || 0) > MISSED_TTL_MS) continue;
    const sameKey = !n.key || !key || n.key === key;
    if (sameKey) matched.push(n);
    else kept.push(n);
  }
  if (!matched.length && kept.length === all.length) return [];
  store.missedNotices = kept;
  saveAlarmsFile(file, store);
  return matched;
}

export function addAlarm({
  file,
  key,
  afterMinutes,
  at,
  note = '',
  source = 'model', // 'model' | 'user'
  params = DEFAULTS,
  now = Date.now(),
} = {}) {
  if (!key) return { ok: false, error: '找不到私聊会话目标（先和她聊一句再定闹钟）' };
  const parsed = parseFireAt({ afterMinutes, at, now });
  if (!parsed.ok) return parsed;

  const fireAt = parsed.fireAt;
  const deltaMs = fireAt - now;
  const minMs = (source === 'user' ? 1 : params.minAfterMinutes) * 60_000;
  const maxMs = params.maxAfterHours * 3600_000;

  if (deltaMs < minMs - 5_000) {
    return { ok: false, error: `间隔太短了，至少要在 ${source === 'user' ? 1 : params.minAfterMinutes} 分钟以后` };
  }
  if (deltaMs > maxMs + 60_000) {
    return { ok: false, error: `时间太远了，最多只能定 ${params.maxAfterHours} 小时以内的闹钟` };
  }

  // 月白自己定闹钟时遵守勿扰时段，温和提示她换时间；用户自己在控制台手动定则放行。
  if (source === 'model' && isInDnd(fireAt, params)) {
    return {
      ok: false,
      error: `${formatBjShort(fireAt)} 落在勿扰时段（${params.dndStart}–${params.dndEnd}）里，他这会儿可能在休息，换个时间吧（比如 ${params.dndEnd} 之后）。`,
    };
  }

  const store = loadAlarmsFile(file);
  const pending = store.alarms.filter((a) => a.status === 'pending' && a.key === key);
  if (pending.length >= params.maxPending) {
    const listText = pending.map((a) => `${a.id}(${formatBjShort(a.fireAt)} ${a.note || '无备注'})`).join('、');
    return {
      ok: false,
      error: `当前已经挂了 ${pending.length} 个闹钟（上限 ${params.maxPending} 个）：${listText}。可以先 cancel 掉不需要的再定。`,
    };
  }

  const cleanNote = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const alarm = {
    id: `a_${crypto.randomBytes(3).toString('hex')}`,
    key,
    fireAt,
    note: cleanNote,
    source,
    status: 'pending',
    createdAt: now,
    retries: 0,
  };
  store.alarms.push(alarm);
  saveAlarmsFile(file, store);
  return {
    ok: true,
    alarm,
    message: `定好了（${alarm.id}）：北京时间 ${formatBjClock(fireAt)}（约 ${formatDurationZh(deltaMs)} 后）叫醒你${cleanNote ? `，便条：「${cleanNote}」` : ''}。`,
  };
}

export function listAlarms({ file, key = '' } = {}) {
  const store = loadAlarmsFile(file);
  const pending = store.alarms
    .filter((a) => a.status === 'pending' && (!key || a.key === key))
    .sort((a, b) => a.fireAt - b.fireAt);
  const history = store.alarms
    .filter((a) => a.status !== 'pending' && (!key || a.key === key))
    .sort((a, b) => (b.doneAt || b.fireAt || 0) - (a.doneAt || a.fireAt || 0));
  return { pending, history };
}

export function cancelAlarm({ file, id, key = '', now = Date.now() } = {}) {
  const targetId = String(id ?? '').trim();
  if (!targetId) return { ok: false, error: '请提供要取消的闹钟 id' };
  const store = loadAlarmsFile(file);
  const found = store.alarms.find((a) => a.id === targetId && a.status === 'pending' && (!key || a.key === key));
  if (!found) return { ok: false, error: `没找到待响的闹钟：${targetId}` };
  found.status = 'cancelled';
  found.doneAt = now;
  saveAlarmsFile(file, store);
  return { ok: true, alarm: found, message: `已取消闹钟 ${found.id}（原定 ${formatBjShort(found.fireAt)}）。` };
}

export function buildAlarmWakePrompt({ alarm, now = Date.now(), lastSpeakAt = 0, remainingPending = [] } = {}) {
  const lines = [];
  const clock = formatBjClock(now);
  const gap = lastSpeakAt > 0 ? now - lastSpeakAt : 0;
  if (gap > 0 && gap < 5 * 60_000) {
    lines.push(`现在是 ${clock}（你们刚才几分钟内刚说过话）。`);
  } else if (gap >= 5 * 60_000) {
    lines.push(`现在是 ${clock}，距上次说话过了 ${formatDurationZh(gap)}。`);
  } else {
    lines.push(`现在是 ${clock}。`);
  }

  const lateMs = Math.max(0, now - Number(alarm.fireAt || now));
  const lateMin = Math.round(lateMs / 60_000);
  const lateHint = lateMin >= 3 ? `（因电脑关机/重启或占线晚了约 ${formatDurationZh(lateMs)}）` : '';
  const who = alarm.source === 'user' ? '他之前帮你定了个闹钟' : '你之前给自己定了个闹钟';
  lines.push(`${who}${lateHint}${alarm.note ? `，留的便条是：「${alarm.note}」` : '。'}`);

  const left = Array.isArray(remainingPending) ? remainingPending : [];
  if (left.length > 0) {
    const preview = left.slice(0, 3).map((a) => `${formatBjShort(a.fireAt)}${a.note ? `「${a.note}」` : ''}`).join('、');
    lines.push(`（到点叫醒你了：想聊就调 send，也可以先做手头的事或什么都不发。后面还挂着闹钟：${preview}；忙完不想发消息直接回「。」结束。）`);
  } else {
    lines.push('（到点叫醒你了：想聊就调 send，也可以先做手头的事或什么都不发。你当前已经没有后续闹钟了——如果想隔一阵再自己醒来看看、晚点写手账或明早冒个泡，可以顺手用 alarm 给自己定下一个；若他很久没说话别定太密，隔一两小时或改晚点/明天即可。不想定也没关系，忙完直接回「。」结束。）');
  }
  return lines.join('\n');
}
