// 「月白的小角落」手账本 & 零碎小本本控制台后端 API：
//   - 正式手账页（entries）与零碎小本本（jots）严格分接口提供，前端彻底分开展示
//   - 支持用户在手账页角贴纸条（page_notes），下次唤醒由 fish-notebook 插件递给月白
//   - 手动补写/重写（admin/run）经由桥的 gateway POST /notebook 转发给插件，控制台进程不直接持 DSH 连接

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setJournalCountForDate } from '../profile-stats-store.js';

function httpError(status, message) {
  const error = new Error(message);
  error.status = Number(status) || 500;
  return error;
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const dbFileOf = (root) => path.join(root, 'plugins', 'fish-notebook', 'data', 'notebook.db');

async function loadDbLib(root) {
  const libPath = path.join(root, 'plugins', 'fish-notebook', 'lib', 'db.mjs');
  if (!fs.existsSync(libPath)) return null;
  return import(pathToFileURL(libPath).href);
}

async function withStore(root, fn, { readonly = false } = {}) {
  const lib = await loadDbLib(root);
  if (!lib) return { available: false, value: null };
  const file = dbFileOf(root);
  if (readonly && !fs.existsSync(file)) {
    return { available: true, empty: true, value: null };
  }
  const store = lib.openNotebookDb(file, { readonly });
  try {
    return { available: true, empty: false, value: await fn(store) };
  } finally {
    store.close();
  }
}

async function callBridgeNotebook(root, payload) {
  const cfg = readJson(path.join(root, 'config.json')) ?? {};
  const g = cfg.gateway ?? {};
  const host = String(g.host ?? '127.0.0.1');
  const port = Number(g.port) || 4101;
  const token = String(g.token ?? '');
  const res = await fetch(`http://${host}:${port}/notebook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(55_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw httpError(res.status, body?.error ?? `桥网关返回 HTTP ${res.status}`);
  return body;
}

export default {
  id: 'notebook',
  routes: [
    // ── 正式手账页（只返 status='written'，自带 months 列表和每页的 userNotes 纸条） ──
    {
      method: 'GET',
      path: '/api/notebook/entries',
      async handler({ root, url }) {
        const month = String(url?.searchParams?.get('month') ?? '').trim();
        const limit = Math.min(200, Math.max(1, Number(url?.searchParams?.get('limit')) || 30));
        const res = await withStore(root, (store) => {
          const months = store.listWrittenMonths();
          const entries = store.listWrittenEntries({ month, limit });
          const notesMap = store.listNotesByEntryIds(entries.map((e) => e.id));
          return {
            months,
            entries: entries.map((e) => ({
              ...e,
              userNotes: notesMap.get(e.id) ?? [],
            })),
          };
        }, { readonly: true });

        if (!res.available) {
          return { ok: true, available: false, month, months: [], total: 0, entries: [] };
        }
        if (res.empty) {
          return { ok: true, available: true, month, months: [], total: 0, entries: [] };
        }
        return {
          ok: true,
          available: true,
          month,
          months: res.value.months,
          total: res.value.entries.length,
          entries: res.value.entries,
        };
      },
    },

    // ── 拼图 B：用户给某页手账贴角落纸条（下次唤醒递给月白） ──
    {
      method: 'POST',
      path: '/api/notebook/entries/note',
      async handler({ root, body, log }) {
        const text = String(body?.text ?? '').replace(/\s+/g, ' ').trim();
        if (!text) throw httpError(400, '纸条内容不能为空');
        if (text.length > 200) throw httpError(400, '纸条最多 200 字');
        const entryId = Number(body?.entryId);
        const bizDate = String(body?.bizDate ?? '').trim();

        const res = await withStore(root, (store) => {
          const entry = Number.isFinite(entryId) && entryId > 0
            ? store.getEntryById(entryId)
            : (bizDate ? store.getEntryByDate(bizDate) : null);
          if (!entry || entry.status !== 'written') {
            throw httpError(404, '找不到对应的手账页');
          }
          const note = store.addPageNote({
            entryId: entry.id,
            bizDate: entry.bizDate,
            text,
          });
          return note;
        });

        if (!res.available) throw httpError(404, '还没安装 fish-notebook 插件');
        log?.(`[fish-notebook] 用户给 ${res.value.bizDate} 手账贴了纸条：${text.slice(0, 40)}`);
        return { ok: true, note: res.value };
      },
    },

    {
      method: 'POST',
      path: '/api/notebook/entries/note/delete',
      async handler({ root, body }) {
        const id = Number(body?.id);
        if (!Number.isFinite(id) || id <= 0) throw httpError(400, '缺少纸条 id');
        const res = await withStore(root, (store) => store.deletePageNote(id));
        if (!res.available) throw httpError(404, '还没安装 fish-notebook 插件');
        return { ok: true, deleted: res.value };
      },
    },

    // ── 零碎小本本（与正式手账完全分离） ──
    {
      method: 'GET',
      path: '/api/notebook/jots',
      async handler({ root, url }) {
        const limit = Math.min(200, Math.max(1, Number(url?.searchParams?.get('limit')) || 50));
        const bizDate = String(url?.searchParams?.get('bizDate') ?? '').trim();
        const res = await withStore(root, (store) => ({
          jots: store.listJots({ limit, bizDate }),
          total: typeof store.countJots === 'function' ? store.countJots() : store.listJots({ limit: 200 }).length,
        }), { readonly: true });
        if (!res.available) return { ok: true, available: false, total: 0, jots: [] };
        if (res.empty) return { ok: true, available: true, total: 0, jots: [] };
        return { ok: true, available: true, total: res.value.total, jots: res.value.jots };
      },
    },

    {
      method: 'POST',
      path: '/api/notebook/jots/delete',
      async handler({ root, body }) {
        const id = Number(body?.id);
        if (!Number.isFinite(id) || id <= 0) throw httpError(400, '缺少小本本条目的 id');
        const res = await withStore(root, (store) => store.deleteJot(id));
        if (!res.available) throw httpError(404, '还没安装 fish-notebook 插件');
        return { ok: true, deleted: res.value };
      },
    },

    // ── 控制台运维：全量运行审计（含 skipped/failed）+ 手动触发试跑/重写 ──
    {
      method: 'GET',
      path: '/api/notebook/admin/logs',
      async handler({ root, url }) {
        const limit = Math.min(200, Math.max(1, Number(url?.searchParams?.get('limit')) || 60));
        const res = await withStore(root, (store) => ({
          entries: store.listAllLogs(limit),
          jots: store.listJots({ limit: 30 }),
        }), { readonly: true });
        if (!res.available) return { ok: true, available: false, entries: [], jots: [] };
        if (res.empty) return { ok: true, available: true, entries: [], jots: [] };
        return { ok: true, available: true, entries: res.value.entries, jots: res.value.jots };
      },
    },

    {
      method: 'POST',
      path: '/api/notebook/admin/run',
      async handler({ root, body, log }) {
        const bizDate = String(body?.bizDate ?? body?.biz_date ?? '').trim();
        if (bizDate && !/^\d{4}-\d{2}-\d{2}$/.test(bizDate)) {
          throw httpError(400, 'bizDate 格式必须是 YYYY-MM-DD');
        }
        const payload = {
          action: 'run',
          ...(bizDate ? { biz_date: bizDate } : {}),
          ...(body?.angle ? { angle: String(body.angle).trim().slice(0, 140) } : {}),
          force: body?.force !== false,
          source: 'manual',
        };
        const out = await callBridgeNotebook(root, payload);
        if (out?.ok && (out?.status === 'written' || out?.status === 'ok')) {
          const dk = String(out?.bizDate ?? out?.biz_date ?? bizDate ?? '').trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(dk)) {
            setJournalCountForDate(root, dk, 1, { log }).catch(() => {});
          }
        }
        log?.(`[fish-notebook] 控制台手动触发写手账（${bizDate || '今天'}）：${out?.ok ? out.status || 'ok' : out?.error || 'fail'}`);
        return out;
      },
    },
  ],
};
