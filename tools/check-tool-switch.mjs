// 工具开关探针：真的起 MCP server，看关掉一个工具后清单和调用是不是一起变了。
// 会临时改 config.json.tools.disabled，跑完一定按原文恢复。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfgFile = path.join(root, 'config.json');
const original = fs.readFileSync(cfgFile, 'utf8');

function start() {
  const s = spawn(process.execPath, [path.join(root, 'src/mcp/server.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const pending = new Map();
  s.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const resolve = pending.get(msg.id);
      if (resolve) { pending.delete(msg.id); resolve(msg); }
    }
  });
  s.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));
  let seq = 0;
  const call = (method, params) => {
    seq += 1;
    const id = seq;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      s.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  return { s, call };
}

async function probe(label) {
  const { s, call } = start();
  await call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'probe' } });
  const list = await call('tools/list', {});
  const names = list.result.tools.map((t) => t.name);
  const look = await call('tools/call', { name: 'sticker_look', arguments: { name: 'x' } });
  s.kill();
  console.log(`${label}\n  清单: ${names.join(', ')}\n  sticker_look 调用: ${look.error ? `拒绝 —— ${look.error.message}` : '通过（参数错但工具在）'}`);
  return names;
}

try {
  await probe('[关之前]');

  const cfg = JSON.parse(original);
  cfg.tools = { ...(cfg.tools ?? {}), disabled: ['sticker_look'] };
  fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  console.log('\n已把 sticker_look 写进 tools.disabled');

  await probe('[关掉 sticker_look]');
} finally {
  fs.writeFileSync(cfgFile, original, 'utf8');
  console.log('\nconfig.json 已按原文恢复');

  await probe('[恢复之后]');
}
