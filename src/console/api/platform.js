// 平台列表与切换。
//
// 列表不是手写的：扫 src/adapters/*.js，从每个文件的 capabilities 里读出它能干什么。
// 以后往目录里丢一个 telegram.js，这里自动多一张卡。
//
// 切换只做两件事：写 config 的 adapter 字段、把「要重启」告诉前端。
// 真正重启走现成的 /api/control {action:'restart'} —— 停桥、起桥那套逻辑不在这里复制。
//
// onebot11（QQ）额外支持两件事（老调用方只传 { name } 时行为完全不变）：
//   - POST /api/platform/test  { name:'onebot11', qq:{...} }：只探测不发消息，返回人话原因与机器人 QQ 号；
//   - POST /api/platform/switch { name:'onebot11', qq:{...} }：切换的同时把 QQ 表单参数写进 adapters.onebot11 / allow。
// 安全约定：接口永远不把完整 token 回传给前端，只回 hasWsToken / hasHttpToken 布尔值；表单密码留空 = 保持已存密码不变。

import fs from 'node:fs';
import path from 'node:path';

const LABELS = {
  onebot11: 'QQ 聊天',
  webchat: '网页窗口（内置，不依赖外部）',
  echo: '终端（调试用）',
};

const NOTES = {
  onebot11: '让她用自己的 QQ 号跟你私聊。电脑上需要同时开一个 QQ 接入工具（如 NeroNet、LLBot）。',
  webchat: '桥自己起一个本地页面服务，不用装任何东西。',
  echo: '只在终端里收发，不给窗口。',
};

// 卡片排序：两张日常平台排前面并排，调试终端排最后；未声明的新 adapter 默认 50 按名字排后
const ORDER = { onebot11: 1, webchat: 2, echo: 9 };

function adapterDir(root) {
  return path.join(root, 'src', 'adapters');
}

/** 从源码里读 capabilities。只认 `private: true` 这种扁平写法，够用且不会误伤。 */
function parseCapabilities(src) {
  const block = src.match(/capabilities\s*:\s*\{[\s\S]*?\}/);
  if (!block) return null;
  const out = {};
  for (const m of block[0].matchAll(/(\w+)\s*:\s*(true|false)/g)) out[m[1]] = m[2] === 'true';
  return out;
}

function readiness(name, cfg) {
  const own = cfg.adapters?.[name] ?? {};
  const missing = [];
  if (name === 'onebot11') {
    // token 允许为空（本机回环有些协议端不设密码）；连不连得上由「测试连接」如实报告
    if (!own.wsUrl) missing.push('收消息地址');
    if (!own.httpUrl) missing.push('发消息地址');
  } else if (name === 'webchat') {
    if (!Number.isFinite(Number(own.port ?? 4103))) missing.push('port');
  }
  return { ready: missing.length === 0, missing };
}

/** 给前端 QQ 卡片预填用的非敏感信息：只给「有没有填密码」，绝不给密码本体。 */
function qqPublicView(cfg) {
  const own = cfg.adapters?.onebot11 ?? {};
  return {
    wsUrl: own.wsUrl ?? 'ws://127.0.0.1:3001',
    httpUrl: own.httpUrl ?? 'http://127.0.0.1:3000',
    selfId: Number(own.selfId) > 0 ? Number(own.selfId) : '',
    dryRun: own.dryRun !== false,
    hasWsToken: Boolean(own.wsToken),
    hasHttpToken: Boolean(own.httpToken),
    hasSeparateTokens: Boolean(own.httpToken && own.wsToken && own.httpToken !== own.wsToken),
    ownerPrivate: Array.isArray(cfg.allow?.onebot11?.private) ? cfg.allow.onebot11.private : [],
  };
}

function scan(root, cfg) {
  const dir = adapterDir(root);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  } catch {
    return [];
  }

  return files.map((file) => {
    const name = file.replace(/\.js$/, '');
    let capabilities = null;
    try {
      capabilities = parseCapabilities(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch {
      capabilities = null;
    }
    const { ready, missing } = readiness(name, cfg);
    const item = {
      name,
      file,
      label: LABELS[name] ?? name,
      note: NOTES[name] ?? '',
      capabilities,
      ready,
      missing,
      current: cfg.adapter === name,
    };
    if (name === 'onebot11') item.qq = qqPublicView(cfg);
    item.order = ORDER[name] ?? 50;
    return item;
  }).sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name));
}

function readConfig(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
}

