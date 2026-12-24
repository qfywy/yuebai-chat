// 总览面板：一眼看全「桥活着吗、连上了吗、花掉多少、刚才说了什么」。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const money = (v) => `¥${(Number(v) || 0).toFixed(6)}`;
const num = (v) => (Number(v) || 0).toLocaleString('zh-CN');

function timeOf(ms) {
  if (!Number.isFinite(Number(ms))) return '—';
  const d = new Date(Number(ms));
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
    + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export default {
  id: 'overview',
  title: '总览',
  order: 1,

  async render(el, api) {
    let disposed = false;
    let timer = null;

    el.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <h1 style="margin-bottom:4px">总览</h1>
          <div class="sub" id="ov-sub" style="margin-bottom:0">读取中…</div>
        </div>
        <button type="button" class="act" id="ov-diag-btn" title="按需探查桥、网关、DSH、MCP、白名单与 Preset">一键排查</button>
      </div>
      <div id="health-banner" style="margin-top:12px"></div>
      <div id="ov-diag" style="display:none;margin:12px 0"></div>
      <div id="ov-body"></div>
    `;

    const body = el.querySelector('#ov-body');
    const sub = el.querySelector('#ov-sub');
    const banner = el.querySelector('#health-banner');
    const diagBtn = el.querySelector('#ov-diag-btn');
    const diagBox = el.querySelector('#ov-diag');

    diagBtn.addEventListener('click', async () => {
      diagBtn.disabled = true;
      diagBtn.textContent = '排查中…';
      diagBox.style.display = '';
      diagBox.innerHTML = '<div class="card"><div class="k">链路自检</div><div style="font-size:13px;color:var(--dim)">正在逐项探查，请稍候…</div></div>';
      try {
        const res = await api.get('/api/diagnose');
        if (disposed) return;
        const s = res.summary ?? {};
        const headTag = s.fail
          ? `<span class="tag bad">发现 ${s.fail} 项异常</span>`
          : s.warn
            ? `<span class="tag">有 ${s.warn} 项提醒</span>`
            : '<span class="tag ok">全部正常</span>';
        const rows = (res.items ?? []).map((it) => {
          const badge = it.status === 'ok'
            ? '<span class="tag ok">正常</span>'
            : it.status === 'warn'
              ? '<span class="tag">提醒</span>'
              : '<span class="tag bad">异常</span>';
          return `<tr>
            <th style="width:116px">${esc(it.title)}</th>
            <td style="width:66px">${badge}</td>
            <td class="wrap">${esc(it.detail)}${it.fix ? `<div class="n" style="color:var(--text-strong);margin-top:3px">建议：${esc(it.fix)}</div>` : ''}</td>
          </tr>`;
        }).join('');
        diagBox.innerHTML = `
          <div class="card" style="padding:14px 16px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px">
              <div style="display:flex;align-items:center;gap:8px"><span class="k" style="margin:0">一键排查结果</span>${headTag}</div>
              <button type="button" class="act" id="ov-diag-close" style="padding:3px 10px;font-size:12px">收起</button>
            </div>
            <div class="tbl-wrap"><table>${rows}</table></div>
          </div>`;
        diagBox.querySelector('#ov-diag-close')?.addEventListener('click', () => {
          diagBox.style.display = 'none';
        });
      } catch (error) {
        diagBox.innerHTML = `<div class="msg bad show">排查失败：${esc(error.message)}</div>`;
      } finally {
        diagBtn.disabled = false;
        diagBtn.textContent = '一键排查';
      }
    });

    async function draw() {
      if (disposed) return;
      let snap;
      try {
        snap = await api.get('/api/snapshot');
      } catch (error) {
        body.innerHTML = `<div class="msg bad show">拉不到状态：${esc(error.message)}</div>`;
        return;
      }

      const bridge = snap.bridge ?? {};
      const gw = snap.gateway ?? {};
      const dsh = snap.dsh ?? {};
      const wiring = snap.wiring ?? {};
      const wake = snap.wake ?? {};
      const cost = snap.cost ?? {};
      const allowAll = snap.access?.allow ?? {};
      const activePlatform = snap.access?.activePlatform ?? null;
      // 名单按平台分组（allow.onebot11.private）；老的扁平结构也认。
      const allow = (allowAll.private || allowAll.groups)
        ? allowAll
        : (allowAll[activePlatform ?? ''] ?? {});

      const priv = (allow.private ?? []).length;
      const groups = (allow.groups ?? []).length;
      const accessText = priv || groups
        ? `私聊 ${priv} 人 / 群 ${groups} 个`
        : snap.access?.allowAllWhenEmpty
          ? '名单空 + 全部放行'
          : '名单空（谁都不理）';

      const proactive = wake?.proactive?.enabled ? '开' : '关';
      const resident = String(wake?.resident ?? '').trim();

      // 健康横幅：只在「有问题」「快照过期」「代码更新」或「预算提醒」时出现。正常时一个字都不占。
      banner.innerHTML = renderHealthBanner(snap.health, bridge.running)
        + renderStaleBanner(snap.codeState)
        + renderBudgetBanner(snap.budget);

      // WS 的真实状态 —— 这是「桥活着但她不理人」时第一个该看的地方
      const wsDetail = snap.health?.parts?.adapter?.detail ?? null;
      // 有 state 才是「连接类」adapter（QQ 那种 WS）。网页窗口只给 note，没有帧可看。
      const hasState = Boolean(wsDetail?.state);
      const wsLabel = hasState
        ? ({
            connected: '已连接',
            reconnecting: '重连中',
            connecting: '连接中',
            stopped: '已停止',
            idle: '空闲',
          }[wsDetail.state] ?? '未上报')
        : '不上报';

      const wsOk = wsDetail?.state === 'connected' && !wsDetail?.stale;
      // 不上报不是故障：网页窗口本来就没有 WS 帧可看，别拿红条吓人
      const wsClass = hasState ? (wsOk ? 'ok' : 'bad') : '';
      const wsNote = !wsDetail
        ? '这个 adapter 不上报连接状态'
        : !hasState
          ? esc(wsDetail.note ?? '这个 adapter 不上报连接状态')
          : (wsDetail.state === 'connected'
              ? `最近一帧 ${Math.round((Number(wsDetail.lastFrameAgoMs) || 0) / 1000)}s 前 · 看门狗 ${Math.round((Number(wsDetail.deadlineMs) || 0) / 1000)}s`
              : `${wsDetail.why ? esc(wsDetail.why) + ' · ' : ''}已持续 ${Math.round((Number(wsDetail.sinceMs) || 0) / 1000)}s${wsDetail.retries ? ` · 重试 ${wsDetail.retries} 次` : ''}`);

      const dshDetail = snap.health?.parts?.agent?.detail ?? null;
      const pumpLabel = {
        live: '有数据',
        connecting: '等待数据',
        reconnecting: '重连中',
        starting: '启动中',
      }[dshDetail?.pumpState] ?? dshDetail?.pumpState;
      const dshNote = dshDetail
        ? `事件流 ${esc(pumpLabel ?? '—')}${dshDetail.pumpErrors ? `（失败 ${dshDetail.pumpErrors} 次）` : ''}`
        : (dsh.url ? esc(dsh.url) : '还没发现端口');

      body.innerHTML = `
        <h2>进程与连接</h2>
        <div class="cards cols-4">
          <div class="card">
            <div class="k">桥接进程</div>
            <div class="v ${bridge.running ? 'ok' : 'bad'}">${bridge.running ? '运行中' : '未运行'}</div>
            <div class="n">${bridge.pid ? `guard ${bridge.pid}${bridge.stale ? ' · 陈旧 pid' : ''}` : '没有 pid 文件'}</div>
          </div>
          <div class="card">
            <div class="k">${wiring.adapter === 'webchat' ? '窗口服务' : '平台连接（WS）'}</div>
            <div class="v ${wsClass}">${wsLabel}${wsDetail?.stale ? '（僵死）' : ''}</div>
            <div class="n">${wsNote}</div>
          </div>
          <div class="card">
            <div class="k">网关通道</div>
            <div class="v ${gw.ok ? 'ok' : 'bad'}">${gw.ok ? '正常' : '不通'}</div>
            <div class="n">127.0.0.1:${gw.port ?? '—'}${gw.status ? ` · HTTP ${gw.status}` : ''}${gw.error ? ` · ${esc(gw.error)}` : ''}</div>
          </div>
          <div class="card">
            <div class="k">DSH 引擎</div>
            <div class="v ${dsh.port ? 'ok' : 'warn'}">${dsh.port ? `:${dsh.port}` : '未知'}</div>
            <div class="n">${dshNote}</div>
          </div>
        </div>

        <h2>花费概览</h2>
        <div class="cards cols-3">
          <div class="card">
            <div class="k">最近一天（${esc(cost.today?.date ?? '—')}）</div>
            <div class="v">${cost.today?.costText ?? money(0)}</div>
            <div class="n">${num(cost.today?.turns)} 轮 · ${num(cost.today?.tokens)} token</div>
          </div>
          <div class="card">
            <div class="k">近 7 天</div>
            <div class="v">${cost.last7?.costText ?? money(0)}</div>
            <div class="n">${num(cost.last7?.turns)} 轮 · ${num(cost.last7?.tokens)} token</div>
          </div>
          <div class="card">
            <div class="k">累计</div>
            <div class="v">${cost.total?.costText ?? money(0)}</div>
            <div class="n">${num(cost.total?.turns)} 轮 · ${num(cost.total?.tokens)} token</div>
          </div>
        </div>

        <div class="two-col" style="margin-top:22px">
          <div>
            <h2 style="margin-top:0">当前接线</h2>
            <div class="tbl-wrap">
              <table>
                <tr><th style="width:96px">链路</th><td class="mono">${esc(wiring.adapter)} → ${esc(wiring.agent)} → ${esc(wiring.policy)}<div class="n">合并窗口 ${wiring.aggregateMs} ms</div></td></tr>
                <tr><th>模型 / 卡</th><td class="mono">${esc(wiring.model ?? '—')}<div class="n">${esc(wiring.preset ?? '（没有 preset）')}</div></td></tr>
                <tr><th>发送权</th><td>${wiring.sendMode === 'mcp' ? '模型手上（MCP）' : 'core 直接发'}<div class="n">${wiring.sendMode === 'mcp' ? '不调 send 就是这一轮不说' : '生成完就发'}</div></td></tr>
                <tr><th>主动与提示</th><td>主动 ${proactive}<div class="n">hint 门槛 ${Math.round((Number(wake?.hintAfterMs) || 0) / 1000)}s · 常驻 ${resident ? `${resident.length} 字` : '空'}</div></td></tr>
                <tr><th>白名单</th><td>${esc(accessText)}<div class="n">改动即时生效</div></td></tr>
              </table>
            </div>
          </div>
          <div>
            <h2 style="margin-top:0">最近一轮</h2>
            ${renderLastTurn(snap.lastTurn)}
          </div>
        </div>
        ${renderDropped(snap.droppedPending)}
      `;

      sub.textContent = `更新于 ${timeOf(snap.at)} · 账本共 ${snap.turnCount ?? 0} 轮 · 每 5 秒刷新`;
    }

    await draw();
    timer = setInterval(draw, 5000);

    return () => {
      disposed = true;
      if (timer) clearInterval(timer);
    };
  },
};

function renderHealthBanner(health, bridgeRunning) {
  if (!health) return '';
  const ageMs = Number(health.ageMs) || 0;
  // 三个周期没更新 = 写快照的那一方已经不正常了。这时境内所有字段都不可信，
  // 包括「degraded: false」—— 一份停止更新的「一切正常」比没有更误导。
  if (ageMs > 45_000) {
    return `<div class="msg bad show">健康快照 ${Math.round(ageMs / 1000)} 秒没更新 —— ${
      bridgeRunning ? '桥在跑但没在写，可能卡死了' : '桥已经不在了，这是它最后留下的状态'
    }</div>`;
  }
  if (!health.degraded) return '';
  return `<div class="msg bad show">⚠️ ${(health.problems ?? []).map(esc).join('<br>')}</div>`;
}

function renderStaleBanner(cs) {
  if (!cs || (!cs.bridgeStale && !cs.consoleStale)) return '';
  const parts = [];
  if (cs.bridgeStale) {
    const sample = (cs.bridgeUpdatedFiles ?? []).slice(0, 3).map(esc).join('、');
    parts.push(`桥代码已更新，请到左侧「控制」页点一次重启生效${sample ? `（${sample}）` : ''}`);
  }
  if (cs.consoleStale) {
    const sample = (cs.consoleUpdatedFiles ?? []).slice(0, 3).map(esc).join('、');
    parts.push(`控制台后端已更新，请到左侧「启停与日志」页点「重启控制台」生效${sample ? `（${sample}）` : ''}`);
  }
  return `<div class="msg show" style="background:var(--warn-bg);border-color:var(--warn-bd);color:var(--text-strong);margin-top:8px">🟠 ${parts.join('；')}</div>`;
}

function renderBudgetBanner(b) {
  if (!b || (!b.dailyOver && !b.monthlyOver)) return '';
  const sym = b.symbol ?? '¥';
  const bits = [];
  if (b.dailyOver) bits.push(`今日花费 ${sym}${Number(b.todayCost || 0).toFixed(4)} 已达日预算 ${sym}${b.daily}`);
  if (b.monthlyOver) bits.push(`本月花费 ${sym}${Number(b.monthCost || 0).toFixed(4)} 已达月预算 ${sym}${b.monthly}`);
  return `<div class="msg show" style="background:var(--warn-bg);border-color:var(--warn-bd);color:var(--text-strong);margin-top:8px">💰 预算提醒：${bits.join('；')}（仅提醒，不会中断聊天）</div>`;
}

/**
 * 「分条」那一行。账本里的 parts 从数字改成了对象数组，这里两种都得认 ——
 * 旧账本是数字、新账本是数组，翻历史时不能一边显示「2 条」一边蹦出 [object Object]。
 */
function partSummary(parts, hinted) {
  const isList = Array.isArray(parts);
  const list = isList ? parts : [];
  const count = isList ? parts.length : Number(parts) || 0;
  const stickers = list.filter((p) => p?.type === 'sticker').length;
  // ok 为 null 表示「send 抛错了，没确认送达」—— 这不是「没发」，要单独标出来。
  const unconfirmed = list.filter((p) => p && p.ok !== true).length;
  const bits = [`${count} 条`];
  if (stickers) bits.push(`含 ${stickers} 张表情`);
  if (unconfirmed) bits.push(`<span class="tag bad">${unconfirmed} 条未确认</span>`);
  if (hinted) bits.push('带 hint');
  return bits.join(' · ');
}

function renderLastTurn(turn) {
  if (!turn) {
    return '<div class="empty">账本里还没有记录 —— 还没跑过一轮，或者这一轮还没落盘。</div>';
  }
  const rows = [
    ['时间', timeOf(Date.parse(turn.at))],
    ['会话', `<span class="mono">${esc(turn.key)}</span>${turn.memoryKey && turn.memoryKey !== turn.key
      ? `<div class="n">记忆身份 <span class="mono">${esc(turn.memoryKey)}</span></div>` : ''}`],
    ['唤醒原因', esc(turn.wakeReason ?? 'default')],
    ['收到', `${esc(turn.in)}${turn.inCount > 1 ? ` <span class="tag">合并 ${turn.inCount} 条</span>` : ''}`],
    ['结局', outcomeTag(turn)],
    ['回复', turn.silent ? '<span class="tag">没说话</span>' : esc(turn.out)],
    ['分条', partSummary(turn.parts, turn.hinted)],
    ['用量', `${num(turn.inTokens)} 输入 / ${num(turn.tokens)} 总 · ${money(turn.cost)}`],
    ['耗时', `${((Number(turn.ms) || 0) / 1000).toFixed(1)} 秒${turn.overLeased ? ' · 租约超时' : ''}`],
  ];
  if (turn.error) rows.push(['错误', `<span class="tag bad">${esc(turn.error)}</span>`]);

  return `<div class="tbl-wrap"><table>${rows
    .map(([k, v]) => `<tr><th style="width:92px">${k}</th><td class="wrap">${v}</td></tr>`)
    .join('')}</table></div>`;
}

/** 结局的中文说法。沉默和故障必须一眼能分开 —— 这是这四个字存在的全部理由。 */
function outcomeTag(turn) {
  const o = String(turn.outcome ?? '');
  if (!o) return turn.silent ? '<span class="tag">没说</span>' : '<span class="tag">已发送</span>';
  if (o === 'sent') return `<span class="tag">已发送</span>${turn.partial ? ' <span class="tag">部分未确认</span>' : ''}`;
  if (o === 'silent') return '<span class="tag">她这轮没说（工具在场）</span>';
  if (o === 'empty_send') return '<span class="tag bad">调了 send 却没写内容</span>';
  if (o === 'tool_unavailable') {
    const when = turn.mcpAliveBefore === false ? '起轮时就没连上' : '中途断了';
    return `<span class="tag bad">工具不可用（${esc(when)}）</span>`;
  }
  if (o === 'deliver_failed') return '<span class="tag bad">投递失败</span>';
  return `<span class="tag">${esc(o)}</span>`;
}

/** 崩溃时来不及回、最后被时间闸丢掉的那几条。只提示，不提供「补回」——那是人的决定。 */
function renderDropped(dropped) {
  const batches = Array.isArray(dropped?.batches) ? dropped.batches : [];
  const total = batches.reduce((n, b) => n + (Number(b?.count) || 0), 0);
  if (!total) return '';
  const lines = batches.slice(0, 5).map((b) => {
    const ago = Math.round((Number(b?.ageMs) || 0) / 60000);
    const sample = (b.texts ?? []).map((t) => `「${esc(t)}」`).join(' ');
    return `<li><span class="mono">${esc(b.key)}</span> · ${num(b.count)} 条 · 约 ${ago} 分钟前<br>${sample}</li>`;
  }).join('');
  return `
    <h2>崩溃前没来得及回</h2>
    <div class="card" style="grid-column:1 / -1">
      <div class="k">共 ${num(total)} 条（超过 ${Math.round((Number(dropped?.ttlMs) || 0) / 60000)} 分钟的被丢掉）</div>
      <div class="n">这些不会自动补回 —— 隔了这么久再回一句话，比不回更奇怪。要提就自己提。</div>
      <ul style="margin:8px 0 0 18px;padding:0;font-size:12px;line-height:1.7">${lines}</ul>
      <div class="n" style="margin-top:6px">记录时间：${esc(timeOf(Date.parse(dropped?.at ?? '')))}</div>
    </div>`;
}
