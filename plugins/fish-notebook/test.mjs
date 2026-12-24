// fish-notebook 插件单元测试（隔离临时目录，不碰正式库）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openNotebookDb } from './lib/db.mjs';
import {
  bizDateOf,
  bizDateWindow,
  prevBizDates,
  cleanDialogText,
  extractPersonaCoreFromCard,
  readPrivateTurnsForBizDate,
} from './lib/source.mjs';
import { parseNotebookResult } from './lib/writer.mjs';
import { setup } from './index.mjs';

// 1) 业务日 04:00 切日验证
{
  const tBefore = Date.parse('2026-12-20T03:59:00+08:00');
  const tAt = Date.parse('2026-12-20T04:00:00+08:00');
  assert.equal(bizDateOf(tBefore), '2026-12-19');
  assert.equal(bizDateOf(tAt), '2026-12-20');
  const win = bizDateWindow('2026-12-19');
  assert.equal(win.startMs, Date.parse('2026-12-19T04:00:00+08:00'));
  assert.equal(win.endMs, Date.parse('2026-12-20T04:00:00+08:00'));
  const prev = prevBizDates(Date.parse('2026-12-20T10:00:00+08:00'), 3);
  assert.deepEqual(prev, ['2026-12-19', '2026-12-18', '2026-12-17']);
}

// 2) 代码折叠与人格切片验证
{
  const bigCode = '```js\n' + 'const x = 1;\n'.repeat(50) + '```';
  assert.equal(cleanDialogText(bigCode), '[一段较长的技术讨论/代码]');

  const sampleCard = [
    '# 大肥鱼（月白）\n简介',
    '## 一、你的底色\n开朗贪吃',
    '## 二、脑子里的心声\n不要发【内心】',
    '## 三、说话手感\n尾音带呀啦',
    '## 五、对白与心声示范\n鱼：你好',
    '## 六、发送规范（系统硬约束）\n必须调 send',
  ].join('\n\n');
  const core = extractPersonaCoreFromCard(sampleCard);
  assert.ok(core.includes('开朗贪吃'));
  assert.ok(core.includes('尾音带呀啦'));
  assert.ok(!core.includes('不要发【内心】'));
  assert.ok(!core.includes('必须调 send'));
}

// 3) JSON 解析（written / skipped / 异常）
{
  const okWrite = parseNotebookResult('```json\n{"status":"write","mood":"poke","title":"嘴硬被抓","content":"今天老大居然说我鱼八股，哼，明明我说话可自然了好不好！不过看在他晚上回来喂我白饭的份上，姑且记在小本本角落里，下次再算账啦。","ps_note":"下次让他请吃虾滑","anchors":["鱼八股"]}\n```');
  assert.equal(okWrite.ok, true);
  assert.equal(okWrite.status, 'written');
  assert.equal(okWrite.mood, 'poke');
  assert.equal(okWrite.title, '嘴硬被抓');

  const okSkip = parseNotebookResult('{"status":"skip","skip_reason":"全天在修代理报错"}');
  assert.equal(okSkip.ok, true);
  assert.equal(okSkip.status, 'skipped');
  assert.equal(okSkip.skipReason, '全天在修代理报错');

  const badShort = parseNotebookResult('{"status":"write","mood":"happy","content":"太短了"}');
  assert.equal(badShort.ok, false);
}

