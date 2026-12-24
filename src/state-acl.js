// state/ 与 config.json 的权限收紧。guard 和手动脚本共用这一份实现。
//
// 这套逻辑在旧系统里被两个 bug 反复破坏过，这里只保留纠正后的版本，并把原因留在注释里，
// 免得以后有人按"看起来更简洁"的写法改回去：
//
//   bug 1：icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T
//          (OI)(CI) 是**目录专用**的继承标志，套到 /T 展开出来的**文件**上会失败，而同一句
//          里的 /inheritance:r 已经把文件的继承 ACE 摘掉了 —— 净结果是子文件 DACL 被清空，
//          连属主自己都读不了。旧桥实测：state/ 下 50 个子文件变成空 DACL，桥接读不到
//          自己的控制台令牌，而启动日志只报「未能收紧权限」，完全看不出已经造成了破坏。
//   bug 2：回读自检用 /\(I\)/.test(整段输出) 判断继承链是否断干净。DSH 沙箱会把工作区
//          标记为 Low 完整性，而 "Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)"
//          这一行**永远**带 (I)，于是「已收紧」被误判成「未收紧」，每次启动都重跑一遍
//          上面那条破坏性命令。
//
// 结论：授权与摘继承必须分开做，且先授权再摘；自检必须排除 Mandatory Label 行。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Authenticated Users = S-1-5-11，BUILTIN\Users = S-1-5-32-545，Everyone = S-1-1-0。
// 用 SID 而不是名字：内置组的显示名会随系统语言变，SID 不会。
const PERMISSIVE_SIDS = ['*S-1-5-11', '*S-1-5-32-545', '*S-1-1-0'];

// icacls 必须是绝对路径。本机 node 的 PATH 里没有 System32（实测 false），
// 写裸 'icacls' 会直接 ENOENT —— 这就把「权限已收紧」伪装成了「收紧失败」。
const ICACLS = (() => {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const full = path.join(root, 'System32', 'icacls.exe');
  return fs.existsSync(full) ? full : 'icacls';
})();

/** icacls 的可执行封装（统一超时与隐藏窗口）。 */
export function icacls(args, timeout = 30000) {
  return spawnSync(ICACLS, args, { encoding: 'utf8', timeout, windowsHide: true });
}

/**
 * icacls 输出里是否还有**继承来的权限** ACE。
 *
 * 必须排除 Mandatory Label 行：那不是权限，而且打过 Low 完整性标签后它永远带 (I)。
 */
export function hasInheritedPermissionAce(icaclsOutput) {
  return String(icaclsOutput ?? '')
    .split(/\r?\n/)
    .filter((line) => !/Mandatory Label/i.test(line))
    .some((line) => /\(I\)/.test(line));
}

/** 是否还有本机任意已登录用户可读的宽松主体授权。 */
export function hasPermissiveTrustee(icaclsOutput) {
  return /Authenticated Users|BUILTIN\\Users|\bEveryone\b/i.test(String(icaclsOutput ?? ''));
}

/**
 * 目标路径的权限是否已收紧：既没有继承来的权限 ACE，也没有宽松主体。
 * @param {string} target 目录或文件路径
 */
export function isHardened(target) {
  if (process.platform !== 'win32') {
    try {
      return (fs.statSync(target).mode & 0o077) === 0;
    } catch {
      return false;
    }
  }
  const res = icacls([target], 10000);
  if (res.error || res.status !== 0) return false;
  return !hasInheritedPermissionAce(res.stdout) && !hasPermissiveTrustee(res.stdout);
}

/**
 * 收紧一个**目录**及其整棵子树的权限。
 *
 * 五步，缺一不可，顺序也不能换：
 * @param {string} dir 目标目录
 * @returns {{ok: boolean, detail: string}}
 */
export function hardenDir(dir) {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
      return { ok: true, detail: 'chmod 700' };
    } catch (error) {
      return { ok: false, detail: error?.message ?? String(error) };
    }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '无法确定当前用户名（%USERNAME% 为空）' };

  const steps = [
    // 1. 先给自己显式授权。必须在摘继承之前——否则 /inheritance:r 之后可能短暂成为空 DACL。
    //    这一步刻意与旧桥的顺序不同（旧桥先摘继承再授权，留下了空 DACL 的窗口）。
    [dir, '/Q', '/grant:r', `${user}:F`, '/grant:r', 'SYSTEM:F', '/grant:r', 'Administrators:F'],
    // 2. 摘掉从父目录继承来的 ACE，保留上一步刚加的显式 ACE。
    [dir, '/inheritance:r', '/C', '/Q'],
    // 3. 按 SID 删除宽松主体，覆盖整棵子树。
    [dir, '/remove:g', ...PERMISSIVE_SIDS, '/T', '/C', '/Q'],
    // 4. 对子树的**每一个**条目显式授权。刻意不带 (OI)(CI)：那是目录专用标志，
    //    套到文件上会失败，而第 2 步已经摘掉了文件的继承 ACE —— 就是 bug 1。
    [dir, '/T', '/C', '/Q', '/grant', `${user}:F`, '/grant', 'SYSTEM:F', '/grant', 'Administrators:F'],
    // 5. 给目录补一份可继承 ACE，让以后新建的文件自动拿到权限。只对目录，且不带 /T。
    [dir, '/Q', '/grant', `${user}:(OI)(CI)F`,
      '/grant', 'SYSTEM:(OI)(CI)F', '/grant', 'Administrators:(OI)(CI)F']
  ];

  for (const args of steps) {
    const res = icacls(args);
    if (res.error) return { ok: false, detail: res.error.message };
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    // /C 让 icacls 跳过失败项继续处理，即使全失败退出码仍是 0，所以必须看输出。
    if (/access is denied/i.test(out)) {
      return { ok: false, detail: out.split('\n').filter(Boolean).slice(-3).join(' / ') };
    }
  }

  // 自检：属主必须仍能读到目录内容。这是专门用来兜住 bug 1 的——
  // 那种破坏会让 icacls 全程返回成功，只有真的读一次才发现目录已经废了。
  try {
    fs.readdirSync(dir);
  } catch (error) {
    return { ok: false, detail: `收紧后目录已不可读，请检查 ACL（${error?.message ?? error}）` };
  }
  return { ok: true, detail: 'icacls' };
}

