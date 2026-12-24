// 回显 agent：原样把输入包一层返回。
// 用来验证「core → agent → 分条 → adapter」这条链路本身通不通，不掺杂任何模型行为。

export default function createEchoAgent(config = {}, ctx = {}) {
  return {
    name: 'echo',

    // hint 只回显不参与文本，方便在自检里断言「提示确实递到了 agent」。
    async ask({ conversationKey, text, hint }) {
      return {
        text: `收到（${conversationKey}）\n${text}`,
        meta: hint ? { hint } : undefined,
      };
    },

    async reset() {
      // 无状态，没什么可清的
    },
  };
}
