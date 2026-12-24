// toys 设置页的数据面板：零食罐、消消井字棋、涂鸦墙总览与操作。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default async function render({ body, api, refresh }) {
  let data;
  try {
    data = await api.get('/api/toys/overview');
  } catch (error) {
    body.insertAdjacentHTML('beforeend',
      `<div class="card" style="margin-top:14px;padding:14px 16px"><span style="font-size:13px;color:var(--dim)">玩具数据读不到（${esc(error.message)}）。重启控制台并刷新即可。</span></div>`);
    return;
  }
  const snack = data.snack ?? { presets: [], maxCapacity: 8, items: [], logs: [] };
  const doodle = data.doodle ?? { total: 0, doodles: [] };
  const ttt = data.ttt ?? { status: 'idle', userPieces: [], agentPieces: [], stats: { userWins: 0, agentWins: 0 } };

  const cellHtml = (n) => {
    const isU = (ttt.userPieces ?? []).includes(n);
    const isA = (ttt.agentPieces ?? []).includes(n);
    const fade = n === ttt.nextVanishUser || n === ttt.nextVanishAgent;
    const bg = isA ? 'var(--whale-soft)' : (isU ? 'var(--accent-soft)' : 'var(--input-bg)');
    const col = isA ? 'var(--whale)' : (isU ? 'var(--accent)' : 'var(--dim-soft)');
    const mark = isA ? 'O' : (isU ? 'X' : String(n));
    return `<button type="button" data-ttt-pos="${n}" style="height:44px;border:${fade ? '1.5px dashed' : '1px solid'} var(--line);border-radius:8px;background:${bg};color:${col};font-weight:700;font-size:15px;opacity:${fade ? '0.52' : '1'};cursor:pointer">${mark}</button>`;
  };

  body.insertAdjacentHTML('beforeend', `
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px">
      <div class="card" style="padding:14px 16px">
        <div class="k" style="margin-bottom:8px">桌角小零食罐 · ${(snack.items ?? []).length}/${snack.maxCapacity ?? 8}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
          ${(snack.presets ?? []).map((p) => `<button type="button" class="tag" data-snack-feed="${esc(p.name)}" style="cursor:pointer">+ ${esc(p.name)}</button>`).join('')}
        </div>
        <div style="font-size:12.5px;color:var(--text);margin-bottom:8px">
          罐内：${(snack.items ?? []).length ? (snack.items ?? []).map((it) => `<span style="display:inline-block;margin:2px 4px 2px 0;padding:2px 8px;border-radius:999px;background:var(--surface-2);font-size:12px">${esc(it.name)}</span>`).join('') : '<span style="color:var(--dim)">空空如也</span>'}
        </div>
        <div style="font-size:12px;color:var(--dim);line-height:1.6">
          ${(snack.logs ?? []).slice(0, 4).map((l) => `<div>· ${l.type === 'eat' ? '月白摸走' : '投喂'} ${esc(l.item)}${l.comment ? `「${esc(l.comment)}」` : ''}</div>`).join('') || '暂无记录'}
        </div>
      </div>

      <div class="card" style="padding:14px 16px">
        <div class="k" style="margin-bottom:8px">消消井字棋 · 战绩 月白 ${ttt.stats?.agentWins ?? 0} : ${ttt.stats?.userWins ?? 0} 老大</div>
        <div style="display:grid;grid-template-columns:repeat(3,48px);gap:6px;margin-bottom:10px">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(cellHtml).join('')}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <button type="button" class="tag ok" id="ttt-nudge" style="cursor:pointer;padding:5px 12px">喊她下棋</button>
          <button type="button" class="tag" id="ttt-reset" style="cursor:pointer;padding:5px 10px">重开</button>
          <span id="ttt-msg" style="font-size:12px;color:var(--dim)">${ttt.status === 'finished' ? (ttt.winner === 'agent' ? '月白赢了' : '你赢了') : (ttt.turn === 'agent' ? '轮到月白' : '轮到你')}</span>
        </div>
      </div>

      <div class="card" style="padding:14px 16px">
        <div class="k" style="margin-bottom:8px">SVG 涂鸦墙 · ${doodle.total ?? 0} 幅</div>
        ${(doodle.doodles ?? []).length ? `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:8px">${(doodle.doodles ?? []).slice(0, 6).map((d) => `
          <div style="border:1px solid var(--line);border-radius:10px;padding:6px;background:var(--input-bg);text-align:center">
            <img src="${esc(d.svgUrl)}" alt="doodle" style="width:76px;height:76px;display:block;margin:0 auto">
            <div style="font-size:11px;color:var(--text);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${d.isGuessGame && !d.revealed ? '🔒 猜猜画的啥' : esc(d.title || '')}</div>
          </div>`).join('')}</div>` : '<div style="font-size:12.5px;color:var(--dim)">画纸还是白的，等她兴起时画一张吧。</div>'}
      </div>
    </div>`);

  for (const btn of body.querySelectorAll('[data-snack-feed]')) {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/toys/snack/feed', { name: btn.dataset.snackFeed });
        await refresh();
      } catch (error) {
        alert(error.message);
      }
    });
  }
  for (const btn of body.querySelectorAll('[data-ttt-pos]')) {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/toys/ttt/move', { pos: Number(btn.dataset.tttPos) });
        await refresh();
      } catch (error) {
        const m = body.querySelector('#ttt-msg');
        if (m) m.textContent = error.message;
      }
    });
  }
  body.querySelector('#ttt-reset')?.addEventListener('click', async () => {
    await api.post('/api/toys/ttt/reset', {});
    await refresh();
  });
  body.querySelector('#ttt-nudge')?.addEventListener('click', async () => {
    const m = body.querySelector('#ttt-msg');
    if (m) m.textContent = '正在喊她…';
    try {
      const res = await api.post('/api/toys/ttt/nudge', {});
      if (m) m.textContent = res?.ok ? (res.message || '已喊她') : (res?.error || '喊不到');
    } catch (error) {
      if (m) m.textContent = error.message;
    }
  });
}