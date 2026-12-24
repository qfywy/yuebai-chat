// 茶水间（单群聊实例）生命周期服务 —— 跑在桥进程内。
//
// 规则（与产品约定一致）：
//   · 茶水间是群聊框架，内部固定只有一间房（roomId = 'main'），初始为空；
//   · 未创建时可在聊天页创建（1–3 位 AI，人格读 roles/*.md，preset 按 A 方案由角色卡 + 群聊契约生成）；
//   · 已存在时不允许再创建，必须先在顶栏齿轮删除原茶水间才能重建；
//   · 删除会清掉：运行期定时器与队列、config.rooms.main、群聊聊天记录（内存+磁盘+SSE）、
//     「昨天这屋」缓存、群成员会话映射与在途轮、本次生成的 room-* preset patch 与 bundle 登记；
//     绝不删除 roles/ 里的角色卡原文件，也不动私聊记录/私聊记忆/非 room- 前缀的 preset。
//
// Beta 约束：
//   · 群聊内默认不挂任何桥侧插件（插件在 manifest 声明 allowInGroup: true 可自愿接入，无需改宿主代码）；
//     当前群聊 preset 的工具守卫只放行 send/sticker_list/sticker_look/rest。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { listRoleCards, resolveRolesRoot, saveNewRoleCard } from './friends.js';
import { buildPreset } from './preset-builder.js';

export const TEA_ROOM_ID = 'main';
export const ROOM_PRESET_PREFIX = 'room-';

const DEFAULT_BUNDLE_DIR = () => path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets');

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

/** 只放行 room- 前缀的群聊生成 preset，绝不误删 yuebai-chat 等私聊 preset。 */
export function safeRoomPresetIds(list) {
  const out = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const id = String(raw ?? '').trim();
    if (id.startsWith(ROOM_PRESET_PREFIX) && /^room-[A-Za-z0-9_-]{1,50}$/.test(id)) out.add(id);
  }
  return [...out];
}

/** 纯文件侧快照：桥进程状态与控制台离线兜底共用，保证离线时页面也能正确显示空态/成员。 */
export function buildTeaRoomSnapshot({ root, configPath = path.join(root, 'config.json'), runtimeStats = null, bridgeOnline = true, bundleDir = DEFAULT_BUNDLE_DIR() }) {
  const diskCfg = readJson(configPath, {}) ?? {};
  const spec = diskCfg.rooms?.[TEA_ROOM_ID] ?? null;
  const hasMembers = Array.isArray(spec?.members) && spec.members.length > 0;
  const room = hasMembers
    ? {
      id: TEA_ROOM_ID,
      name: String(spec.name ?? '茶水间'),
      T: spec.T,
      K: spec.K,
      maxChainDepth: spec.maxChainDepth,
      rest: spec.rest,
      presetsBuiltAt: Number(spec.presetsBuiltAt) || 0,
      dshRestartAckAt: Number(spec.dshRestartAckAt) || 0,
      members: spec.members.map((m) => ({
        agent: m.agent,
        label: m.label || m.agent,
        card: m.card || null,
        preset: m.preset || null,
      })),
    }
    : null;
  const presetIds = room ? safeRoomPresetIds(room.members.map((m) => m.preset)) : [];
  const presets = inspectRoomPresets(presetIds, { bundleDir });
  const cards = listRoleCards(root).map((c) => ({
    file: c.file,
    name: c.name,
    chars: c.chars,
    preview: c.preview,
  }));
  return {
    ok: true,
    beta: true,
    bridgeOnline,
    exists: Boolean(room),
    room,
    runtime: runtimeStats,
    presets,
    patchAllReady: presets.length > 0 && presets.every((p) => p.patchExists && p.registered),
    needsDshRestart: Boolean(room && room.presetsBuiltAt > room.dshRestartAckAt),
    cards,
    rolesDir: path.join(resolveRolesRoot(root), 'roles'),
  };
}

