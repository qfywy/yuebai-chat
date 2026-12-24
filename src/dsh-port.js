// 发现当前这个 DSH 实例的 API 端口。
//
// 为什么需要：DSH 桌面版每次启动挑的端口会变——旧桥实测 53302 → 59616，本机现在 50431。
// 桥只在启动时读一次地址，端口一变就永久连不上，日志里只有连接超时，表现成「她不回话了」。
//
// 判定口径照旧桥 sync-dsh-port：这台机器上 DSH 同时监听两个端口，一个是真正的 Web/API
// 面（未鉴权回 401），另一个是本地服务（任何路径都回 404）。所以候选端口必须逐个探，
// 只有 GET /api/agent/sessions 回 401 或 200 的才算。
//
// 和旧桥的区别：旧桥把新端口直接写回 config.json；这里不动用户的配置，只写一份缓存。
// 配置是给人看和改的，程序反复改写它会让 diff 变脏，也没法说明「这一行到底是谁写的」。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';

/** 桌面版的可执行文件名，含空格，所以 tasklist 的过滤串要按原样传。 */
const DSH_PROCESS = 'DeepSeek Harness.exe';

// 和 state-acl.js 同一个原因：本机 node 的 PATH 里没有 System32，裸写命令名会直接 ENOENT，
// 而且会被上层误报成「命令执行失败」，看不出是找不到文件。
const SYS_ROOT = process.env.SystemRoot || 'C:\\Windows';
function sysExe(name) {
  const full = path.join(SYS_ROOT, 'System32', name);
  return fs.existsSync(full) ? full : name;
}
const TASKLIST = sysExe('tasklist.exe');
const NETSTAT = sysExe('netstat.exe');

const API_PROBE_PATH = '/api/agent/sessions';
const DEFAULT_URL = 'http://127.0.0.1:3080';

function run(file, args, timeout = 15000) {
  try {
    const r = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout });
    if (r.error || typeof r.stdout !== 'string') return '';
    return r.stdout;
  } catch {
    return '';
  }
}

/** DSH 主进程的 PID 列表（没开就返回空数组）。 */
export function dshPids() {
  if (process.platform !== 'win32') return [];
  const out = run(TASKLIST, ['/FO', 'CSV', '/FI', `IMAGENAME eq ${DSH_PROCESS}`]);
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (m && m[1].toLowerCase() === DSH_PROCESS.toLowerCase()) pids.push(m[2]);
  }
  return pids;
}

/** 这些 PID 正在 LISTENING 的本机端口，从小到大。 */
export function listeningPorts(pids) {
  if (process.platform !== 'win32' || !pids.length) return [];
  const want = new Set(pids);
  const out = run(NETSTAT, ['-ano', '-p', 'TCP']);
  const ports = new Set();
  for (const line of out.split(/\r?\n/)) {
    //   TCP    127.0.0.1:50431    0.0.0.0:0    LISTENING    19856
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!m || !want.has(m[3])) continue;
    ports.add(Number(m[2]));
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * 这个端口是不是 DSH 的 API 面。
 * @returns {Promise<number|null>} 401（要鉴权）或 200（放行）时返回状态码，否则 null
 */
export function probeDshApi(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: API_PROBE_PATH,
      timeout: timeoutMs,
      headers: { accept: 'application/json' },
    }, (res) => {
      res.resume();
      resolve(res.statusCode === 401 || res.statusCode === 200 ? res.statusCode : null);
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/** 从任意地址里抠出端口号，抠不出来返回 0。 */
export function portOf(value) {
  try {
    return Number(new URL(String(value)).port) || 0;
  } catch {
    return 0;
  }
}

/**
 * 现场发现。
 * @param {{preferPort?: number}} options preferPort 命中时优先返回它（同时开着两个 DSH 窗口时别来回跳）
 * @returns {Promise<{port: number, url: string, code: number}|null>}
 */
export async function discoverDshPort({ preferPort = 0 } = {}) {
  const pids = dshPids();
  if (!pids.length) return null;

  const ports = listeningPorts(pids);
  if (!ports.length) return null;

  const hits = [];
  for (const port of ports) {
    const code = await probeDshApi(port);
    if (code) hits.push({ port, code, url: `http://127.0.0.1:${port}` });
  }
  if (!hits.length) return null;

  return hits.find((hit) => hit.port === preferPort) ?? hits[0];
}

/** 读缓存；文件坏了或没有就返回 null。 */
export function readPortCache(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const port = Number(raw?.port);
    if (!port) return null;
    return { port, url: String(raw.url || `http://127.0.0.1:${port}`), at: Number(raw.at) || 0 };
  } catch {
    return null;
  }
}

/** 写缓存（UTF-8 无 BOM）。 */
export function writePortCache(file, found) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ port: found.port, url: found.url, at: Date.now() }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * 决定这次该连哪个地址。三级：
 *   1. 缓存能用（**先探活**，避免缓存指向一个已经关掉的实例）
 *   2. 现场发现，顺手把缓存刷新
 *   3. 退回配置里写的地址（DSH 可能还没开，先按配置试，它起来后行为才可预期）
 *
 * @param {{configBaseUrl?: string, cacheFile?: string, log?: Function}} options
 * @returns {Promise<string>}
 */
export async function resolveBaseUrl({ configBaseUrl = '', cacheFile = '', log = () => {} } = {}) {
  const configured = String(configBaseUrl || '').replace(/\/+$/, '');
  const cached = cacheFile ? readPortCache(cacheFile) : null;

  if (cached && await probeDshApi(cached.port)) {
    log(`[dsh-port] 缓存端口 ${cached.port} 可用`);
    return cached.url;
  }
  if (cached) log(`[dsh-port] 缓存端口 ${cached.port} 已连不上，重新发现`);

  const found = await discoverDshPort({ preferPort: portOf(configured) || cached?.port || 0 });
  if (found) {
    if (cacheFile) writePortCache(cacheFile, found);
    log(`[dsh-port] 发现 DSH 端口 ${found.port}（探活 ${found.code}）`);
    return found.url;
  }

  log(`[dsh-port] 没找到正在运行的 DSH${configured ? `，先用配置里的 ${configured}` : '，也没有配置地址'}`);
  return configured || DEFAULT_URL;
}

// 作为脚本直接跑：node src/dsh-port.js
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isMain) {
  const found = await discoverDshPort();
  if (!found) {
    console.log('[dsh-port] 没有发现可用的 DSH 实例');
    process.exit(1);
  }
  console.log(`[dsh-port] ${found.url}（探活返回 ${found.code}）`);
  process.exit(0);
}
