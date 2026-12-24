// 本地真实天气缓存与 Open-Meteo 拉取（免 API Key、带地理编码缓存、永不阻塞聊天）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getSolarTermInfo } from './solar.mjs';

export const DEFAULTS = Object.freeze({
  city: '',
  refreshHours: 3,
  injectHours: 6,
  showSolarTerm: true,
});

const MAX_CACHE_AGE_MS = 12 * 3600_000;
const FETCH_TIMEOUT_MS = 7000;

const WMO_MAP = Object.freeze({
  0: { text: '晴', group: 'clear' },
  1: { text: '晴间多云', group: 'clear' },
  2: { text: '多云', group: 'cloudy' },
  3: { text: '阴', group: 'cloudy' },
  45: { text: '有雾', group: 'fog' },
  48: { text: '冻雾', group: 'fog' },
  51: { text: '微毛毛雨', group: 'rain' },
  53: { text: '毛毛雨', group: 'rain' },
  55: { text: '密毛毛雨', group: 'rain' },
  56: { text: '冻毛毛雨', group: 'rain' },
  57: { text: '强冻毛毛雨', group: 'rain' },
  61: { text: '小雨', group: 'rain' },
  63: { text: '中雨', group: 'rain' },
  65: { text: '大雨', group: 'rain' },
  66: { text: '小冻雨', group: 'rain' },
  67: { text: '强冻雨', group: 'rain' },
  71: { text: '小雪', group: 'snow' },
  73: { text: '中雪', group: 'snow' },
  75: { text: '大雪', group: 'snow' },
  77: { text: '雪粒', group: 'snow' },
  80: { text: '小阵雨', group: 'rain' },
  81: { text: '阵雨', group: 'rain' },
  82: { text: '强阵雨', group: 'rain' },
  85: { text: '小阵雪', group: 'snow' },
  86: { text: '强阵雪', group: 'snow' },
  95: { text: '雷阵雨', group: 'storm' },
  96: { text: '雷阵雨伴冰雹', group: 'storm' },
  99: { text: '强雷暴伴冰雹', group: 'storm' },
});

export function describeWmoCode(code) {
  const n = Number(code);
  return WMO_MAP[n] ?? { text: '天气变化', group: 'other' };
}

