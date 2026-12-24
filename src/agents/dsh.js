// dsh agent：只做「一问一答」。
//
// 建会话 → 投递 prompt → 等 turn/end → 返回文本与用量。别的什么都不管：
// 人设靠 preset，记忆靠 session 自己的上下文，表情/工具靠 dsh 侧 MCP，
// 唤醒/去重/合并/分条/落盘全在 core 那一层。
//
// 协议层直接复用旧项目的 src/dsh-client.js（44.6KB，鉴权 + NodeApiClient + collector
// 都是踩过坑的成品），这里一行协议代码都不重写。
//
// 唯一自己动手的部分是**用量抓取**：collector 只管拼文本、不碰 usage，
// 而 usage 藏在事件流里，所以这一层必须自己从 mux 里捞。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBaseUrl } from '../dsh-port.js';
import { ZERO_BUCKETS, addBuckets, normalizeUsage, totalTokensOf, inputTokensOf } from '../core/usage.js';
import { getFriendByKey, readFriendCardText } from '../friends.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 相对项目根解析，不依赖进程 cwd —— 从别的目录启动 main.js 也不会找错文件。
const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 从 `assistant/attempt` 的 stream 里取最后一个 usage 采样。
 *
 * `assistant/message` 自带 `data.usage`，但 `assistant/attempt` 只在 stream 里带 ——
 * 不捞这一份，工具调用往返的那几步就白花了钱、账上却看不见。
 */
function usageFromStream(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i];
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.usage && typeof chunk.usage === 'object') return chunk.usage;
    if (chunk.type === 'usage' && (chunk.inputTokens !== undefined || chunk.outputTokens !== undefined)) {
      return chunk;
    }
  }
  return undefined;
}

/** 一条事件里的 usage（归一化前的原名）。 */
function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) return event.data.usage;
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
  return usageFromStream(event.data?.stream);
}

