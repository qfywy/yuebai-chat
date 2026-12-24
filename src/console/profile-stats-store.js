// 「我们的小档案」轻量增量统计存储（profile_stats.json）
//
// 核心约束：
//   1. 按当前角色/预设隔离存储：state/presets/<presetId>/profile_stats.json
//   2. 内存态 O(1) 即时更新 + 2000ms 防抖原子写盘 + 退出前强制刷盘
//   3. 仅在 profile_stats.json 不存在时执行一次冷启动单遍回填（webchat-history + turns.jsonl + notebook.db）
//   4. 日期键与小时提取严格使用本地时间（getFullYear / getMonth / getDate / getHours），绝不使用 toISOString()

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readPersonaMeta } from '../persona-meta.js';

const DEBOUNCE_MS = 2000;
const TURN_FILE_RE = /^turns\.jsonl(\.\d+)?$/;

// key = `${root}::${presetId}` -> { filePath, stats, flushTimer, isDirty }
const cacheMap = new Map();
let exitHookRegistered = false;

/** 本地时区 YYYY-MM-DD（严禁使用 toISOString()）。 */
export function formatLocalDateKey(ts = Date.now()) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isValidDateKey(str) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(str ?? '').trim());
}

function parseTimestamp(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(v);
  if (Number.isFinite(n) && n > 1e11) return n;
  const parsed = Date.parse(String(v ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function createEmptyStats(firstMetDate = null) {
  return {
    version: 1,
    firstMetDate: isValidDateKey(firstMetDate) ? firstMetDate : null,
    totalMessages: 0,
    totalJournals: 0,
    hourly: new Array(24).fill(0),
    daily: {},
  };
}

function sanitizePresetId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'default';
  // 保留中文、字母、数字、短横线、下划线，其余替换为 _
  const cleaned = s.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return cleaned || 'default';
}

export function resolvePresetId(root) {
  try {
    const meta = readPersonaMeta(root);
    if (meta?.card) {
      const base = path.basename(meta.card, path.extname(meta.card)).trim();
      if (base) return sanitizePresetId(base);
    }
    if (meta?.name) return sanitizePresetId(meta.name);
  } catch { /* ignore */ }
  return 'default';
}

export function getStatsFilePath(root, presetId = resolvePresetId(root)) {
  return path.join(root, 'state', 'presets', presetId, 'profile_stats.json');
}

function atomicWriteJsonSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function normalizeStats(raw) {
  if (!raw || typeof raw !== 'object') return createEmptyStats();
  const hourly = new Array(24).fill(0);
  if (Array.isArray(raw.hourly)) {
    for (let i = 0; i < 24; i += 1) {
      const n = Number(raw.hourly[i]);
      hourly[i] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
  }
  const daily = {};
  if (raw.daily && typeof raw.daily === 'object') {
    for (const [k, v] of Object.entries(raw.daily)) {
      if (!isValidDateKey(k) || !Array.isArray(v)) continue;
      const m = Math.max(0, Math.floor(Number(v[0]) || 0));
      const j = Math.max(0, Math.floor(Number(v[1]) || 0));
      if (m > 0 || j > 0) daily[k] = [m, j];
    }
  }
  return {
    version: 1,
    firstMetDate: isValidDateKey(raw.firstMetDate) ? raw.firstMetDate : null,
    totalMessages: Math.max(0, Math.floor(Number(raw.totalMessages) || 0)),
    totalJournals: Math.max(0, Math.floor(Number(raw.totalJournals) || 0)),
    hourly,
    daily,
  };
}

function registerExitHooks() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  const flushAll = () => {
    for (const entry of cacheMap.values()) {
      flushEntrySync(entry);
    }
  };
  process.on('beforeExit', flushAll);
  process.on('exit', flushAll);
}

function flushEntrySync(entry) {
  if (!entry || !entry.isDirty || !entry.stats) return false;
  entry.isDirty = false;
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  try {
    atomicWriteJsonSync(entry.filePath, entry.stats);
    return true;
  } catch {
    entry.isDirty = true;
    return false;
  }
}

function scheduleFlush(entry) {
  if (!entry) return;
  entry.isDirty = true;
  if (entry.flushTimer) clearTimeout(entry.flushTimer);
  entry.flushTimer = setTimeout(() => {
    flushEntrySync(entry);
  }, DEBOUNCE_MS);
  if (typeof entry.flushTimer.unref === 'function') {
    entry.flushTimer.unref();
  }
}

function addMessageToStats(stats, timestamp) {
  const ts = parseTimestamp(timestamp);
  if (!ts) return;
  const dateKey = formatLocalDateKey(ts);
  if (!dateKey) return;
  const hour = new Date(ts).getHours();

  if (!stats.firstMetDate || dateKey < stats.firstMetDate) {
    stats.firstMetDate = dateKey;
  }
  stats.totalMessages += 1;
  if (hour >= 0 && hour < 24) {
    stats.hourly[hour] = (stats.hourly[hour] || 0) + 1;
  }
  if (!stats.daily[dateKey]) {
    stats.daily[dateKey] = [0, 0];
  }
  stats.daily[dateKey][0] += 1;
}

function addJournalToStats(stats, dateKey, delta = 1) {
  if (!isValidDateKey(dateKey)) return;
  const d = Number(delta) || 0;
  if (d === 0) return;

  stats.totalJournals = Math.max(0, stats.totalJournals + d);
  if (!stats.daily[dateKey]) {
    stats.daily[dateKey] = [0, 0];
  }
  stats.daily[dateKey][1] = Math.max(0, stats.daily[dateKey][1] + d);

  if (stats.daily[dateKey][0] === 0 && stats.daily[dateKey][1] === 0) {
    delete stats.daily[dateKey];
  }
}

function listTurnFiles(root) {
  const stateDir = path.join(root, 'state');
  let names = [];
  try {
    names = fs.readdirSync(stateDir).filter((n) => TURN_FILE_RE.test(n));
  } catch {
    return [];
  }
  names.sort((a, b) => {
    if (a === 'turns.jsonl') return 1;
    if (b === 'turns.jsonl') return -1;
    const ta = Number(a.split('.').pop()) || 0;
    const tb = Number(b.split('.').pop()) || 0;
    return ta - tb;
  });
  return names.map((name) => path.join(stateDir, name));
}

function isPrimaryPrivateTurn(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.kind && rec.kind !== 'private') return false;
  const key = String(rec.key ?? '');
  if (!key) return true;
  if (key.includes(':group:') || key.includes('friend:')) return false;
  return true;
}

async function backfillFromDisk(root, configuredFirstMeet = null, log = null) {
  const stats = createEmptyStats(configuredFirstMeet);

  // 1) webchat-history.jsonl（主私聊实时消息，排除群聊与好友）
  const wcFile = path.join(root, 'state', 'webchat-history.jsonl');
  let minWebchatAt = Infinity;
  if (fs.existsSync(wcFile)) {
    try {
      const raw = fs.readFileSync(wcFile, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== '{') continue;
        let rec;
        try { rec = JSON.parse(trimmed); } catch { continue; }
        if (rec.room || rec.contactId) continue;
        if (rec.role !== 'user' && rec.role !== 'agent') continue;
        const at = parseTimestamp(rec.at);
        if (!at) continue;
        if (at < minWebchatAt) minWebchatAt = at;
        addMessageToStats(stats, at);
      }
    } catch { /* ignore */ }
  }

  // 2) turns.jsonl（补齐早于 webchat-history 覆盖窗口的长期历史，避免重叠双算）
  const turnFiles = listTurnFiles(root);
  for (const full of turnFiles) {
    try {
      const raw = fs.readFileSync(full, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== '{') continue;
        let rec;
        try { rec = JSON.parse(trimmed); } catch { continue; }
        if (!isPrimaryPrivateTurn(rec)) continue;
        const at = parseTimestamp(rec.at);
        if (!at) continue;
        if (Number.isFinite(minWebchatAt) && at >= minWebchatAt - 5000) {
          const turnKey = String(rec.key ?? '');
          // 仅跳过 webchat 渠道的重复轮次，保留 onebot11 / QQ 等其他私聊渠道的记录
          if (!turnKey || turnKey.startsWith('webchat:')) continue;
        }

        const isSystemProactive = rec.wakeReason === 'proactive' && Number(rec.inCount ?? 0) === 0;
        const hasUser = !isSystemProactive && String(rec.in ?? '').trim().length > 0;
        const hasAgent = String(rec.out ?? '').trim().length > 0;
        if (hasUser) addMessageToStats(stats, at);
        if (hasAgent) addMessageToStats(stats, at);
      }
    } catch { /* ignore */ }
  }

  // 3) plugins/fish-notebook/data/notebook.db（已写手账篇数，只读）
  const dbLibPath = path.join(root, 'plugins', 'fish-notebook', 'lib', 'db.mjs');
  const dbFilePath = path.join(root, 'plugins', 'fish-notebook', 'data', 'notebook.db');
  if (fs.existsSync(dbLibPath) && fs.existsSync(dbFilePath)) {
    let store = null;
    try {
      const lib = await import(pathToFileURL(dbLibPath).href);
      store = lib.openNotebookDb(dbFilePath, { readonly: true });
      const entries = store.listWrittenEntries({ limit: 5000 });
      for (const e of entries) {
        const dk = String(e?.bizDate ?? '').trim();
        if (isValidDateKey(dk)) {
          addJournalToStats(stats, dk, 1);
        }
      }
    } catch { /* ignore */ } finally {
      try { store?.close?.(); } catch { /* ignore */ }
    }
  }

  // 若配置里指定了合法的初见日期，以配置为准
  if (isValidDateKey(configuredFirstMeet)) {
    stats.firstMetDate = configuredFirstMeet;
  }

  log?.(`[profile-stats] 首次回填完成：${stats.totalMessages} 句对话，${stats.totalJournals} 篇手账，初见 ${stats.firstMetDate || '未定'}`);
  return stats;
}

