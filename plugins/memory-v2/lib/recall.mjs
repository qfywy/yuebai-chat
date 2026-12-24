// 本地零 token 召回层：SQLite FTS5 初筛 → 稀有度证据分 C → 衰减与重要度精排 P →
// 会话内脏位 + 冷却软抑制 → 词集去重 → 固定日期超精简格式化 → 审计与激活回升。

import {
  loadZhDict,
  tokenize,
  wordSetOf,
  rarityOf,
  isStopword,
  autoTermsOf,
  queryInfoOf,
  buildFtsMatchQuery,
  similarityOfWordSets,
} from './tokenizer.mjs';
import { fixedDateLabel } from './db.mjs';

const RECALL_K = 1;
const DEDUPE_SIMILARITY = 0.8;
const SINGLE_HIT_MIN_RARITY = 0.55;
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/** 证据打分只认非停用词且长度 >= 2 的词（彻底排除单字汉字与虚词凑分）。 */
function isEvidenceWord(w) {
  if (!w || isStopword(w)) return false;
  if (w.length < 2) return false;
  return true;
}

function clamp01(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
}

function parseTime(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : null;
}

function effectiveTermsOf(row, dict) {
  let raw = [];
  try {
    const parsed = JSON.parse(row?.terms_json || '[]');
    if (Array.isArray(parsed)) raw = parsed.map((t) => String(t ?? '').trim()).filter(Boolean);
  } catch { /* ignore */ }
  if (raw.length) return { terms: raw.slice(0, 5), auto: false };
  return { terms: autoTermsOf(row?.text, dict), auto: true };
}

export function evidenceOf({ queryWords, queryRaw, row, dict = loadZhDict() }) {
  const qSet = wordSetOf(queryWords).filter(isEvidenceWord);
  const text = String(row?.text ?? '');
  const textSet = new Set(tokenize(text, dict));
  const { terms, auto } = effectiveTermsOf(row, dict);
  const termSet = new Set();
  for (const t of terms) for (const w of tokenize(t, dict)) termSet.add(w);

  let s = 0;
  const hits = [];
  let termHits = 0;
  let maxRarity = 0;
  for (const w of qSet) {
    const inText = textSet.has(w);
    const inTerm = termSet.has(w);
    if (!inText && !inTerm) continue;
    const r = rarityOf(w, dict);
    const hitModelTerm = !auto && inTerm;
    const weight = hitModelTerm ? 1.0 : 0.6;
    s += r * weight;
    hits.push(w);
    if (hitModelTerm) termHits += 1;
    if (r > maxRarity) maxRarity = r;
  }
  let C = s / (s + RECALL_K);
  const raw = String(queryRaw ?? '').trim();
  const strong = raw.length >= 6 && text.includes(raw);
  if (strong) {
    C = Math.max(C, 0.85);
  } else if (hits.length === 1 && !(termHits >= 1 && maxRarity >= SINGLE_HIT_MIN_RARITY)) {
    // 单命中防撞大运：只命中 1 个词时，必须命中模型检索词 terms 且稀有度 >= 0.55，否则作废。
    C = 0;
  }
  return { C, s, hits, termHits, maxRarity, strong };
}

export function activationOf(row, now = Date.now()) {
  const s0 = clamp01(row?.s0, 0.5);
  const a0 = clamp01(row?.activation0, s0);
  const anchor = parseTime(row?.activation_anchor) ?? parseTime(row?.event_date) ?? Number(row?.created_at) ?? now;
  const days = Math.max(0, (now - anchor) / 86400000);
  const halfLife = 30 * (1 + 2 * s0);
  return a0 * Math.pow(2, -days / halfLife);
}

export function rankScoreOf({ C, row, now = Date.now() }) {
  const s0 = clamp01(row?.s0, 0.5);
  const activation = activationOf(row, now);
  return C * (0.6 + 0.25 * activation + 0.15 * s0);
}

export function formatRecallLine(row, now = Date.now()) {
  const text = String(row?.text ?? '').replace(/\s+/g, ' ').trim();
  const dateLabel = fixedDateLabel(row?.event_date, now);
  return dateLabel ? `- [${dateLabel}] ${text}` : `- ${text}`;
}

/**
 * 执行一次召回：
 *   - 低信息量闲聊直接 0 查询、返回空串；
 *   - 命中后记录 recall_traces 并回升 activation0。
 */
export function recallEvents({
  store,
  scope,
  query,
  now = Date.now(),
  dict = loadZhDict(),
  sessionTag = '',
  coverageStart = 0,
  maxItems = 3,
  maxChars = 220,
  threshold = 0.38,
  cooldownRounds = 3,
  cooldownPenalty = 0.3,
  dirtyPenalty = 0.1,
  skipDirty = false,
  recordTrace = true,
} = {}) {
  const q = String(query ?? '').trim();
  if (!store || !q) return { picked: [], block: '', chars: 0, skipped: 'empty' };

  const info = queryInfoOf(q, dict);
  if (!info.ok) {
    return { picked: [], block: '', chars: 0, skipped: 'low-info', gate: info };
  }

  const ftsQuery = buildFtsMatchQuery(info.words, dict);
  if (!ftsQuery) {
    return { picked: [], block: '', chars: 0, skipped: 'no-terms', gate: info };
  }

  const candidates = store.searchFtsEvents(scope, ftsQuery, { limit: 40 });
  if (!candidates.length) {
    return { picked: [], block: '', chars: 0, skipped: 'no-hit', gate: info };
  }

  const dirtyIds = store.getSessionDirtyIds(scope, sessionTag);
  const cooldownIds = store.getCooldownIds(scope, { rounds: cooldownRounds });

  const scored = [];
  for (const row of candidates) {
    const at = parseTime(row.event_date) ?? Number(row.created_at) ?? now;
    if (coverageStart > 0 && at >= coverageStart) continue;
    const { C } = evidenceOf({ queryWords: info.words, queryRaw: q, row, dict });
    if (C < threshold) continue;
    const baseP = rankScoreOf({ C, row, now });
    const cool = cooldownIds.has(row.id);
    const dirty = dirtyIds.has(row.id);
    if (skipDirty && dirty) continue;
    const suppress = Math.min(cool ? cooldownPenalty : 1, dirty ? dirtyPenalty : 1);
    scored.push({
      row,
      C,
      P: baseP * suppress,
      words: wordSetOf(tokenize(row.text, dict)),
    });
  }

  scored.sort((a, b) => b.P - a.P);

  const picked = [];
  const kept = [];
  const lines = [];
  let chars = 0;

  for (const cand of scored) {
    if (picked.length >= maxItems) break;
    if (kept.some((k) => similarityOfWordSets(k.words, cand.words) >= DEDUPE_SIMILARITY)) continue;
    const line = formatRecallLine(cand.row, now);
    if (chars + line.length > maxChars && lines.length > 0) break;
    picked.push(cand.row);
    kept.push(cand);
    lines.push(line);
    chars += line.length;
  }

  if (!picked.length) {
    return { picked: [], block: '', chars: 0, skipped: 'below-threshold', gate: info };
  }

  if (recordTrace) {
    const ids = picked.map((r) => r.id);
    store.recordRecallTrace(scope, { sessionTag, query: q, pickedIds: ids, chars, at: now });
    store.boostRecallHits(ids, { now });
  }

  const block = ['【想起的旧事】', ...lines].join('\n');
  return { picked, block, chars: block.length, skipped: '', gate: info };
}
