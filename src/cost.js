// 用量与花费汇总：只读 state/turns.jsonl，不碰任何运行时状态。
//
//   node src/cost.js        今日 + 近 7 天 + 累计
//   node src/cost.js 30     只看近 30 天
//
// 一条铁律：钱**每次现算**，不信任落盘里的 `cost`。
// 落盘只信 `usage` 那五个桶 —— 这样改了价目表、换了模型名，历史账能整条重算；
// 而 `cost` 只作为「这一轮没抓到桶」时的兜底。

import fs from 'node:fs';
import path from 'node:path';
import {
  beijingParts, formatMoney, formatTokens, priceUsage, resolvePriceTable,
} from './core/usage.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readRows(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch {
    return { rows: [], missing: true };
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 半截行跳过，不因为一行坏账整份读不出 */ }
  }
  return { rows, missing: false };
}

const config = readJson(path.join(PROJECT_ROOT, 'config.json')) ?? {};
const logFile = path.resolve(PROJECT_ROOT, String(config.behavior?.turnLog ?? 'state/turns.jsonl'));
const table = resolvePriceTable(config.pricing);
const { rows, missing } = readRows(logFile);

if (missing) {
  console.log(`没有找到 ${logFile} —— 还没跑过一轮，或者 behavior.turnLog 指到了别处。`);
  process.exit(0);
}
if (!rows.length) {
  console.log(`账本是空的：${logFile}`);
  process.exit(0);
}

const days = Math.max(0, Number(process.argv[2]) || 0);
const nowMs = Date.now();

/** 一条记录的钱：优先用桶现算，没桶才信任落盘值。 */
function costOf(rec) {
  if (rec.usage) {
    const at = Date.parse(rec.at);
    const { cost } = priceUsage(rec.usage, rec.model ?? '', Number.isFinite(at) ? at : nowMs, table);
    return cost.total;
  }
  return Number(rec.cost) || 0;
}

function bucketOf(rec) {
  const b = rec.usage ?? {};
  return {
    input: Number(rec.inTokens) || ((b.cacheMiss ?? 0) + (b.cacheHit ?? 0) + (b.cacheWrite ?? 0)),
    output: Number(b.output) || 0,
    total: Number(rec.tokens) || 0,
  };
}

const empty = () => ({ turns: 0, billed: 0, silent: 0, failed: 0, input: 0, output: 0, tokens: 0, cost: 0, ms: 0 });

function add(acc, rec) {
  acc.turns += 1;
  if (rec.silent) acc.silent += 1;
  if (rec.error) acc.failed += 1;
  const b = bucketOf(rec);
  acc.input += b.input;
  acc.output += b.output;
  acc.tokens += b.total;
  acc.cost += costOf(rec);
  acc.ms += Number(rec.ms) || 0;
  if (b.total > 0) acc.billed += 1;
  return acc;
}

const byDate = new Map();
const byKey = new Map();
const all = empty();
let last7 = empty();

for (const rec of rows) {
  const at = Date.parse(rec.at);
  const date = Number.isFinite(at) ? beijingParts(at).date : '?';
  if (days > 0 && Number.isFinite(at) && nowMs - at > days * 86400000) continue;

  add(all, rec);
  if (!byDate.has(date)) byDate.set(date, empty());
  add(byDate.get(date), rec);
  const key = String(rec.key ?? '?');
  if (!byKey.has(key)) byKey.set(key, empty());
  add(byKey.get(key), rec);

  if (Number.isFinite(at) && nowMs - at <= 7 * 86400000) add(last7, rec);
}

const two = (n) => String(n).padStart(2, ' ');
const fixed = (s, w) => String(s).padEnd(w, ' ');
const line = (label, b) => `  ${fixed(label, 8)} ${two(b.turns)} 轮   `
  + `输入 ${formatTokens(b.input).padStart(7)}  输出 ${formatTokens(b.output).padStart(6)}  `
  + `${formatMoney(b.cost, table.symbol).padStart(9)}`
  + (b.silent ? `  沉默 ${b.silent}` : '')
  + (b.failed ? `  失败 ${b.failed}` : '');

// 「最近一天」= 账本里最晚的那天，而不是系统时间的今天 ——
// 桥没跑、或者机器时钟跑偏时，按系统时间算会得到一张空表，人会以为数据丢了。
const dateKeys = [...byDate.keys()].sort();
const lastDate = dateKeys[dateKeys.length - 1] ?? '';
const latest = byDate.get(lastDate) ?? empty();

console.log('');
console.log(`用量汇总  ${table.currency} / 百万 token${table.peakMultiplier > 1 ? `，峰时 ×${table.peakMultiplier}` : ''}`);
console.log('─'.repeat(64));
console.log(line('最近一天', latest));
if (!days) console.log(line('近 7 天', last7));
console.log(line('合计', all));
console.log('');

if (!latest.billed && all.billed === 0) {
  console.log('提示：账本里一条 usage 都没有 —— agent 没报用量（echo 就是这种），或者这一版还没抓上。');
  console.log('');
}

const dates = [...byDate.keys()].sort().reverse();
const showDays = days > 0 ? Math.min(dates.length, days) : Math.min(dates.length, 14);
if (showDays > 1) {
  console.log(`按天（最近 ${showDays} 天）`);
  console.log('─'.repeat(64));
  for (const date of dates.slice(0, showDays)) {
    const b = byDate.get(date);
    console.log(`  ${date}  ${two(b.turns)} 轮   ${formatTokens(b.tokens).padStart(7)} token  ${formatMoney(b.cost, table.symbol).padStart(9)}`);
  }
  console.log('');
}

console.log('按会话');
console.log('─'.repeat(64));
const keys = [...byKey.entries()].sort((a, b) => b[1].cost - a[1].cost);
for (const [key, b] of keys.slice(0, 12)) {
  console.log(`  ${fixed(key, 30)} ${two(b.turns)} 轮   ${formatTokens(b.tokens).padStart(7)} token  ${formatMoney(b.cost, table.symbol).padStart(9)}`);
}
console.log('');

const avgCost = all.turns ? all.cost / all.turns : 0;
const avgMs = all.turns ? all.ms / all.turns : 0;
console.log(`平均：每轮 ${formatMoney(avgCost, table.symbol)} / ${(avgMs / 1000).toFixed(1)} 秒，`
  + `每轮输入 ${formatTokens(all.turns ? all.input / all.turns : 0)} token`);
console.log('');