function writeConfig(root, next, log) {
  const file = path.join(root, 'config.json');
  const current = readConfig(root);
  const bak = path.join(root, 'state', 'config.bak.json');
  fs.mkdirSync(path.dirname(bak), { recursive: true });
  fs.writeFileSync(bak, JSON.stringify(current, null, 2), 'utf8');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  log?.('[console] 平台切换已写入 config.json');
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** 解析正整数 QQ 号（数组或逗号/空格分隔字符串），去重并保持数字类型。 */
function parseQqNumbers(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,，\s]+/);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const n = Number(String(raw ?? '').trim());
    if (Number.isFinite(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

/** 合并表单参数与磁盘现有配置。密码框留空 = 沿用已保存的密码（不会把打码串写回去）。 */
function resolveOnebotParams(cfg, qq = {}) {
  const saved = cfg.adapters?.onebot11 ?? {};
  const pickUrl = (val, fallback) => (typeof val === 'string' && val.trim() ? val.trim() : fallback);
  const wsUrl = pickUrl(qq.wsUrl, saved.wsUrl ?? 'ws://127.0.0.1:3001');
  const httpUrl = pickUrl(qq.httpUrl, saved.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

  let wsToken = saved.wsToken ?? '';
  let httpToken = saved.httpToken ?? '';
  if (qq.splitToken === true) {
    const wsT = nonEmpty(qq.wsToken);
    const httpT = nonEmpty(qq.httpToken);
    if (wsT) wsToken = wsT;
    if (httpT) httpToken = httpT;
  } else {
    const t = nonEmpty(qq.token);
    if (t) { wsToken = t; httpToken = t; }
  }

  const selfNum = Number(String(qq.selfId ?? '').trim());
  const selfId = Number.isFinite(selfNum) && selfNum > 0 ? selfNum : (Number(saved.selfId) || 0);
  const prevOwners = Array.isArray(cfg.allow?.onebot11?.private) ? cfg.allow.onebot11.private : [];
  const hasOwnerInput = (typeof qq.ownerPrivate === 'string' && qq.ownerPrivate.trim().length > 0)
    || (Array.isArray(qq.ownerPrivate) && qq.ownerPrivate.length > 0);

  return {
    wsUrl,
    httpUrl,
    wsToken,
    httpToken,
    selfId,
    dryRun: typeof qq.dryRun === 'boolean' ? qq.dryRun : saved.dryRun !== false,
    hasOwnerInput,
    ownerPrivate: hasOwnerInput ? parseQqNumbers(qq.ownerPrivate) : prevOwners,
  };
}

function validateOnebotUrls(p) {
  if (!/^wss?:\/\//i.test(p.wsUrl)) throw httpError(400, `收消息地址要以 ws:// 开头（当前填的是 ${p.wsUrl}），例如 ws://127.0.0.1:3001`);
  if (!/^https?:\/\//i.test(p.httpUrl)) throw httpError(400, `发消息地址要以 http:// 开头（当前填的是 ${p.httpUrl}），例如 http://127.0.0.1:3000`);
}

async function probeHttp(httpUrl, httpToken, timeoutMs = 3500) {
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {}),
      },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'auth', status: res.status };
    if (!res.ok || payload?.status !== 'ok' || payload?.retcode !== 0) {
      return { ok: false, reason: 'action', status: res.status, detail: payload?.wording ?? payload?.message ?? null };
    }
    const userId = payload?.data?.user_id;
    return {
      ok: userId != null,
      userId: userId != null ? String(userId) : null,
      nickname: payload?.data?.nickname ? String(payload.data.nickname) : '',
    };
  } catch (error) {
    return { ok: false, reason: 'unreachable', detail: error?.message ?? String(error) };
  }
}

function probeWs(wsUrl, wsToken, timeoutMs = 3500) {
  return new Promise((resolve) => {
    let done = false;
    let socket = null;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { socket?.close(); } catch { /* 忽略关闭异常 */ }
      resolve(ok);
    };
    try {
      const u = new URL(wsUrl);
      if (wsToken) u.searchParams.set('access_token', wsToken);
      socket = new WebSocket(u.toString());
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => finish(false), timeoutMs);
    socket.addEventListener('open', () => finish(true), { once: true });
    socket.addEventListener('error', () => finish(false), { once: true });
    socket.addEventListener('close', () => finish(false), { once: true });
  });
}

/** 第一次切到网页窗口时补一段默认配置：platform/id 从 QQ 白名单里取，记忆就接得上。 */
function defaultWebchat(cfg) {
  const ownerId = cfg.allow?.onebot11?.private?.[0];
  return {
    host: '127.0.0.1',
    port: 4103,
    platform: ownerId != null ? 'onebot11' : 'webchat',
    conversationId: ownerId != null ? String(ownerId) : 'local',
    senderId: 'local',
    senderName: '我',
    historyFile: 'state/webchat-history.jsonl',
  };
}

