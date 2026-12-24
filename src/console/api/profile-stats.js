// 「我们的小档案」统计 API：
//   GET  /api/profile/stats         — 读取缓存的 profile_stats.json（仅首次不存在时单遍回填）
//   POST /api/profile/stats/message — O(1) 增量记录一条消息（防抖原子写盘）
//   POST /api/profile/stats/journal — O(1) 增量记录手账增删（防抖原子写盘）

import {
  getOrLoadStats,
  recordMessage,
  recordJournal,
  rebuildStats,
  formatLocalDateKey,
} from '../profile-stats-store.js';

function readFirstMeetFromConfig(config) {
  try {
    const cfg = config?.() ?? {};
    const day = String(cfg?.about?.firstMeet ?? '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  } catch {
    return null;
  }
}

export default {
  id: 'profile-stats',
  routes: [
    {
      method: 'GET',
      path: '/api/profile/stats',
      async handler({ root, config, log }) {
        const configuredFirstMeet = readFirstMeetFromConfig(config);
        const { presetId, stats, backfilled } = await getOrLoadStats(root, {
          configuredFirstMeet,
          log,
        });
        return {
          ok: true,
          presetId,
          backfilled,
          todayKey: formatLocalDateKey(Date.now()),
          stats,
        };
      },
    },
    {
      method: 'POST',
      path: '/api/profile/stats/message',
      async handler({ root, config, body, log }) {
        const configuredFirstMeet = readFirstMeetFromConfig(config);
        const ts = body?.timestamp ? Number(body.timestamp) : Date.now();
        const stats = await recordMessage(root, Number.isFinite(ts) && ts > 0 ? ts : Date.now(), {
          configuredFirstMeet,
          log,
        });
        return { ok: true, stats };
      },
    },
    {
      method: 'POST',
      path: '/api/profile/stats/journal',
      async handler({ root, config, body, log }) {
        const configuredFirstMeet = readFirstMeetFromConfig(config);
        const dateKey = String(body?.dateKey ?? '').trim();
        const delta = Number(body?.delta ?? 1);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
          const err = new Error('dateKey 格式必须是 YYYY-MM-DD');
          err.status = 400;
          throw err;
        }
        const stats = await recordJournal(root, dateKey, delta, {
          configuredFirstMeet,
          log,
        });
        return { ok: true, stats };
      },
    },
    {
      method: 'POST',
      path: '/api/profile/stats/rebuild',
      async handler({ root, config, log }) {
        const configuredFirstMeet = readFirstMeetFromConfig(config);
        const { presetId, stats, rebuilt } = await rebuildStats(root, {
          configuredFirstMeet,
          log,
        });
        return {
          ok: true,
          presetId,
          rebuilt,
          todayKey: formatLocalDateKey(Date.now()),
          stats,
        };
      },
    },
  ],
};
