// 全屋极简快搜（Ctrl+K）后端：单文件只读聚合接口，零写入、零同步索引、零插件耦合。
//
// 为什么不建跨插件 FTS5 总索引库：
//   1. 各插件保持彻底独立，删/停任何一个插件都不影响搜索，也不会引入双写耦合；
//   2. 个人本地聊天+手账+剪报几年也就几 MB，Node 24 只读 SQLite LIKE + mtime 缓存扫 JSONL
//      仅需 ~5-15ms，且天然支持任意 1~2 个中文字精确子串匹配与空格多词 AND 搜索。
//
// 路由：
//   GET /api/search?q=关键词&type=all|chat|notebook|jot|bookmark|memory&limit=30
//   GET /api/search/context?file=turns.jsonl&line=184&radius=2

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readPersonaMeta } from '../../persona-meta.js';

const BJ_OFFSET_MS = 8 * 3600_000;
const VALID_TYPES = new Set(['chat', 'notebook', 'jot', 'bookmark', 'memory']);
const TURN_FILE_RE = /^turns\.jsonl(\.\d+)?$/;

// 按文件 mtime+size 轻量缓存 JSONL 解析结果，连续打字搜同一批文件时直接命中内存（<1ms）。
const jsonlCache = new Map(); // file -> { sig, rows }

function httpError(status, message) {
  const err = new Error(message);
  err.status = Number(status) || 500;
  return err;
}

function bjDateOf(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function parseTimestamp(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(v);
  if (Number.isFinite(n) && n > 1e11) return n;
  const parsed = Date.parse(String(v ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseTerms(raw) {
  return String(raw ?? '')
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 5);
}

function matchesAllTerms(text, lowerTerms) {
  if (!text || !lowerTerms.length) return false;
  const low = String(text).toLowerCase();
  for (const t of lowerTerms) {
    if (!low.includes(t)) return false;
  }
  return true;
}

function makeSnippet(text, lowerTerms, radius = 38) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const low = clean.toLowerCase();
  let hitIdx = -1;
  let hitLen = 0;
  for (const t of lowerTerms) {
    const idx = low.indexOf(t);
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) {
      hitIdx = idx;
      hitLen = t.length;
    }
  }
  if (hitIdx < 0) return clean.length > radius * 2 ? `${clean.slice(0, radius * 2)}…` : clean;
  const start = Math.max(0, hitIdx - radius);
  const end = Math.min(clean.length, hitIdx + hitLen + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function clipFull(text, max = 400) {
  const clean = String(text ?? '').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function readJsonlCached(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    jsonlCache.delete(file);
    return [];
  }
  const sig = `${stat.mtimeMs}:${stat.size}`;
  const cached = jsonlCache.get(file);
  if (cached && cached.sig === sig) return cached.rows;

  const rows = [];
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        rows.push({ lineNo: i + 1, data: JSON.parse(line) });
      } catch {
        // 忽略损坏单行
      }
    }
  } catch {
    return [];
  }
  jsonlCache.set(file, { sig, rows });
  return rows;
}

function readJsonSafe(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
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
  // turns.jsonl 最新放前，轮转文件按时间戳倒序
  names.sort((a, b) => {
    if (a === 'turns.jsonl') return -1;
    if (b === 'turns.jsonl') return 1;
    const ta = Number(a.split('.').pop()) || 0;
    const tb = Number(b.split('.').pop()) || 0;
    return tb - ta;
  });
  return names.map((name) => ({ name, full: path.join(stateDir, name) }));
}

function extractWebchatText(entry) {
  const parts = Array.isArray(entry?.parts) ? entry.parts : [];
  const texts = [];
  for (const p of parts) {
    if (p?.type === 'text' && p.text) texts.push(String(p.text));
    else if (p?.type === 'doodle' && p.title) texts.push(`[涂鸦] ${p.title}`);
  }
  return texts.join('\n').trim();
}

function isPrimaryPrivateTurn(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.kind && rec.kind !== 'private') return false;
  const key = String(rec.key ?? '');
  if (!key) return true;
  if (key.includes(':group:') || key.includes('friend:')) return false;
  return true;
}

