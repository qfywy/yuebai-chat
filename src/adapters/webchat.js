// 网页聊天 adapter：把「一个本地聊天窗口」当成一个聊天平台。
//
// 它在桥进程里自己起一个小服务（默认 4103），双向：
//   POST /in    页面说的话 → 这里转成 onMessage 进 core
//   GET  /out   SSE，core 调 send 的时候把消息推回页面
//
// 一个要点：name 报的是 platform（默认 onebot11），不是文件名。
// core 的会话 key 是 `platform:kind:id`，/send 的短写法也按 adapter.name 拼；
// 两边一致，切到窗口之后用的还是同一段 dsh session —— 她不会失忆。
//
// 图片走 /media/<token>：send 时把真实文件路径登记进内存表，页面只拿 token，
// 页面没法构造任意路径去读盘。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { defaultPacksDir, scanPacks, loadRows, resolveId } from '../sticker-lib.js';
import { getFriend, friendConvId, friendIdFromKey } from '../friends.js';

// 图片走 base64 JSON 进 /in（4MB 原图 ≈ 5.6MB base64），上限放宽到 8MB。
const MAX_BODY = 8 * 1024 * 1024;
const MAX_HISTORY = 400;
const MAX_MEDIA = 300;
const MAX_UPLOADS = 200;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export default function createWebchatAdapter(config = {}, ctx = {}) {
  const log = ctx.log ?? console.log;
  const host = String(config.host ?? '127.0.0.1');
  const port = Number(config.port) || 4103;
  // platform 决定会话 key。设成 onebot11 就沿用 QQ 那条会话线。
  const platform = String(config.platform ?? 'webchat');
  const conversationId = String(config.conversationId ?? 'local');
  const senderId = String(config.senderId ?? 'local');
  const senderName = String(config.senderName ?? '我');
  const historyFile = ctx.resolve
    ? ctx.resolve(config.historyFile ?? 'state/webchat-history.jsonl')
    : path.resolve(config.historyFile ?? 'state/webchat-history.jsonl');
  // 网页窗口里「我」也能发表情：图库不自己找，直接用 core 启动时扫好的那份（ctx.stickerPacks），
  // 口径跟 cfg.stickers.packsDir 永远一致，也省掉第二次扫盘。没有就退回默认目录。
  const providedPacks = Array.isArray(ctx.stickerPacks) && ctx.stickerPacks.length ? ctx.stickerPacks : null;
  const packsDir = String(config.stickersDir ?? '').trim() || defaultPacksDir();
  let fallbackPacks = null;
  let stickerCache = null; // { at, rows }，30 秒内不重复读索引
  function currentPacks() {
    if (providedPacks) return providedPacks;
    if (!fallbackPacks) fallbackPacks = scanPacks(packsDir);
    return fallbackPacks;
  }
  function stickerRows() {
    const now = Date.now();
    if (stickerCache && now - stickerCache.at < 30_000) return stickerCache.rows;
    const rows = loadRows(currentPacks());
    stickerCache = { at: now, rows };
    return rows;
  }

  // 我发进来的图片落盘（历史要跨重启，内存表不行），只归这个 adapter 管。
  const uploadDir = path.join(path.dirname(historyFile), 'webchat-uploads');

  let handler = null;
  let srv = null;
  let pingTimer = null;
  const clients = new Set();
  const media = new Map();
  const history = loadHistory();

  function loadHistory() {
    try {
      const raw = fs.readFileSync(historyFile, 'utf8');
      return raw
        .split('\n')
        .filter(Boolean)
        .slice(-MAX_HISTORY)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function notifyProfileStats(entry) {
    if (!entry || entry.room || entry.contactId) return;
    if (entry.role !== 'user' && entry.role !== 'agent') return;
    const consolePort = Number(config.consolePort) || 4102;
    const ts = Number(entry.at) || Date.now();
    fetch(`http://127.0.0.1:${consolePort}/api/profile/stats/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timestamp: ts }),
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
  }

  function remember(entry) {
    history.push(entry);
    while (history.length > MAX_HISTORY) history.shift();
    try {
      fs.mkdirSync(path.dirname(historyFile), { recursive: true });
      fs.appendFileSync(historyFile, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (error) {
      log(`[webchat] 历史写盘失败：${error?.message ?? error}`);
    }
    notifyProfileStats(entry);
  }

  /** 撤回、或者历史被外部清理时，把整份重写一遍（不是 append）。 */
  function rewriteHistory() {
    try {
      fs.mkdirSync(path.dirname(historyFile), { recursive: true });
      const text = history.map((entry) => JSON.stringify(entry)).join('\n');
      fs.writeFileSync(historyFile, history.length ? `${text}\n` : '', 'utf8');
    } catch (error) {
      log(`[webchat] 重写历史失败：${error?.message ?? error}`);
    }
  }

  function broadcast(entry) {
    const line = `data: ${JSON.stringify(entry)}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {
        clients.delete(res);
      }
    }
  }

  function registerMedia(file) {
    if (!file) return null;
    for (const [token, known] of media) if (known === file) return token;
    const token = crypto.randomBytes(8).toString('hex');
    media.set(token, file);
    while (media.size > MAX_MEDIA) media.delete(media.keys().next().value);
    return token;
  }

  function cors(res) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  }

  function json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
    });
    res.end(text);
  }

  function convKeyOf(contactId = null) {
    const cid = String(contactId ?? '').trim();
    if (!cid) return `${platform}:private:${conversationId}`;
    const friend = getFriend(ctx.root, cid);
    return friend ? `${platform}:private:${friendConvId(friend.id)}` : null;
  }

  async function incoming(text, sticker = null, quote = null, image = null, contactId = null) {
    const clean = String(text ?? '').trim();
    if (!clean && !sticker && !image?.dataUrl) throw Object.assign(new Error('说了空话'), { status: 400 });
    if (typeof handler !== 'function') throw new Error('webchat 还没接上 core');

    // 多联系人 1v1 路由：不传 contactId 就是月白（原链路一字不变）；传了则查 state/friends.json 走对应好友会话。
    const cid = String(contactId ?? '').trim();
    const friend = cid ? getFriend(ctx.root, cid) : null;
    if (cid && !friend) throw Object.assign(new Error(`找不到好友：${cid}`), { status: 404 });

    const at = Date.now();
    // messageId 要同时给到 core 和页面：core 拿它从合并窗口里摘，页面拿它点撤回。
    const messageId = `wc-${at}-${crypto.randomBytes(3).toString('hex')}`;

    // 引用（回复某条）：页面上是气泡顶上的一小块，模型那边是一段带出处的文字。
    const q = quote && (quote.text || quote.id)
      ? {
          id: String(quote.id ?? '').slice(0, 80),
          name: String(quote.name ?? '').slice(0, 20),
          text: String(quote.text ?? '').slice(0, 200),
        }
      : null;

    // 图片：解 dataURL → 落盘。页面和 core 之后都读同一个文件，不另存两份。
    let img = null;
    if (image?.dataUrl) {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(image.dataUrl));
      const ext = m ? ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' })[m[1].toLowerCase()] : null;
      if (!m || !ext) throw Object.assign(new Error('只收 png / jpg / gif / webp'), { status: 400 });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 4 * 1024 * 1024) throw Object.assign(new Error('图片超过 4MB'), { status: 413 });
      fs.mkdirSync(uploadDir, { recursive: true });
      const fname = `${at}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
      const file = path.join(uploadDir, fname);
      fs.writeFileSync(file, buf);
      // 滚动清理上传图目录：只留最近 MAX_UPLOADS 张，防止长期贴图无限膨胀。
      try {
        const files = fs.readdirSync(uploadDir)
          .map((name) => {
            const full = path.join(uploadDir, name);
            try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtime - a.mtime);
        for (const old of files.slice(MAX_UPLOADS)) {
          try { fs.unlinkSync(old.full); } catch { /* ignore */ }
        }
      } catch { /* 清理失败不影响本次发图 */ }
      img = {
        file,
        url: `/upload/${fname}`,
        mimeType: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
        name: String(image.name ?? '图片').slice(0, 60),
      };
    }

    // 发表情和发图片走同一条入站路：页面上是一张图，模型那边是一个带图的 media。
    const hit = sticker ? resolveId(currentPacks(), sticker) : null;
    if (sticker && !hit?.ok) throw Object.assign(new Error(`没有这张表情：${sticker}`), { status: 400 });
    const parts = img
      ? [
          { type: 'image', url: img.url, name: img.name },
          ...(clean ? [{ type: 'text', text: clean }] : []),
        ]
      : hit
        ? [{ type: 'sticker', url: `/sticker-file?id=${encodeURIComponent(hit.id)}`, name: hit.name }]
        : [{ type: 'text', text: clean }];
    const entry = {
      role: 'user',
      at,
      messageId,
      parts,
      ...(q ? { quote: q } : {}),
      ...(friend ? { contactId: friend.id } : {}),
    };
    remember(entry);
    broadcast(entry);
    const body = img
      ? (clean ? `${clean}\n[图片:${img.name}]` : `[图片:${img.name}]`)
      : hit
        ? (clean || `[表情:${hit.name}]`)
        : clean;
    handler({
      platform,
      conversation: { kind: 'private', id: friend ? friendConvId(friend.id) : conversationId },
      sender: { id: senderId, name: senderName },
      // 引用写成一行出处，模型才知道这句话在回哪句；表情/图片留占位，免得只看到一堆字节。
      text: `${q ? `【引用 ${q.name || '对方'}：「${q.text}」】\n` : ''}${body}`,
      media: img
        ? [{ kind: 'image', file: img.file, mimeType: img.mimeType, name: img.name }]
        : hit
          ? [{ kind: 'sticker', stickerId: hit.id, summary: hit.name }]
          : [],
      at,
      raw: { messageId },
      // 本机回环聊天窗只服务本机用户，跳过外部平台（如 QQ）白名单，避免默认配置下自聊被静默拦掉。
      trustedIncoming: true,
      ...(friend ? {
        preset: friend.preset || 'friend-shell',
        agent: 'friend-shell',
        friendAuthorized: true,
      } : {}),
    });
    const windowMs = ctx.bus?.aggregator?.windowMs?.() ?? 0;
    const maxWaitMs = ctx.bus?.aggregator?.maxWaitMs?.() ?? 0;
    return {
      ok: true,
      messageId,
      at,
      pending: windowMs > 0,
      windowMs,
      maxWaitMs,
      ...(friend ? { contactId: friend.id } : {}),
    };
  }

  srv = http.createServer(async (req, res) => {
    cors(res);
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    const route = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (route === '/health') return json(res, 200, { ok: true, clients: clients.size, platform });
    if (route === '/history') {
      const before = Number(url.searchParams.get('before')) || 0;
      const limit = Math.min(MAX_HISTORY, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      const keyword = String(url.searchParams.get('q') ?? '').trim();
      const contactId = String(url.searchParams.get('contactId') ?? '').trim();
      // 传 contactId 只返该好友 1v1 历史；不传则排除好友历史，保持月白与群聊视图纯净。
      let list = contactId
        ? history.filter((entry) => String(entry.contactId ?? '') === contactId)
        : history.filter((entry) => !entry.contactId);
      if (before) list = list.filter((entry) => Number(entry.at ?? 0) < before);
      if (keyword) list = list.filter((entry) => JSON.stringify(entry.parts ?? []).includes(keyword));
      const entries = list.slice(-limit);
      const key = convKeyOf(contactId || null);
      const pendingIds = key && typeof ctx.bus?.pendingMessageIds === 'function'
        ? ctx.bus.pendingMessageIds(key)
        : [];
      return json(res, 200, { entries, total: list.length, hasMore: list.length > entries.length, pendingIds });
    }

    if (route === '/out') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(`: connected\n\n`);
      clients.add(res);
      const close = () => clients.delete(res);
      req.on('close', close);
      req.on('error', close);
      return;
    }

    if (route.startsWith('/upload/')) {
      const name = path.basename(decodeURIComponent(route.slice('/upload/'.length)));
      // 只认自己写出来的文件名，别的形状一律拒掉，免得成为读盘口子。
      if (!/^[0-9]+-[a-f0-9]+\.(png|jpg|gif|webp)$/.test(name)) return json(res, 400, { error: 'bad name' });
      const file = path.join(uploadDir, name);
      try {
        const stat = fs.statSync(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
          'content-length': stat.size,
          'cache-control': 'public, max-age=31536000, immutable',
        });
        fs.createReadStream(file).pipe(res);
      } catch (error) {
        json(res, 404, { error: `读不到：${error?.message ?? error}` });
      }
      return;
    }

    if (route === '/stickers') {
      const rows = stickerRows();
      // ?meta=1 只要总数（信息页/侧栏角标计数用，不用把整份表情列表拉进内存）
      if (url.searchParams.get('meta') === '1') return json(res, 200, { total: rows.length });
      return json(res, 200, {
        total: rows.length,
        items: rows.map((row) => ({
          id: row.id,
          tag: row.tag ?? '',
          caption: row.caption ?? row.name ?? '',
        })),
      });
    }

    if (route === '/sticker-file') {
      const id = url.searchParams.get('id') ?? '';
      const hit = resolveId(currentPacks(), id);
      if (!hit?.ok) return json(res, 404, { error: '没有这张表情' });
      try {
        const stat = fs.statSync(hit.file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(hit.file).toLowerCase()] ?? 'application/octet-stream',
          'content-length': stat.size,
          'cache-control': 'public, max-age=3600',
        });
        fs.createReadStream(hit.file).pipe(res);
      } catch (error) {
        json(res, 404, { error: `读不到：${error?.message ?? error}` });
      }
      return;
    }

    if (route.startsWith('/media/')) {
      const token = route.slice('/media/'.length);
      const file = media.get(token);
      if (!file) return json(res, 404, { error: 'media not found' });
      try {
        const stat = fs.statSync(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
          'content-length': stat.size,
          'cache-control': 'public, max-age=3600',
        });
        fs.createReadStream(file).pipe(res);
      } catch (error) {
        json(res, 404, { error: `读不到：${error?.message ?? error}` });
      }
      return;
    }

    if (route === '/in') {
      if (req.method !== 'POST') return json(res, 405, { error: '只接受 POST' });
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        // 带 room 的走群聊：交给 rooms 模块（它自己扇出、排队、调度）。
        // adapter 不认识成员表，只负责把「房间 + 这句话」转过去 —— 群聊整套逻辑不进这里。
        if (body.room && typeof ctx?.rooms?.say === 'function') {
          // 先交给 rooms（房间不存在会直接抛错），成功后再写历史与广播：
          // 避免未创建房间时页面上也落一条“幽灵发言”。
          const out = await ctx.rooms.say(body);
          // 「我」在群里说的这句也要落进 history：页面本来靠本地乐观渲染撑着，
          // 不落盘的话一刷新就没了，看起来像自己那句话被吞了。
          const text = String(body.text ?? '');
          let messageId = null;
          if (text.trim()) {
            const entry = {
              role: 'user',
              messageId: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
              at: Date.now(),
              parts: [{ type: 'text', text }],
              room: String(body.room),
            };
            messageId = entry.messageId;
            remember(entry);
            broadcast(entry);
          }
          return json(res, 200, { ...out, messageId, at: Date.now() });
        }
        const out = await incoming(body.text, body.sticker ?? null, body.quote ?? null, body.image ?? null, body.contactId ?? null);
        return json(res, 200, out);
      } catch (error) {
        return json(res, error?.status ?? 500, { error: String(error?.message ?? error) });
      }
    }

    // 打字续命：输入框敲字时节流调用，只在当前有未发出缓冲批时温和顺延（仍受 maxWaitMs 封顶）。
    if (route === '/typing') {
      if (req.method !== 'POST') return json(res, 405, { error: '只接受 POST' });
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        const key = convKeyOf(body.contactId ?? null);
        if (!key) return json(res, 404, { ok: false, error: '找不到对应会话' });
        const out = ctx.bus?.touchPending?.(key, { extendMs: body.extendMs })
          ?? { ok: true, pending: false, extended: false, capped: false, remainingMs: 0 };
        return json(res, 200, out);
      } catch (error) {
        return json(res, error?.status ?? 500, { ok: false, error: String(error?.message ?? error) });
      }
    }

    // 不等了，马上发：立刻送出当前会话压在缓冲窗口里的那批消息。
    if (route === '/flush') {
      if (req.method !== 'POST') return json(res, 405, { error: '只接受 POST' });
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        const key = convKeyOf(body.contactId ?? null);
        if (!key) return json(res, 404, { ok: false, error: '找不到对应会话' });
        const out = ctx.bus?.flushPending?.(key) ?? { ok: true, flushed: 0, messageIds: [] };
        return json(res, 200, out);
      } catch (error) {
        return json(res, error?.status ?? 500, { ok: false, error: String(error?.message ?? error) });
      }
    }

    // 缓冲期无痛撤回（直连口，免绕控制台→网关两跳；与 4102 /api/recall 走同一套 bus.recall）。
    if (route === '/recall') {
      if (req.method !== 'POST') return json(res, 405, { error: '只接受 POST' });
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        if (typeof ctx.bus?.recall !== 'function') {
          return json(res, 503, { ok: false, error: 'bus 尚未就绪' });
        }
        const out = await ctx.bus.recall({
          messageId: body.messageId ?? null,
          at: body.at ?? null,
        });
        return json(res, 200, { ok: true, ...out });
      } catch (error) {
        return json(res, error?.status ?? 500, { ok: false, error: String(error?.message ?? error) });
      }
    }

    if (route === '/' || route === '/index.html') {
      return json(res, 200, {
        ok: true,
        note: '聊天界面在控制台 http://127.0.0.1:4102/ ；这里只提供 /in /out /history /media',
      });
    }

    return json(res, 404, { error: `no route: ${req.method} ${route}` });
  });

  return {
    name: platform,
    label: 'webchat',
    // group 打开：真正能不能用由 rooms 模块决定（没配 rooms 时就没人往群消息上投）。
    // 这里改 true 只是让 core 不再丢弃 kind:'group' 的入站。
    capabilities: { private: true, group: true, image: true, sticker: true, voice: false, file: false },

    /** 仅往本地 1v1 聊天窗口投一张只读展示卡片（如涂鸦缩略图），不进模型上下文、不发 QQ。 */
    pushLocalCard(part) {
      if (!part || typeof part !== 'object') return false;
      const entry = { role: 'agent', at: Date.now(), parts: [part] };
      remember(entry);
      broadcast(entry);
      return true;
    },

    /** 合并窗口真正送出给模型时由 bus 调用：推一条轻量 SSE 事件，让前端精准熄灭“等待合并中”小点。 */
    onFlushed({ messageIds = [], manual = false, capped = false } = {}) {
      if (!Array.isArray(messageIds) || !messageIds.length) return;
      broadcast({
        role: 'system',
        kind: 'flushed',
        messageIds,
        manual: Boolean(manual),
        capped: Boolean(capped),
        at: Date.now(),
      });
    },

    // 把入站的表情读成图给模型看：没有这一步，她只知道「有人发了张表情」，不知道长什么样。
    async resolveMedia(mediaList) {
      const out = [];
      for (const m of mediaList ?? []) {
        if (m?.kind === 'image' && m.file) {
          try {
            const buf = fs.readFileSync(m.file);
            out.push({
              kind: 'image',
              mimeType: m.mimeType ?? 'image/png',
              base64: buf.toString('base64'),
              name: m.name ?? 'image',
            });
          } catch (error) {
            log(`[webchat] 图片读不出来（${m.file}）：${error?.message ?? error}`);
          }
          continue;
        }
        const id = String(m?.stickerId ?? '');
        if (!id) continue;
        const hit = resolveId(currentPacks(), id);
        if (!hit?.ok) continue;
        try {
          const buf = fs.readFileSync(hit.file);
          const ext = (hit.format || 'png').toLowerCase();
          out.push({
            kind: 'sticker',
            mimeType: MIME[`.${ext}`] ?? 'image/png',
            base64: buf.toString('base64'),
            name: `sticker-${out.length + 1}.${ext}`,
          });
        } catch (error) {
          log(`[webchat] 表情读不出来（${id}）：${error?.message ?? error}`);
        }
      }
      return out;
    },

    async start(onMessage) {
      handler = onMessage;
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(port, host, () => {
          srv.off('error', reject);
          resolve();
        });
      });
      // SSE 保活：Windows 上某些代理/浏览器会静默断开，15 秒一个注释帧最省事。
      pingTimer = setInterval(() => {
        for (const res of clients) {
          try {
            res.write(': ping\n\n');
          } catch {
            clients.delete(res);
          }
        }
      }, 15_000);
      pingTimer.unref?.();
      log(`[webchat] 已监听 http://${host}:${port}（对 core 报 ${platform}:private:${conversationId}）`);
    },

    async send(outgoing) {
      const raw = Array.isArray(outgoing?.parts) ? outgoing.parts : [];
      const parts = [];
      for (const p of raw) {
        if (p?.type === 'sticker') {
          const token = registerMedia(p.file);
          parts.push(token
            ? { type: 'sticker', url: `/media/${token}`, name: p.name ?? null }
            : { type: 'text', text: `[表情] ${p.name ?? ''}` });
          continue;
        }
        if (p?.type === 'image') {
          const token = registerMedia(p.file ?? p.path);
          parts.push(token
            ? { type: 'image', url: `/media/${token}` }
            : { type: 'text', text: '[图片]' });
          continue;
        }
        parts.push({ type: 'text', text: String(p?.text ?? '') });
      }
      if (!parts.length) return;
      // speaker：群聊里这一条是谁说的。私聊不分人（页面按「我 / 她」两栏渲染就够了），
      // 所以 private 的 meta 里没有 agent，这里就是 null —— 老页面读不到这个字段也不受影响。
      // 有成员表就换成中文名（页面要显示「顾澄」而不是「gucheng」），查不到退回 id。
      const conv = outgoing?.conversation ?? null;
      const friendId = conv?.kind === 'private' ? friendIdFromKey(conv?.id) : '';
      const friend = friendId ? getFriend(ctx.root, friendId) : null;
      const agentId = friend ? null : (String(outgoing?.meta?.agent ?? '').trim() || null);
      const speaker = friend
        ? friend.name
        : (agentId ? (String(ctx?.rooms?.labelOf?.(agentId) ?? '').trim() || agentId) : null);
      const room = conv?.kind === 'group' && typeof conv?.id === 'string'
        ? String(conv.id).split('.')[0]
        : null;
      const entry = {
        role: 'agent',
        at: Date.now(),
        parts,
        ...(speaker ? { speaker } : {}),
        ...(agentId ? { agentId } : {}),
        ...(friendId ? { contactId: friendId } : {}),
        ...(room ? { room } : {}),
      };
      remember(entry);
      broadcast(entry);
    },

    // 故意不实现 health()：这个平台没有 WS 连接可看。报一个假的 connected
    // 只会让总览上出现「已连接 · 最近一帧 0s」这种骗人的话。

    /** core 撤回成功时顺手调这里：把自己这边的聊天记录也删掉，并让页面知道。 */
    async recall({ messageId = null, at = null } = {}) {
      const id = String(messageId ?? '');
      const ts = Number(at) || 0;
      const index = history.findIndex((entry) => entry.role === 'user'
        && (id ? entry.messageId === id : Number(entry.at ?? 0) === ts));
      if (index < 0) return false;

      const gone = history.splice(index, 1)[0];
      rewriteHistory();
      broadcast({ role: 'system', kind: 'recall', at: gone.at, messageId: gone.messageId ?? null });
      log(`[webchat] 撤回一条（${gone.at}${gone.messageId ? ` · ${gone.messageId}` : ''}）`);
      return true;
    },

    /**
     * 删除某房间的全部聊天历史（茶水间解散时调用）：
     * 内存 history 与磁盘 webchat-history.jsonl 同步剔除，并通过 SSE 广播 room-cleared。
     */
    async clearRoomHistory(roomId) {
      const rid = String(roomId ?? '').trim();
      if (!rid) return 0;
      let removed = 0;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]?.room === rid) {
          history.splice(i, 1);
          removed += 1;
        }
      }
      try {
        if (fs.existsSync(historyFile)) {
          const kept = fs.readFileSync(historyFile, 'utf8').split('\n').filter((line) => {
            if (!line.trim()) return false;
            try { return JSON.parse(line)?.room !== rid; } catch { return true; }
          });
          fs.mkdirSync(path.dirname(historyFile), { recursive: true });
          fs.writeFileSync(historyFile, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
        }
      } catch (error) {
        log(`[webchat] 清理房间历史文件失败：${error?.message ?? error}`);
      }
      broadcast({ role: 'system', kind: 'room-cleared', room: rid, at: Date.now() });
      log(`[webchat] 已清理房间 ${rid} 的聊天历史（内存剔除 ${removed} 条）`);
      return removed;
    },

    async stop() {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      handler = null;
      for (const res of clients) {
        try {
          res.end();
        } catch {
          /* 已经断了 */
        }
      }
      clients.clear();
      if (srv) await new Promise((resolve) => srv.close(resolve));
      log('[webchat] 已停止');
    },
  };
}
