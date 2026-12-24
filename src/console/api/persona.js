// 人格面板后端：列出 roles/ 里的角色卡、读写选中的那份、并按选择重建 preset。
//
// 三个必须守住的点：
//   ① 卡只认 roles/ 下的 .md —— 面板不是文件管理器，别让它变成任意读写。
//   ② 每次写之前备份一份，出错能手工回滚。
//   ③ 「选哪张」写到 state/persona.json，构建脚本读同一个文件 —— 面板和 preset
//      不能各说各的，否则看着换了张卡，聊天里还是旧人。
//
// 关于 preset：build-preset.mjs 只有一个产出物 yuebai-chat.patch.yml
// （--test 也写这一个文件，只把 order 从 89 改成 99）。
// 而 config 里 agentPreset 指向哪份，dsh 就只读哪份 —— 两者不是一回事，
// 所以这里分开报：target（重建会写的地方）和 active（dsh 真正在读的地方）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  readPersonaMeta,
  savePersonaMeta,
  saveAvatarDataUrl,
  avatarMimeOf,
} from '../../persona-meta.js';

const execFileAsync = promisify(execFile);

const ROLES_REL = 'roles';
const CONTRACT_REL = 'roles/contract.txt';
const STATE_REL = 'state/persona.json';
const BACKUP_DIR_REL = 'state/persona.bak';
const BACKUP_KEEP = 12;
// config 没写 agentPreset 时的兜底；正常情况下一律读 config，见 handler 里。
const DEFAULT_BUILD_ID = 'yuebai-chat';
const CARD_RE = /^roles\/[^/\\]+\.md$/i;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function readOne(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const stat = fs.statSync(file);
    return {
      exists: true,
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      chars: [...text].length,
      lines: text.split('\n').length,
      mtime: stat.mtime.toISOString(),
    };
  } catch {
    return {
      exists: false, text: '', bytes: 0, chars: 0, lines: 0, mtime: null,
    };
  }
}

function presetInfo(id) {
  const file = path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets', 'presets', `${id}.patch.yml`);
  const info = readOne(file);
  return {
    id,
    file,
    exists: info.exists,
    bytes: info.bytes,
    lines: info.lines,
    mtime: info.mtime,
  };
}

/** 面板和构建脚本共用这一份选择。还没选过时自动取 roles/ 下第一张 .md。 */
// 运行目录是 dist\yuebai-chat 副本，roles/ 与 state/persona.json 放在项目根（上面两层）。
// 副本里没有 roles/ 就往上找，免得面板在副本下变成「一张卡都没有」。
function roleRoot(root) {
  let dir = root;
  for (let i = 0; i < 3; i += 1) {
    if (fs.existsSync(path.join(dir, ROLES_REL))) return dir;
    const up = path.resolve(dir, '..');
    if (up === dir) break;
    dir = up;
  }
  return root;
}

function cardRelOf(root) {
  try {
    const rel = JSON.parse(fs.readFileSync(path.join(root, STATE_REL), 'utf8')).card;
    if (typeof rel === 'string' && CARD_RE.test(rel)) return rel;
  } catch { /* 没选过 */ }
  return listCards(root)[0]?.file ?? '';
}

function saveCardChoice(root, rel) {
  const file = path.join(root, STATE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let prev = {};
  try {
    prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* 没有就用空的 */ }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...prev, card: rel }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** roles/ 里所有 .md 都是候选卡；正文一起带回去，前端切换就不用再请求。 */
function listCards(root) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(root, ROLES_REL));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.toLowerCase().endsWith('.md'))
    .sort((a, b) => a.localeCompare(b, 'zh'))
    .map((n) => {
      const rel = `${ROLES_REL}/${n}`;
      const info = readOne(path.join(root, rel));
      return {
        file: rel,
        name: n.replace(/\.md$/i, ''),
        chars: info.chars,
        bytes: info.bytes,
        mtime: info.mtime,
        text: info.text,
      };
    });
}

/** 原子写：先写 .tmp 再 rename，免得面板上点保存的那一刻读到半截。 */
function writeWithBackup(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  if (fs.existsSync(file)) {
    const dir = path.join(root, BACKUP_DIR_REL);
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(file, path.join(dir, `${path.basename(file)}.${stamp}.bak`));

    // 只留最近 N 份：这是回滚用的，不是归档。
    const olds = fs.readdirSync(dir)
      .filter((n) => n.startsWith(`${path.basename(file)}.`) && n.endsWith('.bak'))
      .sort();
    while (olds.length > BACKUP_KEEP) {
      const victim = olds.shift();
      try {
        fs.unlinkSync(path.join(dir, victim));
      } catch { /* 删不掉不影响写 */ }
    }
  }

  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
  return readOne(file);
}

