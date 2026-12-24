// 把日志同时写到 stdout 和文件。
//
// 为什么要文件：桥的日志现在只活在 cmd 窗口里 —— 窗口一关就没了，控制台也无从读起。
// 写文件之后，控制台可以像 tail 一样读它，你也不会因为手滑关了窗口而丢掉一整段。
//
// 轮转按大小：超过 maxBytes 就改名成 .1（只保留一代）。不按天分 —— 桥的日志量
// 取决于你聊多少，按天分会出现「一天几十个文件」或「一个文件一个月」。

import fs from 'node:fs';
import path from 'node:path';

export function createLogTee({ file, maxBytes = 8 * 1024 * 1024, out = console.log }) {
  let ready = false;

  function rotateIfNeeded() {
    try {
      if (fs.statSync(file).size < maxBytes) return;
      fs.renameSync(file, `${file}.1`);
    } catch {
      // 文件还不存在 / 改名被占：下一次写入再说。
    }
  }

  function ensureDir() {
    if (ready) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      ready = true;
    } catch {
      // 目录建不出来就一直重试，但绝不因此让日志抛错。
    }
  }

  return function log(...args) {
    // stdout 那头单独包一层：桥以「无窗口」方式跑时 process.stdout 可能是空的，
    // 那种情况只丢终端输出，文件照样写 —— 不能因为终端没了就没日志。
    try {
      out(...args);
    } catch {
      /* 终端不可用 */
    }
    try {
      ensureDir();
      rotateIfNeeded();
      const line = `${new Date().toISOString()} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
      fs.appendFileSync(file, line);
    } catch {
      // 写盘失败只影响「看历史日志」，不该影响桥本身。
    }
  };
}

/** 读日志尾部若干行，给控制台用。按字节倒着读，避免把几十兆全塞进内存。 */
export function tailFile(file, { maxLines = 200, maxBytes = 512 * 1024 } = {}) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n');
    // 从中间开始读的话，第一行多半是半截，扔掉
    if (start > 0) lines.shift();
    return lines.filter((l) => l.trim()).slice(-maxLines);
  } catch {
    return [];
  }
}
