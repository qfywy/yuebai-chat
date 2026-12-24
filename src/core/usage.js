// 用量与计价：只做两件事 —— 把 usage 数字归一化，按价目表折算成钱。
//
// 纯函数，不碰 IO、不碰网络、不看运行机器的时区（峰谷一律按北京时间算）。
//
// 三个必须记住的坑（都是从旧桥的注释里挖出来的）：
//   ① DSH 的 inputTokens 是「未命中」部分，不是总输入。当成总输入，单价会算高一倍。
//   ② 同一 (turn, step, retry) 的采样会重发（重连时快照重放），**后到覆盖先到**，
//      累加会翻倍 —— 这就是「这条回复明明很短，账单却两倍」的来历。
//   ③ 高峰时段翻倍，只在工作日，按北京时间 9:00-12:00 与 14:00-18:00。
//      节假日这里不做特殊处理（旧桥有一张内置节假日表），按工作日算 —— 差异只在假期那几天。

/** 全零桶。五个字段固定存在，别用 undefined 参与加法。 */
export const ZERO_BUCKETS = Object.freeze({
  cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0,
});

// 单价单位：每 1e6 个 token 多少 CNY。和 DeepSeek 官方报价的写法一致，改价时不用换算。
export const DEFAULT_PRICE_TABLE = {
  currency: 'CNY',
  symbol: '¥',
  unit: 1e6,
  peakMultiplier: 2,
  // 半开区间 [start, end)
  peakWindows: [[9, 12], [14, 18]],
  // 1 = 周一 … 7 = 周日
  peakWeekdays: [1, 2, 3, 4, 5],
  models: {
    'deepseek-flash': {
      label: 'DeepSeek V4.1 Flash',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 },
    },
    'deepseek-v4-flash': {
      label: 'DeepSeek V4.1 Flash（旧模型名）',
      off: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 },
    },
    'deepseek-pro': {
      label: 'DeepSeek V4 Pro',
      off: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 },
    },
    'deepseek-v4-pro': {
      label: 'DeepSeek V4 Pro（旧模型名）',
      off: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 },
    },
  },
  // 未知模型按它计价，并在结果里标 estimated=true —— 宁可算错也要让人看见「这是估的」
  fallbackModel: 'deepseek-flash',
};

function pick(value, ...keys) {
  for (const key of keys) {
    const v = Number(value?.[key]);
    if (Number.isFinite(v) && v > 0) return Math.round(v);
  }
  return 0;
}

/**
 * 把 DSH 的 usage 归到五个桶。
 *
 * 字段名在不同版本/不同 provider 下不一致（`inputTokens` 与 `uncachedInputTokens`、
 * `output` 与 `outputTokens`），这里一次抹平；调用方不用关心是哪一版。
 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return { ...ZERO_BUCKETS };
  return {
    // 注意顺序：cacheMiss 优先看语义明确的字段，最后才退回 inputTokens
    cacheMiss: pick(usage, 'cacheMiss', 'uncachedInputTokens', 'inputTokens'),
    cacheHit: pick(usage, 'cacheHit', 'cacheReadTokens'),
    cacheWrite: pick(usage, 'cacheWrite', 'cacheWriteTokens'),
    output: pick(usage, 'output', 'outputTokens'),
    reasoning: pick(usage, 'reasoning', 'reasoningTokens'),
  };
}

/** 两个桶相加。任何一侧为空按零处理。 */
export function addBuckets(a, b) {
  return {
    cacheMiss: (a?.cacheMiss ?? 0) + (b?.cacheMiss ?? 0),
    cacheHit: (a?.cacheHit ?? 0) + (b?.cacheHit ?? 0),
    cacheWrite: (a?.cacheWrite ?? 0) + (b?.cacheWrite ?? 0),
    output: (a?.output ?? 0) + (b?.output ?? 0),
    reasoning: (a?.reasoning ?? 0) + (b?.reasoning ?? 0),
  };
}

/**
 * 计费口径的总量：输入（未命中 + 命中 + 写入）+ 输出。
 * reasoning 不进总量 —— 它已经含在 output 里，再加一遍就是重复计费。
 */
export function totalTokensOf(buckets) {
  return (buckets?.cacheMiss ?? 0) + (buckets?.cacheHit ?? 0)
    + (buckets?.cacheWrite ?? 0) + (buckets?.output ?? 0);
}

/** 上下文规模：未命中 + 命中 ≈ 这一轮实际看到的输入长度（不含输出）。 */
export function inputTokensOf(buckets) {
  return (buckets?.cacheMiss ?? 0) + (buckets?.cacheHit ?? 0);
}

const BEIJING_OFFSET_MINUTES = 8 * 60;

