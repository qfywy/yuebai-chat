// 自定闹钟（heartbeat 插件）的控制台后端：查看待响/历史闹钟、手动添加、取消、清空历史。
// 直接读写 plugins/heartbeat/data/alarms.json，桥侧 heartbeat 插件每 15 秒自动感知，无需重启。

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

async function loadAlarmsLib(root) {
  const libPath = path.join(root, 'plugins', 'heartbeat', 'lib', 'alarms.mjs');
  if (!fs.existsSync(libPath)) throw httpError(404, '还没安装 heartbeat 插件');
  return import(pathToFileURL(libPath).href);
}

const alarmsFileOf = (root) => path.join(root, 'plugins', 'heartbeat', 'data', 'alarms.json');

/** 推导出默认的私聊会话键：最近聊过的私聊 → 白名单首个私聊 → webchat 默认键。 */
function defaultPrivateKey(root) {
  const last = readJson(path.join(root, 'state', 'last-target.json'));
  const entries = last && typeof last === 'object' ? Object.keys(last) : [];
  const priv = entries.find((k) => k.includes(':private:'));
  if (priv) return priv;
  const cfg = readJson(path.join(root, 'config.json')) ?? {};
  const allowPriv = cfg?.allow?.onebot11?.private;
  if (Array.isArray(allowPriv) && allowPriv.length > 0) {
    return `onebot11:private:${allowPriv[0]}`;
  }
  const wc = cfg?.adapters?.webchat ?? {};
  return `${wc.platform || 'webchat'}:private:${wc.conversationId || 'owner'}`;
}

export default {
  id: 'heartbeat-alarms',
  routes: [
    {
      method: 'GET',
      path: '/api/plugins/heartbeat/alarms',
      async handler({ root }) {
        const lib = await loadAlarmsLib(root);
        const file = alarmsFileOf(root);
        const { pending, history } = lib.listAlarms({ file });
        const now = Date.now();
        const decorate = (a) => ({
          ...a,
          fireText: lib.formatBjClock(a.fireAt),
          fireShort: lib.formatBjShort(a.fireAt),
          remainText: a.status === 'pending'
            ? (a.fireAt > now ? `${lib.formatDurationZh(a.fireAt - now)}后` : '即将触发')
            : '',
        });
        return {
          file,
          now,
          targetKey: defaultPrivateKey(root),
          pending: pending.map(decorate),
          history: history.map(decorate),
        };
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/heartbeat/alarms',
      async handler({ root, body, log }) {
        const lib = await loadAlarmsLib(root);
        const file = alarmsFileOf(root);
        const { params } = lib.readHeartbeatConfig(root);
        const key = String(body?.key ?? '').trim() || defaultPrivateKey(root);
        const res = lib.addAlarm({
          file,
          key,
          afterMinutes: body?.afterMinutes,
          at: body?.at,
          note: body?.note ?? '',
          source: 'user',
          params,
        });
        if (!res.ok) throw httpError(400, res.error || '添加失败');
        log?.(`[heartbeat] 控制台手动添了闹钟 ${res.alarm.id}（${lib.formatBjShort(res.alarm.fireAt)}）`);
        return res;
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/heartbeat/cancel',
      async handler({ root, body, log }) {
        const lib = await loadAlarmsLib(root);
        const file = alarmsFileOf(root);
        const res = lib.cancelAlarm({ file, id: body?.id });
        if (!res.ok) throw httpError(400, res.error || '取消失败');
        log?.(`[heartbeat] 控制台取消了闹钟 ${res.alarm.id}`);
        return res;
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/heartbeat/clear-history',
      async handler({ root, log }) {
        const lib = await loadAlarmsLib(root);
        const file = alarmsFileOf(root);
        const store = lib.loadAlarmsFile(file);
        const kept = store.alarms.filter((a) => a && a.status === 'pending');
        lib.saveAlarmsFile(file, { version: 1, alarms: kept });
        log?.('[heartbeat] 控制台清空了闹钟历史记录');
        return { ok: true, pending: kept.length };
      },
    },
  ],
};
