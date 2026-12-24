// 「申请好友 / 多角色私聊」控制台后端 API（src/console/api/friends.js）：
//   - GET  /api/friends/capabilities : 动态扫描所有支持好友勾选的插件（未来新插件自动出现）
//   - GET  /api/friends/cards        : 扫描 roles/*.md 返回可选角色卡清单
//   - POST /api/friends/cards        : 在线新建一张角色卡存进 roles/<name>.md
//   - GET  /api/friends              : 好友列表（含插件开关、最近一句消息预览）
//   - POST /api/friends/apply        : 申请好友（落盘并可选自动发出首轮验证消息触发 TA 回复）
//   - POST /api/friends/update       : 修改昵称、换角色卡、实时开关插件能力
//   - POST /api/friends/reset        : 重置好友的 DSH 会话（换卡后立刻生效）
//   - POST /api/friends/delete       : 删除好友（可选清理历史与记忆）

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  loadFriends,
  getFriend,
  listRoleCards,
  saveNewRoleCard,
  scanFriendCapabilities,
  createFriendRecord,
  updateFriendRecord,
  deleteFriendRecord,
  friendConvId,
} from '../../friends.js';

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

function webchatBaseOf(root) {
  const cfg = readJson(path.join(root, 'config.json')) ?? {};
  const wc = cfg?.adapters?.webchat ?? {};
  const host = String(wc.host ?? '127.0.0.1');
  const port = Number(wc.port) || 4103;
  const platform = String(wc.platform ?? 'webchat');
  const historyFile = path.resolve(root, String(wc.historyFile ?? 'state/webchat-history.jsonl'));
  return { url: `http://${host}:${port}`, platform, historyFile };
}

function friendSessionKey(root, friendId) {
  const { platform } = webchatBaseOf(root);
  return `${platform}:private:${friendConvId(friendId)}`;
}

/** 从 webchat-history.jsonl 抽每个好友的最后一条消息预览。 */
function lastMessageByContact(historyFile) {
  const map = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(historyFile, 'utf8');
  } catch {
    return map;
  }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const t = lines[i].trim();
    if (!t || t[0] !== '{') continue;
    let rec;
    try { rec = JSON.parse(t); } catch { continue; }
    const cid = String(rec?.contactId ?? '');
    if (!cid || map.has(cid)) continue;
    const parts = Array.isArray(rec.parts) ? rec.parts : [];
    const text = parts.map((p) => {
      if (p?.type === 'text') return String(p.text ?? '');
      if (p?.type === 'sticker') return '[表情]';
      if (p?.type === 'image') return '[图片]';
      return '';
    }).filter(Boolean).join(' ').slice(0, 60);
    map.set(cid, { role: rec.role, text, at: rec.at });
  }
  return map;
}

function stripContactHistory(historyFile, contactId) {
  if (!fs.existsSync(historyFile)) return 0;
  try {
    const lines = fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean);
    const kept = [];
    let removed = 0;
    for (const line of lines) {
      let rec = null;
      try { rec = JSON.parse(line); } catch { /* keep */ }
      if (rec && String(rec.contactId ?? '') === String(contactId)) {
        removed += 1;
        continue;
      }
      kept.push(line);
    }
    if (removed > 0) {
      fs.writeFileSync(historyFile, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
    }
    return removed;
  } catch {
    return 0;
  }
}

