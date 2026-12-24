// plugins/toys 全套单元测试（隔离临时目录，不碰正式数据）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeSvgElements, addGuess, revealDoodle } from './items/doodle-board/index.mjs';
import { feedSnack } from './items/snack-jar/index.mjs';
import { playMove, formatBoardForModel } from './items/vanish-ttt/index.mjs';
import { setup } from './index.mjs';
import { buildAlarmWakePrompt } from '../heartbeat/lib/alarms.mjs';

// 1) SVG 白名单清洗防 XSS
{
  const dirty = `<svg><script>alert(1)</script><circle cx="100" cy="100" r="40" fill="#E58D65" onclick="evil()" /><path d="M50 50 L150 150" stroke="#4A5568" stroke-width="4" stroke-linecap="round"/><foreignObject><div>bad</div></foreignObject></svg>`;
  const clean = sanitizeSvgElements(dirty);
  assert.equal(clean.ok, true);
  assert.equal(clean.shapeCount, 2);
  assert.ok(clean.svg.includes('viewBox="0 0 200 200"'));
  assert.ok(!clean.svg.includes('script'));
  assert.ok(!clean.svg.includes('onclick'));
  assert.ok(!clean.svg.includes('foreignObject'));
}

// 2) heartbeat 闹钟连贯性提示验证
{
  const alarm = { id: 'a_1', fireAt: Date.now() - 10_000, source: 'model', note: '去写手账' };
  const pEmpty = buildAlarmWakePrompt({ alarm, remainingPending: [] });
  assert.ok(pEmpty.includes('没有后续闹钟'), '空余闹钟时应提示可顺手定下一个');
  const pLeft = buildAlarmWakePrompt({ alarm, remainingPending: [{ id: 'a_2', fireAt: Date.now() + 3600_000, note: '喝水' }] });
  assert.ok(pLeft.includes('喝水'), '有剩余闹钟时应列出后续闹钟');
}