function searchChat(root, lowerTerms, personaName = '伙伴') {
  const results = [];

  // 1) 近期 WebChat 历史（支持直接定位滚动到原气泡）
  const wcFile = path.join(root, 'state', 'webchat-history.jsonl');
  const wcRows = readJsonlCached(wcFile);
  let minWebchatAt = Infinity;
  const wcSeenSig = new Set();

  for (const { data: entry } of wcRows) {
    if (!entry || entry.room || entry.contactId) continue;
    if (entry.role !== 'user' && entry.role !== 'agent') continue;
    const at = parseTimestamp(entry.at);
    if (at > 0 && at < minWebchatAt) minWebchatAt = at;
    const text = extractWebchatText(entry);
    if (!text) continue;
    const quoteText = entry.quote?.text ? String(entry.quote.text) : '';
    const searchable = quoteText ? `${text}\n${quoteText}` : text;
    if (!matchesAllTerms(searchable, lowerTerms)) continue;

    wcSeenSig.add(`${Math.floor(at / 10000)}:${entry.role}`);
    results.push({
      id: `chat:wc:${entry.messageId || at}`,
      type: 'chat',
      subType: entry.role === 'user' ? 'user' : 'agent',
      at,
      date: bjDateOf(at),
      title: entry.role === 'user' ? '我' : personaName,
      snippet: makeSnippet(text, lowerTerms),
      fullText: clipFull(text),
      meta: {
        jump: {
          kind: 'chat-bubble',
          messageId: entry.messageId || null,
          at,
        },
      },
    });
  }

  // 2) 全量长期归档 turns.jsonl（补齐滚出 400 条的历史与 QQ 历史；点中可展开前后 ±2 轮上下文）
  const turnFiles = listTurnFiles(root);
  for (const { name, full } of turnFiles) {
    const rows = readJsonlCached(full);
    for (const { lineNo, data: rec } of rows) {
      if (!isPrimaryPrivateTurn(rec)) continue;
      const at = parseTimestamp(rec.at);
      // 处于 webchat-history 覆盖时段内的记录跳过，避免与上面的可跳气泡重复
      if (Number.isFinite(minWebchatAt) && at >= minWebchatAt - 5000) continue;

      const isSystemProactive = rec.wakeReason === 'proactive' && Number(rec.inCount ?? 0) === 0;
      const userText = isSystemProactive ? '' : String(rec.in ?? '').trim();
      const agentText = String(rec.out ?? '').trim();
      if (!userText && !agentText) continue;

      const hitUser = userText && matchesAllTerms(userText, lowerTerms);
      const hitAgent = agentText && matchesAllTerms(agentText, lowerTerms);
      const hitCombined = !hitUser && !hitAgent && userText && agentText
        && matchesAllTerms(`${userText}\n${agentText}`, lowerTerms);
      if (!hitUser && !hitAgent && !hitCombined) continue;

      const primaryRole = hitUser ? 'user' : (hitAgent ? 'agent' : 'turn');
      const primaryText = hitUser
        ? userText
        : (hitAgent ? agentText : `我：${userText}\n${personaName}：${agentText}`);

      results.push({
        id: `chat:${name}:${lineNo}`,
        type: 'chat',
        subType: primaryRole,
        at,
        date: bjDateOf(at),
        title: primaryRole === 'user' ? '我 · 历史归档' : (primaryRole === 'agent' ? `${personaName} · 历史归档` : '对话 · 历史归档'),
        snippet: makeSnippet(primaryText, lowerTerms),
        fullText: clipFull(primaryText),
        meta: {
          jump: {
            kind: 'chat-archive',
            file: name,
            line: lineNo,
            at,
          },
        },
      });
    }
  }

  return results;
}

function searchBookmarks(root, lowerTerms, personaName = '伙伴') {
  const data = readJsonSafe(path.join(root, 'state', 'bookmarks.json'));
  const items = Array.isArray(data?.items) ? data.items : [];
  const results = [];
  for (const it of items) {
    const text = String(it?.text ?? '').trim();
    const tag = String(it?.tag ?? '').trim();
    const ctxText = String(it?.context?.text ?? '').trim();
    const combined = [text, tag, ctxText].filter(Boolean).join('\n');
    if (!matchesAllTerms(combined, lowerTerms)) continue;
    const at = parseTimestamp(it.savedAt || it.at);
    results.push({
      id: `bookmark:${it.id || at}`,
      type: 'bookmark',
      subType: it.role === 'user' ? 'user' : 'agent',
      at,
      date: bjDateOf(at),
      title: `${it.speaker || (it.role === 'user' ? '我' : personaName)}${tag ? ` · #${tag}` : ''}`,
      snippet: makeSnippet(matchesAllTerms(text, lowerTerms) ? text : combined, lowerTerms),
      fullText: clipFull(text),
      meta: {
        tag: tag || null,
        context: ctxText ? clipFull(ctxText, 120) : null,
        jump: {
          kind: 'bookmark',
          id: it.id || null,
          at,
        },
      },
    });
  }
  return results;
}

