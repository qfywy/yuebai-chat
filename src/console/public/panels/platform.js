// 聊天平台。卡片是从 src/adapters/ 扫出来的，不是写死两张。
//
// 切换 = 写 config → 重启桥。core 一次只认一个 adapter，所以切过去旧的必然断开；
// 这里不假装能并存。
//
// QQ（onebot11）卡片两种形态：
//   - 收起：普通半宽卡（与「网页窗口」同宽同高），底部直接有「切到 QQ」按钮，切换不必展开；
//     旁边放「展开设置」。
//   - 展开：占满一整行的配置卡（三格白话表单 + 测试连接 + 保存并切换），下面两张半宽卡自动并排。
// 密码留空 = 保持已保存的不变（绝不把脱敏字符串写回 config.json）。

const CAP_LABEL = {
  private: '私聊',
  group: '群聊',
  image: '图片',
  sticker: '表情',
  voice: '语音',
  file: '文件',
};

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function capsText(caps) {
  if (!caps) return '能力未知';
  const on = Object.keys(CAP_LABEL).filter((k) => caps[k]);
  return on.length ? on.map((k) => CAP_LABEL[k]).join(' · ') : '只能收发纯文本';
}

const QQ_OPEN_KEY = 'yuebai-qq-form-open';
function qqInitialOpen(current) {
  try {
    const v = localStorage.getItem(QQ_OPEN_KEY);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch { /* localStorage 不可用时退回默认 */ }
  return Boolean(current);
}

function qqCardHtml(it) {
  const qq = it.qq ?? {};
  const splitInit = Boolean(qq.hasSeparateTokens);
  const openInit = qqInitialOpen(it.current);
  const ownerInit = Array.isArray(qq.ownerPrivate) ? qq.ownerPrivate.join(', ') : '';
  const savedBadge = qq.hasWsToken || qq.hasHttpToken
    ? '<span class="qq-saved">已保存密码</span>'
    : '<span class="qq-need">还没填密码</span>';
  const miniSummary = [
    qq.hasWsToken || qq.hasHttpToken ? '密码已填' : '密码未填',
    `白名单 ${ownerInit || '空'}`,
    `机器人 ${qq.selfId || '未填'}`,
  ].join(' · ');

  return `
    <div class="pcard pcard-qq${openInit ? ' is-open' : ''}" data-qq-card>
      <div class="pcard-head">
        <span class="pcard-name">${esc(it.label)}</span>
        <span class="pcard-tags">
          ${it.current ? '<span class="tag on">当前</span>' : ''}
          ${it.current && qq.dryRun !== false ? '<span class="tag qq-dry-tag">试运行中</span>' : ''}
        </span>
        <button type="button" class="act qq-collapse-top" id="qq-collapse-top" style="${openInit ? '' : 'display:none'}" title="收起设置">收起 ▲</button>
      </div>
      <div class="pcard-note">${esc(it.note)}</div>

      <div class="qq-mini-caps" id="qq-mini-caps" style="${openInit ? 'display:none' : ''}">${esc(miniSummary)}</div>

      <div class="qq-collapsed-foot pcard-foot" id="qq-collapsed-foot" style="${openInit ? 'display:none' : ''}">
        <button type="button" class="act primary" id="qq-direct-sw" ${it.current ? 'disabled' : ''}>${it.current ? '已在使用' : '切到 QQ'}</button>
        <button type="button" class="act" id="qq-open-btn">展开设置 ▾</button>
      </div>

      <div class="qq-body" id="qq-body" style="${openInit ? '' : 'display:none'}">
        <div class="qq-steps">
          <div class="qq-step">
            <div class="qq-step-t">1. 先开一个「QQ 接入工具」</div>
            <div class="qq-step-b">负责真正连上 QQ。没装过推荐 NeroNet，解压双击 start.bat 就行。</div>
            <div class="qq-step-links">
              <a href="https://github.com/RinkaSK/NeroNet/releases/latest" target="_blank" rel="noopener">下载 NeroNet ↗</a>
              <span>也能用 LLBot / NapCat / SnowLuma</span>
            </div>
          </div>
          <div class="qq-step">
            <div class="qq-step-t">2. 在工具里登录她的 QQ 号</div>
            <div class="qq-step-b">建议用小号。打开工具后台（NeroNet 是 <span class="qq-mono">127.0.0.1:5099</span>），在「OneBot 配置」复制密码。</div>
          </div>
          <div class="qq-step">
            <div class="qq-step-t">3. 把密码和 QQ 号填下面</div>
            <div class="qq-step-b">点「测试连接」自动带出她的 QQ 号；确认通了再点「保存并开启」。</div>
          </div>
        </div>

        <div class="qq-form">
          <div class="qq-f qq-wide" id="qq-single-wrap" style="${splitInit ? 'display:none' : ''}">
            <label class="qq-label" for="qq-token">连接密码（工具给你的那串字符） ${savedBadge}</label>
            <input class="qq-input" id="qq-token" type="text" autocomplete="off" spellcheck="false"
              placeholder="${qq.hasWsToken ? '已填好密码；不换就留空，要换就粘贴新密码' : '粘贴工具管理页里的密码'}">
            <div class="qq-hint">NeroNet 只要这一串。如果你的密码「收、发是两串」（SnowLuma 默认这样），在高级设置里分开填，这里会自动切到分开模式。</div>
          </div>

          <div class="qq-f qq-wide" id="qq-owner-wrap">
            <label class="qq-label" for="qq-owner">允许谁私聊她（填你自己的 QQ 号）</label>
            <input class="qq-input" id="qq-owner" type="text" inputmode="numeric"
              value="${esc(ownerInit)}" placeholder="比如 12345678，多个人用逗号隔开">
            <div class="qq-hint">只有名单里的 QQ 号私聊她才会回，陌生人发消息她会直接忽略。留空保存则保持原名单不变。</div>
          </div>

          <div class="qq-f">
            <label class="qq-label" for="qq-selfid">她的 QQ 号（机器人号）</label>
            <input class="qq-input" id="qq-selfid" type="text" inputmode="numeric"
              value="${esc(qq.selfId ?? '')}" placeholder="点「测试连接」自动填">
            <div class="qq-hint">一般不用手打，测试通了会自动填。</div>
          </div>

          <div class="qq-f qq-dry-box">
            <label class="qq-check" for="qq-dry">
              <input id="qq-dry" type="checkbox" ${qq.dryRun !== false ? 'checked' : ''}>
              <span>先试聊看看（只记日志，不真发到 QQ）</span>
            </label>
            <div class="qq-hint">勾着时：在 QQ 给她发一句，去本控制台「启停与日志」里找 <span class="qq-mono">dryRun</span> 那行看她想说什么。确认正常后取消勾选保存。</div>
          </div>
        </div>

        <details class="qq-adv" id="qq-adv" ${splitInit ? 'open' : ''}>
          <summary>高级设置（端口地址、两个不同的密码）—— 一般不用点开</summary>
          <div class="qq-adv-b">
            <label class="qq-check" for="qq-split">
              <input id="qq-split" type="checkbox" ${splitInit ? 'checked' : ''}>
              <span>收消息和发消息用的是两个不同的密码（SnowLuma 默认如此）</span>
            </label>

            <div class="qq-two" id="qq-two-tokens" style="${splitInit ? '' : 'display:none'}">
              <div class="qq-f">
                <label class="qq-label" for="qq-ws-token">收消息密码</label>
                <input class="qq-input" id="qq-ws-token" type="text" autocomplete="off" spellcheck="false"
                  placeholder="${qq.hasWsToken ? '已填好；留空表示不改' : '粘贴收消息密码（wsServers）'}">
              </div>
              <div class="qq-f">
                <label class="qq-label" for="qq-http-token">发消息密码</label>
                <input class="qq-input" id="qq-http-token" type="text" autocomplete="off" spellcheck="false"
                  placeholder="${qq.hasHttpToken ? '已填好；留空表示不改' : '粘贴发消息密码（httpServers）'}">
              </div>
              <div class="qq-hint qq-wide">哪个框填了新的就改哪个，留空的那个保持原样。分开填时上面单个「连接密码」框会收起，不会弄混。</div>
            </div>

            <div class="qq-two">
              <div class="qq-f">
                <label class="qq-label" for="qq-ws-url">收消息地址</label>
                <input class="qq-input" id="qq-ws-url" type="text" spellcheck="false" value="${esc(qq.wsUrl ?? 'ws://127.0.0.1:3001')}">
                <div class="qq-hint">默认 ws://127.0.0.1:3001（工具里的「正向 WebSocket」）</div>
              </div>
              <div class="qq-f">
                <label class="qq-label" for="qq-http-url">发消息地址</label>
                <input class="qq-input" id="qq-http-url" type="text" spellcheck="false" value="${esc(qq.httpUrl ?? 'http://127.0.0.1:3000')}">
                <div class="qq-hint">默认 http://127.0.0.1:3000（工具里的「HTTP 服务」）</div>
              </div>
            </div>
          </div>
        </details>

        <div class="qq-res" id="qq-result" style="display:none"></div>

        <div class="pcard-foot qq-foot">
          <button type="button" class="act" id="qq-test-btn">测试连接</button>
          <button type="button" class="act primary" id="qq-save-btn">${it.current ? '保存 QQ 设置' : '保存并开启 QQ 聊天'}</button>
          <span class="qq-save-hint">保存后桥会自动重启一下（几秒钟），让新设置生效。</span>
        </div>
      </div>
    </div>`;
}

export default {
  id: 'platform',
  title: '平台',
  order: 9,

  async render(el, api) {
    el.innerHTML = `
      <style>
        .pcard{border:1px solid var(--line);background:var(--surface);border-radius:14px;padding:16px 18px;box-shadow:var(--shadow);display:flex;flex-direction:column;transition:transform .18s,border-color .18s,box-shadow .18s}
        .pcard:hover{transform:translateY(-1.5px);border-color:rgba(91,137,181,.36);box-shadow:var(--shadow-lift)}
        .pcard-head{display:flex;align-items:center;gap:8px;margin-bottom:6px;min-height:26px}
        .pcard-name{font-weight:600;font-size:15px;color:var(--text-strong)}
        .pcard-tags{margin-left:auto;display:flex;align-items:center;gap:6px}
        .pcard .tag{margin-left:0;font-size:11.5px;padding:2px 9px;border-radius:999px;background:var(--surface-2);color:var(--dim)}
        .pcard .tag.on{background:var(--ok-bg);color:var(--ok)}
        .pcard .tag.bad{background:var(--bad-bg);color:var(--bad)}
        .pcard .tag.qq-dry-tag{background:rgba(210,153,34,.14);color:#b7791f}
        .pcard-note{color:var(--dim);font-size:13px;line-height:1.6}
        .pcard-caps{color:var(--accent);font-size:12px;margin-top:8px}
        .pcard-foot{margin-top:auto;padding-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}

        .pcard-qq{cursor:default}
        .pcard-qq:hover{transform:none}
        .pcard-qq.is-open{grid-column:1 / -1}
        .qq-collapse-top{margin-left:8px;padding:3px 10px;height:auto;font-size:12px}
        .pcard-qq .pcard-tags:empty + .qq-collapse-top{margin-left:auto}
        .qq-mini-caps{color:var(--accent);font-size:12px;margin-top:8px;line-height:1.5;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical}
        #qq-collapsed-foot{gap:8px}
        #qq-collapsed-foot .act{padding-left:14px;padding-right:14px}

        .qq-steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;margin:12px 0 14px}
        .qq-step{background:var(--surface-2);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
        .qq-step-t{font-weight:600;font-size:13px;color:var(--text-strong);margin-bottom:4px}
        .qq-step-b{font-size:12.5px;color:var(--dim);line-height:1.6}
        .qq-step-links{margin-top:7px;display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--dim)}
        .qq-step-links a{color:var(--accent);text-decoration:none;font-weight:600}
        .qq-step-links a:hover{text-decoration:underline}
        .qq-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}

        .qq-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px}
        .qq-f{display:flex;flex-direction:column;gap:5px;min-width:0}
        .qq-wide{grid-column:1 / -1}
        .qq-label{font-size:13px;font-weight:600;color:var(--text-strong);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
        .qq-input{width:100%;box-sizing:border-box;height:38px;padding:0 11px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);font-size:13.5px;font-family:inherit}
        .qq-input:focus{outline:none;border-color:var(--accent)}
        .qq-hint{font-size:12px;color:var(--dim);line-height:1.55}
        .qq-saved{font-size:11.5px;font-weight:500;color:var(--ok);background:var(--ok-bg);padding:1px 8px;border-radius:999px}
        .qq-need{font-size:11.5px;font-weight:500;color:#b7791f;background:rgba(210,153,34,.14);padding:1px 8px;border-radius:999px}
        .qq-dry-box{justify-content:center;background:var(--surface-2);border:1px solid var(--line);border-radius:10px;padding:10px 12px;gap:6px}
        .qq-check{display:flex;align-items:flex-start;gap:8px;font-size:13px;color:var(--text-strong);cursor:pointer;line-height:1.5}
        .qq-check input{margin-top:3px;flex:none}

        .qq-adv{margin-top:12px;border-top:1px dashed var(--line);padding-top:10px}
        .qq-adv summary{font-size:12.5px;color:var(--dim);cursor:pointer;user-select:none}
        .qq-adv summary:hover{color:var(--accent)}
        .qq-adv-b{display:flex;flex-direction:column;gap:10px;padding-top:10px}
        .qq-two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px}

        .qq-res{margin-top:12px;padding:10px 12px;border-radius:9px;font-size:13px;line-height:1.6;border:1px solid transparent}
        .qq-res.ok{background:var(--ok-bg);color:var(--ok);border-color:rgba(47,158,99,.25)}
        .qq-res.warn{background:rgba(210,153,34,.12);color:#b7791f;border-color:rgba(210,153,34,.25)}
        .qq-res.bad{background:var(--bad-bg);color:var(--bad);border-color:rgba(200,60,60,.2)}
        .qq-foot{border-top:1px solid var(--line);margin-top:14px}
        .qq-save-hint{font-size:12px;color:var(--dim)}
        @media (max-width:680px){.qq-form,.qq-two{grid-template-columns:1fr}.qq-wide{grid-column:auto}}
      </style>
      <h1>聊天平台</h1>
      <div class="sub">同一时间只有一个平台在线，切过去旧的那个断开。会话记忆跟着 platform 走，所以换窗口不会失忆。</div>
      <div id="pf-msg" class="msg"></div>
      <div id="pf-list" class="cards cols-2"></div>
    `;

    const listEl = el.querySelector('#pf-list');
    const msgEl = el.querySelector('#pf-msg');

    function say(text, kind = 'ok') {
      msgEl.className = `msg show ${kind}`;
      msgEl.textContent = text;
    }

    const q = (sel) => listEl.querySelector(sel);

    function showQqResult(text, kind = 'ok') {
      const box = q('#qq-result');
      if (!box) return;
      box.style.display = text ? '' : 'none';
      box.className = `qq-res ${kind}`;
      box.textContent = text;
    }

    function setQqBodyOpen(open) {
      const card = listEl.querySelector('[data-qq-card]');
      if (!card) return;
      card.classList.toggle('is-open', open);
      const show = (sel, visible) => { const n = q(sel); if (n) n.style.display = visible ? '' : 'none'; };
      show('#qq-body', open);
      show('#qq-collapsed-foot', !open);
      show('#qq-mini-caps', !open);
      show('#qq-collapse-top', open);
      try { localStorage.setItem(QQ_OPEN_KEY, open ? '1' : '0'); } catch { /* 忽略 */ }
    }

    function setQqButtonsDisabled(disabled) {
      for (const sel of ['#qq-test-btn', '#qq-save-btn', '#qq-direct-sw', '#qq-open-btn', '#qq-collapse-top']) {
        const b = q(sel);
        if (b) b.disabled = disabled || (sel === '#qq-direct-sw' && b.dataset.alwaysDisabled === '1');
      }
    }

    async function switchTo(name, qqPayload) {
      const payload = qqPayload ? { name, qq: qqPayload } : { name };
      return api.post('/api/platform/switch', payload);
    }

    async function load() {
      listEl.innerHTML = '<div class="sub">读取中…</div>';
      let data;
      try {
        data = await api.get('/api/platforms');
      } catch (error) {
        listEl.innerHTML = `<div class="empty">读不到平台列表：${esc(error.message)}</div>`;
        return;
      }

      const rawItems = data.items ?? [];
      // 前端也排一次序：即使控制台后端还没重启返回旧顺序，刷新页面也能按新顺序显示
      const fbOrder = { onebot11: 1, webchat: 2, echo: 9 };
      const items = [...rawItems].sort((a, b) =>
        ((a.order ?? fbOrder[a.name] ?? 50) - (b.order ?? fbOrder[b.name] ?? 50)) || a.name.localeCompare(b.name));
      if (!items.length) {
        listEl.innerHTML = '<div class="empty">src/adapters/ 里没有可用的 adapter</div>';
        return;
      }

      listEl.innerHTML = items.map((it) => {
        if (it.name === 'onebot11') return qqCardHtml(it);
        const isCurrent = it.current;
        const usable = isCurrent || it.ready;
        const badge = isCurrent
          ? '<span class="tag on">当前</span>'
          : it.ready ? '' : `<span class="tag bad">缺 ${esc(it.missing.join('、'))}</span>`;

        return `
          <div class="pcard">
            <div class="pcard-head">
              <span class="pcard-name">${esc(it.label)}</span>
              <span class="pcard-tags">${badge}</span>
            </div>
            <div class="pcard-note">${esc(it.note)}</div>
            <div class="pcard-caps">${esc(capsText(it.capabilities))}</div>
            <div class="pcard-foot">
              <button class="act${isCurrent ? '' : ' primary'}" data-sw="${esc(it.name)}" ${usable ? '' : 'disabled'}>
                ${isCurrent ? '已在使用' : '切到这个'}
              </button>
            </div>
          </div>`;
      }).join('');

      // 给当前使用中的 QQ 直接切换按钮做个标记，避免重新启用时被解除禁用
      const directBtn = q('#qq-direct-sw');
      if (directBtn && directBtn.disabled) directBtn.dataset.alwaysDisabled = '1';
    }

    listEl.addEventListener('change', (event) => {
      if (event.target?.id !== 'qq-split') return;
      const splitOn = event.target.checked;
      const twoBox = q('#qq-two-tokens');
      const singleWrap = q('#qq-single-wrap');
      const singleInput = q('#qq-token');
      if (splitOn) {
        const wsIn = q('#qq-ws-token');
        const httpIn = q('#qq-http-token');
        if (singleInput?.value && wsIn && !wsIn.value) wsIn.value = singleInput.value;
        if (singleInput?.value && httpIn && !httpIn.value) httpIn.value = singleInput.value;
      } else if (singleInput && !singleInput.value) {
        singleInput.value = q('#qq-http-token')?.value || q('#qq-ws-token')?.value || '';
      }
      if (twoBox) twoBox.style.display = splitOn ? '' : 'none';
      if (singleWrap) singleWrap.style.display = splitOn ? 'none' : '';
    });

    listEl.addEventListener('click', async (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      // 收起状态：直接切到 QQ（用磁盘上已保存的配置，不改任何 token/dryRun）
      if (target.closest('#qq-direct-sw')) {
        setQqButtonsDisabled(true);
        say('正在切到 QQ 并重启桥…', 'ok');
        try {
          await switchTo('onebot11', null);
          await api.post('/api/control', { action: 'restart' });
          const dryStillOn = Boolean(q('#qq-dry')?.checked);
          if (dryStillOn) {
            say('已切到 QQ。注意：当前还勾着「先试聊」（只记日志不真发 QQ），展开设置取消勾选保存即可正式聊天。', 'ok');
          } else {
            say('已切到 QQ 并重启桥。', 'ok');
          }
          setTimeout(() => { location.reload(); }, 3000);
        } catch (error) {
          say(`切换失败：${error.message}`, 'bad');
          setQqButtonsDisabled(false);
        }
        return;
      }

      if (target.closest('#qq-open-btn')) { setQqBodyOpen(true); return; }
      if (target.closest('#qq-collapse-top')) { setQqBodyOpen(false); return; }

      if (target.closest('#qq-test-btn')) {
        setQqButtonsDisabled(true);
        showQqResult('正在连接 QQ 接入工具（最多等 4 秒）…', 'warn');
        try {
          const res = await api.post('/api/platform/test', { name: 'onebot11', qq: readQqForm() });
          if (res.userId) {
            const selfInput = q('#qq-selfid');
            if (selfInput) selfInput.value = res.userId;
          }
          showQqResult(res.message ?? '测试完成', res.ok ? 'ok' : res.userId ? 'warn' : 'bad');
        } catch (error) {
          showQqResult(`测试失败：${error.message}`, 'bad');
        } finally {
          setQqButtonsDisabled(false);
        }
        return;
      }

      if (target.closest('#qq-save-btn')) {
        setQqButtonsDisabled(true);
        showQqResult('正在保存 QQ 设置…', 'warn');
        try {
          await switchTo('onebot11', readQqForm());
          await api.post('/api/control', { action: 'restart' });
          showQqResult('已保存并重启桥，3 秒后刷新本页…', 'ok');
          setTimeout(() => { location.reload(); }, 3000);
        } catch (error) {
          showQqResult(`保存失败：${error.message}`, 'bad');
          setQqButtonsDisabled(false);
        }
        return;
      }

      const btn = target.closest('[data-sw]');
      if (!btn || btn.disabled) return;
      const name = btn.dataset.sw;

      for (const b of listEl.querySelectorAll('button')) b.disabled = true;
      say(`正在切到 ${name}…`, 'ok');

      try {
        await switchTo(name, null);
        await api.post('/api/control', { action: 'restart' });
        say('配置已写入，桥已重启，3 秒后回到总览…', 'ok');
        setTimeout(() => { location.href = '/'; }, 3000);
      } catch (error) {
        say(`切换失败：${error.message}`, 'bad');
        for (const b of listEl.querySelectorAll('button')) b.disabled = false;
        await load().catch(() => {});
      }
    });

    function readQqForm() {
      const splitToken = Boolean(q('#qq-split')?.checked);
      return {
        token: (q('#qq-token')?.value ?? '').trim(),
        splitToken,
        wsToken: (q('#qq-ws-token')?.value ?? '').trim(),
        httpToken: (q('#qq-http-token')?.value ?? '').trim(),
        wsUrl: (q('#qq-ws-url')?.value ?? '').trim(),
        httpUrl: (q('#qq-http-url')?.value ?? '').trim(),
        selfId: (q('#qq-selfid')?.value ?? '').trim(),
        ownerPrivate: (q('#qq-owner')?.value ?? '').trim(),
        dryRun: Boolean(q('#qq-dry')?.checked),
      };
    }

    await load();
  },
};
