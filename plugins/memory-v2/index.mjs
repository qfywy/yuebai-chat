// 记忆插件 v2：原生 SQLite + FTS5 本地零费检索 + 后台 DSH Flash 增量整理 + 护缓存极简注入。
//
// 省 token 核心设计：
//   1. 会话首轮（firstTurn=true）注入静态常驻卡 + 悬着的事 + 交接包，后续吃满 DeepSeek 前缀缓存；
//   2. 同一会话后续唤醒轮不再重复灌常驻卡（除非后台刚更新过），闲聊直接 0 注入，命中才附 ≤220 字旧事；
//   3. 日期全部用固定 MM-DD（不用每天变的「N 天前」），防跨零点击穿前缀缓存；
//   4. 保留 300k 长会话连贯性；写入由后台 DSH Flash 只读新增几千字增量完成，轮转秒切。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openMemoryDb, scopeOf, localDayKey } from './lib/db.mjs';
import { loadZhDict } from './lib/tokenizer.mjs';
import { recallEvents } from './lib/recall.mjs';
import { runIncrementalDigest, buildHandoffPayload, formatHandoffBlock } from './lib/digest.mjs';
import { getFriendByKey, isFriendKey } from '../../src/friends.js';

const DEFAULTS = Object.freeze({
  // 首轮静态常驻与悬念预算
  residentMax: 10,
  residentChars: 420,
  itemMaxChars: 160,
  openLoopsMax: 5,
  openLoopsChars: 200,
  residentRefreshEveryWakes: 5,  // 每 N 次唤醒重垫一次常驻与悬念，防长会话注意力涣散（0=仅首轮/变动，1=每次唤醒）
  // 召回（仅在唤醒轮且命中高阈值时附带，极克制）
  recallMaxItems: 3,
  recallMaxChars: 220,
  recallThreshold: 0.38,
  recallCooldownRounds: 3,
  recallCooldownPenalty: 0.3,
  recallDirtyPenalty: 0.1,
  // 交接单（首轮已写入会话历史，默认展示 1 次即可）
  handoffShowMax: 1,
  handoffMaxMessages: 3,
  handoffDigestDays: 3,
  // 轮转：保留 300k 长会话体验
  rotateAtTokens: 300000,
  rotateIdleMs: 600000,
  // 后台增量整理（DSH Flash）：按有效字数 + 真正安静 + 冷却防抖 + 避开高峰期
  digestIdleMs: 2700000,         // 安静满 45 分钟后触发
  digestMinChars: 600,           // 闲时触发最少累计字数（防多而短的闲聊频繁触发）
  digestMaxChars: 6000,          // 长聊兜底字数上限（替代按轮数）
  digestCooldownMs: 7200000,     // 两次整理最短间隔 2 小时
  digestCrossDayMinChars: 150,   // 跨天收口最少字数（防昨天小聊漏摘要）
  digestIgnorePeak: false,       // 默认关：避开 DSH 高峰期；打开则忽略高峰期
  digestCheckIntervalMs: 120000,
  eventMax: 100,
});

const DECIMAL_KEYS = new Set(['recallThreshold', 'recallCooldownPenalty', 'recallDirtyPenalty']);
const BOOLEAN_KEYS = new Set(['digestIgnorePeak']);
const DISCIPLINE = '（素材不是台词，自然想起就好，别报日期/条数，别说「我记下了」。）';

const DEFAULT_PEAK_WINDOWS = [[9, 12], [14, 18]];
const DEFAULT_PEAK_WEEKDAYS = [1, 2, 3, 4, 5];

/** 按北京时间（UTC+8）判断当前是否处于 DSH 高峰期。 */
export function isPeakHour(now = Date.now(), pricing = null) {
  const bj = new Date(Number(now) + 8 * 3600000);
  const weekday = bj.getUTCDay(); // 0=周日, 1..6=周一..周六
  const hour = bj.getUTCHours();
  const weekdays = Array.isArray(pricing?.peakWeekdays) ? pricing.peakWeekdays : DEFAULT_PEAK_WEEKDAYS;
  if (!weekdays.includes(weekday)) return false;
  const windows = Array.isArray(pricing?.peakWindows) ? pricing.peakWindows : DEFAULT_PEAK_WINDOWS;
  return windows.some(([start, end]) => hour >= Number(start) && hour < Number(end));
}

