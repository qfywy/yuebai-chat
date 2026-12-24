// OneBot v11 adapter：接 SnowLuma（或任何兼容 OneBot v11 的实现）。
//
// 三个必须知道的坑，都写在 SnowLuma 自己的代码里：
//   1. HTTP 和 WebSocket 是**两个不同的 token**（onebot_<QQ>.json 的 httpServers / wsServers 各一份）。
//      只配一个，另一个就会 401 —— 旧桥当初为此专门写过自发现模块。
//   2. WS 鉴权两种都收：`Authorization: Bearer` 或 `?access_token=`。Node 内置 WebSocket
//      不能改 header，所以这里走查询参数。
//   3. SnowLuma 的 WS 是**广播给所有连接**。所以本 adapter 可以和旧桥同时挂在一个 3001 上，
//      两边都会收到同一帧 —— 这正是影子模式需要的，也意味着去重必须开着。

import fs from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 表情紧跟上一句时留的极小间隔。表情不是「打」出来的，等打字节奏就不像人了。 */
const STICKER_GAP_MS = 60;

/**
 * 分条间隔支持两种写法：固定数字，或 [最小, 最大] 随机区间。
 *
 * 为什么要有区间：固定 400ms 意味着三条连着以 400、800ms 出来，像机关枪。
 * 真人打字间隔是散的 —— 大部分一两秒，偶尔停一下。AstrBot 默认也是 1.5~3.5 秒随机。
 * 区间用均匀分布而不是对数分布：对数更接近真人，但调参时看不出「实际平均多少」，
 * 而这一层的目标只是「别像机关枪」，均匀已经够了。
 */
export function parseDelayRange(raw, fallback) {
  if (Array.isArray(raw) && raw.length >= 2) {
    const lo = Number(raw[0]);
    const hi = Number(raw[1]);
    // 逆序或负数都当配错，退回 fallback —— 不能让一个笔误变成「间隔 -2000ms」。
    if (Number.isFinite(lo) && Number.isFinite(hi) && lo >= 0 && hi >= lo) return [lo, hi];
  }
  const fixed = Number(raw);
  if (Number.isFinite(fixed) && fixed >= 0) return [fixed, fixed];
  return [fallback, fallback];
}

/** 从区间里取一个值。固定值（上下限相同）时不摇骰子，省一次随机调用。 */
function pickGap([lo, hi]) {
  return lo === hi ? lo : lo + Math.random() * (hi - lo);
}

/** 一条消息最多带几张图。超过就只留占位文字 —— 一口气十张图的 token 是灾难。 */
const MAX_MEDIA_COUNT = 4;
/** 单条消息里图片总字节上限。QQ 原图经常 3~5MB，再大就不值得为它烧上下文。 */
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
/** 单张图像素上限，挡住「图片炸弹」把解码拖死。 */
const MAX_MEDIA_PIXELS = 40_000_000;

function looksLikeImage(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  const head6 = buf.toString('ascii', 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) return true; // RIFF…WEBP
  return false;
}

function mimeOf(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  const head6 = buf.toString('ascii', 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}

/** PNG/JPEG/GIF 的宽高，够用来挡超大幅面；WebP 解析不出来就放过。 */
function dimensionsOf(buf) {
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    const head6 = buf.toString('ascii', 0, 6);
    if (head6 === 'GIF87a' || head6 === 'GIF89a') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        const len = buf.readUInt16BE(offset + 2);
        if (len < 2) return null;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        offset += 2 + len;
      }
    }
  } catch { /* 解析失败就当不知道尺寸 */ }
  return null;
}

/**
 * OneBot 的 file 字段只该是网关缓存里的一个文件名。放行路径、盘符、协议前缀
 * 就等于让一条 QQ 消息指定本机任意文件或内网地址去读 —— 这是 SSRF 和任意文件读取。
 */
function isSafeFileRef(file) {
  const s = String(file ?? '').trim();
  if (!s || s.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/[\\/]/.test(s)) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  if (/^(file|https?|base64|data):/i.test(s)) return false;
  if (s.includes('..')) return false;
  return /^[\w.+=@-]+$/.test(s);
}


