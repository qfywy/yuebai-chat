// core 的正中间：收一条 → 算会话键 → 过策略闸门 → 等窗口合并 → 串行问 agent → 分条 → 发回 → 记账。
//
// 四条不变量：
//   ① 同一个会话的处理必须串行。否则前一轮没回完，后一轮又进来，回复会错位。
//   ② 处理过程中出错不能把队列卡死。finally 里一定要放行下一批。
//   ③ 入站顺序必须保住。策略钩子可能是异步的，异步就不能让后到的消息插到前面去。
//   ④ 闸门（shouldWake）可以换，但 core 不关心它为什么放行或拦截 —— 只认字符串或 null。

import fs from 'node:fs';
import path from 'node:path';
import { split, splitBoundaryWarning } from './split.js';
import { createDedupe } from './dedupe.js';
import { createAccessGuard } from './access.js';
import { clip } from './activity.js';
import { createScheduler } from './schedule.js';
import { inputTokensOf, normalizeUsage, priceUsage, resolvePriceTable, totalTokensOf } from './usage.js';
import { resolveId } from '../sticker-lib.js';
import { isFriendKey } from '../friends.js';

/** 表情目录里认的扩展名。和 mcp/server.js 的 STICKER_EXTS 是同一份口径。 */
const STICKER_EXTS = new Set(['.gif', '.png', '.jpg', '.jpeg', '.webp']);

/**
 * 从 parts 的一个元素里认出表情名。宽容三种写法，因为模型不一定会严格照 schema 写：
 *   {sticker:"猫"}  /  {type:"sticker", name:"猫"}  /  {name:"猫"}（不带 text 时）
 * 只认「名字」，不认路径 —— 路径校验在 resolveSticker 里做。
 */
function stickerNameOf(p) {
  if (!p || typeof p !== 'object') return '';
  let raw = p.sticker;
  if (raw === undefined && p.type === 'sticker') raw = p.name;
  if (raw === undefined && p.name !== undefined && p.text === undefined) raw = p.name;
  return String(raw ?? '').trim();
}

/** 流水账里的文字视图：表情没有字，用「[表情:名字]」占个位，日志才读得懂。 */
export function partsAsText(parts) {
  return (parts ?? []).map((p) =>
    p?.type === 'sticker' ? `[表情:${p.name}]` : String(p?.text ?? ''),
  );
}

/** 只取纯文字那几段。断点检测不该看见表情占位符，否则会把「[表情:x]」当成半句话。 */
export function textOnlyOf(parts) {
  return (parts ?? []).filter((p) => p?.type === 'text').map((p) => String(p.text ?? ''));
}

/** 合并成一段文字。群聊要带上说话人，否则五个人一起说话就变成「我是我他是他」。 */
function formatBatch(items, withSender) {
  if (!withSender) return items.map((i) => i.text).join('\n');
  return items.map((i) => {
    const who = i.sender?.name || i.sender?.id || '某人';
    return `${who}：${i.text}`;
  }).join('\n');
}

/** 一批消息最多拼多少字。从最新往回取，前面丢掉的只留一句提示，不逐条塞。 */
function trimBatch(items, maxChars) {
  if (!maxChars || maxChars <= 0) return { items, dropped: 0 };
  const total = items.reduce((n, i) => n + String(i.text ?? '').length, 0);
  if (total <= maxChars) return { items, dropped: 0 };
  const kept = [];
  let n = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const len = String(items[i].text ?? '').length;
    if (n + len > maxChars && kept.length) break;
    n += len;
    kept.unshift(items[i]);
  }
  return { items: kept, dropped: items.length - kept.length };
}

export class Bus {
  constructor({
    adapter, agent, router, aggregator, turnLog, splitOptions,
    shouldWake, policy, maxBatchChars = 1200, turnLeaseMs = 900000, dedupe, access, log,
    policyHookTimeoutMs = 3000, pricing, sendMode = 'inline', askOnceMaxPerHour = 2, activity,
    testConversations = [], stickerDir = null, stickerPacks = [], mcpPresence = null,
    pendingFile = null, rescueTtlMs = 300_000,
    // 一轮最多说几条（跨多次 send 累计）。实测有模型在收尾时反复调 send，
    // 一轮喊了 27 句「我撤了」—— 这不是表达欲，是卡在「怎么结束」上。
    maxSendsPerTurn = 6,
    // 不在回合里也收：见下面 offTurnDeliver 的说明。默认关，要开就显式传 true，关着就退回「没有投递对象」。
    offTurnDeliver,
    lastTargetFile = null,
    // 群聊可选钩子：一轮结束时叫一声。private 部署不传，等于没有。
    onTurnDone = null,
  }) {
    this.adapter = adapter;
    this.agent = agent;
    this.router = router;
    this.aggregator = aggregator;
    this.turnLog = turnLog;
    this.splitOptions = splitOptions;
    // 表情目录。null 就是这套桥不发表情（toParts 收到表情元素会直接拒）。
    this.stickerDir = stickerDir;
    // 表情包的纯数据清单（{id, dir}），由外层扫好传进来 —— core 只拿它做路径校验，不自己读目录。
    this.stickerPacks = stickerPacks;
    // 闸门：返回非空（字符串原因）就放行，返回 null/'' 就拦。默认全放行 = 私聊行为。
    this.shouldWake = shouldWake ?? (() => 'default');
    this.maxBatchChars = maxBatchChars;
    // 回合判忙租约。超时只解除判忙，不中断在途请求 —— 在途那轮可能真在跑长工具，
    // 强行中断会留下半个 turn。租约到期后新批次可以进来，旧轮回来了照样正常落日志。
    this.turnLeaseMs = turnLeaseMs;
    // 这一轮的话最多分摊成几条。超了就不再发了 —— 但要走 CATCH 分支给一句收束语，
    // 不能静默吞掉：静默吞掉它会以为链路坏了，接着试第二次。
    this.maxSendsPerTurn = Math.max(1, Number(maxSendsPerTurn) || 6);
    // 不在回合里也能发：有人在 dsh 界面里直接对着她说话时，那一轮桥这边根本不知道，
    // 于是 send 找不到投递对象。打开这一条，话就落到最近聊过的那个会话上。
    // 默认关 —— 「猜着发给谁」比「不发」更危险，要开就显式在 behavior.offTurnDeliver 里开。
    this.offTurnDeliver = offTurnDeliver === true;
    this.dedupe = dedupe ?? createDedupe();
    // 白名单。不传就不过滤（selftest / 开发期 adapter 不受影响）；传了就是 fail-closed。
    this.access = access ?? createAccessGuard({});
    this.blockedCount = 0;
    this.blockedLogAt = 0;
    this.log = log ?? ((...a) => console.log(...a));
    // 活动流水（给人看的，和 bridge.log 的技术日志不是一回事）。不传就是没有。
    this.activity = typeof activity === 'function' ? activity : null;
    // 每个会话最近一句用户原话 —— 只给「接续轮」当锚点用。
    this.lastUserTextByKey = new Map();
    // 策略插件。core 只认「有没有这个方法」，不认方法里写了什么。
    // 一个钩子都没有的 policy 等于没有 policy（loadPolicy 已经挡过这一层）。
    this.policy = policy ?? null;
    this.policyHookTimeoutMs = policyHookTimeoutMs;
    // 价目表：只用来把 agent 报上来的 usage 折成钱。core 不认识模型名，也不判断价格对不对 ——
    // 那是 config 的事。agent 不报 usage（比如 echo）时这里整套逻辑就是零成本。
    this.priceTable = resolvePriceTable(pricing);
    // 发送权归谁：'inline' = 生成完 core 自己发；'mcp' = core 只等外部把话投进来。
    // 将来换发送协议（比如群聊专用网关）只切这一个值，收发链路其余部分不动。
    this.sendMode = sendMode === 'mcp' ? 'mcp' : 'inline';
    // MCP 进程的在场证明（{lastAliveAt, lastEvent}），由 gateway 的 /mcp-alive 更新。
    // 只有 mcp 模式用得上；inline 模式下为 null，判结局时直接跳过这一层。
    this.mcpPresence = mcpPresence ?? null;
    // 待发送批次的落盘文件。null = 不落盘（selftest 和「不要这份保护」的部署）。
    this.pendingFile = pendingFile ? String(pendingFile) : null;
    this.rescueTtlMs = Math.max(0, Number(rescueTtlMs) || 0);
    // 群聊那边靠它知道「这一轮结束了、发了几条、最后一条什么时候发出去的」。
    // 不传就是 null，私聊路径一个字节都不受影响。
    this.onTurnDone = typeof onTurnDone === 'function' ? onTurnDone : null;
    this._pendingTimer = null;
    // 在途回合表：key -> { conversation, meta, sentCount, sentTexts }。
    // MCP 那条路上 gateway 靠它知道「现在该发到哪」——模型不需要知道会话 id。
    this.activeTurns = new Map();
    // 主动开口（policy 通过 askOnce 发起）：
    //   lastConversation 记住每个会话最近一次的收件信息 —— 主动轮没有消息，也得知道发到哪；
    //   askOnceStats 是配额 —— 拿得到「发起一轮」就必须有上限，否则写错的插件能整夜刷屏烧钱。
    this.lastConversation = new Map();
    this.lastSpeakByKey = new Map();
    // 收件人也要能过夜：桥一重启，lastConversation 就空了，回合外的 send 又会变成
    // 「没有投递对象」。落一个小文件，重启后还认得最近跟谁说过话。
    this.lastTargetFile = lastTargetFile ? String(lastTargetFile) : null;
    this._loadLastTarget();
    // 白名单里的会话（`{ key, conversation }`，装配层算好传进来）。
    // 只给「测试投递」用：冷启动、没聊过天的时候，也得有个地方能发一条试试链路。
    this.testConversations = Array.isArray(testConversations) ? testConversations : [];
    this.askOnceStats = new Map();
    this.askOnceMaxPerHour = Math.max(0, Number(askOnceMaxPerHour) || 0);
    // 定时器槽：core 唯一的「时间」能力。到点回调交给 policy.onTimer，core 不知道那是什么意思。
    this.schedule = createScheduler({
      log: this.log,
      onFire: ({ key, tag, meta, at }) => this.callHook('onTimer', { key, tag, meta, at }),
    });
    this.states = new Map(); // key -> { busy, pending: [items[]], lease, gen }
    // 非群聊（无 agent 标识）回合的轻度串行队列：MCP 模式下 send 不带会话 id，
    // 主私聊与好友同时跑必撞 AMBIGUOUS；按到达顺序排一下队即可彻底避开，不影响群聊并发。
    this.untaggedQueue = [];
    this.activeUntagged = new Set();
    // 静默窗口：轮转前的摘要回合里，模型可能顺手调 send 把便条发出去。
    // 这一段时期该会话的 send 一律拦下（当成「说过」回执给模型，但一个字都不发）。
    this.quietKeys = new Set();
    this.inboundChains = new Map(); // key -> Promise：保证同一会话的入站顺序
    this.abort = new AbortController();
    this.inflight = new Set();
  }

