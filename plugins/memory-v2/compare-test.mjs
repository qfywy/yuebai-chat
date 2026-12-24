// 对比测试：验证 memory-v2 全部功能，并与旧版 memory 插件在真实迁移数据上做注入字数对比。
// 只读旧版 plugins/memory/data，绝不改动旧版任何文件。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup as setupV1 } from '../memory/index.mjs';
import { setup as setupV2 } from './index.mjs';
import { migrateV1ToV2 } from './lib/migrate-v1.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const V1_DIR = path.resolve(HERE, '..', 'memory');

// 1. 用临时目录做迁移与对比测试（绝不污染已清理好的 memory.db）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-v2-test-'));
fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
const mig = migrateV1ToV2({ v2DbPath: path.join(tmpDir, 'data', 'memory.db') });
console.log('=== 1. v1 → v2 无损迁移结果（临时库） ===');
console.log(JSON.stringify(mig, null, 2));

const testScope = Object.keys(mig.scopes)[0] || 'private:123456789';
const testKey = `onebot11:${testScope}`;

const v1 = setupV1({ root: ROOT, pluginDir: V1_DIR, log: () => {} });
const v2 = setupV2({
  root: ROOT,
  pluginDir: tmpDir,
  log: () => {},
  askModel: async (prompt) => {
    assert.ok(prompt.includes('新增对话'), '增量整理 prompt 应包含新增对话');
    return '```json\n' + JSON.stringify({
      daySummary: '他晚上说周末想把记忆插件 v2 切上去跑对比测试。',
      memories: [
        {
          text: '他打算周末把记忆插件 v2 切上去做真实对比测试',
          kind: 'event',
          key: '',
          s0: 0.75,
          event_date: '2026-12-17',
          terms: ['记忆插件', 'v2', '对比测试'],
        },
        {
          text: '他现在晚上十一点半前提醒自己准备睡觉',
          kind: 'state',
          key: '他.作息',
          s0: 0.7,
          event_date: '2026-12-17',
          terms: ['作息', '睡觉', '十一点半'],
        },
      ],
      openLoops: [
        { title: '记忆插件v2对比测试', detail: '已建好独立目录，周末切上去测效果', status: 'open' },
      ],
    }) + '\n```';
  },
});

const scenarios = [
  { name: '会话首轮（刚切新段）', firstTurn: true, text: '我回来了，刚忙完' },
  { name: '后续唤醒·纯闲聊', firstTurn: false, text: '嗯嗯，在吗' },
  { name: '后续唤醒·命中旧事', firstTurn: false, text: '之前那个损失函数优化作业后来怎么说的' },
  { name: '同会话再次问类似旧事（脏位抑制）', firstTurn: false, text: '优化作业那个损失函数还记得吗' },
];

console.log('\n=== 2. v1 vs v2 每轮注入字数对比（同一份真实记忆库）===');
let sumV1 = 0;
let sumV2 = 0;
for (const s of scenarios) {
  const out1 = v1.beforePrompt({ key: testKey, text: s.text, firstTurn: s.firstTurn });
  const out2 = v2.beforePrompt({ key: testKey, text: s.text, firstTurn: s.firstTurn });
  sumV1 += out1.length;
  sumV2 += out2.length;
  console.log(`- ${s.name}: v1=${out1.length} 字 | v2=${out2.length} 字（省 ${out1.length - out2.length} 字）`);
  if (s.name.includes('命中旧事') && out2) {
    console.log('  [v2 召回预览]\n  ' + out2.replace(/\n/g, '\n  '));
  }
}
const pct = sumV1 > 0 ? Math.round(((sumV1 - sumV2) / sumV1) * 100) : 0;
console.log(`合计（4 次唤醒）：v1=${sumV1} 字 → v2=${sumV2} 字（节省 ${pct}%）`);

// 3. 验证核心功能：afterTurn 缓冲 → DSH Flash 增量整理 → open_loops → onRotate 零阻塞交接
console.log('\n=== 3. 增量整理 & 轮转 & 群聊 Scope 隔离验证 ===');
v2.afterTurn({ key: testKey, text: '我周末准备把记忆插件 v2 切上去跑个对比测试，另外我最近十一点半要睡觉', reply: '好呀，到时候我陪你一起测，十一点半我提醒你' });
const digestRes = await v2._internal.triggerDigest(testScope, { residentMax: 10, eventMax: 100, itemMaxChars: 160 }, 'test');
assert.equal(digestRes.ok, true, '增量整理应成功');
assert.equal(digestRes.memories.added >= 1, true, '应写入新记忆');
assert.equal(digestRes.loops.changed >= 1, true, '应更新 open_loops');

// 验证轮转阈值保持 300k
assert.equal(v2.shouldRotate({ tokens: 120000, idleMs: 900000 }), null, '120k 不应触发轮转');
assert.equal(v2.shouldRotate({ tokens: 310000, idleMs: 900000 })?.rotate, true, '310k + 空闲应触发轮转');

// 验证 onRotate 生成交接单
await v2.onRotate({
  key: testKey,
  tokens: 310000,
  messages: [
    { isSelf: false, sender: '他', text: '那我先去洗澡了', time: Date.now() - 60000 },
    { isSelf: true, text: '去吧，洗完早点睡', time: Date.now() - 30000 },
  ],
});
const nextFirst = v2.beforePrompt({ key: testKey, text: '早安', firstTurn: true });
assert.ok(nextFirst.includes('【上一段对话交接】'), '轮转后新会话首轮应带交接包');
assert.ok(nextFirst.includes('【悬着的事】'), '新会话首轮应带悬着的事');

// 验证群聊 scope 隔离：私聊记忆绝不漏到群里
const groupOut = v2.beforePrompt({ key: 'onebot11:group:999999', text: '之前那个损失函数优化作业怎么说的', firstTurn: false });
assert.equal(groupOut, '', '私聊记忆绝不能漏进群聊 scope');

console.log('✓ 增量整理、open_loops、300k 轮转交接、群聊 scope 隔离全部通过！');

v2._internal.store.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
