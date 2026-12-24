#!/usr/bin/env node
// 从 dsh 的 cordis.patch.yml 里移除 yuebai-chat 的 MCP 条目。
//
// 历史：这条 MCP 原先由本脚本写进 profile，属于「全局挂载」——
// 结果所有会话（包括标准模式和私人会话）都能看到 send / sticker，
// 还会各起一份 MCP 进程。现在改挂到 yuebai-chat 这个 agent preset 里
// （见 tools/build-preset.mjs），只有跑该 preset 的会话才看得见。
//
// 所以本脚本的职责反过来了：不再注入，而是确保 profile 里没有这条。
// 幂等：跑几次都一样；区块不存在就直接退出。
//
// 用法：
//   node tools/setup-dsh.mjs                 # 清理 desktop profile
//   node tools/setup-dsh.mjs --profile=xxx
//   node tools/setup-dsh.mjs --dry-run       # 只打印，不落盘

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BEGIN = '# === yuebai-chat MCP BEGIN ===';
const END = '# === yuebai-chat MCP END ===';
const ID = 'mcp-yuebai-chat';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const profile = (argv.find((a) => a.startsWith('--profile='))?.split('=')[1] ?? '').trim() || 'desktop';

const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
const patchFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');

const say = (line) => console.log(line);
const fail = (message) => {
  console.error(`✖ ${message}`);
  process.exit(1);
};

if (!fs.existsSync(patchFile)) {
  fail(`找不到 ${patchFile}\n  确认 profile 名对不对（当前用的是 "${profile}"），或 DSH_HOME 环境变量。`);
}

const original = fs.readFileSync(patchFile, 'utf8').replace(/^\uFEFF/, '');
const lines = original.split(/\r?\n/);

const beginAt = lines.findIndex((line) => line.trim() === BEGIN);
const endAt = lines.findIndex((line) => line.trim() === END);

if (beginAt >= 0 && endAt < 0) fail(`${patchFile} 里有 BEGIN 却没有 END，先手工修一下，避免把它写坏`);
if (endAt >= 0 && beginAt < 0) fail(`${patchFile} 里有 END 却没有 BEGIN，同上`);

if (beginAt < 0) {
  // 区块没了，但仍可能留着一份手写的同名条目；一并报出来，交回给人判断。
  const manual = lines.findIndex((line) => new RegExp(`^\\s*-\\s*id:\\s*${ID}\\s*$`).test(line));
  if (manual >= 0) {
    fail(`${patchFile} 第 ${manual + 1} 行还有一份手写的 ${ID}（不在受管区块里），请手工删掉。`);
  }
  say(`已是最新：${patchFile}（没有 ${ID}）`);
  process.exit(0);
}

// 连同区块前面的空行一起删，避免留下连续的空白。
let from = beginAt;
while (from > 0 && lines[from - 1].trim() === '') from -= 1;

const next = [...lines.slice(0, from), ...lines.slice(endAt + 1)].join('\n').replace(/\n{3,}/g, '\n\n');

if (dryRun) {
  say(`[dry-run] 会从 ${patchFile} 删掉第 ${from + 1}–${endAt + 1} 行：\n`);
  say(lines.slice(from, endAt + 1).join('\n'));
  process.exit(0);
}

// 先备份再写。这份文件是 dsh 的命门，写坏了工具全丢。
const backup = `${patchFile}.bak-remove-mcp-${Date.now()}`;
try { fs.copyFileSync(patchFile, backup); } catch {}

fs.writeFileSync(patchFile, next, 'utf8');
say(`✔ ${patchFile}`);
say(`  已移除 ${ID}（第 ${from + 1}–${endAt + 1} 行）`);
say(`  备份:    ${backup}`);
say('');
say('重启 dsh 后生效；之后这条 MCP 只随 yuebai-chat preset 启动。');
