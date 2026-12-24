// 装配：读 config → 按名字加载 adapter / agent → 接线 → 等信号。
//
// 这里刻意不写任何业务判断。想看 core 到底做了哪些事，去看 core/bus.js。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from './core/router.js';
import { createAggregator } from './core/aggregate.js';
import { createTurnLog } from './core/log.js';
import { createActivityLog } from './core/activity.js';
import { createAccessGuard } from './core/access.js';
import { Bus } from './core/bus.js';
import { createLogTee } from './core/logtee.js';
import { watchConfig } from './hotconfig.js';
import { resolvePriceTable } from './core/usage.js';
import { loadAdapter, loadAgent, loadPolicy } from './load.js';
import { createGateway } from './gateway.js';
import { createHealthWriter } from './health.js';
import { resolvePacksDir, scanPacks } from './sticker-lib.js';
import { createPluginHost } from './plugins/host.js';
import { autoSyncDist } from './core/selfsync.js';
// 群聊是旁路模块：不进 core，只借用 core 的入站/账本/会话。没配 cfg.rooms 就等于不存在。
import { createRooms } from './rooms/index.js';
import { createTeaRoomService } from './tea-room.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CONFIG_PATH = path.join(ROOT, 'config.json');

// 跑的是打包副本时，先把仓库里更新的源码复制过来。
// 这里复制的是「下一次启动要用」的代码 —— 本次进程已经 import 完，改不到自己身上。
// 所以它只负责让「改完重启一次」必然生效，不假装本次就是新的。
// （guard 那边也做一次，那次在 spawn 之前，所以 guard 拉起时本次就是新的。）
try {
  const synced = autoSyncDist({ root: ROOT });
  if (synced.synced) {
    console.warn(`[core] 源码和运行副本不一致，已同步 ${synced.synced} 个文件（本次跑的还是旧代码，再重启一次生效）`);
    if (synced.overwritten?.length) {
      console.warn(`[core] 其中 ${synced.overwritten.length} 个文件是覆盖的，旧版留在 state/sync-backup/`);
    }
  }
} catch (error) {
  console.warn(`[core] ⚠️ 启动时自动同步失败：${error?.message ?? error}`);
}

if (!fs.existsSync(CONFIG_PATH)) {
  console.error(`找不到配置文件：${CONFIG_PATH}`);
  process.exit(1);
}

const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const behavior = cfg.behavior ?? {};
// 发送权从哪来：'mcp' 是常态（模型调 send → gateway → core → adapter），
// 'inline' 是逃生门（生成完 core 直接发）。缺省走 mcp，想退回老路要显式写 inline。
const sendMode = cfg.sendMode === 'inline' ? 'inline' : 'mcp';
const ctx = {
  // 同时写 stdout 和 state/bridge.log：控制台要 tail 它，你关掉窗口也不丢。
  log: createLogTee({ file: path.join(ROOT, 'state', 'bridge.log') }),
  root: ROOT,
  resolve: (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p)),
};

// 崩溃记录：Node 默认对未捕获异常直接静默退出，什么都不留。
// 上一次桥就是这么没的 —— bridge.log 里只是「日志突然停住」，看不出任何原因。
// 写清楚再 exit(1)：code 非 0 时 guard 会把它拉起来。
process.on('uncaughtException', (error) => {
  try { ctx.log(`💥 [fatal] uncaughtException：${error?.stack ?? error}`); } catch { /* 连日志都写不了就算了 */ }
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  try { ctx.log(`💥 [fatal] unhandledRejection：${reason?.stack ?? reason}`); } catch { /* 同上 */ }
  process.exit(1);
});