async function resetBridgeSession(root, key) {
  const cfg = readJson(path.join(root, 'config.json')) ?? {};
  const g = cfg.gateway ?? {};
  const host = String(g.host ?? '127.0.0.1');
  const port = Number(g.port) || 4101;
  const token = String(g.token ?? '');
  try {
    const res = await fetch(`http://${host}:${port}/reset-session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return { ok: true, via: 'gateway' };
  } catch { /* 桥未启动时降级直接改 dsh-sessions.json */ }

  const sessionsFile = path.resolve(root, String(cfg?.agents?.dsh?.sessionsFile ?? 'state/dsh-sessions.json'));
  const map = readJson(sessionsFile);
  if (map && Object.prototype.hasOwnProperty.call(map, key)) {
    delete map[key];
    fs.writeFileSync(sessionsFile, JSON.stringify(map, null, 2) + '\n', 'utf8');
  }
  return { ok: true, via: 'file' };
}

async function clearFriendMemoryV2(root, friendId) {
  const dbPath = path.join(root, 'plugins', 'memory-v2', 'data', 'memory.db');
  if (!fs.existsSync(dbPath)) return false;
  try {
    const mod = await import(pathToFileURL(path.join(root, 'plugins', 'memory-v2', 'lib', 'db.mjs')).href);
    const store = mod.openMemoryDb(dbPath);
    const scope = `private:friend:${friendId}`;
    try {
      store.inTx(() => {
        store.db.prepare('DELETE FROM memories_fts WHERE scope = ?').run(scope);
        store.db.prepare('DELETE FROM memories WHERE scope = ?').run(scope);
        store.db.prepare('DELETE FROM open_loops WHERE scope = ?').run(scope);
        store.db.prepare('DELETE FROM digests WHERE scope = ?').run(scope);
        store.db.prepare('DELETE FROM inbox_turns WHERE scope = ?').run(scope);
        store.db.prepare('DELETE FROM recall_traces WHERE scope = ?').run(scope);
        store.db.prepare('DELETE FROM scope_state WHERE scope = ?').run(scope);
      });
      return true;
    } finally {
      store.close();
    }
  } catch {
    return false;
  }
}

export default {
  id: 'friends',
  routes: [
    // 动态能力列表：自动扫描所有已启用且 friendSelectable=true 的插件
    {
      method: 'GET',
      path: '/api/friends/capabilities',
      handler({ root }) {
        return {
          ok: true,
          plugins: scanFriendCapabilities(root),
          features: [
            { id: 'stickers', name: '表情包', description: '允许该好友查看并发送表情库里的表情图', defaultOn: true },
          ],
        };
      },
    },

    // 扫描 roles/*.md 全部角色卡
    {
      method: 'GET',
      path: '/api/friends/cards',
      handler({ root }) {
        const cards = listRoleCards(root);
        return { ok: true, total: cards.length, cards };
      },
    },

    // 在线新建一张角色卡存进 roles/
    {
      method: 'POST',
      path: '/api/friends/cards',
      handler({ root, body, log }) {
        const res = saveNewRoleCard(root, {
          name: body?.name,
          text: body?.text,
          overwrite: body?.overwrite === true,
        });
        if (!res.ok) throw httpError(400, res.error || '保存角色卡失败');
        log?.(`[friends] 新建角色卡 ${res.file}（${res.chars} 字）`);
        return res;
      },
    },

    // 好友列表（含最近一条消息预览）
    {
      method: 'GET',
      path: '/api/friends',
      handler({ root }) {
        const { historyFile } = webchatBaseOf(root);
        const previews = lastMessageByContact(historyFile);
        const friends = loadFriends(root).map((f) => ({
          ...f,
          memoryScope: `private:friend:${f.id}`,
          lastMessage: previews.get(f.id) ?? null,
        }));
        return { ok: true, total: friends.length, friends };
      },
    },

    // 申请好友（创建角色 + 可选自动发第一句验证消息触发打招呼）
    {
      method: 'POST',
      path: '/api/friends/apply',
      async handler({ root, body, log }) {
        const created = createFriendRecord(root, {
          name: body?.name,
          card: body?.card,
          avatar: body?.avatar,
          greeting: body?.greeting,
          preset: body?.preset,
          plugins: body?.plugins,
          features: body?.features,
        });
        if (!created.ok) throw httpError(400, created.error || '创建好友失败');
        const friend = created.friend;
        log?.(`[friends] 新建好友 ${friend.name}（${friend.id}，卡 ${friend.card}，preset=${friend.preset}）`);

        let greetingSent = false;
        let greetingNote = '';
        const shouldGreet = body?.sendGreeting !== false;
        const greetText = String(body?.greeting ?? '').trim();
        if (shouldGreet && greetText) {
          const { url } = webchatBaseOf(root);
          try {
            const res = await fetch(`${url}/in`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text: greetText, contactId: friend.id }),
              signal: AbortSignal.timeout(8000),
            });
            if (res.ok) {
              greetingSent = true;
            } else {
              const errBody = await res.json().catch(() => ({}));
              greetingNote = errBody?.error || `HTTP ${res.status}`;
            }
          } catch (error) {
            greetingNote = `好友已创建，但验证消息暂未发出（桥可能未运行）：${error?.message ?? error}`;
          }
        }

        return {
          ok: true,
          friend: { ...friend, memoryScope: `private:friend:${friend.id}` },
          greetingSent,
          ...(greetingNote ? { greetingNote } : {}),
        };
      },
    },

    // 修改昵称、换角色卡、开关插件能力
    {
      method: 'POST',
      path: '/api/friends/update',
      handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!id) throw httpError(400, '缺少好友 id');
        const prev = getFriend(root, id);
        if (!prev) throw httpError(404, `找不到好友：${id}`);
        const res = updateFriendRecord(root, id, body);
        if (!res.ok) throw httpError(400, res.error || '更新失败');
        const cardChanged = prev.card !== res.friend.card;
        log?.(`[friends] 更新好友 ${res.friend.name}（${id}）`);
        return {
          ok: true,
          friend: { ...res.friend, memoryScope: `private:friend:${res.friend.id}` },
          cardChanged,
          ...(cardChanged ? { note: '已换新角色卡；点「重置会话」后新卡立即生效' } : {}),
        };
      },
    },

    // 重置好友的 DSH 会话（换卡/改人设后立即生效）
    {
      method: 'POST',
      path: '/api/friends/reset',
      async handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!id) throw httpError(400, '缺少好友 id');
        const friend = getFriend(root, id);
        if (!friend) throw httpError(404, `找不到好友：${id}`);
        const key = friendSessionKey(root, id);
        const resetRes = await resetBridgeSession(root, key);
        let clearedHistory = 0;
        if (body?.clearHistory === true) {
          clearedHistory = stripContactHistory(webchatBaseOf(root).historyFile, id);
        }
        log?.(`[friends] 重置好友会话 ${friend.name}（${key}，清历史 ${clearedHistory} 条）`);
        return { ok: true, id, key, via: resetRes.via, clearedHistory };
      },
    },

    // 删除好友（可选清理历史与记忆）
    {
      method: 'POST',
      path: '/api/friends/delete',
      async handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!id) throw httpError(400, '缺少好友 id');
        const key = friendSessionKey(root, id);
        const res = deleteFriendRecord(root, id);
        if (!res.ok) throw httpError(404, res.error || '删除失败');
        await resetBridgeSession(root, key);
        const clearedHistory = body?.clearHistory === true ? stripContactHistory(webchatBaseOf(root).historyFile, id) : 0;
        const clearedMemory = body?.clearMemory === true ? await clearFriendMemoryV2(root, id) : false;
        log?.(`[friends] 删除好友 ${res.removed.name}（${id}，清历史 ${clearedHistory}，清记忆 ${clearedMemory}）`);
        return { ok: true, removed: res.removed, clearedHistory, clearedMemory };
      },
    },
  ],
};
