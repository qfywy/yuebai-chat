// 中文分词、稀有度与文本相似度（零外部依赖，复用本地词频表 zh-dict.txt）。
// 同时负责把中文正文/检索词切成空格分隔的词串，供 SQLite FTS5 直接索引。

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DICT_MAX_WORD = 5;
export const QUERY_MIN_AVG_RARITY = 0.25;
export const QUERY_MIN_WORDS = 2;

const LOCAL_DICT = fileURLToPath(new URL('../data/zh-dict.txt', import.meta.url));
const FALLBACK_DICT = fileURLToPath(new URL('../../memory/data/zh-dict.txt', import.meta.url));

const ASCII_TOKEN_RE = /[a-z0-9]+(?:[-_+.#/][a-z0-9]+)*/g;
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const STOPWORDS = new Set([
  '的', '了', '是', '在', '和', '与', '及', '或', '有', '没', '不', '也', '都', '就', '而', '又', '还',
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们', '咱们', '各位', '大家', '自己',
  '这', '那', '这个', '那个', '这些', '那些', '这样', '那样', '这里', '那里', '这种', '那种', '这类', '那类',
  '个', '些', '一', '一个', '一下', '一点', '什么', '怎么', '为什么', '怎样', '如何', '多少', '哪个', '哪些',
  '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '啦', '嘛', '呗', '咯', '喂', '嘿', '哇', '欸',
  '要', '会', '能', '可以', '应该', '需要', '想', '说', '看', '好', '对', '给', '让', '把', '被',
  '从', '向', '跟', '于', '以', '为', '很', '太', '更', '最', '只', '才', '再', '并', '却', '但',
  '但是', '因为', '所以', '如果', '而且', '然后', '其实', '还是', '已经', '现在', '刚才', '刚刚',
  '时候', '有时', '有点', '好的', '行', '嗯嗯', '哈哈', '哈哈哈', '早安', '晚安', '在吗',
  // 高频对话泛词（区分度极低，放进证据分极易引起误召回）
  '喜欢', '觉得', '感觉', '以为', '以前', '以后', '之前', '之后', '每次', '总是', '一直', '原来',
  '确实', '可能', '应该', '大概', '好像', '不是', '没有', '知道', '明白', '东西', '事情', '意思',
  '问题', '地方', '时间', '今天', '昨天', '明天', '晚上', '早上', '下午', '中午', '刚才', '现在',
  '出来', '回去', '回来', '进去', '出去', '起来', '下来', '过来', '过去', '说话', '回话', '消息',
  '聊天', '发消息', '告诉', '听听', '看看', '试试', '一下', '一般', '比较', '非常', '特别', '真的',
]);

export function normalizeWordText(input) {
  const s = String(input ?? '');
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code === 0x3000) { out += ' '; continue; }
    if (code >= 0xff01 && code <= 0xff5e) { out += String.fromCharCode(code - 0xfee0); continue; }
    out += ch;
  }
  return out.toLowerCase();
}

export function normalizeMemoryText(text) {
  return String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

export function parseDictText(text) {
  const freq = new Map();
  let total = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const parts = s.split(/\s+/);
    const word = normalizeWordText(parts[0]);
    const n = Number(parts[1]);
    if (!word || !Number.isFinite(n) || n <= 0 || freq.has(word)) continue;
    freq.set(word, n);
    total += n;
  }
  return { freq, total, size: freq.size };
}

let dictCache = null;

export function loadZhDict({ file = '', force = false } = {}) {
  if (dictCache && !force && !file) return dictCache;
  const candidates = file ? [file] : [LOCAL_DICT, FALLBACK_DICT];
  for (const target of candidates) {
    try {
      const text = fs.readFileSync(target, 'utf8');
      const parsed = parseDictText(text);
      if (parsed.size > 0 && parsed.total > 0) {
        const loaded = { ok: true, degraded: false, file: target, ...parsed };
        if (!file) dictCache = loaded;
        return loaded;
      }
    } catch { /* try next */ }
  }
  const fallback = { ok: false, degraded: true, file: candidates[0], freq: new Map(), total: 0, size: 0 };
  if (!file) dictCache = fallback;
  return fallback;
}

export function isStopword(word) {
  return STOPWORDS.has(String(word ?? ''));
}

export function rarityOf(word, dict = loadZhDict()) {
  if (!word) return 0;
  const total = Number(dict?.total) || 0;
  if (!dict?.ok || total <= 1) return 0.5;
  const f = dict.freq.get(word) || 0;
  const v = Math.log(total / (f + 1)) / Math.log(total);
  return Math.max(0, Math.min(1, v));
}

