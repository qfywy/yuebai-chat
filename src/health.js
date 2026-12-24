// 健康快照：把各方「我还好吗」汇成一份 state/health.json，供控制台读。
//
// 为什么落文件而不是只留在内存里：控制台是**独立进程**，桥挂了它还在，它要能读到
// 桥最后一刻的状态。内存里的东西桥一死就没了，那时候恰恰最需要看。
//
// 抄自旧桥 snowlumaHealth 的两条做法：
//   ① 分级而不是一刀切 —— 「没连上」「连着但一帧不来」「后端断了」是三种故障，
//      排查方向完全不同，混成一个红点等于没有告警。
//   ② 边沿触发 —— 只在状态翻转时喊一声，不是每 10 秒刷一遍。
// 没抄的那条：旧桥能拿到 SnowLuma 自报的 good（hook 收不收得到 QQ 数据），
// 我们只能连 WS，拿不到那一层。所以措辞上不宣称「一切正常」，只说「我看到了什么」。

import fs from 'node:fs';
import path from 'node:path';

export function createHealthWriter({ file, sources, intervalMs = 10_000, log = console.log }) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('createHealthWriter: 缺少 sources');

  let lastDegraded = null; // null = 还没判定过；第一次就该报，不能默认「之前是好的」
  let timer = null;

  function writeAtomic(target, data) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, target);
    } catch (error) {
      log(`[health] 写快照失败：${error?.message ?? error}`);
    }
  }

  async function tick() {
    const now = Date.now();
    const judged = [];

    for (const source of sources) {
      try {
        const result = await source.read();
        judged.push({
          name: source.name,
          ok: result?.ok ?? null,
          problems: Array.isArray(result?.problems) ? result.problems : [],
          detail: result?.detail ?? null,
        });
      } catch (error) {
        judged.push({
          name: source.name,
          ok: false,
          problems: [`${source.name} 健康查询抛错：${error?.message ?? error}`],
          detail: null,
        });
      }
    }

    const problems = judged.flatMap((j) => j.problems);
    const snapshot = {
      at: now,
      degraded: problems.length > 0,
      problems,
      parts: Object.fromEntries(
        judged.map((j) => [j.name, { ok: j.ok, problems: j.problems, detail: j.detail }]),
      ),
    };

    writeAtomic(file, snapshot);

    if (snapshot.degraded && lastDegraded !== true) {
      log(`⚠️ [health] 链路异常：${problems.join('；')}`);
    } else if (!snapshot.degraded && lastDegraded === true) {
      log('✅ [health] 链路已恢复正常');
    }
    lastDegraded = snapshot.degraded;

    return snapshot;
  }

  // 立刻先写一次：否则刚启动那 10 秒，控制台读到的是上一轮的陈旧快照。
  Promise.resolve()
    .then(tick)
    .catch(() => {});

  timer = setInterval(() => { tick().catch(() => {}); }, Math.max(2000, Number(intervalMs) || 10_000));
  // 刻意不 unref：桥本来就该常驻。unref 之后如果进程里只剩几个 unref 定时器与一条
  // 随时可能断的 WS，Node 会在事件循环空掉时安静退出 —— 那正是「日志突然停住、进程没了」。

  return {
    file,
    tick,
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
