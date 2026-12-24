// 不用开着 QQ、也不用 dsh 就能跑的自检。
// 覆盖三件事：分条规则、会话键、以及「多条合并 + 串行 + 落盘」这条主链路。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { split } from './core/split.js';
import { Router } from './core/router.js';
import { createAggregator } from './core/aggregate.js';
import { autoSyncDist } from './core/selfsync.js';
import { createTurnLog } from './core/log.js';
import { Bus, partsAsText, textOnlyOf } from './core/bus.js';
import { preflight, compareVersion } from './preflight.js';
import { hasInheritedPermissionAce, hasPermissiveTrustee } from './state-acl.js';
import { portOf, readPortCache, writePortCache } from './dsh-port.js';
import createOpenAiAgent from './agents/openai.js';
import { createAccessGuard } from './core/access.js';
import { createScheduler } from './core/schedule.js';
import createDefaultPolicy from './policies/default.js';
import { createLogTee, tailFile } from './core/logtee.js';
import { createActivityLog, clip } from './core/activity.js';
import { watchConfig } from './hotconfig.js';
import { parseDelayRange } from './adapters/onebot11.js';
import {
  ZERO_BUCKETS, beijingParts, costOfBuckets, normalizeUsage, ratesAt, resolvePriceTable, totalTokensOf,
} from './core/usage.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-selftest-'));
const results = [];

function ok(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (e) {
    results.push([false, `${name} — ${e.message}`]);
  }
}

// ── 1. 分条 ──────────────────────────────────────────────
ok('空文本切出 0 条', () => assert.equal(split('').length, 0));
ok('单句不切', () => assert.deepEqual(split('一句话'), ['一句话']));
ok('短换行会被并进同一条', () => {
  const parts = split('第一行\n第二行\n第三行', { maxChars: 100, maxParts: 3 });
  assert.equal(parts.length, 1);
});
ok('超长无换行按标点硬切', () => {
  const text = '这是一个很长的句子，'.repeat(40);
  const parts = split(text, { maxChars: 60, maxParts: 100 });
  assert.ok(parts.length > 1, '应切出多条');
  assert.ok(parts.every((p) => p.length <= 60), '每条不超过上限');
  assert.equal(parts.join('').replace(/\./g, '').length > 0, true);
});
ok('条数上限生效且不丢内容', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `第${i + 1}行`);
  const parts = split(lines.join('\n'), { maxChars: 20, maxParts: 3 });
  assert.equal(parts.length, 3);
  assert.ok(parts[2].includes('第30行'), '尾部内容必须留在最后一条');
});

// ── 2. 会话键 ────────────────────────────────────────────
ok('会话键格式固定', () => {
  const r = new Router({ file: path.join(tmp, 'router.json') });
  assert.equal(
    r.keyOf({ platform: 'onebot11', conversation: { kind: 'private', id: '10001' } }),
    'onebot11:private:10001',
  );
  assert.throws(() => r.keyOf({ platform: 'onebot11', conversation: {} }));
});

// ── 3. 主链路：合并在窗口内、串行处理、失败不卡队列 ─────────
const sent = [];
const asks = [];
let failNext = false;
let silentNext = false;

const adapter = {
  async start(onMessage) { this.onMessage = onMessage; },
  async send(out) { sent.push(out); },
  async stop() {},
};

const agent = {
  async ask({ conversationKey, text }) {
    asks.push({ key: conversationKey, text });
    await sleep(80);
    if (failNext) { failNext = false; throw new Error('故意失败'); }
    if (silentNext) { silentNext = false; return { parts: [], silent: true }; }
    return { text: `回：${text}` };
  },
};

const turnLog = createTurnLog({ file: path.join(tmp, 'turns.jsonl') });
const router = new Router({ file: path.join(tmp, 'router.json') });
let bus;
const aggregator = createAggregator({
  windowMs: 30,
  onFlush: (key, items) => bus.onBatch(key, items),
});
bus = new Bus({
  adapter, agent, router, aggregator, turnLog,
  splitOptions: { maxChars: 600, maxParts: 3 },
  log: () => {},
});

const incoming = (text) => ({
  platform: 'onebot11',
  conversation: { kind: 'private', id: '10001' },
  text,
  raw: {},
  at: Date.now(),
});

await bus.attach();

// 三条挤在一个窗口里 → 只应问 agent 一次
for (const t of ['第一句', '第二句', '第三句']) bus.onIncoming(incoming(t));
await sleep(200);
if (asks.length !== 1) results.push([false, `窗口合并：期望 1 次 ask，实际 ${asks.length}`]);
else if (asks[0].text !== '第一句\n第二句\n第三句') results.push([false, `窗口合并内容不对：${asks[0].text}`]);
else results.push([true, '窗口内三条合并成一次 ask']);
if (sent.length !== 1) results.push([false, `发送次数：期望 1，实际 ${sent.length}`]);
else results.push([true, '合并后只回一次']);

// 处理中再来一批 → 排队、不丢
bus.onIncoming(incoming('第四句'));
await sleep(60);              // 窗口（30ms）已吐出、agent 正在处理（80ms）
bus.onIncoming(incoming('第五句'));
await sleep(400);
if (asks.length !== 3) results.push([false, `排队：期望 3 次 ask（1+1+1），实际 ${asks.length}`]);
else results.push([true, '处理中到达的消息排队而不是丢失']);

// 失败一轮后，队列还能继续走
failNext = true;
bus.onIncoming(incoming('会失败的一句'));
await sleep(200);
bus.onIncoming(incoming('失败之后的一句'));
await sleep(300);
if (asks.length !== 5) results.push([false, `失败后继续：期望 5 次 ask，实际 ${asks.length}`]);
else results.push([true, '一轮失败不会把队列卡死']);

// agent 声明"这轮不开口" → 一条都不发，但不记 error
silentNext = true;
bus.onIncoming(incoming('这句它会选择不开口'));
await sleep(220);
if (asks.length !== 6) results.push([false, `silent 轮：期望 6 次 ask，实际 ${asks.length}`]);
else if (sent.length !== 4) results.push([false, `silent 轮不该发送：期望 4 次，实际 ${sent.length}`]);
else results.push([true, 'silent 轮一条都不发']);