export function readWeatherConfig(root) {
  try {
    let text = fs.readFileSync(path.join(String(root), 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const cfg = JSON.parse(text);
    const raw = cfg?.plugins?.['weather-solar'];
    const params = { ...DEFAULTS };
    if (raw && typeof raw === 'object') {
      if (typeof raw.city === 'string') {
        params.city = raw.city.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
      }
      if (raw.showSolarTerm !== undefined) {
        params.showSolarTerm = raw.showSolarTerm === true || Number(raw.showSolarTerm) === 1;
      }
      for (const k of ['refreshHours', 'injectHours']) {
        const n = Number(raw[k]);
        if (Number.isFinite(n) && n >= 0) params[k] = Math.round(n);
      }
    }
    params.refreshHours = Math.max(1, Math.min(24, params.refreshHours));
    params.injectHours = Math.max(0, Math.min(24, params.injectHours));
    return params;
  } catch {
    return { ...DEFAULTS };
  }
}

export function loadWeatherCache(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export function saveWeatherCache(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return data;
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'yuebai-chat/1.0 (weather-solar)' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function geocodeCity(city) {
  const q = String(city ?? '').trim();
  if (!q) throw new Error('城市为空');
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=3&language=zh&format=json`;
  const data = await fetchJson(url);
  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) throw new Error(`找不到城市：「${q}」`);
  // 优先挑中国区结果，其次按 Open-Meteo 默认排序第一条
  const picked = results.find((r) => r.country_code === 'CN') ?? results[0];
  return {
    query: q,
    name: String(picked.name || q),
    admin1: String(picked.admin1 || ''),
    country: String(picked.country || ''),
    lat: Number(picked.latitude),
    lon: Number(picked.longitude),
  };
}

export async function refreshWeatherCache({ file, city, existing = null, now = Date.now() }) {
  const q = String(city ?? '').trim();
  if (!q) return { ok: false, skipped: 'no-city', cache: existing };

  // 城市没变时直接复用上次地理编码的经纬度，少打一次接口
  let geo = existing?.geo?.query === q && Number.isFinite(existing?.geo?.lat) && Number.isFinite(existing?.geo?.lon)
    ? existing.geo
    : null;

  if (!geo) {
    geo = await geocodeCity(q);
  }

  const fUrl = `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}`
    + '&current=temperature_2m,apparent_temperature,weather_code,relative_humidity_2m,wind_speed_10m'
    + '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max'
    + '&timezone=Asia%2FShanghai&forecast_days=1';
  const raw = await fetchJson(fUrl);
  const cur = raw?.current ?? {};
  const daily = raw?.daily ?? {};
  const wmo = describeWmoCode(cur.weather_code);

  const cache = {
    version: 1,
    fetchedAt: now,
    geo,
    current: {
      temp: Math.round(Number(cur.temperature_2m)),
      feels: Math.round(Number(cur.apparent_temperature)),
      humidity: Number.isFinite(Number(cur.relative_humidity_2m)) ? Math.round(Number(cur.relative_humidity_2m)) : null,
      windKmh: Number.isFinite(Number(cur.wind_speed_10m)) ? Math.round(Number(cur.wind_speed_10m)) : null,
      code: Number(cur.weather_code),
      text: wmo.text,
      group: wmo.group,
    },
    daily: {
      min: Array.isArray(daily.temperature_2m_min) && Number.isFinite(Number(daily.temperature_2m_min[0]))
        ? Math.round(Number(daily.temperature_2m_min[0]))
        : null,
      max: Array.isArray(daily.temperature_2m_max) && Number.isFinite(Number(daily.temperature_2m_max[0]))
        ? Math.round(Number(daily.temperature_2m_max[0]))
        : null,
      rainProb: Array.isArray(daily.precipitation_probability_max) && Number.isFinite(Number(daily.precipitation_probability_max[0]))
        ? Math.round(Number(daily.precipitation_probability_max[0]))
        : null,
    },
  };

  if (file) saveWeatherCache(file, cache);
  return { ok: true, cache };
}

export function isCacheFreshForCity(cache, city, now = Date.now(), maxAgeMs = MAX_CACHE_AGE_MS) {
  if (!cache || !cache.current || !cache.geo) return false;
  if (city && cache.geo.query !== city) return false;
  const age = now - (Number(cache.fetchedAt) || 0);
  return age >= 0 && age <= maxAgeMs;
}

/** 拼一行极轻的窗外实况提示；无有效天气且无节气时返回空串。 */
export function formatWeatherLine({ cache = null, city = '', showSolarTerm = true, now = Date.now() } = {}) {
  const solar = getSolarTermInfo(now);
  const solarPart = showSolarTerm && solar.text ? solar.text : '';
  const fresh = city && isCacheFreshForCity(cache, city, now);

  if (fresh) {
    const c = cache.current;
    const d = cache.daily ?? {};
    const label = cache.geo.name || city;
    const tempPart = Number.isFinite(c.temp) ? `${c.temp}°C` : '';
    const detailBits = [];
    if (Number.isFinite(c.feels) && Math.abs(c.feels - c.temp) >= 2) {
      detailBits.push(`体感 ${c.feels}°C`);
    }
    if (Number.isFinite(d.min) && Number.isFinite(d.max)) {
      detailBits.push(`今日 ${d.min}~${d.max}°C`);
    }
    if (Number.isFinite(d.rainProb) && d.rainProb >= 50 && c.group !== 'rain' && c.group !== 'storm') {
      detailBits.push(`降水概率 ${d.rainProb}%`);
    }
    const extra = detailBits.length ? `（${detailBits.join('，')}）` : '';
    const tail = solarPart ? ` · ${solarPart}` : '';
    return `[窗外实况 · ${label} · ${c.text}${tempPart ? ` ${tempPart}` : ''}${extra}${tail}]`;
  }

  if (solarPart) {
    return `[窗外时令 · ${solarPart}]`;
  }
  return '';
}
