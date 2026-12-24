// 一键自检（她为什么不回话）：按需探查核心链路 6 项，返回人话结论和修复提示。
// 零常驻轮询、不改任何状态，只在用户点「一键排查」时执行一次。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardStatus, readJson, readTurns } from '../lib.js';
import { dshPids, listeningPorts, probeDshApi } from '../../dsh-port.js';
import { disabledTools } from '../../tool-catalog.js';

async function pingGateway(cfg) {
  const gw = cfg.gateway ?? {};
  const host = String(gw.host ?? '127.0.0.1');
  const port = Number(gw.port) || 4101;
  try {
    const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return { ok: res.ok, port, status: res.status };
  } catch (error) {
    return { ok: false, port, error: error?.cause?.code ?? error?.message ?? '连不上' };
  }
}

async function checkDsh(root, cfg) {
  if (cfg.agent !== 'dsh') {
    return {
      id: 'dsh',
      title: '后端引擎',
      status: 'ok',
      detail: `当前使用 ${cfg.agent ?? '未知'}（非 DSH 模式）`,
      fix: '',
    };
  }
  const cached = readJson(path.join(root, String(cfg.agents?.dsh?.portCache ?? 'state/dsh-port.json')), null);
  const pids = dshPids();
  if (!pids.length) {
    return {
      id: 'dsh',
      title: 'DSH 引擎',
      status: 'fail',
      detail: '没有检测到 DeepSeek Harness.exe 进程',
      fix: '请先启动 DeepSeek Harness 桌面版；启动后等几秒再试。',
    };
  }
  const ports = listeningPorts(pids);
  let livePort = null;
  for (const p of ports) {
    const code = await probeDshApi(p, 1500);
    if (code === 200 || code === 401) {
      livePort = p;
      break;
    }
  }
  if (!livePort) {
    return {
      id: 'dsh',
      title: 'DSH 引擎',
      status: 'fail',
      detail: `进程在跑（PID ${pids.join(', ')}），但未探测到可用 API 端口（已查 ${ports.join(', ') || '无'}）`,
      fix: 'DSH 可能刚启动还在加载，或内部端口异常；稍等 5 秒重测，不行就重启 DSH。',
    };
  }
  if (cached?.port && Number(cached.port) !== livePort) {
    return {
      id: 'dsh',
      title: 'DSH 引擎',
      status: 'warn',
      detail: `检测到新端口 :${livePort}，但桥缓存仍是旧端口 :${cached.port}`,
      fix: '桥会在下一次请求自动重新发现端口；若一直卡住，到「启停与日志」重启一次桥。',
    };
  }
  return {
    id: 'dsh',
    title: 'DSH 引擎',
    status: 'ok',
    detail: `运行中，API 端口 :${livePort} 响应正常`,
    fix: '',
  };
}

function checkMcpAndTools(root, cfg) {
  const sendMode = cfg.sendMode === 'inline' ? 'inline' : 'mcp';
  if (sendMode !== 'mcp') {
    return {
      id: 'mcp',
      title: '发送通道（MCP）',
      status: 'ok',
      detail: '当前为 inline 模式（生成完由桥直接发，不走 MCP send）',
      fix: '',
    };
  }
  const disabled = disabledTools(cfg);
  if (disabled.has('send')) {
    return {
      id: 'mcp',
      title: '发送通道（MCP）',
      status: 'fail',
      detail: 'config.json 的 tools.disabled 里禁用了 send 工具，模型一个字都发不出来',
      fix: '在「参数」或 config.json 中把 send 从 tools.disabled 里移出。',
    };
  }
  const turnsFile = path.join(root, String(cfg.behavior?.turnLog ?? 'state/turns.jsonl'));
  const rows = readTurns(turnsFile);
  const last = rows.length ? rows[rows.length - 1] : null;
  if (last?.outcome === 'tool_unavailable') {
    return {
      id: 'mcp',
      title: '发送通道（MCP）',
      status: 'fail',
      detail: `最近一轮结局是 tool_unavailable（起轮前在场：${String(last.mcpAliveBefore)}，结束后：${String(last.mcpAlive)}）`,
      fix: '请重启 DSH 让它重新拉起 MCP 进程；若仍失败，检查「人格」页是否重建过 preset。',
    };
  }
  if (last?.outcome === 'deliver_failed') {
    return {
      id: 'mcp',
      title: '发送通道（MCP）',
      status: 'warn',
      detail: `最近一轮发消息出错：${last.error ?? '未知错误'}`,
      fix: '查看「启停与日志」里的错误详情。',
    };
  }
  return {
    id: 'mcp',
    title: '发送通道（MCP）',
    status: 'ok',
    detail: last ? `send 已启用，最近一轮结局：${last.outcome ?? 'sent'}` : 'send 已启用（账本暂无历史轮次）',
    fix: '',
  };
}

