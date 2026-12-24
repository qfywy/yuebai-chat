// 后台增量整理模块：只把上次游标之后新增的几千字对话喂给 DSH 自己的 flash 模型，
// 增量更新 memories / open_loops / digests，不再让 300k 主会话扛着全量历史写大便条。

import { localDayKey } from './db.mjs';
import { loadZhDict } from './tokenizer.mjs';

const JSON_FENCE_RE = /```json[ \t]*\r?\n?([\s\S]*?)```/gi;

function fmtClock(ms) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function buildIncrementalDigestPrompt({
  turns = [],
  residentTexts = [],
  openLoops = [],
  recentDigests = [],
  dayKey = localDayKey(),
  personaName = '月白',
} = {}) {
  const selfName = String(personaName || '月白').trim() || '月白';
  const userLabel = selfName === '月白' ? '老大/用户' : '对方/用户';
  const dialogLines = turns.map((t) => {
    const clk = fmtClock(t.at);
    const parts = [];
    if (t.user_text) parts.push(`[${clk}] 他：${String(t.user_text).replace(/\s+/g, ' ').trim().slice(0, 600)}`);
    if (t.reply_text) parts.push(`[${clk}] 我：${String(t.reply_text).replace(/\s+/g, ' ').trim().slice(0, 600)}`);
    return parts.join('\n');
  }).filter(Boolean).join('\n');

  const recentSection = recentDigests.length
    ? `【近几天背景摘要（帮你看懂前后指代，不要把旧事当新事再写一遍）】\n${recentDigests.map((d) => `- [${d.day_key}] ${d.summary}`).join('\n')}\n\n`
    : '';

  const residentSection = residentTexts.length
    ? `【已有常驻记忆（未变化不要重复输出；只有明确变化时才用同 key 更新）】\n${residentTexts.map((t) => `- ${t}`).join('\n')}\n\n`
    : '';

  const loopSection = openLoops.length
    ? `【当前悬着的事（若这段对话里提到完成了标 done，搁置了标 dropped，有进展就更新 detail）】\n${openLoops.map((l) => `- ${l.title}：${l.detail}`).join('\n')}\n\n`
    : '';

  return `你是「${selfName}」的后台记忆整理器。这是私聊日常记录（“他”是${userLabel}，“我”是${selfName}）。
请仔细阅读背景与新增对话，**像一个真正懂人情世故的人那样**分辨哪些事值得记住、哪些只是随口一说或流水账，然后只输出一个 \`\`\`json 代码块，不要输出额外解释。

${recentSection}${residentSection}${loopSection}【本次新增对话（日期 ${dayKey}）】
${dialogLines}

【判断标尺：什么该记，什么不该记】
✅ 该记进 memories 的 5 类：
1. 具体约定（rule）：必须带有明确内容/称呼/忌讳/做法（例如“别总用冒号和报幕口吻”），不要写“我会改的/我记住了”这种空泛表态。
2. 关系与情绪节点（relation / event）：明显拉近、闹别扭、介意、委屈、哄好、重要表态。
3. 长期事实与偏好（fact / state）：研究方向、作息规律、喜欢/讨厌的东西、重要设备或环境变化。
4. 他明确要求记住的事。
5. 现实中的重要进展（event）：项目/论文跑通、新插件做好、重要决定。

❌ 不要记进 memories 的 5 类：
1. 纯寒暄/短回复（在吗、嗯嗯、哈哈、去洗澡、早安晚安）。
2. 没有具体信息的空话（“以后注意”“知道了”“我会改”）。
3. 普通流水账（今天下雨、随便吃顿饭、刷了会儿视频）——除非带明显情绪或梗，否则只在 daySummary 一笔带过，不要写进 memories。
4. 明显的玩笑话、嘴炮或气话（若确实有情绪影响，请注明“开玩笑/气话”，不要当成严肃事实）。
5. 已有常驻里早就写过的内容（没变化就跳过）。

【重要度 s0 分档】
- 0.85 ~ 0.9：核心约定、重大关系转折、他明确要求记住的事
- 0.6 ~ 0.7：值得以后顺嘴提起的日常大事、情绪事件、重要进展
- 0.4：轻度有意思的小事（低于 0.4 直接不记）

【分层注意】
- 只有**长期有效**的 fact / rule 才适合进常驻；短期阶段性进度（如“某篇论文正在复现”“某插件改到一半”）放 openLoops 或 kind="event"，不要占常驻位。

【输出 JSON 格式】
\`\`\`json
{
  "daySummary": "用第一人称概括这段对话的核心内容与氛围（≤120字；纯寒暄可留空串）",
  "memories": [
    {
      "text": "用第一人称一句话说清这件事，带关键细节（≤140字）",
      "kind": "fact|rule|state|relation|event",
      "key": "同类状态覆盖键，如 约定.用词 / 他.作息；一次性事件留空串",
      "s0": 0.65,
      "event_date": "${dayKey}",
      "terms": ["检索词1", "检索词2", "检索词3"]
    }
  ],
  "openLoops": [
    {
      "title": "悬着的事短标题（≤20字）",
      "detail": "做到哪/卡在哪/下一步",
      "status": "open|done|dropped"
    }
  ]
}
\`\`\`

附加约束：
- memories 每次最多 8 条，没值得记的就返回空数组 []，宁缺毋滥。
- key 不许包含冒号/等号/具体值，不要写“XX的事/相关/其他”。
- terms 写 2~5 个以后聊天可能触发回忆的关键词（每个 ≤12 字）。`;
}