// 4) 端到端闭环：jot / write / 重复写入防刷 / page_notes 双向唤醒 / remind 仅提一次
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-nb-test-'));
try {
  const stateDir = path.join(tmp, 'state');
  const pluginDir = path.join(tmp, 'plugins', 'fish-notebook');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });

  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    plugins: { 'fish-notebook': { catchupMode: 'remind', maxJotsPerDay: 2, minChars: 60, minTurns: 2 } },
  }));
  fs.writeFileSync(path.join(stateDir, 'persona-core.txt'), '你是月白，爱摸鱼的小鲸鱼娘。');

  const today = bizDateOf(Date.now());
  const yesterday = prevBizDates(Date.now(), 1)[0];
  const todayWin = bizDateWindow(today);
  const yWin = bizDateWindow(yesterday);

  // 写模拟 turns.jsonl：今天 2 轮，昨天 3 轮（满足补写提醒门槛）
  const lines = [
    { at: new Date(yWin.startMs + 3600_000).toISOString(), key: 'webchat:private:owner', kind: 'private', outcome: 'sent', in: '昨天去吃了超好吃的火锅，肥牛特别嫩', out: '哇！！居然背着我吃火锅，我要双份虾滑！' },
    { at: new Date(yWin.startMs + 3700_000).toISOString(), key: 'webchat:private:owner', kind: 'private', outcome: 'sent', in: '下次带你云吃，今天还顺便把记忆插件修好了', out: '哼，这还差不多，记得喂我白饭呀~' },
    { at: new Date(yWin.startMs + 3800_000).toISOString(), key: 'webchat:private:owner', kind: 'private', outcome: 'sent', in: '好啦晚安去睡了', out: '晚安啦老大，明天见！' },
    { at: new Date(todayWin.startMs + 3600_000).toISOString(), key: 'webchat:private:owner', kind: 'private', outcome: 'sent', in: '早呀大肥鱼，今天天气不错', out: '早呀老大！今天的白饭我先预定了~' },
    { at: new Date(todayWin.startMs + 3700_000).toISOString(), key: 'webchat:private:owner', kind: 'private', outcome: 'sent', in: '你是不是又在偷懒摸鱼', out: '哪有！我这叫合理休眠保存脑力！' },
  ];
  fs.writeFileSync(path.join(stateDir, 'turns.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const yTurns = readPrivateTurnsForBizDate(tmp, yesterday);
  assert.equal(yTurns.turnCount, 3);
  assert.ok(yTurns.charCount >= 60);

  let askCalls = 0;
  const hooks = setup({
    root: tmp,
    pluginDir,
    log: () => {},
    askModel: async (prompt) => {
      askCalls += 1;
      assert.ok(prompt.includes('月白'));
      return JSON.stringify({
        status: 'write',
        mood: 'happy',
        title: '合理摸鱼日',
        content: '今天刚睁眼就被老大抓包说我在偷懒，哪有偷懒嘛，那明明叫合理休眠保存脑力！不过他语气听着心情挺不错，我也顺势把今天的白饭先预定上了。',
        ps_note: '明天再继续理直气壮摸鱼',
        anchors: ['合理休眠'],
      });
    },
  });

  // 4a) jot 测试 + 每日上限
  const j1 = await hooks.onAction('notebook', { action: 'jot', text: '哼，老大又说我偷懒', mood: 'poke' });
  assert.equal(j1.ok, true);
  assert.equal(j1.todayCount, 1);
  const j2 = await hooks.onAction('notebook', { action: 'jot', text: '今天天气好像还行', mood: 'lazy' });
  assert.equal(j2.ok, true);
  const j3 = await hooks.onAction('notebook', { action: 'jot', text: '第三条该被拦' });
  assert.equal(j3.ok, false);

  // 4b) write 测试：走副会话 + 返回成品回执 + 再次调不重烧 token
  const w1 = await hooks.onAction('notebook', { action: 'write', angle: '被抓包摸鱼的事' });
  assert.equal(w1.ok, true);
  assert.equal(w1.status, 'written');
  assert.equal(askCalls, 1);
  assert.ok(w1.message.includes('合理摸鱼日'));

  const w2 = await hooks.onAction('notebook', { action: 'write' });
  assert.equal(w2.ok, true);
  assert.equal(w2.existed, true);
  assert.equal(askCalls, 1); // 绝不重复调副会话

  // 4c) 拼图 B：用户贴页角纸条 -> 下次唤醒递给月白，且只递一次；同时 remind 只提醒昨天一次
  const dbCheck = openNotebookDb(path.join(pluginDir, 'data', 'notebook.db'));
  dbCheck.addPageNote({ entryId: w1.entry.id, bizDate: today, text: '抓包！明明就是在偷懒' });
  dbCheck.close();

  const wake1 = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.ok(wake1.includes('抓包！明明就是在偷懒'), '应递出未读页角纸条');
  assert.ok(wake1.includes(yesterday), '应提醒昨天达标未补写');

  const wake2 = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.equal(wake2, '', '已读纸条与已提醒日期绝不重复唠叨');

  // 群聊不注入
  const groupWake = hooks.beforePrompt({ key: 'webchat:group:tea', wake: true });
  assert.equal(groupWake, '');

  hooks.dispose();
  console.log('ALL TESTS PASSED (fish-notebook v2)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
