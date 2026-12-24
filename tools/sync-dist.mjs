#!/usr/bin/env node
// 一键把仓库根的 src/ 与 plugins/（跳过 data/、state/、config.json）同步到 dist/yuebai-chat/，
// 并根据改动文件路径提示需要重启哪些进程（桥 / 控制台 / DSH）。

import path from 'node:path';
import { autoSyncDist } from '../src/core/selfsync.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_ROOT = path.join(REPO_ROOT, 'dist', 'yuebai-chat');

const res = autoSyncDist({ root: DIST_ROOT, log: console.log, backup: true });

if (res.reason !== 'ok') {
  console.error(`[sync-dist] 未执行同步（reason=${res.reason}）：${DIST_ROOT}`);
  process.exit(1);
}

if (!res.synced) {
  console.log('[sync-dist] dist/yuebai-chat 已与源码完全一致，无需同步。');
  process.exit(0);
}

console.log(`\n已同步 ${res.synced} 个文件到 dist/yuebai-chat/：`);
for (const f of res.files) {
  console.log(`  · ${f}`);
}

const norm = res.files.map((f) => f.replace(/\\/g, '/'));
const needConsole = norm.some((f) => f.startsWith('src/console/') && !f.startsWith('src/console/public/'));
const needBridge = norm.some((f) => f.startsWith('src/') && !f.startsWith('src/console/'));
const needDsh = norm.some((f) => f.startsWith('src/mcp/') || f.endsWith('/manifest.json') || f.endsWith('/toy.json'));
const pluginCodeChanged = norm.some((f) => f.startsWith('plugins/'));

console.log('\n建议重启提示：');
if (needBridge) console.log('  - 桥接进程（4101/4103）：需在控制台「控制」页点一次重启');
if (needConsole) console.log('  - 控制台（4102）：后端 API 有变动，需重启控制台进程');
if (needDsh) console.log('  - DSH：MCP 工具定义或插件清单有变动，若要让模型看到新工具需重启 DSH');
if (!needBridge && !needConsole && !needDsh && pluginCodeChanged) {
  console.log('  - 仅插件脚本变动：在控制台重启桥（或停用再启用对应插件）即可生效');
}
if (!needBridge && !needConsole && !needDsh && !pluginCodeChanged) {
  console.log('  - 仅静态前端文件变动：直接刷新浏览器页面即可生效');
}
