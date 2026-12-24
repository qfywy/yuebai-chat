// 8 秒缓冲窗口前端控制器（极简独立模块）
// 职责：维护 pendingIds、节流发送 /typing 续命、处理 /flush 秒发与 /recall 0 成本撤回。
// 群聊（channel === 'room'）不参与缓冲控制。

const TYPING_THROTTLE_MS = 2200;
const EXTEND_MS = 4500;
const FLUSHED_CACHE_MAX = 40;

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
  }
  return data;
}

export function createBufferController({ getBase }) {
  const pendingChanById = new Map(); // messageId -> chanId ('private' | 'friend:<id>')
  const cappedChans = new Set();     // 接近 30s 封顶的通道
  const lastTypingAt = new Map();    // chanId -> timestamp
  const flushedRecently = new Set(); // 防止 SSE flushed 抢先于 POST /in 回包到达

  function rememberFlushed(id) {
    if (!id) return;
    flushedRecently.add(id);
    if (flushedRecently.size > FLUSHED_CACHE_MAX) {
      const oldest = flushedRecently.values().next().value;
      if (oldest !== undefined) flushedRecently.delete(oldest);
    }
  }

  function hasPending(chanId) {
    if (!chanId || chanId === 'room') return false;
    for (const c of pendingChanById.values()) {
      if (c === chanId) return true;
    }
    return false;
  }

  function isPending(messageId) {
    return Boolean(messageId && pendingChanById.has(messageId));
  }

  function isCapped(chanId) {
    return Boolean(chanId && cappedChans.has(chanId));
  }

  function markPending(messageId, chanId) {
    if (!messageId || !chanId || chanId === 'room') return false;
    if (flushedRecently.has(messageId)) return false;
    pendingChanById.set(messageId, chanId);
    return true;
  }

  /** 用 GET /history 返回的 pendingIds 恢复刷新前的待合并状态。 */
  function hydrate(ids, chanId) {
    if (!chanId || chanId === 'room') return;
    // 先清掉该通道旧的，避免陈旧残留
    for (const [id, c] of pendingChanById) {
      if (c === chanId) pendingChanById.delete(id);
    }
    cappedChans.delete(chanId);
    if (!Array.isArray(ids)) return;
    for (const id of ids) {
      if (id && !flushedRecently.has(id)) pendingChanById.set(String(id), chanId);
    }
  }

  /**
   * 收到 SSE flushed 或手动 flush 返回时调用。
   * 返回值：这批已送出的消息里，是否命中了当前正在看的通道（用于精准点亮「正在想」小泡泡）。
   */
  function handleFlushed(messageIds, activeChanId, fallbackChanId = null) {
    const list = Array.isArray(messageIds) ? messageIds : [];
    let hitActive = false;
    const touchedChans = new Set();

    for (const rawId of list) {
      const id = String(rawId ?? '');
      if (!id) continue;
      rememberFlushed(id);
      const owner = pendingChanById.get(id);
      if (owner) {
        touchedChans.add(owner);
        if (owner === activeChanId) hitActive = true;
        pendingChanById.delete(id);
      } else if (fallbackChanId && fallbackChanId === activeChanId) {
        hitActive = true;
      }
    }

    for (const c of touchedChans) {
      if (!hasPending(c)) cappedChans.delete(c);
    }
    return hitActive;
  }

  function handleRecall(messageId) {
    if (!messageId) return;
    const owner = pendingChanById.get(messageId);
    pendingChanById.delete(messageId);
    if (owner && !hasPending(owner)) cappedChans.delete(owner);
  }

  /** 节流通知后端顺延合并窗口（仅当该通道确实存在 pending 消息时生效）。 */
  async function touchTyping({ chanId, contactId = null, onStateChange } = {}) {
    if (!chanId || chanId === 'room' || !hasPending(chanId)) return;
    const now = Date.now();
    if (now - (lastTypingAt.get(chanId) || 0) < TYPING_THROTTLE_MS) return;
    lastTypingAt.set(chanId, now);

    const base = getBase?.();
    if (!base) return;
    try {
      const r = await postJson(`${base}/typing`, {
        ...(contactId ? { contactId } : {}),
        extendMs: EXTEND_MS,
      });
      let changed = false;
      if (r && r.pending === false) {
        for (const [id, c] of pendingChanById) {
          if (c === chanId) { pendingChanById.delete(id); changed = true; }
        }
        if (cappedChans.delete(chanId)) changed = true;
      } else if (r?.capped && !cappedChans.has(chanId)) {
        cappedChans.add(chanId);
        changed = true;
      }
      if (changed) onStateChange?.();
    } catch {
      // 续命失败不打扰打字，最多按原 8s 窗口自然发出
    }
  }

  /** 不等了，马上送出当前通道压在缓冲期里的整批消息。 */
  async function flush({ chanId, contactId = null } = {}) {
    if (!chanId || chanId === 'room') return { ok: true, flushed: 0, messageIds: [] };
    const base = getBase?.();
    if (!base) return { ok: false, flushed: 0, messageIds: [] };
    const r = await postJson(`${base}/flush`, {
      ...(contactId ? { contactId } : {}),
    });
    if (Array.isArray(r?.messageIds) && r.messageIds.length) {
      handleFlushed(r.messageIds, chanId, chanId);
    } else if (r?.flushed === 0) {
      // 后端已无缓冲消息，清理本地可能滞后的小点
      for (const [id, c] of pendingChanById) {
        if (c === chanId) pendingChanById.delete(id);
      }
      cappedChans.delete(chanId);
    }
    return r;
  }

  /** 直连 4103 /recall 做缓冲期 0 成本撤回（兼容老桥自动回退 /api/recall）。 */
  async function recall({ messageId = null, at = null } = {}) {
    const payload = messageId ? { messageId } : { at };
    const base = getBase?.();
    try {
      if (base) return await postJson(`${base}/recall`, payload);
    } catch (error) {
      // 仅当旧版本桥还没有 /recall 路由（404）时回退控制台 /api/recall
      if (!/404|no route/i.test(String(error?.message ?? error))) throw error;
    }
    return postJson('/api/recall', payload);
  }

  return {
    hasPending,
    isPending,
    isCapped,
    markPending,
    hydrate,
    handleFlushed,
    handleRecall,
    touchTyping,
    flush,
    recall,
  };
}
