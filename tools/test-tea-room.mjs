// 茶水间（单房间 Beta）生命周期、群聊插件隔离与历史清理单元测试。
// 完全使用临时目录与临时 bundleDir，不碰真实 config.json、roles/、state/ 与 ~/.dsh。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import yaml from 'js-yaml';
import { createRooms } from '../src/rooms/index.js';
import { isPluginAllowedForKey } from '../src/friends.js';
import { buildPreset } from './build-preset.mjs';
import { createTeaRoomService, inspectRoomPresets } from '../src/tea-room.js';
import createWebchatAdapter from '../src/adapters/webchat.js';

// 1) createRooms：未写 K 时默认 DEFAULT_K 可用；热增删房间、syncConfig 对齐。
{
  const rm = createRooms({
    config: {},
    bus: { onIncoming() {} },
    log: () => {},
  });
  rm.start();
  rm.upsertRoom('main', { T: 60000, members: [{ agent: 'm1', label: '甲', preset: 'room-t-m1' }] });
  assert.equal(rm.rooms.size, 1);
  assert.equal(rm.rooms.get('main').K, 2);
  assert.ok(rm.rooms.get('main').members[0].timer, '热装配成员应立刻排上唤醒定时器');

  // 参数未变时 syncConfig 不重抽时刻（不随意顺延成员下一次醒）。
  const beforeNextAt = rm.rooms.get('main').members[0].nextAt;
  rm.syncConfig({ main: { T: 60000, members: [{ agent: 'm1', label: '甲', preset: 'room-t-m1' }] } });
  assert.equal(rm.rooms.get('main').members[0].nextAt, beforeNextAt);

  rm.syncConfig({});
  assert.equal(rm.rooms.size, 0);
  rm.stop();
}

// 2) 群聊内默认不挂桥侧插件（不写名单特判），但插件可在 manifest 声明 allowInGroup:true 自愿接入；私聊不受影响。
{
  const manifest = { id: 'memory-v2' };
  assert.equal(isPluginAllowedForKey('unused', manifest, 'webchat:group:main.m1'), false);
  assert.equal(isPluginAllowedForKey('unused', manifest, 'group:main.m1'), false);
  assert.equal(isPluginAllowedForKey('unused', { id: 'group-dice', allowInGroup: true }, 'webchat:group:main.m1'), true);
  assert.equal(isPluginAllowedForKey('unused', manifest, 'webchat:private:owner'), true);
}