function openReadOnlyDb(dbFile) {
  if (!fs.existsSync(dbFile)) return null;
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    return db;
  } catch {
    return null;
  }
}

function searchNotebookDb(root, lowerTerms, { wantNotebook, wantJot }) {
  const results = [];
  if (!wantNotebook && !wantJot) return results;
  const dbFile = path.join(root, 'plugins', 'fish-notebook', 'data', 'notebook.db');
  const db = openReadOnlyDb(dbFile);
  if (!db) return results;

  try {
    if (wantNotebook) {
      // 1) 正式手账 entries（仅 status='written'）
      const entries = db.prepare(`
        SELECT id, biz_date, mood, title, content, ps_note, created_at, updated_at
        FROM entries
        WHERE status = 'written'
        ORDER BY biz_date DESC
      `).all();
      for (const row of entries) {
        const combined = [row.title, row.content, row.ps_note, row.biz_date].filter(Boolean).join('\n');
        if (!matchesAllTerms(combined, lowerTerms)) continue;
        const at = parseTimestamp(row.updated_at || row.created_at);
        const body = String(row.content ?? '').trim();
        results.push({
          id: `notebook:entry:${row.id}`,
          type: 'notebook',
          subType: 'entry',
          at,
          date: row.biz_date || bjDateOf(at),
          title: row.title ? `${row.biz_date} · ${row.title}` : `${row.biz_date} 手账`,
          snippet: makeSnippet(matchesAllTerms(body, lowerTerms) ? body : combined, lowerTerms),
          fullText: clipFull(body),
          meta: {
            mood: row.mood || null,
            bizDate: row.biz_date,
            psNote: row.ps_note || null,
            jump: {
              kind: 'notebook',
              entryId: row.id,
              bizDate: row.biz_date,
            },
          },
        });
      }

      // 2) 手账页角留言 page_notes
      const notes = db.prepare(`
        SELECT id, entry_id, biz_date, text, created_at
        FROM page_notes
        ORDER BY created_at DESC
      `).all();
      for (const row of notes) {
        if (!matchesAllTerms(row.text, lowerTerms)) continue;
        const at = parseTimestamp(row.created_at);
        results.push({
          id: `notebook:note:${row.id}`,
          type: 'notebook',
          subType: 'page_note',
          at,
          date: row.biz_date || bjDateOf(at),
          title: `${row.biz_date} · 页角便条`,
          snippet: makeSnippet(row.text, lowerTerms),
          fullText: clipFull(row.text),
          meta: {
            bizDate: row.biz_date,
            jump: {
              kind: 'notebook',
              entryId: row.entry_id,
              bizDate: row.biz_date,
            },
          },
        });
      }
    }

    if (wantJot) {
      const jots = db.prepare(`
        SELECT id, biz_date, text, mood, created_at
        FROM jots
        ORDER BY created_at DESC
      `).all();
      for (const row of jots) {
        if (!matchesAllTerms(row.text, lowerTerms)) continue;
        const at = parseTimestamp(row.created_at);
        results.push({
          id: `jot:${row.id}`,
          type: 'jot',
          subType: 'jot',
          at,
          date: row.biz_date || bjDateOf(at),
          title: `${row.biz_date} · 小本本`,
          snippet: makeSnippet(row.text, lowerTerms),
          fullText: clipFull(row.text),
          meta: {
            mood: row.mood || null,
            bizDate: row.biz_date,
            jump: {
              kind: 'jot',
              jotId: row.id,
              bizDate: row.biz_date,
            },
          },
        });
      }
    }
  } catch {
    // 表结构变更或库异常时静默跳过，不拖垮全屋搜索
  } finally {
    db.close();
  }
  return results;
}

