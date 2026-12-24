// 当前主角色元数据单一来源（src/persona-meta.js）。
//
// 为什么独立这一小层：
//   - 以前各插件（手账、桌角玩具、剪报、快搜）各自写死角色名与用户称呼；
//   - 开源后别人创建自己的第一个角色时，全站只需从 state/persona.json 读一次，
//     即可让手账、零食罐、涂鸦、消消棋、剪报、搜索全部自动切换为新角色名与称呼，零串戏。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const STATE_REL = path.join('state', 'persona.json');
const AVATAR_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function readJsonQuiet(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 向上找包含 roles/ 的项目根目录（兼容 dist/yuebai-chat 运行副本；全新安装无 roles/ 时退回自身）。 */
export function resolveProjectRoot(root) {
  const start = path.resolve(String(root || process.cwd()));
  let dir = start;
  for (let i = 0; i < 4; i += 1) {
    if (fs.existsSync(path.join(dir, 'roles'))) return dir;
    const up = path.resolve(dir, '..');
    if (up === dir) break;
    dir = up;
  }
  return start;
}

function inferNameFromCard(cardRel) {
  const base = path.basename(String(cardRel ?? ''), path.extname(String(cardRel ?? ''))).trim();
  if (!base) return '';
  return base.replace(/[\s_-]*私聊$/, '').trim() || base;
}

/**
 * 读取当前主角色元数据（只读，绝不抛错）。
 * 优先级：当前 root/state/persona.json → 项目源码根 state/persona.json → 温和兜底。
 */
export function readPersonaMeta(root) {
  const curRoot = path.resolve(String(root || process.cwd()));
  const projRoot = resolveProjectRoot(curRoot);
  const localData = readJsonQuiet(path.join(curRoot, STATE_REL));
  const projData = curRoot !== projRoot ? readJsonQuiet(path.join(projRoot, STATE_REL)) : null;
  const raw = { ...(projData ?? {}), ...(localData ?? {}) };

  const card = typeof raw.card === 'string' && raw.card.trim() ? raw.card.trim() : '';
  const inferred = inferNameFromCard(card);
  const isLegacyYuebai = /大肥鱼|月白/.test(inferred);
  const name = String(raw.name ?? '').trim() || (isLegacyYuebai ? '月白' : (inferred || '伙伴'));
  const userCall = String(raw.userCall ?? '').trim() || (isLegacyYuebai ? '老大' : '你');

  const avatarFile = resolveAvatarFile(curRoot, raw.avatar) || (curRoot !== projRoot ? resolveAvatarFile(projRoot, raw.avatar) : null);
  let avatarUrl = null;
  if (avatarFile) {
    let ver = 0;
    try { ver = Math.floor(fs.statSync(avatarFile).mtimeMs); } catch { /* ignore */ }
    avatarUrl = `/api/persona/avatar${ver ? `?v=${ver}` : ''}`;
  }

  return {
    card,
    name,
    userCall,
    avatar: avatarFile ? path.basename(avatarFile) : null,
    avatarFile,
    avatarUrl,
    onboardedAt: Number(raw.onboardedAt) || 0,
    presetBuiltAt: Number(raw.presetBuiltAt) || 0,
    dshPidsAtBuild: Array.isArray(raw.dshPidsAtBuild) ? raw.dshPidsAtBuild.map(String) : [],
  };
}

/** 合并写入 state/persona.json（若在 dist 运行副本中，同时同步写回源码根保持一致）。 */
export function savePersonaMeta(root, patch = {}) {
  const curRoot = path.resolve(String(root || process.cwd()));
  const projRoot = resolveProjectRoot(curRoot);
  const targets = curRoot === projRoot ? [curRoot] : [curRoot, projRoot];
  let merged = null;

  for (const dir of targets) {
    const file = path.join(dir, STATE_REL);
    const prev = readJsonQuiet(file) ?? {};
    merged = { ...prev, ...patch };
    writeJsonAtomic(file, merged);
  }
  return readPersonaMeta(curRoot);
}

/** 查找已保存的主角色头像绝对路径。 */
export function resolveAvatarFile(root, preferredName = '') {
  const stateDir = path.join(path.resolve(String(root || process.cwd())), 'state');
  const candidates = [];
  if (preferredName && /^[a-z0-9._-]+$/i.test(String(preferredName))) {
    candidates.push(String(preferredName));
  }
  candidates.push('avatar.png', 'avatar.webp', 'avatar.jpg', 'avatar.jpeg', 'avatar.gif');
  for (const name of candidates) {
    const full = path.join(stateDir, name);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export function avatarMimeOf(file) {
  return AVATAR_MIME[path.extname(String(file ?? '')).toLowerCase()] ?? 'application/octet-stream';
}

/** 保存主角色头像（dataURL，限 2MB，仅 png/jpg/webp/gif），并清理旧扩展名文件。 */
export function saveAvatarDataUrl(root, dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl ?? '').trim());
  if (!m) {
    return { ok: false, error: '头像只支持 png / jpg / webp / gif 格式的 base64 图片' };
  }
  const mime = m[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return { ok: false, error: '头像图片内容为空' };
  if (buf.length > 2 * 1024 * 1024) return { ok: false, error: '头像图片不能超过 2MB' };

  const curRoot = path.resolve(String(root || process.cwd()));
  const projRoot = resolveProjectRoot(curRoot);
  const targets = curRoot === projRoot ? [curRoot] : [curRoot, projRoot];
  const filename = `avatar.${ext}`;

  for (const dir of targets) {
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    for (const oldExt of ['png', 'jpg', 'jpeg', 'webp', 'gif']) {
      if (oldExt === ext) continue;
      const oldFile = path.join(stateDir, `avatar.${oldExt}`);
      try { if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile); } catch { /* ignore */ }
    }
    const target = path.join(stateDir, filename);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
  }

  savePersonaMeta(curRoot, { avatar: filename });
  return {
    ok: true,
    filename,
    bytes: buf.length,
    avatarUrl: `/api/persona/avatar?v=${Date.now()}`,
  };
}