/** 时间戳 → 北京时间的日历分量。不依赖本机时区，换台机器算出来的钱一样。 */
export function beijingParts(atMs) {
  const d = new Date(Number(atMs) + BEIJING_OFFSET_MINUTES * 60000);
  const utcDay = d.getUTCDay(); // 0 = 周日
  const weekday = utcDay === 0 ? 7 : utcDay;
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return {
    weekday,
    hour: d.getUTCHours(),
    date: `${d.getUTCFullYear()}-${month}-${day}`,
    clock: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`,
  };
}

/** 某一刻是否落在高峰时段。 */
export function isPeakAt(atMs, table = DEFAULT_PRICE_TABLE) {
  const ms = Number(atMs);
  if (!Number.isFinite(ms)) return false;
  const { weekday, hour } = beijingParts(ms);
  if (!(table.peakWeekdays ?? []).includes(weekday)) return false;
  return (table.peakWindows ?? []).some(([start, end]) => hour >= start && hour < end);
}

/** 合并用户 config 里的价目覆盖项。坏值一律回落到默认，不让一处写错把整张表带崩。 */
export function resolvePriceTable(override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return { ...DEFAULT_PRICE_TABLE, models: { ...DEFAULT_PRICE_TABLE.models } };
  }
  const merged = {
    ...DEFAULT_PRICE_TABLE,
    ...override,
    models: { ...DEFAULT_PRICE_TABLE.models },
  };
  if (Array.isArray(override.peakWindows)) merged.peakWindows = override.peakWindows;
  if (Array.isArray(override.peakWeekdays)) merged.peakWeekdays = override.peakWeekdays;
  if (override.models && typeof override.models === 'object' && !Array.isArray(override.models)) {
    for (const [name, entry] of Object.entries(override.models)) {
      if (!entry || typeof entry !== 'object') continue;
      const base = DEFAULT_PRICE_TABLE.models[name];
      const fallback = DEFAULT_PRICE_TABLE.models[DEFAULT_PRICE_TABLE.fallbackModel];
      const off = { ...(base?.off ?? fallback.off), ...(entry.off ?? {}) };
      // 没写 cacheWrite 就跟随 cacheMiss —— 否则会从兜底模型继承一个不相干的价
      if (!Number.isFinite(Number(entry.off?.cacheWrite))) off.cacheWrite = off.cacheMiss;
      merged.models[name] = { label: entry.label ?? base?.label ?? name, off };
    }
  }
  if (typeof merged.fallbackModel !== 'string' || !merged.models[merged.fallbackModel]) {
    merged.fallbackModel = DEFAULT_PRICE_TABLE.fallbackModel;
  }
  if (!Number.isFinite(merged.peakMultiplier) || merged.peakMultiplier <= 0) merged.peakMultiplier = 2;
  if (!Number.isFinite(merged.unit) || merged.unit <= 0) merged.unit = 1e6;
  return merged;
}

/**
 * 某模型在某一刻生效的单价。
 * @returns {cacheHit,cacheMiss,cacheWrite,output,unit,currency,symbol,peak,model,label,estimated}
 */
export function ratesAt(model, atMs = Date.now(), table = DEFAULT_PRICE_TABLE) {
  const name = String(model ?? '').trim();
  const entry = table.models?.[name];
  const estimated = !entry;
  const fallback = table.models?.[table.fallbackModel] ?? { label: table.fallbackModel, off: {} };
  const chosen = entry ?? fallback;
  const peak = isPeakAt(atMs, table);
  const m = peak ? (table.peakMultiplier ?? 2) : 1;
  const off = chosen.off ?? {};
  return {
    cacheHit: (off.cacheHit ?? 0) * m,
    cacheMiss: (off.cacheMiss ?? 0) * m,
    cacheWrite: (off.cacheWrite ?? off.cacheMiss ?? 0) * m,
    output: (off.output ?? 0) * m,
    unit: table.unit ?? 1e6,
    currency: table.currency ?? 'CNY',
    symbol: table.symbol ?? '¥',
    peak,
    model: entry ? name : table.fallbackModel,
    label: chosen.label ?? name,
    estimated,
  };
}

/** 按单价把桶折算成钱。reasoning 不计价（已含在 output 里）。 */
export function costOfBuckets(buckets, rates) {
  const b = buckets ?? {};
  const unit = rates?.unit ?? 1e6;
  const cacheHit = ((b.cacheHit ?? 0) / unit) * (rates?.cacheHit ?? 0);
  const cacheMiss = ((b.cacheMiss ?? 0) / unit) * (rates?.cacheMiss ?? 0);
  const cacheWrite = ((b.cacheWrite ?? 0) / unit) * (rates?.cacheWrite ?? 0);
  const output = ((b.output ?? 0) / unit) * (rates?.output ?? 0);
  return { cacheHit, cacheMiss, cacheWrite, output, total: cacheHit + cacheMiss + cacheWrite + output };
}

/** 一步到位：桶 + 模型 + 时刻 → 钱。调用方拿到的就是可直接落盘的三个数。 */
export function priceUsage(buckets, model, atMs = Date.now(), table = DEFAULT_PRICE_TABLE) {
  const rates = ratesAt(model, atMs, table);
  const cost = costOfBuckets(buckets, rates);
  return { cost, rates, estimated: rates.estimated };
}

/** 钱格式化：小额保留 4 位（0.0001 元也要能看见，否则全显示成 0）。 */
export function formatMoney(amount, symbol = '¥') {
  const n = Number(amount) || 0;
  if (n === 0) return `${symbol}0`;
  if (n < 0.01) return `${symbol}${n.toFixed(4)}`;
  if (n < 1) return `${symbol}${n.toFixed(3)}`;
  return `${symbol}${n.toFixed(2)}`;
}

/** token 数量人话化：1234 → 1.2k，1234567 → 1.2M。 */
export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1e6) return `${(v / 1000).toFixed(1)}k`;
  return `${(v / 1e6).toFixed(2)}M`;
}
