// 记忆内容的后端：把 memory-v2 的记忆库摊开给设置页改。
//
// 只服务 memory-v2 这一个插件，但不想把「记忆库长什么样」的知识塞进通用插件接口里：
// 通用接口只知道 plugins/<id>，不知道 SQLite 里的表结构。
//
// 写入是整份替换，字段由前端原样带回 —— 单人自用，不做版本合并；
// 真要并发改，那是多用户阶段的事。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadFriends, friendIdFromKey } from '../../friends.js';

const V2_STATE_TO_ZH = Object.freeze({ resident: '常驻', event: '事件', archived: '归档' });
const ZH_TO_V2_STATE = Object.freeze({ '常驻': 'resident', '事件': 'event', '归档': 'archived' });

async function openV2Store(root) {
  const dbPath = path.join(root, 'plugins', 'memory-v2', 'data', 'memory.db');
  if (!fs.existsSync(dbPath)) {
    throw httpError(404, '还没有 memory-v2 数据库（先跑一次 migrate-v1.mjs 或启用插件聊一轮）');
  }
  const dbMod = await import(pathToFileURL(path.join(root, 'plugins', 'memory-v2', 'lib', 'db.mjs')).href);
  return { store: dbMod.openMemoryDb(dbPath), dbPath };
}

function pickV2Scope(store, requested = '') {
  if (requested) return String(requested);
  const row = store.db.prepare("SELECT scope FROM scope_state WHERE scope LIKE 'private:%' AND scope NOT LIKE 'private:friend:%' ORDER BY last_rotate_at DESC, last_digest_at DESC LIMIT 1").get()
    ?? store.db.prepare('SELECT scope FROM scope_state ORDER BY last_rotate_at DESC, last_digest_at DESC LIMIT 1').get()
    ?? store.db.prepare('SELECT scope FROM memories LIMIT 1').get();
  return row?.scope ?? 'private:owner';
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = Number(status) || 500;
  return error;
}