export function parseDigestJson(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, daySummary: '', memories: [], openLoops: [] };

  let candidate = '';
  const fences = [...text.matchAll(JSON_FENCE_RE)];
  if (fences.length > 0) {
    candidate = String(fences[fences.length - 1][1] ?? '').trim();
  } else {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) candidate = text.slice(start, end + 1);
  }
  if (!candidate) return { ok: false, daySummary: '', memories: [], openLoops: [] };

  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, daySummary: '', memories: [], openLoops: [] };
    }
    return {
      ok: true,
      daySummary: String(parsed.daySummary ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
      memories: Array.isArray(parsed.memories) ? parsed.memories.slice(0, 12) : [],
      openLoops: Array.isArray(parsed.openLoops) ? parsed.openLoops.slice(0, 8) : [],
    };
  } catch {
    return { ok: false, daySummary: '', memories: [], openLoops: [] };
  }
}

/**
 * 消费指定 scope 下未整理的 inbox_turns。
 * 失败时不推进游标，下次重试；纯超短闲聊直接标已消化，0 token。
 */
export async function runIncrementalDigest({
  store,
  scope,
  askModel,
  now = Date.now(),
  dict = loadZhDict(),
  log = () => {},
  residentMax = 10,
  eventMax = 100,
  maxTextChars = 240,
  minCharsToCall = 24,
  batchLimit = 50,
  personaName = '月白',
  reason = 'idle',
} = {}) {
  const pending = store.getPendingInbox(scope, { limit: batchLimit });
  if (!pending.length) return { ok: true, skipped: 'empty', count: 0 };

  const totalChars = pending.reduce((acc, t) => acc + (t.user_text?.length || 0) + (t.reply_text?.length || 0), 0);
  const ids = pending.map((t) => t.id);

  if (totalChars < minCharsToCall) {
    store.markInboxDigested(ids);
    store.updateScopeState(scope, { last_digest_at: now });
    return { ok: true, skipped: 'too-short', count: pending.length };
  }

  if (typeof askModel !== 'function') {
    return { ok: false, skipped: 'no-model', count: pending.length };
  }

  const residentTexts = store.listMemories(scope, { state: 'resident' }).map((m) => m.text).slice(0, residentMax);
  const openLoops = store.listOpenLoops(scope, { status: 'open', limit: 6 });
  const recentDigests = store.getRecentDigests(scope, { limit: 3 });
  const lastAt = Number(pending[pending.length - 1]?.at) || now;
  const firstAt = Number(pending[0]?.at) || now;
  const dayKey = localDayKey(lastAt);

  const prompt = buildIncrementalDigestPrompt({ turns: pending, residentTexts, openLoops, recentDigests, dayKey, personaName });
  const startedAt = Date.now();
  let raw = '';
  try {
    raw = String(await askModel(prompt, { key: 'memory-v2-digest' }) ?? '');
  } catch (error) {
    log(`[memory-v2] 增量整理调用失败（${scope}）：${error?.message ?? error}`);
    try {
      store.recordDigestRun?.(scope, {
        reason,
        status: 'call-error',
        turns: pending.length,
        inputChars: totalChars,
        promptChars: prompt.length,
        outputChars: 0,
        ms: Date.now() - startedAt,
        at: now,
      });
    } catch { /* ignore */ }
    return { ok: false, skipped: 'call-error', count: pending.length };
  }

  const parsed = parseDigestJson(raw);
  if (!parsed.ok) {
    log(`[memory-v2] 增量整理 JSON 解析失败（${scope}），保留游标等待下次重试`);
    try {
      store.recordDigestRun?.(scope, {
        reason,
        status: 'parse-error',
        turns: pending.length,
        inputChars: totalChars,
        promptChars: prompt.length,
        outputChars: raw.length,
        ms: Date.now() - startedAt,
        at: now,
      });
    } catch { /* ignore */ }
    return { ok: false, skipped: 'parse-error', count: pending.length };
  }

  const memRes = store.upsertMemories(scope, parsed.memories, {
    now,
    source: `digest:${dayKey}`,
    dict,
    residentMax,
    eventMax,
    maxTextChars,
  });
  const loopRes = store.upsertOpenLoops(scope, parsed.openLoops, { now });
  if (parsed.daySummary) {
    store.upsertDigest(scope, { dayKey, summary: parsed.daySummary, fromAt: firstAt, toAt: lastAt, now });
  }
  store.markInboxDigested(ids);
  store.updateScopeState(scope, { last_digest_at: now });
  try {
    store.recordDigestRun?.(scope, {
      reason,
      status: 'ok',
      turns: pending.length,
      inputChars: totalChars,
      promptChars: prompt.length,
      outputChars: raw.length,
      added: memRes.added,
      deduped: memRes.deduped,
      superseded: memRes.superseded,
      loopsChanged: loopRes.changed,
      ms: Date.now() - startedAt,
      at: now,
    });
  } catch { /* ignore */ }

  log(`[memory-v2] 增量整理完成（${scope}）：消化 ${pending.length} 轮，记忆 +${memRes.added}/合并 ${memRes.deduped}/覆写 ${memRes.superseded}，悬念变动 ${loopRes.changed}`);
  return { ok: true, count: pending.length, memories: memRes, loops: loopRes, daySummary: parsed.daySummary };
}

