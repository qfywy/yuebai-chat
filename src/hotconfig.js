// 盯住 config.json，变了就回调。
//
// 用轮询 mtime 而不是 fs.watch：Windows 上 fs.watch 对「编辑器原子替换文件」这套
// 会重复触发、偶尔还漏，而配置一分钟变一次都算频繁，轮询的开销可以忽略。
//
// 三条保证：
//   ① 解析失败（你正编辑、文件只写了一半）绝不生效 —— 保留旧配置，只喊一声。
//   ② 内容没变（mtime 变了但 JSON 一样）不触发回调。
//   ③ 回调抛错不外溢 —— 热加载失败不该把桥带挂。

import fs from 'node:fs';

export function watchConfig({ file, intervalMs = 1500, onReload, log = console.log }) {
  let lastMtime = 0;
  let lastJson = null;

  try {
    const st = fs.statSync(file);
    lastMtime = st.mtimeMs;
    lastJson = JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    // 启动时读不到就当没有基线，第一次变化时全量应用。
  }

  const timer = setInterval(() => {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return; // 文件被临时移走（编辑器保存中），下一轮再看
    }
    if (st.mtimeMs === lastMtime) return;
    lastMtime = st.mtimeMs;

    let raw;
    let cfg;
    try {
      raw = fs.readFileSync(file, 'utf8');
      if (raw.charCodeAt(0) === 0xFEFF) {
        // 记事本会加 BOM
      }
      cfg = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      log(`[hot] config.json 解析失败，保留旧配置：${error?.message ?? error}`);
      return;
    }

    const json = JSON.stringify(cfg);
    if (json === lastJson) return;
    lastJson = json;

    try {
      Promise.resolve(onReload(cfg)).catch((error) => {
        log(`[hot] 应用新配置出错（已回退到当前运行状态）：${error?.message ?? error}`);
      });
    } catch (error) {
      log(`[hot] 应用新配置出错：${error?.message ?? error}`);
    }
  }, intervalMs);

  timer.unref?.();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
