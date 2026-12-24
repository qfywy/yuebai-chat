// 把某个房间的聊天历史导出来：一份给人看的 Markdown，一份原样的 jsonl。
//
// 用法：
//   node tools/export-room-history.mjs --room=main --out-md=... --out-jsonl=...
//   node tools/export-room-history.mjs --room=main --out-md=x.md            # 只要 md
//   不带 --room 时导出 main。
//   --since=20:21            只要这个时刻之后的（取今天本地日期）
//   --since=2026-12-09T20:21 指定某天某时刻之后
//
// 数据源是 state/webchat-history.jsonl（4103 那份），不是 turns.jsonl ——
// 后者是账本，只有轮次和用量，没有正文。

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const argOf = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const roomId = argOf('room', 'main');
const src = argOf('src', path.join(root, 'state', 'webchat-history.jsonl'));
const outMd = argOf('out-md', null);
const outJsonl = argOf('out-jsonl', null);

// --since：只取这个时刻之后的。给「HH:MM」就按今天算，给完整时间就按那个时间算。
// 导出经常是「把刚才那一段给我」，所以默认按本地时间理解，不做时区换算。
const sinceArg = argOf('since', null);
let since = 0;
if (sinceArg) {
  const hhmm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(sinceArg).trim());
  if (hhmm) {
    const d = new Date();
    d.setHours(Number(hhmm[1]), Number(hhmm[2]), Number(hhmm[3] ?? 0), 0);
    since = d.getTime();
  } else {
    const t = Date.parse(String(sinceArg));
    if (!Number.isFinite(t)) {
      console.error(`看不懂 --since=${sinceArg}，用 20:21 或 2026-12-09T20:21`);
      process.exit(2);
    }
    since = t;
  }
}

if (!outMd && !outJsonl) {
  console.error('要给个落地路径：--out-md=xxx.md 或 --out-jsonl=xxx.jsonl');
  process.exit(2);
}
if (!fs.existsSync(src)) {
  console.error(`找不到历史文件：${src}`);
  process.exit(2);
}

const raw = fs.readFileSync(src, 'utf8');
const lines = raw.split(/\r?\n/).filter((l) => l.trim());
const entries = [];
let broken = 0;
for (const line of lines) {
  try {
    entries.push(JSON.parse(line));
  } catch {
    broken += 1;
  }
}

// 系统消息（撤回）不进记录正文；私聊条目没有 room，不属于这个房间。
const picked = entries.filter(
  (e) => (e.room ?? '') === roomId && e.role !== 'system' && (since ? Number(e.at) >= since : true),
);

const textOf = (e) => (e.parts ?? [])
  .map((p) => {
    if (p?.type === 'text') return String(p.text ?? '');
    if (p?.type === 'image') return '[图片]';
    if (p?.type === 'sticker') return '[表情]';
    return '';
  })
  .filter(Boolean)
  .join('\n');

const pad = (n) => String(n).padStart(2, '0');
const hm = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const ymd = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const whoOf = (e) => (e.role === 'user' ? '我' : String(e.speaker || e.agentId || '?'));

if (outJsonl) {
  fs.mkdirSync(path.dirname(outJsonl), { recursive: true });
  fs.writeFileSync(outJsonl, `${picked.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
}

if (outMd) {
  const md = [];
  const first = picked[0];
  const last = picked[picked.length - 1];
  md.push('# 茶水间聊天记录');
  md.push('');
  md.push(`- 房间：${roomId}`);
  md.push(`- 条数：${picked.length}`);
  if (first) md.push(`- 时间范围：${ymd(first.at)} ${hm(first.at)} ~ ${ymd(last.at)} ${hm(last.at)}`);
  md.push(`- 导出时间：${new Date().toLocaleString('zh-CN')}`);
  md.push('');
  md.push('> 每行是「时间 说话人」，缩进的两行是同一条消息里的第二段。');
  md.push('');

  let day = '';
  for (const e of picked) {
    const d = ymd(e.at);
    if (d !== day) {
      day = d;
      md.push(`## ${d}`);
      md.push('');
    }
    const body = textOf(e).split('\n');
    md.push(`- **${hm(e.at)} ${whoOf(e)}**：${body[0] ?? ''}  `);
    for (const b of body.slice(1)) md.push(`  ${b}  `);
  }
  md.push('');
  fs.mkdirSync(path.dirname(outMd), { recursive: true });
  fs.writeFileSync(outMd, md.join('\n'), 'utf8');
}

// 打印一份小统计：条数、时间跨度、每人说了几条，方便贴给谁看。
const byWho = new Map();
for (const e of picked) byWho.set(whoOf(e), (byWho.get(whoOf(e)) ?? 0) + 1);
const span = picked.length > 1 ? Math.round((picked[picked.length - 1].at - picked[0].at) / 60000) : 0;

console.log(`房间 ${roomId}：${picked.length} 条，跨度 ${span} 分钟${broken ? `，${broken} 行解析失败` : ''}`);
for (const [who, n] of byWho) console.log(`  ${who}：${n} 条`);
if (outMd) console.log(`md  → ${outMd}`);
if (outJsonl) console.log(`jsonl → ${outJsonl}`);
