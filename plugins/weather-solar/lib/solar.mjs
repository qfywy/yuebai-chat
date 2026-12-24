// 纯本地二十四节气计算（北京时间 UTC+8，零网络依赖）。
// 采用 21 世纪（2000–2099）寿星天文常数公式 + 已知世纪微调表，精确到日。

const BJ_OFFSET_MS = 8 * 3600_000;
const D = 0.2422;

// 按公历月序排列（每月 2 个节气）：[名称, 月(1-12), 21世纪C值]
const TERMS_21C = [
  ['小寒', 1, 5.4055],
  ['大寒', 1, 20.12],
  ['立春', 2, 3.87],
  ['雨水', 2, 18.73],
  ['惊蛰', 3, 5.63],
  ['春分', 3, 20.646],
  ['清明', 4, 4.81],
  ['谷雨', 4, 20.1],
  ['立夏', 5, 5.52],
  ['小满', 5, 21.04],
  ['芒种', 6, 5.678],
  ['夏至', 6, 21.37],
  ['小暑', 7, 7.108],
  ['大暑', 7, 22.83],
  ['立秋', 8, 7.5],
  ['处暑', 8, 23.13],
  ['白露', 9, 7.646],
  ['秋分', 9, 23.042],
  ['寒露', 10, 8.318],
  ['霜降', 10, 23.438],
  ['立冬', 11, 7.438],
  ['小雪', 11, 22.36],
  ['大雪', 12, 7.18],
  ['冬至', 12, 21.94],
];

// 21 世纪极少数年份的 ±1 日修正（标准公开校验表）
const CORRECTIONS = {
  '小寒:2019': -1,
  '大寒:2082': 1,
  '雨水:2026': -1,
  '春分:2084': 1,
  '小满:2008': 1,
  '芒种:1902': 1,
  '夏至:1928': 1,
  '小暑:2016': 1,
  '大暑:1922': 1,
  '立秋:2002': 1,
  '白露:1927': 1,
  '秋分:1942': 1,
  '霜降:2089': 1,
  '立冬:2089': 1,
  '小雪:1978': 1,
  '大雪:1954': 1,
  '冬至:2021': -1,
};

export function bjDateParts(ms = Date.now()) {
  const d = new Date(Number(ms) + BJ_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function bjDayKey(ms = Date.now()) {
  const p = bjDateParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** 计算 2000–2099 年间某年 24 节气的公历月日映射：Map<'M-D', name> */
export function solarTermsForYear(year) {
  const y = Number(year);
  const yy = y % 100;
  const map = new Map();
  if (y < 2000 || y > 2099) return map;
  for (const [name, month, c] of TERMS_21C) {
    // 1、2 月节气在闰年计算时用 (yy - 1) / 4 才不会在闰年提前多扣 1 天
    const leap = month <= 2 ? Math.floor((yy - 1) / 4) : Math.floor(yy / 4);
    let day = Math.floor(yy * D + c) - leap;
    const adj = CORRECTIONS[`${name}:${y}`] || 0;
    day += adj;
    map.set(`${month}-${day}`, name);
  }
  return map;
}

/** 返回指定时间戳（北京时间）当天或明天的节气信息。 */
export function getSolarTermInfo(ms = Date.now()) {
  const today = bjDateParts(ms);
  const tomorrow = bjDateParts(Number(ms) + 86_400_000);
  const todayMap = solarTermsForYear(today.year);
  const tomorrowMap = tomorrow.year === today.year ? todayMap : solarTermsForYear(tomorrow.year);

  const todayTerm = todayMap.get(`${today.month}-${today.day}`) ?? null;
  const tomorrowTerm = tomorrowMap.get(`${tomorrow.month}-${tomorrow.day}`) ?? null;

  let text = '';
  if (todayTerm) text = `今天是${todayTerm}`;
  else if (tomorrowTerm) text = `明天是${tomorrowTerm}`;

  return {
    dayKey: bjDayKey(ms),
    todayTerm,
    tomorrowTerm,
    text,
  };
}