const adapter = await loadAdapter(cfg.adapter, cfg.adapters?.[cfg.adapter] ?? {}, ctx);
// 插件先于 agent 就位：agent 每轮组装 prompt 时要问它要一块文本（记忆就是靠这个进来的）。
// 加载失败只记日志 —— 一个插件坏了，桥还得能用。
const plugins = createPluginHost({ root: ROOT, log: ctx.log });
await plugins.refresh();
plugins.start();
ctx.plugins = plugins;
const agent = await loadAgent(cfg.agent, cfg.agents?.[cfg.agent] ?? {}, ctx);
// 给插件提供「无卡内部模型调用」（如 memory-v2 后台增量整理）：走 dsh 自己的 flash，
// 用完即 reset，不累积上下文，也不带角色卡/MCP，绝不会误发聊天消息。
plugins.setAuxAsk(async (promptText, { key = 'plugin-aux', timeoutMs } = {}) => {
  const convKey = String(key || 'plugin-aux');
  try {
    const out = await agent.ask({ conversationKey: convKey, text: String(promptText ?? ''), preset: '__none__' });
    return String(out?.text ?? '').trim();
  } catch (error) {
    ctx.log(`[plugins] 内部模型调用失败（${convKey}）：${error?.message ?? error}`);
    return '';
  } finally {
    try { agent.reset?.(convKey); } catch { /* 清理失败不影响结果 */ }
  }
});
// 策略是可选的：没有就全放行（私聊行为）。将来群聊就配一个 policy 名字。
const policy = cfg.policy ? await loadPolicy(cfg.policy, cfg.policies?.[cfg.policy] ?? {}, ctx) : null;
const policyName = cfg.policy ?? null;

const router = new Router({
  file: ctx.resolve(behavior.routerStore ?? 'state/router.json'),
  // 会话键 → 记忆身份的别名表。不配就是「一个平台一份记忆」（默认）。
  // 配了才能让同一个人跨平台共用后端 session —— adapter 仍然如实报自己的平台。
  aliases: cfg.agents?.[cfg.agent]?.memoryAliases ?? cfg.memoryAliases ?? {},
});
// 别名一旦生效，两个来源就是同一个后端会话，也就共用同一条判忙队列。
// 这件事不能悄悄发生：不喊出来的话，以后的「回复串了」「两个人抢一轮」会查很久。
{
  const aliases = cfg.agents?.[cfg.agent]?.memoryAliases ?? cfg.memoryAliases ?? {};
  const pairs = Object.entries(aliases).filter(([from, to]) => typeof to === 'string' && to && to !== from);
  if (pairs.length) {
    ctx.log(`[core] 记忆身份别名已启用 ${pairs.length} 条（这些来源共用同一条队列、同一个后端会话）：`);
    for (const [from, to] of pairs) ctx.log(`  ${from} → ${to}`);
  } else {
    ctx.log('[core] 记忆身份 = 会话键（没配别名，一个平台一份记忆）');
  }
}
const turnLog = createTurnLog({ file: ctx.resolve(behavior.turnLog ?? 'state/turns.jsonl') });
// 活动流水：给人看的「谁说了什么、回没回」，控制台的日志面板会读它。
const activity = createActivityLog({ file: ctx.resolve(behavior.activityLog ?? 'state/activity.log'), maxLines: 500 });

// 白名单：没配 cfg.allow / cfg.deny 就不启用过滤，但启动时必须把这件事喊出来。
// 配上就是 fail-closed——名单外的人一条都进不来。
const access = createAccessGuard({
  allow: cfg.allow,
  deny: cfg.deny,
  allowAllWhenEmpty: cfg.allowAllWhenEmpty === true,
});

// 白名单里的会话，给「测试投递」兜底：冷启动、还没聊过天的时候，也得有个地方能试一下链路。
// 键格式必须和 Router 一致（platform:kind:id），否则 bus 认不出来。
function testTargets(cfgNow = cfg) {
  const platform = adapter.name ?? cfgNow.adapter;
  const own = (cfgNow.allow ?? {})[platform] ?? {};
  const list = [];
  for (const id of own.private ?? []) {
    if (id == null) continue;
    list.push({ key: `${platform}:private:${id}`, conversation: { kind: 'private', id } });
  }
  for (const id of own.groups ?? []) {
    if (id == null) continue;
    list.push({ key: `${platform}:group:${id}`, conversation: { kind: 'group', id } });
  }
  return list;
}

