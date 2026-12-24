// 自定闹钟（心跳）插件入口：
//   - 暴露 onAction('alarm', payload) 给 gateway POST /alarm（由 MCP server 转发月白的调用）
//   - 后台 15 秒轻量巡检 data/alarms.json（自动感知控制台手动增删，无需重启桥）
//   - 到点后通过宿主的 askOnce({ key, tag: 'alarm', prompt }) 叫醒月白
//   - 停用/卸载时 dispose() 立即清理定时器，零残留

import path from 'node:path';
import {
  readHeartbeatConfig,
  loadAlarmsFile,
  saveAlarmsFile,
  addAlarm,
  listAlarms,
  cancelAlarm,
  isInDnd,
  isPeakHour,
  buildAlarmWakePrompt,
  formatBjShort,
  formatDurationZh,
  pushMissedNotice,
  consumeMissedNotices,
} from './lib/alarms.mjs';

const TICK_MS = 15_000;
const BUSY_RETRY_MS = 60_000;
const MAX_BUSY_RETRIES = 5;

export function setup({ root, pluginDir, log = () => {}, busBridge = null } = {}) {
  const alarmsFile = path.join(pluginDir, 'data', 'alarms.json');

  function resolveKey(requested = '') {
    if (requested) return String(requested);
    return busBridge?.pickTarget?.() ?? '';
  }

  function tick() {
    const { params, pricing } = readHeartbeatConfig(root);
    const now = Date.now();
    const store = loadAlarmsFile(alarmsFile);
    let dirty = false;

    for (const alarm of store.alarms) {
      if (!alarm || alarm.status !== 'pending') continue;
      const fireAt = Number(alarm.fireAt) || 0;
      if (fireAt > now) continue;

      // 关机错过太久：自动过期作废，避免隔夜突然补发旧提醒，同时留一条一次性便条给下次聊天
      const lateMs = now - fireAt;
      if (lateMs > params.expireMinutes * 60_000) {
        alarm.status = 'expired';
        alarm.doneAt = now;
        alarm.reason = `关机/离线超时 ${formatDurationZh(lateMs)} 作废`;
        pushMissedNotice(store, alarm, now);
        dirty = true;
        log(`[heartbeat] 闹钟 ${alarm.id} 已过期作废并记入 missedNotices（原定 ${formatBjShort(fireAt)}）`);
        continue;
      }

      // 勿扰时段（仅拦截非手动或到了勿扰区间的闹钟：用户手动定的允许响）
      if (alarm.source === 'model' && isInDnd(now, params)) {
        // 顺延 10 分钟再看，若超过 expireMinutes 会自然过期
        alarm.fireAt = now + 10 * 60_000;
        dirty = true;
        log(`[heartbeat] 闹钟 ${alarm.id} 处于勿扰时段，暂缓`);
        continue;
      }

      // 可选避开高峰期（默认 avoidPeak=false，即默认照常响）
      if (params.avoidPeak && isPeakHour(now, pricing)) {
        continue;
      }

      const key = alarm.key || resolveKey();
      if (!key || typeof busBridge?.askOnce !== 'function') {
        continue;
      }

      const lastSpeakAt = Number(busBridge.getLastSpeakAt?.(key)) || 0;
      const remainingPending = store.alarms
        .filter((a) => a && a.status === 'pending' && a.id !== alarm.id && (!a.key || a.key === key))
        .sort((a, b) => a.fireAt - b.fireAt);
      const prompt = buildAlarmWakePrompt({ alarm, now, lastSpeakAt, remainingPending });
      const res = busBridge.askOnce({ key, prompt, tag: 'alarm' });

      if (res?.ok) {
        alarm.status = 'fired';
        alarm.doneAt = now;
        dirty = true;
        log(`[heartbeat] 闹钟 ${alarm.id} 已叫醒 ${key}（便条：${alarm.note || '无'}）`);
        continue;
      }

      if (res?.reason === 'busy') {
        const retries = (Number(alarm.retries) || 0) + 1;
        if (retries > MAX_BUSY_RETRIES) {
          alarm.status = 'expired';
          alarm.doneAt = now;
          alarm.reason = '会话持续繁忙，已放弃';
          dirty = true;
          log(`[heartbeat] 闹钟 ${alarm.id} 遇忙重试超限，已放弃`);
        } else {
          alarm.retries = retries;
          alarm.fireAt = now + BUSY_RETRY_MS;
          dirty = true;
          log(`[heartbeat] 闹钟 ${alarm.id} 遇忙顺延 1 分钟（第 ${retries} 次）`);
        }
        continue;
      }

      // quota / nobody-to-talk-to 等情况记为 failed 防止死循环
      alarm.status = 'failed';
      alarm.doneAt = now;
      alarm.reason = String(res?.reason ?? 'unknown');
      dirty = true;
      log(`[heartbeat] 闹钟 ${alarm.id} 未能唤醒（${alarm.reason}）`);
    }

    if (dirty) {
      try {
        saveAlarmsFile(alarmsFile, store);
      } catch (error) {
        log(`[heartbeat] 写 alarms.json 失败：${error?.message ?? error}`);
      }
    }
  }

  const timer = setInterval(() => {
    try { tick(); } catch (error) {
      log(`[heartbeat] 巡检出错：${error?.message ?? error}`);
    }
  }, TICK_MS);
  timer.unref?.();

  // 启动 3 秒后先巡检一次，及时处理重启恢复的临近闹钟
  const bootTimer = setTimeout(() => { try { tick(); } catch {} }, 3000);
  bootTimer.unref?.();

  return {
    beforePrompt({ key = '', now = Date.now() } = {}) {
      const targetKey = key || resolveKey();
      const missed = consumeMissedNotices({ file: alarmsFile, key: targetKey, now });
      if (!missed.length) return '';
      const lines = missed.map((n) => {
        const who = n.source === 'user' ? '他之前帮你定的' : '你原定';
        const notePart = n.note ? `「${n.note}」` : '';
        return `- ${who} ${formatBjShort(n.fireAt)} 闹钟${notePart}因当时电脑关机已过期错过`;
      });
      return `[闹钟小注：以下闹钟因离线超时未补响，心里有数即可，不必刻意补发旧提醒]\n${lines.join('\n')}`;
    },

    onAction(action, payload = {}) {
      if (action !== 'alarm') return { ok: false, error: `不支持的动作：${action}` };
      const { params } = readHeartbeatConfig(root);
      const key = resolveKey(payload.key);
      const op = String(payload.action ?? 'list').trim().toLowerCase();

      if (op === 'set') {
        const res = addAlarm({
          file: alarmsFile,
          key,
          afterMinutes: payload.afterMinutes,
          at: payload.at,
          note: payload.note,
          source: payload.source === 'user' ? 'user' : 'model',
          params,
        });
        if (res.ok) log(`[heartbeat] 新建闹钟 ${res.alarm.id}（${formatBjShort(res.alarm.fireAt)}，${res.alarm.source}）：${res.alarm.note || '无'}`);
        return res;
      }

      if (op === 'cancel') {
        const res = cancelAlarm({ file: alarmsFile, id: payload.id, key });
        if (res.ok) log(`[heartbeat] 已取消闹钟 ${res.alarm.id}`);
        return res;
      }

      if (op === 'list') {
        const now = Date.now();
        const { pending } = listAlarms({ file: alarmsFile, key });
        if (!pending.length) {
          return { ok: true, pending: [], message: '当前没有待响的闹钟。' };
        }
        const lines = pending.map((a) =>
          `- ${a.id}：${formatBjShort(a.fireAt)}（约 ${formatDurationZh(a.fireAt - now)} 后）${a.note ? ` — ${a.note}` : ''}`
        );
        return { ok: true, pending, message: `当前挂着 ${pending.length} 个闹钟：\n${lines.join('\n')}` };
      }

      return { ok: false, error: `未知 action：「${op}」（支持 set / list / cancel）` };
    },

    dispose() {
      clearInterval(timer);
      clearTimeout(bootTimer);
    },
  };
}