function getCacheEntry(root, presetId) {
  const key = `${path.resolve(root)}::${presetId}`;
  return { key, existing: cacheMap.get(key) ?? null };
}

/**
 * 读取统计缓存；文件不存在时执行一次冷启动回填并原子落盘。
 */
export async function getOrLoadStats(root, { configuredFirstMeet = null, log = null } = {}) {
  registerExitHooks();
  const presetId = resolvePresetId(root);
  const { key, existing } = getCacheEntry(root, presetId);
  if (existing?.stats) {
    return { presetId, stats: existing.stats, backfilled: false };
  }

  const filePath = getStatsFilePath(root, presetId);
  let stats = null;
  let backfilled = false;

  if (fs.existsSync(filePath)) {
    try {
      let text = fs.readFileSync(filePath, 'utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      stats = normalizeStats(JSON.parse(text));
    } catch {
      stats = null;
    }
  }

  if (!stats) {
    stats = await backfillFromDisk(root, configuredFirstMeet, log);
    backfilled = true;
    atomicWriteJsonSync(filePath, stats);
  }

  const entry = { filePath, stats, flushTimer: null, isDirty: false };
  cacheMap.set(key, entry);
  return { presetId, stats: entry.stats, backfilled };
}

/** 发送或收到一条新消息时调用（O(1) 内存更新 + 防抖落盘）。 */
export async function recordMessage(root, timestamp = Date.now(), opts = {}) {
  await getOrLoadStats(root, opts);
  const presetId = resolvePresetId(root);
  const { existing } = getCacheEntry(root, presetId);
  if (!existing) return null;
  addMessageToStats(existing.stats, timestamp);
  scheduleFlush(existing);
  return existing.stats;
}

/** 新增或删除一篇手账时调用（delta: +1 或 -1）。 */
export async function recordJournal(root, dateKey, delta = 1, opts = {}) {
  await getOrLoadStats(root, opts);
  const presetId = resolvePresetId(root);
  const { existing } = getCacheEntry(root, presetId);
  if (!existing) return null;
  addJournalToStats(existing.stats, dateKey, delta);
  scheduleFlush(existing);
  return existing.stats;
}

/** 立即刷盘所有脏缓存。 */
export function flushStatsNow() {
  for (const entry of cacheMap.values()) {
    flushEntrySync(entry);
  }
}

/** 显式手动重建：仅在用户/运维主动触发时重扫本地历史并原子覆盖 profile_stats.json。 */
export async function rebuildStats(root, { configuredFirstMeet = null, log = null } = {}) {
  registerExitHooks();
  const presetId = resolvePresetId(root);
  const { key, existing } = getCacheEntry(root, presetId);
  if (existing?.flushTimer) {
    clearTimeout(existing.flushTimer);
    existing.flushTimer = null;
  }
  const filePath = getStatsFilePath(root, presetId);
  const stats = await backfillFromDisk(root, configuredFirstMeet, log);
  atomicWriteJsonSync(filePath, stats);
  cacheMap.set(key, { filePath, stats, flushTimer: null, isDirty: false });
  return { presetId, stats, rebuilt: true };
}

/** 按指定日期校准手账篇数（避免重写同一天手账时重复 +1）。 */
export async function setJournalCountForDate(root, dateKey, count, opts = {}) {
  if (!isValidDateKey(dateKey)) return null;
  await getOrLoadStats(root, opts);
  const presetId = resolvePresetId(root);
  const { existing } = getCacheEntry(root, presetId);
  if (!existing) return null;
  const next = Math.max(0, Math.floor(Number(count) || 0));
  const cur = Array.isArray(existing.stats.daily[dateKey]) ? Math.max(0, Number(existing.stats.daily[dateKey][1]) || 0) : 0;
  if (next === cur) return existing.stats;
  addJournalToStats(existing.stats, dateKey, next - cur);
  scheduleFlush(existing);
  return existing.stats;
}
