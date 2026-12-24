// 合并窗口：同一个人连着发三条，应当合成一次请求，而不是回三遍。
//
// 按会话键各开一个窗口；每来一条就重置计时器，计时器到点把攒下的整批吐出去。
// 窗口值不该硬编码在这里，由 config 传进来。
//
// 但「每来一条重新计时」单独用是有洞的：一个人连续不断地发，每句话都能把这一轮
// 无限往后推，她永远不开口。所以另有一个 maxWaitMs —— 从这批第一条到达到点算起，
// 到点必须交出去，无论后面还在不在说。0 表示不设上限（旧行为）。
// 上限到点交出去之后，接着来的话会落到新的一批里，由 bus 的「接续」标记接上，
// 所以她不会答到半句话上，只是分了两次说。

export function createAggregator({
  windowMs,
  maxWaitMs = 0,
  onFlush,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  nowImpl = Date.now,
}) {
  if (typeof onFlush !== 'function') throw new Error('createAggregator: 缺少 onFlush');
  // 可热改：改窗口时长不该要求重启。已经在跑的窗口不受影响 —— 它们按旧值到点，
  // 新来的消息才用新值，这样不会把谁的话说到一半就提前吐出去。
  let currentWindowMs = Number(windowMs);
  let currentMaxWaitMs = Math.max(0, Number(maxWaitMs) || 0);
  const buffers = new Map(); // key -> { items, timer, openedAt, capped }

  function take(key) {
    const b = buffers.get(key);
    if (!b) return null;
    buffers.delete(key);
    clearTimeoutImpl(b.timer);
    return b;
  }

  // 装计时器：取「安静窗口」和「这批还剩多少最长等待」里小的那个。
  function arm(key, b, customDelay = null) {
    clearTimeoutImpl(b.timer);
    const now = nowImpl();
    let delay = customDelay === null ? currentWindowMs : Number(customDelay);
    if (!Number.isFinite(delay) || delay < 0) delay = currentWindowMs;
    if (currentMaxWaitMs > 0) {
      const left = currentMaxWaitMs - (now - b.openedAt);
      delay = left <= 0 ? 0 : Math.min(delay, left);
    }
    delay = Math.max(0, delay);
    b.dueAt = now + delay;
    b.timer = setTimeoutImpl(() => {
      // 到点这一刻才知道是「他说完了」还是「等到上限了」：安静窗口正常到点的，
      // 距这批第一条通常不到 maxWait；被上限截断的，一定已经等满了。
      if (currentMaxWaitMs > 0 && nowImpl() - b.openedAt >= currentMaxWaitMs - 5) b.capped = true;
      const buf = take(key);
      if (!buf?.items?.length) return;
      // capped 让上层知道这批不是「他说完了」，是「到上限了」。
      onFlush(key, buf.items, { capped: Boolean(buf.capped) });
    }, delay);
  }

  return {
    push(key, item) {
      let b = buffers.get(key);
      if (!b) {
        b = { items: [], timer: null, openedAt: nowImpl(), dueAt: 0, capped: false };
        buffers.set(key, b);
      }
      b.items.push(item);
      // 先按当前状态判一次：这条消息本身就把最长等待撑满了。
      if (currentMaxWaitMs > 0 && nowImpl() - b.openedAt >= currentMaxWaitMs) b.capped = true;
      arm(key, b);
    },

    /**
     * 打字续命：只在该会话当前有未发出的缓冲批次时，把到点时间温和往后顺延。
     * - 没消息在缓冲时纯 no-op（绝不创建空桶）
     * - 只顺延不缩短（原本还剩 7s 不会被砍成 4.5s）
     * - 仍严格受 maxWaitMs 封顶保护，不会把回复无限拖死
     */
    touch(key, extendMs = 4500) {
      const b = buffers.get(key);
      if (!b || !b.items?.length) {
        return { ok: true, pending: false, extended: false, capped: false, remainingMs: 0 };
      }
      const now = nowImpl();
      const capWindow = currentWindowMs > 0 ? currentWindowMs : 8000;
      const ext = Math.max(1000, Math.min(capWindow, Number(extendMs) || 4500));
      const currentDue = Number(b.dueAt) || now;
      let targetDue = now + ext;
      let capped = false;
      if (currentMaxWaitMs > 0) {
        const maxDue = b.openedAt + currentMaxWaitMs;
        if (targetDue >= maxDue) {
          targetDue = maxDue;
          capped = true;
        }
      }
      if (targetDue <= currentDue + 50) {
        return {
          ok: true,
          pending: true,
          extended: false,
          capped: capped || (currentMaxWaitMs > 0 && currentDue >= b.openedAt + currentMaxWaitMs - 50),
          dueAt: currentDue,
          remainingMs: Math.max(0, currentDue - now),
        };
      }
      arm(key, b, Math.max(0, targetDue - now));
      return {
        ok: true,
        pending: true,
        extended: true,
        capped,
        dueAt: b.dueAt,
        remainingMs: Math.max(0, b.dueAt - now),
      };
    },

    /** 手动提前送出某个会话当前压在窗口里的批次（「不等了，马上发」）。 */
    flushKey(key) {
      const buf = take(key);
      if (!buf?.items?.length) return { ok: true, flushed: 0, messageIds: [] };
      const messageIds = buf.items.map((it) => it?.raw?.messageId).filter(Boolean);
      onFlush(key, buf.items, { capped: Boolean(buf.capped), manual: true });
      return { ok: true, flushed: buf.items.length, messageIds };
    },

    /** 查当前还在缓冲窗口里的 messageId（给前端刷新页面时恢复小点用）。 */
    pendingMessageIds(key = null) {
      if (key) {
        const buf = buffers.get(key);
        return (buf?.items ?? []).map((it) => it?.raw?.messageId).filter(Boolean);
      }
      const ids = [];
      for (const buf of buffers.values()) {
        for (const it of buf.items ?? []) {
          if (it?.raw?.messageId) ids.push(it.raw.messageId);
        }
      }
      return ids;
    },

    /** 热改合并窗口。只影响之后到达的消息。 */
    setWindowMs(ms) {
      const n = Number(ms);
      if (Number.isFinite(n) && n >= 0) currentWindowMs = n;
      return currentWindowMs;
    },

    windowMs() {
      return currentWindowMs;
    },

    /** 热改最长等待。已经在跑的批次会按新值重装计时器（不能改小的说不算数）。 */
    setMaxWaitMs(ms) {
      const n = Number(ms);
      if (Number.isFinite(n) && n >= 0) currentMaxWaitMs = n;
      for (const [key, b] of buffers) arm(key, b);
      return currentMaxWaitMs;
    },

    maxWaitMs() {
      return currentMaxWaitMs;
    },

    /** 还压在合并窗口里、没送出去的那几批。控制台用它解释「消息收到了但没动静」。 */
    pending() {
      const out = [];
      for (const [key, buf] of buffers) {
        out.push({
          key,
          items: (buf.items ?? []).length,
          waitedMs: Math.max(0, nowImpl() - buf.openedAt),
        });
      }
      return out;
    },

    /**
     * 从还没到点的批次里摘掉几条（撤回用）。
     * 摘空的桶直接拆掉并清计时器 —— 否则到点会吐一个空批。
     * 返回实际摘掉几条。
     */
    dropMatch(predicate) {
      let dropped = 0;
      for (const [key, buf] of [...buffers]) {
        const items = buf.items ?? [];
        const kept = items.filter((item) => !predicate(item));
        dropped += items.length - kept.length;
        if (!kept.length) {
          clearTimeoutImpl(buf.timer);
          buffers.delete(key);
        } else {
          buf.items = kept;
        }
      }
      return dropped;
    },

    /** 退出时把还没到点的窗口全部交出去，别把最后几句话吃掉。 */
    flushAll() {
      for (const key of [...buffers.keys()]) {
        const buf = take(key);
        if (buf?.items?.length) onFlush(key, buf.items, { capped: Boolean(buf.capped), drain: true });
      }
    },

    /** 崩溃恢复用：把挂着的整批原样倒出来，不触发 onFlush，也不清状态。 */
    snapshot() {
      const out = [];
      for (const [key, buf] of buffers) {
        out.push({ key, items: buf.items ?? [], openedAt: buf.openedAt });
      }
      return out;
    },

    /**
     * 崩溃恢复用：把上次没来得及送出去的一批塞回来，然后立刻交给 onFlush。
     * 不重新等窗口 —— 这些话本来就已经等过了，再等一遍等于让对面白等。
     */
    restore({ key, items, openedAt = nowImpl() }) {
      if (!key || !Array.isArray(items) || !items.length) return false;
      buffers.set(key, { items, timer: null, openedAt, capped: true });
      const buf = take(key);
      if (!buf?.items?.length) return false;
      onFlush(key, buf.items, { restored: true });
      return true;
    },

    /** 还有没有挂着的窗口（给优雅退出判断用）。 */
    size() {
      return buffers.size;
    },
  };
}