/** 零 LLM 秒拼交接包：最近 3 天按日摘要 + 离开前最后 3 句原话。 */
export function buildHandoffPayload({
  store,
  scope,
  messages = [],
  tokens = 0,
  at = Date.now(),
  maxMessages = 3,
  maxDigestDays = 3,
} = {}) {
  const recentDigests = store.getRecentDigests(scope, { limit: maxDigestDays });
  const digestLines = recentDigests.map((d) => `- [${d.day_key.slice(5)}] ${d.summary}`);

  const list = Array.isArray(messages) ? messages.filter((m) => m && typeof m === 'object') : [];
  const rawLines = [];
  for (const m of list.slice(-maxMessages)) {
    const body = String(m.text ?? m.plain ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!body) continue;
    const who = m.isSelf ? '你' : (String(m.sender ?? '').trim() || '对方');
    const clk = fmtClock(m.time);
    rawLines.push(`${clk ? `[${clk}] ` : ''}${who}：${body}`);
  }

  return {
    at,
    tokens: Math.max(0, Math.round(Number(tokens) || 0)),
    digestLines,
    rawLines,
  };
}

export function formatHandoffBlock(handoff) {
  if (!handoff || (!handoff.digestLines?.length && !handoff.rawLines?.length)) return '';
  const out = ['【上一段对话交接】内部记忆，聊天时别提「换会话」「记忆重置」。'];
  if (handoff.digestLines?.length) {
    out.push('近几天发生的事：');
    out.push(...handoff.digestLines);
  }
  if (handoff.rawLines?.length) {
    out.push('离开前的最后几句：');
    out.push(...handoff.rawLines);
  }
  return out.join('\n');
}