export function inspectRoomPresets(presetIds, { bundleDir = DEFAULT_BUNDLE_DIR() } = {}) {
  const pkg = readJson(path.join(bundleDir, 'package.json'), null);
  const patches = Array.isArray(pkg?.dsh?.bundle?.patch) ? pkg.dsh.bundle.patch : [];
  return presetIds.map((id) => {
    const rel = `./presets/${id}.patch.yml`;
    const patchFile = path.join(bundleDir, 'presets', `${id}.patch.yml`);
    return {
      preset: id,
      patchFile,
      patchExists: fs.existsSync(patchFile),
      registered: patches.includes(rel),
    };
  });
}

/** 删除生成的群聊 preset patch 文件与 package.json 中的登记项。 */
export function removeRoomPresetFiles(presetIds, { bundleDir = DEFAULT_BUNDLE_DIR(), log = () => {} } = {}) {
  const ids = safeRoomPresetIds(presetIds);
  if (!ids.length) return [];
  const relSet = new Set(ids.map((id) => `./presets/${id}.patch.yml`));
  const removed = [];
  for (const id of ids) {
    const file = path.join(bundleDir, 'presets', `${id}.patch.yml`);
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        removed.push(id);
      }
    } catch (error) {
      log(`[tea-room] 删除 preset 文件失败 ${file}：${error?.message ?? error}`);
    }
  }
  const pkgFile = path.join(bundleDir, 'package.json');
  const pkg = readJson(pkgFile, null);
  if (pkg?.dsh?.bundle && Array.isArray(pkg.dsh.bundle.patch)) {
    const before = pkg.dsh.bundle.patch.length;
    pkg.dsh.bundle.patch = pkg.dsh.bundle.patch.filter((p) => !relSet.has(p));
    if (pkg.dsh.bundle.patch.length !== before) writeJsonAtomic(pkgFile, pkg);
  }
  return removed;
}

/** 清理 state/wake.json 里的私聊策略计时残影（群聊不走该策略计时）。 */
function cleanWakeState(root, keys) {
  const file = path.join(root, 'state', 'wake.json');
  const data = readJson(file, null);
  if (!data || typeof data !== 'object') return;
  let changed = false;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(data, k)) {
      delete data[k];
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(file, data);
}

