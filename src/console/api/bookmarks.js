// 「碎碎念剪报夹」后端：零侵入聊天主链路，独立维护 state/bookmarks.json。
// 删掉本文件即可彻底移除该能力，不牵连任何其他模块。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readPersonaMeta } from '../../persona-meta.js';

const MAX_BOOKMARKS = 500;

function httpError(status, message) {
  const error = new Error(message);
  error.status = Number(status) || 500;
  return error;
}

const fileOf = (root) => path.join(root, 'state', 'bookmarks.json');

function loadBookmarks(root) {
  const file = fileOf(root);
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    return Array.isArray(data?.items) ? data.items : [];
  } catch {
    return [];
  }
}

function saveBookmarks(root, items) {
  const file = fileOf(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const trimmed = items.slice(0, MAX_BOOKMARKS);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, items: trimmed }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return trimmed;
}

function cleanText(v, max) {
  return String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

export default {
  id: 'bookmarks',
  routes: [
    {
      method: 'GET',
      path: '/api/bookmarks',
      handler({ root, url }) {
        const q = String(url?.searchParams?.get('q') ?? '').trim().toLowerCase();
        let items = loadBookmarks(root);
        items.sort((a, b) => (Number(b.savedAt) || 0) - (Number(a.savedAt) || 0));
        if (q) {
          items = items.filter((it) =>
            String(it.text ?? '').toLowerCase().includes(q)
            || String(it.tag ?? '').toLowerCase().includes(q)
            || String(it.context?.text ?? '').toLowerCase().includes(q)
          );
        }
        return {
          ok: true,
          file: fileOf(root),
          total: items.length,
          items,
        };
      },
    },
    {
      method: 'POST',
      path: '/api/bookmarks',
      handler({ root, body, log }) {
        const text = cleanText(body?.text, 1000);
        if (!text) throw httpError(400, '收藏正文不能为空');

        const role = body?.role === 'user' ? 'user' : 'agent';
        const defaultAgentName = readPersonaMeta(root).name || '伙伴';
        const speaker = cleanText(body?.speaker, 24) || (role === 'user' ? '我' : defaultAgentName);
        const at = Number(body?.at) || Date.now();
        const savedAt = Date.now();
        const tag = cleanText(body?.tag, 20);

        // 可选前一句上下文（引用句或紧邻上一条短对话），用于回看时还原语境。
        let context = null;
        if (body?.context && typeof body.context === 'object') {
          const ctxText = cleanText(body.context.text, 300);
          if (ctxText) {
            context = {
              role: body.context.role === 'user' ? 'user' : 'agent',
              speaker: cleanText(body.context.speaker, 24) || (body.context.role === 'user' ? '我' : '月白'),
              text: ctxText,
            };
          }
        }

        const items = loadBookmarks(root);
        // 幂等防重：同一条消息重复点收藏直接返回原条目
        const dup = items.find((it) => it.text === text && Math.abs((Number(it.at) || 0) - at) < 2000);
        if (dup) {
          return { ok: true, duplicate: true, item: dup, total: items.length };
        }

        const item = {
          id: `bm_${crypto.randomBytes(4).toString('hex')}`,
          role,
          speaker,
          text,
          at,
          savedAt,
          ...(tag ? { tag } : {}),
          ...(context ? { context } : {}),
        };
        const next = saveBookmarks(root, [item, ...items]);
        log?.(`[bookmarks] 新增收藏 ${item.id}（${speaker}）：${text.slice(0, 30)}`);
        return { ok: true, duplicate: false, item, total: next.length };
      },
    },
    {
      method: 'POST',
      path: '/api/bookmarks/delete',
      handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!id) throw httpError(400, '缺少要删除的收藏 id');
        const items = loadBookmarks(root);
        const next = items.filter((it) => String(it.id) !== id);
        if (next.length === items.length) throw httpError(404, `没找到收藏：${id}`);
        saveBookmarks(root, next);
        log?.(`[bookmarks] 删除收藏 ${id}`);
        return { ok: true, deleted: id, total: next.length };
      },
    },
  ],
};
