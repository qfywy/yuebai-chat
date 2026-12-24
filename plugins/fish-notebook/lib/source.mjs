// 原料读取与时间窗口：
//   - 业务日 biz_date 按北京时间 04:00 切日（前一天 04:00 ~ 当天 04:00）
//   - 只读扫描 state/turns.jsonl（含最近轮转文件）取当日私聊，不侵入 bus.js，也不耦合 memory-v2
//   - 松耦合读取当天 heartbeat 闹钟便条（没有就空）和纯人格切片 state/persona-core.txt

import fs from 'node:fs';
import path from 'node:path';

const BJ_OFFSET_MS = 8 * 3600_000;
const CUTOFF_HOUR = 4; // 北京时间 04:00 切日
const DAY_MS = 86_400_000;

export const DEFAULT_NOTEBOOK_PARAMS = {
  catchupMode: 'remind', // 'remind' | 'auto' | 'off'
  maxJotsPerDay: 3,
  avoidPeak: false,      // 主动写默认不拦高峰期；开启后避开工作日 9-12 / 14-18
  minChars: 400,         // 次日提醒/自动补写门槛：有效净字数
  minTurns: 6,           // 次日提醒/自动补写门槛：有效往返轮数
  lookbackDays: 3,       // 开机/唤醒往回查缺天数
};

