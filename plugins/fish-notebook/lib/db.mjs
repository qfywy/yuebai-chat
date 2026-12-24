// 月白的手账本独立存储层（Node 24 原生 node:sqlite + WAL，单文件零耦合）。
// 四张表职责严格分离：
//   - entries    : 正式手账页（每业务日最多 1 页，按 04:00 切日）
//   - jots       : 零碎小本本（白天随手记仇/涂鸦，前端与手账分开展示）
//   - page_notes : 用户贴在手账页角的小纸条（下次唤醒递给月白，实现双向留言）
//   - reminders  : 已提醒过补写的 biz_date，保证每个缺页日最多提醒 1 次

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const VALID_MOODS = ['lazy', 'happy', 'quiet', 'poke', 'miss', 'sigh'];

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function hydrateEntry(row) {
  if (!row) return null;
  return {
    id: row.id,
    bizDate: row.biz_date,
    status: row.status,
    source: row.source || 'model',
    mood: row.mood || null,
    title: row.title || null,
    content: row.content || null,
    psNote: row.ps_note || null,
    angle: row.angle || null,
    anchors: safeJsonParse(row.anchors_json, []),
    skipReason: row.skip_reason || null,
    meta: safeJsonParse(row.meta_json, {}),
    informed: row.informed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateJot(row) {
  if (!row) return null;
  return {
    id: row.id,
    bizDate: row.biz_date,
    text: row.text,
    mood: row.mood || null,
    createdAt: row.created_at,
  };
}

function hydrateNote(row) {
  if (!row) return null;
  return {
    id: row.id,
    entryId: row.entry_id,
    bizDate: row.biz_date,
    text: row.text,
    seen: row.seen === 1,
    createdAt: row.created_at,
  };
}

export function openNotebookDb(dbFile, { readonly = false } = {}) {
  if (!readonly) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  }
  const db = new DatabaseSync(dbFile, readonly ? { readOnly: true } : {});
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!readonly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        biz_date     TEXT NOT NULL UNIQUE,
        status       TEXT NOT NULL,
        source       TEXT NOT NULL DEFAULT 'model',
        mood         TEXT,
        title        TEXT,
        content      TEXT,
        ps_note      TEXT,
        angle        TEXT,
        anchors_json TEXT,
        skip_reason  TEXT,
        meta_json    TEXT,
        informed     INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_entries_status_date
        ON entries(status, biz_date DESC);

      CREATE TABLE IF NOT EXISTS jots (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        biz_date     TEXT NOT NULL,
        text         TEXT NOT NULL,
        mood         TEXT,
        created_at   INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jots_date
        ON jots(biz_date DESC, id DESC);

      CREATE TABLE IF NOT EXISTS page_notes (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id     INTEGER NOT NULL,
        biz_date     TEXT NOT NULL,
        text         TEXT NOT NULL,
        seen         INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_page_notes_entry
        ON page_notes(entry_id, id ASC);

      CREATE INDEX IF NOT EXISTS idx_page_notes_unseen
        ON page_notes(seen, id ASC);

      CREATE TABLE IF NOT EXISTS reminders (
        biz_date     TEXT PRIMARY KEY,
        reminded_at  INTEGER NOT NULL
      );
    `);
  }

  function getEntryByDate(bizDate) {
    const row = db.prepare('SELECT * FROM entries WHERE biz_date = ?').get(String(bizDate));
    return hydrateEntry(row);
  }

  function getEntryById(id) {
    const row = db.prepare('SELECT * FROM entries WHERE id = ?').get(Number(id));
    return hydrateEntry(row);
  }

  function upsertEntry({
    bizDate,
    status,
    source = 'model',
    mood = null,
    title = null,
    content = null,
    psNote = null,
    angle = null,
    anchors = [],
    skipReason = null,
    meta = {},
    informed = 1,
    now = Date.now(),
  }) {
    const d = String(bizDate);
    const prev = db.prepare('SELECT id, created_at FROM entries WHERE biz_date = ?').get(d);
    const anchorsJson = JSON.stringify(Array.isArray(anchors) ? anchors : []);
    const metaJson = JSON.stringify(meta && typeof meta === 'object' ? meta : {});
    if (prev) {
      db.prepare(`
        UPDATE entries
        SET status = ?, source = ?, mood = ?, title = ?, content = ?, ps_note = ?,
            angle = ?, anchors_json = ?, skip_reason = ?, meta_json = ?, informed = ?, updated_at = ?
        WHERE biz_date = ?
      `).run(
        String(status),
        String(source),
        mood ? String(mood) : null,
        title ? String(title) : null,
        content ? String(content) : null,
        psNote ? String(psNote) : null,
        angle ? String(angle) : null,
        anchorsJson,
        skipReason ? String(skipReason) : null,
        metaJson,
        informed ? 1 : 0,
        Number(now),
        d,
      );
    } else {
      db.prepare(`
        INSERT INTO entries (
          biz_date, status, source, mood, title, content, ps_note,
          angle, anchors_json, skip_reason, meta_json, informed, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        d,
        String(status),
        String(source),
        mood ? String(mood) : null,
        title ? String(title) : null,
        content ? String(content) : null,
        psNote ? String(psNote) : null,
        angle ? String(angle) : null,
        anchorsJson,
        skipReason ? String(skipReason) : null,
        metaJson,
        informed ? 1 : 0,
        Number(now),
        Number(now),
      );
    }
    return getEntryByDate(d);
  }

  function listWrittenMonths() {
    const rows = db.prepare(`
      SELECT DISTINCT substr(biz_date, 1, 7) AS month
      FROM entries
      WHERE status = 'written'
      ORDER BY month DESC
    `).all();
    return rows.map((r) => String(r.month)).filter(Boolean);
  }

  function listWrittenEntries({ month = '', limit = 30 } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 30));
    const m = String(month ?? '').trim();
    const rows = /^\d{4}-\d{2}$/.test(m)
      ? db.prepare(`
          SELECT * FROM entries
          WHERE status = 'written' AND biz_date LIKE ?
          ORDER BY biz_date DESC
          LIMIT ?
        `).all(`${m}-%`, lim)
      : db.prepare(`
          SELECT * FROM entries
          WHERE status = 'written'
          ORDER BY biz_date DESC
          LIMIT ?
        `).all(lim);
    return rows.map(hydrateEntry);
  }

  function listRecentWritten(limit = 2, excludeBizDate = '') {
    const lim = Math.max(1, Number(limit) || 2);
    const rows = excludeBizDate
      ? db.prepare(`
          SELECT * FROM entries
          WHERE status = 'written' AND biz_date != ?
          ORDER BY biz_date DESC
          LIMIT ?
        `).all(String(excludeBizDate), lim)
      : db.prepare(`
          SELECT * FROM entries
          WHERE status = 'written'
          ORDER BY biz_date DESC
          LIMIT ?
        `).all(lim);
    return rows.map(hydrateEntry);
  }

  function listAllLogs(limit = 60) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 60));
    const rows = db.prepare('SELECT * FROM entries ORDER BY biz_date DESC LIMIT ?').all(lim);
    return rows.map(hydrateEntry);
  }

  function listUninformedEntries(limit = 2) {
    const rows = db.prepare(`
      SELECT * FROM entries
      WHERE status = 'written' AND informed = 0
      ORDER BY biz_date DESC
      LIMIT ?
    `).all(Math.max(1, Number(limit) || 2));
    return rows.map(hydrateEntry);
  }

  function markEntriesInformed(ids) {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite);
    if (!list.length) return;
    const stmt = db.prepare('UPDATE entries SET informed = 1 WHERE id = ?');
    for (const id of list) stmt.run(id);
  }

  function addJot({ bizDate, text, mood = null, now = Date.now() }) {
    const res = db.prepare(`
      INSERT INTO jots (biz_date, text, mood, created_at)
      VALUES (?, ?, ?, ?)
    `).run(String(bizDate), String(text), mood ? String(mood) : null, Number(now));
    const row = db.prepare('SELECT * FROM jots WHERE id = ?').get(Number(res.lastInsertRowid));
    return hydrateJot(row);
  }

  function countJotsByDate(bizDate) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM jots WHERE biz_date = ?').get(String(bizDate));
    return Number(row?.cnt) || 0;
  }

  function countJots() {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM jots').get();
    return Number(row?.cnt) || 0;
  }

  function listJotsByDate(bizDate) {
    const rows = db.prepare('SELECT * FROM jots WHERE biz_date = ? ORDER BY id ASC').all(String(bizDate));
    return rows.map(hydrateJot);
  }

  function listJots({ limit = 50, bizDate = '' } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const d = String(bizDate ?? '').trim();
    const rows = /^\d{4}-\d{2}-\d{2}$/.test(d)
      ? db.prepare('SELECT * FROM jots WHERE biz_date = ? ORDER BY id DESC LIMIT ?').all(d, lim)
      : db.prepare('SELECT * FROM jots ORDER BY created_at DESC, id DESC LIMIT ?').all(lim);
    return rows.map(hydrateJot);
  }

  function deleteJot(id) {
    const res = db.prepare('DELETE FROM jots WHERE id = ?').run(Number(id));
    return Number(res.changes) > 0;
  }

  function addPageNote({ entryId, bizDate, text, now = Date.now() }) {
    const res = db.prepare(`
      INSERT INTO page_notes (entry_id, biz_date, text, seen, created_at)
      VALUES (?, ?, ?, 0, ?)
    `).run(Number(entryId), String(bizDate), String(text), Number(now));
    const row = db.prepare('SELECT * FROM page_notes WHERE id = ?').get(Number(res.lastInsertRowid));
    return hydrateNote(row);
  }

  function deletePageNote(id) {
    const res = db.prepare('DELETE FROM page_notes WHERE id = ?').run(Number(id));
    return Number(res.changes) > 0;
  }

  function listNotesByEntryIds(entryIds) {
    const ids = (Array.isArray(entryIds) ? entryIds : []).map(Number).filter(Number.isFinite);
    const map = new Map();
    if (!ids.length) return map;
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT * FROM page_notes
      WHERE entry_id IN (${placeholders})
      ORDER BY id ASC
    `).all(...ids);
    for (const r of rows) {
      const note = hydrateNote(r);
      if (!map.has(note.entryId)) map.set(note.entryId, []);
      map.get(note.entryId).push(note);
    }
    return map;
  }

  function listUnseenPageNotes(limit = 5) {
    const rows = db.prepare(`
      SELECT * FROM page_notes
      WHERE seen = 0
      ORDER BY id ASC
      LIMIT ?
    `).all(Math.max(1, Number(limit) || 5));
    return rows.map(hydrateNote);
  }

  function markPageNotesSeen(ids) {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite);
    if (!list.length) return;
    const stmt = db.prepare('UPDATE page_notes SET seen = 1 WHERE id = ?');
    for (const id of list) stmt.run(id);
  }

  function isReminded(bizDate) {
    const row = db.prepare('SELECT biz_date FROM reminders WHERE biz_date = ?').get(String(bizDate));
    return Boolean(row);
  }

  function markReminded(bizDate, now = Date.now()) {
    db.prepare(`
      INSERT OR REPLACE INTO reminders (biz_date, reminded_at)
      VALUES (?, ?)
    `).run(String(bizDate), Number(now));
  }

  function close() {
    try { db.close(); } catch { /* ignore */ }
  }

  return {
    db,
    close,
    getEntryByDate,
    getEntryById,
    upsertEntry,
    listWrittenMonths,
    listWrittenEntries,
    listRecentWritten,
    listAllLogs,
    listUninformedEntries,
    markEntriesInformed,
    addJot,
    countJotsByDate,
    countJots,
    listJotsByDate,
    listJots,
    deleteJot,
    addPageNote,
    deletePageNote,
    listNotesByEntryIds,
    listUnseenPageNotes,
    markPageNotesSeen,
    isReminded,
    markReminded,
  };
}