export default {
  id: 'platform',
  routes: [
    {
      method: 'GET',
      path: '/api/platforms',
      handler({ root }) {
        const cfg = readConfig(root);
        return {
          current: cfg.adapter ?? null,
          items: scan(root, cfg),
          note: '同一时间只有一个平台在线。切过去，旧的那个断开。',
        };
      },
    },

    {
      method: 'GET',
      path: '/api/chat-endpoint',
      handler({ root }) {
        const cfg = readConfig(root);
        const own = cfg.adapters?.webchat ?? {};
        const host = String(own.host ?? '127.0.0.1');
        const port = Number(own.port) || 4103;
        return {
          url: `http://${host}:${port}`,
          port,
          enabled: cfg.adapter === 'webchat',
          current: cfg.adapter ?? null,
          conversation: own.conversationId ? `${own.platform ?? 'webchat'}:private:${own.conversationId}` : null,
        };
      },
    },

    {
      method: 'POST',
      path: '/api/platform/test',
      handler: async ({ root, body }) => {
        const name = String(body?.name ?? 'onebot11').trim();
        if (name !== 'onebot11') throw httpError(400, '这个平台暂时只支持切换到默认配置后看连接状态。');
        const cfg = readConfig(root);
        const p = resolveOnebotParams(cfg, body?.qq ?? {});
        const [httpRes, wsOk] = await Promise.all([
          probeHttp(p.httpUrl, p.httpToken),
          probeWs(p.wsUrl, p.wsToken),
        ]);

        if (httpRes.reason === 'auth') {
          return {
            ok: false,
            wsOk,
            message: '密码不对：接入工具不认这串密码。请回它的管理页重新复制密码（如果你用的是 SnowLuma，看看是不是两个密码填反了）。',
          };
        }
        if (httpRes.reason === 'unreachable') {
          return {
            ok: false,
            wsOk,
            message: `连不上 QQ 接入工具（${p.httpUrl}）。请确认工具已经打开、机器人 QQ 已经登录，再试一次。`,
          };
        }
        if (!httpRes.ok) {
          return {
            ok: false,
            wsOk,
            message: `连上了工具，但读取 QQ 账号失败${httpRes.detail ? `：${httpRes.detail}` : ''}。请先确认工具里的 QQ 已登录完成。`,
          };
        }

        const who = `机器人 QQ：${httpRes.userId}${httpRes.nickname ? `（${httpRes.nickname}）` : ''}`;
        if (!wsOk) {
          return {
            ok: false,
            partial: true,
            userId: httpRes.userId,
            nickname: httpRes.nickname,
            message: `密码正确，发消息通道也正常（${who}），但收消息地址连不上（${p.wsUrl}）。请检查接入工具里「正向 WebSocket」是否也开在这个地址。`,
          };
        }
        return {
          ok: true,
          userId: httpRes.userId,
          nickname: httpRes.nickname,
          message: `全部通了！${who}，发消息和收消息都正常。`,
        };
      },
    },

    {
      method: 'POST',
      path: '/api/platform/switch',
      handler: async ({ root, body, log }) => {
        const name = String(body?.name ?? '').trim();
        if (!name) throw httpError(400, '要切到哪个平台？');

        const dir = adapterDir(root);
        if (!fs.existsSync(path.join(dir, `${name}.js`))) {
          throw httpError(404, `没有这个 adapter：${name}`);
        }

        const cfg = readConfig(root);
        const next = JSON.parse(JSON.stringify(cfg));

        if (name === 'webchat') {
          next.adapters = next.adapters ?? {};
          next.adapters.webchat = { ...defaultWebchat(next), ...(next.adapters.webchat ?? {}) };
          // platform 没接到 QQ 号时，白名单也得跟着开一格，否则窗口第一句就被挡
          if (next.adapters.webchat.platform === 'webchat') {
            next.allow = next.allow ?? {};
            next.allow.webchat = next.allow.webchat ?? { private: ['local'], groups: [] };
          }
        }

        if (name === 'onebot11' && body?.qq && typeof body.qq === 'object') {
          const p = resolveOnebotParams(cfg, body.qq);
          validateOnebotUrls(p);
          next.adapters = next.adapters ?? {};
          next.adapters.onebot11 = {
            ...(next.adapters.onebot11 ?? {}),
            wsUrl: p.wsUrl,
            httpUrl: p.httpUrl,
            wsToken: p.wsToken,
            httpToken: p.httpToken,
            selfId: p.selfId,
            dryRun: p.dryRun,
          };
          if (p.hasOwnerInput) {
            next.allow = next.allow ?? {};
            next.allow.onebot11 = { ...(next.allow?.onebot11 ?? {}), private: p.ownerPrivate };
          }
          // 用户没手填她的 QQ 号时，趁桥还没重启顺手问一次 get_login_info 补上（连不上也不挡保存）
          if (!p.selfId) {
            const info = await probeHttp(p.httpUrl, p.httpToken, 2500);
            if (info.ok && info.userId) next.adapters.onebot11.selfId = Number(info.userId);
          }
        }

        const { ready, missing } = readiness(name, next);
        // webchat 是内置服务，天然 ready；如果它缺项（比如端口写坏），照样拒
        if (name === 'webchat' && missing.length) {
          throw httpError(400, `webchat 缺配置：${missing.join('、')}`);
        }
        if (name !== 'webchat' && !ready) {
          throw httpError(400, `${LABELS[name] ?? name} 还不能用：缺 ${missing.join('、')}`);
        }

        next.adapter = name;
        writeConfig(root, next, log);

        return {
          ok: true,
          adapter: name,
          restart: true,
          conversation: next.adapters?.webchat?.conversationId
            ? `${next.adapters.webchat.platform}:private:${next.adapters.webchat.conversationId}`
            : null,
          note: '已写入配置。接着调 /api/control 的 restart 让它生效。',
        };
      },
    },
  ],
};