// bus 与 aggregator 互相引用，用 let 留个先声明后赋值，避免为了顺序把代码拗成怪形状。
let bus;
// 群聊模块也要等 bus 建好才能建（它要拿 bus 的入站入口），所以同样先声明。
let rooms = null;
let teaRoom = null;
const aggregator = createAggregator({
  windowMs: Number(behavior.aggregateMs) || 8000,
  // 最长等待：一个人不停地说时，不能让他把这一轮无限往后推。
  // 0 或不填 = 不设上限（旧行为，留给想关掉的人）。
  maxWaitMs: Number.isFinite(Number(behavior.aggregateMaxMs)) ? Number(behavior.aggregateMaxMs) : 30000,
  onFlush: (key, items, meta) => bus.onBatch(key, items, meta),
});

// MCP 进程的「在场证明」。MCP server 是 dsh 起的独立进程，桥看不见它的生死，
// 所以让它每 25 秒报一次到、每次 send 报一条回执。用来把这一轮的结局分清：
// 模型选择不说 / 工具根本没连上 / 工具报错，账上必须能分开。
const mcpPresence = { lastAliveAt: 0, everAlive: false, pids: new Map(), lastEvent: null };

bus = new Bus({
  adapter,
  agent,
  router,
  aggregator,
  turnLog,
  mcpPresence,
  // 待发送批次落盘：崩在合并窗口里的那几条能捞回来（QQ 那边已经确认过，不会重推）。
  pendingFile: ctx.resolve('state/pending.json'),
  rescueTtlMs: Number(behavior.rescueTtlMs) || 300_000,
  splitOptions: {
    maxChars: Number(behavior.maxChars) || 600,
    maxParts: Number(behavior.maxParts) || 8,
    // 「两条之间像把一句话拆开了」那条软提醒：默认关，多嘴多于有用。
    splitWarn: behavior.splitWarn === true,
  },
  // 一轮最多说几条（跨多次 send 累计）。默认 6；想更少就改 behavior.maxSendsPerTurn。
  maxSendsPerTurn: Number(behavior.maxSendsPerTurn) || 6,
  // 不在回合里也收：dsh 界面里直接和她说话时，send 没有在途回合可投；
  // 打开就落到最近聊过的会话上。默认关，要开写 behavior.offTurnDeliver=true。
  offTurnDeliver: behavior.offTurnDeliver === true,
  // 最近跟谁说过话落盘过夜 —— 重启后回合外的 send 还认得收件人。
  lastTargetFile: ctx.resolve('state/last-target.json'),
  // 表情目录。目录不存在就等于没有表情，toParts 收到表情会直接拒。
  stickerDir: (() => {
    const raw = cfg.stickers?.dir ?? 'assets/stickers';
    const dir = path.resolve(ROOT, String(raw));
    try {
      return fs.statSync(dir).isDirectory() ? dir : null;
    } catch {
      ctx.log(`[core] 表情目录不存在：${dir}（发不了表情，其它不受影响）`);
      return null;
    }
  })(),
  // 表情图库（meme-packs）。启动时扫一次，之后只读；增删表情归 dsh-meme，不归这里管。
  stickerPacks: (() => {
    const dir = resolvePacksDir(cfg.stickers?.packsDir, ROOT);
    const packs = scanPacks(dir);
    if (packs.length) ctx.log(`[core] 表情库 ${dir}：${packs.length} 个包`);
    return packs;
  })(),
  // 闸门：policy 实现了 shouldWake 就交给它判断，没实现（或压根没配 policy）就全放行。
  // 箭头包一层是为了不丢 this。
  shouldWake: typeof policy?.shouldWake === 'function'
    ? (incoming, extra) => policy.shouldWake(incoming, extra)
    : () => 'default',
  // policy 整个交进去：bus 会自己挑它实现了哪些钩子，没实现的不调。
  policy,
  policyHookTimeoutMs: Number(behavior.policyHookTimeoutMs) || 3000,
  // 价目表：只影响「把 usage 折成钱」这一步，不影响任何收发行为。缺省走内置表。
  pricing: cfg.pricing,
  sendMode,
  maxBatchChars: Number(behavior.maxBatchChars) || 1200,
  turnLeaseMs: Number(behavior.turnLeaseMs) || 900000,
  // 主动开口的小时配额。policy 能发起一轮，但发几轮由 core 说了算。
  askOnceMaxPerHour: Number(behavior.askOnceMaxPerHour ?? 2),
  access,
  log: ctx.log,
  activity,
  testConversations: testTargets(),
  // 回合收尾：通知群聊广播 + 触发插件 afterTurn（让 memory-v2 增量缓冲本轮对话）。
  onTurnDone: (info) => {
    rooms?.onTurnDone(info);
    plugins.afterTurn({
      key: info.chanKey || info.key,
      rawKey: info.key,
      conversation: info.conversation,
      text: info.inText ?? '',
      reply: info.reply ?? '',
      usage: info.usage ?? null,
      outcome: info.outcome,
      at: Date.now(),
    });
  },
});

