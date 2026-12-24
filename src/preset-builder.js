// 把「角色卡 + 运行契约」拼成 dsh 的 preset。
//
// 角色卡是 roles/ 目录里的任意一份 .md，选哪张由 state/persona.json 记着
// （人格面板上点保存就写在这里）；契约默认读 roles/contract.txt，干净 clone 没有私人 roles/ 时
// 自动退回仓库自带的 examples/roles/contract.txt 与 examples/roles/group.txt。
//
//   node tools/build-preset.mjs            → 正式版（角色卡 + 契约）
//   node tools/build-preset.mjs --test     → 测试版（末尾多一句「别调工具」）
//   node tools/build-preset.mjs --card=roles/x.md --preset=room-abc-m1 --agent=m1 --group --name=群昵称
//
// 产出：C:\Users\<me>\.dsh\plugins\yuebai-presets\presets\<presetId>.patch.yml
// 注意 dsh 只在启动时扫描 presets 目录，新建 preset 后必须重启 dsh 才生效。
// 本模块在 src/ 下，随 selfsync 自动同步进运行副本；桥与控制台直接 import。
// 命令行入口是 tools/build-preset.mjs（薄壳调用 cliMain，导入本模块本身不执行构建）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const SCRIPT_PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const CARD_RE = /^roles\/[^/\\]+\.md$/i;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** 向上最多找 4 层，定位某个相对文件/目录（兼容从源码根或 dist/yuebai-chat 运行）。 */
function findUp(startDir, rel) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 4; i += 1) {
    const hit = path.join(dir, rel);
    if (fs.existsSync(hit)) return hit;
    const up = path.resolve(dir, '..');
    if (up === dir) break;
    dir = up;
  }
  return null;
}