export default {
  id: 'memory-content',
  routes: [
    {
      method: 'GET',
      path: '/api/plugins/memory-v2/content',
      async handler({ root, config, url }) {
        const { store, dbPath } = await openV2Store(root);
        try {
          const reqScope = url?.searchParams?.get('scope') ?? '';
          const scope = pickV2Scope(store, reqScope);
          const rows = store.listMemories(scope);
          const items = rows.map((r) => ({
            id: r.id,
            text: r.text,
            state: V2_STATE_TO_ZH[r.state] ?? '事件',
            kind: r.kind,
            key: r.mem_key,
            at: r.event_date,
            s0: r.s0,
          }));
          const openLoops = store.db.prepare('SELECT * FROM open_loops WHERE scope = ? ORDER BY status DESC, updated_at DESC').all(scope)
            .map((l) => ({ id: l.id, title: l.title, detail: l.detail, status: l.status, updatedAt: l.updated_at }));
          const digests = store.db.prepare('SELECT * FROM digests WHERE scope = ? ORDER BY day_key DESC LIMIT 14').all(scope)
            .map((d) => ({ id: d.id, dayKey: d.day_key, summary: d.summary }));
          const stats = store.getStats(scope);
          const recallTraces = typeof store.listRecentRecallTraces === 'function'
            ? store.listRecentRecallTraces(scope, { limit: 15 })
            : [];
          const digestRuns = typeof store.listRecentDigestRuns === 'function'
            ? store.listRecentDigestRuns(scope, { limit: 15 })
            : [];
          const rawScopes = new Set([scope]);
          for (const r of store.db.prepare('SELECT DISTINCT scope FROM scope_state').all()) rawScopes.add(String(r.scope));
          for (const r of store.db.prepare('SELECT DISTINCT scope FROM memories').all()) rawScopes.add(String(r.scope));
          const friendsById = new Map(loadFriends(root).map((f) => [f.id, f]));
          for (const f of friendsById.values()) {
            if (f.plugins?.['memory-v2'] !== false) rawScopes.add(`private:friend:${f.id}`);
          }
          const cfg = typeof config === 'function' ? (config() ?? {}) : {};
          const roomLabels = new Map();
          for (const [roomId, spec] of Object.entries(cfg.rooms ?? {})) {
            const roomName = roomId === 'main' ? '茶水间' : `群 ${roomId}`;
            for (const m of (Array.isArray(spec?.members) ? spec.members : [])) {
              const aid = String(m?.agent ?? '').trim();
              if (!aid) continue;
              const name = String(m?.label ?? aid).trim();
              roomLabels.set(`group:${roomId}.${aid}`, `${roomName} · ${name}`);
            }
          }
          const scopeList = [...rawScopes].filter(Boolean);
          const privateMains = scopeList.filter((s) => !friendIdFromKey(s) && !s.startsWith('group:'));
          const scopes = scopeList.map((s) => {
            const fid = friendIdFromKey(s);
            const f = fid ? friendsById.get(fid) : null;
            if (fid) return { scope: s, label: f ? `${f.name}（好友）` : `好友 ${fid}` };
            if (s.startsWith('group:')) {
              const mapped = roomLabels.get(s);
              if (mapped) return { scope: s, label: mapped };
              const rest = s.slice(6);
              const dot = rest.indexOf('.');
              if (dot > 0) {
                const roomId = rest.slice(0, dot);
                const who = rest.slice(dot + 1);
                return { scope: s, label: `${roomId === 'main' ? '茶水间' : `群 ${roomId}`} · ${who}` };
              }
              return { scope: s, label: `群聊 · ${rest}` };
            }
            const label = privateMains.length > 1
              ? `月白（主会话 · ${s.replace(/^private:/, '')}）`
              : '月白（主会话）';
            return { scope: s, label };
          });
          return { file: dbPath, scope, scopes, stats, items, openLoops, digests, recallTraces, digestRuns };
        } finally {
          store.close();
        }
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/memory-v2/content',
      async handler({ root, body, log }) {
        const { store } = await openV2Store(root);
        try {
          const scope = pickV2Scope(store, body?.scope ?? '');
          const now = Date.now();
          let updatedItems = 0;
          let updatedLoops = 0;
          let updatedDigests = 0;
          const ftsPending = [];

          store.inTx(() => {
            let residentChanged = false;

            if (Array.isArray(body?.items)) {
              const getOld = store.db.prepare('SELECT * FROM memories WHERE id = ? AND scope = ?');
              const updMem = store.db.prepare('UPDATE memories SET text = ?, state = ?, updated_at = ? WHERE id = ?');
              const delFts = store.db.prepare('DELETE FROM memories_fts WHERE mem_id = ?');

              for (const raw of body.items) {
                const id = String(raw?.id ?? '');
                const old = getOld.get(id, scope);
                if (!old) continue;
                const text = String(raw.text ?? old.text ?? '').replace(/\s+/g, ' ').trim();
                const state = ZH_TO_V2_STATE[raw.state] ?? (['resident', 'event', 'archived'].includes(raw.state) ? raw.state : old.state);
                if (text === old.text && state === old.state) continue;
                updMem.run(text, state, now, id);
                delFts.run(id);
                if (state !== 'archived' && !old.superseded_by) {
                  let terms = [];
                  try { terms = JSON.parse(old.terms_json || '[]'); } catch { /* ignore */ }
                  ftsPending.push({ id, text, terms });
                }
                if (old.state === 'resident' || state === 'resident') residentChanged = true;
                updatedItems += 1;
              }
            }

            if (Array.isArray(body?.openLoops)) {
              const updLoop = store.db.prepare('UPDATE open_loops SET title = ?, detail = ?, status = ?, updated_at = ? WHERE id = ? AND scope = ?');
              for (const raw of body.openLoops) {
                const id = String(raw?.id ?? '');
                const title = String(raw?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 48);
                if (!id || !title) continue;
                const detail = String(raw?.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
                const status = ['open', 'done', 'dropped'].includes(raw?.status) ? raw.status : 'open';
                updLoop.run(title, detail, status, now, id, scope);
                updatedLoops += 1;
              }
            }

            if (Array.isArray(body?.digests)) {
              const updDig = store.db.prepare('UPDATE digests SET summary = ?, created_at = ? WHERE id = ? AND scope = ?');
              for (const raw of body.digests) {
                const id = Number(raw?.id);
                if (!Number.isFinite(id)) continue;
                const summary = String(raw?.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 320);
                updDig.run(summary, now, id, scope);
                updatedDigests += 1;
              }
            }

            if (residentChanged) {
              store.db.prepare('UPDATE scope_state SET resident_version = resident_version + 1 WHERE scope = ?').run(scope);
            }
          });

          // 只有真正改动了非归档记忆文本时，才按需加载分词表重建 FTS5（不改记忆就不占控制台堆内存）
          if (ftsPending.length) {
            const tokMod = await import(pathToFileURL(path.join(root, 'plugins', 'memory-v2', 'lib', 'tokenizer.mjs')).href);
            const dict = tokMod.loadZhDict();
            const insFts = store.db.prepare('INSERT INTO memories_fts(mem_id, scope, body, terms) VALUES (?, ?, ?, ?)');
            store.inTx(() => {
              for (const row of ftsPending) {
                insFts.run(row.id, scope, tokMod.ftsTokenString(row.text, dict), tokMod.ftsTokenString(row.terms.join(' '), dict));
              }
            });
          }

          const stats = store.getStats(scope);
          log?.(`[memory-v2] 设置页改了记忆库（${scope}）：条目改 ${updatedItems}，悬念 ${updatedLoops}，摘要 ${updatedDigests}`);
          return { ok: true, items: stats.resident + stats.event + stats.archived, updatedItems, updatedLoops, updatedDigests };
        } finally {
          store.close();
        }
      },
    },
  ],
};
