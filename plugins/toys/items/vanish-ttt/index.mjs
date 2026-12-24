// 独立子玩具：异步「消消井字棋」（plugins/toys/items/vanish-ttt）
// 规则：
//   - 3×3 棋盘，格子编号 1~9（1 2 3 / 4 5 6 / 7 8 9）
//   - 每人场上最多保留 3 颗子（FIFO 队列）；落第 4 颗时必须选当前完全空格，
//     先消除己方最早那颗（queue[0]），再落新子，再判三连胜负（永不和棋）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function readPersonaNames(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(String(root || ''), 'state', 'persona.json'), 'utf8').replace(/^\uFEFF/, ''));
    const card = String(raw?.card ?? '');
    const isLegacy = /大肥鱼|月白/.test(card);
    return {
      name: String(raw?.name ?? '').trim() || (isLegacy ? '月白' : '伙伴'),
      userCall: String(raw?.userCall ?? '').trim() || (isLegacy ? '老大' : '你'),
    };
  } catch {
    return { name: '伙伴', userCall: '你' };
  }
}

const WIN_LINES = [
  [1, 2, 3], [4, 5, 6], [7, 8, 9],
  [1, 4, 7], [2, 5, 8], [3, 6, 9],
  [1, 5, 9], [3, 5, 7],
];

const MAX_HISTORY = 20;

function emptyState() {
  return {
    version: 1,
    gameId: null,
    status: 'idle', // 'idle' | 'playing' | 'finished'
    turn: 'user',   // 'user' | 'agent'
    userPieces: [], // FIFO, max 3, numbers 1..9
    agentPieces: [],
    winner: null,   // 'user' | 'agent' | null
    winLine: null,
    moveCount: 0,
    lastMove: null,
    notifiedTurn: false,
    stats: { userWins: 0, agentWins: 0 },
    history: [],
    updatedAt: 0,
  };
}

export function loadGame(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    const base = emptyState();
    return {
      ...base,
      ...data,
      userPieces: Array.isArray(data?.userPieces) ? data.userPieces.map(Number).filter((n) => n >= 1 && n <= 9) : [],
      agentPieces: Array.isArray(data?.agentPieces) ? data.agentPieces.map(Number).filter((n) => n >= 1 && n <= 9) : [],
      stats: {
        userWins: Number(data?.stats?.userWins) || 0,
        agentWins: Number(data?.stats?.agentWins) || 0,
      },
      history: Array.isArray(data?.history) ? data.history : [],
    };
  } catch {
    return emptyState();
  }
}

