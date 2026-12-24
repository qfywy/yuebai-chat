// 状态总览：桥在不在跑、网关通不通、dsh 在哪、白名单长什么样、最近一轮发生了什么。
// 这里只回答「现在是什么状态」，不做任何修改。

import fs from 'node:fs';
import path from 'node:path';
import { guardStatus, priceTableOf, readJson, readTurns, summarize } from '../lib.js';

const CONSOLE_STARTED_AT = Date.now();
const STALE_GRACE_MS = 2000;

function collectNewerFiles(dir, baseRoot, thresholdMs, { skipPrefix = [] } = {}) {
  const newer = [];
  if (!thresholdMs || !fs.existsSync(dir)) return newer;
  const walk = (cur) => {
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(baseRoot, full).replace(/\\/g, '/');
      if (skipPrefix.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.(js|mjs|cjs|json)$/.test(ent.name)) {
        try {
          const mt = fs.statSync(full).mtimeMs;
          if (mt > thresholdMs + STALE_GRACE_MS) newer.push({ file: rel, mtimeMs: mt });
        } catch { /* ignore */ }
      }
    }
  };
  walk(dir);
  newer.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return newer.map((x) => x.file);
}

function detectCodeState(root, guardRunning) {
  let bridgeStartedAt = 0;
  if (guardRunning) {
    const boot = readJson(path.join(root, 'state', 'bridge-boot.json'), null);
    bridgeStartedAt = Number(boot?.startedAt) || 0;
    if (!bridgeStartedAt) {
      try { bridgeStartedAt = fs.statSync(path.join(root, 'state', 'guard.pid')).mtimeMs; } catch { /* ignore */ }
    }
  }
  const srcDir = path.join(root, 'src');
  const consoleApiDir = path.join(root, 'src', 'console');
  const bridgeUpdated = guardRunning
    ? collectNewerFiles(srcDir, root, bridgeStartedAt, { skipPrefix: ['src/console'] })
    : [];
  const consoleUpdated = collectNewerFiles(consoleApiDir, root, CONSOLE_STARTED_AT, {
    skipPrefix: ['src/console/public'],
  });
  return {
    bridgeStartedAt: bridgeStartedAt || null,
    consoleStartedAt: CONSOLE_STARTED_AT,
    bridgeStale: bridgeUpdated.length > 0,
    consoleStale: consoleUpdated.length > 0,
    bridgeUpdatedFiles: bridgeUpdated.slice(0, 6),
    consoleUpdatedFiles: consoleUpdated.slice(0, 6),
  };
}

export default {
  id: 'overview',
  routes: [
    {
      method: 'GET',
      path: '/api/snapshot',
      async handler({ root, config }) {
        const cfg = config();
        const table = priceTableOf(cfg);
        const guard = guardStatus(root);
        const dsh = readJson(path.join(root, 'state', 'dsh-port.json'), null);
        // 桥自己写的健康快照。它比「进程还在不在」细得多：能分开「没连上」「连着但僵死」
        // 「后端断了」。ageMs 用来判断这份快照是不是桥死了之后留下的陈货。
        const rawHealth = readJson(path.join(root, 'state', 'health.json'), null);
        const health = rawHealth
          ? { ...rawHealth, ageMs: Date.now() - Number(rawHealth.at ?? 0) }
          : null;
        const gateway = await pingGateway(cfg);

        const turnsFile = path.join(root, String(cfg.behavior?.turnLog ?? 'state/turns.jsonl'));
        const rows = readTurns(turnsFile);
        const sum = summarize(rows, table);
        const last = rows.length ? rows[rows.length - 1] : null;

        // 崩溃时来不及回、最后被时间闸丢掉的那几条。只有一份（最近一次），
        // 桥重启后不会自动回它们 —— 这里只是让人看见「有这件事」。
        const droppedPending = readJson(path.join(root, 'state', 'pending-dropped.json'), null);
        const codeState = detectCodeState(root, guard.running);

        return {
          at: Date.now(),
          bridge: guard,
          gateway,
          dsh,
          health,
          codeState,
          wiring: {
            adapter: cfg.adapter ?? null,
            agent: cfg.agent ?? null,
            policy: cfg.policy ?? null,
            sendMode: cfg.sendMode === 'inline' ? 'inline' : 'mcp',
            model: cfg.agents?.[cfg.agent]?.model ?? null,
            preset: cfg.agents?.[cfg.agent]?.agentPreset ?? null,
            aggregateMs: Number(cfg.behavior?.aggregateMs) || 0,
          },
          access: {
            allow: cfg.allow ?? {},
            allowAllWhenEmpty: cfg.allowAllWhenEmpty === true,
            // 白名单是按「进来那条消息的 platform」分组的。webchat 为了接上同一段
            // 会话，会把 platform 报成 onebot11 —— 这里得跟着翻同一层，否则界面上
            // 会显示「名单空（谁都不理）」，跟实际放行对不上。
            activePlatform: cfg.adapter === 'webchat'
              ? (cfg.adapters?.webchat?.platform ?? 'webchat')
              : (cfg.adapter ?? null),
          },
          wake: cfg.policies?.[cfg.policy]?.wake ?? {},
          cost: {
            today: { ...sum.today, costText: fmt(sum.today.cost, table) },
            thisMonth: { ...sum.thisMonth, costText: fmt(sum.thisMonth.cost, table) },
            last7: { ...sum.last7, costText: fmt(sum.last7.cost, table) },
            total: { ...sum.total, costText: fmt(sum.total.cost, table) },
          },
          budget: (() => {
            const b = cfg.pricing?.budget ?? {};
            const daily = Math.max(0, Number(b.daily) || 0);
            const monthly = Math.max(0, Number(b.monthly) || 0);
            const todayCost = Number(sum.todayCalendar?.cost) || 0;
            const monthCost = Number(sum.thisMonth?.cost) || 0;
            return {
              symbol: table.symbol,
              daily,
              monthly,
              todayCost,
              monthCost,
              dailyOver: daily > 0 && todayCost >= daily,
              monthlyOver: monthly > 0 && monthCost >= monthly,
            };
          })(),
          lastTurn: last,
          turnCount: rows.length,
          droppedPending,
        };
      },
    },
  ],
};

function fmt(cost, table) {
  return `${table.symbol}${(Number(cost) || 0).toFixed(6)}`;
}

async function pingGateway(cfg) {
  const host = cfg?.gateway?.host ?? '127.0.0.1';
  const port = Number(cfg?.gateway?.port) || 4101;
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(1500) });
    // 401 说明端口活着只是要 token —— 那也算「在跑」。
    return { port, ok: res.status === 200 || res.status === 401, status: res.status };
  } catch (error) {
    return { port, ok: false, error: error?.message ?? String(error) };
  }
}
