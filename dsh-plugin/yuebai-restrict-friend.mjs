// 通用好友空壳模板（friend-shell）的工具守卫：
//   - 放行 mcp__yuebai-chat__*（具体暴露哪些工具由 yuebai-chat 的 mcp/server.js 按好友安全边界与
//     插件 manifest.allowFriends 精确控制，未来新增支持好友的插件免改此守卫）；
//   - 严格拒绝所有 DSH 内置 shell/文件/抖音等外部工具。

import fs from 'node:fs';

export const name = 'yuebai-restrict-friend';
export const inject = ['tools'];

const isAllowedTool = (n) => typeof n === 'string' && n.startsWith('mcp__yuebai-chat__');

function diag(line) {
  try {
    const file = new URL('./_restrict.log', import.meta.url);
    const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(-40).join('\n') : '';
    fs.writeFileSync(file, `${prev}${prev ? '\n' : ''}${new Date().toISOString()} [friend] ${line}\n`);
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
      const list = typeof ctx.tools.getAll === 'function'
        ? ctx.tools.getAll()
        : typeof ctx.tools.schemas === 'function'
          ? ctx.tools.schemas()
          : null;
      if (list == null) {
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
        diag(`第 ${sweeps} 次：deny ${fresh.length} 个（累积 ${denied.size}/${names.length}）`);
      } catch (error) {
        diag(`restrict(deny) 失败：${error?.message ?? error}`);
      }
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

  void sweep();

  ctx.tools.guard((exec) => {
    const n = exec?.name;
    if (typeof n !== 'string' || !n) return '工具名无效，已拒绝';
    if (isAllowedTool(n)) return;
    return '好友会话只允许使用聊天相关工具，别的工具都不调';
  });
}
