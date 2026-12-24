// 无损迁移工具：只读读取 plugins/memory/data 下的 v1 数据，按 memory-v2 新结构导入 data/memory.db。
//   - store/memory/*.json → memories（自动映射 kind/state、补齐缺省 terms、建立 FTS5 索引）
//   - rotation/handoff 中的【悬着的事】 → open_loops（独立状态管理）
//   - rotation/handoff 中的【逐日】     → digests（按天拆分 YYYY-MM-DD 摘要）
//   - rotation/handoff 中的【关系/约定/重要的事】 → 合并进 memories（自动去重）
// 绝不修改旧版目录任何文件；支持 --reset 重建干净的 memory.db。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openMemoryDb, scopeOf, localDayKey } from './db.mjs';
import { loadZhDict, autoTermsOf } from './tokenizer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2_DIR = path.resolve(HERE, '..');
const V1_DATA = path.resolve(V2_DIR, '..', 'memory', 'data');

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sectionOf(summary, title) {
  const s = String(summary ?? '');
  const re = new RegExp(`【${title}】([\\s\\S]*?)(?=\\n【[^】]+】|$)`);
  const m = s.match(re);
  return m ? m[1].trim() : '';
}

function bulletsOf(block) {
  return String(block ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-·•\d.\s]+/, '').trim())
    .filter(Boolean);
}

/** 从【悬着的事】解析出 open_loops。 */
function extractOpenLoops(summary) {
  const lines = bulletsOf(sectionOf(summary, '悬着的事'));
  const loops = [];
  for (const line of lines.slice(0, 8)) {
    const idx = line.search(/[：:]/);
    if (idx > 0 && idx <= 24) {
      loops.push({ title: line.slice(0, idx).trim(), detail: line.slice(idx + 1).trim(), status: 'open' });
    } else {
      loops.push({ title: line.slice(0, 20), detail: line, status: 'open' });
    }
  }
  return loops;
}

/** 从【逐日】解析出按天拆分的 digests（[{ dayKey, summary }]）。 */
function extractDailyDigests(summary, refMs = Date.now()) {
  const refDate = new Date(Number(refMs) || Date.now());
  const refYear = refDate.getFullYear();
  const lines = String(sectionOf(summary, '逐日') ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-·•\s]+/, '').trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    const m = line.match(/^(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})\s*[：:]\s*(.+)$/);
    if (!m) continue;
    const year = m[1] ? Number(m[1]) : refYear;
    const mm = String(Number(m[2])).padStart(2, '0');
    const dd = String(Number(m[3])).padStart(2, '0');
    const dayKey = `${year}-${mm}-${dd}`;
    const body = m[4].trim();
    if (body) out.push({ dayKey, summary: body });
  }
  return out;
}

/** 从【关系/约定/重要的事】提取补充条目（仅补充旧库里未涵盖的，upsertMemories 会自动去重）。 */
function extractSummaryMemories(summary, dayKey) {
  const out = [];
  for (const text of bulletsOf(sectionOf(summary, '约定'))) {
    if (text === '沿用' || text.length < 6) continue;
    out.push({ text, kind: 'rule', state: 'resident', s0: 0.75, event_date: dayKey, source: 'migrate-v1:handoff' });
  }
  for (const text of bulletsOf(sectionOf(summary, '重要的事'))) {
    if (text.length < 6) continue;
    out.push({ text, kind: 'event', state: 'event', s0: 0.75, event_date: dayKey, source: 'migrate-v1:handoff' });
  }
  return out;
}

