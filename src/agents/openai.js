// 通用 OpenAI 兼容 agent：任何实现了 /chat/completions 的后端都能接
// （OpenAI、DeepSeek、Kimi、Ollama、vLLM、LM Studio…）。
//
// 它存在的意义不只是「又多一个后端」，而是证明 core 那层抽象是真的可以换：
// core 只要求一个 ask({conversationKey, text, signal}) → {text} 的契约，
// 它完全不知道对面是 dsh 的事件流还是一段普通 HTTP JSON。
//
// 和 dsh 最大的结构差别：OpenAI 兼容 API **是无状态的**，没有 dsh 那种服务端会话，
// 所以多轮上下文必须在这里维护。这里只维护「最近若干条原始消息」，
// 不做摘要、不做检索、不落盘 —— 那些是记忆层的活，不属于 agent。
// 代价是进程重启后上下文就没了，这是无状态后端的固有取舍，不是 bug。

const DEFAULTS = {
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  timeoutMs: 60000,
  maxHistoryMessages: 20,
};

export default async function createOpenAiAgent(config = {}, ctx = {}) {
  const baseUrl = String(config.baseUrl ?? DEFAULTS.baseUrl).replace(/\/+$/, '');
  if (!baseUrl) throw new Error('agents.openai 缺少 baseUrl');

  // 空 key 是合法的：Ollama / LM Studio 这类本地后端不校验鉴权。
  const apiKey = String(config.apiKey ?? process.env.OPENAI_API_KEY ?? '');
  const model = String(config.model ?? DEFAULTS.model);
  const timeoutMs = Number(config.timeoutMs ?? DEFAULTS.timeoutMs);
  const maxHistoryMessages = Math.max(2, Number(config.maxHistoryMessages ?? DEFAULTS.maxHistoryMessages));
  const systemPrompt = String(config.systemPrompt ?? '');
  const temperature = config.temperature;
  const maxTokens = config.maxTokens;

  // conversationKey → [{role, content}...]（只含 user/assistant，不含 system）
  const histories = new Map();

  function historyOf(key) {
    if (!histories.has(key)) histories.set(key, []);
    return histories.get(key);
  }

  // 成对裁剪：user/assistant 必须一起丢，否则会留下一个没有回答的 user，
  // 有些后端会因此报 400（messages 必须以 user 开头且能交替）。
  function trim(messages) {
    while (messages.length > maxHistoryMessages) messages.splice(0, 2);
  }

  async function ask({ conversationKey, text, signal, hint }) {
    const past = historyOf(conversationKey);
    const userText = String(text ?? '');

    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    // 桥接提示走真正的 system 通道：进这次请求、不进历史。
    // dsh 没有 role，只能靠标记把提示和用户话隔开；这里能真分离，就真分离。
    if (hint) messages.push({ role: 'system', content: String(hint) });
    messages.push(...past);
    messages.push({ role: 'user', content: userText });

    const body = { model, messages };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    // 自己的超时和外部取消信号合成一个，任何一边触发都能中断请求。
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const composed = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    let res;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: composed,
      });
    } catch (error) {
      if (error?.name === 'TimeoutError') throw new Error(`openai 请求超时：${timeoutMs}ms`);
      if (error?.name === 'AbortError') throw new Error('openai 请求已取消');
      throw error;
    }

    if (!res.ok) {
      // 把后端返回的前几百字符带出去。这类错误（余额、模型名、参数）几乎都写在 body 里，
      // 只报个状态码会让人去猜。
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch { /* 读不出来就算了 */ }
      throw new Error(`openai 返回 ${res.status}：${detail || res.statusText}`);
    }

    let payload;
    try {
      payload = await res.json();
    } catch (error) {
      throw new Error(`openai 返回的不是合法 JSON：${error?.message ?? error}`);
    }

    const content = payload?.choices?.[0]?.message?.content;
    const out = typeof content === 'string' ? content.trim() : '';
    // 空回复同样按"这轮不开口"处理，不当故障；也不写进历史 ——
    // 空 assistant 消息会让一部分后端 400。
    if (!out) return { parts: [], silent: true };

    // 只有拿到正常回复才写进历史：失败的一轮不该污染上下文。
    past.push({ role: 'user', content: userText });
    past.push({ role: 'assistant', content: out });
    trim(past);

    return { text: out };
  }

  return {
    name: 'openai',
    baseUrl,
    async ask(args) { return ask(args); },
    reset(conversationKey) {
      histories.delete(conversationKey);
    },
    async stop() { histories.clear(); },
  };
}
