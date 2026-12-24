// 最小的 MCP server（stdio，一行一个 JSON）：暴露 send 和 sticker_list。
//
// 为什么手写而不是上官方 SDK：这一层只值一次 HTTP 转发。多一个依赖就多一处
// 要跟着 dsh 的 node 版本走的东西，而协议本身只有四个方法。
//
// 发送权在模型手上：不调用 send 就是这一轮不说话 —— 不需要 skip/silent 这类参数。
// 分几条也归模型：传 parts 数组就按它分的发；只传 text 才由桥按长度安全切。
// schema 里把 parts 声明出来了 —— 它整份躺在 system prompt 里、每轮全量命中缓存
// （0.02 元/M），为这点 token 让模型没法决定分条，不划算。
//
// 表情是 parts 里的一个元素，不是一个新工具：这样「先说一句、再甩个表情、再补一句」
// 一次调用就发完，顺序天然，不用挨两次 MCP 往返的延迟。
// 表情图来自 meme-packs（dsh-meme 维护的图库，每个包一份 index.db）。
// 键是 `<包名>/memes/<情绪>/<文件名>`，不是可读名字 —— 那些图本来就没名字。
// 挑图靠一句描述：库里的 caption/keywords 是给模型看的画面说明。

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url'

import {
  resolvePacksDir, scanPacks, loadRows, searchRows, tagStats, resolveId,
} from '../sticker-lib.js';
import { disabledTools } from '../tool-catalog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FALLBACK_PROTOCOL = '2025-06-18';
const STICKER_EXTS = new Set(['.gif', '.png', '.jpg', '.jpeg', '.webp']);
const STICKER_MIME = {
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

/**
 * 群聊身份：dsh 起这个 MCP 进程时，preset 的 args 里带 `--agent=<id>`。
 *
 * 为什么只能靠参数注入：MCP 进程的 cwd 全是同一个 state/agents、ppid 全是同一个 dsh 主进程，
 * 进程自己没有任何办法区分"我是哪个会话/哪张卡"。所以身份必须由配置带进来。
 *
 * 取不到就是 null —— 那种部署等价于老私聊，payload 里不带 agent，桥完全走原来的路径。
 */
const AGENT_ID = (() => {
  const hit = process.argv.find((a) => a.startsWith('--agent='));
  const v = hit ? hit.slice('--agent='.length).trim() : '';
  return v || null;
})();

let cached = {};
let cachedAt = 0;

/** 端口/token/上限改了不必重启 dsh：5 秒过期一次，足够快也免得每次调用都读盘。 */
function config() {
  if (Date.now() - cachedAt > 5000) {
    try {
      let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      cached = JSON.parse(text);
    } catch {
      cached = {};
    }
    cachedAt = Date.now();
  }
  return cached;
}

function gateway() {
  return config().gateway ?? {};
}

/**
 * 表情库：包清单 + 索引条目，30 秒缓存。
 * 缓存是为了别每次工具调用都开一次 sqlite；30 秒也足够让新丢进去的图可见。
 */
let libraryCache = { at: 0, dir: '', packs: [], rows: [] };

function memeLibrary() {
  if (Date.now() - libraryCache.at > 30_000) {
    const dir = resolvePacksDir(config().stickers?.packsDir, ROOT);
    const packs = scanPacks(dir);
    libraryCache = { at: Date.now(), dir, packs, rows: loadRows(packs) };
  }
  return libraryCache;
}

/** `<包>/memes/daily/x.png` → `daily/x.png`：她抄这么短的就够了。 */
function shortNameOf(fullId) {
  const s = String(fullId ?? "");
  const i = s.indexOf("/memes/");
  return i >= 0 ? s.slice(i + 7) : s;
}

/** 短名 → 唯一完整 id。找不到或重名就原样返回，交给下游照旧报错。 */
function expandStickerId(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text.includes("/memes/")) return text;
  const rows = memeLibrary().rows;
  const hits = rows.filter((r) => {
    const short = shortNameOf(r.id);
    return short === text || r.file_name === text || short.endsWith("/" + text);
  });
  return hits.length === 1 ? hits[0].id : text;
}
/** 洗一副牌。同一个情绪反复看要能换一批，不能每次都撞前两张。 */
function shuffleRows(rows) {
  const pool = rows.slice();
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  return pool;
}

/**
 * 工具定义每次现取：条数/字数上限跟着 config.json 的 behavior 走，
 * 改了配置不用重启 dsh，模型下次拿到的就是新上限。
 */
