// 启停。控制台是独立进程，所以它能安全地杀掉桥再拉起来 —— 自己不会被连带。
//
// 起的方式必须和你在资源管理器里双击 start.bat 完全一致（explorer.exe），
// 因为 Start-Process / cmd start 起的窗口会被外层 job 回收，桥跟着死。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { guardStatus, readJson } from '../lib.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sysbin(name) {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);
}

function killTree(pid) {
  return new Promise((resolve) => {
    const child = spawn(sysbin('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    child.on('close', (code) => resolve(code));
    child.on('error', () => resolve(-1));
  });
}

export default {
  id: 'control',
  routes: [
    {
      method: 'POST',
      path: '/api/control',
      async handler({ root, body, log }) {
        const action = body?.action;
        if (action === 'start') return startBridge(root, log);
        if (action === 'stop') return stopBridge(root, log);
        if (action === 'restart') {
          await stopBridge(root, log);
          await sleep(2500);
          return startBridge(root, log);
        }
        const error = new Error('action 只能是 start / stop / restart');
        error.status = 400;
        throw error;
      },
    },
    {
      // 重启控制台自身（重载 src/console/api/*.js 路由），不动桥进程。
      method: 'POST',
      path: '/api/console/restart',
      async handler({ root, url, log }) {
        const port = Number(url?.port) || Number(process.env.YUEBAI_CHAT_CONSOLE_PORT) || 4102;
        const entry = path.join(root, 'src', 'console', 'main.js');
        const child = spawn(
          process.execPath,
          [entry, '--no-open', '--no-bridge', '--replace', `--port=${port}`],
          { cwd: root, detached: true, stdio: 'ignore', windowsHide: true },
        );
        child.unref();
        log?.(`[console] 收到重启控制台请求，已拉起新进程 pid ${child.pid}（port ${port}），旧进程即将退出`);
        setTimeout(() => process.exit(0), 250);
        return { ok: true, pid: child.pid, port, message: '控制台正在重启，约 2 秒后自动刷新页面…' };
      },
    },
    {
      // 一键测试投递：不经过模型，直接让桥按真实链路发一条到白名单里的会话。
      // 它验证的是「桥 → adapter → QQ」那一段 —— 模型那一段还没跑，所以这条和
      // 真回复走的不是同一趟车，看到「测试成功」只说明下发链路通，不说明模型会说话。
      method: 'POST',
      path: '/api/test-send',
      async handler({ root, body, log }) {
        const text = String(body?.text ?? '').trim();
        if (!text) {
          const error = new Error('要发的内容是空的');
          error.status = 400;
          throw error;
        }
        const payload = { text };
        // target 是手输的会话 id；留空就让 core 自己挑（在途 → 聊过 → 白名单唯一）。
        if (body?.target) payload.target = String(body.target).trim();
        return callGateway(root, '/test-send', payload, log);
      },
    },
    {
      // 管理员消息：绕过 QQ，把一句话当成「控制台管理员说的」送进某个会话，
      // 之后的所有动作（要不要回、回什么）仍然归模型。它是「直接跟模型对话」，
      // 不是「替模型发消息」—— 后者是上面那个测试投递。
      method: 'POST',
      path: '/api/admin-say',
      async handler({ root, body, log }) {
        const text = String(body?.text ?? '').trim();
        if (!text) {
          const error = new Error('要对模型说什么？');
          error.status = 400;
          throw error;
        }
        const payload = { text };
        // target 是手输的会话 id；留空就让 core 自己挑（在途 → 聊过 → 白名单唯一）。
        if (body?.target) payload.target = String(body.target).trim();
        return callGateway(root, '/admin-say', payload, log);
      },
    },
    {
      // 撤回一条还没送进 dsh 的话。合并窗口内是真的能拦住（core 会从待发队列里摘掉），
      // 窗口外只能说「聊天记录删了，但那轮已经发出去了」。
      method: 'POST',
      path: '/api/recall',
      async handler({ root, body, log }) {
        const payload = {};
        if (body?.messageId) payload.messageId = String(body.messageId);
        if (body?.at) payload.at = Number(body.at);
        if (!payload.messageId && !payload.at) {
          const error = new Error('要撤回哪一条？给 messageId 或 at');
          error.status = 400;
          throw error;
        }
        return callGateway(root, '/recall', payload, log);
      },
    },
  ],
};

/**
 * 往桥的网关打一条 POST。控制台是独立进程，动桥只能走 HTTP；
 * 地址和 token 一律从 config.json 现读 —— 热改了配置这里也跟着变，不用重启控制台。
 */
async function callGateway(root, routePath, payload, log) {
  const cfg = readJson(path.join(root, 'config.json'), {}) ?? {};
  const gw = cfg.gateway ?? {};
  const host = String(gw.host ?? '127.0.0.1');
  const port = Number(gw.port) || 4101;

  let res;
  try {
    res = await fetch(`http://${host}:${port}${routePath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${String(gw.token ?? '')}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const e = new Error(`网关 ${host}:${port} 连不上（桥没在跑？）：${error.message}`);
    e.status = 502;
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data?.error ?? `网关返回 HTTP ${res.status}`);
    e.status = 400;
    e.code = data?.code ?? null;
    throw e;
  }
  log?.(`[console] ${routePath} → ${data.to ?? data.key ?? '?'}`);
  return data;
}

async function startBridge(root, log) {
  const guard = guardStatus(root);
  if (guard.running) {
    return { ok: false, code: 'ALREADY_RUNNING', message: `已经在跑（guard ${guard.pid}）`, guard };
  }

  // 和控制台自己的启动用同一套：detached + 不继承输出 → 不弹 cmd 窗口。
  // start.bat 留着当「手动开一个能看实时日志的窗口」，日常不用它。
  const entry = path.join(root, 'src', 'guard.js');
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  log?.(`[console] 已发起启动（无窗口）guard.js pid ${child.pid}`);

  // 等 guard 写出 pid 再回话，前端就不用立刻轮询一个「还不知道」的状态。
  for (let i = 0; i < 12; i += 1) {
    await sleep(500);
    const now = guardStatus(root);
    if (now.running) return { ok: true, guard: now, waitedMs: (i + 1) * 500 };
  }
  return { ok: true, pending: true, message: '已发起启动，但 6 秒内没看到 guard（看日志？）' };
}

async function stopBridge(root, log) {
  const guard = guardStatus(root);
  if (!guard.pid) return { ok: true, message: '本来就没在跑' };

  const code = await killTree(guard.pid);
  log?.(`[console] taskkill ${guard.pid} → ${code}`);

  // 清理 pid 文件：guard 被 taskkill 强杀时它自己的 exit handler 不会跑，
  // 留着陈旧文件会让 start.bat 以为「已经有一个在跑」而拒绝启动。
  try {
    fs.unlinkSync(path.join(root, 'state', 'guard.pid'));
  } catch {
    /* 已经没了就算了 */
  }

  await sleep(500);
  return { ok: code === 0, code, killedPid: guard.pid };
}
