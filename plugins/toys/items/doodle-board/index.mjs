// 独立子玩具：SVG 灵魂涂鸦板（含「她画你猜」）（plugins/toys/items/doodle-board）
// 后端在落盘前执行严格 SVG 白名单清洗，再统一包装 200x200 viewBox，彻底杜绝 XSS 与变形。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BJ_OFFSET_MS = 8 * 3600_000;
const MAX_DOODLES = 100;
const MAX_SVG_LEN = 4000;

const ALLOWED_TAGS = new Set([
  'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'g',
]);

const ALLOWED_ATTRS = new Set([
  'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'width', 'height', 'points', 'fill', 'stroke', 'stroke-width',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
  'opacity', 'fill-opacity', 'stroke-opacity', 'transform',
]);

function bjDayKey(ms = Date.now()) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function escapeAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isSafeAttrValue(name, val) {
  const v = String(val ?? '').trim();
  if (!v || v.length > 1500) return false;
  if (/javascript:|vbscript:|data:|url\s*\(|expression\s*\(/i.test(v)) return false;
  if (name === 'transform' && !/^[a-z0-9(),.\s+-]+$/i.test(v)) return false;
  return true;
}

/**
 * 严格白名单清洗模型生成的 SVG 内部图形元素，输出完整安全的 <svg viewBox="0 0 200 200">。
 * 只保留基础几何/线条标签与安全属性，自动剥离 script/style/foreignObject/事件/外链。
 */
export function sanitizeSvgElements(rawInput) {
  let raw = String(rawInput ?? '').trim();
  if (!raw) return { ok: false, error: '涂鸦图形 elements 不能为空' };

  // 剥离 markdown 代码块、XML 注释、危险块标签
  raw = raw
    .replace(/^```(?:svg|xml|html)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|foreignObject|iframe|object|embed|image|a|use|animate\w*|set)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|foreignObject|iframe|object|embed|image|a|use|animate\w*|set)\b[^>]*\/?>/gi, '');

  // 若模型误包了外层 <svg ...>...</svg>，只提取内部
  const innerMatch = raw.match(/<svg\b[^>]*>([\s\S]*?)<\/svg>/i);
  if (innerMatch) raw = innerMatch[1];

  // 逐标签重建白名单标记（不支持纯文本节点，防止杂文字破坏线稿）
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)(\/?)>/g;
  const rebuilt = [];
  let shapeCount = 0;
  let m;
  while ((m = tagRe.exec(raw)) !== null) {
    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrStr = m[3] ?? '';
    const selfClose = m[4] === '/' || /\/\s*$/.test(attrStr);

    if (!ALLOWED_TAGS.has(tag)) continue;

    if (isClose) {
      if (tag === 'g') rebuilt.push('</g>');
      continue;
    }

    const cleanAttrs = [];
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      const aName = am[1].toLowerCase();
      const aVal = am[2] !== undefined ? am[2] : (am[3] ?? '');
      if (!ALLOWED_ATTRS.has(aName)) continue;
      if (!isSafeAttrValue(aName, aVal)) continue;
      cleanAttrs.push(`${aName}="${escapeAttr(aVal.trim())}"`);
    }

    if (tag !== 'g') shapeCount += 1;
    const attrPart = cleanAttrs.length ? ` ${cleanAttrs.join(' ')}` : '';
    if (tag === 'g') {
      rebuilt.push(selfClose ? '' : `<g${attrPart}>`);
    } else {
      rebuilt.push(`<${tag}${attrPart} />`);
    }
  }

  if (shapeCount === 0) {
    return { ok: false, error: '没解析到合法的基础 SVG 图形（请使用 path/circle/ellipse/rect/line/polyline/polygon）' };
  }

  // 补齐未闭合的 <g>
  let openG = 0;
  const balanced = [];
  for (const token of rebuilt) {
    if (!token) continue;
    if (token.startsWith('<g')) {
      openG += 1;
      balanced.push(token);
    } else if (token === '</g>') {
      if (openG > 0) {
        openG -= 1;
        balanced.push(token);
      }
    } else {
      balanced.push(token);
    }
  }
  while (openG > 0) {
    balanced.push('</g>');
    openG -= 1;
  }

  const inner = balanced.join('\n  ');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">\n  ${inner}\n</svg>`;
  if (svg.length > MAX_SVG_LEN) {
    return { ok: false, error: `涂鸦代码太长了（${svg.length} 字，上限 ${MAX_SVG_LEN} 字），画简单几笔（4~12 个图形）就最可爱。` };
  }
  return { ok: true, svg, shapeCount };
}

export function loadDoodles(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    return {
      version: 1,
      doodles: Array.isArray(data?.doodles) ? data.doodles : [],
      unseenEvents: Array.isArray(data?.unseenEvents) ? data.unseenEvents : [],
    };
  } catch {
    return { version: 1, doodles: [], unseenEvents: [] };
  }
}

export function saveDoodles(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = {
    version: 1,
    doodles: (state.doodles ?? []).slice(0, MAX_DOODLES),
    unseenEvents: (state.unseenEvents ?? []).slice(-10),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return clean;
}

export function drawDoodle(file, {
  title = '',
  elements = '',
  isGuessGame = false,
  caption = '',
  mood = '',
  maxPerDay = 5,
  now = Date.now(),
} = {}) {
  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!cleanTitle) return { ok: false, error: '请给这幅涂鸦起个标题/谜底（title）。' };

  const state = loadDoodles(file);
  const today = bjDayKey(now);
  const todayCount = state.doodles.filter((d) => bjDayKey(d.createdAt) === today).length;
  const maxDay = Math.max(1, Number(maxPerDay) || 5);
  if (todayCount >= maxDay) {
    return { ok: false, error: `今天已经画了 ${todayCount} 张涂鸦啦，画纸先留点给明天吧。` };
  }

  const clean = sanitizeSvgElements(elements);
  if (!clean.ok) return clean;

  const isGuess = isGuessGame === true;
  const doodle = {
    id: `dd_${crypto.randomBytes(3).toString('hex')}`,
    title: cleanTitle,
    isGuessGame: isGuess,
    revealed: !isGuess,
    caption: String(caption ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    mood: ['lazy', 'happy', 'quiet', 'poke', 'miss', 'sigh'].includes(String(mood)) ? String(mood) : 'happy',
    svg: clean.svg,
    shapeCount: clean.shapeCount,
    guesses: [],
    createdAt: now,
  };
  state.doodles.unshift(doodle);
  saveDoodles(file, state);
  return { ok: true, doodle, todayCount: todayCount + 1 };
}

export function revealDoodle(file, { id = '', by = 'model', now = Date.now() } = {}) {
  const state = loadDoodles(file);
  const targetId = String(id ?? '').trim();
  const hit = targetId
    ? state.doodles.find((d) => d.id === targetId)
    : state.doodles.find((d) => d.isGuessGame && !d.revealed);
  if (!hit) return { ok: false, error: targetId ? `找不到涂鸦：${targetId}` : '当前没有还没揭晓的猜词画。' };
  const already = hit.revealed === true;
  hit.revealed = true;
  hit.revealedAt = hit.revealedAt || now;
  if (by === 'user' && !already) {
    state.unseenEvents.push({
      type: 'reveal',
      doodleId: hit.id,
      title: hit.title,
      at: now,
    });
  }
  saveDoodles(file, state);
  return { ok: true, doodle: hit, already };
}

export function addGuess(file, { id = '', text = '', now = Date.now() } = {}) {
  const cleanText = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!cleanText) return { ok: false, error: '猜词/留言内容不能为空' };
  const state = loadDoodles(file);
  const hit = state.doodles.find((d) => d.id === String(id ?? '').trim());
  if (!hit) return { ok: false, error: '找不到这幅涂鸦' };
  const guess = { id: `gs_${crypto.randomBytes(3).toString('hex')}`, text: cleanText, at: now };
  hit.guesses = Array.isArray(hit.guesses) ? hit.guesses : [];
  hit.guesses.push(guess);
  state.unseenEvents.push({
    type: 'guess',
    doodleId: hit.id,
    title: hit.title,
    text: cleanText,
    at: now,
  });
  saveDoodles(file, state);
  return { ok: true, guess, doodle: hit };
}

export function deleteDoodle(file, id) {
  const state = loadDoodles(file);
  const idx = state.doodles.findIndex((d) => d.id === String(id ?? '').trim());
  if (idx < 0) return { ok: false, error: '找不到这幅涂鸦' };
  state.doodles.splice(idx, 1);
  saveDoodles(file, state);
  return { ok: true, deleted: true };
}

export function createToy({ itemDir, getConfig, busBridge, log = () => {} }) {
  const file = path.join(itemDir, 'data', 'doodles.json');

  return {
    id: 'doodle-board',

    consumeNotice() {
      const state = loadDoodles(file);
      if (!state.unseenEvents.length) return '';
      const lines = state.unseenEvents.map((ev) => {
        if (ev.type === 'guess') {
          return `老大看了你画的「${ev.title}」（${ev.doodleId}），在下面留了句猜测/吐槽：「${ev.text}」`;
        }
        return `老大刚刚撕开了你画的「${ev.title}」的刮刮条，偷看了谜底`;
      });
      state.unseenEvents = [];
      saveDoodles(file, state);
      return `涂鸦墙有新动静：${lines.join('；')}。`;
    },

    glanceSummary() {
      const state = loadDoodles(file);
      const pending = state.doodles.filter((d) => d.isGuessGame && !d.revealed).length;
      if (pending > 0) return `涂鸦墙（还有 ${pending} 幅「她画你猜」没揭晓）`;
      return state.doodles.length ? `涂鸦墙（挂着 ${state.doodles.length} 幅画，随时有空白画纸）` : '空白涂鸦纸';
    },

    onAction(op, payload = {}) {
      const cfg = getConfig();
      const act = String(payload.action ?? (op === 'reveal' ? 'reveal' : 'draw')).trim().toLowerCase();

      if (act === 'reveal') {
        const res = revealDoodle(file, { id: payload.id, by: 'model' });
        if (!res.ok) return res;
        log(`[toys:doodle-board] 月白揭晓了涂鸦 ${res.doodle.id}「${res.doodle.title}」`);
        return {
          ok: true,
          doodle: res.doodle,
          message: `已揭晓涂鸦「${res.doodle.title}」（${res.doodle.id}），画纸上的刮刮条已经撕开了。`,
        };
      }

      const res = drawDoodle(file, {
        title: payload.title,
        elements: payload.elements ?? payload.svg ?? '',
        isGuessGame: payload.is_guess_game === true || payload.hide_title === true,
        caption: payload.caption,
        mood: payload.mood,
        maxPerDay: cfg.doodleMaxPerDay ?? 5,
      });
      if (!res.ok) return res;

      let shared = false;
      if (payload.share_in_chat !== false && typeof busBridge?.pushLocalCard === 'function') {
        shared = busBridge.pushLocalCard({
          type: 'doodle',
          id: res.doodle.id,
          title: res.doodle.isGuessGame ? null : res.doodle.title,
          isGuessGame: res.doodle.isGuessGame,
          revealed: res.doodle.revealed,
          caption: res.doodle.caption,
          mood: res.doodle.mood,
          svgUrl: `/api/toys/doodle/svg?id=${encodeURIComponent(res.doodle.id)}`,
        });
      }

      log(`[toys:doodle-board] 月白画了一幅「${res.doodle.title}」（${res.doodle.id}，猜词=${res.doodle.isGuessGame}，贴聊天=${shared}）`);
      const modeTip = res.doodle.isGuessGame
        ? `（已遮住谜底「${res.doodle.title}」，等老大来猜！）`
        : `（「${res.doodle.title}」）`;
      return {
        ok: true,
        doodle: res.doodle,
        sharedInChat: shared,
        message: `涂鸦画好啦${modeTip}，已钉上涂鸦墙${shared ? '并顺手把拍立得缩略图贴进聊天窗口里了' : ''}（编号 ${res.doodle.id}；刚画完一张，先歇会儿吧）。`,
      };
    },
  };
}