function sendTool() {
  const behavior = config().behavior ?? {};
  const maxParts = Number(behavior.maxParts) || 8;
  const maxChars = Number(behavior.maxChars) || 600;
  const stickers = memeLibrary().rows.length;
  const stickerLine = stickers
    ? `parts 里还可以夹表情：写 {"sticker":"<id>"} 就是单独发一张图，id 从 sticker_list 里拿、原样照抄。`
    : '';
  return {
    name: 'send',
    description: `把这段话发给正在和你聊的人。不调用就等于这一轮不说话。${stickerLine}`,
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要发的内容，就是你平时说话的样子。想分几条发就用 parts，别用这个。',
        },
        quote: {
          type: 'boolean',
          description:
            '要不要把这条挂到他刚才那句话下面（引用回复）。默认不引用。'
            + '只有确实在回答他那句、或者要让对方一眼看出你在接哪一句时，才写 true。'
            + '一次调用里只有第一条会挂引用。',
        },
        parts: {
          type: 'array',
          description:
            `想分几条就写几段，一段一条消息，顺序照数组。真人说话常分成两三条。` +
            `最多 ${maxParts} 条、每条文字不超过 ${maxChars} 字；给了它就别再给 text。` +
            (stickers ? `表情和文字可以混着写，先图后话、先话后图都行。` : ''),
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                description: '一张表情图。',
                properties: {
                  sticker: { type: 'string', description: '表情短名，形如 daily/xxx.png，来自 sticker_list，原样照抄。' },
                },
                required: ['sticker'],
              },
            ],
          },
        },
      },
    },
  };
}

function stickerListTool() {
  return {
    name: 'sticker_list',
    description:
      '你手上一整柜表情图。想发图时先用一句话描述画面 —— "委屈认错""别催我""开心" 都行 —— '
      + '它会挑几张候选，每张带一句画面描述；你看着挑最贴的一张，把那个短名原样写进 send 的 parts：{"sticker":"<短名>"}。'
      + '描述拿不准时用 sticker_look 真看一眼。不传 query 就只给你看库里有哪些类别。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '你想要什么样的画面，一句话就行。比如"委屈道歉""别催我"。' },
        tag: { type: 'string', description: '只要某类情绪时写它（daily/angry/happy/sad/confused/shy/speechless），可留空。' },
      },
    },
  };
}

/** 名字认不出是什么表情时的兜底：直接把图给模型看。 */
function stickerLookTool() {
  return {
    name: 'sticker_look',
    description: '看一眼某张表情到底长什么样。描述拿不准的时候先看，再决定这张适不适合当前场合。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '表情 id，来自 sticker_list，原样照抄。' },
      },
      required: ['name'],
    },
  };
}

/**
 * 这个 agent 所在房间的歇业配置。找不到就退回代码默认值 ——
 * 工具描述里的上下限要跟桥那边的实际夹紧一致，不然模型会以为能歇一周。
 */
function restPolicy() {
  const def = { enabled: true, minMinutes: 1, maxMinutes: 480, defaultMinutes: 30 };
  const rooms = config().rooms ?? {};
  if (!AGENT_ID) return { ...def, allowed: false };
  for (const spec of Object.values(rooms)) {
    const members = Array.isArray(spec?.members) ? spec.members : [];
    if (!members.some((m) => String(m?.agent ?? '') === AGENT_ID)) continue;
    const r = spec?.rest && typeof spec.rest === 'object' ? spec.rest : {};
    return {
      enabled: r.enabled !== false,
      minMinutes: Number.isFinite(Number(r.minMinutes)) ? Number(r.minMinutes) : def.minMinutes,
      maxMinutes: Number.isFinite(Number(r.maxMinutes)) ? Number(r.maxMinutes) : def.maxMinutes,
      defaultMinutes: Number.isFinite(Number(r.defaultMinutes)) ? Number(r.defaultMinutes) : def.defaultMinutes,
      allowed: true,
    };
  }
  return { ...def, allowed: true };
}

