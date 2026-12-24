// weather-solar 设置页的数据面板：窗外实况预览与手动刷新。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default async function render({ body, api, refresh }) {
  let data;
  try {
    data = await api.get('/api/weather/current');
  } catch (error) {
    body.insertAdjacentHTML('beforeend',
      `<div class="card" style="margin-top:14px;padding:14px 16px"><span style="font-size:13px;color:var(--dim)">天气缓存暂不可用（${esc(error.message)}）。重启控制台并刷新即可。</span></div>`);
    return;
  }
  const c = data.cache?.current ?? null;
  const d = data.cache?.daily ?? null;
  const geo = data.cache?.geo ?? null;
  const fetchedText = data.cache?.fetchedAt ? new Date(data.cache.fetchedAt).toLocaleString('zh-CN') : '尚未拉取';

  body.insertAdjacentHTML('beforeend', `
    <div class="card" style="margin-top:16px;padding:14px 16px">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px">
        <div class="k" style="margin:0">窗外实况预览</div>
        <button type="button" class="tag ok" id="wx-refresh" style="margin-left:auto;cursor:pointer;padding:4px 12px">立即刷新天气</button>
      </div>
      <div style="font-size:13.5px;color:var(--text-strong);padding:8px 12px;border-radius:10px;background:var(--surface-2);margin-bottom:10px;font-family:var(--mono)">
        ${esc(data.line || '（未填城市且今日非节气，聊天时暂不注入）')}
      </div>
      <div style="font-size:12.5px;color:var(--dim);line-height:1.7">
        ${c && geo ? `<div>定位：${esc(geo.name)}${geo.admin1 ? ` · ${esc(geo.admin1)}` : ''}（${geo.lat.toFixed(2)}, ${geo.lon.toFixed(2)}） · 实况 ${esc(c.text)} ${c.temp}°C（体感 ${c.feels}°C${d?.min != null ? `，今日 ${d.min}~${d.max}°C` : ''}）</div>` : '<div>还没有天气缓存：先在上方填好城市并点「保存参数」，再点右上角「立即刷新天气」。</div>'}
        <div>时令：${esc(data.solar?.dayKey ?? '')}${data.solar?.text ? ` · ${esc(data.solar.text)}` : ' · 普通日子（非节气当天/前一天不打扰）'} · 上次更新：${esc(fetchedText)}</div>
      </div>
      <div id="wx-msg" style="font-size:12px;color:var(--dim);margin-top:6px"></div>
    </div>`);

  body.querySelector('#wx-refresh')?.addEventListener('click', async () => {
    const btn = body.querySelector('#wx-refresh');
    const msg = body.querySelector('#wx-msg');
    const cityInput = body.querySelector('[data-param="city"]');
    const city = cityInput?.value?.trim() ?? '';
    btn.disabled = true;
    if (msg) msg.textContent = '正在向 Open-Meteo 查询…';
    try {
      const res = await api.post('/api/weather/refresh', { city });
      if (msg) msg.textContent = res?.line ? `已更新：${res.line}` : '已刷新';
      await refresh();
    } catch (error) {
      if (msg) msg.textContent = `刷新失败：${error.message}`;
    } finally {
      btn.disabled = false;
    }
  });
}