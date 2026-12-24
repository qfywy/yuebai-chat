#!/usr/bin/env node
// 命令行薄壳：preset 构建核心已放进 src/preset-builder.js（随 src/ 自动同步进 dist，桥内直接引用，不留 tools 特判）。
// CLI 参数与历史完全兼容：
//   node tools/build-preset.mjs [--card=roles/x.md] [--preset=room-abc-m1] [--agent=m1] [--group] [--test] [--friend-shell]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPreset, slicePersonaCore, cliMain } from '../src/preset-builder.js';

export { buildPreset, slicePersonaCore };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await cliMain();
}