// 3) 端到端测试 toys 总管 + 3 个独立子玩具
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'toys-test-'));
try {
  // 复制 plugins/toys 到临时目录（避免污染仓库目录）
  const srcToys = path.resolve(import.meta.dirname);
  const dstToys = path.join(tmp, 'plugins', 'toys');
  fs.cpSync(srcToys, dstToys, { recursive: true, filter: (s) => !s.includes(`${path.sep}data`) });

  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    plugins: {
      toys: {
        enable_snack_jar: true,
        enable_doodle_board: true,
        enable_vanish_ttt: true,
        glanceHours: 6,
        snackCooldownMinutes: 30,
        snackMaxPerDay: 3,
        snackMaxCapacity: 3,
        doodleMaxPerDay: 2,
      },
    },
  }));

  const pushedCards = [];
  const nudges = [];
  const hooks = await setup({
    root: tmp,
    pluginDir: dstToys,
    log: () => {},
    busBridge: {
      pickTarget: () => 'webchat:private:owner',
      askOnce: (opts) => { nudges.push(opts); return { ok: true, turnId: 't1' }; },
      pushLocalCard: (part) => { pushedCards.push(part); return true; },
    },
  });

  // 3a) 初次无变动时触发低频「桌角余光」，第二次立刻唤醒静默（0 token）
  const g1 = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.ok(g1.includes('桌角一瞥'));
  const g2 = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.equal(g2, '', '冷却期内无变动应返回空串');
  assert.equal(hooks.beforePrompt({ key: 'webchat:group:tea', wake: true }), '', '群聊不注入');

  // 3b) 小零食罐：投喂（上限 3）-> 唤醒透传 -> 偷吃 -> 30分钟冷却拦第二次
  const jarFile = path.join(dstToys, 'items', 'snack-jar', 'data', 'jar.json');
  const f1 = feedSnack(jarFile, { name: '砂糖橘', note: '刚剥好的', count: 2, maxCapacity: 3 });
  assert.equal(f1.ok, true);
  assert.equal(f1.total, 2);
  const noticeFeed = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.ok(noticeFeed.includes('砂糖橘') && noticeFeed.includes('刚剥好的'));
  assert.equal(hooks.beforePrompt({ key: 'webchat:private:owner', wake: true }), '', '投喂提示只递一次');

  const e1 = await hooks.onAction('snack-jar:eat', { item: '砂糖橘', comment: '有点酸但好吃' });
  assert.equal(e1.ok, true);
  assert.equal(e1.remaining, 1);
  const e2 = await hooks.onAction('snack-jar:eat', { item: '砂糖橘' });
  assert.equal(e2.ok, false, '30 分钟冷却应拦截连续偷吃');

  // 3c) SVG 灵魂涂鸦板（含她画你猜 + 1v1 拍立得卡片推送 + 异步猜词透传）
  const d1 = await hooks.onAction('doodle-board:call', {
    action: 'draw',
    title: '蓝色小鲸鱼',
    elements: '<ellipse cx="100" cy="110" rx="55" ry="35" fill="#6B9AC4" stroke="#4A5568" stroke-width="3"/><circle cx="75" cy="100" r="4" fill="#4A5568"/>',
    is_guess_game: true,
    caption: '猜猜这是谁呀~',
    share_in_chat: true,
  });
  assert.equal(d1.ok, true);
  assert.equal(pushedCards.length, 1);
  assert.equal(pushedCards[0].type, 'doodle');
  assert.equal(pushedCards[0].title, null, '猜词模式聊天气泡也不应剧透标题');
  assert.ok(pushedCards[0].svgUrl.includes('/api/toys/doodle/svg?id='));

  const doodleFile = path.join(dstToys, 'items', 'doodle-board', 'data', 'doodles.json');
  addGuess(doodleFile, { id: d1.doodle.id, text: '像个蓝土豆' });
  const noticeGuess = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.ok(noticeGuess.includes('像个蓝土豆'));
  const rev = revealDoodle(doodleFile, { id: d1.doodle.id, by: 'model' });
  assert.equal(rev.ok, true);
  assert.equal(rev.doodle.revealed, true);

  // 3d) 消消井字棋：FIFO 3 子消失规则 + 合法校验 + 胜负判定 + 手动喊她下棋 bypassQuota
  const gameFile = path.join(dstToys, 'items', 'vanish-ttt', 'data', 'game.json');
  // U:1, A:5, U:2, A:9, U:7, A:4 -> 此时双方都满 3 子：U=[1,2,7], A=[5,9,4]
  assert.equal(playMove(gameFile, { by: 'user', pos: 1 }).ok, true);
  const tttNotice = hooks.beforePrompt({ key: 'webchat:private:owner', wake: true });
  assert.ok(tttNotice.includes('当前可下的空位'));
  assert.equal((await hooks.onAction('vanish-ttt:call', { action: 'move', pos: 1 })).ok, false, '占着的格子不能下');
  assert.equal((await hooks.onAction('vanish-ttt:call', { action: 'move', pos: 5 })).ok, true);
  assert.equal(playMove(gameFile, { by: 'user', pos: 2 }).ok, true);
  assert.equal((await hooks.onAction('vanish-ttt:call', { action: 'move', pos: 9 })).ok, true);
  assert.equal(playMove(gameFile, { by: 'user', pos: 7 }).ok, true);
  assert.equal((await hooks.onAction('vanish-ttt:call', { action: 'move', pos: 4 })).ok, true);

  // 老大下 3：最早的 1 消失 -> U=[2,7,3]（还没赢），盘面应标记 A 最老的 5*
  const m4 = playMove(gameFile, { by: 'user', pos: 3 });
  assert.equal(m4.ok, true);
  assert.equal(m4.vanished, 1, '第 4 子落下时最早的 1 号位应消失');
  assert.deepEqual(m4.state.userPieces, [2, 7, 3]);
  assert.equal(m4.state.nextVanishAgent, 5);
  assert.ok(formatBoardForModel(m4.state).includes('[O*]'));

  // 手动点「喊她下棋」应走 bypassQuota: true
  const nudgeRes = await hooks.onAction('vanish-ttt:nudge', {});
  assert.equal(nudgeRes.ok, true);
  assert.equal(nudges.length, 1);
  assert.equal(nudges[0].bypassQuota, true);

  // 月白落 6 -> 最老 5 消失 -> A=[9,4,6]；老大落 1 -> 最老 2 消失 -> U=[7,3,1]；月白落 2 -> 9 消失 -> A=[4,6,2]
  // 再验证一次胜利：重开后 A 下 1, 5, 9 胜
  await hooks.onAction('vanish-ttt:call', { action: 'new', pos: 1 });
  assert.equal(playMove(gameFile, { by: 'user', pos: 2 }).ok, true);
  await hooks.onAction('vanish-ttt:call', { action: 'move', pos: 5 });
  assert.equal(playMove(gameFile, { by: 'user', pos: 3 }).ok, true);
  const winMove = await hooks.onAction('vanish-ttt:call', { action: 'move', pos: 9, comment: '这步我算了三层' });
  assert.equal(winMove.ok, true);
  assert.equal(winMove.state.status, 'finished');
  assert.equal(winMove.state.winner, 'agent');
  assert.equal(winMove.state.stats.agentWins, 1);

  hooks.dispose();
  console.log('ALL TESTS PASSED (toys v1 + heartbeat continuity)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