  /**
   * 调 policy 钩子。三条保证：
   *   ① 钩子抛错绝不外溢 —— 插件写错不能把消息链带崩。
   *   ② 钩子卡住绝不拖住主线 —— 超时就当它没返回，这一轮照走。
   *   ③ 没有这个钩子就直接返回 undefined，连微任务都不多开一个。
   */
  async callHook(name, payload = {}) {
    const fn = this.policy?.[name];
    if (typeof fn !== 'function') return undefined;
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`policy.${name} 超时`)), this.policyHookTimeoutMs);
        timer.unref?.();
      });
      // 插件拿到的是「槽 + 能力」，不是 bus 本身：能排定时器、能发起一轮，
      // 但拿不到 run / adapter.send —— 发不发得出去由模型决定，不由插件决定。
      const args = {
        ...payload,
        schedule: this.schedule,
        log: this.log,
        askOnce: (p) => this.askOnce(p),
      };
      return await Promise.race([Promise.resolve(fn(args)), timeout]);
    } catch (error) {
      this.log(`[core] policy.${name} 出错（已忽略）：${error?.message ?? error}`);
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 接上 adapter：之后 adapter 每收到一条就进这里。 */
  async attach() {
    if (!this.adapter.capabilities) {
      this.log(`[core] 警告：adapter "${this.adapter.name}" 没有声明 capabilities，本次不做能力校验`);
    }
    await this.adapter.start((incoming) => this.onIncoming(incoming));
  }

  onIncoming(incoming, opts = {}) {
    let key;
    try {
      key = this.router.keyOf(incoming);
    } catch (error) {
      this.log(`[core] 丢弃一条无法定位会话的消息：${error.message}`);
      return;
    }
    // ⓪ 白名单：比去重还早。被挡下的消息不该占去重槽位，也不该触发后面任何逻辑。
    // 本地已注册的 webchat 好友（friendAuthorized=true 且为 friend:<id>）自动放行，免得每加一个好友都要改 config.json。
    const isAuthorizedFriend = incoming?.friendAuthorized === true && isFriendKey(key);
    // 桥内可信入站（如本地已注册好友、rooms 旁路唤醒）：由桥内模块打上 trustedIncoming 标记后跳过外部白名单。
    // 外部平台 adapter 不会携带该标记；兼容旧字段名 roomAuthorized。
    const isTrustedIncoming = incoming?.trustedIncoming === true || (incoming?.roomAuthorized === true && incoming?.conversation?.kind === 'group');
    if (!isAuthorizedFriend && !isTrustedIncoming && !this.access.allowed(incoming)) {
      this.logBlocked(incoming);
      this.activity?.(
        `× 白名单拒收 ${incoming?.platform ?? '?'}:${incoming?.conversation?.kind ?? '?'}:${incoming?.conversation?.id ?? '?'}`,
      );
      return;
    }

    this.activity?.(
      `← ${incoming?.conversation?.kind ?? '?'}:${incoming?.conversation?.id ?? '?'}「${clip(incoming?.text)}」`,
    );

    // 同一个 key 的入站串成一条链：策略钩子是异步也不能让后到的超车。
    const prev = this.inboundChains.get(key) ?? Promise.resolve();
    const next = prev
      .then(() => this.judgeAndPush(key, incoming, opts))
      .catch((error) => this.log(`[core] ${key} 入站处理出错：${error?.message ?? error}`));
    this.inboundChains.set(key, next);
  }

  /** 被白名单挡下的消息：前 5 条逐条打，之后每分钟最多汇总一次，免得被刷屏。 */
  logBlocked(incoming) {
    this.blockedCount += 1;
    const now = Date.now();
    const kind = incoming?.conversation?.kind ?? '?';
    const id = incoming?.conversation?.id ?? '?';
    if (this.blockedCount <= 5 || now - this.blockedLogAt > 60000) {
      this.blockedLogAt = now;
      this.log(`[core] 白名单拒收 ${incoming?.platform ?? '?'}:${kind}:${id} 的消息（累计 ${this.blockedCount} 条）`);
    }
  }

  async judgeAndPush(key, incoming, { immediate = false } = {}) {
    // ① 去重：必须最早做。重复消息连"能不能收"都不用判断，
    //    而且绝不能进窗口 —— 否则会被合并进同一批，看起来像他自己连发了两遍。
    if (this.dedupe.isDuplicate(incoming?.platform, incoming?.messageId)) {
      return;
    }

    // ② 平台能力校验：adapter 声明了能力才校验。
    //    没声明不等于「不支持」——那会让一个没写 capabilities 的新 adapter 一条都收不到。
    const cap = this.adapter.capabilities;
    const kind = incoming?.conversation?.kind;
    if (cap) {
      if (kind === 'group' && cap.group !== true) {
        this.log(`[core] 丢弃一条群消息：adapter "${this.adapter.name}" 未声明支持群聊`);
        return;
      }
      if (kind === 'private' && cap.private !== true) {
        this.log(`[core] 丢弃一条私聊消息：adapter "${this.adapter.name}" 未声明支持私聊`);
        return;
      }
    }
    // ② 策略闸门：这里就是以后挂群聊唤醒的地方，core 只认返回值。
    let reason;
    try {
      reason = await this.shouldWake(incoming, { key });
    } catch (error) {
      this.log(`[core] ${key} 策略判断出错，按放行处理：${error?.message ?? error}`);
      reason = 'policy-error';
    }
    if (!reason) return;
    // ③ 通知策略「这条会真的被处理」。放在闸门之后 —— 被拦下的消息不该打断任何倒计时。
    await this.callHook('onIncoming', { key, incoming });
    const item = { ...incoming, wakeReason: incoming.admin ? 'admin' : String(reason) };
    // 管理员消息不进合并窗口：手动敲的一句不该在这里干等 8 秒。
    // 串行性不受影响 —— immediate 只是跳过「攒批」，onBatch 那层的判忙/排队照旧。
    if (immediate) this.onBatch(key, [item]);
    else {
      this.aggregator.push(key, item);
      this.persistPending();
    }
  }

  /**
   * 把还压在合并窗口里的批次落一份到磁盘。
   *
   * 为了什么：桥是有状态的，进程一崩，窗口里那几条就没了 —— 而 QQ 那边早把它们
   * 确认过了，不会重推。合并窗口只有几秒到几十秒，落盘成本极低，丢一次话很贵。
   *
   * 写的是裁剪过的副本，不是原始 Incoming：图片存不下（那几个字节的 URL/句柄过了进程就没意义），
   * 只留文字和「这条本来带了图」这个事实。恢复时据此告诉模型「有一张图没取回来」。
   * 节流 300ms 写一次 —— 窗口里连发五六条也只落一次盘。
   */
  persistPending() {
    if (!this.pendingFile || this._pendingTimer) return;
    const flush = () => {
      this._pendingTimer = null;
      try {
        const batches = (this.aggregator.snapshot?.() ?? []).map((b) => ({
          key: b.key,
          openedAt: b.openedAt,
          items: (b.items ?? []).map((item) => ({
            text: String(item?.text ?? ''),
            at: item?.at ?? null,
            platform: item?.platform ?? null,
            sender: item?.sender ?? null,
            conversation: item?.conversation ?? null,
            wakeReason: item?.wakeReason ?? null,
            admin: Boolean(item?.admin),
            hadMedia: Array.isArray(item?.media) && item.media.length > 0,
            messageId: item?.raw?.messageId ?? null,
          })),
        }));
        const tmp = `${this.pendingFile}.tmp`;
        fs.mkdirSync(path.dirname(this.pendingFile), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), batches }, null, 2), 'utf8');
        fs.renameSync(tmp, this.pendingFile);
      } catch (error) {
        this.log(`[core] 待发送批次落盘失败：${error?.message ?? error}`);
      }
    };
    this._pendingTimer = setTimeout(flush, 300);
    this._pendingTimer.unref?.();
  }

  /**
   * 启动时把上次崩在窗口里的批次捞回来。
   *
   * 分档：近的（默认 5 分钟内）照常当成刚到的消息处理；远的直接丢，并在流水里留一句。
   * 为什么要有这道时间闸：崩了一整夜，第二天早上她突然回一句昨晚的话，比丢话更不像人。
   */
  restorePending() {
    if (!this.pendingFile) return { restored: 0, dropped: 0 };
    let raw;
    try {
      if (!fs.existsSync(this.pendingFile)) return { restored: 0, dropped: 0 };
      raw = fs.readFileSync(this.pendingFile, 'utf8');
    } catch (error) {
      this.log(`[core] 读取待发送批次失败：${error?.message ?? error}`);
      return { restored: 0, dropped: 0 };
    }

    let data = null;
    try { data = JSON.parse(raw); } catch { data = null; }
    const batches = Array.isArray(data?.batches) ? data.batches : [];
    let restored = 0;
    let dropped = 0;
    const now = Date.now();
    const droppedRecords = [];

    for (const b of batches) {
      const items = Array.isArray(b?.items) ? b.items : [];
      if (!b?.key || !items.length) continue;
      const age = now - Number(b.openedAt ?? now);
      if (age > this.rescueTtlMs) {
        dropped += items.length;
        this.log(`[core] 丢掉 ${items.length} 条崩之前没送出去的（${b.key}，已过 ${Math.round(age / 1000)}s）`);
        droppedRecords.push({
          key: b.key,
          count: items.length,
          ageMs: age,
          at: b.openedAt ?? null,
          texts: items.slice(0, 5).map((it) => clip(String(it?.text ?? ''), 40)),
        });
        continue;
      }
      // 还原成 Incoming 的形状：没有 raw、没有 media，只有文字和它本来属于谁。
      const rebuilt = items.map((it) => ({
        platform: it.platform ?? null,
        conversation: it.conversation ?? null,
        sender: it.sender ?? null,
        text: it.hadMedia ? `（这里本来有一张图，没取回来）\n${it.text ?? ''}`.trim() : String(it.text ?? ''),
        raw: { messageId: it.messageId ?? null },
        at: it.at ?? null,
        wakeReason: it.wakeReason ?? (it.admin ? 'admin' : 'restored'),
        admin: Boolean(it.admin),
      })).filter((it) => it.conversation && (it.text || it.raw.messageId));
      if (!rebuilt.length) continue;
      this.aggregator.restore({ key: b.key, items: rebuilt, openedAt: Number(b.openedAt ?? now) });
      restored += rebuilt.length;
      this.log(`[core] 捞回 ${rebuilt.length} 条崩之前没送出去的（${b.key}，${Math.round(age / 1000)}s 前）`);
      this.activity?.(`· 捞回 ${rebuilt.length} 条上次没来得及回的话`);
    }

    // 清空：不管捞回还是丢弃，这份文件都不该留到下一次启动。
    try { fs.writeFileSync(this.pendingFile, JSON.stringify({ at: now, batches: [] }, null, 2), 'utf8'); } catch {}

    // 丢掉的不能说丢就丢：写一份给总览看。不进 prompt、不问模型 ——
    // 「该不该回昨晚那句话」是人的决定，不是程序的决定。
    if (droppedRecords.length && this.pendingFile) {
      try {
        const droppedFile = path.join(path.dirname(this.pendingFile), 'pending-dropped.json');
        fs.writeFileSync(droppedFile, JSON.stringify({ at: now, ttlMs: this.rescueTtlMs, batches: droppedRecords }, null, 2), 'utf8');
      } catch (error) {
        this.log(`[core] 丢弃记录没写下去：${error?.message ?? error}`);
      }
    }

    return { restored, dropped };
  }

  /**
   * 会话键 → 通道键（判忙 / 排队 / 租约的单位）。
   *
   * 这两个键为什么必须分开：会话键回答「这条消息从哪来」，通道键回答「它落到哪个
   * 后端会话上」。默认两者相等，行为一点没变。一旦 router 配了 memoryAliases，
   * 两个来源就是同一个 dsh session —— 那时候如果还按会话键判忙，两个平台的
   * 消息会各起一轮、抢同一个 session，那正是「同一个人被两轮同时说话」。
   */
  chanKeyOf(key) {
    const mapped = typeof this.router?.memoryKeyOf === 'function' ? this.router.memoryKeyOf(key) : key;
    return mapped || key;
  }

  /**
   * 忘掉一个会话的本地运行态（用于删除茶水间群聊）：
   * 作废在途轮（让迟到的 send 被 deliverCurrent 拒掉），清判忙状态、最后收件目标与冷却缓存。
   */
  forgetConversation(key) {
    const k = String(key ?? '').trim();
    if (!k) return;
    const chanKey = this.chanKeyOf(k);
    for (const turn of this.activeTurns.values()) {
      if (turn.key === k || turn.key === chanKey || turn.turnId?.startsWith(`${chanKey}#`)) turn.expired = true;
    }
    const st = this.states.get(chanKey);
    if (st) {
      if (st.lease) clearTimeout(st.lease);
      st.busy = false;
      st.pending.length = 0;
      st.gen = (st.gen ?? 0) + 1;
      this.states.delete(chanKey);
    }
    this.inboundChains.delete(k);
    this.lastConversation.delete(k);
    this.lastUserTextByKey.delete(chanKey);
    this.lastSpeakByKey.delete(k);
    this._saveLastTarget();
  }

  /** 窗口到点后由 aggregator 回调进来。meta.capped = 这批是被「最长等待」截出来的。 */
  async onBatch(sourceKey, items, meta = {}) {
    // 这批已经离开合并窗口了：落盘的那份要跟着更新，否则崩了会重复回一次。
    this.persistPending();
    // 通知适配器（如 webchat）这批消息已离开缓冲窗口，前端可以精准熄灭“等待合并中”小点。
    const flushedIds = (items ?? []).map((it) => it?.raw?.messageId).filter(Boolean);
    if (flushedIds.length && typeof this.adapter?.onFlushed === 'function') {
      try {
        this.adapter.onFlushed({
          key: sourceKey,
          messageIds: flushedIds,
          manual: Boolean(meta?.manual),
          capped: Boolean(meta?.capped),
        });
      } catch { /* 状态通知失败不影响主流程 */ }
    }
    const chanKey = this.chanKeyOf(sourceKey);
    if (!this.states.has(chanKey)) {
      this.states.set(chanKey, { busy: false, pending: [], lease: null, gen: 0 });
    }
    const st = this.states.get(chanKey);
    if (st.busy) {
      // 这批是在上一轮还没回的时候到的：等轮到它时把上一句原话带上，
      // 让她把两句话当成一段一起接，而不是当成两个新话题。
      st.continuationPending = true;
      st.prevTextForNext = this.lastUserTextByKey.get(chanKey) ?? '';
      // 队列里存来源键，不存裸 items：两个来源共用一条队列时，得知道这批该发回哪。
      st.pending.push({ sourceKey, items });
      this.log(`[core] ${sourceKey} 仍在处理上一批，本批排队并标记接续（待处理 ${st.pending.length}）`);
      return;
    }
    const isTagged = Boolean(items?.[items.length - 1]?.agent);
    if (!isTagged && this._hasLiveUntagged()) {
      this.untaggedQueue.push({ sourceKey, items, meta });
      this.log(`[core] ${sourceKey} 等待另一条私聊回合结束（防 send 撞车，排队 ${this.untaggedQueue.length}）`);
      return;
    }
    this.startTurn(chanKey, sourceKey, st, items, meta);
  }

  _hasLiveUntagged() {
    if (this.sendMode !== 'mcp') return false;
    return this.activeUntagged.size > 0;
  }

  _drainUntaggedQueue() {
    if (!this.untaggedQueue.length || this._hasLiveUntagged()) return;
    const next = this.untaggedQueue.shift();
    if (next) this.onBatch(next.sourceKey, next.items, next.meta);
  }

  /**
   * 起一轮。gen 是"这轮属于谁"的凭证：
   * 租约到期会把 busy 解掉并拉起下一批（gen+1），此时旧轮再结束就不能再放行一次，
   * 否则同一条队列会被 shift 两次、消息直接丢。
   */
  startTurn(chanKey, sourceKey, st, items, meta = {}) {
    st.busy = true;
    const gen = ++st.gen;
    // 这一批是不是「上一轮还没回时补进来的」——是就带上上一句原话。
    const continuation = !!st.continuationPending;
    const prevText = continuation ? String(st.prevTextForNext ?? '') : '';
    st.continuationPending = false;
    st.prevTextForNext = '';
    // 每一轮在这张表里占自己的一行，键带 gen。两轮重叠时不会互相覆盖，
    // 谁结束谁删自己那行 —— 这是「租约到期但旧轮还在跑」唯一的安全余量。
    const turnId = `${chanKey}#${gen}`;
    const isTagged = Boolean(items?.[items.length - 1]?.agent);
    if (!isTagged && this.sendMode === 'mcp') this.activeUntagged.add(turnId);

    if (this.turnLeaseMs > 0) {
      st.lease = setTimeout(() => {
        if (!st.busy || st.gen !== gen) return;
        st.busy = false;
        st.lease = null;
        this.activeUntagged.delete(turnId);
        // 只标「超时」，不删：那一轮还在跑，它自己的 finally 会收尾。
        const overdue = this.activeTurns.get(turnId);
        if (overdue) overdue.expired = true;
        this.log(`[core] ${sourceKey} 这一轮超过 ${this.turnLeaseMs}ms 还没结束，解除判忙（在途请求不中断）`);
        const next = st.pending.shift();
        if (next) this.onBatch(next.sourceKey, next.items);
        else this._drainUntaggedQueue();
      }, this.turnLeaseMs);
    }

    const finished = () => {
      this.activeUntagged.delete(turnId);
      if (st.gen !== gen) return; // 已被租约接管，不能再放行
      if (st.lease) { clearTimeout(st.lease); st.lease = null; }
      st.busy = false;
      const next = st.pending.shift();
      if (next) this.onBatch(next.sourceKey, next.items);
      else this._drainUntaggedQueue();
    };
    this.run(chanKey, sourceKey, items, {
      turnId, gen, continuation, prevText, aggregateCapped: Boolean(meta?.capped),
    }).finally(finished);
  }

  /**
   * 策略要求的「发起一轮」—— 主动开口唯一的口子。
   *
   * 它只被允许做一件事：往某个会话投一段话。三个前提必须先满足 ——
   * 这个会话没在忙、知道该发到哪、这小时还有额度。
   *
   * 投进去之后发不发得出去不归它管：模型照样得自己调 send，
   * 所以「插件能催话」不等于「插件能说话」。
   */
  askOnce({ key, prompt, tag = 'proactive', bypassQuota = false } = {}) {
    const text = String(prompt ?? '').trim();
    if (!key || !text) return { ok: false, reason: 'empty' };

    // 主动开口也按通道键判忙：alias 启用时，两个人的来源其实是同一个人。
    const chanKey = this.chanKeyOf(key);
    if (!this.states.has(chanKey)) {
      this.states.set(chanKey, { busy: false, pending: [], lease: null, gen: 0 });
    }
    const st = this.states.get(chanKey);
    if (st.busy || this._hasLiveUntagged()) return { ok: false, reason: 'busy' };
    // 但「该发到哪」必须按来源键：同一个人的两个平台是两个信箱。
    if (!this.lastConversation.has(key)) return { ok: false, reason: 'nobody-to-talk-to' };

    // 配额是滑动的：一小时内最多 N 次。写错的插件不该有能力整夜刷屏烧钱；
    // 只有用户手动点按钮（如「喊她下棋」）才显式传 bypassQuota=true 放行。
    if (!bypassQuota && this.askOnceMaxPerHour > 0) {
      const now = Date.now();
      const hits = (this.askOnceStats.get(chanKey) ?? []).filter((t) => now - t < 3_600_000);
      if (hits.length >= this.askOnceMaxPerHour) return { ok: false, reason: 'quota' };
      hits.push(now);
      this.askOnceStats.set(chanKey, hits);
    }

    st.busy = true;
    const gen = ++st.gen;
    const turnId = `${chanKey}#${gen}`;
    if (this.sendMode === 'mcp') this.activeUntagged.add(turnId);

    // 主动轮也上租约：它卡死一样会把整个会话堵住。
    if (this.turnLeaseMs > 0) {
      st.lease = setTimeout(() => {
        if (!st.busy || st.gen !== gen) return;
        st.busy = false;
        st.lease = null;
        this.activeUntagged.delete(turnId);
        const overdue = this.activeTurns.get(turnId);
        if (overdue) overdue.expired = true;
        this.log(`[core] ${key} 主动轮超过 ${this.turnLeaseMs}ms 还没结束，解除判忙`);
        const next = st.pending.shift();
        if (next) this.onBatch(next.sourceKey, next.items);
        else this._drainUntaggedQueue();
      }, this.turnLeaseMs);
    }

    const finished = () => {
      this.activeUntagged.delete(turnId);
      if (st.gen !== gen) return;
      if (st.lease) { clearTimeout(st.lease); st.lease = null; }
      st.busy = false;
      const next = st.pending.shift();
      if (next) this.onBatch(next.sourceKey, next.items);
      else this._drainUntaggedQueue();
    };

    this.log(`[core] ${key} 策略要求主动开口（${tag}），起一轮`);
    this.run(chanKey, key, [], { turnId, gen, prompt: text }).finally(finished);
    return { ok: true, turnId };
  }

  /**
   * 把 agent 报上来的原始 usage 折成可落盘的一条账。
   *
   * 全零或没有 usage 一律返回 null —— 账本里出现一行 0 比缺一行更误导人：
   * 前者会让人以为「这轮真的没花钱」，而真相是「没抓到」。
   */
  makeUsage(raw) {
    if (!raw) return null;
    const buckets = normalizeUsage(raw);
    const total = totalTokensOf(buckets);
    if (total === 0) return null;
    const model = String(raw.model ?? '');
    const { cost, rates } = priceUsage(buckets, model, Date.now(), this.priceTable);
    return {
      tokens: buckets,
      total,                       // 计费口径总量（输入 + 输出）
      input: inputTokensOf(buckets), // 计费口径总输入（多步工具调用累加）
      contextTokens: Number(raw.contextTokens) > 0 ? Math.round(Number(raw.contextTokens)) : inputTokensOf(buckets), // 真实上下文长度（单步最大输入）
      model: rates.model,
      cost: Number(cost.total.toFixed(6)),
      estimated: rates.estimated,  // 模型名不认识 → 按兜底价算，标出来
      peak: rates.peak,
    };
  }

  /**
   * 外部（gateway / MCP server）投进来一条要发出去的话。
   *
   * 只认「当前在途的那一轮」：私聊永远只有一个，所以模型不用传会话参数。
   * 两个以上在途就拒绝 —— 猜错比发错更糟，宁可让它重试或带上标识。
   *
   * 分条仍然归 core：模型给整段 text 就按 splitOptions 切，给 parts 就是它自己
   * 决定分几条（接口留着，但 schema 里没声明，免得每轮都付那几个 token）。
   */
  /**
   * 挑一个「能发话」的会话。指定 key 优先，否则按 在途 → 聊过 → 白名单唯一 这个顺序。
   * 挑不出来就返回 null 让调用方报错 —— 猜错会话比不发出去更糟。
   */
  getLastSpeakAt(key) {
    return Number(this.lastSpeakByKey.get(String(key ?? ''))) || 0;
  }

  /** 为私聊闹钟挑出私聊目标键：在途私聊 → 最近聊过的私聊 → 白名单里的私聊。 */
  pickPrivateTarget(key = null) {
    if (key) return String(key);
    const live = [...this.activeTurns.values()].filter((t) => !t.expired && t.conversation?.kind === 'private');
    if (live.length === 1) return live[0].key;
    for (const [k, rec] of this.lastConversation.entries()) {
      if (rec?.conversation?.kind === 'private' || String(k).includes(':private:')) return k;
    }
    const listed = this.testConversations.find((c) => c?.conversation?.kind === 'private' || String(c?.key).includes(':private:'));
    if (listed) return listed.key;
    return this.pickTarget(null)?.key ?? '';
  }

  pickTarget(key = null) {
    if (key) {
      const rec = this.lastConversation.get(key);
      if (rec) return { key, conversation: rec.conversation, meta: rec.meta ?? {} };
      const listed = this.testConversations.find((c) => c.key === key);
      if (listed) return { key, conversation: listed.conversation, meta: {} };
      return null;
    }
    // 没指定就自己挑：在途那轮正在跟谁聊、谁最近聊过、白名单里是否只有一个。
    const live = [...this.activeTurns.values()].filter((t) => !t.expired);
    if (live.length === 1) {
      return { key: live[0].key, conversation: live[0].conversation, meta: live[0].meta ?? {} };
    }
    if (this.lastConversation.size === 1) {
      const [[k, rec]] = this.lastConversation.entries();
      return { key: k, conversation: rec.conversation, meta: rec.meta ?? {} };
    }
    if (this.testConversations.length === 1) {
      const c = this.testConversations[0];
      return { key: c.key, conversation: c.conversation, meta: {} };
    }
    return null;
  }

  /**
   * 把「手输的一个 id」解析成具体会话。测试投递和管理员消息都走这一个 ——
   * 两个功能各自维护一套「这是私聊还是群」的判断，迟早会不一致。
   *
   * 接受三种写法：
   *   onebot11:private:123456789   完整键，最不含糊
   *   private:123456789            省掉平台，按当前 adapter 补
   *   123456789                    只有号，按白名单 / 最近聊过的记录推是私聊还是群
   *
   * 留空 = 自动挑（在途 → 最近聊过 → 白名单唯一）。
   * 只认白名单里出现过的、或者最近真聊过的会话：名单外的号不给发，管理员也不能绕过去。
   */
  resolveTarget(input = null) {
    const raw = String(input ?? '').trim();
    if (!raw) return this.pickTarget(null);

    // 候选池：白名单里的人 + 最近聊过的人。两边合起来才是「认识的会话」。
    const known = new Map();
    for (const c of this.testConversations) known.set(c.key, c.conversation);
    for (const [k, rec] of this.lastConversation) {
      if (!known.has(k)) known.set(k, rec.conversation);
    }

    const platform = this.adapter.name;
    const hit = (key, conversation) => {
      const rec = this.lastConversation.get(key);
      return { key, conversation, meta: rec?.meta ?? {} };
    };
    // 写全了也不认名单外的号：管理员和测试投递都不该是绕白名单的捷径。
    const unknown = (label) => Object.assign(
      new Error(`不认识 ${label}：白名单和最近聊过的记录里都没它。先把它加进 config.json 的 allow，或者换个写法。`),
      { code: 'NO_TARGET' },
    );

    const full = raw.match(/^([^:]+):(private|group):(.+)$/);
    if (full) {
      const [, p, kind, id] = full;
      const key = `${p}:${kind}:${id}`;
      if (!known.has(key)) throw unknown(raw);
      return hit(key, known.get(key));
    }

    const half = raw.match(/^(private|group):(.+)$/);
    if (half) {
      const [, kind, id] = half;
      const key = `${platform}:${kind}:${id}`;
      if (!known.has(key)) throw unknown(raw);
      return hit(key, known.get(key));
    }

    // 只有一个号：看它在候选池里落在哪一边。同一号既是私聊又在群里，就拒绝猜。
    const hits = [...known.entries()].filter(([, c]) => String(c?.id) === raw);
    if (hits.length === 1) return hit(hits[0][0], hits[0][1]);
    if (hits.length > 1) {
      throw Object.assign(
        new Error(
          `${raw} 同时出现在 ${hits.map(([k]) => k).join('、')}，不知道发给哪个 —— 写全一点，比如 private:${raw}`,
        ),
        { code: 'AMBIGUOUS' },
      );
    }
    throw Object.assign(
      new Error(
        `不认识 ${raw}：白名单和最近聊过的记录里都没这个号。先把它加进 config.json 的 allow，或者写全 key。`,
      ),
      { code: 'NO_TARGET' },
    );
  }

  /**
   * 管理员消息：不经过 QQ，直接把一段话当成「控制台管理员说的」送进某个会话。
   *
   * 它和 QQ 消息走同一个入口（白名单、去重、策略闸门、串行处理），只有两处不同：
   *   · 文本带「【控制台·管理员】」前缀 —— 模型看得见来源，不会当成 QQ 上那个人说的
   *   · 不进合并窗口 —— 手动敲的一句不该在这干等 8 秒
   * 发不发、发什么，仍然由模型决定：它不想回就什么都不调，MCP 那把锁没被解开。
   */
  adminSay({ target = null, key = null, text = '' } = {}) {
    const body = String(text ?? '').trim();
    if (!body) throw Object.assign(new Error('内容为空'), { status: 400 });

    const picked = this.resolveTarget(target ?? key);
    if (!picked) {
      throw Object.assign(
        new Error('不知道该发给谁：没有在途轮次、没聊过天，白名单里也不止一个'),
        { code: 'NO_TARGET' },
      );
    }

    const incoming = {
      platform: this.adapter.name,
      conversation: picked.conversation,
      sender: { id: 'console-admin', name: '控制台管理员' },
      text: `【控制台·管理员】${body}`,
      messageId: `admin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      raw: {},
      at: Date.now(),
      admin: true,
    };
    this.log(`[core] 管理员消息 → ${picked.key}（不经过 QQ，不进合并窗口）`);
    this.onIncoming(incoming, { immediate: true });
    return { key: picked.key, accepted: true };
  }

  /**
   * 把「一整段话」或「已经分好的几条」统一成 adapter 认识的 parts。
   *
   * 分几条归模型：它给了 parts 就原样用，桥只校验不改造（超条数、超单条字数直接拒，
   * 让模型自己收敛 —— 桥替它合并等于把它的话嚼碎再吐出来）。
   * 它只给一整段时才走 split 兜底，那是纯尺寸控制，和「怎么分」无关。
   *
   * 表情是 parts 里的一个元素（`{sticker:"名字"}`），不占字数配额 ——
   * 一张图没有「字」这个概念。但条数还是算的，否则它能一口气糊一脸。
   * 名字在这里就解析成绝对路径：等到 adapter 才发现「没这张图」，
   * 前面几条文字已经发出去了，就成了半截话。
   */
  toParts({ text, parts }) {
    const maxParts = Math.max(1, Number(this.splitOptions?.maxParts) || 8);
    const maxChars = Math.max(1, Number(this.splitOptions?.maxChars) || 600);

    if (Array.isArray(parts) && parts.length) {
      const items = [];
      for (const p of parts) {
        const sticker = stickerNameOf(p);
        if (sticker) {
          items.push(this.resolveSticker(sticker));
          continue;
        }
        // 文字收两种写法：字符串，以及 {type:'text',text} 对象。
        const t = String(
          typeof p === 'string' ? p : p?.type === 'text' ? (p.text ?? '') : '',
        ).trim();
        if (!t) continue;
        if (t.length > maxChars) {
          throw Object.assign(
            new Error(`有一段 ${t.length} 字，超过单条上限 ${maxChars} 字`),
            { status: 400, code: 'PART_TOO_LONG' },
          );
        }
        items.push({ type: 'text', text: t });
      }
      if (!items.length) {
        throw Object.assign(new Error('parts 全是空的'), { status: 400, code: 'BAD_PARTS' });
      }
      if (items.length > maxParts) {
        throw Object.assign(
          new Error(`最多 ${maxParts} 条，你给了 ${items.length} 条 —— 把几条并起来，或者只给整段 text`),
          { status: 400, code: 'TOO_MANY_PARTS' },
        );
      }
      return items;
    }

    const whole = String(text ?? '');
    if (!whole.trim()) throw new Error('text 是空的');
    return split(whole, { maxChars, maxParts }).map((t) => ({ type: 'text', text: t }));
  }

  /**
   * 把表情 id 翻成一张真实的图。找不到就直接拒 —— 让模型知道 id 写错了，
   * 而不是让它以为发出去了。
   *
   * 两种写法：
   *   - 图库 id：`<包名>/memes/<情绪>/<文件名>`，路径必须落在该包目录内（resolveId 校验）
   *   - 旧的名字：单目录、文件名就是名字（给没配图库的部署留着）
   */
  resolveSticker(name) {
    const raw = String(name ?? '').trim();
    if (!raw || raw.includes('..')) {
      throw Object.assign(new Error(`表情名不合法：${raw}`), { status: 400, code: 'BAD_STICKER' });
    }

    if (raw.includes('/') || raw.includes('\\')) {
      const hit = resolveId(this.stickerPacks, raw);
      if (!hit.ok) {
        const why = hit.reason === 'NO_PACK'
          ? '没有这个图库'
          : hit.reason === 'MISSING' ? '没有这张' : 'id 不合法';
        throw Object.assign(
          new Error(`${why}：${raw}。用 sticker_list 重新挑一张。`),
          { status: 400, code: 'BAD_STICKER' },
        );
      }
      return { type: 'sticker', name: hit.name, file: hit.file, format: hit.format };
    }

    const dir = this.stickerDir;
    if (!dir) {
      throw Object.assign(new Error('这套桥没配表情目录，发不了表情'), {
        status: 400,
        code: 'STICKER_DISABLED',
      });
    }
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      throw Object.assign(new Error(`表情目录读不出来：${dir}`), { status: 400, code: 'BAD_STICKER' });
    }
    const hit = names.find(
      (n) => STICKER_EXTS.has(path.extname(n).toLowerCase())
        && path.basename(n, path.extname(n)) === raw,
    );
    if (!hit) {
      throw Object.assign(
        new Error(`没有这张表情：${raw}。用 sticker_list 看看手上有哪些。`),
        { status: 400, code: 'BAD_STICKER' },
      );
    }
    const file = path.join(dir, hit);
    return {
      type: 'sticker',
      name: raw,
      file,
      format: path.extname(hit).toLowerCase().slice(1),
    };
  }

  /**
   * 运维用的「测试投递」：不经过模型、也不要求有在途轮次，直接按真实链路发一条。
   *
   * 它和 deliverCurrent 共用 adapter.send —— 分条、条间隔、dryRun 判定都在 adapter 里，
   * 所以它验证的正是外部投递走的那条路，差别只有「这段话是谁决定的」。
   * 不写 turns.jsonl：这不是一轮对话，记进账本会把成本统计搅乱。
   */
  async testDeliver({ target = null, key = null, text = '', parts = null } = {}) {
    const picked = this.resolveTarget(target ?? key);
    if (!picked) {
      throw Object.assign(
        new Error('不知道该发给谁：没有在途轮次、没聊过天，白名单里也不止一个'),
        { code: 'NO_TARGET' },
      );
    }

    const toSend = this.toParts({ text, parts });
    const label = `${picked.conversation.kind}:${picked.conversation.id}`;
    await this.adapter.send({
      conversation: picked.conversation,
      parts: toSend,
      meta: { ...picked.meta, test: true },
    });
    this.activity?.(`→ ${label} ${toSend.length} 条「${clip(partsAsText(toSend).join(' / '))}」（测试投递）`);
    this.log(`[core] 测试投递 → ${label} ${toSend.length} 条${this.adapter.dryRun ? '（dryRun，没有真的发出去）' : ''}`);
    return { parts: toSend.length, to: label, dryRun: this.adapter.dryRun === true };
  }

  /** 静默开/关：摘要回合期间，这个会话的 send 全拦（拦截点见 deliverCurrent）。 */
  setQuiet(key, on = true) {
    const k = String(key ?? '');
    if (!k) return;
    if (on) this.quietKeys.add(k);
    else this.quietKeys.delete(k);
  }

  async deliverCurrent({ text, parts, quote, agent } = {}) {
    const all = [...this.activeTurns.values()];    // 只认没超时的那些。超时那轮如果还活着，它再说的话会被记到别人账上 ——
    // 内容照样送达同一个人，但账会算错。宁可让它收到明确的拒绝。
    const live = all.filter((t) => !t.expired);
    if (!live.length) {
      // 没有任何在途回合：最典型的情形是有人绕开聊天窗口，直接在 dsh 界面里对着她说话。
      // 那种场面桥看不见，但话还是她的话 —— 落到最近聊过的那个会话上，别让一句「没有投递对象」
      // 把整段对话堵死（在后端给她发图，就是踩在这上面）。
      const off = this._deliverOffTurn({ text, parts, quote });
      if (off) return off;
      throw Object.assign(new Error('当前没有正在跑的回合'), { code: 'NO_TURN' });
    }
    // ── 群聊新增分支：按「人」定位，不看有几轮在跑 ──
    // 群聊里 N 个成员各占一条时间线，activeTurns 里同时躺着 N 轮，它们的 key 全都不同。
    // 旧逻辑会因此抛 AMBIGUOUS —— 对一个群来说那不是错误，是常态。
    //
    // 关键：找不到就退回下面的老逻辑，绝不直接报错。
    // 因为给老 preset 补上 --agent 之后，私聊轮的 turn.agent 是 null（私聊的入站没有身份），
    // 这里要是直接抛 NO_TURN，月白的私聊会整个废掉 —— 那是把一个附属功能做成了破坏性的。
    if (agent) {
      const mine = live.filter((t) => t.agent === agent);
      if (mine.length) {
        if (mine.length > 1) {
          this.log(`[core] ${agent} 有 ${mine.length} 轮在途（租约重叠），投给最新开始的那轮`);
        }
        const turn = mine.reduce((a, b) => (b.gen > a.gen ? b : a));
        return this._sendToTurn(turn, { text, parts, quote });
      }
      // 落到这里：这个身份此刻没有带标记的轮次（典型是私聊轮）→ 走老路径。
    }
    // 私聊与群聊并行时，只看无 agent 标记的在途回合，避免私聊 send 被群聊回合误判为 AMBIGUOUS。
    const untagged = live.filter((t) => !t.agent);
    const pool = untagged.length ? untagged : live;
    const keys = new Set(pool.map((t) => t.key));
    if (keys.size > 1) {
      throw Object.assign(new Error(`有 ${keys.size} 个会话同时在跑，不知道该发给谁`), { code: 'AMBIGUOUS' });
    }
    if (pool.length > 1) {
      this.log(`[core] 同一个会话有 ${pool.length} 轮在途（租约重叠），投给最新开始的那轮`);
    }
    const turn = pool.reduce((a, b) => (b.gen > a.gen ? b : a));
    return this._sendToTurn(turn, { text, parts, quote });
  }

  _loadLastTarget() {
    if (!this.lastTargetFile) return;
    try {
      const rows = JSON.parse(fs.readFileSync(this.lastTargetFile, 'utf8'));
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row?.key || !row?.conversation) continue;
        this.lastConversation.set(row.key, {
          conversation: row.conversation, meta: row.meta ?? {}, at: Number(row.at) || 0,
        });
      }
    } catch {
      // 没有这个文件（第一次跑）或内容坏了：当作没聊过，不猜。
    }
  }

  _saveLastTarget() {
    if (!this.lastTargetFile) return;
    try {
      fs.mkdirSync(path.dirname(this.lastTargetFile), { recursive: true });
      const rows = [...this.lastConversation.entries()].map(([key, rec]) => ({
        key, conversation: rec.conversation, meta: rec.meta ?? {}, at: rec.at ?? 0,
      }));
      fs.writeFileSync(this.lastTargetFile, JSON.stringify(rows, null, 2) + '\n', 'utf8');
    } catch (error) {
      this.log(`[core] 收件人落盘失败：${error?.message ?? error}`);
    }
  }

  /**
   * 回合外投递：桥不知道这一轮的存在（dsh 界面里直接问），就把话投给最近聊过的会话。
   *
   * 三条限制，缺一条都会变成「谁的机器人在乱喊」：
   *   ① 开关：behavior.offTurnDeliver 关掉就退回原来的 NO_TURN；
   *   ② 得真有聊过的人（lastConversation），冷启动时一个都不猜；
   *   ③ 12 小时保鲜：太久没说话的会话不当收件箱，免得翻出几天前的聊天窗口。
   */
  _deliverOffTurn({ text, parts, quote } = {}) {
    if (!this.offTurnDeliver) return null;
    const fresh = [...this.lastConversation.entries()]
      .filter(([, rec]) => Date.now() - Number(rec.at ?? 0) < 12 * 3600_000);
    if (!fresh.length) return null;
    const [key, rec] = fresh.reduce((a, b) => (Number(b[1].at ?? 0) > Number(a[1].at ?? 0) ? b : a));
    if (this.quietKeys.has(key)) return null;

    const toSend = this.toParts({ text, parts });
    if (!toSend.length) return null;
    // 回合外没有「这一轮发了几条」的账，就用单轮上限兜一下，别让一次调用把屏幕刷满。
    const list = toSend.slice(0, this.maxSendsPerTurn);
    this.log(`[core] 回合外投递 → ${key} ${list.length} 条（这一轮桥没看见，落到最近聊过的会话）`);
    // 不 await：投递失败也不能让模型那边一直等着（它这一轮本来就不在桥的回合里）。
    this.adapter.send({
      conversation: rec.conversation,
      parts: list,
      meta: { ...(rec.meta ?? {}), offTurn: true },
    }).catch((error) => this.log(`[core] 回合外投递失败：${error?.message ?? error}`));
    this.activity?.(`→ ${key} ${list.length} 条（回合外）`);
    return { parts: list.length, offTurn: true };
  }

  /**
   * 真把一句话发到某一轮上。deliverCurrent 的两条分支都落到这里 ——
   * 抽出来的唯一目的是让「群聊按人定位」和「私聊按唯一会话定位」共用同一段发送逻辑，
   * 不复制第二份（复制两份迟早有一份忘了改）。
   */
  async _sendToTurn(turn, { text, parts, quote } = {}) {
    // 静默窗口（摘要回合）：这一轮她说的话一概不发，只当回执收下。
    // 轮转要她先写便条，那段输出必须原样回到桥里，不能漏到聊天窗口。
    if (this.quietKeys.has(turn.key)) {
      const cut = clip(String(text ?? partsAsText(this.toParts({ text, parts })).join(' / ')));
      this.log(`[core] ${turn.key} 摘要回合静默：拦下一条本该发出去的「${cut}」`);
      return { parts: 0, quiet: true };
    }

    // 单轮发送上限。超了直接拒，不给第二个出口 —— 这种时候最需要的是"停止"，
    // 而不是"再想想怎么说"。上限是总数，不是单次 parts 的条数。
    if (turn.sentCount >= this.maxSendsPerTurn) {
      this.log(`[core] ${turn.key} 这一轮已经说了 ${turn.sentCount} 条，上限 ${this.maxSendsPerTurn}，拒发`);
      throw Object.assign(
        new Error(`这一轮已经说了 ${turn.sentCount} 条（上限 ${this.maxSendsPerTurn}），够了`),
        { code: 'SEND_LIMIT', status: 409 },
      );
    }

    // 同一轮里已经发过话，又来一句「已发送 / 发出去了」这种纯汇报：直接吞掉。
    // 这是模型把「调用完工具要汇报」的手感带进了聊天 —— 对方不需要知道链路细节。
    // 只在已经发过之后拦，且只认极窄的短句，免得误伤真在说「我发给你了」。
    const META_SEND_RE = /^(?:好了|好)?(?:消息|内容|这段话|这句)?(?:已经?)?(?:发送成功|发送完毕|发送完成|发送了|已发送|发完了|发好了|发出去了|发过去了)$/;
    const bare = String(text ?? '').replace(/[\s。.!！~～，,、（）()]/g, '');
    if (turn.sentCount > 0 && !parts && bare && bare.length <= 14 && META_SEND_RE.test(bare)) {
      this.log(`[core] ${turn.key} 拦下一句发送汇报：「${bare}」`);
      this.activity?.(`× ${turn.conversation.kind}:${turn.conversation.id} 拦下一句发送汇报「${clip(bare)}」`);
      return { parts: 0, blockedMeta: true };
    }

    const toSend = this.toParts({ text, parts });

    // 引用是「这条挂在他说过的那一句下面」，不是每条都挂：默认不引用，模型说要才挂。
    // 挂哪一条由 core 定（入站时的 message_id），模型不需要知道 id 是什么 ——
    // 它只需要决定「这一句是不是在接他刚才那句」。
    // 群聊里额外把自己的身份带上，页面才知道这一条是谁说的。
    const meta = {
      ...turn.meta,
      ...(quote === true ? { quote: true } : {}),
      ...(turn.agent ? { agent: turn.agent } : {}),
    };

    await this.adapter.send({ conversation: turn.conversation, parts: toSend, meta });
    turn.sentCount += 1;
    // 真实发送时刻：群聊的「下次什么时候醒」按它算，不能按生成开始算。
    turn.lastSentAt = Date.now();
    turn.sentTexts.push(...partsAsText(toSend));
    // 真实发送时刻落在流水账上 —— 「回复了」和「生成了」是两件事，这里记的是前者。
    this.activity?.(
      `→ ${turn.conversation.kind}:${turn.conversation.id} ${toSend.length} 条「${clip(partsAsText(toSend).join(' / '))}」`,
    );
    // 一句软提醒：断点像把一句话拆两半时告诉它，不拦也不改写。
    // 原来还有一句「你连发了 N 条，确认必要吗」—— 撤了：条数本来就是它自己决定的，
    // 再回头质疑一遍等于让它在两侧之间来回改。
    // 这条 warn 默认关：中文口语句尾太容易落进「的/了/是/就」那类词，实测几乎每次
    // send 都要多嘴一句，模型读多了只会当噪音。要开就在 behavior.splitWarn 置 true。
    return {
      parts: toSend.length,
      warn: this.splitOptions?.splitWarn === true ? splitBoundaryWarning(textOnlyOf(toSend)) : null,
    };
  }

  /**
   * 撤回一条还没送出去的话。
   *
   * 唯一真正生效的时机是「还压在合并窗口里」—— 那时候 dsh 连一个字都没看见。
   * 一旦窗口到点、ask 发出去，这轮就拦不住了：这里如实回报，不假装成功。
   * 不管拦不拦得住，adapter 那边的聊天记录都会清掉（adapter 实现了 recall 才清）。
   */
  async recall({ messageId = null, at = null } = {}) {
    const id = String(messageId ?? '').trim();
    const ts = Number(at) || 0;
    if (!id && !ts) {
      throw Object.assign(new Error('要撤回哪一条？给 messageId 或 at'), {
        status: 400,
        code: 'BAD_RECALL',
      });
    }

    const dropped = this.aggregator.dropMatch((item) => {
      if (id) return String(item?.raw?.messageId ?? '') === id;
      return Number(item?.at ?? 0) === ts;
    });
    if (dropped > 0) this.persistPending();

    let cleared = false;
    if (typeof this.adapter.recall === 'function') {
      try {
        cleared = await this.adapter.recall({ messageId: id || null, at: ts || null });
      } catch (error) {
        this.log(`[core] 撤回时清理聊天记录失败：${error?.message ?? error}`);
      }
    }

    const inflight = [...this.activeTurns.values()].some((turn) => !turn.expired);
    this.log(`[core] 撤回 ${id || ts}：窗口内摘掉 ${dropped} 条${inflight ? '，有一轮在途' : ''}`);
    this.activity?.(`↩ 撤回一条（窗口内摘掉 ${dropped} 条）`);

    return {
      dropped,
      cleared,
      inflight,
      note: dropped
        ? '已在合并窗口里摘掉，这一条不会送到 dsh'
        : inflight
          ? '这一轮已经发出去了，拦不住；只把聊天记录删掉了'
          : '聊天记录已删除（这条早就送出过了）',
    };
  }

  /** 打字续命：温和顺延某个会话正在等待合并的缓冲窗口（受 maxWaitMs 封顶保护）。 */
  touchPending(key, { extendMs = 4500 } = {}) {
    if (!key || typeof this.aggregator?.touch !== 'function') {
      return { ok: true, pending: false, extended: false, capped: false, remainingMs: 0 };
    }
    return this.aggregator.touch(String(key), extendMs);
  }

  /** 手动立即发送某个会话正在等待合并的缓冲批次（「不等了，马上发」）。 */
  flushPending(key) {
    if (!key || typeof this.aggregator?.flushKey !== 'function') {
      return { ok: true, flushed: 0, messageIds: [] };
    }
    return this.aggregator.flushKey(String(key));
  }

  /** 查询指定会话当前还压在合并窗口里的 messageId 列表。 */
  pendingMessageIds(key = null) {
    if (typeof this.aggregator?.pendingMessageIds !== 'function') return [];
    return this.aggregator.pendingMessageIds(key ? String(key) : null);
  }

  /**
   * 在途轮次的只读快照。控制台靠它回答「现在有没有一轮在跑、跑了多久」——
   * 没有它，卡住的时候整段过程是黑的，只能等租约到点在账本里看到一个 overLeased。
   */
  health() {
    const now = Date.now();
    const active = [];
    for (const turn of this.activeTurns.values()) {
      if (turn.expired) continue;
      const ms = turn.startedAt ? now - turn.startedAt : null;
      active.push({
        turnId: turn.turnId,
        key: turn.key,
        conversation: turn.conversation
          ? `${turn.conversation.kind ?? '?'}:${turn.conversation.id ?? '?'}`
          : null,
        ms,
        sent: turn.sentCount ?? 0,
        // 租约用了多少：过了一半就该留神，接近 100% 等于「马上就判定卡死了」
        leaseUsedPct:
          this.turnLeaseMs > 0 && ms != null
            ? Math.min(100, Math.round((ms / this.turnLeaseMs) * 100))
            : null,
      });
    }

    return {
      active,
      activeCount: active.length,
      turnLeaseMs: this.turnLeaseMs,
      sendMode: this.sendMode,
      // 主动开口的配额用量（最近一小时），插件绕不过的那个上限
      askOnce: [...this.askOnceStats.entries()].map(([key, list]) => ({
        key,
        used: (list ?? []).filter((t) => now - t < 3_600_000).length,
        max: this.askOnceMaxPerHour,
      })),
    };
  }

  async run(chanKey, sourceKey, items, { turnId, gen, prompt = null, continuation = false, prevText = '', aggregateCapped = false } = {}) {
    // 函数体里 key 一律指「这条消息从哪来」：日志、账本、收件信息都用它。
    // 判忙和交给 agent 的身份用 chanKey —— 默认两者相等，配了别名才分叉。
    const key = sourceKey;
    const last = items[items.length - 1] ?? null;
    // 主动轮没有消息，收件信息从表里取 —— 那个会话上次往哪发，这次就往哪发。
    const fallback = this.lastConversation.get(key);
    const conversation = last?.conversation ?? fallback?.conversation ?? null;
    if (!conversation) throw new Error(`${key} 没有可用的收件信息，起不了这一轮`);
    const isGroup = conversation.kind === 'group';

    const trimmed = prompt === null ? trimBatch(items, this.maxBatchChars) : { items: [], dropped: 0 };
    const { items: kept, dropped } = trimmed;
    let mergedText = prompt === null ? formatBatch(kept, isGroup) : String(prompt);
    // 存下这一句的原文：下一批若在「这一轮还没回」时到达，就靠它当接续锚点。
    // 按通道键存：同一个人从别的平台补一句话，锚点也该是上一句。
    if (prompt === null) this.lastUserTextByKey.set(chanKey, mergedText);
    if (prompt === null && dropped > 0) {
      mergedText = `（前面还有 ${dropped} 条，只带了最近的）\n${mergedText}`;
    }

    // 对方如果是在「引用某条消息」提问，正文里只有他自己的话 —— 模型看不到引的是哪一句。
    // 能取回原文就补在最前面；取不到就跳过：引用只是补充信息，不该拖垮这一轮。
    // 引用的就是本批里的消息时不补，正文里已经有了，再贴一遍是噪音。
    if (prompt === null && typeof this.adapter.getMsg === 'function') {
      const quoteId = last?.raw?.quote ?? null;
      const batchIds = new Set(kept.map((item) => item.raw?.messageId).filter(Boolean));
      if (quoteId && !batchIds.has(quoteId)) {
        try {
          const got = await this.adapter.getMsg(quoteId);
          const quoted = typeof got?.text === 'string' ? got.text.trim() : '';
          if (quoted) {
            const who = got?.name ? `${got.name}：` : '';
            mergedText = `（他引用了这条消息：${who}${quoted}）\n${mergedText}`;
          }
        } catch (error) {
          this.log(`[core] 引用内容没取到，这一轮只带他自己的话：${error?.message ?? error}`);
        }
      }
    }

    const startedAt = Date.now();
    let reply = '';
    let error = null;
    let silent = false;
    let usage = null;
    // adapter 逐条发时，失败前已经发出去几条。onebot11 就属于这种 ——
    // 「整批失败」不等于「一条没发」，账本必须能分开这两种。
    let sentOk = 0;

    // MCP 在场状态：起轮时先记一份。和结束时的状态对着看，就能分出
    // 「这一轮开始时就没有工具」和「跑到一半断了」——两种故障的修法完全不同。
    // 从没报过心跳的（旧版 server）一律记 null：那种沉默是「没这个能力」，不是故障。
    const presenceKnown = Boolean(this.mcpPresence?.everAlive);
    const presenceOf = (at) => (this.mcpPresence && presenceKnown
      ? Boolean(this.mcpPresence.lastAliveAt && this.mcpPresence.lastAliveAt >= at - 90_000)
      : null);
    const mcpAliveBefore = this.sendMode === 'mcp' ? presenceOf(startedAt) : null;

    // 登记这一轮在途：MCP 模式下 gateway 靠它知道该发到哪。
    // 会话信息从这批消息的最后一条取 —— 那就是「现在在跟谁聊」。
    const turn = {
      key,
      chanKey,
      turnId: turnId ?? `${key}#?`,
      gen: gen ?? 0,
      startedAt,
      conversation,
      meta: last
        ? { replyTo: last.raw?.messageId ?? null, platform: last.platform }
        : (fallback?.meta ?? {}),
      expired: false,
      sentCount: 0,
      sentTexts: [],
      // 群聊专用：这一轮是谁在说。私聊一律 null，deliverCurrent 的旧分支不看它。
      agent: last?.agent ?? null,
      // 群聊专用：最后一条真正发出去的时刻。rooms 靠它算「下次什么时候醒」。
      lastSentAt: null,
    };
    this.activeTurns.set(turn.turnId, turn);
    // 每轮都留下收件信息：主动轮没有消息进来，也得知道该发到哪。
    this.lastConversation.set(key, { conversation: turn.conversation, meta: turn.meta, at: Date.now() });
    this._saveLastTarget();

    // 起轮前问策略一句「这一轮要不要带提示」。core 不认识 hint 的内容，只负责原样递过去。
    // 放在 ask 之前而不是消息到达时，是因为一个批次可能合并了多条消息，生成只该发生一次。
    const before = await this.callHook('onBeforeAsk', { key, items: kept });
    const hint = typeof before?.hint === 'string' && before.hint.trim() ? before.hint : null;

    // 图片在这里才去下载：收消息时下载会卡住 WS 收帧，而一张图取不到不该拖垮这一轮。
    // adapter 不实现 resolveMedia 的部署（echo 之类的假 adapter）就完全没有这一步。
    let mediaParts = null;
    const medias = kept.flatMap((item) => item.media ?? []);
    if (medias.length && typeof this.adapter.resolveMedia === 'function') {
      try {
        const got = await this.adapter.resolveMedia(medias);
        if (got?.length) mediaParts = got;
      } catch (error) {
        this.log(`[core] 图片没取到，这一轮不带图：${error?.message ?? error}`);
      }
    }

    const task = (async () => {
      const res = await this.agent.ask({
        // 交给 agent 的是通道键（记忆身份），不是来源键：
        // 默认相同；配了 aliases 时同一个人跨平台落到同一个后端 session。
        conversationKey: chanKey,
        text: mergedText,
        hint,
        mediaParts,
        continuation,
        prevText,
        signal: this.abort.signal,
        // 群聊专用：这一轮该用哪张角色卡。私聊不传，agent 那边退回全局默认。
        preset: last?.preset ?? null,
        // 可选通用参数：调用方显式要求「不复用/认领同 preset 的旧会话」时传 false（默认 undefined 由 agent 按原逻辑处理）。
        adoptExisting: last?.adoptExisting,
      });
      // 用量先落下来，再判断发不发 ——「这一轮它选择不开口」也照样付了输入的钱，
      // 账要记在它头上，否则统计会把沉默轮整个吃掉，看起来像凭空省钱。
      usage = this.makeUsage(res?.usage);
      // MCP 模式：发送权在模型手上，这里一个字都不发。
      // agent 回来的 text 只是它的思考，不进 out、也不参与分条。
      // 但它要真有东西，就记一行（长度 + 开头）：这是「收尾句」唯一的影子，
      // 想量它多长、多久出现一次，只能从这里看。
      if (this.sendMode === 'mcp') {
        const tail = String(res?.text ?? '').trim();
        if (tail && turn.sentCount > 0) {
          // 约定好的 1 字符收尾暗号（「。」等极短标点）视为正常静默结束，不再刷日志。
          if (!/^[。.…!！~～\s]{1,3}$/.test(tail)) {
            this.log(`[core] ${turn.key} 收尾句 ${tail.length} 字：「${clip(tail)}」`);
          }
          return [];
        }
        // 不调 send 就是「这轮不说」—— 这是她的选择，不替她发。
        // 但正文得留个影子：图片轮出过「她明明写了一段、界面上什么都没有」的悬案，
        // 没有这一行就只能看见「选择不开口」，查不下去。
        if (tail) this.log(`[core] ${turn.key} 没调 send，正文 ${tail.length} 字：「${clip(tail)}」`);
        return [];
      }
      // agent 明确表示"这一轮不开口"：不发、不报错，单独记一条 silent。
      // 这是它的选择，不是故障 —— 故障走抛错落进 error，两者不会混。
      if (res?.silent === true) {
        silent = true;
        return [];
      }
      // agent 可以直接给 parts（自己决定分几条），也可以只给整段 text 让 core 兜底切。
      if (Array.isArray(res?.parts) && res.parts.length) {
        const list = res.parts
          .filter((p) => p && p.type === 'text' && String(p.text ?? '').trim())
          .map((p) => ({ type: 'text', text: String(p.text) }));
        if (!list.length) throw new Error('agent 返回的 parts 全是空文本');
        intended = list;
        await this.adapter.send({
          conversation: last.conversation,
          parts: list,
          meta: {
            replyTo: last.raw?.messageId ?? null,
            platform: last.platform,
            // inline 也带身份：切回 inline 时群聊不能退化成"不知道谁说的"。
            ...(turn.agent ? { agent: turn.agent } : {}),
          },
        });
        reply = partsAsText(list).join('\n');
        return list;
      }
      reply = String(res?.text ?? '');
      // 空 text 就是「这一轮不想说」，不是故障：dsh 表达「不说话」的原生方式就是什么都不写。
      // 逼它额外声明一个 silent 参数，只会在正文里出现「我不说话」这种话。
      if (!reply.trim()) {
        silent = true;
        return [];
      }
      const texts = split(reply, this.splitOptions);
      const list = texts.map((text) => ({ type: 'text', text }));
      intended = list;
      await this.adapter.send({
        conversation,
        parts: list,
        meta: { ...turn.meta, ...(turn.agent ? { agent: turn.agent } : {}) },
      });
      return list;
    })();

    this.inflight.add(task);
    let parts = [];
    // 发送之前就知道「本来要发几个、什么类型」。send 抛错时 parts 会停在空数组，
    // 只留一个 0 就分不清「它选择不说」和「说了但没发出去」—— 这两种在运维上是两回事。
    let intended = [];
    try {
      parts = await task;
      // MCP 模式下「到底发没发」由真正投进来的调用决定，不看 agent 返回了什么：
      // 一次都没调就是沉默，调了就按实际发出去的记录。
      if (this.sendMode === 'mcp') {
        silent = turn.sentCount === 0;
        reply = turn.sentTexts.join('\n');
        parts = turn.sentTexts.map((text) => ({ type: 'text', text }));
      }
      // 一轮结束就通知策略 —— 包括它选择不开口的那轮（parts 为空、silent 为真）。
      // 「这一轮结束了」和「这一轮发出去了」是两件事，策略要的是前者（安静下来就该计时）。
      await this.callHook('onAfterSend', { key, parts, silent });
    } catch (e) {
      error = String(e?.message ?? e);
      // adapter 会在 error 上挂「已经发出几条」。没挂就是 0（整批都没确认）。
      sentOk = Math.max(0, Number(e?.sentCount) || 0);
      // 失败或中断的轮也可能带着用量（agent 会把它挂在 error.usage 上）。
      // 不记这一笔，「跑了 45 秒最后被中断」在账上就是 0 元 —— 账会系统性偏低。
      if (!usage) usage = this.makeUsage(e?.usage);
      this.log(`[core] ${key} 这一轮失败：${error}`);
    } finally {
      this.inflight.delete(task);
      // 必须是「我这一行还在才删」：两轮重叠时删掉 key 会把别人的记录带走。
      if (this.activeTurns.get(turn.turnId) === turn) this.activeTurns.delete(turn.turnId);

      // 这一轮「本来要发什么」：三层兜底，任何路径都不丢信息 ——
      //   正常发完 → parts；send 抛错 → intended（本来要发几条）；MCP 半路出错 → 已经投进去的那几条。
      const recorded = parts.length
        ? parts
        : intended.length
          ? intended
          : turn.sentTexts.map((text) => ({ type: 'text', text }));
      // 其中「确认送达」几条：
      //   MCP 模式 → 真投进 gateway 的那几条（turn.sentTexts 只在 send 成功后才 push）
      //   inline   → 没出错就是全部；出错就看 adapter 挂的 sentCount
      const confirmed = this.sendMode === 'mcp'
        ? turn.sentTexts.length
        : (error ? sentOk : recorded.length);

      // ── 这一轮到底怎么结束的 ──
      // 「沉默」是合法行为，所以「一条没发」既不能直接算成功，也不能直接算故障。
      // 从桥这一侧看，三件事长得一模一样：模型选择不说、MCP 根本没连上、send 报错退回来。
      // 所以 MCP server 会每 25 秒报一次到、每次 send 报一条回执，用它们把三者分开。
      // 不分开的话，故障会一直躲在「她这轮不想说话」后面 —— 启动时序那种问题就是这么被漏掉的。
      const mcp = this.sendMode === 'mcp' ? this.mcpPresence : null;
      const mcpAliveAfter = mcp ? presenceOf(startedAt) : null;
      const ev = mcp?.lastEvent ?? null;
      const evInWindow = Boolean(ev && ev.at >= startedAt - 1_000 && ev.at <= Date.now() + 2_000);
      const evKind = evInWindow ? String(ev?.kind ?? '') : '';
      let outcome;
      if (confirmed > 0) outcome = 'sent';
      else if (error) outcome = 'deliver_failed';
      // 调了工具但参数是空的（text 和 parts 都没给）：既不是沉默，也不是故障，
      // 是模型写坏了调用。单独一档，以后查人设/契约时全靠它。
      else if (this.sendMode === 'mcp' && evKind === 'send-empty') outcome = 'empty_send';
      else if (this.sendMode === 'mcp' && ((evInWindow && evKind === 'send-fail') || mcpAliveAfter === false)) {
        outcome = 'tool_unavailable';
      } else outcome = 'silent';
      const partial = outcome === 'sent' && Boolean(error);

      const who = `${conversation.kind ?? '?'}:${conversation.id ?? '?'}`;
      if (outcome === 'silent') {
        this.log(`[core] ${key} 模型这轮选择不开口`);
        this.activity?.(`· ${who} 这一轮没说`);
      } else if (outcome === 'empty_send') {
        this.log(`[core] ${key} 调了 send 但没给内容（text 和 parts 都是空的）`);
        this.activity?.(`! ${who} 调了 send 却没写内容`);
      } else if (outcome === 'tool_unavailable') {
        const where = mcpAliveBefore === false ? '这一轮开始时工具就没连上' : '这一轮中途断了';
        this.log(`[core] ${key} 这一轮说不出口：MCP 工具不可用（${where}${ev?.reason ? `：${ev.reason}` : ''}）`);
        this.activity?.(`! ${who} 工具没连上，她开不了口`);
      } else if (outcome === 'deliver_failed') {
        this.activity?.(`! ${who} 出错：${clip(error)}`);
      }

      this.turnLog.append({
        at: new Date().toISOString(),
        key,
        // 这一轮实际进了哪个后端 session。和 key 不同就说明别名生效了。
        memoryKey: chanKey,
        kind: conversation.kind ?? null,
        wakeReason: prompt !== null ? 'proactive' : (last?.wakeReason ?? null),
        in: mergedText,
        inCount: items.length,
        dropped,
        out: reply,
        // 分条从「一个数字」改成「对象数组」：以后加表情 / 语音不用再改日志格式，
        // 也不会出现「发了 2 条但不知道是什么类型」。
        // ok 只有两种值：
        //   true  = 确认送达（前 confirmed 条）
        //   null  = 未确认（没轮到它，或者发了但没拿到回执 —— 未确认不等于没发出去）
        // 不写 false 是刻意的：逐条发到一半失败时，后面那几条是「不知道」，不是「确定没发」。
        parts: recorded.map((p, i) => ({
          type: p?.type ?? 'text',
          ok: i < confirmed ? true : null,
        })),
        // 结局五档：sent / silent（模型选择不说）/ empty_send（调了工具但没写内容）/
        // tool_unavailable（工具没连上或报了错）/ deliver_failed（发的过程出错）。
        // silent 保留旧字段，控制台和旧账还能读。
        outcome,
        partial,
        // 起轮时 / 结束时工具在不在场。两个都是 false 才叫「一直没连上」，
        // before=true 而 after=false 是「跑到一半断了」—— 修法完全不同。
        mcpAlive: mcpAliveAfter,
        mcpAliveBefore,
        silent,
        hinted: Boolean(hint),
        aggregateCapped,
        // 用量平铺成几个数（方便 grep / 一眼看），五桶明细塞进 usage（方便日后重算钱）
        tokens: usage?.total ?? 0,
        inTokens: usage?.input ?? 0,
        contextTokens: usage?.contextTokens ?? 0,
        cost: usage?.cost ?? 0,
        model: usage?.model ?? null,
        usage: usage?.tokens ?? null,
        ms: Date.now() - startedAt,
        overLeased: this.turnLeaseMs > 0 && Date.now() - startedAt > this.turnLeaseMs,
        dedupeDropped: this.dedupe.dropped,
        error,
      });

      if (outcome === 'sent' || items.length > 0) {
        this.lastSpeakByKey.set(key, Date.now());
      }
      // 群聊那边等这一声。抛错必须吞掉：账已经记完了，收尾回调不能把这一轮搞成失败。
      if (this.onTurnDone) {
        try {
          this.onTurnDone({
            key,
            turnId: turn.turnId,
            chanKey,
            conversation,
            agent: turn.agent,
            sentCount: turn.sentCount,
            lastSentAt: turn.lastSentAt,
            // 真正发出去的原文：群聊要用它广播给别人（send 之后的文本不会回流到 core，
            // 只能在这里交出去 —— 这是"别人听到你说话"的唯一通道）。
            texts: [...turn.sentTexts],
            inText: mergedText,
            reply,
            usage,
            startedAt,
            outcome,
            error,
          });
        } catch (e) {
          this.log(`[core] onTurnDone 回调出错（已忽略）：${e?.message ?? e}`);
        }
      }
    }
  }

  /** 优雅退出：停 adapter → 等入站链清空 → 把残余窗口吐出来 → 等手上的活干完。 */
  async drain({ timeoutMs = 15000 } = {}) {
    this.abort.abort();
    try { await this.adapter.stop?.(); } catch (e) { this.log(`[core] 停 adapter 出错：${e.message}`); }

    // 先等入站链，再 flush —— 反过来的话，flush 会把新消息塞进尚未结束的链，顺序就乱了。
    const chains = [...this.inboundChains.values()];
    if (chains.length) {
      await Promise.race([
        Promise.allSettled(chains),
        new Promise((r) => setTimeout(r, timeoutMs)),
      ]);
    }

    this.aggregator.flushAll();
    // 退出时把所有待唤醒的定时器摘掉：它们都 unref 了不会钉住进程，但留着会让 policy 在
    // 一个已经要死的 bus 上收到回调，白记一条日志。
    this.schedule.clearAll();

    const deadline = Date.now() + timeoutMs;
    while (this.inflight.size && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const left = this.inflight.size;
    if (left) this.log(`[core] 退出时仍有 ${left} 轮没跑完（已超时）`);
  }
}
