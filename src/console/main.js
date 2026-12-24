// 控制台入口。日常只用它一个窗口：
//   · 它自己起时若桥没跑，会在后台把 guard 拉起来（不弹 cmd、不继承本窗口）
//   · 已经有控制台在跑时，它只把页面打开一次就退出，不会起第二个后端
//
//   node src/console/main.js              默认 4102，自动拉桥
//   node src/console/main.js --port=4103
//   node src/console/main.js --no-open    不自动开浏览器
//   node src/console/main.js --no-bridge  只管控制台，不动桥

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createConsoleServer } from './server.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const portArg = argv.find((a) => a.startsWith('--port='));
const port = Number(portArg?.split('=')[1]) || Number(process.env.YUEBAI_CHAT_CONSOLE_PORT) || Number(process.env.YUEBAI_CHAT_CONSOLE_PORT) || 4102;
const noOpen = argv.includes('--no-open');
const noBridge = argv.includes('--no-bridge');
const replaceOld = argv.includes('--replace');

const log = (...args) => console.log(...args);
const url = `http://127.0.0.1:${port}`;

function openBrowser(target) {
  try {
    // explorer.exe 是最可靠的开浏览器方式（cmd start / Start-Process 都有各自的问题）
    spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // 开不了就靠终端里打印的地址
  }
}

async function alreadyRunning(target) {
  try {
    const res = await fetch(`${target}/api/panels`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

function bridgeAlive() {
  try {
    const pid = Number(fs.readFileSync(path.join(ROOT, 'state', 'guard.pid'), 'utf8').trim());
    if (!Number.isFinite(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程在，只是没权限碰，那也算活着
    return error?.code === 'EPERM';
  }
}

function startBridge() {
  const guard = path.join(ROOT, 'src', 'guard.js');
  const child = spawn(process.execPath, [guard], {
    cwd: ROOT,
    // detached + ignore：桥必须独立于这个窗口。关掉控制台它还要继续跑。
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

// ① 单实例：已经在跑就只打开页面，不起第二个。
// 若带 --replace（控制台自我重启触发），先等旧进程释放端口再接管。
if (replaceOld) {
  for (let i = 0; i < 40; i += 1) {
    if (!(await alreadyRunning(url))) break;
    await new Promise((r) => setTimeout(r, 200));
  }
}
if (await alreadyRunning(url)) {
  log('');
  log(`  控制台已经在跑：${url}`);
  log('  这次只打开页面，没有起第二个后端。');
  log('');
  if (!noOpen) openBrowser(url);
  process.exit(0);
}

// ② 桥没跑就拉一个起来。等它写完 guard.pid 再往下走，页面首次加载就能看到「运行中」。
let startedBridge = null;
if (!noBridge && !bridgeAlive()) {
  const pid = startBridge();
  startedBridge = pid;
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    if (bridgeAlive()) break;
  }
}

const server = await createConsoleServer({ port, root: ROOT, log });

log('');
log(`  月白chat 设置页  ${server.url}`);
log(`  后端路由 ${server.routes.length} 条（api/ 目录里增删文件即时生效，刷新页面即可）`);
if (startedBridge) {
  log(`  桥没在跑，已在后台拉起 guard（pid ${startedBridge}），本窗口关掉它也不会停`);
} else if (noBridge) {
  log('  这次没有自动拉桥（--no-bridge）');
} else {
  log('  桥本来就在跑，这次只开控制台');
}
log('  关掉这个窗口 = 关掉控制台，桥不受影响');
log('');

if (!noOpen) openBrowser(server.url);

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  log(`[console] ${reason}，关闭中（桥不在这个窗口里，不会跟着停）…`);
  await server.close().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('收到 Ctrl+C'));
process.on('SIGTERM', () => shutdown('收到 SIGTERM'));
