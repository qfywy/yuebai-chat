// 入口去重：同一条平台消息只能处理一次。
//
// 为什么必须有：WS 断线重连会补发历史帧；旧桥和新桥同时订阅同一个 OneBot 端口时，
// 同一帧可能被两边各收一份。不去重就是"同一条话回两遍"。
//
// 为什么只认 messageId、不认内容：同一个人真连发两遍"哈哈"是两条真实消息。
// 按内容去重会把第二条吞掉 —— 那不是省 token，是漏话。
//
// 为什么用 FIFO 而不是 LRU：这里要的是"最近 N 条"的语义，不是"最近用过的 N 条"。
// LRU 每次命中都要删了重插，多一步换不来任何好处。

export function createDedupe({ max = 2000 } = {}) {
  const seen = new Map(); // `${platform}:${messageId}` -> true，Map 的插入顺序就是 FIFO
  let dropped = 0;

  return {
    /** 命中返回 true（调用方应丢弃）；没命中返回 false 并记下来。 */
    isDuplicate(platform, messageId) {
      if (messageId == null || messageId === '') return false; // 平台没给编号，不编一个
      const key = `${platform}:${messageId}`;
      if (seen.has(key)) {
        dropped += 1;
        return true;
      }
      seen.set(key, true);
      if (seen.size > max) {
        const oldest = seen.keys().next().value;
        seen.delete(oldest);
      }
      return false;
    },

    /** 累计挡掉的重复条数，给日志对账用。 */
    get dropped() { return dropped; },
    get size() { return seen.size; },
  };
}
