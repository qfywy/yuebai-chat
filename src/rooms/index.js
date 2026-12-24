import fs from 'node:fs';
import path from 'node:path';

// 群聊（多 AI 同群）—— 完全独立的一个旁路模块。
//
// 设计原则：**不进 core**。
//   core 不知道「群」这回事，它只看到「某个 agent 在某时刻收到一段话」，然后照常跑一轮。
//   群聊负责三件 core 不该管的事：扇出（一条消息给谁）、排队（没读的先存着）、调度（谁什么时候醒）。
//
// 这一层之所以能这么薄，是因为借用了 core 已有的四条能力：
//   ① 每个成员各自一个会话键（`platform:group:<room>.<agent>`）→ 天然一人一条 session、天然并行；
//   ② bus 的判忙是按会话键的 → 每人同时最多一轮，不需要给 core 加锁；
//   ③ 队列就是「这个人还没读到的消息」→ 不需要游标，也不需要每轮重贴群流水；
//   ④ 到点才起轮 → 用 setTimeout，不用改 any 调度器。
//
// 时序（与 docs/多AI群聊方案.md 的 5.9 一致）：
//   每个人一条时间线，`nextAt = 醒来时刻 + k * T`，k 每人自抽。
//   收到消息只写队列，**绝不改对方的 nextAt** —— 改了就把并行抹成串行了。
//   队列空也要重排下一次，否则它永久休眠。

const DEFAULT_T = 20_000;      // 醒的粒度
const DEFAULT_K = 2;           // 并行度：抽到的 k 上界
const DEFAULT_ALPHA = 1;       // 权重软惩罚强度
const MIN_GAP_MS = 3_000;      // 两次醒的最小间隔，防自己叫醒自己
const MAX_QUEUE = 200;         // 一个人最多积多少条未读，超出丢最旧

// 每批消息头上的那一句「许可」。默认值就是这句，房间可以用 batchHint 覆盖，
// 写成空字符串就是不显示。别把它写进角色卡 —— 改代码比改卡便宜，也不会污染私聊。
const DEFAULT_BATCH_HINT = '（群里几个人在闲聊，不必句句接，不想说可以不发）';

// 「歇一会儿」（MCP 的 rest 工具）：自己开口说"别叫我了"，到点前不醒、也不进模型。
// 所有数字都放在 config.rooms.<id>.rest 里，这里只是兜底默认 —— 以后要改行为，
// 先改配置；配置不够用再回来改这个对象一处，不要往调用方散。
const DEFAULT_REST = {
  enabled: true,        // 整个房间可一键关掉这个功能
  minMinutes: 1,
  maxMinutes: 480,
  defaultMinutes: 30,
  bufferMax: 8,         // 歇业期间最多替她攒多少条，超出丢最旧（0 = 一条都不攒）
  keepAllAwake: true,   // 至少留一个人醒着，否则整间屋子静默
};

// 「昨天这屋」：只读昨天的聊天尾巴，不调模型，一条一句。
// 目的不是总结，是让她们知道这屋子昨天聊到哪儿了 —— 每天每个成员只带一次，
// 所以成本可以忽略（一天三次，不是每轮三次）。房间可以用 recap 覆盖或关掉。
const DEFAULT_RECAP = {
  enabled: true,
  digest: true,  // true = 让模型压成几句话（一天一次）；false = 只贴最后几条原句
  lines: 12,     // 带昨天最后几条 / 同时也是摘要要覆盖的条数
  chars: 60,     // 每条最多多少字，长了截断
};

function normalizeRecap(raw) {
  const src = { ...DEFAULT_RECAP, ...(raw && typeof raw === 'object' ? raw : {}) };
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: src.enabled !== false,
    digest: src.digest !== false,
    lines: Math.max(0, Math.min(120, Math.round(num(src.lines, DEFAULT_RECAP.lines)))),
    chars: Math.max(10, Math.min(200, Math.round(num(src.chars, DEFAULT_RECAP.chars)))),
  };
}