// 落盘：每一轮一条，失败轮也有记录
ok('每轮一条 JSONL 且失败有记录', () => {
  const lines = fs.readFileSync(path.join(tmp, 'turns.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 6, `期望 6 行，实际 ${lines.length}`);
  const recs = lines.map((l) => JSON.parse(l));
  assert.ok(recs.some((r) => r.error), '应有一条带 error');
  const silentRec = recs.find((r) => r.silent);
  assert.ok(silentRec, '应有一条 silent');
  assert.ok(!silentRec.error, 'silent 轮不该记 error');
  assert.deepEqual(silentRec.parts, [], 'silent 轮的 parts 应是空数组');
  assert.ok(recs.every((r) => r.key === 'onebot11:private:10001'));
  // 分条记账从「一个数字」改成了「对象数组」。断言必须跟着变 ——
  // 否则「以后加表情不用迁移历史日志」这个口子等于没留。
  assert.ok(
    recs.every((r) => Array.isArray(r.parts)),
    'parts 必须一律是数组：任何一行退回数字，都说明格式没改干净',
  );
  const okRec = recs.find((r) => !r.silent && !r.error);
  assert.ok(okRec, '应有一条成功轮，用来验证 parts 的元素形状');
  assert.ok(
    okRec.parts.every((p) => typeof p.type === 'string' && p.type && p.ok === true),
    '成功轮的每个 part 都该是 {type, ok:true}',
  );
  const badRec = recs.find((r) => r.error);
  assert.ok(
    badRec.parts.every((p) => p.ok === null),
    '失败轮里的 part 不能标成已送达 —— 未确认不等于没发出去',
  );
});

// ── 3b. 逐条发到一半失败：已经出去的记已送达，剩下的记未确认 ─────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-partial-'));
  const sentX = [];
  const adapterX = {
    name: 'partial',
    capabilities: { private: true },
    async start() {},
    // 故意做成「第 2 条才炸」，模拟 onebot11 逐条发到一半断掉。
    async send({ parts }) {
      let sentCount = 0;
      for (let i = 0; i < parts.length; i += 1) {
        if (i === 1) {
          const err = new Error('第二条发不出去');
          err.sentCount = sentCount;
          throw err;
        }
        sentX.push(parts[i]);
        sentCount = i + 1;
      }
    },
    async stop() {},
  };
  const routerX = new Router({ file: path.join(dir, 'router.json') });
  const turnLogX = createTurnLog({ file: path.join(dir, 'turns.jsonl') });
  let busX;
  const aggX = createAggregator({ windowMs: 20, onFlush: (k, items) => busX.onBatch(k, items) });
  busX = new Bus({
    adapter: adapterX,
    agent: {
      async ask() {
        return {
          parts: [
            { type: 'text', text: '第一句' },
            { type: 'text', text: '第二句' },
            { type: 'text', text: '第三句' },
          ],
        };
      },
    },
    router: routerX,
    aggregator: aggX,
    turnLog: turnLogX,
    splitOptions: { maxChars: 600, maxParts: 8 },
    log: () => {},
  });
  await busX.attach();
  busX.onIncoming({
    platform: 'partial',
    conversation: { kind: 'private', id: '1' },
    text: '来一句',
    raw: {},
    at: Date.now(),
  });
  await sleep(200);

  ok('逐条发中途失败：已发出的记 ok:true，没轮到的记 ok:null', () => {
    const rows = fs.readFileSync(path.join(dir, 'turns.jsonl'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
    const rec = rows[rows.length - 1];
    assert.ok(rec.error, '这一轮应记失败');
    assert.equal(rec.parts.length, 3, '三条都要留在账上，不能只剩一个数字');
    assert.deepEqual(rec.parts.map((p) => p.ok), [true, null, null], '只有第一条真的发出去了');
  });
}

// ── 4. 群聊口子：说话人保留 / 策略闸门 / 能力校验 / 批次上限 / parts ──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-group-'));
  const sent2 = [];
  const asked2 = [];
  let policyMode = 'atOnly';

  const adapter2 = {
    name: 'fake',
    capabilities: { private: true, group: true, image: false, voice: false, file: false },
    async start(onMessage) { this.onMessage = onMessage; },
    async send(out) { sent2.push(out); },
    async stop() {},
  };
  const agent2 = {
    async ask({ text }) { asked2.push(text); return { text: `回:${text}` }; },
  };
  const router2 = new Router({ file: path.join(dir, 'router.json') });
  const turnLog2 = createTurnLog({ file: path.join(dir, 'turns.jsonl') });
  let bus2;
  const agg2 = createAggregator({ windowMs: 20, onFlush: (k, i) => bus2.onBatch(k, i) });
  bus2 = new Bus({
    adapter: adapter2, agent: agent2, router: router2, aggregator: agg2, turnLog: turnLog2,
    splitOptions: { maxChars: 600, maxParts: 3 },
    shouldWake: (incoming) => {
      if (incoming.conversation.kind !== 'group') return 'private';
      if (policyMode === 'all') return 'anyMessage';
      return incoming.text.includes('@她') ? 'atMention' : null;
    },
    maxBatchChars: 20,
    log: () => {},
  });
  await bus2.attach();

  const g = (text, name, id = '1') => ({
    platform: 'onebot11',
    conversation: { kind: 'group', id: '999' },
    sender: { id, name },
    text, raw: {}, at: Date.now(),
  });

  // 4a 闸门：不 @ 的丢掉，@ 的放行
  bus2.onIncoming(g('随便聊聊', '张三', '1'));
  bus2.onIncoming(g('@她 在吗', '李四', '2'));
  await sleep(150);
  if (asked2.length !== 1) results.push([false, `群聊闸门：期望 1 次 ask，实际 ${asked2.length}`]);
  else results.push([true, '群聊闸门只放行被 @ 的那条']);

  // 4b 合并时带说话人
  ok('群聊合并保留说话人', () => assert.match(asked2[0], /李四：@她 在吗/));

  // 4c 批次上限：三条超 20 字，只带最近的并注明丢弃数
  asked2.length = 0;
  sent2.length = 0;
  policyMode = 'all';
  bus2.onIncoming(g('第一条内容写得比较长一些', '王五', '5'));
  bus2.onIncoming(g('第二条内容也写得比较长一些', '赵六', '6'));
  bus2.onIncoming(g('第三条内容同样比较长一些', '孙七', '7'));
  await sleep(150);
  ok('批次超长只带最近的并注明丢弃数', () => {
    assert.equal(asked2.length, 1);
    assert.match(asked2[0], /前面还有 2 条/);
  });

  // 4d 能力校验：adapter 不支持群聊，群消息直接丢
  const asked3 = [];
  const adapter3 = {
    name: 'priv-only',
    capabilities: { private: true, group: false },
    async start() {},
    async send() {},
    async stop() {},
  };
  let bus3;
  const agg3 = createAggregator({ windowMs: 20, onFlush: (k, i) => bus3.onBatch(k, i) });
  bus3 = new Bus({
    adapter: adapter3,
    agent: { async ask({ text }) { asked3.push(text); return { text: 'x' }; } },
    router: new Router({ file: path.join(dir, 'r3.json') }),
    aggregator: agg3,
    turnLog: createTurnLog({ file: path.join(dir, 't3.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    log: () => {},
  });
  await bus3.attach();
  bus3.onIncoming(g('群里的一句话', '某人'));
  await sleep(80);
  ok('adapter 未声明群聊时直接丢弃', () => assert.equal(asked3.length, 0));
  await bus3.drain();

  // 4e agent 直接给 parts：按它给的分条，不再走 split
  const sent4 = [];
  const adapter4 = {
    name: 'fake4',
    capabilities: { private: true },
    async start() {},
    async send(out) { sent4.push(out); },
    async stop() {},
  };
  let bus4;
  const agg4 = createAggregator({ windowMs: 20, onFlush: (k, i) => bus4.onBatch(k, i) });
  bus4 = new Bus({
    adapter: adapter4,
    agent: { async ask() { return { parts: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] }; } },
    router: new Router({ file: path.join(dir, 'r4.json') }),
    aggregator: agg4,
    turnLog: createTurnLog({ file: path.join(dir, 't4.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    log: () => {},
  });
  await bus4.attach();
  bus4.onIncoming({ platform: 'onebot11', conversation: { kind: 'private', id: '1' }, sender: { id: '1' }, text: 'hi', raw: {}, at: Date.now() });
  await sleep(120);
  ok('agent 给 parts 时按 parts 原样发', () => {
    assert.equal(sent4.length, 1);
    assert.equal(sent4[0].parts.length, 2);
  });
  await bus4.drain();

  // 4f 判忙租约：一轮卡住不返回，也不该把后面的消息永久堵死
  const asked5 = [];
  const adapter5 = {
    name: 'f5', capabilities: { private: true },
    async start() {}, async send() {}, async stop() {},
  };
  let bus5;
  const agg5 = createAggregator({ windowMs: 20, onFlush: (k, i) => bus5.onBatch(k, i) });
  bus5 = new Bus({
    adapter: adapter5,
    agent: { async ask({ text }) { asked5.push(text); await sleep(300); return { text: 'ok' }; } },
    router: new Router({ file: path.join(dir, 'r5.json') }),
    aggregator: agg5,
    turnLog: createTurnLog({ file: path.join(dir, 't5.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    turnLeaseMs: 60,
    log: () => {},
  });
  await bus5.attach();
  const pm = (text) => ({
    platform: 'onebot11', conversation: { kind: 'private', id: '1' },
    sender: { id: '1' }, text, raw: {}, at: Date.now(),
  });
  bus5.onIncoming(pm('第一轮'));
  await sleep(40);                 // 窗口吐出、第一轮开始，租约 60ms
  bus5.onIncoming(pm('第二轮'));    // 进 pending
  await sleep(600);                // 等两轮都跑完
  ok('一轮卡住时租约解除判忙，队列继续走', () => {
    assert.equal(asked5.length, 2);
    assert.deepEqual(asked5, ['第一轮', '第二轮']);
  });
  await bus5.drain();

  // 4g 去重：同 id 只处理一次；不同 id 但内容相同不能误杀
  const asked6 = [];
  const adapter6 = {
    name: 'f6', capabilities: { private: true, group: true },
    async start() {}, async send() {}, async stop() {},
  };
  let bus6;
  const agg6 = createAggregator({ windowMs: 20, onFlush: (k, i) => bus6.onBatch(k, i) });
  bus6 = new Bus({
    adapter: adapter6,
    agent: { async ask({ text }) { asked6.push(text); return { text: 'ok' }; } },
    router: new Router({ file: path.join(dir, 'r6.json') }),
    aggregator: agg6,
    turnLog: createTurnLog({ file: path.join(dir, 't6.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    log: () => {},
  });
  await bus6.attach();
  const m6 = (text, id) => ({
    platform: 'onebot11', conversation: { kind: 'private', id: '1' },
    sender: { id: '1' }, text, messageId: id, raw: {}, at: Date.now(),
  });

  bus6.onIncoming(m6('同一句', 'm-1'));
  bus6.onIncoming(m6('同一句', 'm-1'));
  await sleep(150);
  ok('同一 messageId 只处理一次', () => {
    assert.equal(asked6.length, 1);
    assert.equal((asked6[0].match(/同一句/g) || []).length, 1, '文本里只该出现一次');
  });

  asked6.length = 0;
  bus6.onIncoming(m6('哈哈', 'm-2'));
  bus6.onIncoming(m6('哈哈', 'm-3'));
  await sleep(150);
  ok('不同 messageId 内容相同不能误杀', () => {
    assert.equal(asked6.length, 1, '应合并成一批');
    assert.equal((asked6[0].match(/哈哈/g) || []).length, 2, '两条都该保留');
  });
  await bus6.drain();

  await bus2.drain();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 5. 启动体检 ──────────────────────────────────────────
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-preflight-'));
  const mk = (rel, content) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  const goodConfig = { adapter: 'fake', agent: 'fake', policy: null };

  mk('src/main.js', '// x\n');
  mk('src/adapters/fake.js', 'export default () => {};\n');
  mk('src/agents/fake.js', 'export default () => {};\n');
  mk('package.json', JSON.stringify({ name: 'x', type: 'module' }));
  mk('config.json', JSON.stringify(goodConfig));

  ok('preflight 正常目录通过', () => {
    const r = preflight({ root });
    assert.equal(r.ok, true, r.errors.join(' / '));
  });

  ok('preflight 抓住坏 JSON', () => {
    mk('config.json', '{ bad json');
    const r = preflight({ root });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('不是合法 JSON')), r.errors.join(' / '));
    mk('config.json', JSON.stringify(goodConfig));
  });

  ok('preflight 抓住 config 指向不存在的 agent', () => {
    mk('config.json', JSON.stringify({ ...goodConfig, agent: 'nope' }));
    const r = preflight({ root });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('agent = "nope"')), r.errors.join(' / '));
    mk('config.json', JSON.stringify(goodConfig));
  });

  ok('preflight 抓住入口文件缺失', () => {
    fs.rmSync(path.join(root, 'src/main.js'));
    const r = preflight({ root });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('main.js')), r.errors.join(' / '));
    mk('src/main.js', '// x\n');
  });

  ok('preflight 声明了依赖但缺 node_modules 要拦住', () => {
    mk('package.json', JSON.stringify({ dependencies: { ws: '^8' } }));
    const r = preflight({ root });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('npm install')), r.errors.join(' / '));
    mk('package.json', JSON.stringify({ name: 'x', type: 'module' }));
  });

  fs.rmSync(root, { recursive: true, force: true });
}

// ── 6. 版本比较与 ACL 回读 ────────────────────────────────
ok('版本比较按数字段', () => {
  assert.equal(compareVersion('22.13.0'), 0);
  assert.equal(compareVersion('22.12.9'), -1);
  assert.equal(compareVersion('24.1.0'), 1);
  assert.equal(compareVersion('22.13'), 0);
});

// 这条是旧系统 bug 2 的回归测试：DSH 沙箱给工作区打的 Low 完整性标签行永远带 (I)，
// 用全文 /\(I\)/ 扫会把「已收紧」误判成「未收紧」，于是每次启动都重跑破坏性命令。
ok('ACL 回读忽略 Mandatory Label 行', () => {
  const withLowLabel = [
    'state BUILTIN\\Administrators:(F)',
    '      Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)'
  ].join('\n');
  assert.equal(hasInheritedPermissionAce(withLowLabel), false, 'Low 完整性标签不能算作未收紧');
  assert.equal(hasInheritedPermissionAce('state BUILTIN\\Users:(I)(RX)'), true);
});

ok('ACL 回读识别宽松主体', () => {
  assert.equal(hasPermissiveTrustee('state BUILTIN\\Users:(RX)'), true);
  assert.equal(hasPermissiveTrustee('state LTY\\me:(F)'), false);
});

// ── 7. dsh 端口发现 ──────────────────────────────────────
// 现场发现依赖真实的 DSH 进程，没法在单测里跑；这里只测语言无关的那部分：
// 地址解析、缓存读写、坏文件降级。真正的发现链路在 README 里写了手工验证步骤。
ok('从地址里抠端口', () => {
  assert.equal(portOf('http://127.0.0.1:50431'), 50431);
  assert.equal(portOf('http://127.0.0.1'), 0);
  assert.equal(portOf(''), 0);
  assert.equal(portOf('not a url'), 0);
});

ok('端口缓存往返', () => {
  const file = path.join(tmp, 'port-cache.json');
  writePortCache(file, { port: 50431, url: 'http://127.0.0.1:50431' });
  const back = readPortCache(file);
  assert.equal(back.port, 50431);
  assert.equal(back.url, 'http://127.0.0.1:50431');
});

ok('端口缓存坏文件退成 null', () => {
  const file = path.join(tmp, 'bad-cache.json');
  fs.writeFileSync(file, '{oops');
  assert.equal(readPortCache(file), null);
  assert.equal(readPortCache(path.join(tmp, 'no-such-file.json')), null);
});

// ── 8. 换后端：OpenAI 兼容 agent ──────────────────────────
// 这一节的存在意义是证明 core 的 agent 接口是通用契约，不是给 dsh 定制的形状。
// 用本地 mock 服务器，不依赖任何真实 API key，所以能一直跑。
{
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 故意不校验，交给 agent 去报错 */ }
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const last = messages.at(-1)?.content ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `收到 ${messages.length} 条，最后一条是「${last}」` } }],
      }));
    });
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const mockPort = mock.address().port;

  const agent = await createOpenAiAgent(
    { baseUrl: `http://127.0.0.1:${mockPort}/v1`, model: 'mock', apiKey: 'test-key' },
    { log: () => {} },
  );

  const r1 = await agent.ask({ conversationKey: 'k1', text: '你好' });
  ok('OpenAI agent 能一问一答', () => assert.match(r1.text, /收到 1 条/));

  const r2 = await agent.ask({ conversationKey: 'k1', text: '第二句' });
  ok('OpenAI agent 自己累积多轮上下文', () => {
    // 第二轮带上一问一答 + 新的 user = 3 条
    assert.match(r2.text, /收到 3 条/);
    assert.match(r2.text, /第二句/);
  });

  const r3 = await agent.ask({ conversationKey: 'k2', text: '另一个会话' });
  ok('不同 conversationKey 的历史互相隔离', () => assert.match(r3.text, /收到 1 条/));

  const bad = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"余额不足"}');
  });
  await new Promise((resolve) => bad.listen(0, '127.0.0.1', resolve));
  const badAgent = await createOpenAiAgent(
    { baseUrl: `http://127.0.0.1:${bad.address().port}/v1`, model: 'mock' },
    { log: () => {} },
  );
  let threw = null;
  try { await badAgent.ask({ conversationKey: 'k', text: 'x' }); } catch (error) { threw = error; }
  ok('后端 5xx 时抛错而不是返回空', () => {
    assert.ok(threw, '应当抛错');
    assert.match(threw.message, /500/);
    // 后端写在 body 里的原因要带出来，否则排查只能靠猜。
    assert.match(threw.message, /余额不足/);
  });

  await agent.stop();
  await badAgent.stop();
  mock.close();
  bad.close();
}

await bus.drain();
fs.rmSync(tmp, { recursive: true, force: true });

