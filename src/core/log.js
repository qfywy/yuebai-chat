// 每轮一条 JSONL。只记「转发层」看得见的东西：谁进来、多久、回了什么、有没有错。
// 不记人设、不记工具、不记 token —— 那些是 agent 那头的事，core 不该碰。

import fs from 'node:fs';
import path from 'node:path';

export function createTurnLog({ file, maxBytes = 8 * 1024 * 1024 }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  function rotateIfNeeded() {
    try {
      const st = fs.statSync(file);
      if (st.size >= maxBytes) fs.renameSync(file, `${file}.${Date.now()}`);
    } catch {
      // 文件不存在就什么都不用做
    }
  }

  return {
    append(record) {
      rotateIfNeeded();
      fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
    },
  };
}
