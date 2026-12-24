// 只读浏览 app.asar：node tools/asar.mjs --find system-prompt   |   node tools/asar.mjs <内部路径>
// 找不到默认位置时，用环境变量 ASAR_PATH 指定 app.asar 的完整路径。
import fs from 'node:fs';
import path from 'node:path';

const local = process.env.LOCALAPPDATA || '';
const ASAR = [
  process.env.ASAR_PATH,
  local && path.join(local, 'Programs', 'deepseek-harness', 'resources', 'app.asar'),
  local && path.join(local, 'deepseek-harness', 'resources', 'app.asar'),
].filter(Boolean).find((p) => fs.existsSync(p));
if (!ASAR) {
  console.log('没找到 app.asar，请用环境变量 ASAR_PATH 指定它的完整路径。');
  process.exit(1);
}
const fd = fs.openSync(ASAR, 'r');
const hb = Buffer.alloc(16);
fs.readSync(fd, hb, 0, 16, 0);
const jsonSize = hb.readUInt32LE(12);
const jb = Buffer.alloc(jsonSize);
fs.readSync(fd, jb, 0, jsonSize, 16);
const root = JSON.parse(jb.toString('utf8'));
const base = 16 + jsonSize;

function find(p) {
  let n = root;
  for (const k of p.split('/').filter(Boolean)) {
    if (!n.files || !n.files[k]) return null;
    n = n.files[k];
  }
  return n;
}

function read(p) {
  const e = find(p);
  if (!e || e.files) return null;
  const b = Buffer.alloc(e.size);
  fs.readSync(fd, b, 0, e.size, base + Number(e.offset));
  return b.toString('utf8');
}

const arg = process.argv[2];
if (!arg) {
  console.log('用法: node tools/asar.mjs --find <regex> | node tools/asar.mjs <内部路径>');
  process.exit(1);
}
if (arg === '--find') {
  const re = new RegExp(process.argv[3], 'i');
  const out = [];
  (function walk(n, p) {
    for (const k in n.files) {
      const e = n.files[k];
      const q = `${p}/${k}`;
      if (e.files) walk(e, q);
      else if (re.test(q)) out.push(q);
    }
  })(root, '');
  console.log(out.slice(0, 200).join('\n'));
  console.log(`\n(${out.length} 命中)`);
} else {
  const t = read(arg);
  console.log(t === null ? '(未找到)' : t);
}