function checkAccess(cfg) {
  const activePlatform = cfg.adapter === 'webchat'
    ? (cfg.adapters?.webchat?.platform ?? 'webchat')
    : (cfg.adapter ?? '');
  const allowAll = cfg.allow ?? {};
  const own = (allowAll.private || allowAll.groups) ? allowAll : (allowAll[activePlatform] ?? {});
  const priv = Array.isArray(own.private) ? own.private.length : 0;
  const groups = Array.isArray(own.groups) ? own.groups.length : 0;
  if (!priv && !groups && cfg.allowAllWhenEmpty !== true) {
    return {
      id: 'access',
      title: '白名单放行',
      status: 'fail',
      detail: `当前平台（${activePlatform || '未知'}）白名单为空且未开启 allowAllWhenEmpty，所有消息都会被拒收`,
      fix: '到「平台」或「参数」页把你的账号加进白名单。',
    };
  }
  if (cfg.adapter === 'webchat') {
    const convId = String(cfg.adapters?.webchat?.conversationId ?? '');
    const inList = (own.private ?? []).map(String).includes(convId);
    if (convId && priv > 0 && !inList) {
      return {
        id: 'access',
        title: '白名单放行',
        status: 'fail',
        detail: `网页窗口会话 ID（${convId}）不在 ${activePlatform} 私聊白名单里`,
        fix: `把 ${convId} 加入 allow.${activePlatform}.private，保存即生效。`,
      };
    }
  }
  return {
    id: 'access',
    title: '白名单放行',
    status: 'ok',
    detail: priv || groups ? `${activePlatform}：私聊 ${priv} 人 / 群 ${groups} 个` : '已配置全放行',
    fix: '',
  };
}

function checkPresetAndHealth(root, cfg) {
  const items = [];
  if (cfg.agent === 'dsh') {
    const presetId = String(cfg.agents?.dsh?.agentPreset ?? '').trim();
    if (!presetId) {
      items.push({
        id: 'preset',
        title: '角色 Preset',
        status: 'warn',
        detail: '未配置 agents.dsh.agentPreset',
        fix: '到「人格」页设置并构建 preset，然后重启 DSH。',
      });
    } else {
      const presetFile = path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets', 'presets', `${presetId}.patch.yml`);
      if (!fs.existsSync(presetFile)) {
        items.push({
          id: 'preset',
          title: '角色 Preset',
          status: 'fail',
          detail: `找不到已构建的 preset 文件：${presetId}.patch.yml`,
          fix: '到「人格」页点一次「重新构建并应用」，再重启 DSH。',
        });
      } else {
        items.push({
          id: 'preset',
          title: '角色 Preset',
          status: 'ok',
          detail: `已就绪（${presetId}.patch.yml）`,
          fix: '',
        });
      }
    }
  }

  const health = readJson(path.join(root, 'state', 'health.json'), null);
  if (health) {
    const ageMs = Date.now() - Number(health.at ?? 0);
    if (ageMs > 45_000) {
      items.push({
        id: 'health',
        title: '桥健康快照',
        status: 'warn',
        detail: `快照已 ${Math.round(ageMs / 1000)} 秒未更新`,
        fix: '若桥正在跑但长期不更新，请到「启停与日志」重启桥。',
      });
    } else if (health.degraded && Array.isArray(health.problems) && health.problems.length) {
      items.push({
        id: 'health',
        title: '桥健康快照',
        status: 'fail',
        detail: health.problems.join('；'),
        fix: '请按提示检查对应连接或重启桥。',
      });
    }
  }
  return items;
}

export default {
  id: 'diagnose',
  routes: [
    {
      method: 'GET',
      path: '/api/diagnose',
      async handler({ root, config }) {
        const cfg = config();
        const items = [];

        const guard = guardStatus(root);
        items.push({
          id: 'bridge',
          title: '桥接进程',
          status: guard.running ? 'ok' : 'fail',
          detail: guard.running ? `运行中（guard PID ${guard.pid}）` : (guard.stale ? '已停止（残留旧 pid 文件）' : '未运行'),
          fix: guard.running ? '' : '到左侧「启停与日志」点「启动桥」。',
        });

        const gw = await pingGateway(cfg);
        items.push({
          id: 'gateway',
          title: '本地网关',
          status: gw.ok ? 'ok' : 'fail',
          detail: gw.ok ? `127.0.0.1:${gw.port} 正常（HTTP ${gw.status}）` : `127.0.0.1:${gw.port} 不通（${gw.error ?? `HTTP ${gw.status}`}）`,
          fix: gw.ok ? '' : '网关随桥启动；确认桥已启动，且 4101 端口未被占用。',
        });

        items.push(await checkDsh(root, cfg));
        items.push(checkMcpAndTools(root, cfg));
        items.push(checkAccess(cfg));
        items.push(...checkPresetAndHealth(root, cfg));

        const summary = {
          ok: items.filter((i) => i.status === 'ok').length,
          warn: items.filter((i) => i.status === 'warn').length,
          fail: items.filter((i) => i.status === 'fail').length,
        };
        return { at: Date.now(), summary, items };
      },
    },
  ],
};
