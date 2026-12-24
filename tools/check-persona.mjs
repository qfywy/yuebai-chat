// 临时控制台：验证角色卡列表、切换、重建，跑完把现场恢复干净。
//
// 会真写 state/persona.json 和 preset，所以每一步都成对：切出去 → 切回来 → 再重建一次。

import fs from 'node:fs';
import path from 'node:path';
import { createConsoleServer } from '../src/console/server.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const TEST_CARD = path.join(ROOT, 'roles', '测试卡.md');
const MADE = !fs.existsSync(TEST_CARD);
if (MADE) fs.writeFileSync(TEST_CARD, '# 测试卡\n\n只是个占位的卡，用来验证列表和切换。\n', 'utf8');

const s = await createConsoleServer({ port: 0, root: ROOT, log: () => {} });
const base = s.url;
const json = async (p, init) => {
  const res = await fetch(`${base}${p}`, init);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};
const put = (body) => json('/api/persona', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

try {
  const panels = await json('/api/panels');
  console.log('panels:', panels.data.panels?.map((p) => p.id).join(', '));

  const first = await json('/api/persona');
  console.log('cards:', first.data.cards?.map((c) => `${c.name}(${c.chars}字)`).join(', '));
  console.log('current:', first.data.card?.file, '| stale:', first.data.stale, '| mismatch:', first.data.mismatch);

  const sw = await put({ cardFile: 'roles/测试卡.md' });
  console.log('切到测试卡 →', sw.status, sw.data.card, '|', sw.data.note);

  const after = await json('/api/persona');
  console.log('切后 current:', after.data.card?.file, '| text 首行:', after.data.card?.text?.split('\n')[0]);
  console.log('切后 stale:', after.data.stale, '（源文件比 preset 新，应为 true）');

  const rb = await json('/api/persona/rebuild', { method: 'POST' });
  console.log('用测试卡重建 →', rb.status, '| 卡:', rb.data.card);
  console.log('  输出:', (rb.data.output ?? '').split('\n').filter((l) => l.includes('角色卡')).join(' '));

  const origCard = first.data.card?.file;
  if (origCard) {
    const back = await put({ cardFile: origCard });
    console.log(`切回原卡（${origCard}） →`, back.status, back.data.card);
  }

  const rb2 = await json('/api/persona/rebuild', { method: 'POST' });
  console.log('切回后重建 →', rb2.status, '| 卡:', rb2.data.card);
  console.log('  输出:', (rb2.data.output ?? '').split('\n').filter((l) => l.includes('角色卡')).join(' '));

  const bad = await put({ cardFile: 'roles/../config.json' });
  console.log('越界 cardFile →', bad.status, bad.data.error);

  const bad2 = await put({ cardFile: 'roles/不存在.md' });
  console.log('不存在的卡 →', bad2.status, bad2.data.error);

  const final = await json('/api/persona');
  console.log('最终 current:', final.data.card?.file, '| stale:', final.data.stale);
} finally {
  await s.close();
  if (MADE) fs.unlinkSync(TEST_CARD);
  console.log('清理:', MADE ? '已删测试卡' : '测试卡本来就有，没动');
}
