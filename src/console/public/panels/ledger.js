// 账本：钱是怎么花的、花在哪个会话说、最近几十轮长什么样。
// 一条口径不变：钱每次现算，落盘的 cost 只当兜底。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const num = (v) => (Number(v) || 0).toLocaleString('zh-CN');
const money = (v, symbol = '¥') => `${symbol}${(Number(v) || 0).toFixed(6)}`;

function timeOf(value) {
  const at = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
    + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default {
  id: 'ledger',
  title: '账本与花费',
  order: 3,

  async render(el, api) {
    let disposed = false;
    let timer = null;
    let limit = 60;

    el.innerHTML = `
      <h1>账本与花费</h1>
      <div class="sub" id="led-sub">读取中…</div>
      <div id="led-body"></div>
    `;

    const sub = el.querySelector('#led-sub');
    const body = el.querySelector('#led-body');

    async function draw() {
      if (disposed) return;
      let data;
      try {
        data = await api.get(`/api/ledger?limit=${limit}`);
      } catch (error) {
        body.innerHTML = `<div class="msg bad show">${esc(error.message)}</div>`;
        return;
      }

      const { summary, turns, pricing, budget } = data;
      const symbol = pricing?.symbol ?? '¥';
      const bDaily = Number(budget?.daily) || 0;
      const bMonthly = Number(budget?.monthly) || 0;
      const bStatus = [
        budget?.dailyOver ? `<span class="tag bad">今日已超 ${symbol}${bDaily}</span>` : '',
        budget?.monthlyOver ? `<span class="tag bad">本月已超 ${symbol}${bMonthly}</span>` : '',
      ].filter(Boolean).join(' ');

      body.innerHTML = `
        <div class="cards cols-4">
          <div class="card">
            <div class="k">最近一天（${esc(summary.today?.date ?? '—')}）</div>
            <div class="v">${money(summary.today?.cost, symbol)}</div>
            <div class="n">${num(summary.today?.turns)} 轮 · 输入 ${num(summary.today?.input)}</div>
          </div>
          <div class="card">
            <div class="k">近 7 天</div>
            <div class="v">${money(summary.last7?.cost, symbol)}</div>
            <div class="n">${num(summary.last7?.turns)} 轮 · 输入 ${num(summary.last7?.input)}</div>
          </div>
          <div class="card">
            <div class="k">累计</div>
            <div class="v">${money(summary.total?.cost, symbol)}</div>
            <div class="n">${num(summary.total?.turns)} 轮 · ${num(summary.total?.silent)} 轮没说话${summary.total?.failed ? ` · ${summary.total.failed} 轮失败` : ''}</div>
          </div>
          <div class="card">
            <div class="k">每轮均值</div>
            <div class="v">${money(summary.avg?.costPerTurn, symbol)}</div>
            <div class="n">${((Number(summary.avg?.msPerTurn) || 0) / 1000).toFixed(1)} 秒 · 输入 ${num(summary.avg?.inputPerTurn)}</div>
          </div>
        </div>

        <div class="card" style="margin-top:14px;padding:12px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
          <span class="k" style="margin:0">预算软提醒（${esc(symbol)}，0 = 不限）</span>
          <label style="font-size:12.5px;color:var(--dim);display:inline-flex;align-items:center;gap:6px">
            日预算 <input type="number" id="led-bud-d" min="0" step="0.5" value="${bDaily}" style="width:82px;padding:4px 8px">
          </label>
          <label style="font-size:12.5px;color:var(--dim);display:inline-flex;align-items:center;gap:6px">
            月预算 <input type="number" id="led-bud-m" min="0" step="1" value="${bMonthly}" style="width:88px;padding:4px 8px">
          </label>
          <button type="button" class="act" id="led-bud-save">保存预算</button>
          <span id="led-bud-msg" style="font-size:12px;color:var(--dim)">${bStatus || `本月已花 ${money(summary.thisMonth?.cost, symbol)} · 超额仅在总览提示`}</span>
        </div>

        <div class="two-col" style="margin-top:18px">
          <div>
            <h2 style="margin-top:0">按天统计</h2>
            ${summary.byDate?.length
              ? `<div class="tbl-wrap"><table>
                  <tr><th>日期</th><th class="num">轮</th><th class="num">输入</th><th class="num">输出</th><th class="num">花费</th></tr>
                  ${summary.byDate.map((d) => `<tr>
                    <td class="mono">${esc(d.date)}</td>
                    <td class="num">${num(d.turns)}</td>
                    <td class="num">${num(d.input)}</td>
                    <td class="num">${num(d.output)}</td>
                    <td class="num">${money(d.cost, symbol)}</td>
                  </tr>`).join('')}
                </table></div>`
              : '<div class="empty">还没有数据。</div>'}
          </div>
          <div>
            <h2 style="margin-top:0">按会话统计</h2>
            ${summary.byKey?.length
              ? `<div class="tbl-wrap"><table>
                  <tr><th>会话</th><th class="num">轮</th><th class="num">token</th><th class="num">花费</th></tr>
                  ${summary.byKey.map((k) => `<tr>
                    <td class="mono">${esc(k.key)}</td>
                    <td class="num">${num(k.turns)}</td>
                    <td class="num">${num(k.tokens)}</td>
                    <td class="num">${money(k.cost, symbol)}</td>
                  </tr>`).join('')}
                </table></div>`
              : '<div class="empty">还没有数据。</div>'}
          </div>
        </div>

        <div class="row" style="margin-top:24px;margin-bottom:10px;justify-content:space-between">
          <div style="display:flex;align-items:center;gap:12px">
            <h2 style="margin:0">最近 ${limit} 轮</h2>
            <div class="seg">
              <button type="button" data-limit="30" data-active="${limit === 30}">30</button>
              <button type="button" data-limit="60" data-active="${limit === 60}">60</button>
              <button type="button" data-limit="200" data-active="${limit === 200}">200</button>
            </div>
          </div>
          <span class="hint" style="color:var(--dim-soft);font-size:11.5px;font-family:var(--mono)">${esc(data.file)}</span>
        </div>
        ${turns?.length
          ? `<div class="tbl-wrap"><table class="turns-tbl">
              <colgroup>
                <col style="width:66px">
                <col style="width:152px">
                <col>
                <col>
                <col style="width:76px">
                <col style="width:76px">
                <col style="width:88px">
                <col style="width:52px">
              </colgroup>
              <tr>
                <th>时间</th><th>会话</th><th>收到</th><th>回复</th>
                <th class="num">输入</th><th class="num">总token</th><th class="num">花费</th><th class="num">耗时</th>
              </tr>
              ${turns.map((t) => `<tr>
                <td class="mono">${timeOf(t.at)}</td>
                <td class="mono">${esc(t.key)}${t.wakeReason === 'proactive' ? ' <span class="tag">主动</span>' : ''}</td>
                <td class="wrap">${esc(t.in) || '<span class="tag">无</span>'}</td>
                <td class="wrap">${t.silent ? '<span class="tag">没说话</span>' : esc(t.out)}</td>
                <td class="num">${num(t.inTokens)}</td>
                <td class="num">${num(t.tokens)}</td>
                <td class="num">${money(t.cost, symbol)}</td>
                <td class="num">${((Number(t.ms) || 0) / 1000).toFixed(1)}s</td>
              </tr>`).join('')}
            </table></div>`
          : '<div class="empty">账本是空的。</div>'}
      `;

      for (const btn of body.querySelectorAll('[data-limit]')) {
        btn.addEventListener('click', () => {
          limit = Number(btn.dataset.limit);
          draw();
        });
      }

      const budBtn = body.querySelector('#led-bud-save');
      budBtn?.addEventListener('click', async () => {
        const daily = Math.max(0, Number(body.querySelector('#led-bud-d')?.value) || 0);
        const monthly = Math.max(0, Number(body.querySelector('#led-bud-m')?.value) || 0);
        const msgEl = body.querySelector('#led-bud-msg');
        budBtn.disabled = true;
        try {
          await api.post('/api/ledger/budget', { daily, monthly });
          if (msgEl) msgEl.textContent = '已保存（仅温和提醒，不阻断聊天）';
        } catch (error) {
          if (msgEl) msgEl.textContent = `保存失败：${error.message}`;
        } finally {
          budBtn.disabled = false;
        }
      });

      sub.textContent = `每 10 秒刷新 · 峰时 ×${pricing?.peakMultiplier ?? 1} · 兜底模型 ${pricing?.fallbackModel ?? '—'}`;
    }

    await draw();
    timer = setInterval(draw, 10000);

    return () => {
      disposed = true;
      if (timer) clearInterval(timer);
    };
  },
};
