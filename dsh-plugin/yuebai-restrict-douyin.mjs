// 私聊主会话的工具守卫（在 yuebai-restrict 基础上多开抖音只读工具）。
//
// 与 yuebai-restrict.mjs 的差别只有 ALLOW：多出 douyin_open / search /
// open_video / next / previous / status / observe / play / pause
// 这 9 个只读工具，其余（点赞、评论、分享、私信、诊断、闪念、报告、自主观看、
// 解说、聊天巡检）全部照旧 deny —— 那些要么会替账号做事，要么是给看片会话用的。
//
// 为什么单开一份、不改原来那个：yuebai-restrict.mjs 同时被私聊和群聊两个 preset
// 引用，改它等于连群聊一起放开。私聊先装，群聊以后单独决定。
//
// 机制与原来完全一致：deny 这一层看得见的非白名单工具，执行期 guard 兜底。
// 调试日志仍写同目录 _restrict.log。

import fs from 'node:fs';

export const name = 'yuebai-restrict-douyin';
export const inject = ['tools'];

/** 她该有的工具。完整注册名是 `mcp__<serverName>__<rawName>`；抖音那些是全局注册的裸名。 */
const ALLOW = [
  'mcp__yuebai-chat__send',
  'mcp__yuebai-chat__sticker_list',
  'mcp__yuebai-chat__sticker_look',
  // 自己给自己调闹钟：聊累了自己说一句「先歇会儿」，到点前不进模型。
  'mcp__yuebai-chat__rest',
  // 私聊自定闹钟（心跳）：真有惦记的事时自己定个时间，到点叫醒自己。
  'mcp__yuebai-chat__alarm',
  // 私聊手账本与小本本：随手记零碎念头（jot）或调副会话写一页手账（write）。
  'mcp__yuebai-chat__notebook',
  // 抖音只读：能自己开页面、搜、翻片、取帧看画面、播放暂停。不点赞不评论不分享不私信。
  'douyin_open',
  'douyin_search',
  'douyin_open_video',
  'douyin_next',
  'douyin_previous',
  'douyin_status',
  'douyin_observe',
  'douyin_play',
  'douyin_pause',
];
// 私聊 yuebai-chat MCP 本身只暴露已启用的私聊插件工具，前缀统一放行，加新玩具免改白名单。
const isAllowedTool = (n) => ALLOW.includes(n) || n.startsWith('mcp__yuebai-chat__');

function diag(line) {
  try {
    const file = new URL('./_restrict.log', import.meta.url);
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(-40).join('\n') : '';
    fs.writeFileSync(file, `${prev}${prev ? '\n' : ''}${new Date().toISOString()} [douyin] ${line}\n`);
  } catch {}
}

export function apply(ctx) {
  const denied = new Set();
  let sweeps = 0;
  let slow = 0;

  const sweep = async () => {
    sweeps += 1;
    let names = [];
    try {
      // DSH 0.3.0 起 ctx.tools.schemas() 没了，改用 ctx.tools.getAll()（返回 ToolDefinition[]，名字在 .name）。
      const list = typeof ctx.tools.getAll === 'function'
        ? ctx.tools.getAll()
        : typeof ctx.tools.schemas === 'function'
          ? ctx.tools.schemas()
          : null;
      if (list == null) {
        diag('看不到工具列表（ctx.tools 既没有 getAll 也没有 schemas），本次跳过');
        schedule();
        return;
      }
      names = (Array.isArray(list) ? list : [])
        .map((schema) => String(schema?.name ?? ''))
        .filter(Boolean);
    } catch (error) {
      diag(`列工具失败：${error?.message ?? error}`);
      schedule();
      return;
    }

    const fresh = names.filter((n) => !isAllowedTool(n) && !denied.has(n));
    if (fresh.length > 0) {
      try {
        await ctx.tools.restrict?.({ deny: fresh });
        for (const n of fresh) denied.add(n);
        diag(`第 ${sweeps} 次：deny ${fresh.length} 个（累积 ${denied.size}/${names.length}），例：${fresh.slice(0, 6).join(',')}`);
      } catch (error) {
        diag(`restrict(deny) 失败：${error?.message ?? error}`);
      }
    } else if (sweeps <= 2) {
      diag(`第 ${sweeps} 次：没有新工具（可见 ${names.length} 个，已 deny ${denied.size} 个）`);
    }

    schedule();
  };

  const schedule = () => {
    if (sweeps < 40) {
      setTimeout(() => void sweep(), 1500);
      return;
    }
    if (slow < 10) {
      slow += 1;
      setTimeout(() => void sweep(), 15000);
    }
  };

  diag(`apply 开始，ctx.tools=${typeof ctx.tools}，getAll=${typeof ctx.tools?.getAll}，schemas=${typeof ctx.tools?.schemas}，restrict=${typeof ctx.tools?.restrict}`);
  void sweep();

  // 执行期兜底：作用域注册的工具摘不掉，但只要不在 ALLOW 里，一律拒。
  ctx.tools.guard((exec) => {
    const n = exec?.name;
    if (typeof n !== 'string' || !n) return '工具名无效，已拒绝';
    if (isAllowedTool(n)) return;
    return '这个会话只有 yuebai-chat 聊天/玩具工具和抖音只读工具，别的工具都不调';
  });
}
