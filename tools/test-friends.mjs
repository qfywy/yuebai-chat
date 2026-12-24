// 「申请好友 / 多角色私聊」后端单元测试（完全隔离临时目录，不碰正式 state/friends.json）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  friendIdFromKey,
  isFriendKey,
  listRoleCards,
  saveNewRoleCard,
  scanFriendCapabilities,
  isPluginAllowedForKey,
  createFriendRecord,
  updateFriendRecord,
  deleteFriendRecord,
  readFriendCardText,
} from '../src/friends.js';
import { buildIncrementalDigestPrompt } from '../plugins/memory-v2/lib/digest.mjs';

// 1) 键解析
assert.equal(friendIdFromKey('onebot11:private:friend:f_abc123'), 'f_abc123');
assert.equal(friendIdFromKey('private:friend:f_abc123'), 'f_abc123');
assert.equal(friendIdFromKey('onebot11:private:123456789'), '');
assert.equal(isFriendKey('onebot11:private:123456789'), false);
assert.equal(isFriendKey('onebot11:private:friend:f_abc123'), true);

// 2) memory-v2 动态角色名不泄露「月白/老大」
{
  const pFriend = buildIncrementalDigestPrompt({ turns: [{ at: Date.now(), user_text: '你好', reply_text: '嗨' }], personaName: '顾澄' });
  assert.ok(pFriend.includes('顾澄'));
  assert.ok(!pFriend.includes('月白'));
  assert.ok(!pFriend.includes('老大'));

  const pYuebai = buildIncrementalDigestPrompt({ turns: [{ at: Date.now(), user_text: '你好', reply_text: '嗨' }] });
  assert.ok(pYuebai.includes('月白'));
}

// 3) 临时工作区测试：roles 扫描、新建卡安全校验、插件动态发现、好友插件准入隔离
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'friends-test-'));
try {
  fs.mkdirSync(path.join(tmp, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'plugins', 'memory-v2'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'plugins', 'toys'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'plugins', 'future-music'), { recursive: true });

  fs.writeFileSync(path.join(tmp, 'roles', '顾澄.md'), '# 顾澄\n\n安静温和的书店店员。');
  fs.writeFileSync(path.join(tmp, 'plugins', 'memory-v2', 'manifest.json'), JSON.stringify({
    id: 'memory-v2', name: '记忆 v2', enabled: true, friendSelectable: true, friendDefault: true,
  }));
  fs.writeFileSync(path.join(tmp, 'plugins', 'toys', 'manifest.json'), JSON.stringify({
    id: 'toys', name: '桌角玩具', enabled: true, friendSelectable: false,
  }));
  // 模拟未来用户自己新放进去的一个多角色插件：自动被发现！
  fs.writeFileSync(path.join(tmp, 'plugins', 'future-music', 'manifest.json'), JSON.stringify({
    id: 'future-music', name: '共享歌单', enabled: true, friendSelectable: true, friendDefault: false,
  }));

  // 角色卡读取与新建防穿越
  const cards = listRoleCards(tmp);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].file, 'roles/顾澄.md');
  assert.equal(saveNewRoleCard(tmp, { name: '../evil', text: 'bad' }).ok, false);
  const newCard = saveNewRoleCard(tmp, { name: '林夏', text: '# 林夏\n\n爱喝冰美式的插画师。' });
  assert.equal(newCard.ok, true);
  assert.equal(listRoleCards(tmp).length, 2);

  // 动态插件发现：应包含 memory-v2 和未来新插件 future-music，不包含单人插件 toys
  const caps = scanFriendCapabilities(tmp);
  assert.deepEqual(caps.map((c) => c.id), ['future-music', 'memory-v2']);

  // 申请好友（显式开启 future-music，关闭 memory-v2）
  const created = createFriendRecord(tmp, {
    name: '林夏',
    card: 'roles/林夏.md',
    greeting: '你好呀，加个好友吧',
    plugins: { 'memory-v2': false, 'future-music': true },
  });
  assert.equal(created.ok, true);
  const fid = created.friend.id;
  const fKey = `onebot11:private:friend:${fid}`;
  const yKey = 'onebot11:private:123456789';

  assert.ok(readFriendCardText(tmp, created.friend).includes('插画师'));

  // 宿主统一准入判断
  const mMem = { id: 'memory-v2', friendSelectable: true, friendDefault: true };
  const mToys = { id: 'toys', friendSelectable: false };
  const mMusic = { id: 'future-music', friendSelectable: true, friendDefault: false };

  // 月白主会话全部照常放行
  assert.equal(isPluginAllowedForKey(tmp, mMem, yKey), true);
  assert.equal(isPluginAllowedForKey(tmp, mToys, yKey), true);
  // 好友会话严格按自己的开关 + friendSelectable 放行
  assert.equal(isPluginAllowedForKey(tmp, mMem, fKey), false, '好友关闭了 memory-v2 应拦住');
  assert.equal(isPluginAllowedForKey(tmp, mToys, fKey), false, '单人插件 toys 应拦住');
  assert.equal(isPluginAllowedForKey(tmp, mMusic, fKey), true, '好友显式开启了未来插件 future-music 应放行');

  // 更新好友打开 memory-v2
  const upd = updateFriendRecord(tmp, fid, { plugins: { 'memory-v2': true } });
  assert.equal(upd.ok, true);
  assert.equal(isPluginAllowedForKey(tmp, mMem, fKey), true);

  // 删除好友
  const del = deleteFriendRecord(tmp, fid);
  assert.equal(del.ok, true);
  assert.equal(isPluginAllowedForKey(tmp, mMem, fKey), false);

  console.log('ALL TESTS PASSED (friends + dynamic plugin capabilities)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
