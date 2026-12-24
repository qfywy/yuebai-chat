// 桌角小玩具总管插件（plugins/toys/index.mjs）：
//   - 自动扫描 plugins/toys/items/*/toy.json + index.mjs，子玩具彼此零耦合
//   - 统一收敛 beforePrompt：
//       1) 有真实变动（新投喂/轮到落子/涂鸦新猜词）立刻透传 1 次；
//       2) 低频「桌角余光」（跨天或距上次瞥见 >= glanceHours 小时）轻提 1 句，既防忘掉又不催作业
//   - 统一转发 onAction('<toyId>:<op>', payload) 给对应子玩具

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BJ_OFFSET_MS = 8 * 3600_000;

export const DEFAULT_TOYS_PARAMS = {
  enable_snack_jar: true,
  enable_doodle_board: true,
  enable_vanish_ttt: true,
  glanceHours: 6,
  snackCooldownMinutes: 30,
  snackMaxPerDay: 3,
  snackMaxCapacity: 8,
  doodleMaxPerDay: 5,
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

function writeJsonSafe(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* ignore */ }
}

function bjDayKey(ms = Date.now()) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function readToysConfig(root) {
  const cfg = readJsonSafe(path.join(root, 'config.json')) ?? {};
  const raw = cfg?.plugins?.toys ?? {};
  const num = (k, def, min = 0) => {
    const v = Number(raw[k]);
    return Number.isFinite(v) && v >= min ? v : def;
  };
  return {
    ...DEFAULT_TOYS_PARAMS,
    ...raw,
    enable_snack_jar: raw.enable_snack_jar !== false,
    enable_doodle_board: raw.enable_doodle_board !== false,
    enable_vanish_ttt: raw.enable_vanish_ttt !== false,
    glanceHours: num('glanceHours', DEFAULT_TOYS_PARAMS.glanceHours, 0),
    snackCooldownMinutes: num('snackCooldownMinutes', DEFAULT_TOYS_PARAMS.snackCooldownMinutes, 0),
    snackMaxPerDay: Math.max(1, Math.round(num('snackMaxPerDay', DEFAULT_TOYS_PARAMS.snackMaxPerDay, 1))),
    snackMaxCapacity: Math.max(1, Math.round(num('snackMaxCapacity', DEFAULT_TOYS_PARAMS.snackMaxCapacity, 1))),
    doodleMaxPerDay: Math.max(1, Math.round(num('doodleMaxPerDay', DEFAULT_TOYS_PARAMS.doodleMaxPerDay, 1))),
  };
}

export function itemFlagKey(toyId) {
  return `enable_${String(toyId).replace(/[^a-zA-Z0-9]/g, '_')}`;
}

export async function setup({ root, pluginDir, log = () => {}, busBridge = null } = {}) {
  const itemsRoot = path.join(pluginDir, 'items');
  const metaFile = path.join(pluginDir, 'data', 'meta.json');
  const toys = new Map(); // id -> { meta, instance }

  const getConfig = () => readToysConfig(root);
  const isItemEnabled = (meta) => {
    const cfg = getConfig();
    const key = itemFlagKey(meta.id);
    return cfg[key] === undefined ? meta.enabled !== false : cfg[key] !== false;
  };

  let entries = [];
  try {
    entries = fs.readdirSync(itemsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    entries = [];
  }

  for (const dir of entries) {
    const itemDir = path.join(itemsRoot, dir.name);
    const meta = readJsonSafe(path.join(itemDir, 'toy.json'));
    const entryFile = path.join(itemDir, 'index.mjs');
    if (!meta?.id || !fs.existsSync(entryFile)) continue;
    try {
      const mod = await import(pathToFileURL(entryFile).href);
      if (typeof mod.createToy !== 'function') continue;
      const instance = await mod.createToy({ root, itemDir, meta, getConfig, busBridge, log });
      toys.set(String(meta.id), { meta, instance });
      log(`[toys] 挂载子玩具：${meta.id}（${meta.name || meta.id}）`);
    } catch (error) {
      log(`[toys] 子玩具 ${meta.id} 加载失败：${error?.message ?? error}`);
    }
  }

  return {
    beforePrompt(info = {}) {
      const key = String(info?.key ?? '');
      if (key && key.includes(':group:')) return '';

      const notices = [];
      const summaries = [];

      for (const { meta, instance } of toys.values()) {
        if (!isItemEnabled(meta)) continue;
        try {
          const n = instance.consumeNotice?.();
          if (n) notices.push(n);
          const s = instance.glanceSummary?.();
          if (s) summaries.push(s);
        } catch (error) {
          log(`[toys] ${meta.id}.beforePrompt 出错：${error?.message ?? error}`);
        }
      }

      const now = Date.now();
      const today = bjDayKey(now);
      const metaState = readJsonSafe(metaFile) ?? { lastGlanceAt: 0, lastGlanceDay: '' };
      const cfg = getConfig();

      if (notices.length > 0) {
        metaState.lastGlanceAt = now;
        metaState.lastGlanceDay = today;
        writeJsonSafe(metaFile, metaState);
        return `【桌角动静】\n${notices.join('\n')}`;
      }

      // 无新变化时，按低频「桌角余光」轻提一次（跨天或间隔 >= glanceHours 小时；设为 0 则关闭余光）
      const intervalMs = Number(cfg.glanceHours) * 3600_000;
      const shouldGlance = summaries.length > 0 && intervalMs > 0 && (
        metaState.lastGlanceDay !== today || (now - (Number(metaState.lastGlanceAt) || 0)) >= intervalMs
      );
      if (shouldGlance) {
        metaState.lastGlanceAt = now;
        metaState.lastGlanceDay = today;
        writeJsonSafe(metaFile, metaState);
        return `（桌角一瞥：${summaries.join('、')}。不用刻意碰，聊正事或安静待着都行，有兴致再顺手玩。）`;
      }

      return '';
    },

    async onAction(action, payload = {}) {
      const raw = String(action ?? '').trim();
      const idx = raw.indexOf(':');
      if (idx <= 0) return { ok: false, error: `toys 动作格式应为 <toyId>:<op>，收到：${raw}` };
      const toyId = raw.slice(0, idx);
      const op = raw.slice(idx + 1);
      const entry = toys.get(toyId);
      if (!entry) return { ok: false, error: `没有这个子玩具：${toyId}` };
      if (!isItemEnabled(entry.meta)) return { ok: false, error: `子玩具 ${entry.meta.name || toyId} 已被关掉啦` };
      return entry.instance.onAction(op, payload);
    },

    dispose() {
      for (const { instance } of toys.values()) {
        try { instance.dispose?.(); } catch { /* ignore */ }
      }
    },
  };
}
