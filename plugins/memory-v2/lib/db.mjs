// SQLite 存储底座（Node 22+ 原生 node:sqlite + FTS5，零外部依赖）。
//
// 设计要点：
//   1. 每条记录带 scope（私聊 private:<id> / 群聊 group:<id>）和 entity（主体/说话人），
//      单聊零额外成本，未来开群聊天然支持隐私隔离。
//   2. 记忆三层（resident / event / archived）只改状态、绝不物理删除。
//   3. memories_fts 存经 zh-dict 分词后的空格词串，解决 FTS5 原生不支持中文分词的问题。
//   4. 独立维护 open_loops（悬着的事）、inbox_turns（待整理缓冲）、digests（按日摘要）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  loadZhDict,
  normalizeMemoryText,
  ftsTokenString,
  textSimilarityOf,
} from './tokenizer.mjs';

export const SCHEMA_VERSION = 1;
export const VALID_KINDS = Object.freeze(['fact', 'rule', 'state', 'relation', 'event']);
export const VALID_STATES = Object.freeze(['resident', 'event', 'archived']);
export const VALID_LOOP_STATUS = Object.freeze(['open', 'done', 'dropped']);
export const ACTIVATION_BOOST = 0.2;

const UNIVERSAL_KEY_RE = /(的事|相关|其他|内容)$/;
const LOG_KEY_HEAD_RE = /^(作息|吃饭|饮食|日常|今天|昨天|当天)$/;

// 旧版中文 type / state 兼容映射
const LEGACY_KIND_MAP = Object.freeze({
  '长期事实': 'fact',
  '约定': 'rule',
  '可变状态': 'state',
  '关系': 'relation',
  'event': 'event',
  '事件': 'event',
});

const LEGACY_STATE_MAP = Object.freeze({
  '常驻': 'resident',
  '事件': 'event',
  '归档': 'archived',
});

