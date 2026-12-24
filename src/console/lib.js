// 控制台侧的公共读取。原则：只读，不改桥的任何运行期状态。
// 桥是活的，控制台是「另一双眼睛 + 另一双手」—— 眼睛只读文件，手只通过
// config.json 和进程启停两条既定通道动它。

import fs from 'node:fs';
import path from 'node:path';
import { beijingParts, formatMoney, formatTokens, priceUsage, resolvePriceTable } from '../core/usage.js';

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function readBodyText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** 读账本。坏行跳过 —— 一行半截不该让整份读不出。 */
export function readTurns(file) {
  const text = readBodyText(file);
  if (!text) return [];
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* 跳过 */
    }
  }
  return rows;
}

/** 进程是否还活着。EPERM 说明进程在但没权限碰，那也算活着。 */
export function isAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** guard pid：state/guard.pid。文件在但进程死了 = 陈旧文件，也算没跑。 */
export function guardStatus(root) {
  const file = path.join(root, 'state', 'guard.pid');
  const pid = Number(readBodyText(file)?.trim());
  if (!pid) return { running: false, pid: null, stale: false };
  const alive = isAlive(pid);
  return { running: alive, pid, stale: !alive };
}

/** 钱每次现算，不信任落盘 cost —— 与 cost.js 同一条铁律。 */
export function costOf(rec, table, nowMs = Date.now()) {
  if (rec.usage) {
    const at = Date.parse(rec.at);
    const { cost } = priceUsage(rec.usage, rec.model ?? '', Number.isFinite(at) ? at : nowMs, table);
    return cost.total;
  }
  return Number(rec.cost) || 0;
}

const emptyBucket = () => ({ turns: 0, billed: 0, silent: 0, failed: 0, input: 0, output: 0, tokens: 0, cost: 0, ms: 0 });

function addTo(acc, rec, table) {
  acc.turns += 1;
  if (rec.silent) acc.silent += 1;
  if (rec.error) acc.failed += 1;
  const b = rec.usage ?? {};
  const input = Number(rec.inTokens) || (b.cacheMiss ?? 0) + (b.cacheHit ?? 0) + (b.cacheWrite ?? 0);
  acc.input += input;
  acc.output += Number(b.output) || 0;
  acc.tokens += Number(rec.tokens) || 0;
  acc.cost += costOf(rec, table);
  acc.ms += Number(rec.ms) || 0;
  if ((Number(rec.tokens) || 0) > 0) acc.billed += 1;
  return acc;
}

/**
 * 汇总。三个口径：
 *   today  = 「账本里最晚的那天」（不是系统今天 —— 桥停了两天再打开，看系统今天会是一张空表）
 *   last7  = 最近 7×24 小时
 *   total  = 全量
 * 另外给按天、按会话两张表。
 */
export function summarize(rows, table, { nowMs = Date.now(), keyLimit = 20 } = {}) {
  const total = emptyBucket();
  const last7 = emptyBucket();
  const todayCalendar = emptyBucket();
  const thisMonth = emptyBucket();
  const byDate = new Map();
  const byKey = new Map();
  const nowDate = beijingParts(nowMs).date;
  const nowMonth = nowDate.slice(0, 7);

  for (const rec of rows) {
    const at = Date.parse(rec.at);
    const date = Number.isFinite(at) ? beijingParts(at).date : '?';
    addTo(total, rec, table);
    if (!byDate.has(date)) byDate.set(date, emptyBucket());
    addTo(byDate.get(date), rec, table);
    const key = String(rec.key ?? '?');
    if (!byKey.has(key)) byKey.set(key, emptyBucket());
    addTo(byKey.get(key), rec, table);
    if (Number.isFinite(at) && nowMs - at <= 7 * 86400000) addTo(last7, rec, table);
    if (date === nowDate) addTo(todayCalendar, rec, table);
    if (date.startsWith(nowMonth)) addTo(thisMonth, rec, table);
  }

  const dates = [...byDate.keys()].sort();
  const latestDate = dates[dates.length - 1] ?? '';
  const today = byDate.get(latestDate) ?? emptyBucket();

  return {
    today: { date: latestDate, ...today },
    todayCalendar: { date: nowDate, ...todayCalendar },
    thisMonth: { month: nowMonth, ...thisMonth },
    last7,
    total,
    byDate: dates.slice(-30).reverse().map((d) => ({ date: d, ...byDate.get(d) })),
    byKey: [...byKey.entries()]
      .map(([key, b]) => ({ key, ...b }))
      .sort((a, b) => b.cost - a.cost)
      .slice(0, keyLimit),
    avg: {
      costPerTurn: total.turns ? total.cost / total.turns : 0,
      msPerTurn: total.turns ? total.ms / total.turns : 0,
      inputPerTurn: total.turns ? total.input / total.turns : 0,
    },
  };
}

export function priceTableOf(cfg) {
  return resolvePriceTable(cfg?.pricing);
}

export const money = formatMoney;
export const tokens = formatTokens;