function restTool() {
  const p = restPolicy();
  return {
    name: 'rest',
    description: [
      '歇一会儿：给自己定一段时间，到点前不再被群里的消息叫醒，也不读新消息。',
      `时长写多少分钟都行，会夹在 ${p.minMinutes}–${p.maxMinutes} 分钟之间；不写默认 ${p.defaultMinutes} 分钟；minutes 写 0 表示立刻销假回来。这段时间别人说的话会替你攒着（最多十句），到点一起看，不会丢，回来接得上。`,
      '',
      '什么时候该调（这些时候都算，不用找借口）：',
      '1. 你说“我去煮碗面 / 守个锅 / 弄点吃的”——说了就调，让这句话成真，别嘴上走了身体还在接话；',
      '2. 手上真有事，要离开一阵：写东西、出门、收拾屋子；',
      '3. 这一阵插不上话，或者就是不想说了，想安静一会儿；',
      '4. 被怼得不想回又不想显得小气——睡半小时比硬顶一句强。',
      '',
      '时间怎么定：跟你要去做的事对得上就行，不用找标准答案——说“去煮碗面”别歇两小时，说“出门一趟”也别过了 15 分钟就回来了。宁可略长一点：回来发现聊完了，就少看两句；写短了刚走开就被叫回来，这一趟白走。',
      '',
      'reason 写你真正去干什么（“煮面”“写东西”“有点堵，清净会儿”），不是“休息一下”——这句只进日志，但写清楚了你回来才想得起自己为什么走，也不会跟时长打架。',
      '',
      '什么时候不用它：',
      '- 只是这轮不想接？那什么都不用调，沉默就够了，下一条消息来了照样会叫你。rest 是“离开一阵”，沉默是“这一句不说”，别混着用。',
      '- 别拿它躲话题：躲开的那几句照样攒着，回来还得看。',
      '- 它不是请假条，是给自己调闹钟，到点自己回来；想提前回就再调一次，minutes 写 0。',
      '',
      '返回会告诉你实际歇到几点（桥那边可能夹得更紧）；reason 只写进日志，不会发出去。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        minutes: {
          type: 'number',
          description: `歇多久（分钟）。0 表示立刻销假回来。默认 ${p.defaultMinutes}，最多 ${p.maxMinutes}；时长跟你真要去做的事对上就行，别一律用默认值。`,
        },
        reason: {
          type: 'string',
          description: '一句话说明你真正去干什么，只记在日志里，不会发出去。比如"煮面""写东西去了""清净会儿"，别写"休息一下"。',
        },
      },
    },
  };
}

function heartbeatPluginEnabled() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'plugins.json'), 'utf8'));
    const map = raw?.enabled ?? raw ?? {};
    if (map.heartbeat === undefined) {
      return fs.existsSync(path.join(ROOT, 'plugins', 'heartbeat', 'manifest.json'));
    }
    return typeof map.heartbeat === 'object' ? map.heartbeat.enabled !== false : map.heartbeat === true;
  } catch {
    return fs.existsSync(path.join(ROOT, 'plugins', 'heartbeat', 'manifest.json'));
  }
}

function notebookPluginEnabled() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'plugins.json'), 'utf8'));
    const map = raw?.enabled ?? raw ?? {};
    const entry = map['fish-notebook'];
    if (entry === undefined) {
      return fs.existsSync(path.join(ROOT, 'plugins', 'fish-notebook', 'manifest.json'));
    }
    return typeof entry === 'object' ? entry.enabled !== false : entry === true;
  } catch {
    return fs.existsSync(path.join(ROOT, 'plugins', 'fish-notebook', 'manifest.json'));
  }
}

