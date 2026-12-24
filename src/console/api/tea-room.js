// 茶水间（群聊 Beta）控制台 API：
//   - GET  /api/tea-room            : 房间状态（桥在线时含实时队列/作息快照，离线时退文件快照）
//   - POST /api/tea-room/create     : 创建唯一茶水间（按 roles/*.md 角色卡生成 group preset）
//   - POST /api/tea-room/delete     : 删除茶水间及其聊天历史、会话映射、生成的 preset
//   - POST /api/tea-room/ack-restart: 标记「我已重启 DSH」，收起顶部提示条
//   - POST /api/tea-room/cards      : 在 roles/ 下新建一张角色卡（供弹窗内顺手建卡）

import path from 'node:path';
import { buildTeaRoomSnapshot } from '../../tea-room.js';
import { readJson } from '../lib.js';

function gatewayEndpoint(root) {
  const cfg = readJson(path.join(root, 'config.json'), {}) ?? {};
  const g = cfg.gateway ?? {};
  const rawHost = String(g.host ?? '127.0.0.1');
  const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
  return { host, port: Number(g.port) || 4101, token: String(g.token ?? '') };
}

async function callBridgeTeaRoom(root, payload, timeoutMs = 30000) {
  const { host, port, token } = gatewayEndpoint(root);
  let res;
  try {
    res = await fetch(`http://${host}:${port}/tea-room`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw Object.assign(
      new Error(isTimeout ? '操作超时：桥处理茶水间请求超时，请查看桥日志' : '桥未启动或 MCP 网关连不上：茶水间管理需要桥与 gateway 在线'),
      { status: 503, code: 'BRIDGE_OFFLINE', cause: error },
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw Object.assign(new Error(data?.error ?? `桥返回 HTTP ${res.status}`), {
      status: Number(data?.status) || res.status || 500,
      code: data?.code ?? undefined,
    });
  }
  return data;
}

export default {
  id: 'tea-room',
  routes: [
    {
      method: 'GET',
      path: '/api/tea-room',
      async handler({ root }) {
        try {
          return await callBridgeTeaRoom(root, { action: 'status' }, 8000);
        } catch (error) {
          if (error?.code === 'BRIDGE_OFFLINE') {
            return { ...buildTeaRoomSnapshot({ root, bridgeOnline: false }), bridgeError: error.message };
          }
          throw error;
        }
      },
    },
    {
      method: 'POST',
      path: '/api/tea-room/create',
      async handler({ root, body, log }) {
        const out = await callBridgeTeaRoom(root, { action: 'create', ...(body ?? {}) }, 60000);
        log?.(`[console] 茶水间已创建（${(out?.presets ?? []).join(', ')}）`);
        return out;
      },
    },
    {
      method: 'POST',
      path: '/api/tea-room/delete',
      async handler({ root, body, log }) {
        const out = await callBridgeTeaRoom(root, { action: 'delete', ...(body ?? {}) }, 30000);
        log?.(`[console] 茶水间已删除（preset: ${(out?.deletedPresets ?? []).join(', ') || '无'}）`);
        return out;
      },
    },
    {
      method: 'POST',
      path: '/api/tea-room/ack-restart',
      async handler({ root }) {
        return callBridgeTeaRoom(root, { action: 'ackRestart' }, 10000);
      },
    },
    {
      method: 'POST',
      path: '/api/tea-room/cards',
      async handler({ root, body, log }) {
        const out = await callBridgeTeaRoom(root, { action: 'createCard', ...(body ?? {}) }, 15000);
        log?.(`[console] 茶水间弹窗新建角色卡 ${out?.file ?? ''}`);
        return out;
      },
    },
    {
      method: 'POST',
      path: '/api/tea-room/import-examples',
      async handler({ root, log }) {
        const out = await callBridgeTeaRoom(root, { action: 'importExamples' }, 15000);
        log?.(`[console] 茶水间导入示例角色卡 ${out?.imported?.length ?? 0} 张`);
        return out;
      },
    },
  ],
};
