// 运行副本自检：启动时比一下「仓库里的 src」和「我正在跑的那份 src」。
//
// 为什么需要它：exe 跑的是 dist\yuebai-chat\src，改的是根 src，中间靠一条
// `npm run sync` 连着。而「改了必须记得同步」这种约定迟早会漏一次 ——
// 漏了的表现是「明明改了却没生效」，人会先怀疑代码，再怀疑缓存，最后才想到这条。
//
// 做法是把它变成程序自己的检查：guard 每次拉起子进程之前先跑一遍，
// 不一致就当场复制。这样「重启一次」就必然跑到最新代码，不用谁记得。
//
// 判「一不一致」用逐字节比对，不用 mtime。mtime 会被复制、解压、git checkout、
// 杀软扫描改掉，两个方向都会骗人；而这里总共几十个文件、几百 KB，读一遍是毫秒级的事。
//
// 覆盖之前先把被冲掉的旧文件存一份到 state/sync-backup/（只留最近一次）。
// 万一有人在 dist 里临时改过东西做试验，至少还捞得回来。
//
// 只认一种布局：<repo>/dist/yuebai-chat。别的情形（直接跑根 src、或打包后换了目录）
// 一律什么都不做，宁可不同步，也不要往奇怪的路径里写文件。

import fs from 'node:fs';
import path from 'node:path';

/** 两个文件内容是否完全一样。目标不存在、读不了，都算「不一样」。 */
function sameBytes(a, b) {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile()) return false;
    if (sa.size !== sb.size) return false;
    if (sa.size === 0) return true;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

function planChanges(from, to, rel, plan, { skipDirNames = [] } = {}) {
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    if (ent.isDirectory() && skipDirNames.includes(ent.name)) continue;
    const s = path.join(from, ent.name);
    const d = path.join(to, ent.name);
    const r = path.join(rel, ent.name);
    if (ent.isDirectory()) {
      planChanges(s, d, r, plan, { skipDirNames });
    } else if (ent.isFile()) {
      if (sameBytes(s, d)) continue;
      // 先只记账不复制：备份要在覆盖之前读，否则备份出来的就是新内容了
      plan.push({ from: s, to: d, rel: r, existed: fs.existsSync(d) });
    }
  }
}

/**
 * @returns {{ synced: number, repoRoot: string|null, reason: string, files: string[], overwritten: string[] }}
 *   reason: 'ok' 已比对 / 'not-dist' 不在打包布局里 / 'no-src' 找不到仓库源码
 *   files: 这一轮复制过去的文件
 *   overwritten: 其中「dist 里原本有一份、被冲掉」的文件
 */
export function autoSyncDist({ root, log = null, backup = true } = {}) {
  const here = path.resolve(String(root ?? '.'));
  const result = { synced: 0, repoRoot: null, reason: 'not-dist', files: [], overwritten: [] };

  if (path.basename(here) !== 'yuebai-chat' || path.basename(path.dirname(here)) !== 'dist') {
    return result;
  }
  const repoRoot = path.dirname(path.dirname(here));
  const srcFrom = path.join(repoRoot, 'src');
  if (!fs.existsSync(srcFrom)) {
    result.reason = 'no-src';
    return result;
  }

  result.repoRoot = repoRoot;
  result.reason = 'ok';

  const plan = [];
  planChanges(srcFrom, path.join(here, 'src'), 'src', plan);
  // 插件代码要同步，但 plugins/<id>/data 是运行时数据（记忆库、交接单、开关表），绝不覆盖
  const pluginsFrom = path.join(repoRoot, 'plugins');
  if (fs.existsSync(pluginsFrom)) {
    planChanges(pluginsFrom, path.join(here, 'plugins'), 'plugins', plan, { skipDirNames: ['data'] });
  }

  const stale = plan.filter((p) => p.existed);
  result.files = plan.map((p) => p.rel);
  result.synced = plan.length;
  result.overwritten = stale.map((p) => p.rel);

  // 先把要冲掉的旧文件存一份（只留最近一次），再覆盖
  if (backup && stale.length) {
    const backupDir = path.join(here, 'state', 'sync-backup');
    let saved = 0;
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
      for (const p of stale) {
        const dst = path.join(backupDir, p.rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(p.to, dst);
        saved += 1;
      }
    } catch (error) {
      log?.(`[sync] 旧文件没备份成功：${error?.message ?? error}`);
    }
    if (saved) log?.(`[sync] 冲掉的旧版留在 state/sync-backup/（${saved} 个）：${result.overwritten.slice(0, 8).join(', ')}`);
  }

  for (const p of plan) {
    fs.mkdirSync(path.dirname(p.to), { recursive: true });
    fs.copyFileSync(p.from, p.to);
  }

  if (log && plan.length) log(`[sync] 源码和运行副本不一致，已同步 ${plan.length} 个文件`);
  return result;
}