/** 把配置里那坨 rest 收敛成能用的形状：越界自动夹住，缺项用默认。 */
function normalizeRest(raw) {
  const src = { ...DEFAULT_REST, ...(raw && typeof raw === 'object' ? raw : {}) };
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const min = Math.max(0, num(src.minMinutes, DEFAULT_REST.minMinutes));
  const max = Math.max(min, num(src.maxMinutes, DEFAULT_REST.maxMinutes));
  return {
    enabled: src.enabled !== false,
    minMinutes: min,
    maxMinutes: max,
    defaultMinutes: Math.min(max, Math.max(min, num(src.defaultMinutes, DEFAULT_REST.defaultMinutes))),
    bufferMax: Math.max(0, Math.round(num(src.bufferMax, DEFAULT_REST.bufferMax))),
    keepAllAwake: src.keepAllAwake !== false,
  };
}

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function createRooms({ config = {}, bus, adapterName = '', log = (...a) => console.log(...a), root = process.cwd(), digest = null }) {
  const rooms = new Map();
  const recentText = new Map();
  let seq = 0;
  let stopped = false;
  let started = false;

  // ── 装配 ──────────────────────────────────────────────────────────────
  // 配置长这样：
  //   "rooms": {
  //     "main": { "name": "茶水间", "T": 20000, "K": 2,
  //               "members": [{ "agent": "yuebai", "label": "月白", "preset": "yuebai-chat" }] }
  //   }
  function memberSigOfSpec(list) {
    return JSON.stringify((Array.isArray(list) ? list : []).map((m) => [m?.agent ?? '', m?.label ?? '', m?.preset ?? '']));
  }
  const memberSigOfRoom = (room) => memberSigOfSpec(room?.members);

  function applyRoomParams(room, spec = {}) {
    room.name = String(spec.name ?? room.name ?? room.id);
    room.T = Math.max(500, Number(spec.T) || DEFAULT_T);
    room.K = Math.max(1, Number(spec.K) || DEFAULT_K);
    room.alpha = Number.isFinite(Number(spec.alpha)) ? Number(spec.alpha) : DEFAULT_ALPHA;
    room.maxChainDepth = Math.max(1, Number(spec.maxChainDepth) || 5);
    room.chainCooldownMs = Math.max(0, Number(spec.chainCooldownMs) || 60_000);
    // 默认关：保持原本自由互聊设计；打开后，人不在且链深到顶时暂停自发叫醒。
    room.limitChain = spec.limitChain === true;
    room.maxMessagesPerDay = Math.max(0, Number(spec.maxMessagesPerDay) || 75);
    room.maxTurnsPerDay = Math.max(0, Number(spec.maxTurnsPerDay) || 400);
    room.contextMaxLines = Math.max(1, Number(spec.contextMaxLines) || 60);
    room.minGapMs = Number.isFinite(Number(spec.minGapMs)) ? Math.max(0, Number(spec.minGapMs)) : MIN_GAP_MS;
    room.rest = normalizeRest(spec.rest);
    room.recap = normalizeRecap(spec.recap);
    room.batchHint = typeof spec.batchHint === 'string' ? spec.batchHint.trim() : DEFAULT_BATCH_HINT;
  }

  function paramSigOfSpec(id, spec = {}) {
    const probe = { name: String(spec.name ?? id) };
    applyRoomParams(probe, spec);
    return JSON.stringify([
      probe.name, probe.T, probe.K, probe.alpha, probe.maxChainDepth, probe.chainCooldownMs, probe.limitChain,
      probe.maxMessagesPerDay, probe.maxTurnsPerDay, probe.contextMaxLines, probe.minGapMs,
      probe.rest, probe.recap, probe.batchHint,
    ]);
  }
  const paramSigOfRoom = (room) => paramSigOfSpec(room.id, {
    name: room.name, T: room.T, K: room.K, alpha: room.alpha,
    maxChainDepth: room.maxChainDepth, chainCooldownMs: room.chainCooldownMs, limitChain: room.limitChain,
    maxMessagesPerDay: room.maxMessagesPerDay, maxTurnsPerDay: room.maxTurnsPerDay,
    contextMaxLines: room.contextMaxLines, minGapMs: room.minGapMs,
    rest: room.rest, recap: room.recap, batchHint: room.batchHint,
  });

  function buildRoom(id, spec = {}) {
    const members = [];
    for (const m of Array.isArray(spec.members) ? spec.members : []) {
      const agent = String(m?.agent ?? '').trim();
      if (!agent || members.some((x) => x.agent === agent)) continue;
      members.push({
        agent,
        label: String(m?.label ?? agent),
        preset: m?.preset ? String(m.preset) : null,
        queue: [],
        nextAt: 0,
        timer: null,
        usedAt: new Map(),
        turnsToday: 0,
        msgsToday: 0,
        lastSentAt: 0,
        day: dayKey(),
        restUntil: 0,
        restSince: 0,
        restReason: '',
        restBy: '',
        deferred: [],
        recapDay: '',
      });
    }
    if (!members.length) return null;
    const room = { id, name: String(spec.name ?? id), chain: { depth: 0, lastAt: 0, firstAt: 0 }, members };
    applyRoomParams(room, spec);
    return room;
  }

  function clearMemberTimers(room) {
    for (const m of room?.members ?? []) {
      if (m.timer) clearTimeout(m.timer);
      m.timer = null;
    }
  }

  const raw = config && typeof config === 'object' ? config : {};
  for (const [id, spec] of Object.entries(raw)) {
    if (!spec || typeof spec !== 'object') continue;
    const room = buildRoom(id, spec);
    if (!room) {
      log(`[rooms] 房间 "${id}" 没有成员，跳过`);
      continue;
    }
    rooms.set(id, room);
    log(`[rooms] 房间 "${room.name}"（${id}）成员 ${room.members.map((m) => `${m.label}[${m.agent}]`).join(' / ')}，T=${room.T}ms K=${room.K}${room.rest.enabled ? `，歇业 ${room.rest.minMinutes}–${room.rest.maxMinutes}min（缓冲 ${room.rest.bufferMax} 条）` : '，歇业已关'}`);
  }

  function removeRoom(id) {
    const key = String(id ?? '');
    const room = rooms.get(key);
    if (!room) return false;
    clearMemberTimers(room);
    for (const m of room.members) recentText.delete(m.agent);
    rooms.delete(key);
    log(`[rooms] 已移除房间 "${room.name}"（${key}）`);
    return true;
  }

  function upsertRoom(id, spec) {
    const key = String(id ?? '');
    const built = buildRoom(key, spec);
    if (!built) throw Object.assign(new Error('房间至少需要一个成员'), { status: 400 });
    const existing = rooms.get(key);
    if (existing && memberSigOfRoom(existing) === memberSigOfRoom(built)) {
      applyRoomParams(existing, spec);
      return existing;
    }
    if (existing) clearMemberTimers(existing);
    rooms.set(key, built);
    if (started && !stopped) {
      const now = Date.now();
      for (const m of built.members) reschedule(m, built, now);
    }
    log(`[rooms] 房间 "${built.name}"（${key}）已热装配（成员 ${built.members.length} 人）`);
    return built;
  }

  /** 与 config.rooms 对齐：增删房间热生效，成员变化重建该房间成员，纯参数变化才重排时刻。 */
  function syncConfig(nextConfig) {
    const next = nextConfig && typeof nextConfig === 'object' ? nextConfig : {};
    for (const id of [...rooms.keys()]) {
      if (!Object.prototype.hasOwnProperty.call(next, id) || !next[id]) removeRoom(id);
    }
    let touched = 0;
    for (const [id, spec] of Object.entries(next)) {
      if (!spec || typeof spec !== 'object') continue;
      const existing = rooms.get(id);
      if (!existing || memberSigOfRoom(existing) !== memberSigOfSpec(spec.members)) {
        upsertRoom(id, spec);
        touched += 1;
      } else if (paramSigOfRoom(existing) !== paramSigOfSpec(id, spec)) {
        reload({ [id]: spec });
        touched += 1;
      }
    }
    return touched;
  }

  // ── k 的抽取：加权随机，抽到过的降权但不归零 ──────────────────────────
  // w[k] = (距上次抽到 k 的次数 + 1) ^ alpha
  // alpha=0 是纯随机；alpha=1 时"上一轮刚抽过 1"的人这轮再抽到 1 的权重减半，但永不为 0。
  function drawK(member, room) {
    const K = room.K;
    const w = new Array(K);
    let sum = 0;
    for (let k = 1; k <= K; k++) {
      const age = member.usedAt.get(k);
      const a = age == null ? K : age;
      w[k - 1] = Math.pow(a + 1, room.alpha);
      sum += w[k - 1];
    }
    let r = Math.random() * sum;
    let k = K;
    for (let i = 1; i <= K; i++) {
      if (r < w[i - 1]) {
        k = i;
        break;
      }
      r -= w[i - 1];
    }
    // 抽到就算用过，不管这一轮说不说 —— 说的是"抽过"，不是"说过"。
    for (const key of member.usedAt.keys()) member.usedAt.set(key, member.usedAt.get(key) + 1);
    member.usedAt.set(k, 0);
    return k;
  }

  // ── 每天归零：跨天不清配额，第二天的账单会接着昨天的数往上顶 ──────────
  function rollDay(member) {
    const now = dayKey();
    if (member.day !== now) {
      member.day = now;
      member.turnsToday = 0;
      member.msgsToday = 0;
    }
  }

  function reschedule(member, room, base = Date.now()) {
    // 正在歇：不抽 k、不叠 T，直接排到解禁那一刻。
    // （"说完这句就歇"就是这种时序：轮内调 rest → 轮末 onTurnDone 又要 reschedule）
    if (member.restUntil > Date.now()) {
      member.nextAt = member.restUntil;
      arm(member, room);
      return;
    }
    const k = drawK(member, room);
    member.nextAt = Math.max(base + room.minGapMs, base + k * room.T);
    arm(member, room);
  }

  function arm(member, room) {
    if (stopped) return;
    if (member.timer) clearTimeout(member.timer);
    const delay = Math.max(0, member.nextAt - Date.now());
    member.timer = setTimeout(() => {
      member.timer = null;
      wake(member, room).catch((error) => {
        log(`[rooms] ${member.agent} 醒来时出错：${error?.message ?? error}`);
        // 出错也必须排下一次，否则这个人从此哑掉。
        reschedule(member, room);
      });
    }, delay);
    member.timer.unref?.();
  }

  // ── 写队列：唯一对别人做的事，一个字节的 nextAt 都不碰 ─────────────────
  // 歇业期改压 deferred（有上限，超了丢最旧）。注意这里仍然不碰 nextAt：
  // 她睡着，就没有"被叫醒"这回事，时间线由解禁那一刻决定。
  function enqueue(member, msg, room = null) {
    if (member.restUntil > Date.now()) {
      const cap = room?.rest?.bufferMax ?? DEFAULT_REST.bufferMax;
      if (cap > 0) {
        member.deferred.push(msg);
        if (member.deferred.length > cap) member.deferred.splice(0, member.deferred.length - cap);
      }
      return;
    }
    member.queue.push(msg);
    if (member.queue.length > MAX_QUEUE) member.queue.splice(0, member.queue.length - MAX_QUEUE);
  }

  function broadcast(room, msg, exceptAgent = null) {
    for (const m of room.members) {
      if (exceptAgent && m.agent === exceptAgent) continue;
      enqueue(m, msg, room);
    }
  }

  // ── 我的发言：进所有人的队列，不改任何人的时刻 ────────────────────────
  // body: { room, text, parts?, quote?, name? }
  async function say(body = {}) {
    const room = rooms.get(String(body.room ?? ''));
    if (!room) {
      throw Object.assign(new Error(`没有这个房间：${body.room}`), { status: 404 });
    }
    const text = String(body.text ?? '').trim();
    const parts = Array.isArray(body.parts) && body.parts.length ? body.parts : null;
    const image = body.image?.dataUrl ? body.image : null;
    if (!text && !parts && !image) {
      throw Object.assign(new Error('说了空话'), { status: 400 });
    }

    const seqNo = ++seq;
    const at = Date.now();
    const who = String(body.name ?? '我');
    const msg = {
      seq: seqNo,
      at,
      speaker: who,
      fromUser: true,
      text: image ? (text ? `${text}\n[图片]` : '[图片]') : text,
      parts,
      quote: body.quote && (body.quote.text || body.quote.id)
        ? {
          id: String(body.quote.id ?? '').slice(0, 80),
          name: String(body.quote.name ?? '').slice(0, 20),
          text: String(body.quote.text ?? '').slice(0, 200),
        }
        : null,
    };

    // 我一个刚说完的人，就是"新一轮链"的起点。链深从头数。
    room.chain.depth = 0;
    room.chain.firstAt = at;
    room.chain.lastAt = at;

    broadcast(room, msg);
    log(`[rooms] ${room.name} ← ${who}：${text.slice(0, 40) || '[媒体]'}（seq ${seqNo}，投入 ${room.members.length} 个队列）`);
    return { ok: true, seq: seqNo, members: room.members.length, at };
  }

  // 昨天这屋：读 state/webchat-history.jsonl 里「昨天这一整天」的房间消息。
  // 有 digest 通道就让模型压成几句话（一天一次，结果落盘缓存，重启也不重复花），
  // 没通道或失败就退回「最后 N 条原句」—— 最差是知道昨天聊到哪儿，不会变成空。
  // 结果挂在 room 上，三个成员共用一次，跨天自动失效。
  function readYesterday(room) {
    const cfg = room.recap;
    if (!cfg.enabled) return [];
    let picked = [];
    try {
      const file = path.join(root, 'state', 'webchat-history.jsonl');
      if (!fs.existsSync(file)) return [];
      const now = new Date();
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(); // 今天 00:00
      const start = end - 24 * 3600_000;
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        let e = null;
        try { e = JSON.parse(line); } catch { continue; }
        if ((e.room ?? '') !== room.id || e.role === 'system') continue;
        const at = Number(e.at);
        if (!(at >= start && at < end)) continue;
        const parts = Array.isArray(e.parts) ? e.parts : [];
        const body = parts
          .filter((p) => p?.type === 'text')
          .map((p) => String(p.text ?? ''))
          .join(' ')
          .trim();
        if (!body) continue;
        const who = e.role === 'user' ? '我' : String(e.speaker || e.agentId || '?');
        picked.push(`${who}：${body.slice(0, cfg.chars)}`);
      }
    } catch (error) {
      log(`[rooms] 昨天的记录没读成：${error?.message ?? error}`);
      picked = [];
    }
    return picked;
  }

  // 摘要缓存：state/room-digest.json，按「房间 + 昨天日期」存一段话。
  // 为什么要落盘：三个人各自可能先醒，重启后内存丢了也不能再花一次钱。
  function digestFile() {
    return path.join(root, 'state', 'room-digest.json');
  }

  function readDigest(roomId, day) {
    try {
      const file = digestFile();
      if (!fs.existsSync(file)) return '';
      const all = JSON.parse(fs.readFileSync(file, 'utf8'));
      const hit = all?.[roomId];
      return hit?.date === day ? String(hit.text ?? '') : '';
    } catch {
      return '';
    }
  }

  function writeDigest(roomId, day, text) {
    try {
      const file = digestFile();
      const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      all[roomId] = { date: day, text, at: Date.now() };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
    } catch (error) {
      log(`[rooms] 摘要没存成：${error?.message ?? error}`);
    }
  }

  async function yesterdayDigest(room) {
    const cfg = room.recap;
    if (!cfg.enabled) return '';
    const today = dayKey();
    if (room._recap?.day === today) return room._recap.text;

    const picked = readYesterday(room);
    let text = '';
    if (picked.length) {
      const yesterday = (() => {
        const d = new Date();
        d.setDate(d.getDate() - 1);
        return dayKey(d);
      })();
      if (cfg.digest && typeof digest === 'function') {
        text = readDigest(room.id, yesterday);
        if (!text) {
          try {
            const src = picked.slice(-Math.min(120, Math.max(cfg.lines * 3, 40))).join('\n');
            const out = await digest(
              `下面是「${room.name}」这个群昨天一整天（${yesterday}）的聊天记录，共 ${picked.length} 条。\n`
              + '请用客观的第三人称，把它整理成 4 句以内的回顾：这屋昨天主要聊了什么、聊到哪儿、最后怎么收的。\n'
              + '不要用「我」的口吻，不要复述原句，不要评价，不要加小标题。\n\n'
              + src,
            );
            if (out) {
              text = out.slice(0, 400);
              writeDigest(room.id, yesterday, text);
              log(`[rooms] ${room.name} 昨天的总结写好了（${text.length} 字）`);
            }
          } catch (error) {
            log(`[rooms] 昨天的总结没写成，退回原句：${error?.message ?? error}`);
          }
        }
      }
      if (!text) {
        const tail = picked.slice(-Math.max(1, cfg.lines));
        text = `【昨天这屋最后聊了这些】（不是新消息，不用回，知道一下就行）\n${tail.join('\n')}`;
      } else {
        text = `【昨天这屋】（回顾，不是新消息，不用回）\n${text}`;
      }
    }

    room._recap = { day: today, text };
    return text;
  }

  // ── 醒来：读队列 → 起轮 / 或者空着就重排 ────────────────────────────────
  async function wake(member, room) {
    if (stopped) return;
    rollDay(member);

    // 还在歇：把定时器钉在解禁那一刻就返回，队列一个字都不读 —— 这是省钱的地方。
    if (member.restUntil > Date.now()) {
      member.nextAt = member.restUntil;
      arm(member, room);
      return;
    }

    // 刚解禁：攒下的东西倒回队列最前面（它们比队列里的旧），然后往下走正常流程。
    if (member.restUntil) {
      const back = member.deferred;
      member.deferred = [];
      member.restSince = 0;
      member.restReason = '';
      member.restBy = '';
      member.restUntil = 0;
      if (back.length) {
        member.queue = back.concat(member.queue);
        if (member.queue.length > MAX_QUEUE) member.queue.splice(0, member.queue.length - MAX_QUEUE);
        log(`[rooms] ${member.label} 回来了，攒下的 ${back.length} 条一起看`);
      }
    }

    // 排队里的东西先取空。空队列＝这段时间没人说话，白跑一趟模型太贵，直接排下一次。
    const batch = member.queue.splice(0, member.queue.length);

    if (!batch.length) {
      reschedule(member, room);
      return;
    }

    // 冷却归零：安静超过 chainCooldownMs 后重新从 0 计链深。
    if (room.chain.depth > 0 && Date.now() - room.chain.lastAt > room.chainCooldownMs) {
      room.chain.depth = 0;
    }

    // 可选闸门：仅当开启「人不在时限制互聊」（limitChain: true）时拦截纯 AI 互聊。
    if (room.limitChain && room.chain.depth >= room.maxChainDepth) {
      if (batch.some((m) => m.fromUser)) {
        room.chain.depth = 0;
      } else {
        log(`[rooms] ${room.name} 互聊已到上限（${room.chain.depth}/${room.maxChainDepth}），暂停叫醒 ${member.label}，等你说话或冷却结束`);
        reschedule(member, room);
        return;
      }
    }

    // 配额：起轮算次数，发言算条数。两个都是"该收就收"的软闸，见方案 5.7。
    if (room.maxTurnsPerDay > 0 && member.turnsToday >= room.maxTurnsPerDay) {
      log(`[rooms] ${member.label} 今天起轮到顶（${member.turnsToday}），这条不接了`);
      reschedule(member, room);
      return;
    }

    // 昨天这屋：每人每天第一次醒来带一次，之后不再重复占 token。
    // 空队列时在上面就返回了，所以不会把「今天看过」的名额白吃掉。
    const today = dayKey();
    const recap = member.recapDay === today ? '' : await yesterdayDigest(room);
    if (recap) member.recapDay = today;

    const text = formatBatch(batch, room, recap);

    member.turnsToday += 1;

    // 交给 core 的一条"普通入站消息"。immediate＝别让它再等 8 秒合并窗口：
    // 这一批已经在队列里攒过了，再攒一次就是重复等待。
    bus.onIncoming({
      platform: adapterName,
      conversation: { kind: 'group', id: `${room.id}.${member.agent}` },
      sender: { id: 'local', name: '我' },
      agent: member.agent,
      preset: member.preset,
      roomId: room.id,
      // 桥内可信入站：不占用外部平台白名单名额；adoptExisting=false 要求开干净新会话，不认领上一间房的旧会话。
      trustedIncoming: true,
      adoptExisting: false,
      text,
      at: Date.now(),
      // 每条扇出都带唯一 messageId：同一个 seq 给 N 个人，它们的 id 必须不同，
      // 否则去重会把"第二个人该收到的那条"当成重复丢掉。
      messageId: `${room.id}-${member.agent}-${batch[0].seq}-${batch.length}`,
      raw: { messageId: `${room.id}-${member.agent}-${batch[0].seq}-${batch.length}`, seq: batch[0].seq },
    }, { immediate: true });

    log(`[rooms] ${room.name} → ${member.label} 醒（${batch.length} 条新消息，第 ${member.turnsToday} 轮）`);
  }

  // 队列里的多条按到达顺序拼起来，带上说话人 —— 不带说话人它会以为是同一个人连说了几句。
  // 头部那句是有意加的：AI 味最重的不是语气，是「每句都接、还接得漂亮」。
  // 给它一句「可以不说话」的许可，比写十条风格要求便宜得多（约 20 token）。
  function formatBatch(batch, room = null, recap = '') {
    const lines = [];
    for (const m of batch) {
      const t = String(m.text ?? '').trim();
      if (!t) continue;
      lines.push(`${m.speaker}：${t}`);
    }
    if (!lines.length) return '（有新的动静，但没文字）';
    const cutoff = 8; // 一次最多带 8 条，多了前后都糊
    const shown = lines.length > cutoff ? lines.slice(-cutoff) : lines;
    const head = lines.length > cutoff ? `（前面还有 ${lines.length - cutoff} 条）\n` : '';
    const hint = room?.batchHint ?? DEFAULT_BATCH_HINT;
    const headParts = [hint, recap].filter(Boolean);
    return `${headParts.length ? `${headParts.join('\n')}\n` : ''}${head}${shown.join('\n')}`;
  }

  // ── 一轮结束：AI 说了话就广播给别人，并排自己下一次 ────────────────────
  // 由 bus 的 onTurnDone 调进来。只有群聊轮会有 agent，私聊一律跳过。
  function onTurnDone({ agent, sentCount = 0, lastSentAt = null, texts = [] } = {}) {
    if (stopped || !agent) return;
    const room = findRoomByAgent(agent);
    if (!room) return;
    const member = room.members.find((m) => m.agent === agent);
    if (!member) return;

    const sent = Number(sentCount) || 0;
    if (sent > 0) {
      // 说了话：这段话要进别人队列（广播），链深 +1，发言数 +1。
      const seqNo = ++seq;
      const at = lastSentAt ?? Date.now();
      room.chain.depth += 1;
      room.chain.lastAt = at;
      member.msgsToday += 1;
      for (const t of texts.length ? texts : ['']) {
        const clean = String(t ?? '').trim();
        if (!clean) continue;
        broadcast(room, {
          seq: seqNo,
          at,
          speaker: member.label,
          fromUser: false,
          agent: member.agent,
          text: clean,
          parts: null,
          quote: null,
        }, member.agent);
      }
      log(`[rooms] ${room.name} ${member.label} 说了 ${sent} 条 → 广播给 ${room.members.length - 1} 人（链深 ${room.chain.depth}/${room.maxChainDepth}，今天第 ${member.msgsToday} 条）`);

      // 链深到顶：只有开启 limitChain 时才会在 wake 里真正暂停自发互聊。
      if (room.limitChain && room.chain.depth >= room.maxChainDepth) {
        log(`[rooms] ${room.name} 这一条链到顶（${room.chain.depth}/${room.maxChainDepth}），已开启限制互聊，暂停自发，等我说话或冷却结束`);
      }
    }

    // 冷却：一条链安静超过 chainCooldownMs，下次再有人说话就从 0 数。
    // 这里只做"到点归零"，不影响任何时刻。
    if (room.chain.depth > 0 && Date.now() - room.chain.lastAt > room.chainCooldownMs) {
      room.chain.depth = 0;
    }

    // 自己排下一次：用真正发出去的那一刻当基准。没说 / 失败也照排 —— 不排就哑了。
    reschedule(member, room, lastSentAt ?? Date.now());
  }

  function findRoomByAgent(agent) {
    for (const room of rooms.values()) {
      if (room.members.some((m) => m.agent === agent)) return room;
    }
    return null;
  }

  function hhmm(ts) {
    try {
      return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      return '--:--';
    }
  }

  // ── 歇业：她自己说「别叫我了，到点再来」 ────────────────────────────────
  // 这是唯一一个"改自己时间线"的入口，但它仍然不碰别人的队列/时刻。
  // payload: { agent, minutes?, until?, reason?, by? }
  //   minutes  时长，单位分钟；0 = 立刻销假回来
  //   until    绝对时刻（ms），以后要「今晚十一点前别吵」直接用这个，不用再改调用方
  // 返回 { ok:true, minutes, until, untilText, buffered } / { ok:false, reason }
  function rest(payload = {}) {
    const agent = String(payload.agent ?? '').trim();
    const room = findRoomByAgent(agent);
    if (!room) return { ok: false, reason: `不认识这个 agent：${agent || '(空)'}` };
    const member = room.members.find((m) => m.agent === agent);
    if (!member) return { ok: false, reason: `不在这个房间里：${agent}` };
    const cfg = room.rest;
    if (!cfg.enabled) return { ok: false, reason: '这个房间没开歇业' };

    const now = Date.now();
    const wantMinutes = Number.isFinite(Number(payload.minutes)) ? Number(payload.minutes) : null;
    if (wantMinutes === 0) return cancelRest(member, room, '自己销假');

    let until = Number.isFinite(Number(payload.until)) ? Number(payload.until) : 0;
    let minutes;
    if (until > now) {
      minutes = Math.round((until - now) / 60_000);
    } else {
      const raw = wantMinutes == null || wantMinutes < 0 ? cfg.defaultMinutes : wantMinutes;
      minutes = Math.min(cfg.maxMinutes, Math.max(cfg.minMinutes, raw));
      until = now + Math.round(minutes * 60_000);
    }

    // 全员保护：只剩她一个醒着时不让歇 —— 否则整间屋子静默，外人会以为桥坏了。
    if (cfg.keepAllAwake) {
      const awake = room.members.filter((m) => !(m.restUntil > now));
      if (awake.length <= 1) {
        return { ok: false, reason: '就剩你一个人醒着了，你一歇这儿就没人说话' };
      }
    }

    member.restUntil = until;
    member.restSince = now;
    member.restReason = String(payload.reason ?? '').slice(0, 60);
    member.restBy = String(payload.by ?? 'self').slice(0, 20);
    member.nextAt = until;
    arm(member, room);
    log(`[rooms] ${room.name} ${member.label} 歇到 ${hhmm(until)}（${minutes} 分钟${member.restReason ? `：${member.restReason}` : ''}）`);
    return { ok: true, minutes, until, untilText: hhmm(until), buffered: member.deferred.length };
  }

  /** 销假：把攒下的倒回队列，紧接着醒一次（不等下一个 k×T）。 */
  function cancelRest(member, room, why = '') {
    const was = member.restUntil;
    member.restUntil = 0;
    member.restSince = 0;
    member.restReason = '';
    member.restBy = '';
    const back = member.deferred;
    member.deferred = [];
    if (back.length) member.queue = back.concat(member.queue);
    if (was) {
      log(`[rooms] ${member.label} 销假${why ? `（${why}）` : ''}，${back.length} 条一起看`);
      wake(member, room).catch((error) => {
        log(`[rooms] ${member.agent} 销假时出错：${error?.message ?? error}`);
        reschedule(member, room);
      });
    }
    return { ok: true, canceled: Boolean(was), buffered: back.length };
  }

  /** agent id → 中文显示名。页面不该看到「gucheng」，该看到「顾澄」。查不到返回空串，调用方退回 id。 */
  function labelOf(agent) {
    const id = String(agent ?? '').trim();
    if (!id) return '';
    for (const room of rooms.values()) {
      const m = room.members.find((x) => x.agent === id);
      if (m) return m.label || id;
    }
    return '';
  }

  // ── 给控制台看的只读快照 ────────────────────────────────────────────────
  function stats() {
    const out = [];
    for (const room of rooms.values()) {
      out.push({
        id: room.id,
        name: room.name,
        T: room.T,
        K: room.K,
        limitChain: room.limitChain,
        chainDepth: room.chain.depth,
        maxChainDepth: room.maxChainDepth,
        rest: room.rest,
        members: room.members.map((m) => ({
          agent: m.agent,
          label: m.label,
          preset: m.preset,
          queued: m.queue.length,
          nextInMs: Math.max(0, m.nextAt - Date.now()),
          turnsToday: m.turnsToday,
          messagesToday: m.msgsToday,
          // 歇业状态：sleeping 只是给界面用的判断，真值看 restUntil
          sleeping: m.restUntil > Date.now(),
          restUntil: m.restUntil || 0,
          restUntilText: m.restUntil ? hhmm(m.restUntil) : '',
          restingReason: m.restReason || '',
          deferred: m.deferred.length,
        })),
      });
    }
    return out;
  }

  // ── 起停 ────────────────────────────────────────────────────────────────
  function start() {
    stopped = false;
    started = true;
    const now = Date.now();
    for (const room of rooms.values()) {
      for (const m of room.members) {
        // 第一个时刻：从"现在"往后抽一个 k。之后永远由它自己排。
        reschedule(m, room, now);
      }
    }
    log(`[rooms] 已启动 ${rooms.size} 个房间`);
  }

  // 参数热更新：只碰这一层的数，不动成员、不动在途轮。
  // 成员表改了不在这里处理 —— 那要重启（会话 preset 在 create 时定死）。
  // 时间相关的参数（T/K/闸门/歇业）改完立刻按新节奏重排，不然要等这一圈走完才生效。
  function reload(nextConfig) {
    if (stopped) return 0;
    const next = nextConfig && typeof nextConfig === 'object' ? nextConfig : {};
    let touched = 0;
    for (const [id, spec] of Object.entries(next)) {
      if (!spec || typeof spec !== 'object') continue;
      const room = rooms.get(id);
      if (!room) continue; // 新房间 = 重启用的事，这里不加
      applyRoomParams(room, spec);
      // 昨天这屋的缓存跟着 recap 配置一起失效，改条数立刻能看到
      room._recap = null;

      const now = Date.now();
      for (const m of room.members) {
        if (m.restUntil > now) {
          m.nextAt = m.restUntil;
          arm(m, room);
        } else {
          reschedule(m, room, now);
        }
      }
      touched += 1;
    }
    if (touched) log(`[rooms] 参数已热更新（${touched} 个房间）`);
    return touched;
  }

  // ── 撞车：同一个人短时间内把几乎同一句说两遍 ─────────────────────────────
  // 群里没有总控线程，两条时间线可能同时醒；不同人说同一件事是正常接话，
  // 同一个人 90 秒内把同一句再报一遍才是重复。
  // 所以这里只记"自己说过的"，不跨人比较 —— 跨人会误伤正常接力。
  const WINDOW_MS = 90_000;

  const normText = (s) => String(s ?? '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();

  function bigrams(s) {
    const out = new Set();
    for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
    return out;
  }

  function looksSame(a, b) {
    const x = normText(a);
    const y = normText(b);
    if (!x || !y) return false;
    if (x === y) return true;
    // 开头十个字一样，基本就是同一句换了后半截
    if (x.length >= 10 && y.length >= 10 && x.slice(0, 10) === y.slice(0, 10)) return true;
    const A = bigrams(x);
    const B = bigrams(y);
    if (A.size < 6 || B.size < 6) return false;
    let hit = 0;
    for (const g of A) if (B.has(g)) hit += 1;
    return hit / Math.min(A.size, B.size) >= 0.6;
  }

  function isRepeat(agent, text) {
    const id = String(agent ?? '').trim();
    const body = String(text ?? '').trim();
    if (!id || !body) return false;
    const now = Date.now();
    const list = (recentText.get(id) ?? []).filter((x) => now - x.at <= WINDOW_MS);
    recentText.set(id, list);
    return list.some((x) => looksSame(x.text, body));
  }

  function noteSent(agent, text) {
    const id = String(agent ?? '').trim();
    const body = String(text ?? '').trim();
    if (!id || !body) return;
    const now = Date.now();
    const list = (recentText.get(id) ?? []).filter((x) => now - x.at <= WINDOW_MS);
    list.push({ at: now, text: body });
    recentText.set(id, list);
  }

  function stop() {
    stopped = true;
    started = false;
    for (const room of rooms.values()) {
      for (const m of room.members) {
        if (m.timer) clearTimeout(m.timer);
        m.timer = null;
      }
    }
  }

  return {
    say, onTurnDone, stats, start, stop, rest, reload,
    isRepeat, noteSent, rooms, labelOf,
    upsertRoom, removeRoom, syncConfig,
  };
}

export default createRooms;