export function migrateV1ToV2({
  v1DataDir = V1_DATA,
  v2DbPath = path.join(V2_DIR, 'data', 'memory.db'),
  reset = false,
} = {}) {
  if (reset) {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${v2DbPath}${suffix}`); } catch { /* ignore */ }
    }
  }

  const store = openMemoryDb(v2DbPath);
  const dict = loadZhDict();
  const report = { scopes: {} };

  const memDir = path.join(v1DataDir, 'store', 'memory');
  const files = fs.existsSync(memDir)
    ? fs.readdirSync(memDir).filter((f) => f.endsWith('.json') && !f.endsWith('.prev'))
    : [];

  for (const file of files) {
    const data = readJson(path.join(memDir, file));
    if (!data || !Array.isArray(data.items)) continue;
    const scope = scopeOf(data.key || file.replace(/\.json$/, '').replace('_', ':'));
    const enriched = data.items.map((item) => {
      const hasTerms = Array.isArray(item?.terms) && item.terms.length > 0;
      return {
        ...item,
        terms: hasTerms ? item.terms : autoTermsOf(item?.text, dict, { max: 5 }),
      };
    });
    const res = store.upsertMemories(scope, enriched, {
      source: 'migrate-v1',
      dict,
      residentMax: 10,
      eventMax: 100,
      maxTextChars: 300,
    });
    report.scopes[scope] = { imported: res };
  }

  const handoffs = readJson(path.join(v1DataDir, 'handoff.json')) ?? {};
  const rotation = readJson(path.join(v1DataDir, 'rotation.json'))?.byKey ?? {};

  for (const rawKey of new Set([...Object.keys(handoffs), ...Object.keys(rotation)])) {
    const scope = scopeOf(rawKey);
    const h = handoffs[rawKey];
    const r = rotation[rawKey];
    const summary = String(r?.summary || h?.summary || '').trim();
    const refAt = Number(h?.endedAt || h?.at) || Date.now();
    const refDay = localDayKey(refAt);

    let loopsImported = 0;
    let digestsImported = 0;
    let extraMemories = { added: 0, deduped: 0 };

    if (summary) {
      const loops = extractOpenLoops(summary);
      if (loops.length) {
        store.upsertOpenLoops(scope, loops, { now: refAt });
        loopsImported = loops.length;
      }

      const dailies = extractDailyDigests(summary, refAt);
      if (dailies.length) {
        for (const d of dailies) {
          store.upsertDigest(scope, { dayKey: d.dayKey, summary: d.summary, fromAt: refAt, toAt: refAt, now: refAt });
          digestsImported += 1;
        }
      } else {
        store.upsertDigest(scope, {
          dayKey: refDay,
          summary: summary.replace(/\s+/g, ' ').slice(0, 260),
          fromAt: Number(h?.startedAt) || refAt,
          toAt: refAt,
          now: refAt,
        });
        digestsImported = 1;
      }

      const extra = extractSummaryMemories(summary, refDay).map((m) => ({
        ...m,
        terms: autoTermsOf(m.text, dict, { max: 5 }),
      }));
      if (extra.length) {
        extraMemories = store.upsertMemories(scope, extra, {
          now: refAt,
          source: 'migrate-v1:handoff',
          dict,
          residentMax: 10,
          eventMax: 100,
          maxTextChars: 300,
        });
      }
    }

    const recentDigests = store.getRecentDigests(scope, { limit: 3 });
    const digestLines = recentDigests.map((d) => `- [${d.day_key.slice(5)}] ${d.summary}`);
    const rawLines = Array.isArray(h?.lines) ? h.lines.slice(-3) : [];
    store.updateScopeState(scope, {
      last_rotate_at: Number(h?.endedAt || h?.at) || 0,
      handoff_json: JSON.stringify({
        at: Number(h?.at) || refAt,
        tokens: Number(h?.tokens) || 0,
        digestLines,
        rawLines,
      }),
      handoff_shown: h?.pending === false ? 1 : 0,
    });

    if (!report.scopes[scope]) report.scopes[scope] = {};
    report.scopes[scope].loopsImported = loopsImported;
    report.scopes[scope].digestsImported = digestsImported;
    report.scopes[scope].extraFromHandoff = extraMemories;
    report.scopes[scope].stats = store.getStats(scope);
  }

  store.close();
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reset = process.argv.includes('--reset');
  const report = migrateV1ToV2({ reset });
  console.log(JSON.stringify(report, null, 2));
}
