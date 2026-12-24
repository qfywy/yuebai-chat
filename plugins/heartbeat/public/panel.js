// heartbeat 设置页的数据面板：查看/手动添加/取消闹钟与清空记录。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default async function render({ body, api, refresh }) {
  let data;
  try {
    data = await api.get('/api/plugins/heartbeat/alarms');
  } catch (error) {
    body.insertAdjacentHTML('beforeend',
      `<div class="card" style="margin-top:14px;padding:14px 16px"><span style="font-size:13px;color:var(--dim)">闹钟数据读不到（${esc(error.message)}）。重启一下控制台并刷新即可。</span></div>`);
    return;
  }

  const pending = Array.isArray(data.pending) ? data.pending : [];
  const history = Array.isArray(data.history) ? data.history : [];
  const STATUS_ZH = { fired: '已叫醒', cancelled: '已取消', expired: '已过期', failed: '未唤醒' };

  body.insertAdjacentHTML('beforeend', `
    <div id="hb-wrap">
      <div class="card" style="padding:14px 16px;margin-bottom:14px">
        <div class="k" style="margin-bottom:8px">手动添一个闹钟 <span style="font-weight:400;font-size:12px;color:var(--dim)">（和月白自己定的共用同一张表，15 秒内自动生效）</span></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="hb-mode" style="font:inherit;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text)">
            <option value="after">多少分钟后</option>
            <option value="at">北京时间定点</option>
          </select>
          <input id="hb-after" type="number" min="1" max="4320" value="30" placeholder="分钟" style="width:92px;font:inherit;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text)">
          <input id="hb-at" type="time" value="22:30" hidden style="width:120px;font:inherit;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text)">
          <input id="hb-note" type="text" maxlength="120" placeholder="留给她的便条（如：提醒我早点睡）" style="flex:1;min-width:180px;font:inherit;font-size:13px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text)">
          <button type="button" class="tag ok" id="hb-add" style="cursor:pointer;padding:7px 14px">添加闹钟</button>
        </div>
        <div id="hb-msg" style="font-size:12px;color:var(--dim);margin-top:6px"></div>
      </div>

      <div class="card" style="padding:14px 16px;margin-bottom:14px">
        <div class="k" style="margin-bottom:10px">待响闹钟 · ${pending.length} 个</div>
        ${pending.length ? pending.map((a) => `
          <div style="display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--line);flex-wrap:wrap">
            <span style="font-weight:700;font-size:14px;color:var(--accent);font-family:var(--mono)">${esc(a.fireShort)}</span>
            <span class="tag ok" style="font-size:11px;padding:2px 8px">${esc(a.remainText)}</span>
            <span style="font-size:11px;padding:2px 7px;border-radius:6px;background:var(--surface-2);color:var(--dim)">${a.source === 'user' ? '手动设定' : '月白自定'}</span>
            <span style="flex:1;min-width:160px;font-size:13px;color:var(--text)">${esc(a.note || '（无便条）')}</span>
            <button type="button" class="tag bad" data-hb-cancel="${esc(a.id)}" style="cursor:pointer;padding:4px 10px;font-size:12px">取消</button>
          </div>`).join('') : '<div style="font-size:13px;color:var(--dim)">目前没有挂着的闹钟。聊到想过会儿叫醒她的事，她自己就会定。</div>'}
      </div>

      ${history.length ? `
      <details class="card" style="padding:12px 16px">
        <summary style="cursor:pointer;font-weight:600;font-size:13px;color:var(--text);display:flex;align-items:center;gap:8px;user-select:none">
          <span>最近记录 · ${history.length} 条</span>
          <button type="button" class="tag" id="hb-clear" style="margin-left:auto;cursor:pointer;font-size:11px;padding:2px 8px">清空记录</button>
        </summary>
        <div style="margin-top:10px">
          ${history.map((a) => `
            <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--line);font-size:12.5px;color:var(--dim);flex-wrap:wrap">
              <span style="font-family:var(--mono)">${esc(a.fireShort)}</span>
              <span class="tag" style="font-size:11px;padding:1px 7px">${esc(STATUS_ZH[a.status] ?? a.status)}</span>
              <span style="flex:1;color:var(--text)">${esc(a.note || '（无便条）')}${a.reason ? ` · ${esc(a.reason)}` : ''}</span>
            </div>`).join('')}
        </div>
      </details>` : ''}
    </div>`);

  const modeEl = body.querySelector('#hb-mode');
  const afterEl = body.querySelector('#hb-after');
  const atEl = body.querySelector('#hb-at');
  const noteEl = body.querySelector('#hb-note');
  const msgEl = body.querySelector('#hb-msg');

  modeEl?.addEventListener('change', () => {
    const isAt = modeEl.value === 'at';
    afterEl.hidden = isAt;
    atEl.hidden = !isAt;
  });

  body.querySelector('#hb-add')?.addEventListener('click', async () => {
    try {
      const payload = { note: noteEl.value.trim() };
      if (modeEl.value === 'at') payload.at = atEl.value;
      else payload.afterMinutes = Number(afterEl.value);
      const res = await api.post('/api/plugins/heartbeat/alarms', payload);
      if (msgEl) msgEl.textContent = res.message ?? '已添加';
      await refresh();
    } catch (error) {
      if (msgEl) msgEl.textContent = `没加上：${error.message}`;
    }
  });

  for (const btn of body.querySelectorAll('[data-hb-cancel]')) {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/plugins/heartbeat/cancel', { id: btn.dataset.hbCancel });
        await refresh();
      } catch (error) {
        alert(`取消失败：${error.message}`);
      }
    });
  }

  body.querySelector('#hb-clear')?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await api.post('/api/plugins/heartbeat/clear-history', {});
      await refresh();
    } catch (error) {
      alert(`清空失败：${error.message}`);
    }
  });
}