function oneLine(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function normalizeKind(raw) {
  const s = oneLine(raw, 16);
  if (VALID_KINDS.includes(s)) return s;
  return LEGACY_KIND_MAP[s] ?? null;
}

export function normalizeState(raw, kind = 'event', superseded = false, s0 = 0.5) {
  if (superseded) return 'archived';
  const s = oneLine(raw, 16);
  if (VALID_STATES.includes(s)) return s;
  if (LEGACY_STATE_MAP[s]) return LEGACY_STATE_MAP[s];
  // 只有重要度足够高（s0 >= 0.75）的长期事实/约定/状态才自动进常驻，其余进事件召回池
  const score = Number.isFinite(Number(s0)) ? Number(s0) : 0.5;
  return ((kind === 'fact' || kind === 'rule' || kind === 'state') && score >= 0.75) ? 'resident' : 'event';
}

export function normalizeMemKey(value) {
  const raw = oneLine(value, 60);
  if (!raw) return '';
  if (/[:：=]/.test(raw)) return '';
  if (UNIVERSAL_KEY_RE.test(raw)) return '';
  const head = raw.split('.')[0];
  if (LOG_KEY_HEAD_RE.test(head)) return '';
  return raw;
}

export function normalizeTerms(value, { max = 5, maxChars = 12 } = {}) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const t = oneLine(raw, maxChars);
    if (!t) continue;
    const sig = t.toLowerCase();
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

export function keyNamespaceOf(key) {
  const k = String(key ?? '').trim();
  if (!k) return '';
  const i = k.indexOf('.');
  return i > 0 ? k.slice(0, i) : k;
}

export function memoryStrength(row, now = Date.now()) {
  const s0 = Number.isFinite(Number(row?.s0)) ? Math.min(1, Math.max(0, Number(row.s0))) : 0.5;
  const a0 = Number.isFinite(Number(row?.activation0)) ? Math.min(1, Math.max(0, Number(row.activation0))) : s0;
  const anchorMs = Date.parse(String(row?.activation_anchor ?? ''));
  const atMs = Date.parse(String(row?.event_date ?? ''));
  const anchor = Number.isFinite(anchorMs)
    ? anchorMs
    : (Number.isFinite(atMs) ? atMs : (Number(row?.created_at) || now));
  const days = Math.max(0, (now - anchor) / 86400000);
  const halfLife = 30 * (1 + 2 * s0);
  return a0 * Math.pow(2, -days / halfLife);
}

/** 把会话 key 规整成 scope：onebot11:private:123456789 → private:123456789。 */
export function scopeOf(key) {
  const s = String(key ?? '').trim();
  if (!s) return 'unknown';
  if (s.startsWith('private:') || s.startsWith('group:') || s === 'global') return s;
  const i = s.indexOf(':');
  return i >= 0 ? (s.slice(i + 1) || 'unknown') : s;
}

/** 固定日期标签（MM-DD，跨年 YYYY-MM-DD）：绝不用相对天数「N 天前」，避免跨零点击穿前缀缓存。 */
export function fixedDateLabel(dateStr, now = Date.now()) {
  const s = String(dateStr ?? '').trim();
  if (!s) return '';
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    const m = s.match(/(\d{1,2})[-/.](\d{1,2})/);
    return m ? `${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}` : '';
  }
  const d = new Date(ms);
  const ref = new Date(now);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() === ref.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`;
}

export function localDayKey(ms = Date.now()) {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  mem_key TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  terms_json TEXT NOT NULL DEFAULT '[]',
  event_date TEXT NOT NULL DEFAULT '',
  s0 REAL NOT NULL DEFAULT 0.5,
  activation0 REAL NOT NULL DEFAULT 0.5,
  activation_anchor TEXT NOT NULL,
  superseded_by TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'digest',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_access INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_scope_state ON memories(scope, state);
CREATE INDEX IF NOT EXISTS idx_memories_scope_key ON memories(scope, mem_key);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  mem_id UNINDEXED,
  scope UNINDEXED,
  body,
  terms
);

CREATE TABLE IF NOT EXISTS open_loops (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_loops_scope_status ON open_loops(scope, status);

CREATE TABLE IF NOT EXISTS inbox_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT '',
  user_text TEXT NOT NULL,
  reply_text TEXT NOT NULL,
  at INTEGER NOT NULL,
  digested INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_inbox_scope_digested ON inbox_turns(scope, digested, id);

CREATE TABLE IF NOT EXISTS digests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  day_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  from_at INTEGER NOT NULL,
  to_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(scope, day_key)
);

CREATE TABLE IF NOT EXISTS recall_traces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  session_tag TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL,
  picked_json TEXT NOT NULL,
  chars INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_traces_scope_at ON recall_traces(scope, id);

CREATE TABLE IF NOT EXISTS digest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok',
  turns INTEGER NOT NULL DEFAULT 0,
  input_chars INTEGER NOT NULL DEFAULT 0,
  prompt_chars INTEGER NOT NULL DEFAULT 0,
  output_chars INTEGER NOT NULL DEFAULT 0,
  added INTEGER NOT NULL DEFAULT 0,
  deduped INTEGER NOT NULL DEFAULT 0,
  superseded INTEGER NOT NULL DEFAULT 0,
  loops_changed INTEGER NOT NULL DEFAULT 0,
  ms INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_digest_runs_scope_id ON digest_runs(scope, id);

CREATE TABLE IF NOT EXISTS scope_state (
  scope TEXT PRIMARY KEY,
  resident_version INTEGER NOT NULL DEFAULT 1,
  last_digest_at INTEGER NOT NULL DEFAULT 0,
  last_rotate_at INTEGER NOT NULL DEFAULT 0,
  handoff_json TEXT NOT NULL DEFAULT '',
  session_tag TEXT NOT NULL DEFAULT '',
  resident_injected_version INTEGER NOT NULL DEFAULT 0,
  handoff_shown INTEGER NOT NULL DEFAULT 0,
  handoff_last_shown_at INTEGER NOT NULL DEFAULT 0
);
`;

export function openMemoryDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);
  // 增量列迁移（老库平滑升级，不破坏已有数据）
  for (const colSql of [
    'ALTER TABLE scope_state ADD COLUMN wakes_since_resident INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE scope_state ADD COLUMN resident_injected_at INTEGER NOT NULL DEFAULT 0',
  ]) {
    try { db.exec(colSql); } catch { /* 列已存在 */ }
  }
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));

  function inTx(fn) {
    db.exec('BEGIN');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function ensureScopeState(scope) {
    db.prepare(`
      INSERT OR IGNORE INTO scope_state(scope, session_tag)
      VALUES (?, ?)
    `).run(scope, crypto.randomUUID());
    return db.prepare('SELECT * FROM scope_state WHERE scope = ?').get(scope);
  }

  function syncFtsRow(row, dict) {
    db.prepare('DELETE FROM memories_fts WHERE mem_id = ?').run(row.id);
    if (row.state === 'archived' || row.superseded_by) return;
    const terms = (() => {
      try { return JSON.parse(row.terms_json || '[]'); } catch { return []; }
    })();
    db.prepare('INSERT INTO memories_fts(mem_id, scope, body, terms) VALUES (?, ?, ?, ?)')
      .run(row.id, row.scope, ftsTokenString(row.text, dict), ftsTokenString(terms.join(' '), dict));
  }

  function listMemories(scope, { state = '' } = {}) {
    if (state) {
      return db.prepare('SELECT * FROM memories WHERE scope = ? AND state = ? ORDER BY s0 DESC, created_at DESC').all(scope, state);
    }
    return db.prepare('SELECT * FROM memories WHERE scope = ? ORDER BY created_at DESC').all(scope);
  }

  /**
   * 合并写入记忆条目（事务保护）：
   *   - 精确去重（去标点签名相同）
   *   - 近似去重（同 kind + 同 key 命名空间 + bigram Dice ≥ 0.6 或共享 ≥ 2）
   *   - 同 mem_key 覆盖旧条目（旧条目打 superseded_by 并转 archived，不删除）
   *   - 执行三层上限（resident ≤ residentMax，event ≤ eventMax）
   *   - 同步 FTS5 索引；常驻有变动时自增 resident_version
   */
  function upsertMemories(scope, incoming, {
    now = Date.now(),
    source = 'digest',
    dict = loadZhDict(),
    residentMax = 10,
    eventMax = 100,
    maxTextChars = 240,
  } = {}) {
    const list = Array.isArray(incoming) ? incoming : [];
    if (!list.length) return { added: 0, deduped: 0, superseded: 0, archived: 0, demoted: 0 };

    return inTx(() => {
      ensureScopeState(scope);
      const activeRows = db.prepare("SELECT * FROM memories WHERE scope = ? AND state != 'archived'").all(scope);
      const allIds = new Set(db.prepare('SELECT id FROM memories WHERE scope = ?').all(scope).map((r) => r.id));
      const seenSig = new Set(activeRows.map((r) => normalizeMemoryText(r.text)));

      let added = 0;
      let deduped = 0;
      let superseded = 0;
      let residentChanged = false;

      const insertStmt = db.prepare(`
        INSERT INTO memories(
          id, scope, entity, kind, state, mem_key, text, terms_json, event_date,
          s0, activation0, activation_anchor, superseded_by, source, created_at, updated_at, last_access
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const text = oneLine(raw.text, maxTextChars);
        if (!text) continue;
        const kind = normalizeKind(raw.kind ?? raw.type);
        if (!kind) continue;

        const sig = normalizeMemoryText(text);
        if (!sig || seenSig.has(sig)) continue;

        const s0raw = Number(raw.s0);
        const s0 = Number.isFinite(s0raw) ? Math.min(1, Math.max(0, s0raw)) : 0.5;
        const memKey = normalizeMemKey(raw.mem_key ?? raw.key);
        const terms = normalizeTerms(raw.terms);
        const eventDate = oneLine(raw.event_date ?? raw.at, 32);
        const entity = oneLine(raw.entity, 40);
        const state = normalizeState(raw.state, kind, Boolean(raw.superseded), s0);
        const anchorMs = Date.parse(eventDate);
        const anchorIso = new Date(Number.isFinite(anchorMs) ? anchorMs : now).toISOString();
        const createdAt = Number(raw.created_at ?? raw.createdAt) || now;
        const a0raw = Number(raw.activation0);
        const activation0 = Number.isFinite(a0raw) ? Math.min(1, Math.max(0, a0raw)) : s0;

        // 近似去重
        const ns = keyNamespaceOf(memKey);
        const twin = activeRows.find((old) => {
          if (old.state === 'archived' || old.superseded_by) return false;
          if (old.kind !== kind) return false;
          if (old.text.length < 6 || text.length < 6) return false;
          if (old.mem_key && memKey) {
            if (keyNamespaceOf(old.mem_key) !== ns) return false;
            const sim = textSimilarityOf(old.text, text);
            return sim.dice >= 0.6 || sim.shared >= 2;
          }
          if (old.text.length < 8 || text.length < 8) return false;
          return textSimilarityOf(old.text, text).dice >= 0.65;
        });

        if (twin) {
          const oldTerms = (() => { try { return JSON.parse(twin.terms_json || '[]'); } catch { return []; } })();
          const mergedTerms = normalizeTerms([...oldTerms, ...terms]);
          const nextS0 = Math.max(Number(twin.s0) || 0, s0);
          const nextA0 = Math.max(Number(twin.activation0) || 0, s0);
          db.prepare(`
            UPDATE memories
            SET s0 = ?, activation0 = ?, activation_anchor = ?, terms_json = ?, updated_at = ?, last_access = ?
            WHERE id = ?
          `).run(nextS0, nextA0, anchorIso, JSON.stringify(mergedTerms), now, now, twin.id);
          twin.s0 = nextS0;
          twin.activation0 = nextA0;
          twin.terms_json = JSON.stringify(mergedTerms);
          syncFtsRow(twin, dict);
          deduped += 1;
          continue;
        }

        const rawId = raw.id ? String(raw.id) : '';
        if (rawId && allIds.has(rawId)) continue;
        const id = rawId || crypto.randomUUID();

        // 同 mem_key 覆写：旧的转归档
        if (memKey) {
          for (const old of activeRows) {
            if (old.mem_key === memKey && old.state !== 'archived' && !old.superseded_by) {
              db.prepare(`
                UPDATE memories SET state = 'archived', superseded_by = ?, updated_at = ? WHERE id = ?
              `).run(id, now, old.id);
              if (old.state === 'resident') residentChanged = true;
              old.state = 'archived';
              old.superseded_by = id;
              syncFtsRow(old, dict);
              superseded += 1;
            }
          }
        }

        const row = {
          id,
          scope,
          entity,
          kind,
          state,
          mem_key: memKey,
          text,
          terms_json: JSON.stringify(terms),
          event_date: eventDate,
          s0,
          activation0,
          activation_anchor: String(raw.activation_anchor ?? raw.activationAnchor ?? anchorIso),
          superseded_by: '',
          source: oneLine(raw.source || source, 60) || 'digest',
          created_at: createdAt,
          updated_at: now,
          last_access: Number(raw.last_access ?? raw.lastAccess) || now,
        };

        insertStmt.run(
          row.id, row.scope, row.entity, row.kind, row.state, row.mem_key, row.text,
          row.terms_json, row.event_date, row.s0, row.activation0, row.activation_anchor,
          row.superseded_by, row.source, row.created_at, row.updated_at, row.last_access
        );
        syncFtsRow(row, dict);
        activeRows.push(row);
        allIds.add(id);
        seenSig.add(sig);
        if (row.state === 'resident') residentChanged = true;
        added += 1;
      }

      // 三层上限治理
      let archived = 0;
      let demoted = 0;

      const residents = db.prepare("SELECT * FROM memories WHERE scope = ? AND state = 'resident'").all(scope);
      if (residents.length > residentMax) {
        residents.sort((a, b) =>
          (Number(a.s0) || 0) - (Number(b.s0) || 0)
          || (a.mem_key ? 1 : 0) - (b.mem_key ? 1 : 0)
          || (Number(a.created_at) || 0) - (Number(b.created_at) || 0));
        for (const r of residents.slice(0, residents.length - residentMax)) {
          db.prepare("UPDATE memories SET state = 'event', updated_at = ? WHERE id = ?").run(now, r.id);
          residentChanged = true;
          demoted += 1;
        }
      }

      const events = db.prepare("SELECT * FROM memories WHERE scope = ? AND state = 'event'").all(scope);
      if (events.length > eventMax) {
        events.sort((a, b) =>
          memoryStrength(a, now) - memoryStrength(b, now)
          || (Number(a.created_at) || 0) - (Number(b.created_at) || 0));
        for (const e of events.slice(0, events.length - eventMax)) {
          db.prepare("UPDATE memories SET state = 'archived', updated_at = ? WHERE id = ?").run(now, e.id);
          db.prepare('DELETE FROM memories_fts WHERE mem_id = ?').run(e.id);
          archived += 1;
        }
      }

      if (residentChanged) {
        db.prepare('UPDATE scope_state SET resident_version = resident_version + 1 WHERE scope = ?').run(scope);
      }

      return { added, deduped, superseded, archived, demoted };
    });
  }

  /** 更新悬着的事（按归一化 title 匹配新增/更新/结项）。 */
  function upsertOpenLoops(scope, loops, { now = Date.now(), maxOpen = 8 } = {}) {
    const list = Array.isArray(loops) ? loops : [];
    if (!list.length) return { changed: 0 };

    return inTx(() => {
      const existing = db.prepare('SELECT * FROM open_loops WHERE scope = ?').all(scope);
      let changed = 0;

      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const title = oneLine(raw.title, 48);
        if (!title) continue;
        const detail = oneLine(raw.detail, 120);
        const status = VALID_LOOP_STATUS.includes(raw.status) ? raw.status : 'open';
        const entity = oneLine(raw.entity, 40);
        const sig = normalizeMemoryText(title);

        const match = existing.find((e) => normalizeMemoryText(e.title) === sig
          || (sig.length >= 4 && textSimilarityOf(e.title, title).dice >= 0.7));

        if (match) {
          db.prepare('UPDATE open_loops SET title = ?, detail = ?, status = ?, entity = ?, updated_at = ? WHERE id = ?')
            .run(title, detail || match.detail, status, entity || match.entity, now, match.id);
          match.status = status;
          match.detail = detail || match.detail;
          changed += 1;
        } else if (status === 'open') {
          const id = crypto.randomUUID();
          db.prepare(`
            INSERT INTO open_loops(id, scope, entity, title, detail, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'open', ?, ?)
          `).run(id, scope, entity, title, detail, now, now);
          existing.push({ id, scope, entity, title, detail, status: 'open', created_at: now, updated_at: now });
          changed += 1;
        }
      }

      // 超过上限时把最旧的 open 自动归为 dropped，保持每轮上下文精简
      const opens = db.prepare("SELECT * FROM open_loops WHERE scope = ? AND status = 'open' ORDER BY updated_at DESC").all(scope);
      if (opens.length > maxOpen) {
        for (const extra of opens.slice(maxOpen)) {
          db.prepare("UPDATE open_loops SET status = 'dropped', updated_at = ? WHERE id = ?").run(now, extra.id);
        }
      }

      return { changed };
    });
  }

  function listOpenLoops(scope, { status = 'open', limit = 6 } = {}) {
    return db.prepare('SELECT * FROM open_loops WHERE scope = ? AND status = ? ORDER BY updated_at DESC LIMIT ?')
      .all(scope, status, limit);
  }

  function appendInboxTurn(scope, { entity = '', userText = '', replyText = '', at = Date.now() } = {}) {
    const u = String(userText ?? '').trim();
    const r = String(replyText ?? '').trim();
    if (!u && !r) return null;
    ensureScopeState(scope);
    const info = db.prepare(`
      INSERT INTO inbox_turns(scope, entity, user_text, reply_text, at, digested)
      VALUES (?, ?, ?, ?, ?, 0)
    `).run(scope, oneLine(entity, 40), u.slice(0, 1500), r.slice(0, 1500), Number(at) || Date.now());
    return Number(info.lastInsertRowid);
  }

  function getPendingInbox(scope, { limit = 60 } = {}) {
    return db.prepare('SELECT * FROM inbox_turns WHERE scope = ? AND digested = 0 ORDER BY id ASC LIMIT ?')
      .all(scope, limit);
  }

  function listScopesWithPendingInbox() {
    return db.prepare(`
      SELECT
        scope,
        COUNT(*) AS cnt,
        COALESCE(SUM(LENGTH(user_text) + LENGTH(reply_text)), 0) AS chars,
        MIN(at) AS first_at,
        MAX(at) AS last_at
      FROM inbox_turns
      WHERE digested = 0
      GROUP BY scope
    `).all();
  }

  function getPendingInboxStats(scope) {
    const row = db.prepare(`
      SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(LENGTH(user_text) + LENGTH(reply_text)), 0) AS chars,
        MIN(at) AS first_at,
        MAX(at) AS last_at
      FROM inbox_turns
      WHERE scope = ? AND digested = 0
    `).get(scope);
    return {
      cnt: Number(row?.cnt) || 0,
      chars: Number(row?.chars) || 0,
      first_at: Number(row?.first_at) || 0,
      last_at: Number(row?.last_at) || 0,
    };
  }

  function markInboxDigested(ids, { now = Date.now(), retainDays = 30 } = {}) {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite);
    if (!list.length) return;
    inTx(() => {
      const stmt = db.prepare('UPDATE inbox_turns SET digested = 1 WHERE id = ?');
      for (const id of list) stmt.run(id);
      // 自动清理超过 30 天的已消化原始对话，防 inbox_turns 长期运行无限膨胀（不影响记忆库与按日摘要）
      if (retainDays > 0) {
        const cutoff = now - retainDays * 86400000;
        db.prepare('DELETE FROM inbox_turns WHERE digested = 1 AND at < ?').run(cutoff);
      }
    });
  }

  function upsertDigest(scope, { dayKey, summary, fromAt = 0, toAt = 0, now = Date.now() }) {
    const text = String(summary ?? '').trim();
    if (!dayKey || !text) return;
    const prev = db.prepare('SELECT * FROM digests WHERE scope = ? AND day_key = ?').get(scope, dayKey);
    if (prev) {
      // 同一天多次整理：合并成一段紧凑摘要（封顶 320 字）
      const merged = prev.summary.includes(text)
        ? prev.summary
        : `${prev.summary}；${text}`.slice(-320);
      db.prepare('UPDATE digests SET summary = ?, to_at = ?, created_at = ? WHERE id = ?')
        .run(merged, Math.max(prev.to_at, Number(toAt) || now), now, prev.id);
    } else {
      db.prepare(`
        INSERT INTO digests(scope, day_key, summary, from_at, to_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(scope, dayKey, text.slice(0, 320), Number(fromAt) || now, Number(toAt) || now, now);
    }
  }

  function getRecentDigests(scope, { limit = 4 } = {}) {
    return db.prepare('SELECT * FROM digests WHERE scope = ? ORDER BY day_key DESC LIMIT ?')
      .all(scope, limit)
      .reverse();
  }

  function searchFtsEvents(scope, ftsQuery, { limit = 40 } = {}) {
    if (!ftsQuery) return [];
    try {
      return db.prepare(`
        SELECT m.*
        FROM memories_fts f
        JOIN memories m ON m.id = f.mem_id
        WHERE f.scope = ? AND memories_fts MATCH ? AND m.state = 'event' AND m.superseded_by = ''
        LIMIT ?
      `).all(scope, ftsQuery, limit);
    } catch {
      // FTS 语法异常时安全退回全表事件（单会话 ≤100 条，毫秒级）
      return db.prepare("SELECT * FROM memories WHERE scope = ? AND state = 'event' AND superseded_by = ''").all(scope);
    }
  }

  function boostRecallHits(ids, { now = Date.now(), boost = ACTIVATION_BOOST } = {}) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
    if (!list.length) return 0;
    const iso = new Date(now).toISOString();
    return inTx(() => {
      let changed = 0;
      const getStmt = db.prepare('SELECT id, s0, activation0 FROM memories WHERE id = ?');
      const updStmt = db.prepare('UPDATE memories SET activation0 = ?, activation_anchor = ?, last_access = ? WHERE id = ?');
      for (const id of list) {
        const row = getStmt.get(id);
        if (!row) continue;
        const s0 = Number.isFinite(Number(row.s0)) ? Math.min(1, Math.max(0, Number(row.s0))) : 0.5;
        const a0 = Number.isFinite(Number(row.activation0)) ? Math.min(1, Math.max(0, Number(row.activation0))) : s0;
        const nextA0 = Math.min(1, a0 + boost * (1 - a0));
        updStmt.run(nextA0, iso, now, id);
        changed += 1;
      }
      return changed;
    });
  }

  function recordRecallTrace(scope, { sessionTag = '', query = '', pickedIds = [], chars = 0, at = Date.now() } = {}) {
    db.prepare(`
      INSERT INTO recall_traces(scope, session_tag, query, picked_json, chars, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(scope, String(sessionTag), String(query).slice(0, 200), JSON.stringify(pickedIds), Number(chars) || 0, Number(at) || Date.now());
    // 只留最近 200 条，防表无限膨胀
    db.prepare(`
      DELETE FROM recall_traces
      WHERE scope = ? AND id NOT IN (
        SELECT id FROM recall_traces WHERE scope = ? ORDER BY id DESC LIMIT 200
      )
    `).run(scope, scope);
  }

  function listRecentRecallTraces(scope, { limit = 15 } = {}) {
    const rows = db.prepare(`
      SELECT id, session_tag, query, picked_json, chars, at
      FROM recall_traces
      WHERE scope = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(scope, Math.max(1, Number(limit) || 15));
    const memStmt = db.prepare('SELECT id, text, state, event_date FROM memories WHERE id = ?');
    return rows.map((r) => {
      let ids = [];
      try {
        const parsed = JSON.parse(r.picked_json || '[]');
        if (Array.isArray(parsed)) ids = parsed.map(String);
      } catch { /* ignore */ }
      const hits = ids.map((id) => {
        const m = memStmt.get(id);
        return m
          ? { id, text: m.text, state: m.state, at: m.event_date }
          : { id, text: '（条目已移除）', state: '', at: '' };
      });
      return {
        id: r.id,
        query: r.query,
        chars: Number(r.chars) || 0,
        at: Number(r.at) || 0,
        hits,
      };
    });
  }

  function recordDigestRun(scope, {
    reason = '',
    status = 'ok',
    turns = 0,
    inputChars = 0,
    promptChars = 0,
    outputChars = 0,
    added = 0,
    deduped = 0,
    superseded = 0,
    loopsChanged = 0,
    ms = 0,
    at = Date.now(),
  } = {}) {
    db.prepare(`
      INSERT INTO digest_runs(scope, reason, status, turns, input_chars, prompt_chars, output_chars, added, deduped, superseded, loops_changed, ms, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      scope,
      String(reason).slice(0, 32),
      String(status).slice(0, 32),
      Number(turns) || 0,
      Number(inputChars) || 0,
      Number(promptChars) || 0,
      Number(outputChars) || 0,
      Number(added) || 0,
      Number(deduped) || 0,
      Number(superseded) || 0,
      Number(loopsChanged) || 0,
      Math.max(0, Math.round(Number(ms) || 0)),
      Number(at) || Date.now(),
    );
    db.prepare(`
      DELETE FROM digest_runs
      WHERE scope = ? AND id NOT IN (
        SELECT id FROM digest_runs WHERE scope = ? ORDER BY id DESC LIMIT 60
      )
    `).run(scope, scope);
  }

  function listRecentDigestRuns(scope, { limit = 15 } = {}) {
    const rows = db.prepare(`
      SELECT id, reason, status, turns, input_chars, prompt_chars, output_chars, added, deduped, superseded, loops_changed, ms, at
      FROM digest_runs
      WHERE scope = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(scope, Math.max(1, Number(limit) || 15));
    return rows.map((r) => {
      const promptChars = Number(r.prompt_chars) || 0;
      const outputChars = Number(r.output_chars) || 0;
      return {
        id: r.id,
        reason: r.reason,
        status: r.status,
        turns: Number(r.turns) || 0,
        inputChars: Number(r.input_chars) || 0,
        promptChars,
        outputChars,
        estTokensIn: Math.round(promptChars * 0.72),
        estTokensOut: Math.round(outputChars * 0.72),
        added: Number(r.added) || 0,
        deduped: Number(r.deduped) || 0,
        superseded: Number(r.superseded) || 0,
        loopsChanged: Number(r.loops_changed) || 0,
        ms: Number(r.ms) || 0,
        at: Number(r.at) || 0,
      };
    });
  }

  function getSessionDirtyIds(scope, sessionTag) {
    if (!sessionTag) return new Set();
    const rows = db.prepare('SELECT picked_json FROM recall_traces WHERE scope = ? AND session_tag = ?').all(scope, sessionTag);
    const ids = new Set();
    for (const r of rows) {
      try {
        for (const id of JSON.parse(r.picked_json || '[]')) ids.add(String(id));
      } catch { /* ignore */ }
    }
    return ids;
  }

  function getCooldownIds(scope, { rounds = 3 } = {}) {
    if (!(rounds > 0)) return new Set();
    const rows = db.prepare('SELECT picked_json FROM recall_traces WHERE scope = ? ORDER BY id DESC LIMIT ?').all(scope, rounds);
    const ids = new Set();
    for (const r of rows) {
      try {
        for (const id of JSON.parse(r.picked_json || '[]')) ids.add(String(id));
      } catch { /* ignore */ }
    }
    return ids;
  }

  function updateScopeState(scope, patch) {
    ensureScopeState(scope);
    const allowed = [
      'resident_version', 'last_digest_at', 'last_rotate_at', 'handoff_json',
      'session_tag', 'resident_injected_version', 'handoff_shown', 'handoff_last_shown_at',
      'wakes_since_resident', 'resident_injected_at',
    ];
    const sets = [];
    const vals = [];
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        sets.push(`${k} = ?`);
        vals.push(patch[k]);
      }
    }
    if (!sets.length) return;
    vals.push(scope);
    db.prepare(`UPDATE scope_state SET ${sets.join(', ')} WHERE scope = ?`).run(...vals);
  }

  function getStats(scope) {
    const counts = db.prepare('SELECT state, COUNT(*) AS cnt FROM memories WHERE scope = ? GROUP BY state').all(scope);
    const byState = Object.fromEntries(counts.map((c) => [c.state, c.cnt]));
    const openLoops = db.prepare("SELECT COUNT(*) AS cnt FROM open_loops WHERE scope = ? AND status = 'open'").get(scope)?.cnt ?? 0;
    const pendingInbox = db.prepare('SELECT COUNT(*) AS cnt FROM inbox_turns WHERE scope = ? AND digested = 0').get(scope)?.cnt ?? 0;
    const digestCount = db.prepare('SELECT COUNT(*) AS cnt FROM digests WHERE scope = ?').get(scope)?.cnt ?? 0;
    return {
      resident: byState.resident ?? 0,
      event: byState.event ?? 0,
      archived: byState.archived ?? 0,
      openLoops,
      pendingInbox,
      digests: digestCount,
    };
  }

  return {
    db,
    close: () => db.close(),
    inTx,
    ensureScopeState,
    updateScopeState,
    listMemories,
    upsertMemories,
    upsertOpenLoops,
    listOpenLoops,
    appendInboxTurn,
    getPendingInbox,
    getPendingInboxStats,
    listScopesWithPendingInbox,
    markInboxDigested,
    upsertDigest,
    getRecentDigests,
    searchFtsEvents,
    boostRecallHits,
    recordRecallTrace,
    listRecentRecallTraces,
    recordDigestRun,
    listRecentDigestRuns,
    getSessionDirtyIds,
    getCooldownIds,
    getStats,
  };
}