/**
 * 收紧一个**文件**的权限（凭据文件用；文件不能带 (OI)(CI)）。
 * @param {string} file 目标文件
 */
export function hardenFile(file) {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
      return { ok: true, detail: 'chmod 600' };
    } catch (error) {
      return { ok: false, detail: error?.message ?? String(error) };
    }
  }
  const user = process.env.USERNAME;
  if (!user) return { ok: false, detail: '无法确定当前用户名（%USERNAME% 为空）' };
  const res = icacls([file, '/inheritance:r',
    '/grant:r', `${user}:F`, '/grant:r', 'SYSTEM:F', '/grant:r', 'Administrators:F', '/C', '/Q']);
  if (res.error) return { ok: false, detail: res.error.message };
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (/access is denied/i.test(out)) {
    return { ok: false, detail: out.split('\n').filter(Boolean).slice(-2).join(' / ') };
  }
  return { ok: true, detail: 'icacls' };
}

/**
 * 给人看的手动收紧命令（失败降级时打印）。
 *
 * 必须是**安全**的那一版：把 (OI)(CI) 授权和 /T 混在同一句里会把子文件 DACL 清空。
 */
export function manualDirCommand(dir) {
  if (process.platform !== 'win32') return `chmod -R go-rwx "${dir}"`;
  const d = `"${dir}"`;
  return [
    `"${ICACLS}" ${d} /Q /grant:r "%USERNAME%:F" /grant:r "SYSTEM:F" /grant:r "Administrators:F"`,
    `"${ICACLS}" ${d} /inheritance:r /C /Q`,
    `"${ICACLS}" ${d} /remove:g "*S-1-5-11" "*S-1-5-32-545" "*S-1-1-0" /T /C /Q`,
    `"${ICACLS}" ${d} /T /C /Q /grant "%USERNAME%:F" /grant "SYSTEM:F" /grant "Administrators:F"`,
    `"${ICACLS}" ${d} /Q /grant "%USERNAME%:(OI)(CI)F" /grant "SYSTEM:(OI)(CI)F" /grant "Administrators:(OI)(CI)F"`
  ].join('\n             ');
}

/**
 * 把本项目运行时要保护的东西收一遍：state/ 整棵树 + config.json。
 *
 * 失败**绝不阻断**启动，只打印一条可复制的手动命令。理由和旧桥一样：权限收紧是加固，
 * 不是启动的前置条件；把它做成硬失败，会让一次 UAC 取消把整个桥卡死。
 *
 * @param {{root: string, quiet?: boolean}} options
 * @returns {{ok: boolean, open: number}}
 */
export function hardenRuntime({ root, quiet = false } = {}) {
  const say = (msg) => { if (!quiet) console.log(msg); };
  const always = (msg) => console.log(msg);

  // config.json 里是真实的 OneBot accessToken —— 拿到它等于拿到 QQ 号的收发控制权。
  // 它和 state/ 一样在仓库树里、继承来的 ACE 同样对本机用户可读，所以一并收紧。
  const secrets = ['config.json']
    .map((name) => path.join(root, name))
    .filter((file) => fs.existsSync(file));

  let open = 0;
  for (const file of secrets) {
    const label = path.relative(root, file);
    if (isHardened(file)) { say(`[acl] ${label} 已收紧，无需处理`); continue; }
    const result = hardenFile(file);
    if (result.ok) always(`[acl] ✅ 已收紧 ${label}（只保留当前用户 / SYSTEM / Administrators）`);
    else { open += 1; always(`[acl] ⚠️ 未能收紧 ${label}（${result.detail}）`); }
  }

  const stateDir = path.join(root, 'state');
  if (!fs.existsSync(stateDir)) { say(`[acl] state/ 还不存在：${stateDir}`); return { ok: open === 0, open }; }
  if (isHardened(stateDir)) { say(`[acl] state/ 已收紧，无需处理：${stateDir}`); return { ok: open === 0, open }; }

  always('[acl] state/ 权限未收紧：里面的会话令牌和完整聊天记录，本机任何已登录用户都能读到。');
  always(`[acl] 正在尝试收紧：${stateDir}`);

  const result = hardenDir(stateDir);
  if (result.ok) {
    always('[acl] ✅ 已收紧 state/（只保留当前用户 / SYSTEM / Administrators）');
    return { ok: open === 0, open };
  }

  always(`[acl] ⚠️ 未能收紧（${result.detail}）。桥照常启动，但这台机器上的其他登录用户可能读到 state/ 里的令牌与聊天记录。`);
  always('[acl] 你可以手动执行下面这几条（管理员终端，一次即可）：');
  always(`             ${manualDirCommand(stateDir)}`);
  return { ok: false, open };
}

// 作为脚本直接跑：node src/state-acl.js [--quiet]
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isMain) {
  hardenRuntime({
    root: path.resolve(import.meta.dirname, '..'),
    quiet: process.argv.includes('--quiet')
  });
  // 失败也 exit 0：这是加固，不是启动前置条件。
  process.exit(0);
}
