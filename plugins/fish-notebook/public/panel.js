// fish-notebook 设置页的数据面板：手账运行记录、小本本与手动补写试跑。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default async function render({ body, api, refresh }) {
  let data;
  try {
    data = await api.get('/api/notebook/admin/logs?limit=40');
  } catch (error) {
    body.insertAdjacentHTML('beforeend',
      `<div class="card" style="margin-top:14px;padding:14px 16px"><span style="font-size:13px;color:var(--dim)">手账数据读不到（${esc(error.message)}）。重启控制台并刷新即可。</span></div>`);
    return;
  }

  const entries = Array.isArray(data.entries) ? data.entries : [];
  const jots = Array.isArray(data.jots) ? data.jots : [];
  const STATUS_ZH = { written: '已落笔', skipped: '已停笔', failed: '失败' };
  const SOURCE_ZH = { model: '月白自写', auto: '开机补写', manual: '手动试跑' };
  // 默认填入按 04:00 切日的今天业务日
  const defDate = new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10);

  body.insertAdjacentHTML('beforeend', `
    <div id="nb-wrap">
      <div class="card" style="padding:14px 16px;margin-bottom:14px">
        <div class="k" style="margin-bottom:8px">手动补写 / 调试试跑 <span style="font-weight:400;font-size:12px;color:var(--dim)">（经桥转发给副会话 __none__ Flash，会覆盖所选业务日）</span></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <input id="nb-date" type="date" value="${esc(defDate)}" style="font:inherit;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text)">
          <input id="nb-angle" type="text" maxlength="120" placeholder="可选切口提示（留空让副会话自己挑）" style="flex:1;min-width:200px;font:inherit;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text)">
          <button type="button" class="tag ok" id="nb-run" style="cursor:pointer;padding:7px 14px">立即生成</button>
        </div>
        <div id="nb-msg" style="font-size:12px;color:var(--dim);margin-top:6px"></div>
      </div>

      <div class="card" style="padding:14px 16px;margin-bottom:14px">
        <div class="k" style="margin-bottom:10px">手账运行记录 · ${entries.length} 页</div>
        ${entries.length ? entries.map((e) => `
          <div style="padding:10px 0;border-bottom:1px solid var(--line)">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:5px">
              <span style="font-weight:700;font-family:var(--mono);color:var(--accent)">${esc(e.bizDate)}</span>
              <span class="tag ${e.status === 'written' ? 'ok' : (e.status === 'failed' ? 'bad' : '')}" style="font-size:11px;padding:1px 8px">${esc(STATUS_ZH[e.status] ?? e.status)}</span>
              <span style="font-size:11px;padding:1px 7px;border-radius:6px;background:var(--surface-2);color:var(--dim)">${esc(SOURCE_ZH[e.source] ?? e.source)}</span>
              ${e.mood ? `<span style="font-size:11px;color:var(--dim)">mood: ${esc(e.mood)}</span>` : ''}
              ${e.title ? `<span style="font-size:12.5px;font-weight:600;color:var(--text)">「${esc(e.title)}」</span>` : ''}
              <span style="margin-left:auto;font-size:11px;color:var(--dim)">${e.informed ? '月白已知' : '待唤醒同步'}</span>
            </div>
            ${e.content ? `<div style="font-size:13px;line-height:1.65;color:var(--text);white-space:pre-wrap">${esc(e.content)}</div>` : ''}
            ${e.psNote ? `<div style="font-size:12px;color:var(--dim);margin-top:4px">P.S. ${esc(e.psNote)}</div>` : ''}
            ${e.skipReason ? `<div style="font-size:12px;color:var(--dim);margin-top:4px">原因：${esc(e.skipReason)}</div>` : ''}
          </div>`).join('') : '<div style="font-size:13px;color:var(--dim)">还没有手账记录。等她自己调 notebook(write) 或在上面手动试跑一天。</div>'}
      </div>

      <div class="card" style="padding:14px 16px">
        <div class="k" style="margin-bottom:10px">零碎小本本（独立存储） · ${jots.length} 条</div>
        ${jots.length ? jots.map((j) => `
          <div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);flex-wrap:wrap">
            <span style="font-family:var(--mono);font-size:12px;color:var(--dim)">${esc(j.bizDate)}</span>
            ${j.mood ? `<span style="font-size:11px;padding:1px 6px;border-radius:6px;background:var(--surface-2);color:var(--dim)">${esc(j.mood)}</span>` : ''}
            <span style="flex:1;min-width:180px;font-size:13px;color:var(--text)">${esc(j.text)}</span>
            <button type="button" class="tag bad" data-nb-del-jot="${esc(j.id)}" style="cursor:pointer;padding:3px 9px;font-size:11px">删除</button>
          </div>`).join('') : '<div style="font-size:13px;color:var(--dim)">小本本还是空的。</div>'}
      </div>
    </div>`);

  const msgEl = body.querySelector('#nb-msg');
  body.querySelector('#nb-run')?.addEventListener('click', async () => {
    const btn = body.querySelector('#nb-run');
    const bizDate = body.querySelector('#nb-date')?.value?.trim() ?? '';
    const angle = body.querySelector('#nb-angle')?.value?.trim() ?? '';
    btn.disabled = true;
    if (msgEl) msgEl.textContent = '副会话正在落笔（约 3~10 秒）…';
    try {
      const res = await api.post('/api/notebook/admin/run', { bizDate, angle, force: true });
      if (msgEl) msgEl.textContent = res?.ok ? (res.status === 'skipped' ? `已停笔：${res.message}` : '写好了！') : `未完成：${res?.error ?? '未知原因'}`;
      await refresh();
    } catch (error) {
      if (msgEl) msgEl.textContent = `出错：${error.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  for (const btn of body.querySelectorAll('[data-nb-del-jot]')) {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/notebook/jots/delete', { id: Number(btn.dataset.nbDelJot) });
        await refresh();
      } catch (error) {
        alert(`删除失败：${error.message}`);
      }
    });
  }
}