// 守护：崩了就重启，连续快速崩 5 次就停下等人。
// 旧桥 用 start.bat 的 :loop 干这件事；这里用 JS 做，能看懂退出码、跨平台、不依赖 cmd 的怪脾气。
//
// 三条规则：
//   1. code 0 视为「正常退出」（比如 Ctrl+C 走了优雅退出），不重启。
//   2. 活过 1 分钟才算「没崩」，快速崩溃计数清零。
//   3. 连续 5 次没活过 1 分钟，停止重启 —— 那是配置或依赖坏了，重启一万次也没用。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { preflight } from './preflight.js';
import { hardenRuntime } from './state-acl.js';
import { createLogTee } from './core/logtee.js';
import { autoSyncDist } from './core/selfsync.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENTRY = path.join(ROOT, 'src', 'main.js');
const STATE = path.join(ROOT, 'state');
const PID_FILE = path.join(STATE, 'guard.pid');

// guard 的话也进同一份日志。它现在可能在「无窗口」方式下运行（由控制台在后台拉起），
// 那时 stdout 是空的 —— 不接进文件的话，「连续崩 5 次停止重启」这种关键结论会一句不留。
// rawLog 在这里就把原始 console.log 绑下来，不能再走 console.log 自己（否则递归）。
const rawLog = console.log.bind(console);
console.log = createLogTee({ file: path.join(STATE, 'bridge.log'), out: rawLog });
console.error = console.log;

const RESTART_DELAY_MS = 5000;
const STABLE_UPTIME_MS = 60000;
const MAX_FAST_CRASHES = 5;

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 1. 体检。配置坏了在这里就报出来，绝不进入重启循环 —— 否则真实错误会被 5 份相同的
//    日志稀释，这正是旧桥 start.bat 当初加 preflight 的原因。
const check = preflight({ root: ROOT });
if (!check.ok) {
  console.error('[guard] 启动前体检没通过，直接退出（不进重启循环）：');
  for (const error of check.errors) console.error(`  ❌ ${error}`);
  process.exit(1);
}
for (const warning of check.warnings) console.warn(`[guard] ⚠️ ${warning}`);

// 2. 收紧权限。state/turns.jsonl 是完整聊天记录，config.json 里是 QQ 号的 accessToken。
//    失败只警告、不阻断，理由见 state-acl.js 的 hardenRuntime。
hardenRuntime({ root: ROOT, quiet: true });

// 3. 单实例：两条桥挂同一个 QQ 号会双回复，必须挡住。
fs.mkdirSync(STATE, { recursive: true });
if (fs.existsSync(PID_FILE)) {
  const old = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  if (old && old !== process.pid && isAlive(old)) {
    console.error(`[guard] 已经有一个 guard 在跑（PID ${old}）。两条桥会抢同一个号，先停掉它。`);
    process.exit(2);
  }
}
fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
process.on('exit', () => { try { fs.unlinkSync(PID_FILE); } catch {} });

let child = null;
let stopping = false;
let fastCrashes = 0;

function start() {
  // 每次拉起子进程前先对一次源码：跑的是 dist 副本时，仓库 src 更新过就先复制过去。
  // 放在 spawn 之前，子进程加载到的就是新的；这样「改完重启一次」就够，不用记着 sync。
  // 不在 dist 布局里（直接跑仓库 src）时它什么都不做。
  try {
    const synced = autoSyncDist({ root: ROOT, log: rawLog });
    if (synced.synced) rawLog('[guard] 上面这些是自动同步的，本次启动就跑新代码');
  } catch (error) {
    // 同步失败不能拦住启动：跑旧代码也比完全起不来强，而且原因已经写进日志了。
    rawLog(`[guard] ⚠️ 自动同步失败，这次跑的是运行副本里的旧代码：${error?.message ?? error}`);
  }

  const startedAt = Date.now();
  console.log(`[guard] 启动 ${path.relative(ROOT, ENTRY)}`);
  // windowsHide：由控制台（无窗口方式）拉起时，别给子进程另开一个 cmd 窗口。
  // 在真实终端里手跑 npm run guard 时本来就有控制台，这个参数不生效，输出照看不误。
  child = spawn(process.execPath, [ENTRY], { cwd: ROOT, stdio: 'inherit', env: process.env, windowsHide: true });
  try {
    fs.writeFileSync(path.join(STATE, 'bridge-boot.json'), JSON.stringify({ startedAt, pid: child.pid ?? null }) + '\n', 'utf8');
  } catch { /* ignore */ }

  child.on('error', (error) => {
    console.error(`[guard] 子进程启动失败：${error.message}`);
  });

  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;

    const uptimeMs = Date.now() - startedAt;
    const crashed = code !== 0 || signal != null;

    if (!crashed) {
      console.log('[guard] 子进程正常退出（code 0），不再重启。');
      process.exit(0);
    }

    if (uptimeMs >= STABLE_UPTIME_MS) fastCrashes = 0;
    fastCrashes += 1;

    if (fastCrashes >= MAX_FAST_CRASHES) {
      console.error(`[guard] 连续 ${fastCrashes} 次没活过 ${STABLE_UPTIME_MS / 1000} 秒，停止重启。`);
      console.error('[guard] 上面那几行报错就是原因。修好后再跑 npm run guard。');
      process.exit(1);
    }

    console.log(`[guard] 子进程退出（code ${code}${signal ? ` / ${signal}` : ''}），第 ${fastCrashes} 次，${RESTART_DELAY_MS}ms 后重启`);
    setTimeout(start, RESTART_DELAY_MS);
  });
}

function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  console.log(`[guard] ${reason}，等子进程自己退出（最多 3 秒）…`);
  if (!child) { process.exit(0); return; }
  // 不主动发信号：Windows 下 Ctrl+C 是广播给整个控制台进程组的，子进程自己会收到并优雅退出。
  setTimeout(() => {
    if (child) { try { child.kill('SIGKILL'); } catch {} }
    process.exit(0);
  }, 3000);
}

process.on('SIGINT', () => shutdown('收到 Ctrl+C'));
process.on('SIGTERM', () => shutdown('收到 SIGTERM'));

start();