/** 适配器不在场时的磁盘兜底清理（正常路径由 adapter.clearRoomHistory 同时清内存+磁盘+广播）。 */
function clearRoomHistoryFileFallback(root, roomId) {
  const file = path.join(root, 'state', 'webchat-history.jsonl');
  if (!fs.existsSync(file)) return;
  try {
    const kept = fs.readFileSync(file, 'utf8').split('\n').filter((line) => {
      if (!line.trim()) return false;
      try { return JSON.parse(line)?.room !== roomId; } catch { return true; }
    });
    fs.writeFileSync(file, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
  } catch { /* 不阻塞后续清理 */ }
}

/** 创建参数收敛 + 校验：1–3 人、角色卡必须真在 roles/*.md、卡与昵称都不重复。 */
export function validateRoomCreateInput(root, input = {}) {
  const cards = listRoleCards(root);
  const byFile = new Map(cards.map((c) => [c.file, c]));
  const rawMembers = Array.isArray(input?.members) ? input.members : [];
  if (rawMembers.length < 1 || rawMembers.length > 3) {
    throw httpError(400, `群成员人数需在 1–3 位之间（当前选了 ${rawMembers.length} 位）`);
  }

  const seenCards = new Set();
  const seenLabels = new Set();
  const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  const name = cleanName(input?.name) || '茶水间';
  const members = [];

  for (let i = 0; i < rawMembers.length; i += 1) {
    const item = rawMembers[i] ?? {};
    const cardRel = String(item.card ?? '').replace(/\\/g, '/').trim();
    if (!/^roles\/[^/\\]+\.md$/i.test(cardRel)) {
      throw httpError(400, `第 ${i + 1} 位成员的角色卡路径不合法（必须是 roles/<文件名>.md）`);
    }
    const found = byFile.get(cardRel);
    if (!found) throw httpError(404, `找不到角色卡：${cardRel}（请先放进 roles/ 目录后刷新）`);
    if (seenCards.has(cardRel)) {
      throw httpError(400, `同一张角色卡不能选两次：${cardRel}`);
    }
    seenCards.add(cardRel);
    const label = cleanName(item.label) || found.name;
    if (!label) throw httpError(400, `第 ${i + 1} 位成员的群昵称不能为空`);
    const labelKey = label.toLowerCase();
    if (seenLabels.has(labelKey)) {
      throw httpError(400, `群昵称不能重复：「${label}」（群里靠昵称区分是谁在说话）`);
    }
    seenLabels.add(labelKey);
    members.push({ agent: `m${i + 1}`, label, card: cardRel });
  }
  return { name, members };
}

export function defaultRoomSpec(validated, presetIds, now = Date.now()) {
  return {
    name: validated.name,
    beta: true,
    T: 18_000,
    K: 2,
    alpha: 1,
    limitChain: false,
    maxChainDepth: 8,
    chainCooldownMs: 60_000,
    maxMessagesPerDay: 60,
    maxTurnsPerDay: 150,
    contextMaxLines: 60,
    minGapMs: 3_000,
    rest: {
      enabled: true,
      minMinutes: 5,
      maxMinutes: 240,
      defaultMinutes: 30,
      bufferMax: 10,
      keepAllAwake: true,
    },
    recap: { enabled: true, digest: false, lines: 10, chars: 50 },
    presetsBuiltAt: now,
    dshRestartAckAt: 0,
    members: validated.members.map((m, i) => ({
      agent: m.agent,
      label: m.label,
      card: m.card,
      preset: presetIds[i],
    })),
  };
}

export function createTeaRoomService(deps = {}) {
  const {
    root,
    configPath = path.join(root, 'config.json'),
    cfg = null,
    platform = 'webchat',
    rooms,
    bus,
    agent,
    adapter,
    log = (...a) => console.log(...a),
    bundleDir = DEFAULT_BUNDLE_DIR(),
  } = deps;

  // 串行化创建/删除，防双击或两个窗口并发同时建/删。
  let lock = Promise.resolve();
  function serial(fn) {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  const groupKeyOf = (agentId) => `${platform}:group:${TEA_ROOM_ID}.${agentId}`;

  function status() {
    return buildTeaRoomSnapshot({
      root,
      configPath,
      runtimeStats: (rooms?.stats?.() ?? []).find((s) => s.id === TEA_ROOM_ID) ?? null,
      bridgeOnline: true,
      bundleDir,
    });
  }

  async function createRoom(input = {}) {
    return serial(async () => {
      const diskCfg = readJson(configPath, null);
      if (!diskCfg || typeof diskCfg !== 'object') throw httpError(500, '读不到 config.json');
      const existingSpec = diskCfg.rooms?.[TEA_ROOM_ID];
      if (existingSpec || rooms?.rooms?.has?.(TEA_ROOM_ID)) {
        throw httpError(409, '茶水间已经创建过了：只能删除原来的茶水间后才能重新创建', 'ROOM_EXISTS');
      }

      const validated = validateRoomCreateInput(root, input);
      const token = crypto.randomBytes(3).toString('hex');
      const presetIds = validated.members.map((m, i) => `${ROOM_PRESET_PREFIX}${token}-m${i + 1}`);

      // 先构建 preset 文件并登记到 bundle；中途失败回滚已生成的 patch，不留半截产物。
      const built = [];
      try {
        for (let i = 0; i < validated.members.length; i += 1) {
          const m = validated.members[i];
          built.push(buildPreset({
            projectRoot: root,
            card: m.card,
            preset: presetIds[i],
            agent: m.agent,
            group: true,
            name: m.label,
            bundleDir,
            quiet: true,
          }));
        }
      } catch (error) {
        removeRoomPresetFiles(built.map((b) => b.presetId), { bundleDir, log });
        throw httpError(500, `生成群聊 preset 失败：${error?.message ?? error}`);
      }

      const roomSpec = defaultRoomSpec(validated, presetIds);
      const nextRooms = { ...(diskCfg.rooms && typeof diskCfg.rooms === 'object' ? diskCfg.rooms : {}), [TEA_ROOM_ID]: roomSpec };
      diskCfg.rooms = nextRooms;

      try {
        writeJsonAtomic(configPath, diskCfg);
      } catch (error) {
        removeRoomPresetFiles(presetIds, { bundleDir, log });
        throw httpError(500, `写入 config.json 失败：${error?.message ?? error}`);
      }
      if (cfg && typeof cfg === 'object') cfg.rooms = nextRooms;

      // 清掉同会话键可能残留的旧映射，再热装配新房间（不用重启桥）。
      for (const m of roomSpec.members) {
        const key = groupKeyOf(m.agent);
        agent?.reset?.(key);
        bus?.forgetConversation?.(key);
      }
      rooms?.upsertRoom?.(TEA_ROOM_ID, roomSpec);
      log(`[tea-room] 已创建茶水间（${roomSpec.members.map((m) => `${m.label}←${m.card}`).join('，')}），preset ${presetIds.join(', ')}`);

      return {
        ok: true,
        created: true,
        needsDshRestart: true,
        presets: presetIds,
        message: '茶水间已创建并热加载。由于 DSH 只在启动时扫描 preset，首次发言前请重启一次 DSH。',
        status: status(),
      };
    });
  }

  async function deleteRoom(input = {}) {
    return serial(async () => {
      if (input?.confirm !== true) throw httpError(400, '删除茶水间需要 confirm: true');
      const diskCfg = readJson(configPath, null) ?? {};
      const spec = diskCfg.rooms?.[TEA_ROOM_ID] ?? null;
      const runtimeRoom = rooms?.rooms?.get?.(TEA_ROOM_ID) ?? null;
      const hadAnything = Boolean(spec || runtimeRoom);

      const agentIds = new Set();
      for (const m of spec?.members ?? []) if (m?.agent) agentIds.add(String(m.agent));
      for (const m of runtimeRoom?.members ?? []) if (m?.agent) agentIds.add(String(m.agent));
      const agentList = [...agentIds];
      const groupKeys = agentList.map(groupKeyOf);

      // 1) 先停房间定时器、标记前成员 agent 作废，挡住迟到 send / rest。
      rooms?.removeRoom?.(TEA_ROOM_ID);

      // 2) 作废在途轮、清 bus 收件缓存与 DSH 会话映射、清 wake 计时。
      for (const key of groupKeys) {
        bus?.forgetConversation?.(key);
        agent?.reset?.(key);
      }
      cleanWakeState(root, groupKeys);

      // 3) 聊天历史（内存 + 磁盘 + SSE 广播）与「昨天这屋」缓存。
      let removedHistory = 0;
      if (typeof adapter?.clearRoomHistory === 'function') {
        removedHistory = await adapter.clearRoomHistory(TEA_ROOM_ID);
      } else {
        clearRoomHistoryFileFallback(root, TEA_ROOM_ID);
      }
      const digestFile = path.join(root, 'state', 'room-digest.json');
      const digestAll = readJson(digestFile, null);
      if (digestAll && typeof digestAll === 'object' && Object.prototype.hasOwnProperty.call(digestAll, TEA_ROOM_ID)) {
        delete digestAll[TEA_ROOM_ID];
        writeJsonAtomic(digestFile, digestAll);
      }

      // 4) 只删本次 room-* preset patch 与 bundle 登记（roles/*.md 原文件不动）。
      const presetCandidates = [
        ...(spec?.members ?? []).map((m) => m?.preset),
        ...(runtimeRoom?.members ?? []).map((m) => m?.preset),
      ];
      const deletedPresets = removeRoomPresetFiles(presetCandidates, { bundleDir, log });

      // 5) 最后写 config.json 去掉 rooms.main；watchConfig 后续触发 syncConfig 也是幂等的。
      const nextRooms = { ...(diskCfg.rooms && typeof diskCfg.rooms === 'object' ? diskCfg.rooms : {}) };
      delete nextRooms[TEA_ROOM_ID];
      diskCfg.rooms = nextRooms;
      writeJsonAtomic(configPath, diskCfg);
      if (cfg && typeof cfg === 'object') cfg.rooms = nextRooms;

      log(`[tea-room] 已删除茶水间（清理 preset ${deletedPresets.join(', ') || '无'}，会话键 ${groupKeys.join(', ') || '无'}）`);
      return {
        ok: true,
        deleted: hadAnything || deletedPresets.length > 0,
        alreadyDeleted: !hadAnything,
        deletedPresets,
        removedHistory,
        rolesKept: true,
        status: status(),
      };
    });
  }

  async function ackRestart() {
    return serial(async () => {
      const diskCfg = readJson(configPath, null);
      if (!diskCfg?.rooms?.[TEA_ROOM_ID]) throw httpError(404, '茶水间尚未创建');
      const spec = { ...diskCfg.rooms[TEA_ROOM_ID], dshRestartAckAt: Date.now() };
      diskCfg.rooms = { ...diskCfg.rooms, [TEA_ROOM_ID]: spec };
      writeJsonAtomic(configPath, diskCfg);
      if (cfg && typeof cfg === 'object') cfg.rooms = diskCfg.rooms;
      return { ok: true, status: status() };
    });
  }

  /** 在聊天页弹窗里顺手新建一张 roles/*.md 卡（复用好友的建卡逻辑，方便没有卡的新用户）。 */
  async function createRoleCard(input = {}) {
    const res = saveNewRoleCard(root, { name: input?.name, text: input?.text, overwrite: input?.overwrite === true });
    if (!res.ok) throw httpError(400, res.error || '保存角色卡失败');
    log(`[tea-room] 新建角色卡 ${res.file}（${res.chars} 字）`);
    return { ok: true, file: res.file, cardName: path.basename(res.file, '.md'), status: status() };
  }

  /** 从仓库 examples/roles/templates/ 复制示例卡到 roles/（已有同名卡不覆盖）。 */
  function importExamples() {
    const startDir = path.resolve(import.meta.dirname, '..');
    let templatesDir = null;
    let dir = startDir;
    for (let i = 0; i < 4; i += 1) {
      const hit = path.join(dir, 'examples', 'roles', 'templates');
      if (fs.existsSync(hit) && fs.statSync(hit).isDirectory()) { templatesDir = hit; break; }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    if (!templatesDir) throw httpError(404, '找不到示例角色卡目录 examples/roles/templates/');
    const targetDir = path.join(resolveRolesRoot(root), 'roles');
    fs.mkdirSync(targetDir, { recursive: true });
    const imported = [];
    for (const f of fs.readdirSync(templatesDir).filter((n) => n.toLowerCase().endsWith('.md'))) {
      const dest = path.join(targetDir, f);
      if (fs.existsSync(dest)) continue;
      fs.copyFileSync(path.join(templatesDir, f), dest);
      imported.push(`roles/${f}`);
    }
    log(`[tea-room] 从示例目录复制角色卡 ${imported.length} 张到 ${targetDir}`);
    return { ok: true, imported, status: status() };
  }

  return {
    status: () => status(),
    create: (input) => createRoom(input),
    delete: (input) => deleteRoom(input),
    ackRestart: () => ackRestart(),
    createRoleCard: (input) => createRoleCard(input),
    importExamples,
  };
}