function searchMemoryDb(root, lowerTerms) {
  const results = [];
  const dbFile = path.join(root, 'plugins', 'memory-v2', 'data', 'memory.db');
  const db = openReadOnlyDb(dbFile);
  if (!db) return results;

  try {
    // 选主私聊 scope（排除 friend: 与 group:）
    const scopeRow = db.prepare(`
      SELECT scope FROM scope_state
      WHERE scope LIKE 'private:%' AND scope NOT LIKE '%friend:%'
      ORDER BY last_digest_at DESC, last_rotate_at DESC
      LIMIT 1
    `).get() ?? db.prepare(`
      SELECT scope FROM memories
      WHERE scope LIKE 'private:%' AND scope NOT LIKE '%friend:%'
      LIMIT 1
    `).get();
    const scope = scopeRow?.scope || '';
    if (!scope) return results;

    // 1) 按日摘要 digests（最适合回忆“哪天聊过某事”）
    const digests = db.prepare(`
      SELECT id, day_key, summary, to_at, created_at
      FROM digests
      WHERE scope = ?
      ORDER BY day_key DESC
    `).all(scope);
    for (const row of digests) {
      const combined = `${row.day_key}\n${row.summary}`;
      if (!matchesAllTerms(combined, lowerTerms)) continue;
      const at = parseTimestamp(row.to_at || row.created_at);
      results.push({
        id: `memory:digest:${row.id}`,
        type: 'memory',
        subType: 'digest',
        at,
        date: row.day_key || bjDateOf(at),
        title: `${row.day_key} · 当日摘要`,
        snippet: makeSnippet(row.summary, lowerTerms),
        fullText: clipFull(row.summary),
        meta: {
          dayKey: row.day_key,
          jump: {
            kind: 'memory',
            tab: 'digests',
            dayKey: row.day_key,
          },
        },
      });
    }

    // 2) 活跃记忆 memories（排除 archived 旧记录）
    const mems = db.prepare(`
      SELECT id, kind, state, mem_key, text, event_date, updated_at, created_at
      FROM memories
      WHERE scope = ? AND state != 'archived'
      ORDER BY updated_at DESC
    `).all(scope);
    for (const row of mems) {
      const combined = [row.mem_key, row.text, row.event_date].filter(Boolean).join(' ');
      if (!matchesAllTerms(combined, lowerTerms)) continue;
      const at = parseTimestamp(row.updated_at || row.created_at);
      results.push({
        id: `memory:item:${row.id}`,
        type: 'memory',
        subType: row.state === 'resident' ? 'resident' : 'event',
        at,
        date: row.event_date || bjDateOf(at),
        title: row.mem_key ? `记忆 · ${row.mem_key}` : (row.state === 'resident' ? '常驻记忆' : '事件记忆'),
        snippet: makeSnippet(row.text, lowerTerms),
        fullText: clipFull(row.text),
        meta: {
          state: row.state,
          kind: row.kind,
          memKey: row.mem_key || null,
          jump: {
            kind: 'memory',
            tab: 'items',
            id: row.id,
          },
        },
      });
    }

    // 3) 悬着的事 open_loops（仅 open）
    const loops = db.prepare(`
      SELECT id, title, detail, updated_at, created_at
      FROM open_loops
      WHERE scope = ? AND status = 'open'
      ORDER BY updated_at DESC
    `).all(scope);
    for (const row of loops) {
      const combined = [row.title, row.detail].filter(Boolean).join('\n');
      if (!matchesAllTerms(combined, lowerTerms)) continue;
      const at = parseTimestamp(row.updated_at || row.created_at);
      results.push({
        id: `memory:loop:${row.id}`,
        type: 'memory',
        subType: 'open_loop',
        at,
        date: bjDateOf(at),
        title: `悬着的事 · ${row.title}`,
        snippet: makeSnippet(combined, lowerTerms),
        fullText: clipFull(combined),
        meta: {
          jump: {
            kind: 'memory',
            tab: 'loops',
            id: row.id,
          },
        },
      });
    }
  } catch {
    // 静默容错
  } finally {
    db.close();
  }
  return results;
}

