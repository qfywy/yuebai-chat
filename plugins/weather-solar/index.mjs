// 窗外天气与节气插件：
//   - 纯 beforePrompt 只读注入，零 MCP 工具、零阻塞（网络请求全在后台定时刷新）
//   - 护 KV Cache：仅在会话首轮、跨日首次聊天、或唤醒轮里天气明显变化 / 距上次注入满 injectHours 时附带一行
//   - 未填城市时仍正常提供纯本地二十四节气提示（仅节气当天或前一天）

import path from 'node:path';
import {
  readWeatherConfig,
  loadWeatherCache,
  refreshWeatherCache,
  isCacheFreshForCity,
  formatWeatherLine,
} from './lib/weather.mjs';
import { getSolarTermInfo } from './lib/solar.mjs';

const CHECK_INTERVAL_MS = 15 * 60_000;

export function setup({ root, pluginDir, log = () => {} } = {}) {
  const cacheFile = path.join(pluginDir, 'data', 'cache.json');
  let memCache = loadWeatherCache(cacheFile);
  let refreshing = false;
  const stateByScope = new Map(); // scope -> { dayKey, at, group, solarTag }

  async function maybeRefresh(force = false) {
    if (refreshing) return;
    const params = readWeatherConfig(root);
    if (!params.city) return;
    const now = Date.now();
    // 控制台可能手动刷新过文件，先读一遍最新磁盘缓存
    const disk = loadWeatherCache(cacheFile);
    if (disk && (!memCache || (disk.fetchedAt || 0) >= (memCache.fetchedAt || 0))) {
      memCache = disk;
    }
    const staleMs = params.refreshHours * 3600_000;
    if (!force && isCacheFreshForCity(memCache, params.city, now, staleMs)) {
      return;
    }
    refreshing = true;
    try {
      const res = await refreshWeatherCache({ file: cacheFile, city: params.city, existing: memCache, now });
      if (res.ok && res.cache) {
        memCache = res.cache;
        log(`[weather-solar] 已更新天气：${res.cache.geo.name} ${res.cache.current.text} ${res.cache.current.temp}°C`);
      }
    } catch (error) {
      log(`[weather-solar] 拉取天气失败（静默跳过）：${error?.message ?? error}`);
    } finally {
      refreshing = false;
    }
  }

  const bootTimer = setTimeout(() => { maybeRefresh(false).catch(() => {}); }, 4000);
  bootTimer.unref?.();
  const timer = setInterval(() => { maybeRefresh(false).catch(() => {}); }, CHECK_INTERVAL_MS);
  timer.unref?.();

  return {
    beforePrompt({ key = '', firstTurn = false, wake = false, hint = '', now = Date.now() } = {}) {
      const params = readWeatherConfig(root);
      // 顺手拾取控制台刚刷新的缓存（只做轻量内存同步）
      if (params.city && (!memCache || memCache.geo?.query !== params.city)) {
        const disk = loadWeatherCache(cacheFile);
        if (disk && disk.geo?.query === params.city) memCache = disk;
      }

      const line = formatWeatherLine({
        cache: memCache,
        city: params.city,
        showSolarTerm: params.showSolarTerm,
        now,
      });
      if (!line) return '';

      const scope = String(key || 'default');
      const prev = stateByScope.get(scope) ?? null;
      const solar = getSolarTermInfo(now);
      const isWake = Boolean(wake || hint);
      const fresh = params.city && isCacheFreshForCity(memCache, params.city, now);
      const curGroup = fresh ? (memCache.current?.group || '') : '';
      const solarTag = params.showSolarTerm ? (solar.text || '') : '';

      let shouldInject = false;
      if (firstTurn || !prev) {
        shouldInject = true;
      } else if (prev.dayKey !== solar.dayKey) {
        shouldInject = true;
      } else if (solarTag && solarTag !== prev.solarTag) {
        shouldInject = true;
      } else if (isWake) {
        const weatherChanged = Boolean(curGroup && prev.group && curGroup !== prev.group);
        const intervalDue = params.injectHours > 0 && (now - prev.at) >= params.injectHours * 3600_000;
        if (weatherChanged || intervalDue) shouldInject = true;
      }

      if (!shouldInject) return '';

      stateByScope.set(scope, {
        dayKey: solar.dayKey,
        at: now,
        group: curGroup,
        solarTag,
      });
      return line;
    },

    dispose() {
      clearTimeout(bootTimer);
      clearInterval(timer);
    },
  };
}