function readText(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
  return raw.replace(/\s+$/, '');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 从角色卡裁出纯人格切片（去掉心声、对白示例、发送规范），供手账等后台副会话复用单一来源。 */
export function slicePersonaCore(mdText) {
  const parts = String(mdText ?? '').split(/\n(?=##\s+)/);
  const kept = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i].trim();
    if (!seg) continue;
    if (i === 0) {
      kept.push(seg);
      continue;
    }
    const head = seg.split('\n')[0];
    if (/心声|对白|示范|发送规范|工具|契约/.test(head)) continue;
    kept.push(seg);
  }
  return kept.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** YAML 块标量的每一行都要缩进；空行保持空行。 */
function block(text, indent) {
  return text
    .split('\n')
    .map((line) => (line.trim() === '' ? '' : indent + line))
    .join('\n');
}

const yamlStr = (value) => JSON.stringify(String(value ?? ''));

function firstRoleCard(rolesRoot) {
  try {
    const first = fs.readdirSync(rolesRoot)
      .filter((n) => n.toLowerCase().endsWith('.md'))
      .sort((a, b) => a.localeCompare(b, 'zh'))[0];
    if (first) return `roles/${first}`;
  } catch { /* ignore */ }
  return '';
}

function pickCardRel(projectRoot, rolesRoot) {
  try {
    const rel = readJson(path.join(projectRoot, 'state', 'persona.json'))?.card;
    if (typeof rel === 'string' && CARD_RE.test(rel)) return rel;
  } catch { /* 没选过就挑 roles/ 下第一张 .md */ }
  const picked = firstRoleCard(rolesRoot);
  if (picked) return picked;
  throw new Error(`roles/ 下还没有任何 .md 角色卡（查找目录：${rolesRoot}）`);
}

function configPresetId(projectRoot) {
  return readJson(path.join(projectRoot, 'config.json'))?.agents?.dsh?.agentPreset || 'yuebai-chat';
}

function agentOfPreset(projectRoot, presetId) {
  const cfg = readJson(path.join(projectRoot, 'config.json')) ?? {};
  for (const room of Object.values(cfg.rooms ?? {})) {
    for (const m of room?.members ?? []) {
      if (m?.preset === presetId && typeof m.agent === 'string' && m.agent.trim()) return m.agent.trim();
    }
  }
  return null;
}

/**
 * 构建一份 preset patch 文件并登记到 yuebai-presets bundle。
 * @returns {{presetId:string, patchFile:string, packageFile:string, cardFile:string, agentId:string|null, group:boolean}}
 */
export function buildPreset(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot ?? SCRIPT_PROJECT_ROOT);
  const isFriendShell = opts.friendShell === true;
  const isGroup = opts.group === true;
  const isTest = opts.test === true;

  const presetId = String(opts.preset ?? opts.presetId ?? (isFriendShell ? 'friend-shell' : configPresetId(projectRoot))).trim();
  if (!SAFE_ID_RE.test(presetId)) throw new Error(`preset id 只能是字母/数字开头 + 字母数字-_：${presetId}`);

  const agentRaw = isFriendShell ? 'friend-shell' : (opts.agent ?? opts.agentId ?? agentOfPreset(projectRoot, presetId));
  const agentId = agentRaw ? String(agentRaw).trim() : null;
  if (agentId && !SAFE_ID_RE.test(agentId)) throw new Error(`agent id 不合法：${agentId}`);

  const rolesRoot = findUp(projectRoot, 'roles') ?? path.join(projectRoot, 'roles');
  let cardAbs;
  let cardRelLabel;
  if (isFriendShell) {
    cardAbs = '';
    cardRelLabel = 'friend-shell';
  } else {
    const cardRel = String(opts.card ?? opts.cardRel ?? pickCardRel(projectRoot, rolesRoot)).replace(/\\/g, '/');
    if (!CARD_RE.test(cardRel)) throw new Error(`角色卡路径必须是 roles/<文件名>.md：${cardRel}`);
    cardRelLabel = cardRel;
    const baseName = path.basename(cardRel);
    cardAbs = path.join(rolesRoot, baseName);
    if (!fs.existsSync(cardAbs) && fs.existsSync(path.join(projectRoot, cardRel))) {
      cardAbs = path.join(projectRoot, cardRel);
    }
    if (!fs.existsSync(cardAbs)) throw new Error(`找不到角色卡：${cardRel}（查找目录：${rolesRoot}）`);
  }

  const contractFile = opts.contractFile
    ?? (isFriendShell
      ? (fs.existsSync(path.join(rolesRoot, 'friend-contract.txt'))
        ? path.join(rolesRoot, 'friend-contract.txt')
        : findUp(projectRoot, path.join('examples', 'roles', 'friend-contract.txt')))
      : (fs.existsSync(path.join(rolesRoot, 'contract.txt'))
        ? path.join(rolesRoot, 'contract.txt')
        : findUp(projectRoot, path.join('examples', 'roles', 'contract.txt'))));
  if (!contractFile || !fs.existsSync(contractFile)) {
    throw new Error(`找不到运行契约 contract.txt（roles/ 或 examples/roles/ 下都没有）`);
  }

  let group = '';
  if (isGroup) {
    const groupFile = opts.groupFile
      ?? (fs.existsSync(path.join(rolesRoot, 'group.txt'))
        ? path.join(rolesRoot, 'group.txt')
        : findUp(projectRoot, path.join('examples', 'roles', 'group.txt')));
    if (!groupFile || !fs.existsSync(groupFile)) {
      throw new Error('要 --group 但读不到群聊契约 group.txt（roles/group.txt 或 examples/roles/group.txt）');
    }
    group = readText(groupFile);
    if (!group) throw new Error('群聊契约 group.txt 是空的，群聊 preset 不能没有群聊规则');
  }

  const role = isFriendShell ? '' : (opts.cardTextOverride != null ? String(opts.cardTextOverride).replace(/\r\n/g, '\n').trim() : readText(cardAbs));
  const contract = readText(contractFile);
  const cardName = isFriendShell ? '好友通用模板' : path.basename(cardAbs, path.extname(cardAbs));

  const defaultRestrict = isFriendShell
    ? 'yuebai-restrict-friend.mjs'
    : (presetId === 'yuebai-chat' ? 'yuebai-restrict-douyin.mjs' : 'yuebai-restrict.mjs');
  const restrictMjs = String(opts.restrict ?? defaultRestrict);
  if (!/^[A-Za-z0-9._-]+\.mjs$/.test(restrictMjs)) throw new Error(`--restrict 文件名不合法：${restrictMjs}`);
  const restrictId = restrictMjs.replace(/\.mjs$/, '');

  const testTail = isTest
    ? '\n\n（这一轮你只是在试聊，不用调用任何工具，想说的话直接写在正文里。）'
    : '';
  const displayName = isFriendShell
    ? (opts.name || '好友通用模板（免重启）')
    : isTest
      ? `${cardName}（试聊）`
      : (opts.name || (isGroup ? `${cardName}（群聊）` : `${cardName}（私聊）`));

  const segments = isFriendShell ? [contract] : [role, `${contract}${testTail}`];
  if (group) segments.push(group);
  const prefix = segments.filter(Boolean).join('\n\n---\n\n');

  const IND = ' '.repeat(16);
  // MCP 运行时：优先 dist 里的 node.exe，干净源码 clone 没有 dist/runtime 时退回当前 node.exe。
  const distLayout = path.join(projectRoot, 'dist', 'yuebai-chat');
  const distLayoutNode = path.join(distLayout, 'runtime', 'node.exe');
  const runRoot = fs.existsSync(distLayoutNode) ? distLayout : projectRoot;
  const localNode = path.join(runRoot, 'runtime', 'node.exe');
  const nodeBin = (fs.existsSync(localNode) ? localNode : process.execPath).replace(/\\/g, '/');
  let mcpScript = path.join(runRoot, 'src', 'mcp', 'server.js');
  if (!fs.existsSync(mcpScript)) mcpScript = path.join(SCRIPT_PROJECT_ROOT, 'src', 'mcp', 'server.js');
  const mcpScriptAbs = mcpScript.replace(/\\/g, '/');

  const bundleDir = opts.bundleDir
    ? path.resolve(opts.bundleDir)
    : path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets');
  const outDir = path.join(bundleDir, 'presets');
  const outFile = path.join(outDir, `${presetId}.patch.yml`);
  const pkgFile = path.join(bundleDir, 'package.json');

  const doc = `# 由 tools/build-preset.mjs 生成，不要手改。
# 改角色请改 ${cardRelLabel} 与 contract.txt，然后重新跑构建。
#
# ${isTest ? '测试版：末尾多一句「别调工具」，用来单独验人格。' : '正式版：走 send 工具。'}
- insert:
    - id: preset-${presetId}
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ${presetId}
        name: ${yamlStr(displayName)}
        description: ${yamlStr(isTest ? '角色卡试聊版，测完不再启用。' : `${displayName} 单源人格 preset（${presetId}），由 build-preset.mjs 生成。`)}
        order: ${isTest ? 99 : 89}
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: |-
${block(prefix, IND)}
          - id: ${restrictId}
            name: yuebai-presets/${restrictMjs}
          - id: mcp-yuebai-chat
            name: '@deepseek-ai/dsh-mcp-client'
            config:
              serverName: yuebai-chat
              transport: stdio
              command: ${yamlStr(nodeBin)}
              args:
                - ${yamlStr(mcpScriptAbs)}${agentId ? `\n                - ${yamlStr(`--agent=${agentId}`)}` : ''}
              toolCallTimeoutMs: 60000
`;

  // 确保 bundle 目录存在；首次在干净机器上构建时自动补齐 bundle 骨架与守卫脚本。
  fs.mkdirSync(outDir, { recursive: true });
  const dshPluginDir = findUp(SCRIPT_PROJECT_ROOT, path.join('dsh-plugin', 'package.json'))
    ? path.dirname(findUp(SCRIPT_PROJECT_ROOT, path.join('dsh-plugin', 'package.json')))
    : null;
  if (!fs.existsSync(pkgFile)) {
    writeJsonAtomic(pkgFile, {
      name: 'yuebai-presets',
      version: '0.2.0-r4',
      description: '月白chat 的 DSH agent preset bundle',
      type: 'module',
      license: 'MIT',
      dsh: { bundle: { patch: [] } },
    });
  }
  if (dshPluginDir && fs.existsSync(dshPluginDir)) {
    for (const entry of fs.readdirSync(dshPluginDir)) {
      if (!entry.endsWith('.mjs')) continue;
      const dest = path.join(bundleDir, entry);
      if (!fs.existsSync(dest)) fs.copyFileSync(path.join(dshPluginDir, entry), dest);
    }
  }
  const restrictDest = path.join(bundleDir, restrictMjs);
  if (!fs.existsSync(restrictDest)) {
    throw new Error(`找不到工具守卫脚本 ${restrictMjs}（${bundleDir} 与仓库 dsh-plugin/ 都没有）`);
  }

  fs.writeFileSync(outFile, doc, 'utf8');

  // 私聊正式版顺手导出纯人格切片
  if (!isFriendShell && !isGroup && !isTest) {
    const core = slicePersonaCore(role);
    if (core) {
      for (const f of new Set([path.join(projectRoot, 'state', 'persona-core.txt'), path.join(runRoot, 'state', 'persona-core.txt')])) {
        try {
          fs.mkdirSync(path.dirname(f), { recursive: true });
          fs.writeFileSync(f, `${core}\n`, 'utf8');
        } catch { /* 切片只是副产物，失败不影响 preset */ }
      }
    }
  }

  const pkg = readJson(pkgFile) ?? {};
  const list = Array.isArray(pkg?.dsh?.bundle?.patch) ? pkg.dsh.bundle.patch : [];
  const rel = `./presets/${presetId}.patch.yml`;
  if (!list.includes(rel)) {
    if (!pkg.dsh) pkg.dsh = {};
    if (!pkg.dsh.bundle) pkg.dsh.bundle = {};
    pkg.dsh.bundle.patch = [...list, rel];
    writeJsonAtomic(pkgFile, pkg);
  }

  if (!opts.quiet) {
    console.log(`[build-preset] ${isTest ? '测试版' : '正式版'}${isGroup ? '·群聊版' : ''} → ${outFile}`);
    console.log(`[build-preset] preset id=${presetId}，身份 ${agentId ? `--agent=${agentId}` : '（无，纯私聊卡）'}，守卫 ${restrictMjs}`);
    console.log('[build-preset] 让 dsh 读到它需要重启 dsh。');
  }
  return { presetId, patchFile: outFile, packageFile: pkgFile, cardFile: cardRelLabel, agentId, group: isGroup };
}

export async function cliMain() {
  const argv = process.argv.slice(2);
  const argOf = (name) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3).trim() || null : null;
  };
  const cardArg = argOf('card');
  if (cardArg && !CARD_RE.test(cardArg)) {
    console.error(`[build-preset] --card 只认 roles/ 下的 .md，收到：${cardArg}`);
    process.exit(1);
  }
  try {
    buildPreset({
      card: cardArg ?? undefined,
      preset: argOf('preset') ?? undefined,
      agent: argOf('agent') ?? undefined,
      name: argOf('name') ?? undefined,
      restrict: argOf('restrict') ?? undefined,
      group: argv.includes('--group'),
      test: argv.includes('--test'),
      friendShell: argv.includes('--friend-shell'),
    });
  } catch (error) {
    console.error(`[build-preset] 构建失败：${error?.message ?? error}`);
    process.exit(1);
  }
}

