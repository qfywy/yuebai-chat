// 默认策略：说完话 → 安静够久 → 下次被叫醒时带一句提示；安静更久 → 允许主动开口一次。
//
// 这个文件是**可删的**：config.json 里把 "policy": null，core 照样跑，
// 只是没人记时间、没人生成提示、没人主动开口。core 完全不知道 hint / proactive 这两个词。
//
// ⚠️ 「安静了多久」**不放在内存里**。之前用「定时器到点 → 打一个 sleep 标记」的做法，
// 桥一重启这个事实就没了 —— 你安静了三小时，重启后第一条消息什么都不带。
// 现在只存时间戳，落盘到 state/wake.json：重启后照样能算出「安静了多久」，
// 因为它是时间差，不是一次性的标记。
//
// ⚠️ 「安静」的基准是**对话里最后一句**，不是「它跑过几轮」。
// 早先只有一个 lastActivityAt，每轮结束就推后 —— 于是它主动醒来查了资料、
// 一个字没发，冷场计时也被清零了，它以为自己刚聊过，可对方那边半小时没动静。
// 现在拆成两个：
//   lastSpeakAt     对话里最后一次有人开口（你发消息、或它真发出去一条）。沉默轮不动
//   lastProactiveAt 最后一次主动尝试（发没发都算）。它负责「睡回去」—— 见 proactive.retryMs
//
// 参数（config.json 的 policies.default.wake 下）：
//   hintAfterMs    安静够多久才值得提醒（低于它不提，否则每轮都在提）
//   hintTemplate   提示文案，支持 {minutes} / {last}；不配走内置
//   resident       常驻插槽：你自己写的内容（人设摘要 / 铁律 / 常驻记忆…）
//                  留空就是零成本 —— 不拼进提示、不占 token
//   proactive      主动开口：enabled / afterIdleMs / retryMs / prompt
//                  每小时配额由 core 的 askOnce 卡，这里绕不过去

import fs from 'node:fs';
import path from 'node:path';

function formatDuration(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  return `约 ${Math.floor(hours / 24)} 天`;
}

/**
 * 现在几点。必须是北京时间，不能拿本机时区凑 —— 机器时区一变它就开始说错话。
 * 星期也要给：周六晚上和周三下午，一个人该说什么完全不是一回事。
 */
function timeLine(at = new Date()) {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const pick = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return `现在是 ${pick('month')}月${pick('day')}日 ${pick('hour')}:${pick('minute')}（${pick('weekday')}）`;
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch {
    // 写不进去就算了：这只是一份计时，不能因为它把聊天弄挂。
  }
}