// agent（dsh）在轮转时要开「摘要回合」，那一轮的话不许发出去 —— 靠 bus 的静默窗口拦。
ctx.bus = bus;
// 给插件（如 heartbeat 闹钟）暴露主动唤醒与会话定位能力。
plugins.setBusBridge({
  askOnce: (p) => bus.askOnce(p),
  pickTarget: (k) => bus.pickPrivateTarget(k),
  getLastSpeakAt: (k) => bus.getLastSpeakAt(k),
  pushLocalCard: (part) => adapter.pushLocalCard?.(part) ?? false,
});

// 群聊：没配 cfg.rooms 就整段跳过（对象为空 = 零房间 = 一个接口都不对外暴露）。
// 挂到 ctx 上是为了让 webchat adapter 的 /in 认得 body.room（adapter 不认识成员表）。
rooms = createRooms({
  config: cfg.rooms ?? {},
  bus,
  adapterName: adapter.name,
  log: ctx.log,
  // 「昨天这屋」要读 state/webchat-history.jsonl，路径得知道项目根在哪
  root: ROOT,
  // 昨天的总结：借 dsh 跑一次，显式不带角色卡（__none__）。
  // 没有卡就没有 MCP 工具，它不可能顺手把摘要当消息发出去。
  digest: async (text) => {
    try {
      const out = await agent.ask({ conversationKey: 'room-digest', text, preset: '__none__' });
      return String(out?.text ?? '').trim();
    } catch (error) {
      ctx.log(`[rooms] 昨天总结调用失败：${error?.message ?? error}`);
      return '';
    }
  },
});
ctx.rooms = rooms;
teaRoom = createTeaRoomService({
  root: ROOT,
  configPath: CONFIG_PATH,
  cfg,
  platform: adapter.name,
  rooms,
  bus,
  agent,
  adapter,
  log: ctx.log,
});

