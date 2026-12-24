// core 里的定时器槽：只回答「到点了，叫一声」，不认识任何业务。
//
// 三条约定：
//   ① 同一会话同一 tag 只留一个定时器（覆盖式）。重复安排只该刷新时间，不该叠出两个回调。
//   ② 到点时先从槽里摘掉再回调 —— 回调里如果重新 set 同一个 tag，不能被这次删除误伤。
//   ③ 所有 timer 都 unref，不然一个待唤醒的定时器会把进程钉住不退出。
//
// 这个文件不知道「sleep」「proactive」是什么。tag 是字符串，含义在 policy 那边。

export function createScheduler({ log = console.log, onFire, now = () => Date.now() } = {}) {
  const slots = new Map(); // key -> Map(tag -> { timer, at, meta })

  function clear({ key, tag } = {}) {
    if (key == null) return 0;
    const slot = slots.get(key);
    if (!slot) return 0;
    let removed = 0;
    for (const [t, entry] of slot) {
      if (tag != null && t !== tag) continue;
      clearTimeout(entry.timer);
      slot.delete(t);
      removed += 1;
    }
    if (slot.size === 0) slots.delete(key);
    return removed;
  }

  function set({ key, afterMs, tag = 'default', meta = {} } = {}) {
    if (key == null) throw new Error('schedule.set 缺少 key');
    const ms = Math.max(1, Number(afterMs) || 1);
    clear({ key, tag }); // 覆盖式：先撤同一个 tag 的旧表

    let slot = slots.get(key);
    if (!slot) {
      slot = new Map();
      slots.set(key, slot);
    }

    const entry = { at: now() + ms, meta };
    entry.timer = setTimeout(() => {
      const s = slots.get(key);
      if (s && s.get(tag) === entry) {
        s.delete(tag);
        if (s.size === 0) slots.delete(key);
      }
      Promise.resolve()
        .then(() => onFire?.({ key, tag, meta, at: entry.at }))
        .catch((error) => log(`[core] 定时器回调出错 ${key}/${tag}：${error?.message ?? error}`));
    }, ms);
    entry.timer.unref?.();
    slot.set(tag, entry);
    return { key, tag, at: entry.at };
  }

  function clearAll() {
    for (const key of [...slots.keys()]) clear({ key });
  }

  function list() {
    const out = [];
    for (const [key, slot] of slots) {
      for (const [tag, entry] of slot) out.push({ key, tag, at: entry.at, meta: entry.meta });
    }
    return out;
  }

  return { set, clear, clearAll, list };
}
