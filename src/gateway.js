// 本地 HTTP 网关：把「发一条消息」暴露成一条本地接口，让 MCP server 那种独立进程
// 也能把话投进来。只监听回环地址，必须带 token。
//
// 这一层刻意只做一件事：接住要发出去的话，交给 bus。它不认识 QQ、不认识 MCP、
// 不认识模型 —— 将来要换协议（比如群聊专用网关）直接另起一个，core 一行不用改。
//
// /recall 是后加的一个口子：撤回一条还没送出去的话（只在合并窗口内有效）。

import http from 'node:http';

const MAX_BODY = 64 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function createGateway({
  host = '127.0.0.1',
  port = 4101,
  token = '',
  onSend,
  onTestSend = null,
  onAdminSay = null,
  onRecall = null,
  onRest = null,
  onAlarm = null,
  onNotebook = null,
  onPluginAction = null,
  onResetSession = null,
  onTeaRoom = null,
  onMcpAlive = null,
  onMcpEvent = null,
  log = (...a) => console.log(...a),
}) {
  if (typeof onSend !== 'function') throw new Error('createGateway: 缺少 onSend');

  const server = http.createServer(async (req, res) => {
    const answer = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
      });
      res.end(text);
    };

    try {
      const url = (req.url ?? '/').split('?')[0];
      if (url === '/health') return answer(200, { ok: true });
      const known = ['/send', '/test-send', '/admin-say', '/recall'];
      // 群聊里的「歇一会儿」：不改别人的时间线，只把自己从醒着改成睡着。
      if (onRest) known.push('/rest');
      if (onAlarm) known.push('/alarm');
      if (onNotebook) known.push('/notebook');
      if (onPluginAction) known.push('/plugin-action');
      if (onResetSession) known.push('/reset-session');
      if (onTeaRoom) known.push('/tea-room');
      // MCP 进程的到场证明和调用回执。它们不投递任何话，只是让桥分得清
      // 「模型选择不说」和「工具根本没连上」—— 这两种在账上必须能分开。
      if (onMcpAlive) known.push('/mcp-alive');
      if (onMcpEvent) known.push('/mcp-event');
      if (!known.includes(url)) {
        return answer(404, { ok: false, error: `只有 POST ${known.join('、')}` });
      }
      if (req.method !== 'POST') return answer(405, { ok: false, error: '只接受 POST' });
      if (token) {
        const got = String(req.headers.authorization ?? '');
        if (got !== `Bearer ${token}`) return answer(401, { ok: false, error: 'token 不对' });
      }
      const raw = await readBody(req);
      let payload;
      try {
        payload = JSON.parse(raw || '{}');
      } catch {
        return answer(400, { ok: false, error: 'body 不是合法 JSON' });
      }
      if (url === '/mcp-alive') {
        onMcpAlive(payload);
        return answer(200, { ok: true });
      }
      if (url === '/mcp-event') {
        onMcpEvent(payload);
        return answer(200, { ok: true });
      }
      // /test-send 是给控制台的运维入口：它绕过「必须有一个在途轮次」这个前提，
      // 只是为了验证从这儿到 QQ 那一段还好使。模型永远不该走它。
      if (url === '/test-send') {
        if (typeof onTestSend !== 'function') {
          throw Object.assign(new Error('这个网关没有接测试投递'), { status: 501 });
        }
        const probe = await onTestSend(payload);
        return answer(200, { ok: true, ...probe });
      }
      // /admin-say 是「管理员说话」：不经过 QQ，直接当成一条来自控制台的入站消息，
      // 走完整条链路（白名单、策略、串行、模型）。模型照旧决定要不要开口。
      if (url === '/admin-say') {
        if (typeof onAdminSay !== 'function') {
          throw Object.assign(new Error('这个网关没有接管理员消息'), { status: 501 });
        }
        const said = await onAdminSay(payload);
        return answer(200, { ok: true, ...said });
      }
      // /recall：把一条还压在合并窗口里的话摘掉。窗口外的拦不住，返回里会说实话。
      if (url === '/recall') {
        if (typeof onRecall !== 'function') {
          throw Object.assign(new Error('这个网关没有接撤回'), { status: 501 });
        }
        const recalled = await onRecall(payload);
        return answer(200, { ok: true, ...recalled });
      }
      // /rest：群聊里歇一会儿。到点前她不被叫醒、也不读队列，说的话先攒着。
      // 注意这里回 200 + ok:false（"没歇成"是业务结果，不是 HTTP 故障），
      // 调用方要读 body.ok，别只看状态码。
      if (url === '/rest') {
        if (typeof onRest !== 'function') {
          throw Object.assign(new Error('这个网关没有接歇业'), { status: 501 });
        }
        const rested = await onRest(payload);
        return answer(200, { ok: rested?.ok === true, ...rested });
      }
      if (url === '/alarm') {
        if (typeof onAlarm !== 'function') {
          throw Object.assign(new Error('这个网关没有接闹钟'), { status: 501 });
        }
        const alarmed = await onAlarm(payload);
        return answer(200, { ok: alarmed?.ok === true, ...alarmed });
      }
      if (url === '/notebook') {
        if (typeof onNotebook !== 'function') {
          throw Object.assign(new Error('这个网关没有接手账'), { status: 501 });
        }
        const noted = await onNotebook(payload);
        return answer(200, { ok: noted?.ok === true, ...noted });
      }
      if (url === '/plugin-action') {
        if (typeof onPluginAction !== 'function') {
          throw Object.assign(new Error('这个网关没有接通用插件动作'), { status: 501 });
        }
        const out = await onPluginAction(payload);
        return answer(200, { ok: out?.ok === true, ...out });
      }
      if (url === '/reset-session') {
        if (typeof onResetSession !== 'function') {
          throw Object.assign(new Error('这个网关没有接会话重置'), { status: 501 });
        }
        const out = await onResetSession(payload);
        return answer(200, { ok: out?.ok !== false, ...(out && typeof out === 'object' ? out : {}) });
      }
      if (url === '/tea-room') {
        if (typeof onTeaRoom !== 'function') {
          throw Object.assign(new Error('这个网关没有接茶水间管理'), { status: 501 });
        }
        return answer(200, await onTeaRoom(payload ?? {}));
      }
      const result = await onSend(payload);
      return answer(200, { ok: true, ...result });
    } catch (error) {
      // 撞车：同一句刚说过。这里回 200 + ok:true + parts:0，
      // MCP 那边看到「已发过」+ 一句提醒就够了 —— 报 HTTP 错会被当成故障重试。
      if (error?.code === 'SEND_DUP') {
        return answer(200, {
          ok: true,
          parts: 0,
          warn: String(error?.message ?? '这句你刚说过，这轮先不说'),
        });
      }
      // 409 是「话本身没问题，但现在不知道该发给谁」——调用方该重试或换参数，
      // 和 500（发送本身失败）必须分开，否则模型会分不清该不该重试。
      const code = error?.code;
      const status = code === 'NO_TURN' || code === 'AMBIGUOUS' || code === 'NO_TARGET'
        ? 409
        : (error?.status ?? 500);
      answer(status, { ok: false, error: String(error?.message ?? error), code: code ?? null });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  if (!token) log('[gateway] ⚠️ 没配 token：本机上任何进程都能往这里投消息');
  const routes = ['/send'];
  if (onTestSend) routes.push('/test-send');
  if (onAdminSay) routes.push('/admin-say');
  if (onRecall) routes.push('/recall');
  if (onRest) routes.push('/rest');
  if (onAlarm) routes.push('/alarm');
  if (onNotebook) routes.push('/notebook');
  if (onPluginAction) routes.push('/plugin-action');
  if (onResetSession) routes.push('/reset-session');
  if (onTeaRoom) routes.push('/tea-room');
  if (onMcpAlive) routes.push('/mcp-alive');
  if (onMcpEvent) routes.push('/mcp-event');
  log(`[gateway] 已监听 http://${host}:${port}（POST ${routes.join(' ')}）`);

  return {
    url: `http://${host}:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
    server,
  };
}