// ── 9. 白名单 ────────────────────────────────────────────
{
  const guard = createAccessGuard({
    allow: { onebot11: { private: [10001], groups: [123456] } },
    deny: { onebot11: { private: [999] } },
  });
  const msg = (platform, kind, id) => ({ platform, conversation: { kind, id: String(id) } });

  ok('白名单内私聊放行', () => assert.equal(guard.allowed(msg('onebot11', 'private', 10001)), true));
  ok('名单外私聊拒绝', () => assert.equal(guard.allowed(msg('onebot11', 'private', 777)), false));
  ok('名单外群聊拒绝', () => assert.equal(guard.allowed(msg('onebot11', 'group', 888)), false));
  ok('白名单内群聊放行', () => assert.equal(guard.allowed(msg('onebot11', 'group', 123456)), true));
  ok('没有配置的平台一律拒绝', () => assert.equal(guard.allowed(msg('echo', 'private', 1)), false));

  const withDeny = createAccessGuard({
    allow: { onebot11: { private: [10001, 999] } },
    deny: { onebot11: { private: [999] } },
  });
  ok('deny 优先于 allow', () => assert.equal(withDeny.allowed(msg('onebot11', 'private', 999)), false));

  const open = createAccessGuard({ allow: { onebot11: { private: [], groups: [] } }, allowAllWhenEmpty: true });
  ok('allowAllWhenEmpty 时空名单放行', () => assert.equal(open.allowed(msg('onebot11', 'private', 1)), true));

  const unconfigured = createAccessGuard({});
  ok('未配置白名单时不过滤', () => assert.equal(unconfigured.allowed(msg('whatever', 'private', 1)), true));
}