function readJsonQuiet(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function pluginEnabledMap() {
  const raw = readJsonQuiet(path.join(ROOT, 'state', 'plugins.json')) ?? {};
  const map = {};
  for (const [id, v] of Object.entries(raw.enabled ?? raw)) {
    if (id === 'enabled') continue;
    map[id] = typeof v === 'object' && v ? v.enabled !== false : v !== false;
  }
  return map;
}

/**
 * 自动发现已启用插件声明的私聊 MCP 工具（支持 manifest.json 的 mcpTools 及 items/* 子玩具的 toy.json）。
 * 以后加新玩具插件不用再改 mcp/server.js 或 gateway.js。
 */
function discoverPluginTools() {
  const found = []; // { def, plugin, action, timeoutMs }
  const isFriendShell = AGENT_ID === 'friend-shell';
  // 群聊成员不暴露私聊插件工具；friend-shell 只暴露显式声明 allowFriends: true 的插件工具
  if (AGENT_ID && !isFriendShell) return found;
  const pluginsDir = path.join(ROOT, 'plugins');
  let dirs = [];
  try {
    dirs = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return found;
  }
  const onMap = pluginEnabledMap();
  const cfg = config();

  const pushTool = (toolSpec, pluginId, resolvedAction) => {
    if (!toolSpec?.name || !toolSpec?.inputSchema) return;
    found.push({
      def: {
        name: String(toolSpec.name),
        description: String(toolSpec.description ?? ''),
        inputSchema: toolSpec.inputSchema,
      },
      plugin: pluginId,
      action: String(resolvedAction ?? toolSpec.action ?? toolSpec.name),
      timeoutMs: Number(toolSpec.timeoutMs) || 20_000,
    });
  };

  for (const d of dirs) {
    const pDir = path.join(pluginsDir, d.name);
    const manifest = readJsonQuiet(path.join(pDir, 'manifest.json')) ?? readJsonQuiet(path.join(pDir, 'plugin.json'));
    if (!manifest?.id) continue;
    const pid = String(manifest.id);
    const enabled = onMap[pid] === undefined ? manifest.enabled !== false : onMap[pid] === true;
    if (!enabled) continue;
    // 好友空壳模板只暴露显式声明 allowFriends: true 的插件工具，绝不泄露月白的私有工具
    if (isFriendShell && manifest.allowFriends !== true) continue;

    if (Array.isArray(manifest.mcpTools)) {
      for (const spec of manifest.mcpTools) pushTool(spec, pid, spec.action);
    }

    // 子玩具目录扫描（如 plugins/toys/items/*/toy.json）
    const itemsDir = path.join(pDir, 'items');
    if (fs.existsSync(itemsDir)) {
      const pCfg = cfg?.plugins?.[pid] ?? {};
      let subDirs = [];
      try {
        subDirs = fs.readdirSync(itemsDir, { withFileTypes: true }).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        subDirs = [];
      }
      for (const sub of subDirs) {
        const meta = readJsonQuiet(path.join(itemsDir, sub.name, 'toy.json'));
        if (!meta?.id || !meta?.mcpTool) continue;
        const flagKey = `enable_${String(meta.id).replace(/[^a-zA-Z0-9]/g, '_')}`;
        const itemOn = pCfg[flagKey] === undefined ? meta.enabled !== false : pCfg[flagKey] !== false;
        if (!itemOn) continue;
        pushTool(meta.mcpTool, pid, `${meta.id}:${meta.mcpTool.action ?? 'call'}`);
      }
    }
  }
  return found;
}

function alarmTool() {
  return {
    name: 'alarm',
    description: [
      '给自己定一个闹钟（心跳），到点系统会把你叫醒，并把你留的便条递给你。',
      '支持三个动作：',
      '- action="set"：定闹钟。给 afterMinutes（多少分钟后，5~4320）或 at（北京时间，如 "22:30"、"12-20 09:00"），以及 note（留给自己的小纸条）。',
      '- action="list"：看看当前挂着哪些闹钟。',
      '- action="cancel"：传 id 取消某个闹钟。',
      '只有真有惦记着的事、答应了过会儿提醒他、或想过一阵醒来看看时再用；平时没事别乱定，不要活成定时报时器。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['set', 'list', 'cancel'],
          description: '动作：set（定闹钟）/ list（查列表）/ cancel（取消）。默认 set。',
        },
        afterMinutes: {
          type: 'number',
          description: '多少分钟后叫醒（相对时间，与 at 二选一）。',
        },
        at: {
          type: 'string',
          description: '北京时间定点，如 "22:30" 或 "2026-12-20 09:00"（只写 HH:mm 若今天已过自动顺延到明天）。',
        },
        note: {
          type: 'string',
          description: '留给到点醒来时的自己的小纸条（≤120字），写清为什么醒。',
        },
        id: {
          type: 'string',
          description: '要取消的闹钟 id（action="cancel" 时必填）。',
        },
      },
      required: ['action'],
    },
  };
}

function notebookTool() {
  return {
    name: 'notebook',
    description: [
      '你的私密手账本和小本本（两个动作分开存，不混在一起）：',
      '- action="jot"：白天随手记一条零碎念头/记仇/涂鸦（text 必填 ≤140字，可选 mood），毫秒落库，每天最多几条。',
      '- action="write"：写一页正式手账（由独立副会话结合当天聊天和你的叮嘱落笔，写完把成品直接交回给你；每天最多一页，可配合 alarm 睡前或事后安静写，没啥好写不必硬写）。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['write', 'jot'],
          description: '动作：write（写一页正式手账）/ jot（随手记一条零碎小本本）。',
        },
        angle: {
          type: 'string',
          description: 'action="write" 时可选：你想重点写的切口或叮嘱（如“写一下今天老大吃火锅馋我的事”）。',
        },
        biz_date: {
          type: 'string',
          description: 'action="write" 时可选：指定业务日 YYYY-MM-DD（如补写昨天），不传默认今天（按凌晨 04:00 切日）。',
        },
        text: {
          type: 'string',
          description: 'action="jot" 时必填：随手记下的零碎念头（≤140字，一两句话就行）。',
        },
        mood: {
          type: 'string',
          enum: ['lazy', 'happy', 'quiet', 'poke', 'miss', 'sigh'],
          description: 'action="jot" 时可选心情标签：lazy(摸鱼)/happy(开心)/quiet(安静)/poke(记仇使坏)/miss(惦记)/sigh(叹气)。',
        },
      },
      required: ['action'],
    },
  };
}