/** 判定此刻是否应该触发后台增量整理，返回触发原因字符串或空串。 */
export function shouldDigestNow({
  pendingChars = 0,
  firstAt = 0,
  lastAt = 0,
  lastDigestAt = 0,
  now = Date.now(),
  params = DEFAULTS,
  pricing = null,
} = {}) {
  if (!(pendingChars > 0)) return '';
  // 默认避开 DSH 高峰期；只有 digestIgnorePeak === true 时才忽略高峰期
  if (!params.digestIgnorePeak && isPeakHour(now, pricing)) return '';

  const sinceLastDigest = lastDigestAt > 0 ? (now - lastDigestAt) : Infinity;
  const cooldownOk = sinceLastDigest >= (Number(params.digestCooldownMs) || 0);
  const idleMs = lastAt > 0 ? (now - lastAt) : 0;
  const idleOk = idleMs >= (Number(params.digestIdleMs) || 0);

  // 1. 长聊兜底：累计字数满 digestMaxChars 且满足冷却
  if (params.digestMaxChars > 0 && pendingChars >= params.digestMaxChars && cooldownOk) {
    return 'max-chars';
  }
  // 2. 常规闲时触发：安静够久 + 字数达标 + 满足冷却
  if (idleOk && pendingChars >= (Number(params.digestMinChars) || 0) && cooldownOk) {
    return 'idle';
  }
  // 3. 跨天收口：有昨天的未整理对话 + 安静够久 + 字数 >= digestCrossDayMinChars
  if (idleOk && firstAt > 0 && localDayKey(firstAt) !== localDayKey(now)
    && pendingChars >= (Number(params.digestCrossDayMinChars) || 150)) {
    return 'cross-day';
  }
  return '';
}

function readConfigAndParams(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(String(root), 'config.json'), 'utf8'));
    const raw = cfg?.plugins?.['memory-v2'];
    const out = { ...DEFAULTS };
    if (raw && typeof raw === 'object') {
      for (const key of Object.keys(DEFAULTS)) {
        if (BOOLEAN_KEYS.has(key)) {
          if (raw[key] !== undefined) out[key] = raw[key] === true || Number(raw[key]) === 1;
          continue;
        }
        const n = Number(raw[key]);
        if (!Number.isFinite(n) || n < 0) continue;
        out[key] = DECIMAL_KEYS.has(key) ? Number(n.toFixed(3)) : Math.round(n);
      }
    }
    return { params: out, pricing: cfg?.pricing ?? null };
  } catch {
    return { params: { ...DEFAULTS }, pricing: null };
  }
}

function readParams(root) {
  return readConfigAndParams(root).params;
}