// MCP 模式要先把网关立起来：dsh 那边可能在 adapter 连上之前就来调 send。
// 网关只认「当前在途的那一轮」，没有在途就拒 —— 它不负责排队，那是 core 的事。
let gateway = null;
if (sendMode === 'mcp') {
  const g = cfg.gateway ?? {};
  gateway = await createGateway({
    host: String(g.host ?? '127.0.0.1'),
    port: Number(g.port) || 4101,
    token: String(g.token ?? ''),
    // 撞车：同一个人在 90 秒内把几乎同一句再说一遍，直接拒。
    // 只比"自己说过的"，不比他说的 —— 小群里正常接话本来就该重复词。
    onSend: async (payload) => {
      const body = payload?.text
        ?? (Array.isArray(payload?.parts) ? payload.parts.map((p) => p?.text ?? '').join(' ') : '');
      if (rooms?.isRepeat?.(payload?.agent, body)) {
        const error = new Error('这句你刚说过了，换个说法，或者这轮先不说');
        error.code = 'SEND_DUP';
        throw error;
      }
      const result = await bus.deliverCurrent(payload);
      rooms?.noteSent?.(payload?.agent, body);
      return result;
    },
    onTestSend: (payload) => bus.testDeliver(payload),
    onAdminSay: (payload) => bus.adminSay(payload),
    onRecall: (payload) => bus.recall(payload),
    // 群聊歇业：只有 rooms 存在、且这个 agent 真在房间里才成。
    // rooms 为 null（没配群）时老实说没做成，别让模型以为歇上了。
    onRest: (payload) => (rooms ? rooms.rest(payload) : { ok: false, reason: '群聊没开' }),
    // 自定闹钟（心跳插件）：插件停用或卸载时自动返回未启用，完全解耦。
    onAlarm: (payload) => plugins.callAction('heartbeat', 'alarm', payload),
    // 手账本与小本本插件：插件停用或卸载时自动返回未启用，完全解耦。
    onNotebook: (payload) => plugins.callAction('fish-notebook', 'notebook', payload),
    // 通用插件动作转发口（如桌角小玩具、单插件热重载及未来新增插件，彻底免改宿主）。
    onPluginAction: ({ plugin, action, payload } = {}) => (
      action === '__reload__'
        ? plugins.reload(plugin)
        : plugins.callAction(plugin, action, payload ?? {})
    ),
    // 会话重置口（如好友换角色卡或重开对话时清空对应 DSH 会话映射）。
    onResetSession: ({ key } = {}) => {
      const k = String(key ?? '').trim();
      if (!k) return { ok: false, error: '缺少 key' };
      agent.reset?.(k);
      ctx.log(`[core] 已重置会话 ${k}`);
      return { ok: true, key: k };
    },
    onTeaRoom: async (body = {}) => {
      if (!teaRoom) throw Object.assign(new Error('茶水间服务尚未就绪'), { status: 503 });
      switch (body.action) {
        case 'status': return teaRoom.status();
        case 'create': return teaRoom.create({ name: body.name, members: body.members });
        case 'delete': return teaRoom.delete({ confirm: body.confirm === true });
        case 'ackRestart': return teaRoom.ackRestart();
        case 'createCard': return teaRoom.createRoleCard(body);
        case 'importExamples': return teaRoom.importExamples();
        default: throw Object.assign(new Error(`未知茶水间动作：${body.action ?? '(空)'}`), { status: 400 });
      }
    },
    onMcpAlive: ({ pid } = {}) => {
      mcpPresence.lastAliveAt = Date.now();
      // 只有它报过到，我们才知道「不在场」意味着什么。从没报过的是旧版 server，
      // 那时候的沉默是「没这个能力」，不能判成故障。
      mcpPresence.everAlive = true;
      if (pid) mcpPresence.pids.set(String(pid), Date.now());
    },
    onMcpEvent: (payload = {}) => {
      // 事件也是在场证明：能上报就说明进程活着、连得上桥。
      mcpPresence.lastAliveAt = Date.now();
      mcpPresence.everAlive = true;
      mcpPresence.lastEvent = {
        at: Date.now(),
        kind: String(payload.kind ?? 'unknown'),
        reason: payload.reason ? String(payload.reason) : null,
        pid: payload.pid ? String(payload.pid) : null,
      };
    },
    log: ctx.log,
  });
}

await bus.attach();
// 群聊的定时器要等 adapter 接上再起：起来第一件事可能就是往队列里投，投出去没人接会白跑。
rooms.start();
// 接上之后再捞：这些话要投出去，得先有 adapter。
// 近的照常回，太旧的直接丢（崩了一整夜，第二天早上突然接昨晚的话比丢话更不像人）。
const rescued = bus.restorePending();
if (rescued.restored || rescued.dropped) {
  ctx.log(`[core] 崩溃恢复：捞回 ${rescued.restored} 条，丢弃 ${rescued.dropped} 条（超过 ${Math.round(bus.rescueTtlMs / 1000)}s 的）`);
}
ctx.log(`[core] adapter=${adapter.name} agent=${agent.name} policy=${policy?.name ?? '全放行'} 已接线，合并窗口 ${behavior.aggregateMs ?? 8000}ms`);
ctx.log(sendMode === 'mcp'
  ? '[core] 发送权在模型手上（mcp）：生成完不自动发，等 send 投进来'
  : '[core] 发送权在 core（inline）：生成完直接发');