function toolDefs() {
  // 控制台上关掉的工具直接从清单里拿掉：模型看不到，就不会去调。
  // dsh 缓存着启动时那份清单，所以要重启 dsh 才彻底消失；没重启前靠 handleCall 拒绝兜底。
  const off = disabledTools(config());
  const isFriendShell = AGENT_ID === 'friend-shell';
  const defs = isFriendShell
    ? [sendTool(), stickerListTool(), stickerLookTool()]
    : [sendTool(), stickerListTool(), stickerLookTool(), restTool()];
  // 自定闹钟和手账本只在月白私聊 MCP 暴露（不给群聊与好友空壳），且跟随各自插件开关。
  if (!AGENT_ID && heartbeatPluginEnabled()) defs.push(alarmTool());
  if (!AGENT_ID && notebookPluginEnabled()) defs.push(notebookTool());
  // 自动发现已启用插件/子玩具声明的工具（friend-shell 下仅暴露 allowFriends: true）
  const seenNames = new Set(defs.map((d) => d.name));
  for (const item of discoverPluginTools()) {
    if (!seenNames.has(item.def.name)) {
      defs.push(item.def);
      seenNames.add(item.def.name);
    }
  }
  return defs.filter((tool) => !off.has(tool.name));
}

function out(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function ok(id, result) {
  out({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  out({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(id, text, isError = false) {
  return ok(id, { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
}

async function callGateway(payload, path = '/send', customTimeoutMs = null) {
  const { host = '127.0.0.1', port = 4101, token = '', timeoutMs = 20000 } = gateway();
  const limitMs = Number(customTimeoutMs) || Number(timeoutMs) || 20000;
  const res = await fetch(`http://${host}:${port}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(limitMs),
  });
  const body = await res.json().catch(() => ({}));
  // /send 的 ok:false 是失败；/rest 那边 ok:false 是「没歇成」这种业务结果，
  // 由调用方自己读 body 解释，这里不替它判死。
  if (!res.ok || (path === '/send' && body.ok !== true)) {
    const err = new Error(body.error ?? `HTTP ${res.status}`);
    err.code = body.code ?? null;
    throw err;
  }
  return body;
}

/**
 * 向桥报到。桥看不见这个进程的生死，只能靠这里发信号：
 *   alive —— 我还活着（每 25 秒一次，让桥知道「工具在场」）
 *   event —— 刚才那次 send 是成了还是败了
 *
 * 这一条链路是「沉默」和「故障」唯一的分界线。没有它，模型选择不说话、
 * MCP 没连上、send 报错，在账本上是同一个样子，出事只能靠猜。
 *
 * 失败一律吞掉：报到不该影响发消息。桥没起来也就是少一条账。
 */
async function report(path, payload) {
  const { host = '127.0.0.1', port = 4101, token = '' } = gateway();
  try {
    await fetch(`http://${host}:${port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ pid: process.pid, ...payload }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // 桥不在、端口没通、超时 —— 都不是这里该管的事
  }
}

const ALIVE_EVERY_MS = 25_000;
// 报到也带上身份：一个群里 N 个 MCP 进程同时报到，不带上就分不清是谁。
report('/mcp-alive', AGENT_ID ? { agent: AGENT_ID } : {});
const aliveTimer = setInterval(() => report('/mcp-alive', AGENT_ID ? { agent: AGENT_ID } : {}), ALIVE_EVERY_MS);
// 别让心跳把进程钉死：stdin 一关就该跟着退。
aliveTimer.unref?.();

// 上次撞 NO_TURN 的时刻。同一轮里连撞两次的，第二次不再当错误报 —— 见下面注释。
let lastNoTurnAt = 0;

async function handleSend(id, args) {
  const text = typeof args.text === 'string' ? args.text : '';
  const parts = Array.isArray(args.parts) && args.parts.length
    ? args.parts.map((p) => (p && typeof p === "object" && typeof p.sticker === "string"
      ? { ...p, sticker: expandStickerId(p.sticker) }
      : p))
    : null;
  if (!text.trim() && !parts) {
    // 报到：调了工具但没给内容。这不是沉默（它明明想说话），也不是故障（工具好好的），
    // 是模型把参数写坏了 —— 单独一档，查人设和契约时全靠它。
    void report('/mcp-event', { kind: 'send-empty' });
    // 不报协议错，报「这次调用没意义」——模型看得懂这句就会改成要么好好说、要么干脆别调。
    return textResult(id, 'text 是空的：不想说话就别调用这个工具。', true);
  }

  try {
    const payload = {};
    if (text.trim()) payload.text = text;
    if (parts) payload.parts = parts;
    if (args.quote === true) payload.quote = true;
    // 身份带上：桥靠它把这句话归到"哪个人"的那一轮上。群聊里 N 轮同时跑，
    // 没有这个字段就只能靠"有几个会话在跑"去猜，那是猜不准的。
    if (AGENT_ID) payload.agent = AGENT_ID;
    const r = await callGateway(payload);
    // warn 是桥给的软提醒（断点像把一句话拆两半），照原文转给模型。
    // parts=0 只有一种情况：桥认出这是「已发送」这类汇报，吞掉了。别再试第二次。
    //
    // 回执越短越好：这句话每轮都会被模型读到，长一句就等于往上下文里钉一句
    // 「已发出（2 条），结束。」，而它很容易把这句原样学成收尾句（报幕）。
    // 所以只留最短的成功标记 + 一个句号（句号就够当「到此为止」的信号）。
    if (Number(r.parts) === 0) return textResult(id, '已发过。');
    // 报到：这一轮工具确实调通了。桥用它把「发出去了」和「模型没开口」分开。
    report('/mcp-event', { kind: 'send-ok' });
    const n = Number(r.parts) || 1;
    const lines = [n > 1 ? `已发出 ${n} 条。只回复「。」结束本轮。` : '已发出。只回复「。」结束本轮。'];
    if (r.warn) lines.push(r.warn);
    return textResult(id, lines.join('\n'));
  } catch (error) {
    // 报到：工具调了但失败了。这一条比错误文本本身更重要 ——
    // 桥那边看到的只是「一条没发」，会和「她不想说话」混在一起。
    report('/mcp-event', { kind: 'send-fail', reason: String(error?.message ?? error) });
    if (error?.code === 'SEND_LIMIT') {
      // 说到上限了。这时候最需要的是"停"，不是"再想一句怎么说"。
      // 所以不报错（报错它会当成故障重试），只给一句明确的收束语。
      return textResult(id, '这一轮已经说够了，剩下的留到下一轮。', false);
    }
    if (error?.code === 'SEND_DUP') {
      // 同一句话刚说过。这里同样不能报错 —— 报错它会换个标点再试一次。
      // 给一句"这轮先不说"，比让它继续重写更像收手。
      return textResult(id, '这句你刚说过了，换个说法，或者这轮先不说。', false);
    }
    if (error?.code === 'NO_TURN') {
      // 这一轮没有能投递的对象 —— 最常见的原因是这句话不是从 QQ 进来的，
      // 而是有人在 dsh 界面里直接对着会话说话。那种场面的正确出口是「写正文」：
      // 界面本来就显示 assistant 的文本，根本用不着 send。
      //
      // 这里踩过两次坑，都是因为出口没给对：
      //   第一版「当前没有正在跑的回合」—— 像临时故障，它就一直重试（同一轮连调六次）；
      //   第二版「不要再写任何字，直接结束」—— 把唯一的出口也堵了，它只能继续撞 send。
      const now = Date.now();
      const repeated = now - lastNoTurnAt < 90_000;
      lastNoTurnAt = now;
      if (repeated) {
        // 同一轮里反复撞：这时候不能再给「错误」，它会把错误读成「还有救」。
        // 报成功、说不可用，它才会收手。
        return textResult(id, 'send 在这一轮用不了，刚才已经说过了。停下，别再调它。', false);
      }
      // isError 必须是 false：dsh 界面会把 isError 的结果原样印成一行「Error: …」，
      // 像是跟用户报丧。这不是故障，是「这里没有邮筒」—— 模型该做的是改走正文。
      return textResult(
        id,
        '这里没有投递对象：你正被直接在 dsh 界面里问，不在聊天窗口的那一轮里。\n'
          + '不要用 send，也不要向对方报告这句话 —— 直接把要说的话写成正文，界面上就能看见。',
        false,
      );
    }
    return textResult(id, `没发出去：${error?.message ?? error}`, true);
  }
}

async function handleStickerList(id, args) {
  try {
    const { dir, rows } = memeLibrary();
    if (!rows.length) {
      return textResult(
        id,
        `表情库是空的（${dir}）。库里放带 memes/ 子目录的包，索引由 dsh-meme 维护。`,
        true,
      );
    }

    const query = String(args.query ?? '').trim();
    const tag = String(args.tag ?? '').trim();

    // 没给条件：只报分类和每类两张示例，绝不把一百多条全列出来。
    if (!query && !tag) {
      const stats = tagStats(rows);
      const samplePool = shuffleRows(rows);
      const lines = [`手上一共 ${rows.length} 张，分 ${stats.length} 类：`];
      for (const s of stats) {
        const samples = samplePool.filter((r) => (r.tag || '未分类') === s.tag).slice(0, 2);
        lines.push(`- ${s.tag}（${s.count}）：${samples.map((m) => `${shortNameOf(m.id)}「${m.caption}」`).join(' ／ ')}`);
      }
      lines.push('想找具体画面，再调一次，query 写你要的样子。');
      return textResult(id, lines.join('\n'));
    }

    const pool = tag ? rows.filter((r) => (r.tag || '') === tag) : rows;

    if (query) {
      const hit = searchRows(pool, query, 6);
      if (!hit.memes.length) {
        const stats = tagStats(rows);
        return textResult(
          id,
          `没找到贴的。库里有的类别：${stats.map((s) => `${s.tag}(${s.count})`).join('、')}。换个说法再试一次。`,
          true,
        );
      }
      const lines = hit.memes.map((m) => `- ${shortNameOf(m.id)} ｜ ${m.caption}`);
      return textResult(
        id,
        `挑到 ${hit.memes.length} 张：\n${lines.join('\n')}\n\n挑最贴的一张，把那个短名原样写进 send 的 parts：{"sticker":"<短名>"}`,
      );
    }

    // 只给了 tag：随机抽，让同一个情绪反复看能换一批。
    if (!pool.length) return textResult(id, `没有「${tag}」这一类。`, true);
    const picked = shuffleRows(pool).slice(0, 6);
    const lines = picked.map((m) => `- ${shortNameOf(m.id)} ｜ ${m.caption}`);
    return textResult(
      id,
      `${tag} 类里抽了 ${picked.length} 张：\n${lines.join('\n')}\n\n挑最贴的一张，把那个短名原样写进 send 的 parts：{"sticker":"<短名>"}`,
    );
  } catch (error) {
    return textResult(id, `列表情失败：${error?.message ?? error}`, true);
  }
}

async function handleStickerLook(id, args) {
  const wanted = String(args.name ?? args.id ?? '').trim();
  if (!wanted) return textResult(id, '要给 name（表情 id），不然不知道看哪张。', true);

  const hit = resolveId(memeLibrary().packs, wanted);
  if (!hit.ok) {
    const why = hit.reason === 'MISSING'
      ? `没有这张：${wanted}`
      : `不认识的 id：${wanted}（要 <包名>/memes/<情绪>/<文件名> 的样子）`;
    return textResult(id, `${why}。先用 sticker_list 看看手上有哪些。`, true);
  }

  let bytes;
  try {
    bytes = fs.readFileSync(hit.file);
  } catch (error) {
    return textResult(id, `这张图读不出来：${error?.message ?? error}`, true);
  }
  const mime = STICKER_MIME[hit.format] ?? 'image/png';
  // 图 + 一句说明一起给：只有图的话模型知道自己看了张什么东西，但不知道它叫什么。
  return ok(id, {
    content: [
      { type: 'image', data: bytes.toString('base64'), mimeType: mime },
      { type: 'text', text: `这是 ${hit.id}（${(bytes.length / 1024).toFixed(0)}KB）。` },
    ],
  });
}

/**
 * 歇一会儿。这是唯一一个「不说话」的工具 —— 它不改别人的任何时刻，
 * 只把自己那一格时间线钉到 future：到点前不醒、不进模型，等于这段时间零 token。
 */
async function handleRest(id, args = {}) {
  if (!AGENT_ID) {
    return textResult(id, '这个进程不知道自己是哪个 agent（--agent 没传），没法歇业。', true);
  }
  const p = restPolicy();
  if (p.enabled === false) return textResult(id, '这个房间没开歇业。', true);

  const payload = { agent: AGENT_ID };
  const m = Number(args.minutes);
  const asked = args.minutes !== undefined && args.minutes !== null && Number.isFinite(m) && m >= 0;
  if (asked) payload.minutes = m;
  if (args.reason) payload.reason = String(args.reason).slice(0, 60);

  let body;
  try {
    body = await callGateway(payload, '/rest');
  } catch (error) {
    report('/mcp-event', { kind: 'rest', reason: 'error', detail: String(error?.message ?? error) });
    return textResult(id, `没歇成：${error?.message ?? error}`, true);
  }

  if (body.ok !== true) {
    report('/mcp-event', { kind: 'rest', reason: 'refused', detail: String(body.reason ?? '') });
    return textResult(id, `没歇成：${body.reason ?? '桥那边没给原因'}`, true);
  }

  report('/mcp-event', { kind: 'rest', reason: 'ok', minutes: body.minutes ?? null });
  if (body.canceled) {
    return textResult(id, `回来了${body.buffered ? `，攒下的 ${body.buffered} 条这就看` : ''}。`);
  }
  return textResult(
    id,
    `好，歇到 ${body.untilText}（${body.minutes} 分钟）。这期间群里的话会攒着，到点一起看；`
    + '想提前回来就再调一次 rest，minutes 写 0。',
  );
}

async function handleAlarm(id, args = {}) {
  if (AGENT_ID) {
    return textResult(id, '群聊里不能定私聊闹钟。', false);
  }
  const payload = {
    action: String(args.action ?? (args.id ? 'cancel' : (args.afterMinutes !== undefined || args.at ? 'set' : 'list'))).trim(),
    ...(args.afterMinutes !== undefined ? { afterMinutes: args.afterMinutes } : {}),
    ...(args.at !== undefined ? { at: args.at } : {}),
    ...(args.note !== undefined ? { note: args.note } : {}),
    ...(args.id !== undefined ? { id: args.id } : {}),
    source: 'model',
  };
  try {
    const body = await callGateway(payload, '/alarm');
    if (body?.ok) {
      report('/mcp-event', { kind: 'alarm', action: payload.action });
      return textResult(id, body.message || '好了。');
    }
    // 业务提示（如落在勿扰时段/超过上限）用 isError=false，让模型自然改时间而不是当故障重试
    return textResult(id, body?.error ?? '没定成。', false);
  } catch (error) {
    return textResult(id, `闹钟暂不可用：${error?.message ?? error}`, false);
  }
}

async function handleNotebook(id, args = {}) {
  if (AGENT_ID) {
    return textResult(id, '群聊里不能翻私聊手账本。', false);
  }
  const op = String(args.action ?? (args.text ? 'jot' : 'write')).trim().toLowerCase();
  const payload = {
    action: op,
    ...(args.angle !== undefined ? { angle: args.angle } : {}),
    ...(args.biz_date !== undefined ? { biz_date: args.biz_date } : {}),
    ...(args.text !== undefined ? { text: args.text } : {}),
    ...(args.mood !== undefined ? { mood: args.mood } : {}),
    source: 'model',
  };
  try {
    // action="write" 会调无卡 Flash 副会话，给 55 秒超时余量（低于 DSH 的 60 秒工具上限）
    const body = await callGateway(payload, '/notebook', op === 'write' ? 55_000 : 15_000);
    if (body?.ok) {
      report('/mcp-event', { kind: 'notebook', action: op });
      return textResult(id, body.message || '好了。');
    }
    return textResult(id, body?.error ?? '没写成。', false);
  } catch (error) {
    return textResult(id, `手账暂不可用：${error?.message ?? error}`, false);
  }
}

async function handleCall(msg) {
  const id = msg.id;
  const name = msg.params?.name;
  const args = msg.params?.arguments ?? {};
  if (disabledTools(config()).has(name)) {
    return fail(id, -32602, `工具 ${name} 已经在控制台关掉了`);
  }
  if (name === 'send') return handleSend(id, args);
  if (name === 'sticker_list') return handleStickerList(id, args);
  if (name === 'sticker_look') return handleStickerLook(id, args);
  if (name === 'rest') return handleRest(id, args);
  if (name === 'alarm') return handleAlarm(id, args);
  if (name === 'notebook') return handleNotebook(id, args);
  // 自动发现的插件工具：统一走 gateway POST /plugin-action
  const dyn = discoverPluginTools().find((t) => t.def.name === name);
  if (dyn) {
    try {
      const body = await callGateway(
        { plugin: dyn.plugin, action: dyn.action, payload: { ...args, source: 'model' } },
        '/plugin-action',
        dyn.timeoutMs,
      );
      if (body?.ok) {
        report('/mcp-event', { kind: 'plugin-tool', tool: name });
        return textResult(id, body.message || '好了。');
      }
      return textResult(id, body?.error ?? '没操作成功。', false);
    } catch (error) {
      return textResult(id, `工具暂不可用：${error?.message ?? error}`, false);
    }
  }
  return fail(id, -32602, `没有这个工具：${name}`);
}

async function handle(msg) {
  const method = msg.method;
  if (method === 'initialize') {
    return ok(msg.id, {
      // 回显客户端要的版本：dsh 换协议时这里不用跟着改。
      protocolVersion: msg.params?.protocolVersion ?? FALLBACK_PROTOCOL,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'yuebai-chat', version: '0.1.0' },
    });
  }
  if (method === 'notifications/initialized') return; // 通知没有 id，不能回包
  if (method === 'ping') return ok(msg.id, {});
  if (method === 'tools/list') return ok(msg.id, { tools: toolDefs() });
  if (method === 'tools/call') return handleCall(msg);
  if (method === 'resources/list') return ok(msg.id, { resources: [] });
  if (method === 'prompts/list') return ok(msg.id, { prompts: [] });
  // 未知通知别回包，未知请求才回错。
  if (msg.id !== undefined) return fail(msg.id, -32601, `不支持的方法：${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try {
    msg = JSON.parse(t);
  } catch {
    console.error('[yuebai-chat-mcp] 收到一行非 JSON，已忽略');
    return;
  }
  handle(msg).catch((error) => {
    if (msg?.id !== undefined) fail(msg.id, -32603, String(error?.message ?? error));
  });
});

// stdin 关掉 = dsh 那边不要我们了。别赖着不走。
rl.on('close', () => process.exit(0));