function readJsonSafe(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function readNotebookConfig(root) {
  const cfg = readJsonSafe(path.join(root, 'config.json')) ?? {};
  const raw = cfg?.plugins?.['fish-notebook'] ?? {};
  const num = (k, def, min = 0) => {
    const v = Number(raw[k]);
    return Number.isFinite(v) && v >= min ? v : def;
  };
  const modeRaw = String(raw.catchupMode ?? DEFAULT_NOTEBOOK_PARAMS.catchupMode).trim().toLowerCase();
  const catchupMode = ['remind', 'auto', 'off'].includes(modeRaw) ? modeRaw : 'remind';
  const params = {
    catchupMode,
    maxJotsPerDay: Math.max(1, Math.min(20, Math.round(num('maxJotsPerDay', DEFAULT_NOTEBOOK_PARAMS.maxJotsPerDay, 1)))),
    avoidPeak: raw.avoidPeak === true,
    minChars: Math.round(num('minChars', DEFAULT_NOTEBOOK_PARAMS.minChars, 50)),
    minTurns: Math.round(num('minTurns', DEFAULT_NOTEBOOK_PARAMS.minTurns, 1)),
    lookbackDays: Math.max(1, Math.min(14, Math.round(num('lookbackDays', DEFAULT_NOTEBOOK_PARAMS.lookbackDays, 1)))),
  };
  return { params, pricing: cfg.pricing ?? null };
}

/** 按北京时间 04:00 切日计算业务日 YYYY-MM-DD。 */
export function bizDateOf(ms = Date.now()) {
  const shifted = new Date(Number(ms) + BJ_OFFSET_MS - CUTOFF_HOUR * 3600_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 业务日对应的时间区间 [startMs, endMs)：该日 04:00+08:00 至次日 04:00+08:00。 */
export function bizDateWindow(bizDate) {
  const m = String(bizDate ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const startMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), CUTOFF_HOUR - 8, 0, 0);
  return { startMs, endMs: startMs + DAY_MS };
}

/** 返回过去 lookbackDays 个已结束的业务日（从最近往远排，不含今天）。 */
export function prevBizDates(nowMs = Date.now(), lookbackDays = 3) {
  const today = bizDateOf(nowMs);
  const win = bizDateWindow(today);
  if (!win) return [];
  const out = [];
  const n = Math.max(1, Math.min(14, Number(lookbackDays) || 3));
  for (let i = 1; i <= n; i += 1) {
    out.push(bizDateOf(win.startMs - i * DAY_MS + 3600_000));
  }
  return out;
}

export function formatBjClock(ms) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** DSH 高峰期：北京时间周一~周五 09:00-12:00、14:00-18:00（可用 config.pricing.peak 覆盖）。 */
export function isPeakHour(nowMs = Date.now(), pricing = null) {
  const d = new Date(Number(nowMs) + BJ_OFFSET_MS);
  const dow = d.getUTCDay(); // 0=周日, 6=周六
  const days = Array.isArray(pricing?.peak?.days) ? pricing.peak.days : [1, 2, 3, 4, 5];
  if (!days.includes(dow)) return false;
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const windows = Array.isArray(pricing?.peak?.windows) && pricing.peak.windows.length
    ? pricing.peak.windows
    : [['09:00', '12:00'], ['14:00', '18:00']];
  for (const w of windows) {
    if (!Array.isArray(w) || w.length < 2) continue;
    const [sh, sm] = String(w[0]).split(':').map(Number);
    const [eh, em] = String(w[1]).split(':').map(Number);
    if (!Number.isFinite(sh) || !Number.isFinite(eh)) continue;
    const s = sh * 60 + (sm || 0);
    const e = eh * 60 + (em || 0);
    if (mins >= s && mins < e) return true;
  }
  return false;
}

/** 折叠超长代码块、报错堆栈与纯日志倾倒，保留聊天的口语质感。 */
export function cleanDialogText(raw) {
  let s = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  // 去掉系统控制台管理员前缀噪音标记但保留语义
  s = s.replace(/^【控制台·管理员】/, '');
  // 三反引号代码块 > 400 字直接折叠
  s = s.replace(/```[\s\S]*?```/g, (block) => (block.length > 400 ? '[一段较长的技术讨论/代码]' : block));
  // 超长报错堆栈或单段超 400 字且明显带报错/路径特征的文本折叠
  if (s.length > 400 && (/(?:Error:|Exception|Traceback|at\s+\S+:\d+:\d+|HTTP\s+\d{3}|ECONN|stack\s*:)/i.test(s) || (s.match(/\n/g)?.length ?? 0) >= 12)) {
    s = `${s.slice(0, 120).replace(/\s+/g, ' ').trim()} …… [一段较长的技术讨论/代码]`;
  }
  // 单条过长兜底截断
  if (s.length > 500) s = `${s.slice(0, 480).trim()}…`;
  return s.trim();
}

function listTurnLogFiles(root) {
  const stateDir = path.join(root, 'state');
  const mainFile = path.join(stateDir, 'turns.jsonl');
  const files = [];
  try {
    const names = fs.readdirSync(stateDir)
      .filter((n) => /^turns\.jsonl\.\d+$/.test(n))
      .sort()
      .slice(-2); // 只看最近 2 个轮转文件，避免扫远古历史
    for (const n of names) files.push(path.join(stateDir, n));
  } catch { /* ignore */ }
  if (fs.existsSync(mainFile)) files.push(mainFile);
  return files;
}

/**
 * 读取某个业务日的私聊对话（只读 state/turns.jsonl）。
 * 返回：{ turns, turnCount, charCount, clipped, firstAt, lastAt }
 */
export function readPrivateTurnsForBizDate(root, bizDate, { maxChars = 6000 } = {}) {
  const win = bizDateWindow(bizDate);
  if (!win) return { turns: [], turnCount: 0, charCount: 0, clipped: false, firstAt: 0, lastAt: 0 };

  const files = listTurnLogFiles(root);
  const rawTurns = [];
  const seen = new Set();

  for (const file of files) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== '{') continue;
      let rec;
      try {
        rec = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const atMs = Date.parse(rec.at);
      if (!Number.isFinite(atMs) || atMs < win.startMs || atMs >= win.endMs) continue;
      const isPrivate = rec.kind === 'private' || String(rec.key ?? '').includes(':private:');
      if (!isPrivate) continue;
      // 跳过主动唤醒但选择沉默的空转轮
      if (rec.outcome === 'silent' && rec.wakeReason === 'proactive') continue;

      const userText = cleanDialogText(rec.in);
      const replyText = cleanDialogText(rec.out);
      if (!userText && !replyText) continue;

      const sig = `${atMs}|${userText.slice(0, 40)}|${replyText.slice(0, 40)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);

      rawTurns.push({
        at: atMs,
        clock: formatBjClock(atMs),
        userText,
        replyText,
        chars: userText.length + replyText.length,
      });
    }
  }

  rawTurns.sort((a, b) => a.at - b.at);
  const turnCount = rawTurns.length;
  const charCount = rawTurns.reduce((sum, t) => sum + t.chars, 0);
  const firstAt = rawTurns[0]?.at ?? 0;
  const lastAt = rawTurns[rawTurns.length - 1]?.at ?? 0;

  // 若单日对话超 6000 字：优先保留收尾段（约 60%）+ 前中段高互动/均匀抽样（约 40%）
  if (charCount <= maxChars) {
    return { turns: rawTurns, turnCount, charCount, clipped: false, firstAt, lastAt };
  }

  const tailBudget = Math.floor(maxChars * 0.6);
  const headBudget = maxChars - tailBudget;
  const tail = [];
  let tailUsed = 0;
  let splitIdx = rawTurns.length;
  for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
    const t = rawTurns[i];
    if (tailUsed + t.chars > tailBudget && tail.length > 0) break;
    tail.unshift(t);
    tailUsed += t.chars;
    splitIdx = i;
  }

  const frontPool = rawTurns.slice(0, splitIdx);
  const head = [];
  let headUsed = 0;
  if (frontPool.length) {
    // 按时间均匀抽段，保留代表性片段
    const step = Math.max(1, Math.floor(frontPool.length / 20));
    for (let i = 0; i < frontPool.length; i += step) {
      const t = frontPool[i];
      if (headUsed + t.chars > headBudget && head.length > 0) break;
      head.push(t);
      headUsed += t.chars;
    }
  }

  return {
    turns: [...head, ...tail],
    turnCount,
    charCount,
    clipped: true,
    firstAt,
    lastAt,
  };
}

/** 松耦合读取当天她设过或触发过的 heartbeat 闹钟便条（没有文件或停用时返回空数组）。 */
export function readAlarmsForBizDate(root, bizDate) {
  const win = bizDateWindow(bizDate);
  if (!win) return [];
  const data = readJsonSafe(path.join(root, 'plugins', 'heartbeat', 'data', 'alarms.json'));
  const list = Array.isArray(data?.alarms) ? data.alarms : [];
  const out = [];
  for (const a of list) {
    if (!a || !a.note) continue;
    const createdAt = Number(a.createdAt) || 0;
    const fireAt = Number(a.fireAt) || 0;
    const inDay = (createdAt >= win.startMs && createdAt < win.endMs)
      || (fireAt >= win.startMs && fireAt < win.endMs);
    if (!inDay) continue;
    out.push({
      source: a.source === 'user' ? 'user' : 'model',
      clock: formatBjClock(fireAt || createdAt),
      note: String(a.note).trim().slice(0, 120),
    });
  }
  return out.slice(0, 6);
}

/** 从角色卡 markdown 裁出纯人格切片（去掉「脑子里的心声」「对白示范」「发送规范」等聊天工程段）。 */
export function extractPersonaCoreFromCard(mdText) {
  const raw = String(mdText ?? '').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '').trim();
  if (!raw) return '';
  const parts = raw.split(/\n(?=##\s+)/);
  const kept = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i].trim();
    if (!seg) continue;
    if (i === 0) {
      kept.push(seg);
      continue;
    }
    const head = seg.split('\n')[0];
    // 剔除聊天专用工程段（心声规范、对话示例、send 工具硬约束）
    if (/心声|对白|示范|发送规范|工具|契约/.test(head)) continue;
    kept.push(seg);
  }
  return kept.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

const FALLBACK_PERSONA = [
  '你是住在用户桌面聊天窗里的伙伴，性格真实自然、松弛好相处，有自己的小脾气和主见。',
  '写手账时保持自然口语，不说教、不文艺煽情、不端架子，心里把对方当重要的人。',
].join('\n');

/** 读取纯人格切片：优先读 build-preset 生成的 state/persona-core.txt，找不到时实时从当前卡裁剪。 */
export function readPersonaCore(root) {
  const candidates = [
    path.join(root, 'state', 'persona-core.txt'),
    path.resolve(root, '..', '..', 'state', 'persona-core.txt'),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
        if (text) return text;
      }
    } catch { /* ignore */ }
  }
  // 兜底：尝试读源码根的 state/persona.json -> roles/<card>；没选过则取 roles/ 下第一张 .md
  for (const base of [root, path.resolve(root, '..', '..')]) {
    const pJson = readJsonSafe(path.join(base, 'state', 'persona.json'));
    let cardRel = typeof pJson?.card === 'string' ? pJson.card : '';
    if (!cardRel) {
      try {
        const first = fs.readdirSync(path.join(base, 'roles'))
          .filter((n) => n.toLowerCase().endsWith('.md'))
          .sort((a, b) => a.localeCompare(b, 'zh'))[0];
        if (first) cardRel = `roles/${first}`;
      } catch { /* ignore */ }
    }
    if (!cardRel) continue;
    const cardFile = path.join(base, cardRel);
    try {
      if (fs.existsSync(cardFile)) {
        const sliced = extractPersonaCoreFromCard(fs.readFileSync(cardFile, 'utf8'));
        if (sliced) return sliced;
      }
    } catch { /* ignore */ }
  }
  return FALLBACK_PERSONA;
}
