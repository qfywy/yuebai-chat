// 月白chat 的工具守卫（群聊/私聊会话的工具收窄）。
//
// 背景（2026-12-10 实测）：
//   - 群聊会话发给模型的工具清单有 100 个：全局 profile 挂着的 douyin 34 个、
//     snowluma 一套 QQ 工具、web-search、notebook、purge、team_task……全在里面。
//     yuebai-chat 自己的 4 个只是其中一小撮。每轮这些 schema 都要进请求，
//     单轮 4 万 token 里有一部分是它们；模型也会一直想去调。
//   - 原来的 allow 版靠 ctx.tools.schemas() 探测名字再 restrict。实测这个
//     schemas() 里根本没有 mcp__yuebai-chat__*（DSH 的 tools 文档写着
//     「restrict 对**全局**工具起作用，作用域注册保持可见」），命中永远是 0，
//     所以白名单一次都没生效，47 个全局工具原样留着。
//
// 现在的做法：**deny 这一层看得见的所有非白名单工具**。
//   - 名字都取自 schemas()，一定真实存在，restrict 不会 throw；
//   - deny 是累积的（掩码取交集），多扫几次没关系，后面新注册的补进来；
//   - 扫几轮就停（前 40 次每 1.5 秒，之后每 15 秒扫 10 次），不常驻定时器。
//   - 作用域注册的 MCP（yuebai-chat 自己的、部分全局 MCP）这一层摘不掉，
//     靠执行期 guard 兜住 —— 见文件末尾。
//
// 调试：DSH 是 Electron，agent 侧 console 没有终端可去，所以写一份到
// 同目录的 _restrict.log（只留最近 40 行）。确认稳定后可以删掉 diag()。

import fs from 'node:fs';

export const name = 'yuebai-restrict';
export const inject = ['tools'];

/** 她该有的工具。完整注册名是 `mcp__<serverName>__<rawName>`。 */
const ALLOW = [
  'mcp__yuebai-chat__send',
  'mcp__yuebai-chat__sticker_list',
  'mcp__yuebai-chat__sticker_look',
  // 自己给自己调闹钟：聊累了自己说一句「先歇会儿」，到点前不进模型。
  'mcp__yuebai-chat__rest',
];

function diag(line) {
  try {
    const file = new URL('./_restrict.log', import.meta.url);
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(-40).join('\n') : '';
    fs.writeFileSync(file, `${prev}${prev ? '\n' : ''}${new Date().toISOString()} ${line}\n`);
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

    const fresh = names.filter((n) => !ALLOW.includes(n) && !denied.has(n));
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
    if (ALLOW.includes(n)) return;
    return '这个会话只有 send、sticker_list、sticker_look 和 rest，别的工具都不调';
  });
}