export function fallbackTokens(normalized) {
  const s = String(normalized ?? '');
  const out = [];
  for (const seg of s.split(/[^\u3400-\u4dbf\u4e00-\u9fff0-9a-z]+/)) {
    if (!seg) continue;
    if (!/[0-9a-z]/.test(seg)) {
      if (seg.length <= 1) { out.push(seg); continue; }
      for (let i = 0; i + 2 <= seg.length; i += 1) out.push(seg.slice(i, i + 2));
      continue;
    }
    out.push(seg);
  }
  return out;
}

export function tokenize(text, dict = loadZhDict(), { maxLen = DICT_MAX_WORD } = {}) {
  const s = normalizeWordText(text);
  if (!s) return [];
  if (!dict?.ok || dict.degraded) return fallbackTokens(s);
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (HAN_RE.test(ch)) {
      let matched = '';
      const limit = Math.min(maxLen, s.length - i);
      for (let len = limit; len >= 2; len -= 1) {
        const cand = s.slice(i, i + len);
        if (!/^[\u3400-\u4dbf\u4e00-\u9fff]+$/.test(cand)) continue;
        if (dict.freq.has(cand)) { matched = cand; break; }
      }
      if (matched) { out.push(matched); i += matched.length; }
      else { out.push(ch); i += 1; }
      continue;
    }
    if (/[a-z0-9]/.test(ch)) {
      ASCII_TOKEN_RE.lastIndex = i;
      const m = ASCII_TOKEN_RE.exec(s);
      if (m && m.index === i) {
        out.push(m[0]);
        i += m[0].length;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

export function wordSetOf(tokens) {
  return [...new Set((tokens || []).filter(Boolean))];
}

export function autoTermsOf(text, dict = loadZhDict(), { max = 5 } = {}) {
  const words = wordSetOf(tokenize(text, dict)).filter((w) => !isStopword(w) && (w.length > 1 || !HAN_RE.test(w)));
  if (!words.length) return [];
  return words
    .map((w) => ({ w, r: rarityOf(w, dict) }))
    .sort((a, b) => b.r - a.r)
    .slice(0, max)
    .map((x) => x.w);
}

export function queryInfoOf(query, dict = loadZhDict()) {
  const words = wordSetOf(tokenize(query, dict));
  const content = words.filter((w) => !isStopword(w));
  const known = content.filter((w) => dict.freq.has(w) || !HAN_RE.test(w));
  const avgRarity = known.length
    ? known.reduce((acc, w) => acc + rarityOf(w, dict), 0) / known.length
    : 0;
  const ok = content.length >= QUERY_MIN_WORDS && avgRarity >= QUERY_MIN_AVG_RARITY;
  return { ok, words, contentWords: content, avgRarity, threshold: QUERY_MIN_AVG_RARITY };
}

/** 供 SQLite FTS5 索引用的空格分词串。 */
export function ftsTokenString(text, dict = loadZhDict()) {
  return tokenize(text, dict).join(' ');
}

/** 把用户问句里的内容词拼成安全的 FTS5 OR 查询串。 */
export function buildFtsMatchQuery(words, dict = loadZhDict(), { maxTerms = 12 } = {}) {
  const picked = wordSetOf(words)
    .filter((w) => !isStopword(w) && (w.length > 1 || !HAN_RE.test(w)))
    .map((w) => ({ w, r: rarityOf(w, dict) }))
    .sort((a, b) => b.r - a.r)
    .slice(0, maxTerms)
    .map((x) => `"${x.w.replace(/"/g, '""')}"`);
  return picked.join(' OR ');
}

/** 字符 bigram 集合（近似去重用）。 */
export function charBigramSet(text) {
  const s = String(text ?? '').replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '');
  const set = new Set();
  for (let i = 0; i + 1 < s.length; i += 1) set.add(s.slice(i, i + 2));
  return set;
}

export function textSimilarityOf(a, b) {
  const A = charBigramSet(a);
  const B = charBigramSet(b);
  if (!A.size || !B.size) return { dice: 0, shared: 0 };
  let shared = 0;
  for (const g of A) if (B.has(g)) shared += 1;
  return { dice: (2 * shared) / (A.size + B.size), shared };
}

export function similarityOfWordSets(aWords, bWords) {
  const a = aWords instanceof Set ? aWords : new Set(aWords || []);
  const b = bWords instanceof Set ? bWords : new Set(bWords || []);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / Math.min(a.size, b.size);
}
