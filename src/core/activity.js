// 活动流水：给人看的「聊天天窗」，和 bridge.log 分工不同。
//
//   bridge.log —— 技术日志：端口、重连、热加载、租约。排查用，很吵。
//   activity.log —— 流水账：谁说了什么、回没回、发了几条。一眼扫过去就知道刚才发生了什么。
//
// 抄旧桥 qq-activity.log 的做法：按**行数**封顶而不是字节（500 行大约几十 KB，
// 按字节封顶会出现「一行超长把整份挤掉」）。超了轮转成 .1，只留一代。

import fs from 'node:fs';
import path from 'node:path';

/** 本地时间 HH:MM:SS。UTC 会和你的时间差 8 小时，排查时对不上。 */
function clockNow(at = new Date()) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(at);
  } catch {
    const d = at;
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }
}

export function createActivityLog({ file, maxLines = 500 }) {
  let lines = -1; // -1 = 还没数过

  return function append(text) {
    try {
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const body = String(text).replace(/[\r\n]+/g, ' ').trim();
      if (!body) return;
      fs.appendFileSync(file, `[${clockNow()}] ${body}\n`, 'utf8');
      lines += 1;

      if (lines > maxLines) {
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用）就退化成截断，保证文件不会无限长
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {
      // 流水账写不进去不该影响聊天
    }
  };
}

/** 截一段话用于流水账：太长会把一行撑满，看不清后面还发生了什么。 */
export function clip(text, max = 80) {
  const s = String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