export function setup({ root, pluginDir, log = () => {}, askModel = null } = {}) {
  const dbPath = path.join(pluginDir, 'data', 'memory.db');
  const store = openMemoryDb(dbPath);
  const dict = loadZhDict();
  const digestingScopes = new Set();

  function formatResidentBlock(scope, params) {
    const rows = store.listMemories(scope, { state: 'resident' });
    const lines = [];
    let chars = 0;
    for (const r of rows) {
      if (lines.length >= params.residentMax) break;
      const text = String(r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, params.itemMaxChars);
      if (!text) continue;
      if (chars + text.length > params.residentChars && lines.length > 0) break;
      lines.push(`- ${text}`);
      chars += text.length;
    }
    return lines.length ? ['【一直记着的】', ...lines].join('\n') : '';
  }

  function formatOpenLoopsBlock(scope, params) {
    const loops = store.listOpenLoops(scope, { status: 'open', limit: params.openLoopsMax });
    const lines = [];
    let chars = 0;
    for (const l of loops) {
      const line = l.detail ? `- ${l.title}：${l.detail}` : `- ${l.title}`;
      if (chars + line.length > params.openLoopsChars && lines.length > 0) break;
      lines.push(line);
      chars += line.length;
    }
    return lines.length ? ['【悬着的事】', ...lines].join('\n') : '';
  }

  function takeHandoffBlock(scope, state, params, now) {
    if (!state.handoff_json) return '';
    if ((Number(state.handoff_shown) || 0) >= params.handoffShowMax) return '';
    let handoff = null;
    try { handoff = JSON.parse(state.handoff_json); } catch { return ''; }
    const text = formatHandoffBlock(handoff);
    if (!text) return '';
    // 45 秒内同一轮重试不重复计数
    if (now - (Number(state.handoff_last_shown_at) || 0) < 45000) return text;
    store.updateScopeState(scope, {
      handoff_shown: (Number(state.handoff_shown) || 0) + 1,
      handoff_last_shown_at: now,
    });
    return text;
  }

  async function triggerDigest(scope, params, reason = 'idle') {
    if (digestingScopes.has(scope)) return null;
    const friend = getFriendByKey(root, scope);
    if (isFriendKey(scope) && friend && friend.plugins?.['memory-v2'] === false) return null;
    const personaName = friend?.name || '月白';
    digestingScopes.add(scope);
    try {
      return await runIncrementalDigest({
        store,
        scope,
        askModel,
        dict,
        log: (msg) => log(`${msg}（${reason}）`),
        residentMax: params.residentMax,
        eventMax: params.eventMax,
        maxTextChars: params.itemMaxChars,
        personaName,
        reason,
      });
    } finally {
      digestingScopes.delete(scope);
    }
  }

  // 后台定时器：按有效字数 + 真正安静 + 冷却 + 避开高峰期自动消化未整理对话
  const timer = setInterval(() => {
    const { params, pricing } = readConfigAndParams(root);
    const now = Date.now();
    try {
      const rows = store.listScopesWithPendingInbox();
      for (const row of rows) {
        const state = store.ensureScopeState(row.scope);
        const reason = shouldDigestNow({
          pendingChars: Number(row.chars) || 0,
          firstAt: Number(row.first_at) || 0,
          lastAt: Number(row.last_at) || 0,
          lastDigestAt: Number(state.last_digest_at) || 0,
          now,
          params,
          pricing,
        });
        if (reason) {
          triggerDigest(row.scope, params, reason).catch(() => {});
        }
      }
    } catch (error) {
      log(`[memory-v2] 后台整理扫描出错：${error?.message ?? error}`);
    }
  }, DEFAULTS.digestCheckIntervalMs);
  timer.unref?.();

  return {
    beforePrompt({ key, text, hint = '', firstTurn = false, wake = false, now = Date.now() } = {}) {
      const params = readParams(root);
      const scope = scopeOf(key);
      const state = store.ensureScopeState(scope);
      const isWake = Boolean(wake || hint);

      if (firstTurn) {
        // 新会话首轮：一次性放入静态常驻卡 + 悬着的事 + 交接单，后续全部吃前缀缓存
        const newTag = crypto.randomUUID();
        const parts = [];
        const resident = formatResidentBlock(scope, params);
        const loops = formatOpenLoopsBlock(scope, params);
        if (resident) parts.push(resident);
        if (loops) parts.push(loops);
        if (parts.length) parts.push(DISCIPLINE);
        const handoff = takeHandoffBlock(scope, state, params, now);
        if (handoff) parts.push(handoff);
        store.updateScopeState(scope, {
          session_tag: newTag,
          resident_injected_version: state.resident_version,
          wakes_since_resident: 0,
          resident_injected_at: now,
        });
        return parts.join('\n\n');
      }

      const parts = [];
      // 常驻与悬念只在「唤醒轮」才检查是否重垫；普通连聊绝不重垫常驻
      if (isWake) {
        const wakes = (Number(state.wakes_since_resident) || 0) + 1;
        const lastInjectedAt = Number(state.resident_injected_at) || 0;
        const versionChanged = state.resident_version > state.resident_injected_version;
        const crossedDay = lastInjectedAt > 0 && localDayKey(lastInjectedAt) !== localDayKey(now);
        const hitInterval = params.residentRefreshEveryWakes > 0 && wakes >= params.residentRefreshEveryWakes;

        if (versionChanged || crossedDay || hitInterval) {
          const resident = formatResidentBlock(scope, params);
          const loops = formatOpenLoopsBlock(scope, params);
          if (resident) parts.push(resident);
          if (loops) parts.push(loops);
          store.updateScopeState(scope, {
            resident_injected_version: state.resident_version,
            wakes_since_resident: 0,
            resident_injected_at: now,
          });
        } else {
          store.updateScopeState(scope, { wakes_since_resident: wakes });
        }
      }

      // 本地 FTS5 按需召回：唤醒轮与连聊均可用；
      // 普通连聊时直接跳过本会话已注入过的条目（skipDirty=true），防同一件事反复弹出。
      const coverageStart = Number(state.last_rotate_at) || (now - 3 * 86400000);
      const recalled = recallEvents({
        store,
        scope,
        query: text,
        now,
        dict,
        sessionTag: state.session_tag,
        coverageStart,
        maxItems: params.recallMaxItems,
        maxChars: params.recallMaxChars,
        // 普通连聊（非唤醒轮）门槛略抬高，减少日常对话里的误触发噪音
        threshold: isWake ? params.recallThreshold : Math.max(params.recallThreshold, 0.45),
        cooldownRounds: params.recallCooldownRounds,
        cooldownPenalty: params.recallCooldownPenalty,
        dirtyPenalty: params.recallDirtyPenalty,
        skipDirty: !isWake,
      });

      if (recalled.block) {
        parts.push(recalled.block);
      }

      if (!parts.length) return '';
      parts.push(DISCIPLINE);
      return parts.join('\n\n');
    },

    afterTurn({ key, text = '', reply = '', conversation = null, at = Date.now() } = {}) {
      const { params, pricing } = readConfigAndParams(root);
      const scope = scopeOf(key);
      const entity = conversation?.kind === 'group' ? String(conversation?.senderId ?? '') : '';
      store.appendInboxTurn(scope, { entity, userText: text, replyText: reply, at });

      // 长聊兜底：累计有效字数达 digestMaxChars 且满足冷却与非高峰期约束时，异步先落一次
      const stats = store.getPendingInboxStats(scope);
      const state = store.ensureScopeState(scope);
      const reason = shouldDigestNow({
        pendingChars: stats.chars,
        firstAt: stats.first_at,
        lastAt: stats.last_at,
        lastDigestAt: Number(state.last_digest_at) || 0,
        now: at,
        params,
        pricing,
      });
      if (reason === 'max-chars') {
        triggerDigest(scope, params, reason).catch(() => {});
      }
    },

    shouldRotate({ tokens = 0, idleMs = 0 } = {}) {
      const params = readParams(root);
      const at = Number(params.rotateAtTokens) || 0;
      if (!(at > 0)) return null;
      const t = Number(tokens) || 0;
      if (t <= 0 || t < at) return null;
      const idle = Number(idleMs);
      if (Number.isFinite(idle) && idle < (Number(params.rotateIdleMs) || 0)) return null;
      return { rotate: true, reason: 'tokens', tokens: t };
    },

    async onRotate({ key, tokens = 0, messages = [], at = Date.now() } = {}) {
      const params = readParams(root);
      const scope = scopeOf(key);
      // 先把还没整理的尾部对话用 DSH Flash 快速消化（仅新增几千字，不再碰 300k 主会话）
      await triggerDigest(scope, params, 'rotate');
      const handoff = buildHandoffPayload({
        store,
        scope,
        messages,
        tokens,
        at,
        maxMessages: params.handoffMaxMessages,
        maxDigestDays: params.handoffDigestDays,
      });
      store.updateScopeState(scope, {
        handoff_json: JSON.stringify(handoff),
        handoff_shown: 0,
        handoff_last_shown_at: 0,
        last_rotate_at: at,
      });
      log(`[memory-v2] 轮转交接已生成（${scope}）：${Math.round(tokens / 1000)}k token，摘要 ${handoff.digestLines.length} 天，现场 ${handoff.rawLines.length} 条`);
    },

    dispose() {
      clearInterval(timer);
      try { store.close(); } catch { /* ignore */ }
    },

    // 供对比测试脚本直接访问
    _internal: { store, dict, triggerDigest },
  };
}