// 2b) Bus 通用可信入站与 adoptExisting 透传：外部 adapter 群消息过不了白名单；桥内 trustedIncoming 放行并传 adoptExisting:false。
{
  const { Bus } = await import('../src/core/bus.js');
  const { Router } = await import('../src/core/router.js');
  const { createAggregator } = await import('../src/core/aggregate.js');
  const { createTurnLog } = await import('../src/core/log.js');
  const { createAccessGuard } = await import('../src/core/access.js');
  const bTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-bus-test-'));
  try {
    const asks = [];
    const agent = { ask: async (args) => { asks.push(args); return { text: '', parts: [], silent: true }; } };
    const adapter = { name: 'onebot11', capabilities: { group: true, parts: true }, async send() {} };
    const aggregator = createAggregator({ windowMs: 10, onFlush: (k, items) => bus.onBatch(k, items) });
    const bus = new Bus({
      adapter, agent, access: createAccessGuard({ allow: { onebot11: { private: [], groups: [] } }, allowAllWhenEmpty: false }),
      router: new Router({ file: path.join(bTmp, 'router.json') }),
      aggregator,
      turnLog: createTurnLog({ file: path.join(bTmp, 'turns.jsonl') }),
      log: () => {},
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 1. 外部群消息无凭证 -> 白名单拦下
    bus.onIncoming({ platform: 'onebot11', conversation: { kind: 'group', id: 'main.m1' }, sender: { id: 'qq1' }, text: '外部群消息', messageId: 'ext1' });
    await sleep(80);
    assert.equal(asks.length, 0, '外部群消息不应绕过白名单');
    // 2. 桥内可信唤醒（带 adoptExisting:false 与 preset）-> 放行并透传参数
    bus.onIncoming({
      platform: 'onebot11', conversation: { kind: 'group', id: 'main.m1' }, sender: { id: 'local' },
      preset: 'room-xyz-m1', adoptExisting: false, trustedIncoming: true, text: '内部唤醒', messageId: 'int1',
    }, { immediate: true });
    await sleep(120);
    assert.equal(asks.length, 1, '桥内 trustedIncoming 群唤醒应到达 agent');
    assert.equal(asks[0].adoptExisting, false);
    assert.equal(asks[0].preset, 'room-xyz-m1');
    // 3. forgetConversation 清掉在途/通道状态
    bus.forgetConversation('onebot11:group:main.m1');
  } finally {
    fs.rmSync(bTmp, { recursive: true, force: true });
  }
}

// 3) buildPreset：干净根目录（roles/contract.txt 不存在，退回 examples/roles 模板）+ YAML 合法性 + 当前 node 回退。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-room-test-'));
try {
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'examples', 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
  const bundleDir = path.join(tmp, 'bundle');

  // 只有 examples/roles 里的契约时也能生成群聊 preset（公开仓库干净 clone 场景）
  fs.writeFileSync(path.join(tmp, 'examples', 'roles', 'contract.txt'), '【公开契约】用 send 说话，也可以不说。', 'utf8');
  fs.writeFileSync(path.join(tmp, 'examples', 'roles', 'group.txt'), '【群聊契约】在群里说话前想清楚，不必句句接。', 'utf8');
  fs.writeFileSync(path.join(tmp, 'roles', '阿梨.md'), '# 阿梨\n\n性格温和，喜欢泡茶。', 'utf8');
  fs.writeFileSync(path.join(tmp, 'roles', '小夏.md'), '# 小夏\n\n活泼，爱讲冷笑话。', 'utf8');

  {
    const b = buildPreset({
      projectRoot: tmp,
      card: 'roles/阿梨.md',
      preset: 'room-testyaml-m1',
      agent: 'm1',
      group: true,
      name: '阿梨（测试）',
      bundleDir,
      quiet: true,
    });
    assert.ok(fs.existsSync(b.patchFile));
    const doc = yaml.load(fs.readFileSync(b.patchFile, 'utf8'));
    const presetNode = doc[0].insert[0].config;
    assert.equal(presetNode.id, 'room-testyaml-m1');
    const prefix = presetNode.plugins.find((p) => p.id === 'persona').config.prefix;
    assert.ok(prefix.includes('性格温和，喜欢泡茶。'));
    assert.ok(prefix.includes('【公开契约】'));
    assert.ok(prefix.includes('【群聊契约】'));
    const mcp = presetNode.plugins.find((p) => p.id === 'mcp-yuebai-chat').config;
    assert.equal(fs.existsSync(mcp.command), true, `MCP node 路径必须真实存在：${mcp.command}`);
    assert.ok(mcp.args.includes('--agent=m1'));
    assert.equal(inspectRoomPresets(['room-testyaml-m1'], { bundleDir })[0].registered, true);
    fs.unlinkSync(b.patchFile);
  }

  // 4) 完整创建 → 重复创建被拒 → 删除清理 → 可再次创建 闭环（桥内服务层）。
  const cfgFile = path.join(tmp, 'config.json');
  const writeCfg = (obj) => fs.writeFileSync(cfgFile, JSON.stringify(obj, null, 2), 'utf8');
  writeCfg({ adapter: 'webchat', rooms: {} });

  const rooms = createRooms({ config: {}, bus: { onIncoming() {} }, log: () => {} });
  rooms.start();
  const resetKeys = [];
  const forgottenKeys = [];
  let clearedHistoryRoom = null;
  const svc = createTeaRoomService({
    root: tmp,
    configPath: cfgFile,
    cfg: {},
    platform: 'webchat',
    rooms,
    bus: { forgetConversation: (k) => forgottenKeys.push(k) },
    agent: { reset: (k) => resetKeys.push(k) },
    adapter: {
      clearRoomHistory: async (rid) => {
        clearedHistoryRoom = rid;
        // 与真实 adapter.clearRoomHistory 同行为：剔除该房间的历史行
        const hf = path.join(tmp, 'state', 'webchat-history.jsonl');
        if (fs.existsSync(hf)) {
          const kept = fs.readFileSync(hf, 'utf8').split('\n').filter((l) => l.trim() && JSON.parse(l).room !== rid);
          fs.writeFileSync(hf, kept.map((l) => `${l}\n`).join(''), 'utf8');
        }
        return 2;
      },
    },
    log: () => {},
    bundleDir,
  });

  // 初始为空
  const st0 = svc.status();
  assert.equal(st0.exists, false);
  assert.equal(st0.cards.length, 2);

  // 非法输入：4 人超限、重复卡、重复昵称
  await assert.rejects(
    svc.create({ members: [1, 2, 3, 4].map(() => ({ card: 'roles/阿梨.md' })) }),
    /1–3 位/,
  );
  await assert.rejects(
    svc.create({ members: [{ card: 'roles/阿梨.md' }, { card: 'roles/阿梨.md' }] }),
    /同一张角色卡/,
  );
  await assert.rejects(
    svc.create({ members: [{ card: 'roles/阿梨.md', label: '阿梨' }, { card: 'roles/小夏.md', label: '阿梨' }] }),
    /昵称不能重复/,
  );

  const c1 = await svc.create({
    name: '茶水间',
    members: [{ card: 'roles/阿梨.md', label: '阿梨' }, { card: 'roles/小夏.md' }],
  });
  assert.equal(c1.created, true);
  const createResetCount = resetKeys.length;
  const createForgetCount = forgottenKeys.length;
  assert.equal(c1.needsDshRestart, true);
  assert.equal(svc.status().exists, true);
  assert.equal(rooms.rooms.size, 1, '创建后房间必须热装配进运行期，无需重启桥');

  // 已存在时不能再创建
  await assert.rejects(svc.create({ members: [{ card: 'roles/阿梨.md' }] }), /已经创建/);

  // 标记 DSH 重启已确认后，提示条状态消失
  const ack = await svc.ackRestart();
  assert.equal(ack.status.needsDshRestart, false);

  // 放入群聊与私聊数据，验证删除时只清群聊部分
  const hf = path.join(tmp, 'state', 'webchat-history.jsonl');
  fs.writeFileSync(hf, [
    JSON.stringify({ role: 'user', room: 'main', parts: [{ type: 'text', text: '群里的旧话' }] }),
    JSON.stringify({ role: 'user', parts: [{ type: 'text', text: '私聊的话' }] }),
    JSON.stringify({ role: 'agent', room: 'main', speaker: '阿梨', parts: [{ type: 'text', text: '茶泡好了' }] }),
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(tmp, 'state', 'room-digest.json'), JSON.stringify({ main: { text: '旧群回顾' }, other: { text: '别屋保留' } }), 'utf8');
  fs.writeFileSync(path.join(tmp, 'state', 'wake.json'), JSON.stringify({ 'webchat:group:main.m1': { lastSpeakAt: 1 }, 'webchat:private:owner': { lastSpeakAt: 2 } }), 'utf8');
  const oldPresets = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).rooms.main.members.map((m) => m.preset);

  const d1 = await svc.delete({ confirm: true });
  assert.equal(d1.deleted, true);
  assert.equal(svc.status().exists, false);
  assert.equal(rooms.rooms.size, 0, '删除后运行期房间与定时器应立即移除');
  assert.equal(isPluginAllowedForKey('unused', { id: 'm', allowInGroup: false }, 'webchat:group:main.m1'), false);
  assert.equal(clearedHistoryRoom, 'main');
  assert.deepEqual(resetKeys.slice(createResetCount).sort(), ['webchat:group:main.m1', 'webchat:group:main.m2'].sort());
  assert.deepEqual(forgottenKeys.slice(createForgetCount).sort(), ['webchat:group:main.m1', 'webchat:group:main.m2'].sort());

  const historyAfter = fs.readFileSync(hf, 'utf8');
  assert.ok(!historyAfter.includes('群里的旧话') && !historyAfter.includes('茶泡好了'), '群聊历史应删干净');
  assert.ok(historyAfter.includes('私聊的话'), '私聊历史不能动');
  assert.equal(fs.existsSync(path.join(tmp, 'roles', '阿梨.md')), true, '角色卡原文件必须保留');
  const digestAfter = JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'room-digest.json'), 'utf8'));
  assert.equal(digestAfter.main, undefined);
  assert.equal(digestAfter.other.text, '别屋保留');
  const wakeAfter = JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'wake.json'), 'utf8'));
  assert.equal(wakeAfter['webchat:group:main.m1'], undefined);
  assert.equal(wakeAfter['webchat:private:owner'].lastSpeakAt, 2);
  for (const pid of oldPresets) {
    assert.equal(fs.existsSync(path.join(bundleDir, 'presets', `${pid}.patch.yml`)), false, `preset patch 应删除：${pid}`);
  }

  // 删除后允许再次创建，且新 preset id 与上一任不同（不沾染旧上下文）
  const c2 = await svc.create({ members: [{ card: 'roles/小夏.md', label: '小夏' }] });
  const newPreset = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).rooms.main.members[0].preset;
  assert.ok(!oldPresets.includes(newPreset));
  assert.equal(rooms.rooms.size, 1);
  await svc.delete({ confirm: true });
  assert.equal(svc.status().exists, false);

  // 示例卡一键导入：不覆盖已存在的同名卡，重复导入幂等
  const beforeCards = (await import('../src/friends.js')).listRoleCards(tmp).length;
  const imp1 = svc.importExamples();
  assert.ok(imp1.imported.length >= 3, '应导入 examples/roles/templates 下的示例角色卡');
  const oneImported = path.join(tmp, 'roles', path.basename(imp1.imported[0]));
  fs.writeFileSync(oneImported, '# 用户改过的卡\n保留我', 'utf8');
  const imp2 = svc.importExamples();
  assert.equal(imp2.imported.length, 0, '同名卡已存在时不重复导入');
  assert.equal(fs.readFileSync(oneImported, 'utf8'), '# 用户改过的卡\n保留我', '绝不覆盖用户已有角色卡');
  assert.ok((await import('../src/friends.js')).listRoleCards(tmp).length >= beforeCards);

  rooms.stop();
  // 把测试里建的第一份测试 preset 也清掉（删前不在房间配置里）
  const { removeRoomPresetFiles } = await import('../src/tea-room.js');
  removeRoomPresetFiles(['room-testyaml-m1'], { bundleDir });

  // 5) 真实 webchat adapter：/in 未创建房间时不会写幽灵历史；clearRoomHistory 同时清内存与磁盘并广播 SSE。
  {
    const port = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    const waRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-room-test-'));
    try {
      const historyFile = path.join(waRoot, 'state', 'webchat-history.jsonl');
      let adapterRooms = createRooms({ config: {}, bus: { onIncoming() {} }, log: () => {} });
      adapterRooms.start();
      const adapter = createWebchatAdapter(
        { host: '127.0.0.1', port, platform: 'webchat', historyFile },
        { root: waRoot, resolve: (p) => path.resolve(waRoot, p), rooms: adapterRooms, log: () => {} },
      );
      await adapter.start(async () => {});
      // 房间不存在：POST /in 应报错，且不产生历史
      const bad = await fetch(`http://127.0.0.1:${port}/in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: 'main', text: '房间没建时说的话' }),
      });
      assert.equal(bad.ok, false);
      assert.equal(adapterRooms.rooms.size, 0);

      adapterRooms.upsertRoom('main', { T: 60000, members: [{ agent: 'm1', label: '甲', preset: 'room-x-m1' }] });
      const okRes = await fetch(`http://127.0.0.1:${port}/in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: 'main', text: '有人吗' }),
      });
      assert.equal(okRes.ok, true);
      let hist = await (await fetch(`http://127.0.0.1:${port}/history`)).json();
      assert.equal(hist.entries.filter((e) => e.room === 'main').length, 1);

      await adapter.clearRoomHistory('main');
      hist = await (await fetch(`http://127.0.0.1:${port}/history`)).json();
      assert.equal(hist.entries.filter((e) => e.room === 'main').length, 0, '内存 history 也必须清掉，而不只是磁盘文件');
      assert.equal(fs.readFileSync(historyFile, 'utf8').trim(), '');
      await adapter.stop();
      adapterRooms.stop();
    } finally {
      fs.rmSync(waRoot, { recursive: true, force: true });
    }
  }

  // 6) HTTP 端到端链路：控制台 /api/tea-room/* → 桥网关 /tea-room（token 鉴权）→ teaRoomService；离线时退回快照。
  {
    const { createGateway } = await import('../src/gateway.js');
    const { createConsoleServer } = await import('../src/console/server.js');
    const getFreePort = () => new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    const httpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-http-test-'));
    const httpBundle = path.join(httpRoot, 'bundle');
    fs.mkdirSync(path.join(httpRoot, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(httpRoot, 'examples', 'roles'), { recursive: true });
    fs.copyFileSync(path.join(tmp, 'examples', 'roles', 'contract.txt'), path.join(httpRoot, 'examples', 'roles', 'contract.txt'));
    fs.copyFileSync(path.join(tmp, 'examples', 'roles', 'group.txt'), path.join(httpRoot, 'examples', 'roles', 'group.txt'));
    fs.writeFileSync(path.join(httpRoot, 'roles', '甲卡.md'), '温柔甲', 'utf8');
    fs.writeFileSync(path.join(httpRoot, 'roles', '乙卡.md'), '热闹乙', 'utf8');
    const gwPort = await getFreePort();
    const csPort = await getFreePort();
    const httpCfg = {
      adapter: 'webchat', sendMode: 'mcp',
      gateway: { host: '127.0.0.1', port: gwPort, token: 'test-tea-token' },
      rooms: {},
    };
    fs.writeFileSync(path.join(httpRoot, 'config.json'), JSON.stringify(httpCfg, null, 2), 'utf8');

    const httpRooms = createRooms({ config: {}, bus: { onIncoming() {} }, log: () => {} });
    httpRooms.start();
    const httpSvc = createTeaRoomService({
      root: httpRoot,
      configPath: path.join(httpRoot, 'config.json'),
      platform: 'webchat',
      rooms: httpRooms,
      bus: { forgetConversation() {} },
      agent: { reset() {} },
      adapter: { clearRoomHistory: async () => 0 },
      log: () => {},
      bundleDir: httpBundle,
    });
    const gw = await createGateway({
      host: '127.0.0.1',
      port: gwPort,
      token: 'test-tea-token',
      onSend: async () => ({}),
      onTeaRoom: async (body = {}) => {
        switch (body.action) {
          case 'status': return httpSvc.status();
          case 'create': return httpSvc.create({ name: body.name, members: body.members });
          case 'delete': return httpSvc.delete({ confirm: body.confirm === true });
          case 'ackRestart': return httpSvc.ackRestart();
          default: throw Object.assign(new Error('unknown action'), { status: 400 });
        }
      },
      log: () => {},
    });
    const cs = await createConsoleServer({ host: '127.0.0.1', port: csPort, root: httpRoot, log: () => {} });
    try {
      const csBase = `http://127.0.0.1:${csPort}`;
      // 未建时 GET 返回 exists:false 且桥在线
      let r = await fetch(`${csBase}/api/tea-room`);
      assert.equal(r.status, 200);
      assert.equal((await r.json()).exists, false);

      // 经控制台创建 1 人茶水间 → 状态 exists:true 且带 needsDshRestart
      r = await fetch(`${csBase}/api/tea-room/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ members: [{ card: 'roles/甲卡.md' }] }),
      });
      assert.equal(r.status, 200, await r.clone().text());
      const created = await r.json();
      assert.equal(created.status.exists, true);
      assert.equal(created.status.needsDshRestart, true);

      // 重复创建：桥 409 原样透传到控制台响应
      r = await fetch(`${csBase}/api/tea-room/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ members: [{ card: 'roles/乙卡.md' }] }),
      });
      assert.equal(r.status, 409);
      assert.match((await r.json()).error, /已经创建过/);

      // 无 token 直接打桥 /tea-room 被拒（401）
      const noAuth = await fetch(`http://127.0.0.1:${gwPort}/tea-room`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status' }),
      });
      assert.equal(noAuth.status, 401);

      // 确认 ack-restart 与删除
      r = await fetch(`${csBase}/api/tea-room/ack-restart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).status.needsDshRestart, false);

      r = await fetch(`${csBase}/api/tea-room/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).status.exists, false);

      // 关掉桥网关后：控制台 GET 退回纯文件快照 bridgeOnline:false 而不 500；写操作回 503 中文提示
      await gw.close();
      r = await fetch(`${csBase}/api/tea-room`);
      assert.equal(r.status, 200);
      const offlineSnap = await r.json();
      assert.equal(offlineSnap.bridgeOnline, false);
      r = await fetch(`${csBase}/api/tea-room/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ members: [{ card: 'roles/甲卡.md' }] }),
      });
      assert.equal(r.status, 503);
      assert.match((await r.json()).error, /桥未启动或 MCP 网关连不上/);
    } finally {
      await cs.close();
      await gw.close();
      httpRooms.stop();
      fs.rmSync(httpRoot, { recursive: true, force: true });
    }
  }

  console.log('✓ test-tea-room: 全部断言通过');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
