// 工具白名单总览（所见即所得）：把 config.json 的 tools.disabled、
// 当前 preset 绑定的 DSH 守卫白名单、以及插件工具合在一张只读表里展示。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOLS, disabledTools } from '../../tool-catalog.js';
import { resolveRolesRoot } from '../../friends.js';

function readTextSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function parseGuardInfo(root, presetId) {
  const dshPluginDir = path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets');
  const presetFile = presetId ? path.join(dshPluginDir, 'presets', `${presetId}.patch.yml`) : '';
  const presetYaml = presetFile ? readTextSafe(presetFile) : null;

  let serverName = 'yuebai-chat';
  let guardFile = '';
  if (presetYaml) {
    const sm = presetYaml.match(/serverName:\s*['"]?([a-zA-Z0-9_.-]+)['"]?/);
    if (sm) serverName = sm[1];
    const gm = presetYaml.match(/([a-zA-Z0-9_.-]*restrict[a-zA-Z0-9_.-]*\.mjs)/);
    if (gm) guardFile = gm[1];
  }
  if (!guardFile) {
    guardFile = presetId === 'yuebai-chat' ? 'yuebai-restrict-douyin.mjs' : 'yuebai-restrict.mjs';
  }

  const repoRoot = resolveRolesRoot(root);
  const candidates = [
    path.join(dshPluginDir, guardFile),
    path.join(repoRoot, 'dsh-plugin', guardFile),
  ];
  let guardPath = null;
  let guardText = null;
  for (const p of candidates) {
    const t = readTextSafe(p);
    if (t != null) {
      guardPath = p;
      guardText = t;
      break;
    }
  }

  const allowSet = new Set();
  let prefixAllowed = false;
  if (guardText) {
    const arrMatch = guardText.match(/const\s+ALLOW\s*=\s*\[([\s\S]*?)\];/);
    if (arrMatch) {
      for (const m of arrMatch[1].matchAll(/['"]([^'"]+)['"]/g)) {
        allowSet.add(m[1]);
      }
    }
    if (guardText.includes(`startsWith('mcp__${serverName}__')`) || guardText.includes(`startsWith("mcp__${serverName}__")`)) {
      prefixAllowed = true;
    }
  }

  return {
    presetFileExists: Boolean(presetYaml),
    serverName,
    guardFile,
    guardFound: Boolean(guardPath),
    allowSet,
    prefixAllowed,
  };
}

export default {
  id: 'tools-view',
  routes: [
    {
      method: 'GET',
      path: '/api/tools/overview',
      handler({ root, config }) {
        const cfg = config();
        const presetId = String(cfg.agents?.dsh?.agentPreset ?? 'yuebai-chat').trim();
        const sendMode = cfg.sendMode === 'inline' ? 'inline' : 'mcp';
        const disabled = disabledTools(cfg);
        const guard = parseGuardInfo(root, presetId);
        const prefix = `mcp__${guard.serverName}__`;

        const rows = [];
        const seen = new Set();

        const isGuardAllowed = (fullName) => {
          if (!guard.guardFound) return null;
          if (guard.allowSet.has(fullName)) return true;
          if (guard.prefixAllowed && fullName.startsWith(prefix)) return true;
          return false;
        };

        // 1. 桥内置工具（tool-catalog.js）
        for (const t of TOOLS) {
          const fullName = `${prefix}${t.name}`;
          seen.add(fullName);
          const bridgeOn = !disabled.has(t.name);
          const guardOn = isGuardAllowed(fullName);
          rows.push({
            name: t.name,
            fullName,
            source: '内置 MCP',
            bridgeOn,
            guardOn,
            effective: sendMode === 'mcp' && bridgeOn && guardOn !== false,
            note: t.desc,
          });
        }

        // 2. 守卫白名单里显式列出的其他工具（插件工具 / 抖音只读等）
        for (const fullName of guard.allowSet) {
          if (seen.has(fullName)) continue;
          seen.add(fullName);
          const isMcp = fullName.startsWith(prefix);
          const shortName = isMcp ? fullName.slice(prefix.length) : fullName;
          const bridgeOn = isMcp ? !disabled.has(shortName) : true;
          rows.push({
            name: shortName,
            fullName,
            source: isMcp ? '插件/群聊 MCP' : '外部工具（DSH 全局）',
            bridgeOn,
            guardOn: true,
            effective: isMcp ? (sendMode === 'mcp' && bridgeOn) : true,
            note: isMcp ? '由对应插件或群聊模块按需暴露' : '由 DSH 守卫白名单放行',
          });
        }

        return {
          preset: presetId,
          presetFileExists: guard.presetFileExists,
          sendMode,
          serverName: guard.serverName,
          guardFile: guard.guardFile,
          guardFound: guard.guardFound,
          prefixAllowed: guard.prefixAllowed,
          rows,
        };
      },
    },
  ],
};