// ── 热加载 ────────────────────────────────────────────────
// 只改「运行期参数」，不改装配：adapter / agent / policy 的名字、端口、发送模式改了
// 必须重启 —— 那些是进程和连接级的东西，热换等于把半截链路留在内存里。
// 房间参数与茶水间的增删/成员变化统一交给 rooms.syncConfig 热对齐（新 preset 仍需重启 DSH 才加载）。

const startup = {
  adapter: cfg.adapter,
  agent: cfg.agent,
  policy: cfg.policy,
  sendMode,
  gatewayPort: Number(cfg.gateway?.port) || 4101,
};

function applyConfig(next) {
  const mustRestart = [];
  if (next.adapter !== startup.adapter) mustRestart.push('adapter');
  if (next.agent !== startup.agent) mustRestart.push('agent');
  if ((next.policy ?? null) !== startup.policy) mustRestart.push('policy');
  if ((next.sendMode === 'inline' ? 'inline' : 'mcp') !== startup.sendMode) mustRestart.push('sendMode');
  if ((Number(next.gateway?.port) || 4101) !== startup.gatewayPort) mustRestart.push('gateway.port');
  // 茶水间创建/删除已经由 teaRoom 服务主动热增删；这里兜底外部手改 config.json 时的房间/参数同步。
  if (rooms) rooms.syncConfig?.(next.rooms);
  if (mustRestart.length) {
    ctx.log(`[hot] ${mustRestart.join(' / ')} 改了，必须重启才生效（其余参数照常应用）`);
  }

  // 白名单：fail-closed 的名单，换掉立即生效，不用等下一轮。
  bus.access = createAccessGuard({
    allow: next.allow,
    deny: next.deny,
    allowAllWhenEmpty: next.allowAllWhenEmpty === true,
  });
  ctx.log(`[hot] 白名单：${bus.access.configured ? bus.access.describe() : '未配置（不启用过滤）'}`);
  // 测试投递的可达范围跟着白名单走：名单改了，它能发到的地方就跟着改。
  bus.testConversations = testTargets(next);

  const b = next.behavior ?? {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  bus.maxBatchChars = num(b.maxBatchChars, bus.maxBatchChars);
  bus.turnLeaseMs = num(b.turnLeaseMs, bus.turnLeaseMs);
  bus.askOnceMaxPerHour = num(b.askOnceMaxPerHour, bus.askOnceMaxPerHour);
  bus.splitOptions = {
    maxChars: num(b.maxChars, 600),
    maxParts: num(b.maxParts, 8),
    splitWarn: b.splitWarn === true,
  };
  if (next.pricing) bus.priceTable = resolvePriceTable(next.pricing);
  aggregator.setWindowMs(num(b.aggregateMs, aggregator.windowMs()));
  aggregator.setMaxWaitMs(num(b.aggregateMaxMs, aggregator.maxWaitMs()));

  // policy 只换参数，不重建：计时状态（安静了多久）必须活着，改参数不该把它归零。
  const nextPolicyName = next.policy ?? policyName;
  if (policy?.reload) policy.reload(next.policies?.[nextPolicyName] ?? {});

  ctx.log('[hot] 新配置已应用（不用重启）');
}

const configWatcher = watchConfig({ file: CONFIG_PATH, log: ctx.log, onReload: applyConfig });
ctx.log('[hot] 已盯住 config.json：保存即生效（装配项除外）');

// ── 健康快照 ──────────────────────────────────────────────
// 只报「我看到了什么」，不宣称「一切正常」。
// adapter 能证明 WS 活着、有帧在流；证明不了 hook 收得到 QQ 数据 ——
// 旧桥能问 SnowLuma 的 get_status 拿到 good，我们只连 WS，拿不到那一层。
// 所以这里刻意不写「全部正常」这种结论，只写「哪一环没看到证据」。
const secOf = (ms) => `${Math.round((Number(ms) || 0) / 1000)}s`;

function adapterHealth() {
  const h = adapter.health?.();
  if (!h) return { ok: null, problems: [], detail: { note: '该 adapter 不上报连接状态' } };
  const problems = [];
  switch (h.state) {
    case 'connected':
      if (h.stale) {
        problems.push(`WS 显示已连接，但 ${secOf(h.lastFrameAgoMs)} 没有任何帧（阈值 ${secOf(h.deadlineMs)}），链路可能僵死`);
      }
      break;
    case 'connecting':
      // 刚启动那一会儿本来就在握手，别立刻喊
      if (h.sinceMs > 30_000) problems.push(`WS 一直连不上（已 ${secOf(h.sinceMs)}）`);
      break;
    case 'reconnecting':
      // 断一秒就喊会吵；超过一分钟还在重连才算真的出事
      if (h.sinceMs > 60_000) {
        problems.push(`WS 重连中（${h.why ?? '原因未知'}），已 ${secOf(h.sinceMs)}，累计 ${h.retries} 次`);
      }
      break;
    case 'stopped':
      problems.push('adapter 已停止');
      break;
    default:
      problems.push(`WS 状态未知（${h.state}）`);
  }
  return { ok: problems.length === 0, problems, detail: h };
}

function agentHealth() {
  const h = agent.health?.();
  if (!h) return { ok: null, problems: [], detail: { note: '该 agent 不上报健康状态' } };
  const problems = [];
  if (h.pumpState === 'reconnecting') {
    problems.push(`dsh 事件流在重连（已失败 ${h.pumpErrors} 次）：消息发得进去，回复可能收不到`);
  }
  if (h.lastAskFailAt && h.lastAskFailAt > (h.lastAskOkAt ?? 0)) {
    problems.push(`最近一次请求失败：${h.lastAskError}`);
  }
  return { ok: problems.length === 0, problems, detail: h };
}

function coreHealth() {
  const h = bus.health();
  const pending = aggregator.pending();
  const problems = [];
  for (const turn of h.active) {
    if (turn.leaseUsedPct != null && turn.leaseUsedPct >= 80) {
      problems.push(`有一轮已跑 ${secOf(turn.ms)}（租约用了 ${turn.leaseUsedPct}%），疑似卡住：${turn.key}`);
    }
  }
  return { ok: problems.length === 0, problems, detail: { ...h, pending } };
}

const health = createHealthWriter({
  file: path.join(ROOT, 'state', 'health.json'),
  intervalMs: 10_000,
  log: ctx.log,
  sources: [
    { name: 'adapter', read: adapterHealth },
    { name: 'agent', read: agentHealth },
    { name: 'core', read: coreHealth },
    {
      name: 'gateway',
      read: () => ({
        ok: sendMode === 'mcp' ? Boolean(gateway) : null,
        problems: sendMode === 'mcp' && !gateway ? ['网关没起来：模型发不出消息'] : [],
        detail: { port: Number(cfg.gateway?.port) || null, up: Boolean(gateway) },
      }),
    },
  ],
});
if (access.configured) {
  ctx.log(`[core] 白名单：${access.describe()}`);
} else {
  ctx.log('[core] ⚠️ 未配置白名单（config.json 里没有 allow）：任何能给这个号发消息的人都能唤醒 agent');
}

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    ctx.log('\n[core] 收到退出信号，收尾中…');
    // 先关网关：不再接受新投递，剩下的交给 drain 把这轮跑完。
    if (gateway) await gateway.close().catch(() => {});
    configWatcher.stop();
    health.stop();
    rooms.stop();
    await bus.drain();
    ctx.log('[core] 已退出');
    process.exit(0);
  });
}
