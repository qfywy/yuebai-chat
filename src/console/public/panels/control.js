// 启停 + 实时日志。日志每 2 秒拉一次尾部，滚到底就自动跟，往上滚过就不打扰你。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default {
  id: 'control',
  title: '启停与日志',
  order: 5,

  async render(el, api) {
    let disposed = false;
    let timer = null;

    el.innerHTML = `
      <h1>启停与日志</h1>
      <div class="sub" id="ctl-sub">读取中…</div>
      <div id="ctl-msg" class="msg"></div>

      <div class="sticky-bar">
        <button class="act primary" id="b-start">启动桥</button>
        <button class="act" id="b-restart">重启桥</button>
        <button class="act danger" id="b-stop">停止桥</button>
        <span style="width:1px;height:18px;background:var(--line);margin:0 2px"></span>
        <button class="act" id="b-restart-console" title="重载控制台后端 API 路由（不影响桥与聊天）">重启控制台</button>
        <span class="sb-meta" id="ctl-state"></span>
      </div>

      <div class="panel-card" style="padding-bottom:14px">
        <div class="panel-card-head">
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
            <span class="panel-card-title">实时日志</span>
            <div class="seg">
              <button type="button" data-kind="bridge">技术日志</button>
              <button type="button" data-kind="activity">活动流水</button>
            </div>
          </div>
          <span style="font-size:12px;color:var(--dim)">技术日志看端口/重连/热加载 · 活动流水看收发动态</span>
        </div>
        <div class="logbox" id="logbox" style="height:calc(100vh - 280px)"><div class="empty">读取中…</div></div>
      </div>

      <details class="acc" id="ctl-backup-acc" style="margin-top:12px">
        <summary>
          <span class="acc-t">数据备份与聊天记录导出</span>
          <span class="chev">▾</span>
        </summary>
        <div class="acc-b" style="padding-bottom:14px">
          <div class="two-col">
            <div class="card" style="box-shadow:none">
              <div class="k">一键打包核心数据（ZIP）</div>
              <div id="bak-summary" style="font-size:12.5px;color:var(--dim);line-height:1.7;margin:6px 0 10px">展开后加载数据统计…</div>
              <div class="row" style="margin:0">
                <a class="act primary" href="/api/backup/export-zip" download style="text-decoration:none">下载备份包 (.zip)</a>
              </div>
            </div>
            <div class="card" style="box-shadow:none">
              <div class="k">导出聊天记录</div>
              <div class="field" style="margin:8px 0">
                <label style="width:68px">会话</label>
                <select id="bak-scope" style="flex:1"><option value="all">全部会话</option></select>
              </div>
              <div class="row" style="margin:8px 0 0;gap:8px">
                <button type="button" class="act primary" id="bak-export-md">导出 Markdown</button>
                <button type="button" class="act" id="bak-export-json">导出 JSON</button>
              </div>
            </div>
          </div>
        </div>
      </details>

      <details class="acc" style="margin-top:12px">
        <summary>
          <span class="acc-t">调试发送工具（测试投递 / 管理员消息）</span>
          <span class="chev">▾</span>
        </summary>
        <div class="acc-b" style="padding-bottom:14px">
          <div class="field" style="margin-bottom:14px">
            <label style="width:110px">发给哪个会话</label>
            <input id="ctl-target" list="ctl-targets" style="flex:1" placeholder="留空自动挑（在途 → 最近聊过 → 白名单唯一）" />
            <datalist id="ctl-targets"></datalist>
          </div>
          <div class="two-col">
            <div class="card" style="box-shadow:none">
              <div class="k">测试投递（不经模型，仅验通道）</div>
              <div class="field wide" style="margin:6px 0 8px">
                <textarea id="test-text" rows="2">通道正常。</textarea>
              </div>
              <div class="row" style="margin:0">
                <button class="act primary" id="b-test">发一条</button>
                <span id="test-result" style="font-size:12px;color:var(--dim)"></span>
              </div>
            </div>
            <div class="card" style="box-shadow:none">
              <div class="k">管理员消息（不经平台，直接送进对话）</div>
              <div class="field wide" style="margin:6px 0 8px">
                <textarea id="admin-text" rows="2" placeholder="比如：这段先别往外发，我正在调你的人设。"></textarea>
              </div>
              <div class="row" style="margin:0">
                <button class="act primary" id="b-admin">送给模型</button>
                <span id="admin-result" style="font-size:12px;color:var(--dim)"></span>
              </div>
            </div>
          </div>
        </div>
      </details>
    `;

    const sub = el.querySelector('#ctl-sub');
    const msg = el.querySelector('#ctl-msg');
    const stateText = el.querySelector('#ctl-state');
    const logbox = el.querySelector('#logbox');

    let lastPid = null;
    let logKind = 'bridge';

    function say(text, kind = 'ok') {
      msg.className = `msg show ${kind}`;
      msg.textContent = text;
    }

    async function drawState() {
      if (disposed) return;
      try {
        const snap = await api.get('/api/snapshot');
        const b = snap.bridge ?? {};
        lastPid = b.pid;
        stateText.innerHTML = b.running
          ? `<span class="tag ok">运行中</span> guard ${b.pid}`
          : `<span class="tag bad">未运行</span>${b.stale ? ' · pid 文件是陈旧的' : ''}`;
        sub.textContent = `网关 ${snap.gateway?.port ?? '—'} ${snap.gateway?.ok ? '通' : '不通'}`
          + ` · dsh ${snap.dsh?.port ?? '—'} · 账本 ${snap.turnCount ?? 0} 轮`;

        const stop = el.querySelector('#b-stop');
        const start = el.querySelector('#b-start');
        stop.disabled = !b.running;
        start.disabled = !!b.running;
      } catch (error) {
        stateText.textContent = `状态拉不到：${error.message}`;
      }
    }

    async function drawLog() {
      if (disposed) return;
      try {
        const { lines } = await api.get(`/api/log?tail=400&kind=${logKind}`);
        const atBottom = logbox.scrollHeight - logbox.scrollTop - logbox.clientHeight < 40;
        logbox.innerHTML = lines.length
          ? lines.map((raw) => {
              // 两种时间格式：技术日志是 ISO（含 Z），活动流水是 [HH:MM:SS]
              const iso = raw.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s(.*)$/);
              const local = raw.match(/^\[(\d\d:\d\d:\d\d)\]\s(.*)$/);
              const ts = iso ? iso[1].slice(11, 19) : local ? local[1] : '';
              const text = iso ? iso[2] : local ? local[2] : raw;
              const cls = /\bFAIL|\bERROR|\b❌|崩溃|失败|EADDRINUSE/.test(text) || text.startsWith('!')
                ? 'err'
                : /\bWARN|\b⚠/.test(text)
                  ? 'warn'
                  : '';
              return `<div class="ln ${cls}">${ts ? `<span class="ts">${esc(ts)}</span>` : ''}${esc(text)}</div>`;
            }).join('')
          : `<div class="empty">${logKind === 'activity' ? '活动流水还是空的 —— 还没收过消息。' : '日志还是空的 —— 桥没跑过，或者日志文件刚被轮转。'}</div>`;
        if (atBottom) logbox.scrollTop = logbox.scrollHeight;
      } catch (error) {
        logbox.innerHTML = `<div class="empty">${esc(error.message)}</div>`;
      }
    }

    for (const btn of el.querySelectorAll('[data-kind]')) {
      btn.addEventListener('click', () => {
        logKind = btn.dataset.kind;
        for (const b of el.querySelectorAll('[data-kind]')) {
          b.classList.toggle('primary', b.dataset.kind === logKind);
        }
        drawLog();
      });
    }
    el.querySelector('[data-kind="bridge"]')?.classList.add('primary');

    async function act(action) {
      const label = { start: '启动', stop: '停止', restart: '重启' }[action];
      const buttons = ['#b-start', '#b-stop', '#b-restart'].map((s) => el.querySelector(s));
      buttons.forEach((b) => (b.disabled = true));
      say(`${label}中…`, 'ok');
      try {
        const res = await api.post('/api/control', { action });
        if (res?.ok === false && res?.code === 'ALREADY_RUNNING') {
          say(res.message ?? '已经在跑了', 'bad');
        } else {
          say(res?.message ?? `${label}完成${res?.killedPid ? `（PID ${res.killedPid}）` : ''}`, 'ok');
        }
        await sleep(600);
        await drawState();
        await drawLog();
      } catch (error) {
        say(`${label}失败：${error.message}`, 'bad');
      } finally {
        buttons.forEach((b) => (b.disabled = false));
      }
    }

    el.querySelector('#b-start').addEventListener('click', () => act('start'));
    el.querySelector('#b-stop').addEventListener('click', () => act('stop'));
    el.querySelector('#b-restart').addEventListener('click', () => act('restart'));
    el.querySelector('#b-restart-console').addEventListener('click', async () => {
      const btn = el.querySelector('#b-restart-console');
      btn.disabled = true;
      say('控制台正在重启，稍等 2 秒会自动刷新…', 'ok');
      try {
        await api.post('/api/console/restart', {});
      } catch (error) {
        const em = String(error?.message ?? '');
        if (/no route|404|400|403|500/i.test(em)) {
          btn.disabled = false;
          say(`无法热重启：${em}（说明当前内存里的控制台进程还是老版本，需手动重启一次 4102 进程后此按钮才会生效）`, 'bad');
          return;
        }
        // 旧进程退出较快时可能直接断开网络连接，属正常现象
      }
      await sleep(1000);
      for (let i = 0; i < 20; i += 1) {
        try {
          await api.get('/api/panels');
          location.reload();
          return;
        } catch {
          await sleep(400);
        }
      }
      btn.disabled = false;
      say('等待控制台恢复超时，请手动刷新页面。', 'bad');
    });

    // 测试投递：结果直接写在按钮旁边，不去抢上面的 msg 区域（那是启停专用的）。
    const testText = el.querySelector('#test-text');
    const testResult = el.querySelector('#test-result');
    const testBtn = el.querySelector('#b-test');
    const targetBox = el.querySelector('#ctl-target');

    // 两处共用一个目标：手输的 id 原样交给 core 解析，判断只在 core 里做一次。
    const currentTarget = () => targetBox.value.trim();

    async function fillTargets() {
      try {
        const cfg = await api.get('/api/config');
        const items = [];
        for (const [platform, own] of Object.entries(cfg.allow ?? {})) {
          for (const id of own?.private ?? []) items.push(`${platform}:private:${id}`);
          for (const id of own?.groups ?? []) items.push(`${platform}:group:${id}`);
        }
        el.querySelector('#ctl-targets').innerHTML = items
          .map((v) => `<option value="${esc(v)}">`)
          .join('');
      } catch {
        // 拉不到配置不影响手输
      }
    }

    testBtn.addEventListener('click', async () => {
      const text = testText.value.trim();
      if (!text) {
        testResult.textContent = '先写点什么再发';
        return;
      }
      testBtn.disabled = true;
      testResult.textContent = '发送中…';
      try {
        const res = await api.post('/api/test-send', { text, target: currentTarget() });
        testResult.textContent = res?.dryRun
          ? `dryRun：本该发到 ${res.to} 共 ${res.parts} 条（实际没发出去）`
          : `已发到 ${res.to}，${res.parts} 条`;
        await drawLog();
      } catch (error) {
        testResult.textContent = `没发出去：${error.message}`;
      } finally {
        testBtn.disabled = false;
      }
    });

    // 管理员消息：不经过 QQ，直接把话递给模型。这里只显示「送进去了」，
    // 模型怎么回、回不回，要看下面的活动流水 —— 那段不归控制台管。
    const adminText = el.querySelector('#admin-text');
    const adminResult = el.querySelector('#admin-result');
    const adminBtn = el.querySelector('#b-admin');
    adminBtn.addEventListener('click', async () => {
      const text = adminText.value.trim();
      if (!text) {
        adminResult.textContent = '先写点什么';
        return;
      }
      adminBtn.disabled = true;
      adminResult.textContent = '递给模型…';
      try {
        const res = await api.post('/api/admin-say', { text, target: currentTarget() });
        adminResult.textContent = `已送进 ${res.key}，后面就看它自己了`;
        adminText.value = '';
        await drawLog();
      } catch (error) {
        adminResult.textContent = `没送进去：${error.message}`;
      } finally {
        adminBtn.disabled = false;
      }
    });

    const bakAcc = el.querySelector('#ctl-backup-acc');
    let bakLoaded = false;
    bakAcc?.addEventListener('toggle', async () => {
      if (!bakAcc.open || bakLoaded) return;
      bakLoaded = true;
      const sumEl = el.querySelector('#bak-summary');
      const scopeSel = el.querySelector('#bak-scope');
      try {
        const info = await api.get('/api/backup/summary');
        const fmtSize = (b) => b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round((Number(b) || 0) / 1024))} KB`;
        const lines = (info.groups ?? []).map((g) => `${esc(g.label)}：${g.files} 文件 · ${fmtSize(g.bytes)}`);
        sumEl.innerHTML = `${lines.join('<br>')}<br><strong style="color:var(--text-strong)">合计 ${info.totalFiles ?? 0} 个文件（${fmtSize(info.totalBytes)}），已跳过日志与临时文件</strong>`;
        if (Array.isArray(info.scopes) && info.scopes.length) {
          scopeSel.innerHTML = info.scopes.map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('');
        }
      } catch (error) {
        sumEl.textContent = `加载失败：${error.message}`;
        bakLoaded = false;
      }
    });
    const exportChat = (format) => {
      const scope = el.querySelector('#bak-scope')?.value || 'all';
      window.location.href = `/api/backup/chat-export?format=${encodeURIComponent(format)}&scope=${encodeURIComponent(scope)}`;
    };
    el.querySelector('#bak-export-md')?.addEventListener('click', () => exportChat('md'));
    el.querySelector('#bak-export-json')?.addEventListener('click', () => exportChat('json'));

    await Promise.all([drawState(), drawLog(), fillTargets()]);
    timer = setInterval(async () => {
      await drawState();
      await drawLog();
    }, 2000);

    return () => {
      disposed = true;
      if (timer) clearInterval(timer);
    };
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
