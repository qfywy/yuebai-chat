// 账本与花费。口径与 cost.js 完全一致（钱现算、只信 usage 五个桶），
// 只是把控制台要的表格化数据一次给全。

import fs from 'node:fs';
import path from 'node:path';
import { priceTableOf, readJson, readTurns, summarize } from '../lib.js';

function budgetState(cfg, sum) {
  const b = cfg?.pricing?.budget ?? {};
  const daily = Math.max(0, Number(b.daily) || 0);
  const monthly = Math.max(0, Number(b.monthly) || 0);
  const todayCost = Number(sum.todayCalendar?.cost) || 0;
  const monthCost = Number(sum.thisMonth?.cost) || 0;
  return {
    daily,
    monthly,
    todayCost,
    monthCost,
    dailyOver: daily > 0 && todayCost >= daily,
    monthlyOver: monthly > 0 && monthCost >= monthly,
  };
}

export default {
  id: 'ledger',
  routes: [
    {
      method: 'GET',
      path: '/api/ledger',
      handler({ root, config, url }) {
        const cfg = config();
        const table = priceTableOf(cfg);
        const limit = Math.min(500, Math.max(1, Number(url?.searchParams?.get('limit')) || 60));

        const file = path.join(root, String(cfg.behavior?.turnLog ?? 'state/turns.jsonl'));
        const all = readTurns(file);
        const sum = summarize(all, table);

        return {
          file,
          limit,
          summary: {
            today: sum.today,
            todayCalendar: sum.todayCalendar,
            thisMonth: sum.thisMonth,
            last7: sum.last7,
            total: sum.total,
            avg: sum.avg,
            byDate: sum.byDate,
            byKey: sum.byKey,
          },
          budget: budgetState(cfg, sum),
          pricing: {
            currency: table.currency,
            symbol: table.symbol,
            peakMultiplier: table.peakMultiplier,
            fallbackModel: table.fallbackModel,
          },
          // 最新在上
          turns: all.slice(-limit).reverse(),
        };
      },
    },
    {
      method: 'POST',
      path: '/api/ledger/budget',
      handler({ root, body, log }) {
        const daily = Math.max(0, Number(body?.daily) || 0);
        const monthly = Math.max(0, Number(body?.monthly) || 0);
        const file = path.join(root, 'config.json');
        const cfg = readJson(file, null);
        if (!cfg) {
          const err = new Error('读取 config.json 失败');
          err.status = 500;
          throw err;
        }
        cfg.pricing = { ...(cfg.pricing ?? {}), budget: { daily: Number(daily.toFixed(2)), monthly: Number(monthly.toFixed(2)) } };
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, file);
        log?.(`[ledger] 已更新预算提醒：日 ${daily} / 月 ${monthly}`);
        return { ok: true, budget: cfg.pricing.budget };
      },
    },
  ],
};