// 集成：被白名单挡下的消息必须连 agent 都到不了（不只是日志好看）
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-acl-'));
  const asked = [];
  const adapter = {
    name: 'f',
    capabilities: { private: true },
    async start() {}, async send() {}, async stop() {},
  };
  let busAcl;
  const agg = createAggregator({ windowMs: 20, onFlush: (k, i) => busAcl.onBatch(k, i) });
  busAcl = new Bus({
    adapter,
    agent: { async ask({ text }) { asked.push(text); return { text: 'ok' }; } },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: agg,
    turnLog: createTurnLog({ file: path.join(dir, 't.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    access: createAccessGuard({ allow: { onebot11: { private: [111] } } }),
    log: () => {},
  });
  await busAcl.attach();
  const m = (id, text) => ({
    platform: 'onebot11', conversation: { kind: 'private', id },
    sender: { id }, text, raw: {}, at: Date.now(),
  });
  busAcl.onIncoming(m('999', '陌生人'));
  busAcl.onIncoming(m('111', '自己人'));
  await sleep(120);
  ok('被白名单挡下的消息到不了 agent', () => {
    assert.equal(asked.length, 1, `期望只问 1 次，实际 ${asked.length}`);
    assert.match(asked[0], /自己人/);
    assert.equal(asked.some((t) => t.includes('陌生人')), false);
  });
  await busAcl.drain();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 10. 定时器槽 ─────────────────────────────────────────
{
  const fires = [];
  const sch = createScheduler({ log: () => {}, onFire: ({ key, tag }) => fires.push(`${key}/${tag}`) });
  sch.set({ key: 'k', afterMs: 50, tag: 'a' });
  sch.set({ key: 'k', afterMs: 50, tag: 'a' }); // 同 tag 再设一次 → 覆盖，不该留两个
  sch.set({ key: 'k', afterMs: 50, tag: 'b' }); // 不同 tag → 并存
  sch.set({ key: 'k2', afterMs: 50, tag: 'a' });
  await sleep(140);
  ok('同 key 同 tag 覆盖成一次，不同 tag 并存', () => {
    assert.equal(fires.filter((f) => f === 'k/a').length, 1, `k/a 应只触发 1 次，实际 ${fires.join(',')}`);
    assert.equal(fires.filter((f) => f === 'k/b').length, 1);
    assert.equal(fires.filter((f) => f === 'k2/a').length, 1);
    assert.equal(fires.length, 3);
  });

  // 清掉之后再设，能重新触发
  const fires2 = [];
  const sch2 = createScheduler({ log: () => {}, onFire: ({ tag }) => fires2.push(tag) });
  sch2.set({ key: 'x', afterMs: 40, tag: 't' });
  assert.equal(sch2.clear({ key: 'x', tag: 't' }), 1);
  assert.equal(sch2.list().length, 0);
  sch2.set({ key: 'x', afterMs: 40, tag: 't' });
  await sleep(90);
  ok('清掉后重新设表仍然有效', () => assert.deepEqual(fires2, ['t']));
}

// ── 11. 策略：安静计时与 hint（含重启后仍然成立）────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-wake-'));
  const hints = [];
  const policy = await createDefaultPolicy(
    { wake: { hintAfterMs: 200 } },
    { log: () => {}, root: dir },
  );
  let busW;
  const aggW = createAggregator({ windowMs: 20, onFlush: (k, i) => busW.onBatch(k, i) });
  busW = new Bus({
    adapter: {
      name: 'f',
      capabilities: { private: true },
      async start() {},
      async send() {},
      async stop() {},
    },
    agent: {
      async ask({ text, hint }) {
        hints.push(hint ?? null);
        return { text: `回：${text}` };
      },
    },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: aggW,
    turnLog: createTurnLog({ file: path.join(dir, 't.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    policy,
    log: () => {},
  });
  await busW.attach();
  const m = (text) => ({
    platform: 'onebot11',
    conversation: { kind: 'private', id: 111 },
    sender: { id: 111 },
    text,
    raw: {},
    at: Date.now(),
  });
  const KEY = 'onebot11:private:111';

  // 第一轮：盘里没有活动记录，没有参照点 → 不该带 hint
  busW.onIncoming(m('第一句'));
  await sleep(150);
  assert.equal(hints.length, 1, '首轮应只 ask 一次');

  // 第二轮：离上一轮结束不到 200ms → 不够久，不该提
  busW.onIncoming(m('第二句'));
  await sleep(150);
  ok('安静不够久时不提（否则每轮都在提）', () => {
    assert.equal(hints.length, 2, `期望 2 次 ask，实际 ${hints.length}`);
    // 第一轮没有「隔了多久」可讲，但日期时间要给它 —— 它得知道现在是几点。
    assert.ok(hints[0] && hints[0].includes('现在是'), `首轮应带日期时间，实际 ${hints[0]}`);
    assert.ok(!String(hints[0]).includes('距上次对话约'), '首轮不该编造间隔');
    assert.equal(hints[1], null, `第二轮间隔太短，不该带 hint，实际 ${hints[1]}`);
  });

  // 第三轮：等够 200ms 再来 → 该带
  await sleep(300);
  busW.onIncoming(m('第三句'));
  await sleep(150);
  ok('安静够久后，下一轮带上提示（含当前时间与间隔）', () => {
    assert.equal(hints.length, 3, `期望 3 次 ask，实际 ${hints.length}`);
    assert.ok(typeof hints[2] === 'string' && hints[2].includes('距上次对话约'), `第三轮应有间隔，实际 ${hints[2]}`);
    assert.ok(hints[2].includes('现在是'), `提示里应带当前时间，实际 ${hints[2]}`);
  });

  await busW.drain();

  // 重启：新 policy 实例读同一个状态文件。核心是「安静了多久」来自盘里的时间戳，
  // 不是内存里的一个标记 —— 所以进程重启不会让这个事实消失。
  const stateFile = path.join(dir, 'state', 'wake.json');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  saved[KEY].lastSpeakAt = Date.now() - 10 * 60_000;
  saved[KEY].lastHintAt = 0;
  fs.writeFileSync(stateFile, JSON.stringify(saved));

  const policy2 = await createDefaultPolicy({ wake: { hintAfterMs: 200 } }, { log: () => {}, root: dir });
  const afterRestart = policy2.onBeforeAsk({ key: KEY, items: [{ text: '重启后的第一句' }] });
  ok('重启后「安静了多久」仍然成立（计时在盘里，不在内存里）', () => {
    assert.ok(afterRestart?.hint, '重启后应仍能给出提示');
    assert.match(afterRestart.hint, /10 分钟/, `提示里应写安静了 10 分钟，实际 ${afterRestart.hint}`);
  });

  // 提示算不算「这段安静期提过了」，是在这一轮结束时定的 —— 真实的两次 ask 之间必有这一步。
  policy2.onAfterSend({ key: KEY, parts: [{ type: 'text', text: '回一句' }], silent: false });
  const secondAsk = policy2.onBeforeAsk({ key: KEY, items: [{ text: '紧接着又一句' }] });
  ok('同一段安静期只提示一次', () => {
    assert.ok(!secondAsk?.hint, `同一段安静期不该重复提示，实际 ${secondAsk?.hint}`);
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 11.5 沉睡：静默轮不该冒充「刚聊过」 ────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-sleep-'));
  const stateFile = path.join(dir, 'state', 'wake.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const SKEY = 'onebot11:private:1';
  const fakeSchedule = { set() {}, clear() {} };

  fs.writeFileSync(stateFile, JSON.stringify({
    [SKEY]: {
      lastSpeakAt: Date.now() - 60 * 60_000,
      lastProactiveAt: 0,
      lastHintAt: 0,
      lastSeen: '上一句',
    },
  }));

  const p1 = await createDefaultPolicy(
    { wake: { hintAfterMs: 1000, proactive: { enabled: true, idleMinMs: 5000, idleMaxMs: 5000, chance: 1 } } },
    { log: () => {}, root: dir },
  );

  p1.onAfterSend({ key: SKEY, parts: [], schedule: fakeSchedule });
  const afterSilent = JSON.parse(fs.readFileSync(stateFile, 'utf8'))[SKEY];

  ok('沉默轮不推 lastSpeakAt（冷场照常累积）', () => {
    const quiet = Date.now() - Number(afterSilent.lastSpeakAt);
    assert.ok(
      quiet > 55 * 60_000,
      `沉默轮不该刷新对话时间，实际安静 ${Math.round(quiet / 60_000)} 分钟`,
    );
  });

  p1.onAfterSend({ key: SKEY, parts: [{ text: '说了句真话' }], schedule: fakeSchedule });
  const afterSpoke = JSON.parse(fs.readFileSync(stateFile, 'utf8'))[SKEY];
  ok('真的发出东西才推 lastSpeakAt', () => {
    assert.ok(Date.now() - Number(afterSpoke.lastSpeakAt) < 5000, '发过话后应刷新');
    assert.equal(afterSpoke.lastSeen, '说了句真话');
  });

  // 把对话时间拉回一小时前，单独验主动开口的「睡回去」
  const back = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  back[SKEY].lastSpeakAt = Date.now() - 60 * 60_000;
  back[SKEY].lastProactiveAt = 0;
  fs.writeFileSync(stateFile, JSON.stringify(back));

  const p2 = await createDefaultPolicy(
    { wake: { hintAfterMs: 1000, proactive: { enabled: true, idleMinMs: 5000, idleMaxMs: 5000, chance: 1 } } },
    { log: () => {}, root: dir },
  );

  let tries = 0;
  const fakeAskOnce = () => { tries += 1; return { ok: true }; };

  p2.onTimer({ key: SKEY, tag: 'proactive', askOnce: fakeAskOnce });
  const afterPro = JSON.parse(fs.readFileSync(stateFile, 'utf8'))[SKEY];

  ok('冷场够久 → 主动尝试被发起', () => assert.equal(tries, 1));

  ok('尝试只推 lastProactiveAt，不动 lastSpeakAt', () => {
    assert.ok(Date.now() - Number(afterPro.lastProactiveAt) < 5000, '应记下这次尝试');
    assert.ok(
      Date.now() - Number(afterPro.lastSpeakAt) > 55 * 60_000,
      '主动尝试不该把对话时间刷成「刚聊过」',
    );
  });

  p2.onTimer({ key: SKEY, tag: 'proactive', askOnce: fakeAskOnce });
  ok('退避期内不再醒来（这就是「睡回去」）', () => assert.equal(tries, 1));

  p2.onAfterSend({ key: SKEY, parts: [], schedule: fakeSchedule });
  const afterProSilent = JSON.parse(fs.readFileSync(stateFile, 'utf8'))[SKEY];
  ok('主动轮静默结束后，沉默仍从上一句真话算起', () => {
    assert.ok(
      Date.now() - Number(afterProSilent.lastSpeakAt) > 55 * 60_000,
      '静默结束的主动轮不该冒充聊过',
    );
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 12. 策略出错不影响主线 ────────────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-badpolicy-'));
  const sentBad = [];
  const askedBad = [];
  const badPolicy = {
    name: 'bad',
    onIncoming() { throw new Error('故意炸在 onIncoming'); },
    onBeforeAsk() { throw new Error('故意炸在 onBeforeAsk'); },
    onAfterSend() { throw new Error('故意炸在 onAfterSend'); },
  };
  let busBad;
  const aggBad = createAggregator({ windowMs: 20, onFlush: (k, i) => busBad.onBatch(k, i) });
  busBad = new Bus({
    adapter: {
      name: 'f',
      capabilities: { private: true },
      async start() {},
      async send(o) { sentBad.push(o); },
      async stop() {},
    },
    agent: { async ask({ text }) { askedBad.push(text); return { text: '照常回' }; } },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: aggBad,
    turnLog: createTurnLog({ file: path.join(dir, 't.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    policy: badPolicy,
    log: () => {},
  });
  await busBad.attach();
  busBad.onIncoming({
    platform: 'onebot11',
    conversation: { kind: 'private', id: 111 },
    sender: { id: 111 },
    text: '插件全炸也要能聊天',
    raw: {},
    at: Date.now(),
  });
  await sleep(150);
  ok('policy 三个钩子全抛错，消息照样被处理并发出', () => {
    assert.equal(askedBad.length, 1, `期望 1 次 ask，实际 ${askedBad.length}`);
    assert.equal(sentBad.length, 1, `期望 1 次发送，实际 ${sentBad.length}`);
    assert.equal(sentBad[0].parts[0].text, '照常回');
  });
  await busBad.drain();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 13. policy 加载 ───────────────────────────────────────
{
  const { loadPolicy } = await import('./load.js');
  try {
    const p = await loadPolicy('default', { wake: { hintAfterMs: 300000 } }, { log: () => {}, root: path.join(os.tmpdir(), 'yuebai-chat-loadpolicy') });
    const hooksOk = ['shouldWake', 'onIncoming', 'onBeforeAsk', 'onAfterSend', 'onTimer']
      .every((h) => typeof p[h] === 'function');
    results.push([hooksOk, 'loadPolicy 加载 default 且五个钩子都在']);
  } catch (e) {
    results.push([false, `loadPolicy 加载 default 失败 — ${e.message}`]);
  }
  try {
    await loadPolicy('__no_such_policy__', {}, { log: () => {} });
    results.push([false, '加载不存在的 policy 应当报错']);
  } catch {
    results.push([true, '加载不存在的 policy 会报错']);
  }
}

// ── 14. 用量与计价 ───────────────────────────────────────
ok('usage：inputTokens 只算未命中，不当总输入', () => {
  const b = normalizeUsage({ inputTokens: 1000, cacheReadTokens: 5000, outputTokens: 200 });
  assert.equal(b.cacheMiss, 1000);
  assert.equal(b.cacheHit, 5000);
  assert.equal(b.cacheWrite, 0);
  assert.equal(b.output, 200);
  assert.equal(totalTokensOf(b), 6200);
});

ok('usage：空/坏 usage 一律归零且不抛错', () => {
  assert.deepEqual(normalizeUsage(null), { ...ZERO_BUCKETS });
  assert.deepEqual(normalizeUsage(undefined), { ...ZERO_BUCKETS });
  assert.equal(totalTokensOf(normalizeUsage({ inputTokens: 'abc' })), 0);
});

ok('usage：reasoning 不进总量（已经含在 output 里，再加就是重复计费）', () => {
  const b = normalizeUsage({ outputTokens: 100, reasoningTokens: 50 });
  assert.equal(b.output, 100);
  assert.equal(b.reasoning, 50);
  assert.equal(totalTokensOf(b), 100);
});

ok('usage：峰时是谷时的两倍，且只在工作日 9-12 / 14-18', () => {
  // 2026-11-20 是周五：UTC 02:00 = 北京 10:00（峰时），UTC 15:00 = 北京 23:00（谷时）
  const peak = ratesAt('deepseek-flash', Date.UTC(2026, 10, 20, 2, 0));
  const off = ratesAt('deepseek-flash', Date.UTC(2026, 10, 20, 15, 0));
  assert.equal(peak.peak, true);
  assert.equal(off.peak, false);
  assert.equal(peak.cacheMiss, off.cacheMiss * 2);
  assert.equal(peak.output, off.output * 2);
  // 2026-11-22 是周日，同一个点钟不算峰时
  const weekend = ratesAt('deepseek-flash', Date.UTC(2026, 10, 22, 2, 0));
  assert.equal(weekend.peak, false);
});

ok('usage：未知模型按兜底价算，并标 estimated', () => {
  const r = ratesAt('some-unknown-model', Date.UTC(2026, 10, 20, 15, 0));
  assert.equal(r.estimated, true);
  assert.equal(r.model, 'deepseek-flash');
  const known = ratesAt('deepseek-flash', Date.UTC(2026, 10, 20, 15, 0));
  assert.equal(known.estimated, false);
});

ok('usage：分项金额加起来等于合计', () => {
  const b = { cacheMiss: 1000000, cacheHit: 0, cacheWrite: 0, output: 1000000, reasoning: 0 };
  const r = ratesAt('deepseek-flash', Date.UTC(2026, 10, 20, 15, 0));
  const c = costOfBuckets(b, r);
  assert.equal(c.cacheMiss, 1);   // 1M × 1 元/M
  assert.equal(c.output, 4);      // 1M × 4 元/M
  assert.equal(c.total, c.cacheMiss + c.cacheHit + c.cacheWrite + c.output);
});

ok('usage：价目覆盖只换指定项，其余沿用默认', () => {
  const t = resolvePriceTable({ models: { 'deepseek-flash': { off: { cacheMiss: 2 } } } });
  assert.equal(t.models['deepseek-flash'].off.cacheMiss, 2);
  assert.equal(t.models['deepseek-flash'].off.output, 4);      // 没写的沿用默认
  assert.equal(t.models['deepseek-flash'].off.cacheWrite, 2);  // 没写 cacheWrite 跟随 cacheMiss
});

ok('usage：北京日期不受本机时区影响', () => {
  // UTC 2026-11-20 16:00 = 北京 11-21 00:00
  assert.equal(beijingParts(Date.UTC(2026, 10, 20, 16, 0)).date, '2026-11-21');
  assert.equal(beijingParts(Date.UTC(2026, 10, 20, 15, 59)).date, '2026-11-20');
});

ok('bus：makeUsage 全零不记，正常返回总量/输入/花费', () => {
  const solo = new Bus({ log: () => {} });
  assert.equal(solo.makeUsage(null), null);
  assert.equal(solo.makeUsage({ inputTokens: 0, outputTokens: 0 }), null);
  const u = solo.makeUsage({ inputTokens: 1000, outputTokens: 100, model: 'deepseek-flash' });
  assert.equal(u.total, 1100);
  assert.equal(u.input, 1000);
  assert.ok(u.cost > 0);
});

// 端到端：agent 报 usage → 账本里带着 token 与钱；沉默轮也照样记
{
  // 自己的临时目录：不复用上面那个 tmp —— 前面的用例会把它整个删掉，
  // 复用就会拿到一个已经不存在的路径（ENOENT）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-usage-'));
  const logFile = path.join(dir, 'turns.jsonl');
  const sentU = [];
  let mode = 'normal';
  let busU;
  const aggU = createAggregator({ windowMs: 10, onFlush: (key, items) => busU.onBatch(key, items) });
  busU = new Bus({
    adapter: {
      name: 'usage',
      capabilities: { private: true },
      async start() {},
      async send(o) { sentU.push(o); },
      async stop() {},
    },
    agent: {
      async ask() {
        if (mode === 'silent') {
          // 没输出、但输入照样过了一遍模型 —— 这一轮的钱不能因为「它没说话」就不记
          return { parts: [], silent: true, usage: { inputTokens: 800, outputTokens: 20 } };
        }
        return {
          text: '收到',
          usage: { inputTokens: 1000, cacheReadTokens: 5000, outputTokens: 200, model: 'deepseek-flash' },
        };
      },
    },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: aggU,
    turnLog: createTurnLog({ file: logFile }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    log: () => {},
  });
  await busU.attach();
  const say = (text) => busU.onIncoming({
    platform: 'onebot11',
    conversation: { kind: 'private', id: 22 },
    sender: { id: 22 },
    text,
    raw: {},
    at: Date.now(),
  });
  say('第一条');
  await sleep(120);
  mode = 'silent';
  say('第二条');
  await sleep(120);
  await busU.drain();

  const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok('agent 报 usage 时账本记下 token、输入规模与花费', () => {
    assert.equal(rows.length, 2, `期望 2 行账，实际 ${rows.length}`);
    assert.equal(rows[0].tokens, 6200);
    assert.equal(rows[0].inTokens, 6000);
    assert.equal(rows[0].model, 'deepseek-flash');
    assert.ok(rows[0].cost > 0, `期待花费大于 0，实际 ${rows[0].cost}`);
    assert.deepEqual(rows[0].usage, { cacheMiss: 1000, cacheHit: 5000, cacheWrite: 0, output: 200, reasoning: 0 });
  });
  ok('沉默轮照样记账：不开口不等于没花钱', () => {
    assert.equal(rows[1].silent, true);
    assert.equal(rows[1].tokens, 820);
    assert.ok(rows[1].cost > 0, `沉默轮也应有花费，实际 ${rows[1].cost}`);
  });
  fs.rmSync(dir, { recursive: true, force: true });
}

// MCP 模式：发送权在模型手上 —— 不投递就是沉默，投了就按实际发出的记。
// 这里用 bus 自己的 deliverCurrent 充当 gateway 的角色，覆盖整条投递路径。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-mcp-'));
  const logFile = path.join(dir, 'turns.jsonl');
  const sentM = [];
  let busM;
  const aggM = createAggregator({ windowMs: 10, onFlush: (key, items) => busM.onBatch(key, items) });
  busM = new Bus({
    adapter: {
      name: 'mcp',
      capabilities: { private: true },
      async start() {},
      async send(o) { sentM.push(o); },
      async stop() {},
    },
    agent: {
      // 模拟模型在 turn 内调 send：只有它想说话时才投递
      async ask({ text }) {
        if (text.includes('要回')) await busM.deliverCurrent({ text: '在的。' });
        if (text.includes('引用')) await busM.deliverCurrent({ text: '就是这条。', quote: true });
        if (text.includes('分段')) {
          await busM.deliverCurrent({ parts: [{ type: 'text', text: '第一句' }, { type: 'text', text: '第二句' }] });
        }
        return { text: '（思考）', usage: { inputTokens: 500, outputTokens: 30 } };
      },
    },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: aggM,
    turnLog: createTurnLog({ file: logFile }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    sendMode: 'mcp',
    log: () => {},
  });
  await busM.attach();
  const sayM = (text, raw = {}) => busM.onIncoming({
    platform: 'onebot11',
    conversation: { kind: 'private', id: 33 },
    sender: { id: 33 },
    text,
    raw,
    at: Date.now(),
  });

  sayM('要回');
  await sleep(80);
  sayM('不回');
  await sleep(80);
  sayM('分段');
  await sleep(80);
  await busM.drain();

  const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  ok('mcp：模型投了就发，不投就是这一轮沉默', () => {
    assert.equal(rows.length, 3, `期望 3 行账，实际 ${rows.length}`);
    assert.equal(rows[0].silent, false);
    assert.equal(rows[0].out, '在的。');
    assert.equal(rows[1].silent, true);
    assert.equal(rows[1].out, '');
  });
  ok('mcp：模型正文不是回复，进不了聊天', () => {
    assert.ok(!rows[0].out.includes('思考'), `out 不该含模型正文，实际 ${JSON.stringify(rows[0].out)}`);
    assert.equal(sentM.length, 2, `期望发 2 次，实际 ${sentM.length}`);
    assert.equal(sentM[0].parts.length, 1);
    assert.equal(sentM[1].parts.length, 2);
    assert.equal(sentM[0].conversation.id, 33);
  });

  // 引用：模型只需要表达「要挂在那句下面」，具体挂哪一条由 core 从入站消息里取。
  // 模型不该知道 messageId，也不该被迫传一个它看不见的字符串。
  sayM('引用', { messageId: 'm-9001' });
  await sleep(80);
  await busM.drain();
  const quoted = sentM[sentM.length - 1];
  ok('mcp：模型说要引用时，入站 messageId 被挂到出站 meta 上', () => {
    assert.equal(quoted?.meta?.quote, true, `meta.quote 应为 true，实际 ${JSON.stringify(quoted?.meta)}`);
    assert.equal(quoted?.meta?.replyTo, 'm-9001');
  });
  ok('mcp：不写 quote 时不带引用标记（默认不引用）', () => {
    assert.ok(sentM[0]?.meta?.quote !== true, '普通发送不该被自动挂引用');
  });

  let noTurn = null;
  try {
    await busM.deliverCurrent({ text: 'x' });
  } catch (e) {
    noTurn = e;
  }
  ok('mcp：没有在途回合时拒绝投递，而不是猜着发', () => {
    assert.equal(noTurn?.code, 'NO_TURN');
  });

  busM.activeTurns.set('k1#1', { key: 'k1', turnId: 'k1#1', gen: 1, expired: false, conversation: {}, meta: {}, sentCount: 0, sentTexts: [] });
  busM.activeTurns.set('k2#1', { key: 'k2', turnId: 'k2#1', gen: 1, expired: false, conversation: {}, meta: {}, sentCount: 0, sentTexts: [] });
  let ambiguous = null;
  try {
    await busM.deliverCurrent({ text: 'x' });
  } catch (e) {
    ambiguous = e;
  }
  ok('mcp：多个会话在途时拒绝猜测（宁可让它重试）', () => {
    assert.equal(ambiguous?.code, 'AMBIGUOUS');
  });
  busM.activeTurns.clear();

  // 租约到期后的重叠：旧轮还在跑但已标超时，新轮刚开始。
  // 必须投给新轮，而且旧轮的记录不能被新轮覆盖、也不能反过来被删。
  const older = { key: 'same', turnId: 'same#1', gen: 1, expired: true, conversation: { kind: 'private', id: 44 }, meta: {}, sentCount: 0, sentTexts: [] };
  const newer = { key: 'same', turnId: 'same#2', gen: 2, expired: false, conversation: { kind: 'private', id: 44 }, meta: {}, sentCount: 0, sentTexts: [] };
  busM.activeTurns.set('same#1', older);
  busM.activeTurns.set('same#2', newer);
  const before = sentM.length;
  let overlapError = null;
  try {
    await busM.deliverCurrent({ text: '重叠时的投递' });
  } catch (e) {
    overlapError = e;
  }
  ok('mcp：租约重叠时投给新轮，超时那轮不参与', () => {
    assert.equal(overlapError, null, `不该抛错，实际 ${overlapError?.message}`);
    assert.equal(newer.sentCount, 1);
    assert.equal(older.sentCount, 0, '超时那轮不该被记成发言');
    assert.equal(sentM.length, before + 1);
    assert.equal(sentM[sentM.length - 1].conversation.id, 44);
  });
  ok('mcp：收尾只删自己那行，不会顺走别人的记录', () => {
    // 模拟旧轮的 finally：只有「这一行还是我」才删
    if (busM.activeTurns.get(older.turnId) === older) busM.activeTurns.delete(older.turnId);
    assert.ok(busM.activeTurns.has('same#2'), '新轮的记录必须还在');
    assert.equal(busM.activeTurns.get('same#2').sentCount, 1);
  });

  // 全部超时：说明卡住那轮还活着，它再说话就是错轮，宁可拒绝
  busM.activeTurns.clear();
  busM.activeTurns.set('dead#1', { key: 'dead', turnId: 'dead#1', gen: 1, expired: true, conversation: {}, meta: {}, sentCount: 0, sentTexts: [] });
  let deadError = null;
  try {
    await busM.deliverCurrent({ text: 'x' });
  } catch (e) {
    deadError = e;
  }
  ok('mcp：只有超时回合在途时拒绝投递（不猜着发）', () => {
    assert.equal(deadError?.code, 'NO_TURN');
  });
  busM.activeTurns.clear();

  fs.rmSync(dir, { recursive: true, force: true });
}

// 主动开口：policy 拿 askOnce 起一轮 —— 没有用户消息，正文就是策略写的那段
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-proactive-'));
  const logFile = path.join(dir, 'turns.jsonl');
  const sentP = [];
  let busP;
  const aggP = createAggregator({ windowMs: 10, onFlush: (key, items) => busP.onBatch(key, items) });
  busP = new Bus({
    adapter: {
      name: 'proactive',
      capabilities: { private: true },
      async start() {},
      async send(o) { sentP.push(o); },
      async stop() {},
    },
    agent: {
      async ask({ text }) {
        // 主动轮收到的是那段「没人说话」，它自己决定要不要接
        if (text.includes('没有人说话')) await busP.deliverCurrent({ text: '这么久了，在忙吗？' });
        return { text: '（思考）', usage: { inputTokens: 400, outputTokens: 20 } };
      },
    },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: aggP,
    turnLog: createTurnLog({ file: logFile }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    sendMode: 'mcp',
    askOnceMaxPerHour: 1,
    log: () => {},
  });
  await busP.attach();
  const KEYP = 'onebot11:private:55';
  busP.onIncoming({
    platform: 'onebot11',
    conversation: { kind: 'private', id: 55 },
    sender: { id: 55 },
    text: '第一句',
    raw: {},
    at: Date.now(),
  });
  await sleep(80);

  // 从没聊过的会话：不知道该发到哪，必须拒绝而不是瞎猜
  const cold = busP.askOnce({ key: 'never:private:9', prompt: '现在没有人说话。' });

  const fired = busP.askOnce({ key: KEYP, prompt: '现在没有人说话。先判断该不该开口。' });
  await sleep(120);

  const rowsP = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok('主动：没聊过的会话不主动（不知道发给谁）', () => {
    assert.equal(cold?.ok, false);
    assert.equal(cold?.reason, 'nobody-to-talk-to');
  });
  ok('主动：askOnce 起一轮，模型选择开口就发出去', () => {
    assert.equal(fired?.ok, true, `发起失败：${fired?.reason}`);
    // 被动那一轮模型没调 send（本来就该静默），所以只有主动轮发过一次
    assert.equal(sentP.length, 1, `期望只主动发 1 次，实际 ${sentP.length}`);
    assert.equal(sentP[0].parts[0].text, '这么久了，在忙吗？');
    assert.equal(sentP[0].conversation.id, 55);
  });
  ok('主动轮在账上的特征：wakeReason=proactive、inCount=0', () => {
    assert.equal(rowsP.length, 2, `期望 2 行账，实际 ${rowsP.length}`);
    assert.equal(rowsP[1].wakeReason, 'proactive');
    assert.equal(rowsP[1].inCount, 0);
    assert.equal(rowsP[1].in, '现在没有人说话。先判断该不该开口。');
    assert.equal(rowsP[1].silent, false);
  });
  ok('主动：一小时配额用完就拒绝（插件绕不过去）', () => {
    const over = busP.askOnce({ key: KEYP, prompt: '现在没有人说话。' });
    assert.equal(over?.ok, false);
    assert.equal(over?.reason, 'quota');
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 15. 控制台的底料：日志落地 + 配置热加载 ────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-console-'));
  const stdoutLines = [];
  const logFile = path.join(dir, 'b.log');
  const log = createLogTee({ file: logFile, out: (l) => stdoutLines.push(l), maxBytes: 120 });
  log('alpha');
  log('beta', 7);

  ok('日志 tee：stdout 和文件都拿到，tail 能读回来', () => {
    assert.equal(stdoutLines.length, 2);
    const tail = tailFile(logFile, { maxLines: 10 });
    assert.equal(tail.length, 2, `期望 2 行，实际 ${tail.length}`);
    assert.ok(tail[0].includes('alpha'));
    assert.ok(tail[1].includes('beta 7'), `第二行内容不对：${tail[1]}`);
  });

  for (let i = 0; i < 40; i += 1) log(`filler-${i}`.repeat(2));
  ok('日志轮转：超上限换到 .1，主文件重新变小', () => {
    assert.ok(fs.existsSync(`${logFile}.1`), '.1 应该存在');
    assert.ok(fs.statSync(logFile).size < 120);
  });

  // 热加载：改文件才回调；坏 JSON 不生效；内容没变不重复
  const cfgFile = path.join(dir, 'c.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ a: 1 }));
  const seen = [];
  const w = watchConfig({
    file: cfgFile,
    intervalMs: 40,
    log: () => {},
    onReload: (c) => seen.push(c),
  });
  await sleep(90);
  fs.writeFileSync(cfgFile, JSON.stringify({ a: 2 }));
  await sleep(140);
  fs.writeFileSync(cfgFile, '{ 这不是 JSON');
  await sleep(140);
  fs.writeFileSync(cfgFile, JSON.stringify({ a: 2 }));
  await sleep(140);
  w.stop();

  ok('热加载：真改了才回调一次，坏 JSON 与重复内容都不生效', () => {
    assert.equal(seen.length, 1, `期望只回调 1 次，实际 ${seen.length}`);
    assert.equal(seen[0].a, 2);
  });

  // 合并窗口可改：只影响之后到达的消息
  const aggX = createAggregator({ windowMs: 30, onFlush: () => {} });
  aggX.setWindowMs(60);
  ok('合并窗口能热改（不用重建）', () => {
    assert.equal(aggX.windowMs(), 60);
    aggX.setWindowMs('坏值');
    assert.equal(aggX.windowMs(), 60, '坏值不该把窗口改坏');
  });

  // policy 热加载：门槛和常驻插槽都换掉，但计时状态不归零
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-reload-'));
  const p = await createDefaultPolicy({ wake: { hintAfterMs: 600000 } }, { log: () => {}, root: pdir });
  const fakeSchedule = { set() {}, clear() {} };
  p.onAfterSend({ key: 'reloadkey', parts: [{ text: '之前说的' }], schedule: fakeSchedule });
  await sleep(1200);
  const tooEarly = p.onBeforeAsk({ key: 'reloadkey', items: [{ text: 'hi' }] });
  ok('reload 前：门槛 10 分钟，刚过 1 秒不该提示', () => {
    assert.ok(!tooEarly?.hint, `不该有提示，实际 ${tooEarly?.hint}`);
  });

  p.reload({ wake: { hintAfterMs: 1000, resident: '常驻测试' } });
  const afterReload = p.onBeforeAsk({ key: 'reloadkey', items: [{ text: 'hi' }] });
  ok('policy.reload：门槛与常驻插槽都即时生效', () => {
    assert.ok(afterReload?.hint, 'reload 后应能提示');
    assert.ok(afterReload.hint.includes('常驻测试'), `提示里应含常驻插槽，实际 ${afterReload.hint}`);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(pdir, { recursive: true, force: true });
}

// ── 16. 控制台：注册表能扫、接口能答、静态能读 ──────────
{
  const { createConsoleServer } = await import('./console/server.js');
  const projectRoot = path.resolve(import.meta.dirname, '..');
  const srv = await createConsoleServer({ port: 0, root: projectRoot, log: () => {} });

  try {
    ok('控制台：后端注册表扫到了全部接口', () => {
      const paths = srv.routes.map((r) => r.path);
      for (const p of ['/api/snapshot', '/api/ledger', '/api/config', '/api/log', '/api/control', '/api/panels']) {
        assert.ok(paths.includes(p), `少了 ${p}`);
      }
    });

    const call = async (p) => {
      const res = await fetch(`${srv.url}${p}`);
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    const panels = await call('/api/panels');
    ok('控制台：面板注册表列出了至少 4 个面板', () => {
      assert.ok(panels.body?.panels?.length >= 4, `只有 ${panels.body?.panels?.length} 个`);
    });

    const snap = await call('/api/snapshot');
    ok('控制台：/api/snapshot 返回桥信息', () => {
      assert.equal(snap.status, 200);
      assert.ok(snap.body?.bridge && typeof snap.body.bridge.running === 'boolean');
      assert.ok(snap.body?.cost?.today);
    });

    const cfgResp = await call('/api/config');
    ok('控制台：/api/config 脱敏了 token', () => {
      assert.equal(cfgResp.status, 200);
      const token = String(cfgResp.body?.config?.gateway?.token ?? '');
      assert.ok(/•/.test(token), `token 没被遮住：${token}`);
    });

    const html = await fetch(`${srv.url}/`);
    ok('控制台：首页能读到', () => {
      assert.equal(html.status, 200);
    });

    const miss = await call('/api/nope');
    ok('控制台：未知接口回 404 并列出可用路由', () => {
      assert.equal(miss.status, 404);
      assert.ok(Array.isArray(miss.body?.available));
    });
  } finally {
    await srv.close();
  }
}

// ── 17. 健康快照：分级、落盘、边沿告警 ───────────────────
{
  const { createHealthWriter } = await import('./health.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-health-'));
  const file = path.join(dir, 'health.json');
  const logs = [];

  let adapterState = 'connected';
  let adapterStale = false;
  const writer = createHealthWriter({
    file,
    intervalMs: 2000,
    log: (line) => logs.push(line),
    sources: [
      {
        name: 'adapter',
        read: () => ({
          ok: adapterState === 'connected' && !adapterStale,
          problems:
            adapterState === 'reconnecting' ? ['WS 重连中（测试）']
              : adapterStale ? ['WS 僵死（测试）'] : [],
          detail: { state: adapterState, stale: adapterStale },
        }),
      },
      { name: 'boom', read: () => { throw new Error('这一路故意抛错'); } },
    ],
  });

  await writer.tick();
  ok('健康快照：落盘了，而且带 at/degraded/problems/parts', () => {
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(snap.at > 0);
    assert.equal(snap.degraded, true, '有一路抛错就该是 degraded');
    assert.ok(snap.problems.some((p) => p.includes('故意抛错')));
    assert.ok(snap.parts.adapter);
  });

  ok('健康快照：第一次就是异常，也要喊一声（不能默认之前是好的）', () => {
    assert.ok(logs.some((l) => l.includes('链路异常')), `日志：${logs.join(' | ')}`);
  });

  adapterState = 'connected';
  adapterStale = false;
  const before = logs.length;
  await writer.tick();
  ok('健康快照：同一状态不重复刷屏', () => {
    assert.equal(logs.length, before, '状态没变不该再喊');
  });

  writer.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 18. core 的在途轮次能看到 ───────────────────────────
{
  const bus = new Bus({
    adapter: { name: 'echo', capabilities: { private: true }, send: async () => {} },
    agent: { name: 'echo', ask: async () => ({ text: 'ok' }) },
    policy: null,
    log: () => {},
  });

  ok('bus.health：空闲时 activeCount=0', () => {
    assert.equal(bus.health().activeCount, 0);
  });

  // 手动塞一条在途，验证形状（不真的起轮，避免拖慢自检）
  bus.activeTurns.set('k#1', {
    key: 'k',
    turnId: 'k#1',
    gen: 1,
    startedAt: Date.now() - 1000,
    conversation: { kind: 'private', id: '9' },
    expired: false,
    sentCount: 0,
  });
  bus.activeTurns.set('k#0', { key: 'k', turnId: 'k#0', gen: 0, startedAt: Date.now(), expired: true });

  ok('bus.health：在途轮次带 key / 时长 / 租约占比，过期的不算', () => {
    const h = bus.health();
    assert.equal(h.activeCount, 1, `期望 1 条在途，实际 ${h.activeCount}`);
    const row = h.active[0];
    assert.equal(row.key, 'k');
    assert.equal(row.conversation, 'private:9');
    assert.ok(row.ms >= 1000);
    assert.ok(row.leaseUsedPct >= 0 && row.leaseUsedPct <= 100);
  });

  const agg = createAggregator({ windowMs: 100, onFlush: () => {} });
  agg.push({ key: 'k' }, { text: '一条' });
  ok('聚合器 pending：能报出还压在窗口里的批次', () => {
    const p = agg.pending();
    assert.equal(p.length, 1);
    assert.equal(p[0].items, 1);
    agg.dispose?.();
  });
}

// ── 19. 活动流水：按行封顶 + 发送落账 ───────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-act-'));
  const file = path.join(dir, 'activity.log');
  const append = createActivityLog({ file, maxLines: 5 });

  for (let i = 0; i < 8; i += 1) append(`第 ${i} 行`);
  ok('活动流水：超过行数上限就轮转成 .1', () => {
    assert.ok(fs.existsSync(`${file}.1`), '.1 应该存在');
    const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.ok(kept.length <= 5, `实际还剩 ${kept.length} 行`);
  });

  ok('活动流水：行首是本地时间 HH:MM:SS', () => {
    const first = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)[0] ?? '';
    assert.ok(/^\[\d\d:\d\d:\d\d\] /.test(first), `行内容：${first}`);
  });

  ok('clip：超长截断并带省略号，短的原样', () => {
    assert.ok(clip('a'.repeat(100), 80).endsWith('…'));
    assert.equal(clip('a'.repeat(100), 80).length, 81);
    assert.equal(clip('短'), '短');
    assert.equal(clip('含\n换行'), '含 换行', '换行要被压成空格，否则一行会断成两行');
  });

  // 发送动作要落一条 →，这是「回复了」和「生成了」的分界
  const captured = [];
  const fakeAdapter = {
    name: 'fake',
    capabilities: { private: true },
    send: async () => {},
  };
  const busA = new Bus({
    adapter: fakeAdapter,
    agent: { name: 'fake', ask: async () => ({ text: '' }) },
    policy: null,
    splitOptions: { maxChars: 600, maxParts: 3 },
    log: () => {},
    activity: (line) => captured.push(line),
  });
  busA.activeTurns.set('k#1', {
    key: 'onebot11:private:9',
    turnId: 'k#1',
    gen: 1,
    startedAt: Date.now(),
    conversation: { kind: 'private', id: '9' },
    meta: {},
    expired: false,
    sentCount: 0,
    sentTexts: [],
  });
  await busA.deliverCurrent({ text: '你好呀' });
  ok('投递成功时流水账记一条 →（带会话和条数）', () => {
    const hit = captured.find((l) => l.startsWith('→'));
    assert.ok(hit, `实际：${captured.join(' | ')}`);
    assert.ok(hit.includes('private:9'), hit);
    assert.ok(hit.includes('你好呀'), hit);
  });

  // ── 测试投递：不经过模型的「试发一条」 ────────────────────
  const sentT = [];
  const adapterT = {
    name: 'fakeT',
    capabilities: { private: true },
    dryRun: false,
    send: async (out) => { sentT.push(out); },
    async stop() {},
  };
  const busT = new Bus({
    adapter: adapterT,
    agent: { name: 'fakeT', ask: async () => ({ text: '' }) },
    router: new Router({ file: path.join(dir, 'r-t.json') }),
    aggregator: createAggregator({ windowMs: 20, onFlush: (k, i) => busT.onBatch(k, i) }),
    turnLog: createTurnLog({ file: path.join(dir, 't-t.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    testConversations: [{ key: 'fakeT:private:9', conversation: { kind: 'private', id: '9' } }],
    log: () => {},
  });

  await busT.testDeliver({ text: '通道正常。' });
  ok('测试投递：冷启动没聊过天也能按白名单发出去', () => {
    assert.equal(sentT.length, 1);
    assert.equal(sentT[0].conversation.id, '9');
    assert.equal(sentT[0].parts[0].text, '通道正常。');
    assert.equal(sentT[0].meta.test, true, '要带 test 标记，和真回复分开');
  });

  sentT.length = 0;
  await busT.testDeliver({ parts: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] });
  ok('测试投递：给了 parts 就按 parts 发，不再自己切', () => {
    assert.equal(sentT.length, 1);
    assert.equal(sentT[0].parts.length, 2);
  });

  sentT.length = 0;
  let noTarget = null;
  await busT.testDeliver({ key: 'fakeT:private:123', text: 'x' }).catch((e) => { noTarget = e; });
  ok('测试投递：指定不认识的会话 → NO_TARGET，一条都不发', () => {
    assert.ok(noTarget, '应该报错');
    assert.equal(noTarget.code, 'NO_TARGET');
    assert.equal(sentT.length, 0);
  });

  const busU = new Bus({
    adapter: adapterT,
    agent: { name: 'fakeT', ask: async () => ({ text: '' }) },
    router: new Router({ file: path.join(dir, 'r-u.json') }),
    aggregator: createAggregator({ windowMs: 20, onFlush: (k, i) => busU.onBatch(k, i) }),
    turnLog: createTurnLog({ file: path.join(dir, 't-u.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    testConversations: [
      { key: 'fakeT:private:1', conversation: { kind: 'private', id: '1' } },
      { key: 'fakeT:private:2', conversation: { kind: 'private', id: '2' } },
    ],
    log: () => {},
  });
  sentT.length = 0;
  noTarget = null;
  await busU.testDeliver({ text: 'x' }).catch((e) => { noTarget = e; });
  ok('测试投递：白名单不止一个又没聊过 → 拒绝猜，要求指定 key', () => {
    assert.equal(noTarget?.code, 'NO_TARGET');
    assert.equal(sentT.length, 0);
  });

  sentT.length = 0;
  await busU.testDeliver({ key: 'fakeT:private:2', text: '指谁发谁' });
  ok('测试投递：指定 key 就发到那个会话', () => {
    assert.equal(sentT.length, 1);
    assert.equal(sentT[0].conversation.id, '2');
  });

  let rowsT = '';
  try { rowsT = fs.readFileSync(path.join(dir, 't-t.jsonl'), 'utf8').trim(); } catch { /* 文件可能压根没建 */ }
  ok('测试投递不写 turns.jsonl（不是一轮对话，别搅账）', () => assert.equal(rowsT, ''));

  // ── 管理员消息：不经过 QQ，直接把话递给模型 ──────────────
  const askedA = [];
  const adapterA = {
    name: 'fakeA',
    capabilities: { private: true },
    async start() {}, async send() {}, async stop() {},
  };
  let busV;
  const aggV = createAggregator({ windowMs: 1000, onFlush: (k, i) => busV.onBatch(k, i) });
  busV = new Bus({
    adapter: adapterA,
    agent: { name: 'fakeA', ask: async ({ text }) => { askedA.push(text); return { text: '' }; } },
    router: new Router({ file: path.join(dir, 'r-v.json') }),
    aggregator: aggV,
    turnLog: createTurnLog({ file: path.join(dir, 't-v.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    testConversations: [{ key: 'fakeA:private:9', conversation: { kind: 'private', id: '9' } }],
    log: () => {},
  });
  await busV.attach();

  busV.adminSay({ text: '把人设改成毒舌，试三条' });
  await sleep(250); // 合并窗口故意设成 1000ms：这会儿能被问到，说明真的跳过了攒批
  ok('管理员消息：不等合并窗口，立刻进模型', () => {
    assert.equal(askedA.length, 1);
    assert.match(askedA[0], /【控制台·管理员】/);
    assert.match(askedA[0], /把人设改成毒舌/);
  });

  ok('管理员消息：wakeReason 记成 admin，账本里能区分来源', () => {
    const rows = fs.readFileSync(path.join(dir, 't-v.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows[0].wakeReason, 'admin');
    assert.equal(rows[0].inCount, 1);
  });

  const busW = new Bus({
    adapter: adapterA,
    agent: { name: 'fakeA', ask: async () => ({ text: '' }) },
    router: new Router({ file: path.join(dir, 'r-w.json') }),
    aggregator: createAggregator({ windowMs: 20, onFlush: (k, i) => busW.onBatch(k, i) }),
    turnLog: createTurnLog({ file: path.join(dir, 't-w.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    access: createAccessGuard({ allow: { fakeA: { private: [1] } } }),
    testConversations: [{ key: 'fakeA:private:9', conversation: { kind: 'private', id: '9' } }],
    log: () => {},
  });
  busW.adminSay({ text: '想绕过白名单' });
  await sleep(80);
  ok('管理员消息也要过白名单：名单外的会话一条都进不去', () => {
    assert.equal(busW.inboundChains.size, 0, '被挡下时不该建立入站链');
  });

  let adminErr = null;
  try { busV.adminSay({ text: '   ' }); } catch (e) { adminErr = e; }
  ok('管理员消息：空内容直接拒绝，不白跑一轮', () => {
    assert.ok(adminErr);
    assert.equal(adminErr.status, 400);
    assert.equal(askedA.length, 1, '不该多问一次');
  });

  // ── 目标解析：手输一个 id，两个功能共用同一套判断 ──────────
  ok('解析目标：只给号，按白名单判断是私聊还是群', () => {
    const t = busV.resolveTarget('9');
    assert.equal(t.key, 'fakeA:private:9');
    assert.equal(t.conversation.kind, 'private');
  });

  ok('解析目标：private:9 自动补上平台前缀', () => {
    assert.equal(busV.resolveTarget('private:9').key, 'fakeA:private:9');
  });

  ok('解析目标：完整 key 原样认', () => {
    assert.equal(busV.resolveTarget('fakeA:private:9').key, 'fakeA:private:9');
  });

  ok('解析目标：不认识的号直接拒，不瞎猜', () => {
    let e = null;
    try { busV.resolveTarget('999999'); } catch (err) { e = err; }
    assert.equal(e?.code, 'NO_TARGET');
  });

  const busX = new Bus({
    adapter: adapterA,
    agent: { name: 'fakeA', ask: async () => ({ text: '' }) },
    router: new Router({ file: path.join(dir, 'r-x.json') }),
    aggregator: createAggregator({ windowMs: 20, onFlush: (k, i) => busX.onBatch(k, i) }),
    turnLog: createTurnLog({ file: path.join(dir, 't-x.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 3 },
    testConversations: [
      { key: 'fakeA:private:7', conversation: { kind: 'private', id: '7' } },
      { key: 'fakeA:group:7', conversation: { kind: 'group', id: '7' } },
    ],
    log: () => {},
  });
  ok('解析目标：同一个号既是私聊又是群 → 拒绝猜，要求写全', () => {
    let e = null;
    try { busX.resolveTarget('7'); } catch (err) { e = err; }
    assert.equal(e?.code, 'AMBIGUOUS');
    assert.match(String(e?.message), /private:7/);
  });

  // ── 分条：几条归模型，桥只校验不改造 ────────────────────
  const sentP = [];
  const busP = new Bus({
    adapter: {
      name: 'fakeP',
      capabilities: { private: true },
      send: async (out) => { sentP.push(out); },
    },
    agent: { name: 'fakeP', ask: async () => ({ text: '' }) },
    // splitWarn 默认关（默认开着几乎每次 send 都要多嘴一句）；这里显式打开测它本身。
    splitOptions: { maxChars: 600, maxParts: 8, splitWarn: true },
    log: () => {},
  });

  ok('parts：字符串数组直接用（schema 声明的就是这种）', () => {
    const out = busP.toParts({ parts: ['第一句', '第二句'] });
    assert.equal(out.length, 2);
    assert.equal(out[0].text, '第一句');
  });

  ok('parts：超过条数上限直接拒，不替模型合并', () => {
    let e = null;
    try { busP.toParts({ parts: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }); } catch (err) { e = err; }
    assert.equal(e?.code, 'TOO_MANY_PARTS');
    assert.equal(e?.status, 400);
  });

  ok('parts：某一条超字数直接拒', () => {
    let e = null;
    try { busP.toParts({ parts: ['x'.repeat(700)] }); } catch (err) { e = err; }
    assert.equal(e?.code, 'PART_TOO_LONG');
  });

  ok('parts：没给 parts 就退回按整段 text 切', () => {
    assert.equal(busP.toParts({ text: '整段话。' }).length, 1);
  });

  busP.activeTurns.set('p#1', {
    key: 'fakeP:private:9',
    turnId: 'p#1',
    gen: 1,
    startedAt: Date.now(),
    conversation: { kind: 'private', id: '9' },
    meta: {},
    expired: false,
    sentCount: 0,
    sentTexts: [],
  });

  const sent1 = await busP.deliverCurrent({ parts: ['第一句。', '第二句。', '第三句。'] });
  ok('连发 3 条不给多余提示，三条照发不合并', () => {
    assert.equal(sent1.parts, 3);
    assert.equal(sentP[0].parts.length, 3);
    assert.equal(sent1.hint, undefined, '不再有「你连发了」那句');
    assert.equal(sent1.warn, null, '断点都正常也不该多嘴');
  });

  const sent2 = await busP.deliverCurrent({ parts: ['其实我不是故意把', '那句话咽回去的。'] });
  ok('断点像把一句话拆两半时给 warn，但不拦', () => {
    assert.match(String(sent2.warn), /像是把同一句话拆开了/);
    assert.equal(sentP[1].parts.length, 2, '照样两条发出去');
  });

  const busD = new Bus({
    adapter: { name: 'fakeD', capabilities: { private: true }, send: async () => {} },
    agent: { name: 'fakeD', ask: async () => ({ text: '' }) },
    splitOptions: { maxChars: 600, maxParts: 8 },
    log: () => {},
  });
  busD.activeTurns.set('d#1', {
    key: 'fakeD:private:9', turnId: 'd#1', gen: 1, startedAt: Date.now(),
    conversation: { kind: 'private', id: '9' }, meta: {}, expired: false, sentCount: 0, sentTexts: [],
  });
  const rD = await busD.deliverCurrent({ parts: ['其实我不是故意把', '那句话咽回去的。'] });
  ok('默认不开这条 warn：同样的断点，没配 splitWarn 就不多嘴', () => {
    assert.equal(rD.warn, null);
  });

  fs.rmSync(dir, { recursive: true, force: true });

  // ── 表情：parts 里混一个 {"sticker":"名字"} ──────────────────
  const stkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-stk-'));
  fs.writeFileSync(path.join(stkDir, '无语.png'), Buffer.from('fakepng'));
  fs.writeFileSync(path.join(stkDir, '好耶.gif'), Buffer.from('fakegif'));

  const busS = new Bus({
    adapter: { name: 'fakeS', dryRun: false, send: async () => {} },
    agent: { name: 'fakeS', ask: async () => ({ text: '' }) },
    splitOptions: { maxChars: 600, maxParts: 8 },
    stickerDir: stkDir,
    log: () => {},
  });

  ok('表情：字符串和表情混排，表情解析成带真实路径的元素', () => {
    const out = busS.toParts({ parts: ['说句话', { sticker: '无语' }] });
    assert.equal(out.length, 2);
    assert.equal(out[1].type, 'sticker');
    assert.equal(out[1].name, '无语');
    assert.equal(out[1].format, 'png');
    assert.ok(fs.existsSync(out[1].file), '路径必须是磁盘上真实存在的文件');
  });

  ok('表情在前、文字在后也认（顺序就是模型写的顺序）', () => {
    const out = busS.toParts({ parts: [{ sticker: '好耶' }, '话在后头'] });
    assert.equal(out[0].type, 'sticker');
    assert.equal(out[1].text, '话在后头');
  });

  ok('表情不占字数配额：600 字正文加一张表情照样能发', () => {
    assert.equal(busS.toParts({ parts: ['字'.repeat(600), { sticker: '无语' }] }).length, 2);
  });

  ok('表情：名字不在图库里报 BAD_STICKER，并让人去看 sticker_list', () => {
    let e = null;
    try { busS.toParts({ parts: [{ sticker: '根本没有这张' }] }); } catch (err) { e = err; }
    assert.equal(e?.code, 'BAD_STICKER');
    assert.match(String(e?.message), /sticker_list/);
  });

  ok('表情：名字里带路径或 .. 一律拒，不许指到目录外', () => {
    for (const bad of ['../无语', '..\\无语.png', 'C:\\Windows\\win.ini']) {
      let e = null;
      try { busS.toParts({ parts: [{ sticker: bad }] }); } catch (err) { e = err; }
      assert.equal(e?.code, 'BAD_STICKER', `「${bad}」应该被拒`);
    }
  });

  ok('表情：桥没配表情目录时直接拒，不是静默丢弃', () => {
    const busNo = new Bus({
      adapter: { name: 'fakeN', dryRun: false, send: async () => {} },
      agent: { name: 'fakeN', ask: async () => ({ text: '' }) },
      splitOptions: { maxChars: 600, maxParts: 8 },
      log: () => {},
    });
    let e = null;
    try { busNo.toParts({ parts: [{ sticker: '无语' }] }); } catch (err) { e = err; }
    assert.equal(e?.code, 'STICKER_DISABLED');
  });

  ok('表情：断点检测只看纯文字，不把 [表情:x] 当半句话', () => {
    const only = textOnlyOf(busS.toParts({ parts: ['我说完这句了。', { sticker: '无语' }] }));
    assert.equal(only.length, 1);
    assert.equal(only[0], '我说完这句了。');
  });

  ok('表情：日志视图把表情渲染成 [表情:名字]', () => {
    const view = partsAsText(busS.toParts({ parts: ['话', { sticker: '好耶' }] }));
    assert.equal(view[1], '[表情:好耶]');
  });

  fs.rmSync(stkDir, { recursive: true, force: true });
}

// ── 分条间隔：固定值 / 随机区间 ───────────────────────────
{
  ok('分条间隔：区间写法原样接受，单数字退化成固定', () => {
    assert.deepEqual(parseDelayRange([1500, 3500], 400), [1500, 3500]);
    assert.deepEqual(parseDelayRange(400, 400), [400, 400]);
    assert.deepEqual(parseDelayRange('400', 400), [400, 400], '字符串数字也认');
  });

  ok('分条间隔：逆序、负数、坏值一律退回固定值，不让笔误变成负延迟', () => {
    assert.deepEqual(parseDelayRange([3500, 1500], 400), [400, 400]);
    assert.deepEqual(parseDelayRange([-1, 2000], 400), [400, 400]);
    assert.deepEqual(parseDelayRange('坏值', 400), [400, 400]);
    assert.deepEqual(parseDelayRange(undefined, 400), [400, 400]);
  });
}

// ── 入站引用：对方引用旧消息时，把被引正文补进 prompt ─────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-quote-'));
  let seen = '';
  let busQ;
  const aggQ = createAggregator({ windowMs: 10, onFlush: (key, items) => busQ.onBatch(key, items) });
  busQ = new Bus({
    adapter: {
      name: 'quoteFake',
      capabilities: { private: true },
      async start() {},
      async send() {},
      async stop() {},
      async getMsg(id) {
        return id === 'q-1' ? { messageId: 'q-1', text: '上次那句被引用的话', name: '他' } : null;
      },
    },
    agent: {
      name: 'quoteFake',
      async ask({ text }) { seen = text; return { text: '' }; },
    },
    router: new Router({ file: path.join(dir, 'r.json') }),
    aggregator: aggQ,
    turnLog: createTurnLog({ file: path.join(dir, 't.jsonl') }),
    splitOptions: { maxChars: 600, maxParts: 8 },
    log: () => {},
  });
  await busQ.attach();
  const sayQ = (text, raw) => busQ.onIncoming({
    platform: 'onebot11',
    conversation: { kind: 'private', id: 77 },
    sender: { id: 77 },
    text,
    raw,
    at: Date.now(),
  });

  sayQ('这句是什么意思', { messageId: 'm-2', quote: 'q-1' });
  await sleep(60);
  await busQ.drain();
  ok('入站引用：对方引用旧消息时，被引正文被补进 prompt', () => {
    assert.ok(seen.includes('上次那句被引用的话'), `prompt 里该有被引用内容，实际：${seen}`);
  });

  seen = '';
  sayQ('我引自己这句', { messageId: 'm-3', quote: 'm-3' });
  await sleep(60);
  await busQ.drain();
  ok('入站引用：引用的就是本条时不重复贴一遍', () => {
    assert.ok(!seen.includes('他引用了这条消息'), `不该补引用前缀，实际：${seen}`);
  });

  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 合并窗口上限 / 一轮的结局 / 记忆身份 / 崩溃捞回 ──
{
  // ① 最长等待：一个人不停地说，也不能把这一轮无限往后推
  {
    const flushes = [];
    const t0 = Date.now();
    const aggCap = createAggregator({
      windowMs: 60,
      maxWaitMs: 150,
      onFlush: (k, items, meta) => flushes.push({
        at: Date.now() - t0, n: items.length, capped: Boolean(meta?.capped),
      }),
    });
    for (let i = 0; i < 10; i += 1) {
      aggCap.push('k', { text: `第${i}句` });
      await sleep(30);
    }
    ok('合并窗口：一直有消息时按最长等待放行，不会无限拖后', () => {
      assert.ok(flushes.length >= 1, '一次都没放行');
      assert.ok(flushes[0].at <= 250, `第一批该在 150ms 左右放行，实际 ${flushes[0].at}ms`);
      assert.equal(flushes[0].capped, true, '该标记成「到上限截出来的」');
    });
  }

  // ② 一轮的结局：沉默 / 工具不可用 / 投递失败 必须分得开
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-outcome-'));
    async function runOnce({ presence, ask }) {
      const logFile = path.join(dir, `t-${Math.random().toString(16).slice(2)}.jsonl`);
      let b;
      const a = createAggregator({ windowMs: 5, onFlush: (k, items) => b.onBatch(k, items) });
      b = new Bus({
        adapter: {
          name: 'x',
          capabilities: { private: true },
          async start() {},
          async send() { throw new Error('mcp 模式不该走 adapter.send'); },
          async stop() {},
        },
        agent: { ask },
        router: new Router({ file: path.join(dir, 'r.json') }),
        aggregator: a,
        turnLog: createTurnLog({ file: logFile }),
        splitOptions: { maxChars: 600, maxParts: 3 },
        sendMode: 'mcp',
        mcpPresence: presence,
        log: () => {},
      });
      await b.attach();
      b.onIncoming({
        platform: 'x',
        conversation: { kind: 'private', id: 1 },
        sender: { id: 1 },
        text: '在吗',
        raw: {},
        at: Date.now(),
      });
      await sleep(80);
      await b.drain();
      return JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop());
    }

    const rowSilent = await runOnce({
      presence: { lastAliveAt: Date.now(), everAlive: true, lastEvent: null },
      ask: async () => ({ text: '' }),
    });
    ok('结局：工具在场、模型没调 send → silent', () => {
      assert.equal(rowSilent.outcome, 'silent');
      // 账上必须写明这一轮进了哪个后端会话，否则「别名生效了没」查不出来
      assert.equal(rowSilent.memoryKey, rowSilent.key);
    });

    const rowNoTool = await runOnce({
      presence: { lastAliveAt: 0, everAlive: true, lastEvent: null },
      ask: async () => ({ text: '' }),
    });
    ok('结局：MCP 根本没连上 → tool_unavailable，不再冒充沉默', () => {
      assert.equal(rowNoTool.outcome, 'tool_unavailable');
      assert.equal(rowNoTool.mcpAlive, false);
    });

    const rowFail = await runOnce({
      presence: { lastAliveAt: Date.now(), everAlive: true, lastEvent: null },
      ask: async () => { throw new Error('模型那边炸了'); },
    });
    ok('结局：agent 抛错 → deliver_failed', () => {
      assert.equal(rowFail.outcome, 'deliver_failed');
    });

    const rowEmpty = await runOnce({
      presence: { lastAliveAt: Date.now(), everAlive: true, lastEvent: { at: Date.now(), kind: 'send-empty' } },
      ask: async () => ({ text: '' }),
    });
    ok('结局：调了 send 却没写内容 → empty_send（既不是沉默，也不是故障）', () => {
      assert.equal(rowEmpty.outcome, 'empty_send');
    });

    // 起轮时工具在场、跑到一半掉线：和「起轮时就没连上」修法完全不同，账上要能分开
    const midway = { lastAliveAt: Date.now(), everAlive: true, lastEvent: null };
    const rowBroken = await runOnce({
      presence: midway,
      ask: async () => { midway.lastAliveAt = 0; return { text: '' }; },
    });
    ok('结局：起轮时工具在场、中途掉了 → tool_unavailable，前后态都记下来', () => {
      assert.equal(rowBroken.outcome, 'tool_unavailable');
      assert.equal(rowBroken.mcpAliveBefore, true);
      assert.equal(rowBroken.mcpAlive, false);
    });

    // 旧版 server 压根不会报心跳。这种「没消息」是能力缺失，不是故障 ——
    // 否则升级过程中所有沉默都会被记成「工具挂了」，账本直接失去意义。
    const rowLegacy = await runOnce({
      presence: { lastAliveAt: 0, everAlive: false, lastEvent: null },
      ask: async () => ({ text: '' }),
    });
    ok('结局：从没报过心跳的旧版 server → 沉默仍记 silent，不冒充故障', () => {
      assert.equal(rowLegacy.outcome, 'silent');
      assert.equal(rowLegacy.mcpAlive, null);
    });

    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ③ 记忆身份：默认等于会话键，配了别名才改
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-router-'));
    const r = new Router({
      file: path.join(dir, 'r.json'),
      aliases: { 'webchat:private:owner': 'onebot11:private:123' },
    });
    ok('记忆身份：没配别名时会话键就是它自己', () => {
      assert.equal(r.memoryKeyOf('onebot11:private:999'), 'onebot11:private:999');
    });
    ok('记忆身份：配了别名就归到同一个身份，adapter 不用谎报平台', () => {
      assert.equal(r.memoryKeyOf('webchat:private:owner'), 'onebot11:private:123');
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ④ 崩溃捞回：窗口里没送出去的话，重启后能接着说
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-rescue-'));
    const pendingFile = path.join(dir, 'pending.json');
    const seen = [];
    const t0 = Date.now();
    fs.writeFileSync(pendingFile, JSON.stringify({
      at: t0,
      batches: [{
        key: 'onebot11:private:55',
        openedAt: t0 - 4000,
        items: [{
          text: '崩之前那句',
          at: t0,
          platform: 'onebot11',
          sender: { id: 55 },
          conversation: { kind: 'private', id: 55 },
          messageId: 'm-9',
          hadMedia: false,
        }],
      }],
    }), 'utf8');

    let bR;
    const aR = createAggregator({ windowMs: 5, onFlush: (k, items) => bR.onBatch(k, items) });
    bR = new Bus({
      adapter: {
        name: 'x',
        capabilities: { private: true },
        async start() {},
        async send() {},
        async stop() {},
      },
      agent: { async ask({ text }) { seen.push(text); return { text: '' }; } },
      router: new Router({ file: path.join(dir, 'r.json') }),
      aggregator: aR,
      turnLog: createTurnLog({ file: path.join(dir, 't.jsonl') }),
      splitOptions: { maxChars: 600, maxParts: 3 },
      sendMode: 'mcp',
      mcpPresence: { lastAliveAt: Date.now(), everAlive: true, lastEvent: null },
      pendingFile,
      rescueTtlMs: 300000,
      log: () => {},
    });
    await bR.attach();
    const got = bR.restorePending();
    await sleep(80);
    await bR.drain();
    ok('崩溃捞回：窗口里没送出去的话，重启后接着问', () => {
      assert.equal(got.restored, 1);
      assert.ok(seen.some((t) => t.includes('崩之前那句')), `模型该看到那句话，实际：${seen.join('|')}`);
    });

    // 太旧的不捞：崩了一整夜，第二天早上不该突然接昨晚的话
    fs.writeFileSync(pendingFile, JSON.stringify({
      at: t0,
      batches: [{
        key: 'onebot11:private:55',
        openedAt: t0 - 3600_000,
        items: [{
          text: '一小时前那句',
          at: t0,
          platform: 'onebot11',
          sender: { id: 55 },
          conversation: { kind: 'private', id: 55 },
          messageId: 'm-8',
        }],
      }],
    }), 'utf8');
    const got2 = bR.restorePending();
    ok('崩溃捞回：超过时限的丢掉，不留到第二天', () => {
      assert.equal(got2.restored, 0);
      assert.equal(got2.dropped, 1);
    });

    ok('崩溃丢话：丢掉不等于当没发生，留一份记录给总览看', () => {
      const f = path.join(dir, 'pending-dropped.json');
      assert.ok(fs.existsSync(f), '该写 discard 记录');
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
      assert.equal(rec.batches.length, 1);
      assert.equal(rec.batches[0].count, 1);
      assert.equal(rec.batches[0].key, 'onebot11:private:55');
      assert.equal(rec.batches[0].texts[0], '一小时前那句');
    });

    fs.rmSync(dir, { recursive: true, force: true });
  }
  // ⑤ 运行副本自动同步：仓库 src 更新过就复制到 dist，别的位置一律不动
  {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-selfsync-'));
    const repo = path.join(base, 'repo');
    const run = path.join(repo, 'dist', 'yuebai-chat');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(run, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), '// 新版\n'.repeat(20), 'utf8');
    fs.writeFileSync(path.join(run, 'src', 'a.js'), '// 旧版\n', 'utf8');

    const got = autoSyncDist({ root: run });
    ok('运行副本同步：仓库源码更新过就自动复制过去', () => {
      assert.equal(got.reason, 'ok');
      assert.ok(got.synced >= 1, `该复制至少 1 个，实际 ${got.synced}`);
      assert.equal(fs.readFileSync(path.join(run, 'src', 'a.js'), 'utf8'), fs.readFileSync(path.join(repo, 'src', 'a.js'), 'utf8'));
    });

    const got2 = autoSyncDist({ root: run });
    ok('运行副本同步：已经一致就不重复复制', () => {
      assert.equal(got2.synced, 0);
    });

    const got3 = autoSyncDist({ root: path.join(base, '随便一个目录') });
    ok('运行副本同步：不在 dist 布局里就什么都不做', () => {
      assert.equal(got3.reason, 'not-dist');
      assert.equal(got3.synced, 0);
    });

    // 内容一样、时间戳更旧：靠 mtime 会白抄一遍（拷贝、解压、git checkout 都会改它）
    fs.utimesSync(path.join(run, 'src', 'a.js'), new Date(), new Date(Date.now() - 86_400_000));
    ok('运行副本同步：内容一样就不复制，不看时间戳', () => {
      assert.equal(autoSyncDist({ root: run }).synced, 0);
    });

    // 内容不同、源文件时间戳反而更旧：靠 mtime 会漏掉这次改动
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), '// 又改了一次\n', 'utf8');
    const old = new Date(Date.now() - 86_400_000);
    fs.utimesSync(path.join(repo, 'src', 'a.js'), old, old);
    const gotOld = autoSyncDist({ root: run });
    ok('运行副本同步：内容不同就复制，哪怕源文件时间戳更旧', () => {
      assert.equal(gotOld.synced, 1);
      assert.deepEqual(gotOld.overwritten, [path.join('src', 'a.js')]);
    });

    ok('运行副本同步：覆盖前把旧版留一份，冲错了还捞得回来', () => {
      const bak = path.join(run, 'state', 'sync-backup', 'src', 'a.js');
      assert.ok(fs.existsSync(bak), '该留备份');
      assert.equal(fs.readFileSync(bak, 'utf8'), '// 新版\n'.repeat(20));
    });

    fs.rmSync(base, { recursive: true, force: true });
  }

  // ⑥ 两个来源映射到同一记忆身份：共用一条队列，不会抢同一个后端会话
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-alias-'));
    let release;
    const gate = new Promise((r) => { release = r; });
    const asked = [];
    let b;
    const a = createAggregator({ windowMs: 5, onFlush: (k, items) => b.onBatch(k, items) });
    b = new Bus({
      adapter: {
        name: 'x',
        capabilities: { private: true },
        async start() {},
        async send() {},
        async stop() {},
      },
      agent: { async ask({ text }) { asked.push(text); await gate; return { text: '' }; } },
      router: new Router({
        file: path.join(dir, 'r.json'),
        aliases: { 'webchat:private:1': 'onebot11:private:2' },
      }),
      aggregator: a,
      turnLog: createTurnLog({ file: path.join(dir, 't.jsonl') }),
      splitOptions: { maxChars: 600, maxParts: 3 },
      sendMode: 'mcp',
      mcpPresence: { lastAliveAt: Date.now(), everAlive: true, lastEvent: null },
      log: () => {},
    });
    await b.attach();
    const mk = (platform, id, text) => ({
      platform,
      conversation: { kind: 'private', id },
      sender: { id },
      text,
      raw: {},
      at: Date.now(),
    });
    b.onIncoming(mk('onebot11', 2, '第一句'));
    await sleep(60);
    b.onIncoming(mk('webchat', 1, '另一个平台的一句'));
    await sleep(30);

    ok('记忆身份：两个来源共用同一条队列，第二个不会另起一轮去抢同一个后端会话', () => {
      assert.equal(b.states.size, 1, `states 该只有一份，实际 ${b.states.size}`);
      assert.equal(b.states.get('onebot11:private:2').pending.length, 1);
      assert.equal(asked.length, 1, '同一刻只该有一轮在问');
    });

    release();
    await sleep(150);
    await b.drain();
    ok('记忆身份：上一轮结束后接着处理另一个平台那句，不是丢掉也不是并发', () => {
      assert.equal(asked.length, 2);
      assert.ok(asked[1].includes('另一个平台的一句'), `第二问该是那句，实际：${asked[1]}`);
    });

    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── 汇总 ────────────────────────────────────────────────
let failed = 0;
for (const [passed, name] of results) {
  if (!passed) failed += 1;
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