export default async function createDefaultPolicy(config = {}, ctx = {}) {
  const log = ctx.log ?? console.log;

  // 这几个参数可以在运行时被改（控制台改 config → 热加载调 reload），所以是 let。
  let hintAfterMs = 0;
  let hintTemplate = '';
  let resident = '';
  let proactiveEnabled = false;
  let proactiveMinMs = 60 * 60_000;
  let proactiveMaxMs = 80 * 60_000;
  let proactiveChance = 0.3;
  let proactiveTemplate = '';

  function readParams(cfg) {
    const w = cfg?.wake ?? {};
    hintAfterMs = Math.max(0, Number(w.hintAfterMs ?? 5 * 60_000));
    // 配了就完全用你写的那句（支持 {time} / {minutes} / {last} 占位），没配才用内置文案。
    // 文案属于「她的事」，所以这里只给缺省，不写死。
    hintTemplate = String(w.hintTemplate ?? '').trim();
    // 常驻插槽。放它自己一段，不掺进状态句子里 —— 你写的东西不该被「安静了X分钟」这种
    // 短时效信息冲淡。空字符串就整段消失，一个 token 都不付。
    resident = String(w.resident ?? '').trim();
    const p = w.proactive ?? {};
    proactiveEnabled = p.enabled === true;
    // 开口的时点不固定：每次在 [min, max] 里随机抽。固定间隔会让它像闹钟 ——
    // 早上 9:40 醒一次、下午 3:40 又醒一次，一眼就看出是定时器。
    // 只写了旧的 afterIdleMs 的部署，退化成固定间隔（min = max = 它）。
    const legacyIdle = Number(p.afterIdleMs ?? 0) || 0;
    proactiveMinMs = Math.max(hintAfterMs, Number(p.idleMinMs ?? legacyIdle ?? 60 * 60_000));
    proactiveMaxMs = Math.max(proactiveMinMs, Number(p.idleMaxMs ?? legacyIdle ?? 80 * 60_000));
    // 到点了也只是「有机会」：这个概率才真的开口。人不会每次都刚好想说，
    // 一次没中就安静地排下一次，别把这一轮硬塞给它。
    proactiveChance = Math.min(1, Math.max(0, Number(p.chance ?? 0.3)));
    proactiveTemplate = String(p.prompt ?? '').trim();
  }

  readParams(config);

  const stateFile = ctx.resolve
    ? ctx.resolve(config.wake?.stateFile ?? 'state/wake.json')
    : path.resolve(ctx.root ?? '.', config.wake?.stateFile ?? 'state/wake.json');

  // key -> { lastSpeakAt, lastProactiveAt, lastHintAt, lastSeen }
  //   lastSpeakAt     对话里最后一次有人开口的时刻（判断「安静了多久」的唯一依据）
  //   lastProactiveAt 最后一次主动尝试的时刻（它靠这个「睡回去」）
  //   lastHintAt      上一次注入提示的时刻（用来保证同一段安静期只提示一次）
  //   lastSeen        上一轮说过的话（给 {last} 用）
  let lastSaveAt = 0;
  const state = readJson(stateFile);

  // 旧字段迁移：以前只有一个 lastActivityAt，它同时承担了「活动」和「对话」两个含义。
  // 历史数据只能按「对话」理解 —— 宁可多提示一次，也不要把已经安静很久的人当成刚聊过。
  for (const [k, v] of Object.entries(state)) {
    if (!v || typeof v !== 'object') continue;
    if (v.lastSpeakAt === undefined && v.lastActivityAt !== undefined) {
      v.lastSpeakAt = v.lastActivityAt;
    }
    delete v.lastActivityAt;
  }

  // 首次运行（还没有 wake.json）：从账本最后一行推断「上一次活动」。
  // 这样重启不是从零开始 —— 你已经安静了多久，账本里本来就写着。
  if (!Object.keys(state).length) {
    const turnLog = ctx.resolve ? ctx.resolve('state/turns.jsonl') : path.resolve(ctx.root ?? '.', 'state/turns.jsonl');
    try {
      const lines = fs.readFileSync(turnLog, 'utf8').split('\n').filter((l) => l.trim());
      const last = JSON.parse(lines[lines.length - 1]);
      const at = Date.parse(last?.at ?? '');
      if (last?.key && Number.isFinite(at)) {
        state[last.key] = { lastSpeakAt: at, lastProactiveAt: 0, lastHintAt: 0, lastSeen: String(last.out ?? '') };
        ctx.log?.(`[wake] 从账本接回上一次对话：${last.key} @ ${last.at}`);
      }
    } catch {
      // 没有账本就当没有历史，不影响任何事。
    }
  }

  // 接回来的计时立刻落一次盘：否则每次重启都会退回去重读账本，
  // 连「这段安静期已经提示过」也会忘掉。
  if (Object.keys(state).length) save(true);

  function save(force = false) {
    const now = Date.now();
    if (!force && now - lastSaveAt < 1000) return; // 一秒内多次改动只落一次
    lastSaveAt = now;
    writeJson(stateFile, state);
  }

  function entry(key) {
    if (!state[key] || typeof state[key] !== 'object') state[key] = {};
    return state[key];
  }

  /** 这一轮的目标时点：在 [min, max] 里随机一个，而不是固定的那个数。 */
  function randomIdleMs() {
    const span = proactiveMaxMs - proactiveMinMs;
    return proactiveMinMs + Math.floor(Math.random() * (span + 1));
  }

  /** 排下一次主动开口。没有调度器（测试 / 没接 core）就安静跳过，等下一轮结束再排。 */
  function reschedule(key, schedule, afterMs) {
    try {
      schedule?.set?.({ key, afterMs: Math.max(1000, Math.round(afterMs)), tag: 'proactive' });
    } catch {
      // 排不上就靠 onAfterSend 下次补，不该在这里抛。
    }
  }

  // 「这段安静期已经提示过」要等这一轮**真的发出东西**才能算数。
  // 以前在 onBeforeAsk 里就把 lastHintAt 写死了 —— 那一轮要是失败（会话被删、连不上 dsh），
  // 提示资格被白白吃掉，下一轮明明隔了很久也不会再给 hint。先记在内存里，成功才落盘。
  const hintPending = new Map();

  function passiveHint(key, quietMs) {
    const last = entry(key).lastSeen;
    // 绝对时间打头、相对间隔跟在后面：前者决定「该不该这么热络」，后者决定「隔了多久」。
    // 两个不等价，缺一个它就得瞎猜。从没聊过时 quietMs 是 null —— 那就只给时间。
    const stamp = quietMs === null
      ? `${timeLine()}。`
      : `${timeLine()}，距上次对话约 ${formatDuration(quietMs)}。`;
    const head = hintTemplate
      ? hintTemplate
          .replaceAll('{time}', stamp)
          .replaceAll('{minutes}', quietMs === null ? '' : formatDuration(quietMs))
          .replaceAll('{last}', last ?? '')
      : [
          '【桥接·系统提示】以下不是用户说的话，是桥接注入的状态说明，不要当作对话内容回应。',
          stamp,
          last ? `你上一次说的是：\n${last}` : '',
        ]
          .filter(Boolean)
          .join('\n');
    const body = resident ? [head, resident].join('\n') : head;
    // 「接着往下聊」永远最后一句话：越靠后越有效，别让它被上面的材料挤走。
    return `${body}\n现在有一条新消息进来，接着往下聊即可。`;
  }

  /**
   * 主动轮的提示。它不是任务书 —— 不写「判断」「应该」，也不写「什么都别调」。
   * 只给事实：现在几点、他安静了多久、没有新消息。剩下的交给她自己。
   */
  function proactiveHint(quietMs) {
    const stamp = quietMs
      ? `${timeLine()}，他那边安静了 ${formatDuration(quietMs)}`
      : timeLine();
    if (proactiveTemplate) {
      const body = proactiveTemplate
        .replaceAll('{time}', stamp)
        .replaceAll('{minutes}', quietMs ? formatDuration(quietMs) : '');
      return resident ? `${body}\n${resident}` : body;
    }
    return [
      '【桥接·系统提示】以下不是用户说的话，只是你这边的状况，不要当成他说的话去回应。',
      `${stamp}。没有新消息进来。`,
      resident,
      '没人找你，也没有什么等着你回。这会儿想不想和他说话，你自己拿主意。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  function fireProactive(key, askOnce, schedule) {
    if (typeof askOnce !== 'function') return;
    const st = entry(key);
    const speakAt = Number(st.lastSpeakAt) || 0;
    // 从没有过对话记录（第一次跑）→ 没有参照点，这时候开口就是瞎猜。
    if (!speakAt) return;
    const quietMs = Date.now() - speakAt;

    // 还没到最早那个时点：定时器可能因为重启、或上一次的剩余时间提前到点。
    if (quietMs < proactiveMinMs) {
      reschedule(key, schedule, proactiveMinMs - quietMs);
      return;
    }

    // 刚发起过一次的，最短间隔内不再来 —— 否则一次冷场里它会被反复叫醒。
    const lastPro = Number(st.lastProactiveAt) || 0;
    if (lastPro && Date.now() - lastPro < proactiveMinMs) return;

    // 到点了也只是「有机会」。没掷中就跟没发生一样，安静地排下一次。
    if (Math.random() >= proactiveChance) {
      const wait = randomIdleMs();
      reschedule(key, schedule, wait);
      log(`[wake] ${key} 到点了，但这轮没开口（p=${proactiveChance}），约 ${formatDuration(wait)} 后再抽`);
      return;
    }

    const r = askOnce({ key, prompt: proactiveHint(quietMs) });
    log(`[wake] ${key} 想开口：${r?.ok ? '已发起' : `放弃（${r?.reason ?? '未知'}）`}`);
    if (r?.ok) {
      // 记的是「尝试」不是「说话」：冷场计时（lastSpeakAt）不归这里管，
      // 它静默醒来不该让对方那边的时间线也跟着刷新。
      st.lastProactiveAt = Date.now();
      save(true);
    } else {
      // 忙 / 配额满 / 没有收件人：都得排下一次，否则这条会话再也不会醒了。
      reschedule(key, schedule, randomIdleMs());
    }
  }

  const keys = Object.keys(state).length;
  log(
    `[wake] 策略加载：hintAfterMs=${hintAfterMs} ` +
      `template=${hintTemplate ? JSON.stringify(hintTemplate) : '(内置)'} ` +
      `resident=${resident ? `${resident.length} 字` : '(空)'} ` +
      `proactive=${proactiveEnabled ? `开（安静 ${formatDuration(proactiveMinMs)}–${formatDuration(proactiveMaxMs)} 随机，${proactiveChance} 概率开口）` : '关'} ` +
      `状态文件=${stateFile}（已有 ${keys} 个会话的计时）`,
  );

  return {
    name: 'default',

    /** 热加载：只换参数，不碰任何计时状态 —— 换参数不该让「安静了多久」这个事实归零。 */
    reload(newConfig) {
      readParams(newConfig);
      log(
        `[wake] 参数已热更新：hintAfterMs=${hintAfterMs} ` +
          `template=${hintTemplate ? JSON.stringify(hintTemplate) : '(内置)'} ` +
          `resident=${resident ? `${resident.length} 字` : '(空)'} ` +
          `proactive=${proactiveEnabled ? `开（安静 ${formatDuration(proactiveMinMs)}–${formatDuration(proactiveMaxMs)} 随机，${proactiveChance} 概率开口）` : '关'}`,
      );
    },

    // 私聊全放行。群聊的触发条件（@ / 关键词 / 提问 / 指定人 / 概率）以后加在这里，
    // 返回非空字符串就是放行，返回 null 就是拦下。core 只认返回值。
    shouldWake() {
      return 'default';
    },

    // 有人真的说话了 → 撤掉还没到点的主动定时器。
    // 但**不动 lastSpeakAt**：这一轮还没答完，对话什么时候结束要等它答完才知道。
    // 如果在这里就把时间推到「现在」，那 onBeforeAsk 算出的安静时长永远是 0，
    // 提示就再也出不来了一次 —— 这一点很容易搞反。
    onIncoming({ key, schedule }) {
      schedule.clear({ key, tag: 'proactive' });
    },

    // 一轮结束（含它选择不开口的那轮，也含主动轮）。
    // 只有**真的发出东西**才推 lastSpeakAt —— 沉默轮动了不算聊过。
    onAfterSend({ key, parts, schedule }) {
      const st = entry(key);
      let spoke = false;
      if (Array.isArray(parts) && parts.length) {
        const text = parts.map((p) => String(p?.text ?? '')).filter(Boolean).join('\n');
        if (text) st.lastSeen = text;
        // 只发了一张表情也算开口 —— 对方确实看到了东西。只认文字的话，
        // 「甩个表情就结束」那轮会被当成沉默，冷场计时不动，很反直觉。
        spoke = parts.some((p) => p?.type === 'sticker' || String(p?.text ?? '').trim());
      }
      if (spoke) st.lastSpeakAt = Date.now();
      // 这一轮只要没崩，提示就算送到过 —— 它选择沉默也是收到了，同一段安静期不再重复提。
      // 崩掉的那轮根本走不到这儿，提示资格自然保住，这就是把它放在 after 而不是 before 的原因。
      const used = hintPending.get(key);
      if (used) st.lastHintAt = used;
      hintPending.delete(key);
      save(true);

      // 群聊（茶水间）有自己的未读队列与 k×T 时间线，不挂私聊的定时主动开口。
      if (!proactiveEnabled || /(?:^|:)group:/.test(String(key ?? ''))) return;
      // 从「最后一句」起算，而不是从现在起算：重启前已经安静很久的话，
      // 这里排的就只剩剩余时间，不会又白等一整轮。
      // 目标时点每次重抽 —— 同一个会话不会天天在同一个分钟数上醒。
      const speakAt = Number(st.lastSpeakAt) || 0;
      const target = randomIdleMs();
      const remaining = speakAt ? Math.max(1000, target - (Date.now() - speakAt)) : target;
      schedule.set({ key, afterMs: remaining, tag: 'proactive' });
      log(`[wake] ${key} 本轮结束，约 ${formatDuration(remaining)} 后允许主动开口`);
    },

    // 定时器到点 → 主动开口的唯一入口。hint 不在这里，它由 onBeforeAsk 按时间戳判断。
    onTimer({ key, tag, askOnce, schedule }) {
      if (tag === 'proactive') fireProactive(key, askOnce, schedule);
    },

    // 起轮之前 → 被动轮提示唯一的产地。
    // 判断只用两个时间戳，所以重启不影响：安静了三小时这件事在盘里，不在内存里。
    // 主动轮的正文在发起时就写好了（那一条 prompt 本身就是提示），这里不再加料。
    onBeforeAsk({ key, items }) {
      hintPending.delete(key);
      // 群聊批次由 rooms 的 batchHint（「可以不说话」许可）负责，不注入私聊口吻的「他安静了多久」。
      if (/(?:^|:)group:/.test(String(key ?? ''))) return {};
      if (!items || items.length === 0) return {};
      const st = entry(key);
      const speakAt = Number(st.lastSpeakAt) || 0;
      // 从没聊过 → 没有「隔了多久」可讲，但日期时间照样得给它：
      // 它不知道现在是几点，说话的口气会跟着歪。
      if (!speakAt) {
        hintPending.set(key, Date.now());
        return { hint: passiveHint(key, null) };
      }
      const quietMs = Date.now() - speakAt;
      if (quietMs < hintAfterMs) return {};
      // 同一段安静期只提示一次。有人再开口会把 lastSpeakAt 推后，
      // 提示资格自然恢复。这里还必须拿「真的发出去过」的 lastHintAt 来比。
      if (Number(st.lastHintAt) >= speakAt) return {};
      hintPending.set(key, Date.now());
      return { hint: passiveHint(key, quietMs) };
    },
  };
}
