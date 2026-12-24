// 窗外天气与节气的控制台只读/手动刷新接口。
// 供设置页预览实况、一键测试城市地理编码，也供以后聊天前端按需展示。

import path from 'node:path';
import { pathToFileURL } from 'node:url';

function pluginDirOf(root) {
  return path.join(root, 'plugins', 'weather-solar');
}

async function loadWeatherLib(root) {
  const dir = pluginDirOf(root);
  const [weather, solar] = await Promise.all([
    import(pathToFileURL(path.join(dir, 'lib', 'weather.mjs')).href),
    import(pathToFileURL(path.join(dir, 'lib', 'solar.mjs')).href),
  ]);
  return { ...weather, ...solar, cacheFile: path.join(dir, 'data', 'cache.json') };
}

export default {
  id: 'weather-solar',
  routes: [
    {
      method: 'GET',
      path: '/api/weather/current',
      async handler({ root }) {
        const lib = await loadWeatherLib(root);
        const params = lib.readWeatherConfig(root);
        const cache = lib.loadWeatherCache(lib.cacheFile);
        const now = Date.now();
        const solar = lib.getSolarTermInfo(now);
        const line = lib.formatWeatherLine({
          cache,
          city: params.city,
          showSolarTerm: params.showSolarTerm,
          now,
        });
        return {
          configured: Boolean(params.city),
          city: params.city,
          params,
          fresh: Boolean(params.city && lib.isCacheFreshForCity(cache, params.city, now)),
          cache,
          solar,
          line,
        };
      },
    },
    {
      method: 'POST',
      path: '/api/weather/refresh',
      async handler({ root, body, log }) {
        const lib = await loadWeatherLib(root);
        const params = lib.readWeatherConfig(root);
        const city = String(body?.city ?? params.city ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
        if (!city) {
          const err = new Error('请先在上方填写城市名并保存（如 成都 / 北京 / 上海）');
          err.status = 400;
          throw err;
        }
        const existing = lib.loadWeatherCache(lib.cacheFile);
        const now = Date.now();
        const res = await lib.refreshWeatherCache({ file: lib.cacheFile, city, existing, now });
        const solar = lib.getSolarTermInfo(now);
        const line = lib.formatWeatherLine({
          cache: res.cache,
          city,
          showSolarTerm: params.showSolarTerm,
          now,
        });
        log?.(`[weather-solar] 手动刷新天气：${res.cache?.geo?.name ?? city}`);
        return { ok: true, city, cache: res.cache, solar, line };
      },
    },
  ],
};
