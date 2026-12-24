// 工具清单：面板和 MCP server 共用。
//
// 名字必须和 mcp/server.js 里注册的一字不差 —— 面板上的勾选就是拿这个名字
// 去比对的，写错了开关就是废的。
// desc 只给人看一句，模型看到的是 server.js 里那份长描述。

export const TOOLS = [
  { name: 'send', desc: '把话发出去。不调就是这一轮不说。' },
  { name: 'sticker_list', desc: '描述一句想要什么画面，返回几张候选和它们的 id。' },
  { name: 'sticker_look', desc: '真看一眼某张表情长什么样，拿不准时用。' },
];

/** config.json 里 tools.disabled 记的是「关掉的那些」，没写 = 全开。 */
export function disabledTools(cfg) {
  const list = cfg?.tools?.disabled;
  return new Set(Array.isArray(list) ? list.map(String) : []);
}
