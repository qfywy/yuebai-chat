// memory-v2 设置页的数据面板：展示并编辑记忆条目、悬念、摘要、召回与整理记录。
// 由 manifest.json 的 "panel": "public/panel.js" 声明，插件面板会把本模块动态加载进来。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default async function render({ body, api, refresh, state = {} }) {
  let data;
  try {
    const q = state.scope ? `?scope=${encodeURIComponent(state.scope)}` : '';
    data = await api.get(`/api/plugins/memory-v2/content${q}`);
  } catch (error) {
    body.insertAdjacentHTML('beforeend',
      `<div class="card" style="margin-top:14px;padding:14px 16px"><span style="font-size:13px;color:var(--dim)">记忆内容暂不可用（${esc(error.message)}）。如果是刚更新，重启一下控制台并刷新页面即可。</span></div>`);
    return;
  }
  const items = Array.isArray(data.items) ? data.items : [];
  const loops = Array.isArray(data.openLoops) ? data.openLoops : [];
  const digests = Array.isArray(data.digests) ? data.digests : [];
  const scopes = Array.isArray(data.scopes) ? data.scopes : [];
  const recallTraces = Array.isArray(data.recallTraces) ? data.recallTraces : [];
  const digestRuns = Array.isArray(data.digestRuns) ? data.digestRuns : [];
  const stats = data.stats ?? {};
  const countOf = (st) => items.filter((m) => (m.state ?? '事件') === st).length;
  const fmtTs = (ms) => {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const d = new Date(n);
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const REASON_ZH = { idle: '闲时', 'max-chars': '长聊兜底', 'cross-day': '跨天收口', rotate: '轮转前' };
  const totalEstTokens = digestRuns.reduce((s, r) => s + (r.estTokensIn || 0) + (r.estTokensOut || 0), 0);

  const KIND_LABEL = { fact: '事实', rule: '约定', state: '状态', relation: '关系', event: '事件' };
  const pill = (label, val, accent = false) =>
    `<span style="display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;font-size:12px;background:${accent ? '#ffe9c8' : 'var(--surface-2)'};color:${accent ? '#8a4f10' : 'var(--text)'};border:1px solid var(--line)"><span style="color:var(--dim)">${label}</span><b>${val}</b></span>`;

  const rowOf = (m) => {
    const st = m.state ?? '事件';
    const kindText = KIND_LABEL[m.kind] ?? m.kind ?? '';
    return `
      <div data-v2-row data-row-state="${esc(st)}" data-row-text="${esc((m.text ?? '').toLowerCase())}" style="padding:10px 0;border-bottom:1px solid var(--line);display:${st === '常驻' ? 'block' : 'none'}">
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap">
          ${kindText ? `<span style="font-size:11px;padding:1px 7px;border-radius:6px;background:var(--surface-2);color:#7a5628">${esc(kindText)}</span>` : ''}
          ${m.key ? `<span style="font-size:11px;color:var(--dim);font-family:var(--mono)">${esc(m.key)}</span>` : ''}
          ${m.at ? `<span style="font-size:11px;color:var(--dim)">${esc(String(m.at).slice(0, 10))}</span>` : ''}
          <select data-state="${esc(m.id ?? '')}" style="margin-left:auto;font-size:12px;padding:2px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text)">
            ${['常驻', '事件', '归档'].map((s) => `<option ${st === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        <textarea data-item="${esc(m.id ?? '')}" rows="2" style="width:100%;box-sizing:border-box;font:inherit;font-size:13px;line-height:1.6;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--input-bg);color:var(--text);resize:vertical">${esc(m.text ?? '')}</textarea>
      </div>`;
  };

  body.insertAdjacentHTML('beforeend', `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:4px 0 14px">
      <span style="font-size:16px;font-weight:700;color:var(--text-strong);margin-right:4px">记忆内容</span>
      ${pill('常驻', stats.resident ?? 0, true)}
      ${pill('事件', stats.event ?? 0)}
      ${pill('归档', stats.archived ?? 0)}
      ${pill('悬念', stats.openLoops ?? 0)}
      ${pill('按日摘要', `${stats.digests ?? 0} 天`)}
      ${pill('待整理', `${stats.pendingInbox ?? 0} 轮`)}
      ${scopes.length > 1 ? `
        <select id="v2-scope-select" style="margin-left:auto;font:inherit;font-size:12px;padding:4px 10px;border:1px solid var(--line);border-radius:999px;background:var(--input-bg);color:var(--text)">
          ${scopes.map((s) => `<option value="${esc(s.scope)}" ${s.scope === data.scope ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}
        </select>` : `<span style="margin-left:auto;font-size:11px;color:var(--dim);font-family:var(--mono)">${esc(data.scope ?? '')}</span>`}
    </div>

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-bottom:14px">
      <div class="card" style="padding:14px 16px">
        <div class="k" style="margin-bottom:10px">悬着的事 · ${loops.length} 条</div>
        ${loops.length ? loops.map((l) => `
          <div style="padding:8px 0;border-bottom:1px solid var(--line)" data-loop-id="${esc(l.id)}">
            <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
              <input data-loop-title="${esc(l.id)}" value="${esc(l.title)}" style="flex:1;font:inherit;font-size:13px;font-weight:600;padding:4px 8px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg)">
              <select data-loop-status="${esc(l.id)}" style="font-size:12px;padding:3px 7px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text)">
                ${[['open', '进行中'], ['done', '已完成'], ['dropped', '已搁置']].map(([v, label]) => `<option value="${v}" ${l.status === v ? 'selected' : ''}>${label}</option>`).join('')}
              </select>
            </div>
            <textarea data-loop-detail="${esc(l.id)}" rows="2" style="width:100%;box-sizing:border-box;font:inherit;font-size:12.5px;line-height:1.55;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text);resize:vertical">${esc(l.detail ?? '')}</textarea>
          </div>`).join('') : '<div style="font-size:12.5px;color:var(--dim)">当前没有悬着的事</div>'}
      </div>

      <div class="card" style="padding:14px 16px">
        <div class="k" style="margin-bottom:10px">按日摘要 · 最近 ${digests.length} 天</div>
        ${digests.length ? `<div style="max-height:280px;overflow-y:auto;padding-right:4px">${digests.map((d) => `
          <div style="margin-bottom:10px">
            <div style="font-size:11.5px;font-weight:600;color:var(--whale);margin-bottom:4px;font-family:var(--mono)">${esc(d.dayKey)}</div>
            <textarea data-digest-id="${esc(d.id)}" rows="2" style="width:100%;box-sizing:border-box;font:inherit;font-size:12.5px;line-height:1.55;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--input-bg);color:var(--text);resize:vertical">${esc(d.summary ?? '')}</textarea>
          </div>`).join('')}</div>` : '<div style="font-size:12.5px;color:var(--dim)">还没有按日摘要</div>'}
      </div>
    </div>

    <div class="card" style="padding:14px 16px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-bottom:10px;border-bottom:1px solid var(--line)">
        ${['常驻', '事件', '归档'].map((st, idx) => `
          <button type="button" data-v2-tab="${st}" class="tag ${idx === 0 ? 'ok' : ''}" style="cursor:pointer;padding:5px 12px">${st} · ${countOf(st)}</button>`).join('')}
        <input type="search" data-v2-search placeholder="搜索记忆内容…" style="margin-left:auto;width:200px;max-width:100%;font:inherit;font-size:12.5px;padding:5px 10px;border:1px solid var(--line);border-radius:999px;background:var(--bg);color:var(--text)">
      </div>
      <div data-v2-list style="max-height:480px;overflow-y:auto;padding-right:4px">
        ${items.map(rowOf).join('')}
      </div>
    </div>

    <div class="row" style="margin:14px 0 0;align-items:center">
      <button type="button" class="tag ok" data-v2-save data-scope="${esc(data.scope ?? '')}" style="cursor:pointer;padding:8px 20px">保存记忆内容</button>
      <span data-role="content-msg" style="font-size:12px;color:var(--dim)">直接写入 SQLite 并同步 FTS5 索引，下一轮生效</span>
    </div>

    <details class="card" style="margin-top:16px;padding:12px 16px">
      <summary style="cursor:pointer;font-weight:600;font-size:13.5px;color:var(--text);user-select:none">
        🔍 召回透视与整理小账本
        <span style="font-weight:400;font-size:12px;color:var(--dim);margin-left:8px">最近召回 ${recallTraces.length} 次 · 整理记录 ${digestRuns.length} 次${totalEstTokens ? `（估算累计约 ${totalEstTokens.toLocaleString('zh-CN')} token）` : ''}</span>
      </summary>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-top:12px">
        <div>
          <div class="k" style="margin-bottom:8px">最近 15 次召回命中（判断是否误触发）</div>
          ${recallTraces.length ? `<div style="max-height:320px;overflow-y:auto;padding-right:4px">${recallTraces.map((tr) => `
            <div style="padding:8px 0;border-bottom:1px solid var(--line);font-size:12.5px">
              <div style="display:flex;gap:8px;align-items:center;color:var(--dim);font-size:11.5px;margin-bottom:4px">
                <span style="font-family:var(--mono)">${esc(fmtTs(tr.at))}</span>
                <span>注入 ${tr.chars} 字</span>
                <span>命中 ${tr.hits.length} 条</span>
              </div>
              <div style="color:var(--text-strong);margin-bottom:4px">问：${esc(tr.query)}</div>
              ${tr.hits.map((h) => `<div style="color:var(--dim);padding-left:8px;border-left:2px solid var(--whale-soft);margin-top:2px">${h.at ? `[${esc(String(h.at).slice(5, 10))}] ` : ''}${esc(h.text)}</div>`).join('')}
            </div>`).join('')}</div>` : '<div style="font-size:12.5px;color:var(--dim)">还没有召回命中记录（普通闲聊会被门控直接跳过，记 0 条）。</div>'}
        </div>

        <div>
          <div class="k" style="margin-bottom:8px">最近 15 次后台整理小账本（DSH Flash）</div>
          ${digestRuns.length ? `<div style="max-height:320px;overflow-y:auto;padding-right:4px">${digestRuns.map((r) => `
            <div style="padding:8px 0;border-bottom:1px solid var(--line);font-size:12.5px">
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:3px">
                <span style="font-family:var(--mono);font-size:11.5px;color:var(--dim)">${esc(fmtTs(r.at))}</span>
                <span class="tag ${r.status === 'ok' ? 'ok' : 'bad'}" style="font-size:11px;padding:1px 7px">${esc(REASON_ZH[r.reason] ?? (r.reason || '整理'))}${r.status === 'ok' ? '' : ` · ${r.status}`}</span>
                <span style="font-size:11.5px;color:var(--dim)">${r.turns} 轮 · ${(r.ms / 1000).toFixed(1)}s</span>
              </div>
              <div style="font-size:12px;color:var(--text)">
                记忆 +${r.added} / 合并 ${r.deduped} / 覆写 ${r.superseded} · 悬念 ${r.loopsChanged}
                <span style="color:var(--dim);margin-left:6px">≈ 输入 ${r.estTokensIn} / 输出 ${r.estTokensOut} tok</span>
              </div>
            </div>`).join('')}</div>` : '<div style="font-size:12.5px;color:var(--dim)">本次升级后尚未触发新的后台整理，下次自动整理起会自动记账。</div>'}
        </div>
      </div>
    </details>`);

  body.querySelector('#v2-scope-select')?.addEventListener('change', async (e) => {
    state.scope = e.target.value;
    await refresh();
  });

  // 标签切换 + 实时搜索过滤（只显隐，不丢已编辑的文本框内容）
  let currentTab = '常驻';
  const applyFilter = () => {
    const q = (body.querySelector('[data-v2-search]')?.value ?? '').trim().toLowerCase();
    for (const row of body.querySelectorAll('[data-v2-row]')) {
      const matchTab = row.dataset.rowState === currentTab;
      const textVal = (row.querySelector('[data-item]')?.value ?? row.dataset.rowText ?? '').toLowerCase();
      const matchSearch = !q || textVal.includes(q);
      row.style.display = (matchTab && matchSearch) ? 'block' : 'none';
    }
  };
  for (const tabBtn of body.querySelectorAll('[data-v2-tab]')) {
    tabBtn.addEventListener('click', () => {
      currentTab = tabBtn.dataset.v2Tab;
      for (const b of body.querySelectorAll('[data-v2-tab]')) {
        b.classList.toggle('ok', b === tabBtn);
      }
      applyFilter();
    });
  }
  body.querySelector('[data-v2-search]')?.addEventListener('input', applyFilter);

  body.querySelector('[data-v2-save]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const msg = body.querySelector('[data-role="content-msg"]');
    const payloadItems = [...body.querySelectorAll('[data-item]')].map((area) => {
      const stateEl = body.querySelector(`[data-state="${area.dataset.item}"]`);
      return { id: area.dataset.item, text: area.value, state: stateEl?.value ?? '事件' };
    });
    const openLoops = [...body.querySelectorAll('[data-loop-id]')].map((el) => {
      const lid = el.dataset.loopId;
      return {
        id: lid,
        title: body.querySelector(`[data-loop-title="${lid}"]`)?.value ?? '',
        detail: body.querySelector(`[data-loop-detail="${lid}"]`)?.value ?? '',
        status: body.querySelector(`[data-loop-status="${lid}"]`)?.value ?? 'open',
      };
    });
    const digestPayload = [...body.querySelectorAll('[data-digest-id]')].map((area) => ({
      id: Number(area.dataset.digestId),
      summary: area.value,
    }));
    try {
      btn.disabled = true;
      const res = await api.post('/api/plugins/memory-v2/content', {
        scope: btn.dataset.scope ?? '',
        items: payloadItems,
        openLoops,
        digests: digestPayload,
      });
      if (msg) msg.textContent = `已保存（条目改 ${res.updatedItems ?? 0}，悬念 ${res.updatedLoops ?? 0}，摘要 ${res.updatedDigests ?? 0}）`;
    } catch (error) {
      if (msg) msg.textContent = `保存失败：${error.message}`;
    } finally {
      btn.disabled = false;
    }
  });
}