// 好友（多角色私聊）通用注册表与能力判定工具（src/friends.js）。
//
// 设计原则：
//   1. 数据全落在 state/friends.json，单文件扁平存储，不侵入月白主会话；
//   2. 好友的会话键统一为 `<platform>:private:friend:<id>`（与月白和群聊天然隔离）；
//   3. 好友可开放的插件能力不写死：直接按插件 manifest.json 的 friendSelectable / friendDefault
//      动态发现，以后新增任何支持多角色隔离的插件，建好友时自动出现勾选项，零改宿主。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const FRIEND_CONV_PREFIX = 'friend:';
export const DEFAULT_FRIEND_PRESET = 'friend-shell';
const CARD_RE = /^roles\/[^/\\]+\.md$/i;
const SAFE_CARD_NAME_RE = /^[^/\\:*?"<>|]{1,60}$/;

function readJsonSafe(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** 从会话键/scope/conversationId 中提取好友 id（如 onebot11:private:friend:f_abc → f_abc）。 */
export function friendIdFromKey(key) {
  const s = String(key ?? '').trim();
  if (!s) return '';
  const m = s.match(/(?:^|:)friend:([a-z0-9_-]+)$/i);
  return m ? m[1] : '';
}

export function isFriendKey(key) {
  return Boolean(friendIdFromKey(key));
}

export function friendConvId(friendId) {
  return `${FRIEND_CONV_PREFIX}${String(friendId).trim()}`;
}

/** 运行副本 dist/yuebai-chat 下没有 roles/，自动往上找源码根。 */
export function resolveRolesRoot(root) {
  let dir = path.resolve(String(root || process.cwd()));
  for (let i = 0; i < 4; i += 1) {
    if (fs.existsSync(path.join(dir, 'roles'))) return dir;
    const up = path.resolve(dir, '..');
    if (up === dir) break;
    dir = up;
  }
  return path.resolve(String(root || process.cwd()));
}

export const friendsFileOf = (root) => path.join(String(root), 'state', 'friends.json');

export function loadFriends(root) {
  const raw = readJsonSafe(friendsFileOf(root));
  const list = Array.isArray(raw?.friends) ? raw.friends : (Array.isArray(raw) ? raw : []);
  return list.filter((f) => f && typeof f === 'object' && f.id);
}

export function saveFriends(root, list) {
  const clean = Array.isArray(list) ? list : [];
  writeJsonAtomic(friendsFileOf(root), { version: 1, friends: clean });
  return clean;
}

export function getFriend(root, friendId) {
  const id = String(friendId ?? '').trim();
  if (!id) return null;
  return loadFriends(root).find((f) => f.id === id) ?? null;
}

export function getFriendByKey(root, key) {
  const id = friendIdFromKey(key);
  return id ? getFriend(root, id) : null;
}

/** 扫描 roles/*.md 返回所有可选角色卡（含预览与正文）。 */
export function listRoleCards(root) {
  const rRoot = resolveRolesRoot(root);
  const dir = path.join(rRoot, 'roles');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.toLowerCase().endsWith('.md'))
    .sort((a, b) => a.localeCompare(b, 'zh'))
    .map((n) => {
      const rel = `roles/${n}`;
      const full = path.join(dir, n);
      try {
        const text = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
        const stat = fs.statSync(full);
        const preview = text
          .split('\n')
          .map((l) => l.replace(/^#+\s*/, '').trim())
          .filter((l) => l && !/^---+$/.test(l))
          .slice(0, 3)
          .join(' ')
          .slice(0, 140);
        return {
          file: rel,
          name: n.replace(/\.md$/i, ''),
          chars: [...text].length,
          mtime: stat.mtime.toISOString(),
          preview,
          text,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** 读取某个好友绑定的 roles/*.md 角色卡原文。 */
export function readFriendCardText(root, friend) {
  const rel = String(friend?.card ?? '').trim();
  if (!CARD_RE.test(rel)) return '';
  const rRoot = resolveRolesRoot(root);
  const full = path.join(rRoot, rel);
  try {
    return fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

/** 在 roles/ 下新建一张角色卡 .md 文件（防路径穿越）。 */
export function saveNewRoleCard(root, { name, text, overwrite = false } = {}) {
  const base = String(name ?? '').trim().replace(/\.md$/i, '');
  if (!base || !SAFE_CARD_NAME_RE.test(base) || base.includes('..')) {
    return { ok: false, error: '角色卡文件名不合法（不能包含路径符号或特殊字符）' };
  }
  const body = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!body) return { ok: false, error: '角色卡内容不能为空' };
  const rRoot = resolveRolesRoot(root);
  const rel = `roles/${base}.md`;
  const full = path.join(rRoot, rel);
  if (!overwrite && fs.existsSync(full)) {
    return { ok: false, error: `roles/${base}.md 已经存在了，换个名字或勾选覆盖` };
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${body}\n`, 'utf8');
  fs.renameSync(tmp, full);
  return { ok: true, file: rel, name: base, chars: [...body].length };
}

/**
 * 动态扫描所有已启用且支持好友勾选的插件（manifest.friendSelectable === true）。
 * 未来新增任何多角色插件，只需在 manifest.json 声明 friendSelectable: true，前端自动出现勾选项。
 */
export function scanFriendCapabilities(root) {
  const pluginsDir = path.join(String(root), 'plugins');
  const stateRaw = readJsonSafe(path.join(String(root), 'state', 'plugins.json')) ?? {};
  const onMap = {};
  for (const [id, v] of Object.entries(stateRaw.enabled ?? stateRaw)) {
    if (id === 'enabled') continue;
    onMap[id] = typeof v === 'object' && v ? v.enabled !== false : v !== false;
  }

  let dirs = [];
  try {
    dirs = fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }

  const out = [];
  for (const d of dirs) {
    const pDir = path.join(pluginsDir, d.name);
    const manifest = readJsonSafe(path.join(pDir, 'manifest.json')) ?? readJsonSafe(path.join(pDir, 'plugin.json'));
    if (!manifest?.id) continue;
    const pid = String(manifest.id);
    const enabled = onMap[pid] === undefined ? manifest.enabled !== false : onMap[pid] === true;
    if (!enabled) continue;
    if (manifest.friendSelectable !== true) continue;
    out.push({
      id: pid,
      name: String(manifest.name ?? pid),
      description: String(manifest.description ?? ''),
      defaultOn: manifest.friendDefault === true,
      allowTools: manifest.allowFriends === true,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 宿主统一准入判断：这个插件是否允许作用于该会话键。
 *   - 群聊会话（含茶水间）：默认全不挂；插件在自己的 manifest/plugin.json 里声明 "allowInGroup": true 即可自愿接入，
 *     宿主不需要知道插件名字，新插件进群发也不需要改这行代码；
 *   - 非好友私聊会话（主私聊）：一律返回 true；
 *   - 好友会话：优先看好友记录的 plugins[pluginId]，未显式配置则看 manifest.friendDefault。
 */
export function isPluginAllowedForKey(root, manifest, key) {
  if (/(?:^|:)group:/.test(String(key ?? ''))) return manifest?.allowInGroup === true;
  if (!isFriendKey(key)) return true;
  const pid = String(manifest?.id ?? '');
  if (!pid) return false;
  // 未声明支持好友的插件默认不对好友开放，防止单人数据（如月白的零食罐/手账）串线
  if (manifest?.friendSelectable !== true) return false;
  const friend = getFriendByKey(root, key);
  if (!friend) return false;
  const explicit = friend.plugins?.[pid];
  if (typeof explicit === 'boolean') return explicit;
  return manifest?.friendDefault === true;
}

export function createFriendRecord(root, {
  name,
  card,
  avatar = '',
  greeting = '',
  preset = DEFAULT_FRIEND_PRESET,
  plugins = null,
  features = null,
  now = Date.now(),
} = {}) {
  const cleanName = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
  if (!cleanName) return { ok: false, error: '好友昵称不能为空' };

  const rel = String(card ?? '').trim();
  if (!CARD_RE.test(rel)) return { ok: false, error: '角色卡路径必须是 roles/<文件名>.md' };
  const rRoot = resolveRolesRoot(root);
  if (!fs.existsSync(path.join(rRoot, rel))) {
    return { ok: false, error: `找不到角色卡：${rel}` };
  }

  // 根据当前系统已启用的可选插件填充默认值，同时保留用户显式传入的任意 pluginId 开关
  const caps = scanFriendCapabilities(root);
  const pluginMap = {};
  for (const c of caps) pluginMap[c.id] = c.defaultOn === true;
  if (plugins && typeof plugins === 'object') {
    for (const [pid, val] of Object.entries(plugins)) {
      if (typeof val === 'boolean') pluginMap[String(pid)] = val;
    }
  }

  const featMap = {
    stickers: features?.stickers !== false,
    ...(features && typeof features === 'object' ? features : {}),
  };

  const friend = {
    id: `f_${crypto.randomBytes(3).toString('hex')}`,
    name: cleanName,
    card: rel,
    avatar: String(avatar ?? '').trim().slice(0, 300),
    greeting: String(greeting ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    preset: String(preset || DEFAULT_FRIEND_PRESET).trim() || DEFAULT_FRIEND_PRESET,
    plugins: pluginMap,
    features: featMap,
    createdAt: now,
    updatedAt: now,
  };

  const list = loadFriends(root);
  list.push(friend);
  saveFriends(root, list);
  return { ok: true, friend };
}

export function updateFriendRecord(root, id, patch = {}, now = Date.now()) {
  const list = loadFriends(root);
  const idx = list.findIndex((f) => f.id === String(id ?? '').trim());
  if (idx < 0) return { ok: false, error: `找不到好友：${id}` };

  const cur = list[idx];
  const next = { ...cur, updatedAt: now };

  if (patch.name !== undefined) {
    const cleanName = String(patch.name).replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!cleanName) return { ok: false, error: '好友昵称不能为空' };
    next.name = cleanName;
  }
  if (patch.card !== undefined) {
    const rel = String(patch.card).trim();
    if (!CARD_RE.test(rel)) return { ok: false, error: '角色卡路径必须是 roles/<文件名>.md' };
    const rRoot = resolveRolesRoot(root);
    if (!fs.existsSync(path.join(rRoot, rel))) return { ok: false, error: `找不到角色卡：${rel}` };
    next.card = rel;
  }
  if (patch.avatar !== undefined) next.avatar = String(patch.avatar ?? '').trim().slice(0, 300);
  if (patch.preset !== undefined) {
    const p = String(patch.preset ?? '').trim();
    if (p) next.preset = p;
  }
  if (patch.plugins && typeof patch.plugins === 'object') {
    const merged = { ...(cur.plugins ?? {}) };
    for (const [k, v] of Object.entries(patch.plugins)) {
      if (typeof v === 'boolean') merged[String(k)] = v;
    }
    next.plugins = merged;
  }
  if (patch.features && typeof patch.features === 'object') {
    next.features = { ...(cur.features ?? {}), ...patch.features };
  }

  list[idx] = next;
  saveFriends(root, list);
  return { ok: true, friend: next };
}

export function deleteFriendRecord(root, id) {
  const list = loadFriends(root);
  const idx = list.findIndex((f) => f.id === String(id ?? '').trim());
  if (idx < 0) return { ok: false, error: `找不到好友：${id}` };
  const [removed] = list.splice(idx, 1);
  saveFriends(root, list);
  return { ok: true, removed };
}