function readTurnContext(root, fileName, targetLine, radius) {
  const cleanName = path.basename(String(fileName ?? '').trim());
  if (!TURN_FILE_RE.test(cleanName)) {
    throw httpError(400, '非法归档文件名（仅允许 turns.jsonl 及其轮转文件）');
  }
  const full = path.join(root, 'state', cleanName);
  const rows = readJsonlCached(full).filter(({ data }) => isPrimaryPrivateTurn(data));
  const idx = rows.findIndex((r) => r.lineNo === targetLine);
  if (idx < 0) throw httpError(404, '找不到该历史对话位置');

  const r = Math.max(0, Math.min(6, Number(radius) || 2));
  const start = Math.max(0, idx - r);
  const end = Math.min(rows.length - 1, idx + r);
  const turns = [];
  for (let i = start; i <= end; i += 1) {
    const { lineNo, data: rec } = rows[i];
    const at = parseTimestamp(rec.at);
    const isSystemProactive = rec.wakeReason === 'proactive' && Number(rec.inCount ?? 0) === 0;
    const userText = isSystemProactive ? '' : String(rec.in ?? '').trim();
    const agentText = String(rec.out ?? '').trim();
    turns.push({
      line: lineNo,
      at,
      date: bjDateOf(at),
      userText,
      agentText,
      isTarget: lineNo === targetLine,
    });
  }
  return {
    ok: true,
    file: cleanName,
    targetLine,
    turns,
  };
}

export default {
  id: 'search',
  routes: [
    {
      method: 'GET',
      path: '/api/search',
      handler({ root, url }) {
        const t0 = Date.now();
        const rawQ = String(url?.searchParams?.get('q') ?? '').trim();
        const terms = parseTerms(rawQ);
        const rawType = String(url?.searchParams?.get('type') ?? 'all').trim().toLowerCase();
        const limit = Math.max(1, Math.min(80, Number(url?.searchParams?.get('limit')) || 30));

        if (!terms.length) {
          return {
            ok: true,
            query: '',
            terms: [],
            type: rawType || 'all',
            total: 0,
            counts: { chat: 0, notebook: 0, jot: 0, bookmark: 0, memory: 0 },
            tookMs: Date.now() - t0,
            items: [],
          };
        }

        const lowerTerms = terms.map((t) => t.toLowerCase());
        const wanted = rawType === 'all' || !rawType
          ? new Set(VALID_TYPES)
          : new Set(rawType.split(',').map((s) => s.trim()).filter((s) => VALID_TYPES.has(s)));
        if (!wanted.size) {
          throw httpError(400, 'type 仅支持 all / chat / notebook / jot / bookmark / memory');
        }

        const allHits = [];
        const personaName = readPersonaMeta(root).name || '伙伴';
        // 总是统计全部 5 类命中数（便于前端顶部胶囊直接显示各分类数量），再按 wanted 过滤返回列表
        const chatHits = searchChat(root, lowerTerms, personaName);
        const bmHits = searchBookmarks(root, lowerTerms, personaName);
        const nbHits = searchNotebookDb(root, lowerTerms, { wantNotebook: true, wantJot: true });
        const memHits = searchMemoryDb(root, lowerTerms);

        const notebookOnly = nbHits.filter((x) => x.type === 'notebook');
        const jotOnly = nbHits.filter((x) => x.type === 'jot');

        const counts = {
          chat: chatHits.length,
          notebook: notebookOnly.length,
          jot: jotOnly.length,
          bookmark: bmHits.length,
          memory: memHits.length,
        };

        if (wanted.has('chat')) allHits.push(...chatHits);
        if (wanted.has('notebook')) allHits.push(...notebookOnly);
        if (wanted.has('jot')) allHits.push(...jotOnly);
        if (wanted.has('bookmark')) allHits.push(...bmHits);
        if (wanted.has('memory')) allHits.push(...memHits);

        allHits.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));

        return {
          ok: true,
          query: rawQ,
          terms,
          type: rawType || 'all',
          total: allHits.length,
          counts,
          tookMs: Date.now() - t0,
          items: allHits.slice(0, limit),
        };
      },
    },
    {
      method: 'GET',
      path: '/api/search/context',
      handler({ root, url }) {
        const file = String(url?.searchParams?.get('file') ?? '').trim();
        const line = Number(url?.searchParams?.get('line'));
        const radius = Number(url?.searchParams?.get('radius')) || 2;
        if (!file || !Number.isInteger(line) || line < 1) {
          throw httpError(400, '缺少有效参数 file 与 line');
        }
        return readTurnContext(root, file, line, radius);
      },
    },
  ],
};