export default async function createDshAgent(config = {}, ctx = {}) {
  const log = ctx.log ?? console.log;

  if (!config.reuseProtocolLayer) {
    throw new Error('agents.dsh 缺少 reuseProtocolLayer（旧项目 dsh-client.js 的路径，相对项目根）');
  }
  const protocol = await import(pathToFileURL(path.resolve(PROJECT_ROOT, String(config.reuseProtocolLayer))).href);
  const { NodeApiClient, unwrap, createTurnCollector } = protocol;

  // 端口三级解析：探活缓存 → 现场发现 → 配置兜底，详见 src/dsh-port.js。
  // 以前是抄旧桥 config.json 里的地址，那等于「借用旧桥 sync-dsh-port 的发现结果」——
  // 旧桥只要不启动，DSH 一重启换了端口就永久连不上，而且日志里只有连接超时。
  const portCache = path.resolve(PROJECT_ROOT, String(config.portCache ?? 'state/dsh-port.json'));
  const configuredBaseUrl = String(config.baseUrl ?? '').replace(/\/+$/, '');
  const legacyBaseUrl = (() => {
    if (!config.readPortFromBridgeConfig) return '';
    const bridgeCfg = readJsonFile(path.resolve(PROJECT_ROOT, String(config.readPortFromBridgeConfig)));
    return String(bridgeCfg?.dsh?.baseUrl ?? '').replace(/\/+$/, '');
  })();
  let baseUrl = await resolveBaseUrl({
    configBaseUrl: configuredBaseUrl || legacyBaseUrl,
    cacheFile: portCache,
    log,
  });

  const requestTimeoutMs = Number(config.requestTimeoutMs ?? 30000);
  const turnTimeoutMs = Number(config.turnTimeoutMs ?? 300000);
  const preset = String(config.agentPreset ?? 'yuebai-chat');
  // 桥接注入的提示和用户说的话必须在 dsh 侧就分开，且提示永远不进聊天平台。
  // dsh 的 session/prompt 只有 user 消息、没有 role，所以这里只能靠标记把两者隔开 ——
  // 标记必须自带「这不是用户说的」，否则几周后翻历史会被当成用户立过的规矩。
  const hintTag = String(config.hintTag ?? '【桥接·系统提示】');
  const hintTagEnd = String(config.hintTagEnd ?? '【/桥接·系统提示】');
  const sessionCwd = path.resolve(PROJECT_ROOT, String(config.sessionCwd ?? 'state/agents'));
  const sessionsFile = path.resolve(PROJECT_ROOT, String(config.sessionsFile ?? 'state/dsh-sessions.json'));
  // 计价用的名义模型：真实模型由 dsh profile 决定，agent 这边未必知道名字。
  // 抓到的 usage 里如果自带 model 就以那个为准；没有才用这里的兜底。
  const nominalModel = String(config.model ?? 'deepseek-flash');

  function makeApi() {
    return new NodeApiClient(baseUrl, requestTimeoutMs, {
      token: String(config.authToken ?? ''),
      tokenExplicit: true,
      header: String(config.authHeader ?? 'authorization'),
      prefix: String(config.authPrefix ?? 'Bearer'),
      allowRemote: config.allowRemote === true,
    });
  }
  let api = makeApi();

  const sessions = readJsonFile(sessionsFile) ?? {};
  const collectors = new Map(); // sessionId -> collector（跨轮复用，turn/start 时才建回合）
  const queues = new Map();     // sessionId -> [{resolve, reject}]：等这一轮 turn/end 的人
  // 用量簿：sessionId -> Map<turn, Map<stepKey, {seq, buckets, model}>>
  // 键里带 retry 是关键 —— 同一步骤重试是**另一次计费请求**，不能被覆盖掉。
  const usageByTurn = new Map();
  const retryAxis = new Map(); // sessionId -> { turn, step, retry, seq }
  let usageSeen = 0;           // 诊断计数：抓到第一条 usage 时打一行日志
  let stopped = false;

  // 健康观测：回答「dsh 那头到底通不通」。桥活着不等于后端活着 —— 这两件事要分开看。
  let pumpState = 'starting'; // starting | connecting | live | reconnecting
  let pumpErrors = 0;
  let lastEventAt = 0;
  let lastAskOkAt = 0;
  let lastAskFailAt = 0;
  let lastAskError = '';

  function saveSessions() {
    fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
    fs.writeFileSync(sessionsFile, JSON.stringify(sessions, null, 2) + '\n', 'utf8');
  }

  /**
   * 把一条事件里的 usage 记到用量簿。
   *
   * 两条铁律：
   *   ① 同一 (turn, step, retry) 后到**覆盖**先到，绝不累加 ——
   *      重连时快照会重放同一条事件，累加就是「回复很短、账单两倍」。
   *   ② seq 相等也算重放，只有严格更大才允许覆盖 —— 否则旧快照能把新数据改小。
   */
  function trackUsage(sessionId, event) {
    const type = event?.type;

    if (type === 'llm/retry-started') {
      const turn = Number(event.data?.turn);
      const step = Number(event.data?.step);
      if (!Number.isFinite(turn) || !Number.isFinite(step)) return;
      const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : -1;
      const axis = retryAxis.get(sessionId);
      if (axis && axis.seq > seq) return;
      const retry = Number.isFinite(Number(event.data?.retry)) ? Number(event.data.retry) : 1;
      retryAxis.set(sessionId, { turn, step, retry, seq });
      return;
    }

    const raw = usageOfEvent(event);
    if (!raw) return;
    const turn = Number(event.data?.turn);
    const step = Number(event.data?.step);
    if (!Number.isFinite(turn) || !Number.isFinite(step)) return;
    const buckets = normalizeUsage(raw);
    if (totalTokensOf(buckets) === 0) return; // 全零的采样不入账，免得脏数据稀释统计
    if (usageSeen === 0) {
      usageSeen += 1;
      log(`[dsh] 首次抓到用量：turn ${turn} step ${step} → ${totalTokensOf(buckets)} token`);
    }

    const axis = retryAxis.get(sessionId);
    const retry = axis && axis.turn === turn && axis.step === step ? axis.retry : 0;
    const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : -1;

    let turns = usageByTurn.get(sessionId);
    if (!turns) { turns = new Map(); usageByTurn.set(sessionId, turns); }
    let steps = turns.get(turn);
    if (!steps) { steps = new Map(); turns.set(turn, steps); }

    const stepKey = `${step}|${retry}`;
    const prev = steps.get(stepKey);
    if (prev && seq >= 0 && prev.seq >= seq) return;
    steps.set(stepKey, {
      seq,
      buckets,
      model: raw.model ?? event.data?.model ?? null,
    });
  }

  /** 回合结束：把这一轮所有步骤加起来，顺手清内存（没 waiter 也照清）。 */
  function sumTurnUsage(sessionId, turn) {
    const turns = usageByTurn.get(sessionId);
    const steps = turns?.get(turn);
    if (!steps) return null;
    turns.delete(turn);
    if (turns.size === 0) usageByTurn.delete(sessionId);
    const axis = retryAxis.get(sessionId);
    if (axis && axis.turn === turn) retryAxis.delete(sessionId);

    let total = { ...ZERO_BUCKETS };
    let contextTokens = 0;
    let model = null;
    for (const sample of steps.values()) {
      total = addBuckets(total, sample.buckets);
      const stepIn = inputTokensOf(sample.buckets);
      if (stepIn > contextTokens) contextTokens = stepIn;
      if (sample.model) model = sample.model;
    }
    if (totalTokensOf(total) === 0) return null;
    return { ...total, contextTokens, model: model ?? nominalModel };
  }

  // 会话清单：每个进程只捞一次，用来判断「映射里这个 id 还在不在」以及接管旧会话。
  let sessionCatalog = null;
  async function listSessions() {
    if (sessionCatalog) return sessionCatalog;
    try {
      const res = await api.callUnary('session/list', {});
      const items = res?.result?.value?.items;
      sessionCatalog = Array.isArray(items) ? items : [];
    } catch (error) {
      // 取不到就当没有——宁可新开一条，也不能因为清单接口挂了整轮不走。
      log(`[dsh] 取不到会话清单（${error?.message ?? error}），这次不接管旧会话`);
      sessionCatalog = [];
    }
    return sessionCatalog;
  }

  const samePath = (a, b) => {
    if (!a || !b) return true; // 缺一侧就不拿它当判据，免得误判
    const norm = (p) => String(p).replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
    return norm(a) === norm(b);
  };

  /**
   * 在 DSH 里找一个「本来就是她」的旧会话。
   *
   * 为什么需要这一步：她真正的上下文在 DSH 侧，桥这边的 `state/dsh-sessions.json`
   * 只是个便签。便签丢了（清过 state、换过机器、手滑删了、被人 reset 过），
   * 原来的逻辑二话不说 `session/create` —— 结果就是「她突然失忆、还多出一个新会话」，
   * 而那份记忆其实好好躺在 DSH 里。
   *
   * 所以：便签没有这个键、或者记的 id 已经不在 DSH 里时，先去清单里认领。
   * 认领条件全都收窄过，宁可认不出也不乱认：
   *   · 预设必须就是这一轮要用的那张（私聊 yuebai-chat / 群里的 yuebai-group / 各自的卡）
   *   · 工作目录必须是这个 agent 的 cwd
   *   · 标题里必须带桥接提示标记（＝桥造过的会话，不是你在 DSH 界面手敲的那种）
   *   · 不能被别的键占着（一条会话不能同时当两个身份）
   *   · 空白会话不要（开过没说话的，接了等于接着空跑）
   */
  function pickAdoptable(usePreset, items) {
    if (!usePreset || usePreset === 'friend-shell') return null;
    const claimed = new Set(Object.values(sessions));
    let best = null;
    for (const item of items) {
      const id = item?.sessionId;
      if (!id || claimed.has(id) || item.blank === true) continue;
      const view = item.projections?.values ?? {};
      if (String(view.agentPreset ?? '') !== usePreset) continue;
      if (!samePath(item.cwd, sessionCwd)) continue;
      if (hintTag && !String(view.title ?? '').includes(hintTag)) continue;
      const at = Number(item.updatedAt) || 0;
      if (!best || at > best.at) best = { id, at };
    }
    return best?.id ?? null;
  }

  async function ensureSession(key, presetOverride = null, { adoptExisting = true } = {}) {
    // 预设（角色卡）：优先用这一轮点名的那张，没有就退回配置里的全局默认。
    // `__none__` 是显式的「不带任何角色卡」—— 只给摘要这类内部调用用，
    // 没有卡也就没有 MCP 工具，不可能误发消息出去。
    const usePreset = presetOverride === '__none__' ? '' : (presetOverride ? String(presetOverride) : preset);

    const items = await listSessions();
    const existing = sessions[key];
    const alive = existing && (items.length === 0 || items.some((item) => item?.sessionId === existing));
    if (existing && alive) {
      // 进程重启后必须重放 follow，否则这个会话的 turn 事件再也收不到（且没有任何报错）。
      api.events.follow(existing);
      return { sessionId: existing, createdNew: false };
    }

    if (existing && !alive) {
      log(`[dsh] 映射里的会话 ${key} → ${existing} 在 DSH 里已经没了，重新认一个`);
      delete sessions[key];
    }

    // adoptExisting=false 是调用方（如群聊房间）显式要求全新会话的通用选项，与 preset 叫什么名字无关。
    const adopted = adoptExisting ? pickAdoptable(usePreset, items) : null;
    if (adopted) {
      api.events.follow(adopted);
      sessions[key] = adopted;
      saveSessions();
      log(`[dsh] 接管已有会话 ${key} → ${adopted}（preset ${usePreset}，映射里没有这个键，去找了她原来的那条）`);
      return { sessionId: adopted, createdNew: false };
    }

    fs.mkdirSync(sessionCwd, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: sessionCwd }), 'workspace.create');
    const params = { workspaceId: wsValue.workspace.workspaceId };
    if (usePreset) params.agentPreset = usePreset;

    const created = unwrap(await api.sessions.create(params), 'session.create');
    const sessionId = created.sessionId;

    api.events.follow(sessionId);
    sessions[key] = sessionId;
    saveSessions();
    sessionCatalog = null; // 多了一条，下次重新捞
    log(`[dsh] 新建会话 ${key} → ${sessionId}（preset ${usePreset || '无'}）`);
    return { sessionId, createdNew: true };
  }

  async function pump() {
    let retryMs = 3000;
    while (!stopped) {
      pumpState = pumpErrors ? 'reconnecting' : 'connecting';
      try {
        for await (const envelope of api.events.mux({})) {
          if (stopped) return;
          // 任何信封都算「链路还活着」，哪怕内容为空 —— 与旧桥 lastPacketAt 同一口径。
          lastEventAt = Date.now();
          pumpState = 'live';
          const frame = envelope?.payload;
          if (!frame) continue;

          // 开场快照带的是**历史** turn/end。当成新回合处理，会把早就结束的回合再回一遍。
          if (frame.type === 'session/snapshot') continue;
          if (frame.type !== 'session/event') continue;

          // 用量必须先抓：collector 的 push 只拼文本，不碰 usage。
          trackUsage(frame.sessionId, frame.event);

          const collector = collectors.get(frame.sessionId);
          let ended = collector ? collector.push(frame.event) : null;
          if (!ended && frame.event?.type === 'turn/end') {
            // dsh 重启会掐断事件流，`turn/start` 留在旧连接里，重连后只剩后半截。
            // collector 靠 turn/start 记账，查不到就把这条 turn/end 当噪声扔掉 ——
            // 上面那一轮于是干等到 turnTimeoutMs 才报错，这期间所有新消息全堵在队列。
            // turn/end 本身已经证明这一轮结束了，文本空着交回去就行（mcp 模式下
            // 回复本来就走 send，正文不用）。代价是这一轮账上缺一段文本，可接受。
            ended = { turn: frame.event.data?.turn, reason: frame.event.data?.reason, text: '' };
          }
          if (!ended) continue;

          const usage = sumTurnUsage(frame.sessionId, ended.turn);
          const queue = queues.get(frame.sessionId);
          // 一条 turn/end 交到谁手上，全靠这行日志看得见 —— 图片轮出过「一轮分出两条 turn/end，
          // 第一条空转把等待位占掉，第二条真正带话的没人接」的事故。
          log(`[dsh] turn/end #${ended.turn}（${ended.reason?.kind ?? '?'}）正文 ${String(ended.text ?? '').length} 字，排队 ${queue?.length ?? 0}`);
          const waiter = queue?.shift();
          if (!waiter) continue;
          if (queue.length === 0) queues.delete(frame.sessionId);
          waiter.resolve({ ...ended, usage });
        }
        retryMs = 3000;
      } catch (error) {
        if (stopped) return;
        pumpErrors += 1;
        pumpState = 'reconnecting';
        log(`[dsh] 事件流中断：${error?.message ?? error}；${retryMs}ms 后重连`);
      }
      if (stopped) return;
      await sleep(retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
    }
  }

  // ── 轮转 ────────────────────────────────────────────────────────────
  // 口径照旧桥：上下文到软阈值就换会话，硬限不管时机（软 × ratio）。
  // 判断放在「一轮跑完之后」，所以不会把半句话切断 —— 合并窗口那 8 秒照旧。
  // 交接单交给插件写（它自己有 buildHandoff 的口径）；插件被关掉也照样换会话，
  // 不能因为没记忆就把上下文撑到爆。
  // 摘要（她在旧会话里自己写的那段）还没接，交接单目前只有原话现场。
  const recentByKey = new Map(); // key -> [{ isSelf, text, time }]，只留最后几条给交接单
  const lastTurnByKey = new Map(); // key -> { tokens, at }：上一轮吃了多少、什么时候

  function remember(key, item) {
    const list = recentByKey.get(key) ?? [];
    list.push(item);
    recentByKey.set(key, list.slice(-12));
  }

  // ── 摘要回合 ────────────────────────────────────────────────────────────
  // 轮转前让她先写便条：往旧会话里投一段 prompt，等她这一轮说完，只把正文拿回来。
  // 这一轮的 send 全部拦下（bus.setQuiet）—— 便条是写给她自己看的，不是发给人看的。
  // 不记账、不 remember、不更新 lastTurnByKey：它不算一次真正的对话。
  // 超时/失败一律返回空串，由插件走降级，绝不 reject —— 轮转不能被它卡死。
  async function quietAsk(key, promptText, { timeoutMs = Number(config.rotateSummaryTimeoutMs) || 90000 } = {}) {
    const sessionId = sessions[key];
    const text = String(promptText ?? '').trim();
    if (!sessionId || !text) return '';
    try { ctx.bus?.setQuiet?.(key, true); } catch { /* 静默失败也要继续：模型不乱发就不影响 */ }
    let timer = null;
    let waiter = null;
    let queue = null;
    try {
      // 没有 collector 的话 pump 只能把 turn/end 当噪声，正文就丢了（拿回空串）。
      if (!collectors.get(sessionId)) collectors.set(sessionId, createTurnCollector());
      queue = queues.get(sessionId) ?? [];
      queues.set(sessionId, queue);
      const waiting = new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        queue.push(waiter);
        timer = setTimeout(() => {
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          reject(new Error(`摘要回合超时：${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      });
      waiting.catch(() => {});
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text }] });
      if (!accepted?.result?.ok) {
        throw new Error(`prompt 被拒：${accepted?.result?.error?.code ?? '未知'}`);
      }
      const ended = await waiting;
      return String(ended?.text ?? '').trim();
    } catch (error) {
      log(`[dsh] 摘要回合没拿到：${error?.message ?? error}`);
      return '';
    } finally {
      clearTimeout(timer);
      const index = queue ? queue.indexOf(waiter) : -1;
      if (index >= 0) queue.splice(index, 1);
      if (queue && queue.length === 0) queues.delete(sessionId);
      try { ctx.bus?.setQuiet?.(key, false); } catch { /* 同上 */ }
    }
  }

  // 只在「沉睡之后」问一次插件要不要换段：连续聊天不换，免得说到一半被切断。
  // 插件被卸掉就没人答，桥不自行换段 —— 轮转跟着记忆插件走。
  async function maybeRotateOnWake(key) {
    const last = lastTurnByKey.get(key);
    if (!last) return;
    const tokens = Number(last.tokens) || 0;
    if (tokens <= 0) return;
    const idleMs = Date.now() - Number(last.at || 0);
    let decision = null;
    try {
      decision = ctx.plugins?.shouldRotate?.({ key, tokens, idleMs, now: Date.now() }) ?? null;
    } catch (error) {
      log(`[dsh] 问轮转时插件出错：${error?.message ?? error}`);
    }
    if (!decision?.rotate) return;

    const oldSession = sessions[key];
    if (!oldSession) return;
    const now = Date.now();
    const messages = [...(recentByKey.get(key) ?? [])];
    const startedAt = Number(messages[0]?.time) || now;
    try {
      // 插件可以把这一轮拿去写便条（传进去的 ask 就是上面那个静默回合）。
      // 插件是同步实现的也没关系：await 一个非 Promise 一样立刻返回。
      await ctx.plugins?.onRotate?.({
        key,
        tokens,
        messages,
        at: now,
        startedAt,
        endedAt: now,
        ask: (promptText, opts) => quietAsk(key, promptText, opts),
      });
    } catch (error) {
      log(`[dsh] 插件写交接单失败：${error?.message ?? error}`);
    }

    delete sessions[key];
    collectors.delete(oldSession);
    queues.delete(oldSession);
    usageByTurn.delete(oldSession);
    recentByKey.set(key, []);
    lastTurnByKey.delete(key);
    const newSession = await ensureSession(key);
    log(`[dsh] 轮转 ${key}：${tokens} token（${decision.reason ?? 'plugin'}，闲置 ${Math.round(idleMs / 1000)}s）→ 旧 ${oldSession}，新 ${newSession}`);
  }

  async function runTurn({ conversationKey, text, mediaParts, signal, hint, continuation = false, prevText = '', preset: presetOverride = null, adoptExisting = true }) {
    await maybeRotateOnWake(conversationKey);
    const { sessionId, createdNew } = await ensureSession(conversationKey, presetOverride, { adoptExisting });
    // 新会话的第一次开口必须带素材。唤醒门槛（安静够久）管的是「隔久了要不要提醒她，
    // 顺便提一句距上次多久」；它不该顺手把交接单也挡在门外 —— 新段开头往往只安静了几分钟，
    // 按门槛算就永远轮不到便条。换段后 recentByKey 是空的，这里正好当「第一句」的判据。
    const firstTurnOfSession = createdNew || (recentByKey.get(conversationKey) ?? []).length === 0;
    remember(conversationKey, { isSelf: false, text, time: Date.now() });
    // 接续轮：上一轮还没回完时他补的这句，要和上一句在同一段里读，别当成新话题。
    // 只有这种时候才多带一句原话，平时零开销。
    const shownText = continuation && String(prevText).trim()
      ? `他刚才说：${prevText}\n现在接着说：${text}`
      : text;

    // 通用好友空壳模板（friend-shell）：仅在 DSH 真正新建会话的第 1 轮把 roles/*.md 钉在最开头，
    // 之后全程命中前缀 KV Cache，加新好友完全免重启 DSH。
    let friendCardBlock = '';
    if (createdNew && presetOverride !== '__none__') {
      const friend = getFriendByKey(ctx.root ?? PROJECT_ROOT, conversationKey);
      if (friend) {
        const cardText = readFriendCardText(ctx.root ?? PROJECT_ROOT, friend);
        if (cardText) {
          friendCardBlock = `【角色设定（你的身份与说话方式，之后每轮始终保持）】\n（你的名字：${friend.name}）\n${cardText}\n\n`;
          log(`[dsh] 好友 ${friend.name}（${friend.id}）新会话首轮注入角色卡 ${friend.card}（${cardText.length} 字）`);
        }
      }
    }

    // 提示在前、用户在後，各自有明确边界。hint 为空时完全退回原始行为，
    // 不多加任何字符 —— 没配 policy 的部署看到的就是纯粹的「用户说了什么」。
    // 插件块（记忆、交接）夹在系统提示和用户消息之间：
    // 提示在前立规矩，素材跟上，她的原话压最后——模型对末尾最敏感的那一格留给她自己。
    // 插件出错由宿主吞掉并记日志，这里最差就是拿到空串。
    const pluginText = (() => {
      // 无卡内部会话（如 __none__ 摘要/整理回合）不注入聊天记忆，免得污染整理输入。
      if (presetOverride === '__none__') return '';
      try {
        return ctx.plugins?.beforePrompt?.({
          key: conversationKey,
          text,
          hint: hint ?? '',
          firstTurn: firstTurnOfSession,
          wake: Boolean(hint),
        }) ?? '';
      } catch (error) {
        log(`[dsh] 插件注入失败：${error?.message ?? error}`);
        return '';
      }
    })();
    const mergedSysBlock = `${friendCardBlock}${String(pluginText ?? '').trim() ? `${String(pluginText).trim()}\n\n` : ''}`;

    // 不管这一轮有没有唤醒提示，只要带了角色卡或插件块，就统一包在系统提示标记里 ——
    // 否则记忆会裸贴在「用户消息：」上面，翻历史看着像他自己说的话里夹了一串素材。
    const promptText = hint
      ? `${hintTag}\n${hint}\n\n${mergedSysBlock}${hintTagEnd}\n\n用户消息：\n${shownText}`
      : (mergedSysBlock ? `${hintTag}\n\n${mergedSysBlock}${hintTagEnd}\n\n用户消息：\n${shownText}` : shownText);

    // 图片作为独立 content 段跟在文字后面，字段名是 mediaType —— 这是 dsh 的 prompt
    // 实际吃的那个（旧桥跑了大半年验证过的写法），写成 mimeType 会被静默忽略。
    let content = [{ type: 'text', text: promptText }];
    if (Array.isArray(mediaParts) && mediaParts.length) {
      content = [
        ...content,
        ...mediaParts
          .filter((p) => p?.base64)
          .map((p) => ({
            type: 'image',
            mediaType: String(p.mimeType || 'image/jpeg'),
            data: String(p.base64),
            name: String(p.name || 'image.jpg'),
          })),
      ];
      log(`[dsh] 这一轮带了 ${mediaParts.length} 张图（${mediaParts.map((p) => p?.kind ?? 'image').join('/')}）`);
    }

    let collector = collectors.get(sessionId);
    if (!collector) {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }

    const queue = queues.get(sessionId) ?? [];
    queues.set(sessionId, queue);

    let waiter;
    let timer;
    const waiting = new Promise((resolve, reject) => {
      waiter = { resolve, reject };
      queue.push(waiter);
      timer = setTimeout(() => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        reject(new Error(`dsh 回合超时：${turnTimeoutMs}ms 内没有收到 turn/end`));
      }, turnTimeoutMs);
    });
    waiting.catch(() => {}); // prompt 失败时不会 await 它，先兜住避免 unhandled

    const cleanup = () => {
      clearTimeout(timer);
      const index = queue.indexOf(waiter);
      if (index >= 0) queue.splice(index, 1);
      if (queue.length === 0) queues.delete(sessionId);
    };

    try {
      if (signal?.aborted) throw new Error('已取消');
      const accepted = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content,
      });
      if (!accepted?.result?.ok) {
        const err = accepted?.result?.error;
        throw new Error(`prompt 被拒：${err?.code ?? '未知'}: ${err?.message ?? '无消息'}`);
      }

      const ended = await waiting;
      cleanup();

      const usage = ended.usage ?? null;
      if (ended.reason?.kind && ended.reason.kind !== 'completed') {
        // 中断/失败的回合也要把用量带出去 —— 它照样花了几十秒的输入钱。
        // 不带就等于「失败的轮全部免费」，账会系统性偏低，而且低得看不出来。
        const err = new Error(`dsh 回合未正常结束：${ended.reason.kind}`);
        err.usage = usage;
        throw err;
      }
      lastAskOkAt = Date.now();
      const out = String(ended.text ?? '').trim();
      if (out) remember(conversationKey, { isSelf: true, text: out, time: Date.now() });
      // 判轮转用单步最大输入（真实上下文大小），不能用多步累加（MCP 2步会翻倍）。
      lastTurnByKey.set(conversationKey, {
        tokens: Number(usage?.contextTokens) || inputTokensOf(usage) || 0,
        at: Date.now(),
      });
      // 空文本在这里什么都不代表：inline 模式下它是「不想说」，
      // mcp 模式下文本本来就不是回复（说不说看它有没有调 send）。
      // 判沉默是 bus 的事，这里只管把原文交回去，用量照带。
      return { text: out, usage };
    } catch (error) {
      cleanup();
      lastAskFailAt = Date.now();
      lastAskError = String(error?.message ?? error).slice(0, 200);
      throw error;
    }
  }

  function reset(conversationKey) {
    const sessionId = sessions[conversationKey];
    recentByKey.delete(conversationKey);
    lastTurnByKey.delete(conversationKey);
    if (!sessionId) return;
    collectors.delete(sessionId);
    queues.delete(sessionId);
    usageByTurn.delete(sessionId);
    retryAxis.delete(sessionId);
    delete sessions[conversationKey];
    saveSessions();
  }

  /** 连不上那类错误。和「prompt 被拒」「回合超时」必须分开 —— 后者重试没有意义。 */
  function isConnectionError(error) {
    const msg = String(error?.message ?? error);
    if (msg.includes('fetch failed') || msg.includes('ECONNREFUSED') || msg.includes('socket hang up')) {
      return true;
    }
    return error?.cause?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNRESET';
  }

  let lastReobtainAt = 0;

  /**
   * 重新找一遍端口。dsh 每次重启都换端口，桥要是死守启动时那个地址，
   * 之后每条消息都会 11 毫秒内 fetch failed —— 这坑踩过不止一次。
   * 三级解析本身会先探缓存那个地址还活着没，所以这里等价于「确认 dsh 是不是换地方了」。
   */
  async function reobtain(reason) {
    if (Date.now() - lastReobtainAt < 3000) return false;
    lastReobtainAt = Date.now();

    let next = '';
    try {
      next = await resolveBaseUrl({
        configBaseUrl: configuredBaseUrl || legacyBaseUrl,
        cacheFile: portCache,
        log,
      });
    } catch (error) {
      log(`[dsh] ${reason}，重新解析端口也失败了：${error?.message ?? error}`);
      return false;
    }
    if (!next || next === baseUrl) {
      log(`[dsh] ${reason}，但端口没变（仍是 ${baseUrl}）——不像换端口，按原样再试`);
      return true;
    }
    log(`[dsh] ${reason}，端口换了 ${baseUrl} → ${next}，重建客户端`);
    baseUrl = next;
    api = makeApi();
    pumpErrors = 0;
    return true;
  }

  /**
   * 会话本身没了那类错误。只有这种才值得换一个新会话。
   * 和「连不上」必须分开：端口换了不代表会话没了，会话是落盘在 dsh 那边的。
   */
  function isSessionGone(error) {
    const msg = String(error?.message ?? error).toLowerCase();
    if (!msg.includes('session')) return false;
    return /(not[-_ ]?found|不存在|unknown|invalid|no such|找不到)/.test(msg);
  }

  /**
   * 一轮的入口。两种可恢复情况，压在这里一起处理：
   *   1. 会话被删了（dsh 回 session/not-found）—— 作废记录，重建一个；
   *   2. 连不上 dsh —— 重找端口，先拿原 sessionId 试一次，只有它明确说没了才重建。
   *
   * 第 1 种以前漏在外头：它不走 isConnectionError，于是直接被抛上去，表现就是
   * 「在 dsh 里把会话删了之后，这个 QQ 号发什么都失败」—— 因为缓存里那个 id 一直没作废。
   */
  async function askWithRecovery(args) {
    try {
      return await runTurn(args);
    } catch (error) {
      if (isSessionGone(error)) {
        const oldId = sessions[args.conversationKey];
        reset(args.conversationKey);
        log(`[dsh] 旧会话 ${oldId ?? '?'} 在 dsh 那边已经没了（${error?.message ?? error}），重建`);
        return await runTurn(args);
      }
      if (!isConnectionError(error)) throw error;
      if (!(await reobtain('连不上 dsh'))) throw error;

      try {
        return await runTurn(args);
      } catch (second) {
        if (!isSessionGone(second)) throw second;
        const oldId = sessions[args.conversationKey];
        reset(args.conversationKey);
        log(`[dsh] 旧会话 ${oldId ?? '?'} 在 dsh 那边确实没了（${second?.message ?? second}），重建`);
        return await runTurn(args);
      }
    }
  }

  // 事件流必须在任何 follow / prompt 之前就跑起来，否则首轮的 turn/end 会丢在连接建立的空窗里。
  pump().catch((error) => log(`[dsh] 事件流启动失败：${error?.message ?? error}`));
  log(`[dsh] 已就绪 ${baseUrl}（preset ${preset || '无'}）`);

  return {
    name: 'dsh',
    baseUrl,
    async ask(args) { return askWithRecovery(args); },
    reset,
    async stop() { stopped = true; },

    /**
     * 后端健康快照。桥活着但 dsh 挂了，是「她还理人但每次报错」；
     * dsh 活着但事件流断了，是「消息进得去、回复出不来」。两种都要能分开看到。
     */
    health() {
      const now = Date.now();
      let port = null;
      try { port = Number(new URL(baseUrl).port) || null; } catch { /* baseUrl 坏了就报 null */ }
      return {
        baseUrl,
        port,
        pumpState,
        pumpErrors,
        lastEventAt: lastEventAt || null,
        lastEventAgoMs: lastEventAt ? now - lastEventAt : null,
        lastAskOkAt: lastAskOkAt || null,
        lastAskFailAt: lastAskFailAt || null,
        lastAskError: lastAskError || null,
        preset: preset || null,
      };
    },
  };
}