/** 表情文件的 MIME。OneBot 只认扩展名，但 base64 段里带对 mime 更保险。 */
const STICKER_MIME = {
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

export default function createOneBot11Adapter(config = {}, ctx = {}) {
  const log = ctx.log ?? console.log;
  const wsUrl = String(config.wsUrl ?? 'ws://127.0.0.1:3001');
  const httpUrl = String(config.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  // 兼容只配了一个 accessToken 的旧写法：两个都回落到它。
  const wsToken = String(config.wsToken ?? config.accessToken ?? '');
  const httpToken = String(config.httpToken ?? config.accessToken ?? '');
  const selfId = String(config.selfId ?? '');
  const dryRun = config.dryRun !== false; // 默认 dryRun：没明确说要发，就不发
  // 群聊默认不接。policy 是"全放行"时如果 group 也开着，群里每句话都会触发一次回复 —— 会刷屏。
  // 要做群聊时把它打开，同时配 policies/group-wake.js，两件事必须一起做。
  const enableGroup = config.enableGroup === true;
  const privateDelayRange = parseDelayRange(config.privateDelayMs, 400);
  const groupDelayRange = parseDelayRange(config.groupDelayMs, 700);
  const httpTimeoutMs = Number(config.httpTimeoutMs ?? 10000);
  // 心跳看门狗：连续 2 倍心跳间隔收不到任何帧，就主动重建连接。
  // 为什么需要它：Node 内置 WebSocket 在连接"僵住"（TCP 还在、对端不再推帧）时
  // 既不派 error 也不派 close，重连永远不会被触发 —— 现象是"日志一片安静，但她不理人"。
  let heartbeatIntervalMs = Number(config.heartbeatIntervalMs ?? 30000);
  const heartbeatWatchdog = config.heartbeatWatchdog !== false;
  const verboseHeartbeat = config.verboseHeartbeat === true; // 常规心跳日志默认关：一天 2800 行没人看

  let ws = null;
  let handler = null;
  let stopped = false;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let lastActivityAt = 0;
  let retryMs = 1000;

  // 连接状态单独记一份，供 health() 对外报。
  // 为什么不能只看 ws.readyState：Node 内置 WebSocket 僵死时 readyState 仍是 OPEN，
  // 那份「看起来连着」正是「日志一片安静但她不理人」的来源。所以状态由我们自己维护。
  let linkState = 'idle'; // idle | connecting | connected | reconnecting | stopped
  let linkStateSince = Date.now();
  let linkStateWhy = '';
  let retries = 0;

  function setLink(next, why = '') {
    if (linkState === next && linkStateWhy === why) return;
    linkState = next;
    linkStateSince = Date.now();
    linkStateWhy = why;
    if (next === 'connected') retries = 0;
  }

  /** 心跳间隔一律钳制：对端给的值不能全信 —— 太小会误杀好连接，太大等于没看门。 */
  function clampHeartbeatMs(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 30000;
    return Math.min(Math.max(n, 5000), 600000);
  }

  function withToken(url, token) {
    if (!token) return url;
    const u = new URL(url);
    u.searchParams.set('access_token', token);
    return u.toString();
  }

  /** 消息段数组 → 纯文本。非文本段保留占位，避免它们被静默吞掉。 */
  function textOf(segments) {
    let text = '';
    let imgN = 0;
    let stkN = 0;
    for (const seg of segments ?? []) {
      switch (seg?.type) {
        case 'text': text += seg.data?.text ?? ''; break;
        case 'at': text += `@${seg.data?.qq ?? ''}`; break;
        case 'face': text += '[表情]'; break;
        // 图片和表情编号，好让模型把「正文里提到的那张」和后面真塞给它的图对上。
        // 不编号的话三条 [图片] 排在一起，它根本分不清说的是哪一张。
        case 'image': {
          const subType = String(seg.data?.sub_type ?? seg.data?.subType ?? '');
          if (subType === '1') { stkN += 1; text += `[表情${stkN}]`; }
          else { imgN += 1; text += `[图片${imgN}]`; }
          break;
        }
        case 'mface': stkN += 1; text += `[表情${stkN}]`; break;
        case 'record': text += '[语音]'; break;
        case 'video': text += '[视频]'; break;
        case 'reply': break; // 引用不并进正文，交给 meta
        default: text += `[${seg?.type ?? '未知'}]`;
      }
    }
    return text.trim();
  }

  function quoteOf(segments) {
    for (const seg of segments ?? []) {
      if (seg?.type === 'reply') return String(seg.data?.id ?? '') || null;
    }
    return null;
  }

  /**
   * 从消息段里挑出能下载的图片/表情。只留定位信息，**不在收消息时下载** ——
   * 下载要走网络，会卡住 WS 的帧处理；等真正起轮时再取，失败的代价也只是这一轮少一张图。
   *
   * image 段带 sub_type=1 的其实是表情包；mface 段是市场表情（老实现，现在少见）。
   */
  function mediaOf(segments) {
    const out = [];
    for (const seg of segments ?? []) {
      if (!seg || typeof seg !== 'object') continue;
      const d = seg.data ?? {};
      if (seg.type !== 'image' && seg.type !== 'mface') continue;
      const subType = String(d.sub_type ?? d.subType ?? '');
      out.push({
        kind: seg.type === 'mface' || subType === '1' ? 'sticker' : 'image',
        url: String(d.url ?? ''),
        file: String(d.file ?? ''),
        summary: String(d.summary ?? '').slice(0, 40),
      });
    }
    return out;
  }

  function toIncoming(frame) {
    const kind = frame.message_type === 'group' ? 'group' : 'private';
    const id = kind === 'group' ? frame.group_id : frame.user_id;
    // @ 必须从消息段取，不能在文本里 grep "@qq" —— 用户真的打出这串字会假触发。
    const ats = (frame.message ?? [])
      .filter((seg) => seg?.type === 'at')
      .map((seg) => String(seg.data?.qq ?? ''));
    return {
      platform: 'onebot11',
      conversation: { kind, id: String(id) },
      sender: {
        id: String(frame.user_id ?? ''),
        name: frame.sender?.card || frame.sender?.nickname || null,
      },
      text: textOf(frame.message),
      media: mediaOf(frame.message),
      messageId: frame.message_id != null ? String(frame.message_id) : null,
      raw: {
        message_id: frame.message_id ?? null,
        time: frame.time ?? null,
        quote: quoteOf(frame.message),
        self_id: frame.self_id ?? null,
        ats,
        atSelf: selfId ? ats.includes(selfId) : false,
      },
      at: Date.now(),
    };
  }

  function onFrame(data) {
    lastActivityAt = Date.now(); // 收到任何字节都算链路活着，哪怕解析失败
    let frame;
    try {
      frame = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      log('[onebot11] 收到无法解析的帧，已忽略');
      return;
    }
    if (!frame || typeof frame !== 'object') return;

    // 只看消息。心跳 / 通知 / 请求一律跳过，但要留一句日志方便确认连接是活的。
    if (frame.post_type !== 'message') {
      if (frame.post_type === 'meta_event') {
        // 对端会在 heartbeat 帧里带上它自己的推送间隔，比配置里的默认值更准。
        if (frame.meta_event_type === 'heartbeat' && Number(frame.interval) > 0) {
          const next = Number(frame.interval);
          if (next !== heartbeatIntervalMs) {
            heartbeatIntervalMs = next;
            log(`[onebot11] 对端心跳间隔 ${clampHeartbeatMs(next)}ms → 看门狗阈值 ${clampHeartbeatMs(next) * 2}ms`);
          }
        }
        // 常规心跳默认不打：每 30 秒一条，跑一天就是 2800 行。
        // 链路是否还活着交给看门狗判定，真断了它会喊。
        if (verboseHeartbeat) log(`[onebot11] 心跳 ${frame.meta_event_type ?? ''}`);
      }
      return;
    }
    if (selfId && String(frame.user_id ?? '') === selfId) return; // 自己的消息不进来
    if (!Array.isArray(frame.message)) return;                     // 只认 array 格式
    const incoming = toIncoming(frame);
    if (!incoming.text) {
      log(`[onebot11] 丢弃一条没有文字的消息（${incoming.conversation.kind}:${incoming.conversation.id}）`);
      return;
    }
    log(`[onebot11] ← ${incoming.conversation.kind}:${incoming.conversation.id}（${incoming.text.length} 字）`);
    handler?.(incoming);
  }

  function connect() {
    if (stopped) return;
    setLink('connecting');
    const url = withToken(wsUrl, wsToken);
    const socket = new WebSocket(url);
    ws = socket; // 立刻登记，stop() 才能把正在握手的连接也关掉

    // 一个 socket 只能排一次重连：Node 22 内置 WebSocket 连接失败时**只派 error、不派 close**，
    // 而正常断开是派 close。两个都挂，靠 scheduling 标志去重，否则会同时排两条重连。
    let scheduling = false;
    const scheduleReconnect = (why) => {
      if (stopped || scheduling) return;
      scheduling = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (ws === socket) ws = null;
      retries += 1;
      setLink('reconnecting', why);
      log(`[onebot11] 连接中断（${why}），${retryMs}ms 后重连`);
      reconnectTimer = setTimeout(() => {
        retryMs = Math.min(retryMs * 2, 30000);
        connect();
      }, retryMs);
    };

    // 看门狗：正常时每 30 秒会收到一条 meta_event 心跳，所以"2 倍间隔毫无帧"只能是链路僵死。
    // 主动 close 是把主动权拿回自己手上，而不是等一个永远不会来的 close 事件。
    const armWatchdog = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (!heartbeatWatchdog) return;
      // 固定 5 秒醒一次，阈值每次重新算 —— 这样对端后来改了心跳间隔也能立刻生效。
      heartbeatTimer = setInterval(() => {
        if (stopped || ws !== socket) return;
        const deadline = clampHeartbeatMs(heartbeatIntervalMs) * 2;
        const idle = Date.now() - lastActivityAt;
        if (idle < deadline) return;
        log(`[onebot11] 心跳超时：${idle}ms 未收到任何帧（阈值 ${deadline}ms），主动重建`);
        try { socket.close(); } catch {}
        scheduleReconnect(`心跳超时 ${idle}ms`);
      }, 5000);
      heartbeatTimer.unref?.();
    };

    socket.addEventListener('open', () => {
      retryMs = 1000;
      lastActivityAt = Date.now(); // 从握手成功那一刻起算，不等第一帧
      setLink('connected');
      armWatchdog();
      log(`[onebot11] WS 已连接 ${wsUrl}${wsToken ? '（带 token）' : '（无 token）'}，心跳看门狗 ${clampHeartbeatMs(heartbeatIntervalMs) * 2}ms`);
    });
    socket.addEventListener('message', (ev) => onFrame(ev.data));
    socket.addEventListener('error', (ev) => {
      // 401 / 端口没开 / 路径不对，内置实现都只给这一句，不带细节。
      scheduleReconnect(`error: ${ev?.message || '握手失败'}${wsToken ? '（若持续失败请确认 wsToken 是否用对了 WS 那一份）' : ''}`);
    });
    socket.addEventListener('close', (ev) => scheduleReconnect(`close code=${ev.code ?? '?'} ${ev.reason || ''}`.trim()));
  }

  /** 校验一张图：格式、像素。不通过就当作没拿到。 */
  function acceptMedia(buf) {
    if (!buf || !buf.length) return null;
    if (!looksLikeImage(buf)) return null;
    const dims = dimensionsOf(buf);
    if (dims && dims.width * dims.height > MAX_MEDIA_PIXELS) {
      log(`[onebot11] 图片像素超限，已跳过（${dims.width}×${dims.height}）`);
      return null;
    }
    return { buffer: buf, mime: mimeOf(buf) };
  }

  async function fetchOneMedia(media) {
    const url = String(media?.url ?? '');
    if (/^https?:\/\//i.test(url)) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(httpTimeoutMs) });
        if (res.ok) {
          const accepted = acceptMedia(Buffer.from(await res.arrayBuffer()));
          if (accepted) return accepted;
        }
      } catch (error) {
        log(`[onebot11] 图片地址取不到：${error?.message ?? error}`);
      }
    }

    // 网关缓存。file 必须是安全的缓存文件名，否则等于让一条消息指定本机任意路径去读。
    if (isSafeFileRef(media?.file)) {
      try {
        const res = await fetch(`${httpUrl}/get_image`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {}),
          },
          body: JSON.stringify({ file: String(media.file) }),
          signal: AbortSignal.timeout(httpTimeoutMs),
        });
        const payload = await res.json().catch(() => null);
        const raw = payload?.data?.file ?? payload?.data?.base64 ?? payload?.file ?? '';
        const b64 = String(raw).replace(/^base64:\/\//i, '');
        if (b64) {
          const accepted = acceptMedia(Buffer.from(b64, 'base64'));
          if (accepted) return accepted;
        }
      } catch (error) {
        log(`[onebot11] get_image 也取不到：${error?.message ?? error}`);
      }
    }
    return null;
  }

  async function sendOne(conversation, part, quoteId = null) {
    const isGroup = conversation.kind === 'group';
    const action = isGroup ? 'send_group_msg' : 'send_private_msg';

    let segments;
    if (part?.type === 'sticker') {
      // 表情走 image 段。用 base64 而不是 file:// —— SnowLuma 那边看不到本机的
      // 任意路径，而 base64 是 OneBot 规范里唯一一处不依赖文件系统可见性的写法。
      const bytes = fs.readFileSync(part.file);
      const mime = STICKER_MIME[part.format] ?? 'image/png';
      segments = [{ type: 'image', data: { file: `base64://${bytes.toString('base64')}` } }];
      log(`[onebot11] 发表情 ${part.name}（${(bytes.length / 1024).toFixed(0)}KB ${mime}）`);
    } else {
      const text = String(part?.text ?? '');
      if (!text.trim()) return null;
      segments = [{ type: 'text', data: { text } }];
    }

    // 引用段必须排在最前：它描述的是「这条消息在回复哪一条」。
    // 排到文字后面就成了第二个消息段，QQ 只认第一个 reply，引用不会出现。
    // 只挂在第一条上（由 send 保证）—— 第二、三条各自再挂，就变成三条分别引用三条旧消息。
    if (quoteId) segments = [{ type: 'reply', data: { id: String(quoteId) } }, ...segments];

    const body = isGroup
      ? { group_id: Number(conversation.id), message: segments, auto_escape: false }
      : { user_id: Number(conversation.id), message: segments, auto_escape: false };

    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(httpTimeoutMs),
    });

    const payload = await res.json().catch(() => null);
    if (!res.ok || payload?.status !== 'ok' || payload?.retcode !== 0) {
      throw new Error(
        `${action} 失败：HTTP ${res.status}，retcode=${payload?.retcode ?? '?'}，wording=${payload?.wording ?? payload?.message ?? '无'}`,
      );
    }
    return payload?.data?.message_id ?? null;
  }

  return {
    name: 'onebot11',
    capabilities: { private: true, group: enableGroup, image: true, voice: false, file: false },
    dryRun,

    async start(onMessage) {
      handler = onMessage;
      connect();
    },

    /**
     * 把 mediaOf 留下的定位信息变成真图，交给 bus 拼进 prompt。
     * 返回 [{kind, mimeType, base64, name}]；取不到的直接跳过 —— 少一张图好过整轮失败。
     *
     * 两条路，顺序有讲究：先试 URL（QQ CDN，绝大多数消息都带），再试网关的 get_image。
     * 反过来会把每条消息都多等一次缓存查询，而市场表情在网关缓存里本来就不存在。
     */
    async resolveMedia(mediaList) {
      const picked = (mediaList ?? []).slice(0, MAX_MEDIA_COUNT);
      const out = [];
      let total = 0;
      for (const m of picked) {
        const got = await fetchOneMedia(m);
        if (!got) {
          log(`[onebot11] 这张${m?.kind === 'sticker' ? '表情' : '图片'}取不到，这一轮就不带了`);
          continue;
        }
        if (total + got.buffer.length > MAX_MEDIA_BYTES) {
          log(`[onebot11] 图片总大小超上限，后面的不带了（已 ${Math.round(total / 1024)}KB）`);
          break;
        }
        total += got.buffer.length;
        const ext = (got.mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
        out.push({
          kind: m?.kind === 'sticker' ? 'sticker' : 'image',
          mimeType: got.mime,
          base64: got.buffer.toString('base64'),
          name: `${m?.kind === 'sticker' ? 'sticker' : 'image'}-${out.length + 1}.${ext}`,
        });
      }
      return out;
    },

    /**
     * 按 messageId 取回一条消息的正文。
     *
     * 用途只有一个：对方「引用某条旧消息」来提问时，让模型知道被引的是哪一句。
     * 正文里只会有他自己的话，引用的内容不在其中 —— 不补这一步，模型就是在瞎猜。
     *
     * 取不到就返回 null，由 core 决定跳过：引用只是补充信息，不该让整轮失败。
     * 注意 get_msg 可能命中本地缓存，内容本身仍然可信；它不用于「确认送达」那种判定。
     */
    async getMsg(messageId) {
      if (!messageId) return null;
      try {
        // message_id 在 OneBot 规范里是整数；安全范围内转成数字，超了就原样传字符串。
        const mid = Number.isSafeInteger(Number(messageId)) ? Number(messageId) : String(messageId);
        const res = await fetch(`${httpUrl}/get_msg`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {}),
          },
          body: JSON.stringify({ message_id: mid }),
          signal: AbortSignal.timeout(httpTimeoutMs),
        });
        const payload = await res.json().catch(() => null);
        if (!res.ok || payload?.status !== 'ok' || payload?.retcode !== 0) return null;
        const data = payload?.data;
        if (!data) return null;
        const segments = Array.isArray(data.message) ? data.message : [];
        const text = (textOf(segments) || String(data.raw_message ?? '')).trim();
        if (!text) return null;
        const name = data.sender?.card || data.sender?.nickname || '';
        return { messageId: String(data.message_id ?? messageId), text, name: String(name) };
      } catch (error) {
        log(`[onebot11] 取引用消息 ${messageId} 失败：${error?.message ?? error}`);
        return null;
      }
    },

    async send(outgoing) {
      const conversation = outgoing?.conversation;
      const parts = outgoing?.parts ?? [];
      if (!conversation?.kind || conversation?.id == null) throw new Error('onebot11.send: 缺少 conversation');
      const where = `${conversation.kind}:${conversation.id}`;

      // 引用哪一条由 core 定（入站消息的 message_id），模型只表达「要引用」。
      // 拿不到 id 就不挂 —— 挂一个空 id 会让整条消息发不出去。
      const quoteId = outgoing?.meta?.quote === true ? (outgoing.meta.replyTo ?? null) : null;

      if (dryRun) {
        if (quoteId) log(`[onebot11][dryRun] 会在第一条上引用消息 ${quoteId}`);
        for (const part of parts) {
          const what = part.type === 'sticker' ? `[表情:${part.name}]` : part.text;
          log(`[onebot11][dryRun] 不会发送 → ${where}：${what}`);
        }
        return;
      }

      const delayRange = conversation.kind === 'group' ? groupDelayRange : privateDelayRange;
      const started = Date.now();
      // 这里是**逐条**发的：第 3 条失败时，前两条已经到对方手机上了。
      // 把已发出的条数挂在 error 上，core 才能把账记准（前面记已送达、后面记未确认）。
      let sentCount = 0;
      try {
        for (let i = 0; i < parts.length; i += 1) {
          // 表情不是「打」出来的，跟在后面就是瞬间的事；只有文字之间才留打字节奏。
          // 每条现算一次间隔：固定值就是同一个数，区间就是每条都重新摇。
          const gap = i === 0
            ? 0
            : parts[i]?.type === 'sticker'
              ? Math.min(pickGap(delayRange), STICKER_GAP_MS)
              : pickGap(delayRange);
          if (gap > 0) await sleep(gap);
          await sendOne(conversation, parts[i], i === 0 ? quoteId : null);
          sentCount = i + 1;
        }
      } catch (error) {
        // 抛出去给 core 记 error；但终端也要看得见，否则只会在 jsonl 里静默失败。
        log(
          `[onebot11] ✗ → ${where} 第 ${sentCount + 1} 条失败`
            + `（前 ${sentCount} 条已发出）：${error?.message ?? error}`,
        );
        // 非 object 的 error（比如 throw 了个字符串）也要带上 sentCount，否则这层信息会丢。
        const wrapped = error && typeof error === 'object'
          ? error
          : Object.assign(new Error(String(error)), { cause: error });
        wrapped.sentCount = sentCount;
        throw wrapped;
      }
      log(`[onebot11] → ${where} ${parts.length} 条，${Date.now() - started}ms`);
    },

    async stop() {
      stopped = true;
      setLink('stopped', '主动停止');
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      try { ws?.close(); } catch {}
      ws = null;
    },

    /**
     * 连接健康快照。给控制台看，也用来回答「她为什么不理人」：
     * 没连上 / 一直重连 / 连着但一帧都没有，是三种完全不同的故障。
     *
     * 注意「僵死」只在 connected 时才成立 —— 还没连上的时候没有帧是正常的，
     * 把它们混在一起会让状态一直是红的，等于没有告警。
     */
    health() {
      const now = Date.now();
      const heartbeatMs = clampHeartbeatMs(heartbeatIntervalMs);
      const deadlineMs = heartbeatMs * 2;
      const idleMs = lastActivityAt ? now - lastActivityAt : null;
      return {
        state: linkState,
        why: linkStateWhy || null,
        stateSince: linkStateSince,
        sinceMs: now - linkStateSince,
        lastFrameAt: lastActivityAt || null,
        lastFrameAgoMs: idleMs,
        // 连着但超过两倍心跳没有任何帧 = 链路僵死（TCP 在、对端不推）
        stale: linkState === 'connected' && idleMs != null && idleMs > deadlineMs,
        heartbeatMs,
        deadlineMs,
        retries,
        dryRun,
      };
    },
  };
}