export default {
  id: 'persona',
  routes: [
    {
      method: 'GET',
      path: '/api/persona',
      handler({ root, config }) {
        const r = roleRoot(root);
        const cardRel = cardRelOf(r);
        const card = cardRel ? readOne(path.join(r, cardRel)) : readOne('');
        const contract = readOne(path.join(r, CONTRACT_REL));

        // 构建写入哪份、dsh 读哪份，都来自 config 的 agents.dsh.agentPreset —— 单一来源。
        const cfg = config?.() ?? {};
        const buildId = (typeof cfg?.agents?.dsh?.agentPreset === 'string'
          && cfg.agents.dsh.agentPreset.trim()) || DEFAULT_BUILD_ID;
        const target = presetInfo(buildId);
        const active = presetInfo(buildId);
        const activeId = buildId;

        // 源文件比构建产物新 → 界面上说「还没重建」。字改在 md 里、preset 没跟上的
        // 那种情况最难发现：看着改了，聊天时一点变化都没有。
        const newestSrc = Math.max(
          Date.parse(card.mtime ?? '') || 0,
          Date.parse(contract.mtime ?? '') || 0,
        );
        const targetAt = Date.parse(target.mtime ?? '') || 0;

        return {
          card: { file: cardRel, ...card },
          cards: listCards(r),
          meta: readPersonaMeta(root),
          contract: { file: path.join(r, CONTRACT_REL), ...contract },
          target,
          active,
          stale: target.exists ? newestSrc > targetAt : true,
          mismatch: activeId !== buildId,
        };
      },
    },

    {
      method: 'PUT',
      path: '/api/persona',
      handler({ root, body, log }) {
        const r = roleRoot(root);
        if (!body || typeof body !== 'object') throw httpError(400, 'body 必须是 JSON 对象');

        const cardFile = typeof body.cardFile === 'string' ? body.cardFile : null;
        if (cardFile !== null) {
          if (!CARD_RE.test(cardFile)) throw httpError(400, 'cardFile 必须是 roles/ 下的 .md');
          if (!fs.existsSync(path.join(r, cardFile))) throw httpError(404, `没有这张卡：${cardFile}`);
        }

        const cardText = typeof body.card === 'string' ? body.card : null;
        const contractText = typeof body.contract === 'string' ? body.contract : null;
        if (cardFile === null && cardText === null && contractText === null) {
          throw httpError(400, 'cardFile / card / contract 至少要给一个');
        }
        if (cardText !== null && !cardText.trim()) throw httpError(400, '角色卡不能是空的');
        if (contractText !== null && !contractText.trim()) throw httpError(400, '契约不能是空的');

        const targetRel = cardFile ?? cardRelOf(r);
        if (cardText !== null && !targetRel) throw httpError(400, 'roles/ 下还没有角色卡，请先创建一张角色卡');
        const saved = {};
        if (cardText !== null) saved.card = writeWithBackup(r, targetRel, cardText);
        if (contractText !== null) saved.contract = writeWithBackup(r, CONTRACT_REL, contractText);
        if (cardFile !== null) saveCardChoice(r, cardFile);
        const metaPatch = {};
        if (typeof body.name === 'string' && body.name.trim()) metaPatch.name = body.name.trim().slice(0, 24);
        if (typeof body.userCall === 'string' && body.userCall.trim()) metaPatch.userCall = body.userCall.trim().slice(0, 20);
        if (Object.keys(metaPatch).length) savePersonaMeta(root, metaPatch);

        log?.(`[console] 人格已写入（卡 ${targetRel}，备份在 state/persona.bak）`);
        return {
          ok: true,
          card: targetRel,
          saved,
          note: `已写盘（当前卡：${targetRel}）。要让 dsh 读到，先点「重建 preset」，再重启 dsh。`,
        };
      },
    },

    {
      method: 'POST',
      path: '/api/persona/rebuild',
      async handler({ root, body, log }) {
        const r = roleRoot(root);
        const script = path.join(r, 'tools', 'build-preset.mjs');
        if (!fs.existsSync(script)) throw httpError(500, `找不到构建脚本：${script}`);

        const test = body?.test === true;
        let stdout = '';
        let stderr = '';
        try {
          const out = await execFileAsync(
            process.execPath,
            test ? [script, '--test'] : [script],
            { cwd: r, timeout: 30_000, windowsHide: true },
          );
          stdout = out.stdout ?? '';
          stderr = out.stderr ?? '';
        } catch (error) {
          throw httpError(500, `重建失败：${(error.stderr || error.message || '').trim().slice(0, 800)}`);
        }

        log?.(`[console] 已重建 preset（${test ? '测试版' : '正式版'}）`);
        return {
          ok: true,
          mode: test ? 'test' : 'official',
          card: cardRelOf(r),
          output: `${stdout}${stderr}`.trim(),
          note: 'preset 已重写。dsh 不会自动重读 —— 重启 dsh 后新人格才生效。',
        };
      },
    },

    {
      method: 'GET',
      path: '/api/persona/avatar',
      handler({ root, res }) {
        const meta = readPersonaMeta(root);
        if (!meta.avatarFile || !fs.existsSync(meta.avatarFile)) {
          throw httpError(404, '尚未上传角色头像');
        }
        const stat = fs.statSync(meta.avatarFile);
        res.writeHead(200, {
          'content-type': avatarMimeOf(meta.avatarFile),
          'content-length': stat.size,
          'cache-control': 'public, max-age=3600',
        });
        fs.createReadStream(meta.avatarFile).pipe(res);
      },
    },

    {
      method: 'POST',
      path: '/api/persona/avatar',
      handler({ root, body, log }) {
        const out = saveAvatarDataUrl(root, body?.dataUrl);
        if (!out.ok) throw httpError(400, out.error);
        log?.(`[console] 主角色头像已更新（${out.filename}，${out.bytes}B）`);
        return out;
      },
    },
  ],
};