export function saveGame(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = {
    ...state,
    history: (state.history ?? []).slice(0, MAX_HISTORY),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return clean;
}

export function emptyCellsOf(state) {
  const used = new Set([...(state.userPieces ?? []), ...(state.agentPieces ?? [])]);
  const out = [];
  for (let i = 1; i <= 9; i += 1) {
    if (!used.has(i)) out.push(i);
  }
  return out;
}

function checkWin(pieces) {
  if (!Array.isArray(pieces) || pieces.length < 3) return null;
  const set = new Set(pieces);
  for (const line of WIN_LINES) {
    if (line.every((p) => set.has(p))) return line;
  }
  return null;
}

/** 给前端的富视图状态（直接标出双方下一步将消失的最老棋子与当前合法空格）。 */
export function viewOf(state) {
  return {
    ...state,
    nextVanishUser: state.userPieces.length >= 3 ? state.userPieces[0] : null,
    nextVanishAgent: state.agentPieces.length >= 3 ? state.agentPieces[0] : null,
    emptyCells: emptyCellsOf(state),
  };
}

/** 拼给大模型看的最直白“人话盘面”，带 * 消失预警与合法空位列表。 */
export function formatBoardForModel(state) {
  const uOld = state.userPieces.length >= 3 ? state.userPieces[0] : null;
  const aOld = state.agentPieces.length >= 3 ? state.agentPieces[0] : null;
  const cell = (n) => {
    if (state.agentPieces.includes(n)) return n === aOld ? '[O*]' : '[O ]';
    if (state.userPieces.includes(n)) return n === uOld ? '[X*]' : '[X ]';
    return `[${n} ]`;
  };
  const rows = [
    `${cell(1)} ${cell(2)} ${cell(3)}`,
    `${cell(4)} ${cell(5)} ${cell(6)}`,
    `${cell(7)} ${cell(8)} ${cell(9)}`,
  ];
  const empties = emptyCellsOf(state);
  const vanishHint = aOld
    ? `你再落子时，你的 ${aOld} 号位会立刻消失；`
    : '';
  const lastText = state.lastMove
    ? `上一手：${state.lastMove.by === 'user' ? '老大' : '你'} 落在了 ${state.lastMove.pos} 号位${state.lastMove.vanished ? `（消掉了 ${state.lastMove.vanished}）` : ''}。`
    : '';
  return [
    '当前消消井字棋盘面（数字是空位，你是 O，老大是 X，带 * 的是下一手会消失的最早棋子）：',
    ...rows,
    `${lastText}${vanishHint}当前可下的空位：[${empties.join(', ')}]（总战绩：你 ${state.stats.agentWins} 胜 / 老大 ${state.stats.userWins} 胜）。`,
  ].join('\n');
}

export function resetGame(file, { firstTurn = 'user', now = Date.now() } = {}) {
  const prev = loadGame(file);
  const next = {
    ...emptyState(),
    gameId: `ttt_${crypto.randomBytes(3).toString('hex')}`,
    status: 'playing',
    turn: firstTurn === 'agent' ? 'agent' : 'user',
    stats: prev.stats,
    history: prev.history,
    updatedAt: now,
  };
  return saveGame(file, next);
}

export function playMove(file, { by, pos, comment = '', now = Date.now() } = {}) {
  const p = Number(pos);
  if (!Number.isInteger(p) || p < 1 || p > 9) {
    return { ok: false, error: '格子编号必须是 1 到 9 的整数' };
  }
  let state = loadGame(file);
  if (state.status !== 'playing') {
    // 还没开局或上局已结束：落子直接自动开一局新棋
    state = resetGame(file, { firstTurn: by, now });
  }
  if (state.turn !== by) {
    return {
      ok: false,
      error: by === 'agent' ? '现在还没轮到你，等老大落完下一步吧。' : '现在轮到月白落子，可以点「喊她下棋」催她一步。',
      state: viewOf(state),
    };
  }

  const empties = emptyCellsOf(state);
  if (!empties.includes(p)) {
    return {
      ok: false,
      error: `${p} 号位已经有棋子啦，当前可下的空位是：[${empties.join(', ')}]。`,
      state: viewOf(state),
    };
  }

  const queue = by === 'user' ? [...state.userPieces] : [...state.agentPieces];
  let vanished = null;
  if (queue.length >= 3) {
    vanished = queue.shift();
  }
  queue.push(p);

  if (by === 'user') state.userPieces = queue;
  else state.agentPieces = queue;

  state.moveCount = (Number(state.moveCount) || 0) + 1;
  const cleanComment = String(comment ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  state.lastMove = { by, pos: p, vanished, comment: cleanComment, at: now };
  state.updatedAt = now;

  const winLine = checkWin(queue);
  if (winLine) {
    state.status = 'finished';
    state.winner = by;
    state.winLine = winLine;
    state.notifiedTurn = true;
    if (by === 'user') state.stats.userWins += 1;
    else state.stats.agentWins += 1;
    state.history.unshift({
      gameId: state.gameId,
      winner: by,
      winLine,
      moves: state.moveCount,
      at: now,
    });
  } else {
    state.turn = by === 'user' ? 'agent' : 'user';
    state.notifiedTurn = by === 'agent';
  }

  saveGame(file, state);
  return { ok: true, state: viewOf(state), vanished, winLine };
}

export function createToy({ root, itemDir, busBridge, log = () => {} }) {
  const file = path.join(itemDir, 'data', 'game.json');
  const who = () => readPersonaNames(root);

  return {
    id: 'vanish-ttt',

    consumeNotice() {
      const state = loadGame(file);
      if (state.status !== 'playing' || state.turn !== 'agent' || state.notifiedTurn) return '';
      state.notifiedTurn = true;
      saveGame(file, state);
      return `${formatBoardForModel(state)}\n现在轮到你落子：想走一步就调 tic_tac_toe(action="move", pos=..., comment="...")，正忙着聊别的事先不下也行。`;
    },

    glanceSummary() {
      const state = loadGame(file);
      if (state.status === 'playing') {
        return state.turn === 'agent' ? '消消井字棋（轮到你落子）' : `消消井字棋（对局中，等${who().userCall}走）`;
      }
      const total = state.stats.userWins + state.stats.agentWins;
      return total > 0
        ? `消消井字棋（战绩 ${state.stats.agentWins}:${state.stats.userWins}，随时可新开一局）`
        : '消消井字棋（空棋盘，随时可开局）';
    },

    onAction(op, payload = {}) {
      if (op === 'nudge') {
        const state = loadGame(file);
        const key = busBridge?.pickTarget?.() ?? '';
        if (!key || typeof busBridge?.askOnce !== 'function') {
          return { ok: false, error: '找不到私聊目标或桥未就绪' };
        }
        let prompt = '';
        if (state.status === 'playing' && state.turn === 'agent') {
          state.notifiedTurn = true;
          saveGame(file, state);
          prompt = `${who().userCall}刚在桌角「消消井字棋」落了子，点了一下「喊她下棋」催你走一步！\n${formatBoardForModel(state)}\n请调 tic_tac_toe(action="move", pos=..., comment="...") 落子，顺便可以调 send 跟他放句狠话或贫两句。`;
        } else {
          prompt = `${who().userCall}在桌角「消消井字棋」点了「喊她下棋」，想拉你新开一局！\n当前空棋盘（1~9 都可以下，总战绩：你 ${state.stats.agentWins} 胜 / ${who().userCall} ${state.stats.userWins} 胜）。\n可以调 tic_tac_toe(action="new", pos=..., comment="...") 直接抢先手，顺便调 send 喊他接招。`;
        }
        // 用户手动点「喊她下棋」显式绕过每小时 2 次自主配额，支持连续爽快对弈
        const asked = busBridge.askOnce({ key, tag: 'toy-ttt', prompt, bypassQuota: true });
        if (!asked?.ok) {
          const reasonMap = { busy: '她这会儿正在回上一条消息，等几秒再喊吧', 'nobody-to-talk-to': '还没聊过天，先在聊天框发一句吧' };
          return { ok: false, error: reasonMap[asked?.reason] ?? `暂时喊不到她（${asked?.reason ?? 'unknown'}）` };
        }
        log(`[toys:vanish-ttt] 用户点击「喊她下棋」，已触发唤醒 ${key}`);
        return { ok: true, message: '已经喊她来看棋盘啦，等她几秒落子~' };
      }

      const act = String(payload.action ?? 'move').trim().toLowerCase();
      if (act === 'new') {
        const pos = payload.pos !== undefined && payload.pos !== null ? Number(payload.pos) : null;
        if (pos !== null) {
          resetGame(file, { firstTurn: 'agent' });
          const res = playMove(file, { by: 'agent', pos, comment: payload.comment });
          if (!res.ok) return res;
          log(`[toys:vanish-ttt] 月白新开一局并先手落 ${pos}`);
          return {
            ok: true,
            state: res.state,
            message: `新开一局消消井字棋，你抢先落在了 ${pos} 号位！\n${formatBoardForModel(res.state)}`,
          };
        }
        const st = resetGame(file, { firstTurn: 'user' });
        return { ok: true, state: viewOf(st), message: '新棋盘摆好啦，让老大先手落第一步。' };
      }

      const res = playMove(file, { by: 'agent', pos: payload.pos, comment: payload.comment });
      if (!res.ok) return res;
      const s = res.state;
      log(`[toys:vanish-ttt] 月白落子 ${payload.pos}${res.vanished ? `（消 ${res.vanished}）` : ''}${res.winLine ? '（月白胜！）' : ''}`);
      if (res.winLine) {
        return {
          ok: true,
          state: s,
          message: `你落在了 ${payload.pos} 号位${res.vanished ? `（消掉了最早的 ${res.vanished}）` : ''}——三连成线 [${res.winLine.join('-')}]，这局你赢啦！（总战绩：你 ${s.stats.agentWins} 胜 / 老大 ${s.stats.userWins} 胜）`,
        };
      }
      return {
        ok: true,
        state: s,
        message: `落子成功：你下在了 ${payload.pos} 号位${res.vanished ? `（同时消掉了你最早的 ${res.vanished} 号位）` : ''}，现在轮到老大啦。\n${formatBoardForModel(s)}`,
      };
    },
  };
}
