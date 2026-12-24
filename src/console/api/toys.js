// 桌角小玩具总管后端 API（src/console/api/toys.js）：
//   - 统一暴露 /api/toys/overview、/api/toys/snack/*、/api/toys/doodle/*、/api/toys/ttt/*
//   - 所有数据均落在 plugins/toys/items/<toy-id>/data/*.json，不污染全局 state/
//   - 前端可自由决定将它们挂载在「茶水间」还是「月白的小角落」，后端零绑定
//   - 仅「喊她下棋」（/api/toys/ttt/nudge）经由桥网关 POST /plugin-action 唤醒月白

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function httpError(status, message) {
  const error = new Error(message);
  error.status = Number(status) || 500;
  return error;
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const toyItemDir = (root, id) => path.join(root, 'plugins', 'toys', 'items', id);

async function loadToyModule(root, id) {
  const file = path.join(toyItemDir(root, id), 'index.mjs');
  if (!fs.existsSync(file)) return null;
  return import(pathToFileURL(file).href);
}

async function loadToysRootModule(root) {
  const file = path.join(root, 'plugins', 'toys', 'index.mjs');
  if (!fs.existsSync(file)) return null;
  return import(pathToFileURL(file).href);
}

async function callBridgePluginAction(root, { plugin, action, payload = {} }) {
  const cfg = readJson(path.join(root, 'config.json')) ?? {};
  const g = cfg.gateway ?? {};
  const host = String(g.host ?? '127.0.0.1');
  const port = Number(g.port) || 4101;
  const token = String(g.token ?? '');
  const res = await fetch(`http://${host}:${port}/plugin-action`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ plugin, action, payload }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw httpError(res.status, body?.error ?? `桥网关返回 HTTP ${res.status}`);
  return body;
}

function formatDoodleForClient(d, { hideUnrevealedTitle = true } = {}) {
  const hidden = hideUnrevealedTitle && d.isGuessGame && !d.revealed;
  return {
    id: d.id,
    title: hidden ? null : d.title,
    isGuessGame: d.isGuessGame === true,
    revealed: d.revealed === true,
    caption: d.caption || '',
    mood: d.mood || 'happy',
    shapeCount: Number(d.shapeCount) || 0,
    guesses: Array.isArray(d.guesses) ? d.guesses : [],
    svgUrl: `/api/toys/doodle/svg?id=${encodeURIComponent(d.id)}`,
    createdAt: d.createdAt,
    revealedAt: d.revealedAt || null,
  };
}

export default {
  id: 'toys',
  routes: [
    // ── 总览：一次拉全 3 个玩具的状态和开关 ───────────────────────
    {
      method: 'GET',
      path: '/api/toys/overview',
      async handler({ root }) {
        const toysMod = await loadToysRootModule(root);
        if (!toysMod) {
          return { ok: true, available: false, config: {}, items: {} };
        }
        const cfg = toysMod.readToysConfig(root);
        const snackMod = await loadToyModule(root, 'snack-jar');
        const doodleMod = await loadToyModule(root, 'doodle-board');
        const tttMod = await loadToyModule(root, 'vanish-ttt');

        const snackState = snackMod ? snackMod.loadJar(path.join(toyItemDir(root, 'snack-jar'), 'data', 'jar.json')) : null;
        const doodleState = doodleMod ? doodleMod.loadDoodles(path.join(toyItemDir(root, 'doodle-board'), 'data', 'doodles.json')) : null;
        const tttState = tttMod ? tttMod.viewOf(tttMod.loadGame(path.join(toyItemDir(root, 'vanish-ttt'), 'data', 'game.json'))) : null;

        return {
          ok: true,
          available: true,
          enabled: {
            'snack-jar': cfg.enable_snack_jar !== false,
            'doodle-board': cfg.enable_doodle_board !== false,
            'vanish-ttt': cfg.enable_vanish_ttt !== false,
          },
          snack: snackState ? {
            presets: snackMod.SNACK_PRESETS,
            maxCapacity: cfg.snackMaxCapacity ?? 8,
            items: snackState.items,
            logs: snackState.logs.slice(0, 15),
          } : null,
          doodle: doodleState ? {
            total: doodleState.doodles.length,
            doodles: doodleState.doodles.slice(0, 20).map((d) => formatDoodleForClient(d)),
          } : null,
          ttt: tttState,
        };
      },
    },

    // ── 玩具 1：桌角小零食罐 ─────────────────────────────────────
    {
      method: 'GET',
      path: '/api/toys/snack',
      async handler({ root }) {
        const mod = await loadToyModule(root, 'snack-jar');
        if (!mod) return { ok: true, available: false, presets: [], maxCapacity: 8, items: [], logs: [] };
        const toysMod = await loadToysRootModule(root);
        const cfg = toysMod ? toysMod.readToysConfig(root) : { snackMaxCapacity: 8 };
        const state = mod.loadJar(path.join(toyItemDir(root, 'snack-jar'), 'data', 'jar.json'));
        return {
          ok: true,
          available: true,
          presets: mod.SNACK_PRESETS,
          maxCapacity: cfg.snackMaxCapacity ?? 8,
          items: state.items,
          logs: state.logs,
        };
      },
    },

    {
      method: 'POST',
      path: '/api/toys/snack/feed',
      async handler({ root, body, log }) {
        const mod = await loadToyModule(root, 'snack-jar');
        if (!mod) throw httpError(404, '未安装 snack-jar 玩具');
        const toysMod = await loadToysRootModule(root);
        const cfg = toysMod ? toysMod.readToysConfig(root) : { snackMaxCapacity: 8 };
        const file = path.join(toyItemDir(root, 'snack-jar'), 'data', 'jar.json');
        const res = mod.feedSnack(file, {
          name: body?.name,
          icon: body?.icon,
          note: body?.note,
          count: body?.count,
          maxCapacity: cfg.snackMaxCapacity ?? 8,
        });
        if (!res.ok) throw httpError(400, res.error || '投喂失败');
        log?.(`[toys:snack-jar] 用户投喂了 ${res.added[0]?.name}×${res.added.length}`);
        return {
          ok: true,
          added: res.added,
          total: res.total,
          maxCapacity: res.maxCapacity,
          items: res.state.items,
          logs: res.state.logs,
        };
      },
    },

    {
      method: 'POST',
      path: '/api/toys/snack/remove',
      async handler({ root, body }) {
        const mod = await loadToyModule(root, 'snack-jar');
        if (!mod) throw httpError(404, '未安装 snack-jar 玩具');
        const file = path.join(toyItemDir(root, 'snack-jar'), 'data', 'jar.json');
        const res = mod.removeSnackItem(file, body?.id);
        if (!res.ok) throw httpError(404, res.error || '删除失败');
        return res;
      },
    },

    // ── 玩具 2：SVG 灵魂涂鸦板（含她画你猜） ──────────────────────
    {
      method: 'GET',
      path: '/api/toys/doodle',
      async handler({ root, url }) {
        const mod = await loadToyModule(root, 'doodle-board');
        if (!mod) return { ok: true, available: false, total: 0, doodles: [] };
        const limit = Math.min(100, Math.max(1, Number(url?.searchParams?.get('limit')) || 40));
        const showAllTitles = url?.searchParams?.get('admin') === '1';
        const state = mod.loadDoodles(path.join(toyItemDir(root, 'doodle-board'), 'data', 'doodles.json'));
        return {
          ok: true,
          available: true,
          total: state.doodles.length,
          doodles: state.doodles.slice(0, limit).map((d) => formatDoodleForClient(d, { hideUnrevealedTitle: !showAllTitles })),
        };
      },
    },

    {
      method: 'GET',
      path: '/api/toys/doodle/svg',
      async handler({ root, url, res }) {
        const id = String(url?.searchParams?.get('id') ?? '').trim();
        if (!/^dd_[a-f0-9]+$/i.test(id)) throw httpError(400, '无效的涂鸦 id');
        const mod = await loadToyModule(root, 'doodle-board');
        if (!mod) throw httpError(404, '未安装 doodle-board 玩具');
        const state = mod.loadDoodles(path.join(toyItemDir(root, 'doodle-board'), 'data', 'doodles.json'));
        const hit = state.doodles.find((d) => d.id === id);
        if (!hit || !hit.svg) throw httpError(404, '找不到这幅涂鸦');
        const buf = Buffer.from(hit.svg, 'utf8');
        res.writeHead(200, {
          'content-type': 'image/svg+xml; charset=utf-8',
          'content-length': buf.length,
          'cache-control': 'public, max-age=3600',
          'content-security-policy': "default-src 'none'; sandbox",
        });
        res.end(buf);
      },
    },

    {
      method: 'POST',
      path: '/api/toys/doodle/guess',
      async handler({ root, body, log }) {
        const mod = await loadToyModule(root, 'doodle-board');
        if (!mod) throw httpError(404, '未安装 doodle-board 玩具');
        const file = path.join(toyItemDir(root, 'doodle-board'), 'data', 'doodles.json');
        const res = mod.addGuess(file, { id: body?.id, text: body?.text });
        if (!res.ok) throw httpError(400, res.error || '留猜词失败');
        log?.(`[toys:doodle-board] 用户对 ${body?.id} 留了猜词：${res.guess.text.slice(0, 30)}`);
        return { ok: true, guess: res.guess, doodle: formatDoodleForClient(res.doodle) };
      },
    },

    {
      method: 'POST',
      path: '/api/toys/doodle/reveal',
      async handler({ root, body, log }) {
        const mod = await loadToyModule(root, 'doodle-board');
        if (!mod) throw httpError(404, '未安装 doodle-board 玩具');
        const file = path.join(toyItemDir(root, 'doodle-board'), 'data', 'doodles.json');
        const res = mod.revealDoodle(file, { id: body?.id, by: 'user' });
        if (!res.ok) throw httpError(404, res.error || '揭晓失败');
        log?.(`[toys:doodle-board] 用户撕开了 ${res.doodle.id} 的谜底「${res.doodle.title}」`);
        return { ok: true, doodle: formatDoodleForClient(res.doodle, { hideUnrevealedTitle: false }) };
      },
    },

    {
      method: 'POST',
      path: '/api/toys/doodle/delete',
      async handler({ root, body }) {
        const mod = await loadToyModule(root, 'doodle-board');
        if (!mod) throw httpError(404, '未安装 doodle-board 玩具');
        const file = path.join(toyItemDir(root, 'doodle-board'), 'data', 'doodles.json');
        const res = mod.deleteDoodle(file, body?.id);
        if (!res.ok) throw httpError(404, res.error || '删除失败');
        return res;
      },
    },

    // ── 玩具 3：异步消消井字棋 ───────────────────────────────────
    {
      method: 'GET',
      path: '/api/toys/ttt',
      async handler({ root }) {
        const mod = await loadToyModule(root, 'vanish-ttt');
        if (!mod) return { ok: true, available: false, state: null };
        const state = mod.loadGame(path.join(toyItemDir(root, 'vanish-ttt'), 'data', 'game.json'));
        return { ok: true, available: true, state: mod.viewOf(state) };
      },
    },

    {
      method: 'POST',
      path: '/api/toys/ttt/move',
      async handler({ root, body, log }) {
        const mod = await loadToyModule(root, 'vanish-ttt');
        if (!mod) throw httpError(404, '未安装 vanish-ttt 玩具');
        const file = path.join(toyItemDir(root, 'vanish-ttt'), 'data', 'game.json');
        const res = mod.playMove(file, { by: 'user', pos: body?.pos, comment: body?.comment ?? '' });
        if (!res.ok) throw httpError(400, res.error || '落子无效');
        log?.(`[toys:vanish-ttt] 用户落子 ${body?.pos}${res.vanished ? `（消 ${res.vanished}）` : ''}`);
        return res;
      },
    },

    {
      method: 'POST',
      path: '/api/toys/ttt/reset',
      async handler({ root, body, log }) {
        const mod = await loadToyModule(root, 'vanish-ttt');
        if (!mod) throw httpError(404, '未安装 vanish-ttt 玩具');
        const file = path.join(toyItemDir(root, 'vanish-ttt'), 'data', 'game.json');
        const st = mod.resetGame(file, { firstTurn: body?.firstTurn === 'agent' ? 'agent' : 'user' });
        log?.('[toys:vanish-ttt] 用户重开了消消井字棋');
        return { ok: true, state: mod.viewOf(st) };
      },
    },

    {
      method: 'POST',
      path: '/api/toys/ttt/nudge',
      async handler({ root, log }) {
        const out = await callBridgePluginAction(root, {
          plugin: 'toys',
          action: 'vanish-ttt:nudge',
          payload: {},
        });
        log?.(`[toys:vanish-ttt] 喊她下棋结果：${out?.ok ? 'ok' : out?.error || 'fail'}`);
        return out;
      },
    },
  ],
};
