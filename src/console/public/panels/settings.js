// 参数：按「通用与工具 / 私聊 / 茶水间（群聊）」三块分组，折叠块标题右侧带一句话摘要。
//
// 时间按秒/分钟填、概率按百分比填，存盘时换回毫秒和小数：
// 界面上写 60 分钟，代码里就是 3600000，中间不用人数六个零。
//
// 装配项（adapter/agent/端口/token/model）一律不出现在这里 —— 写了也不生效。
//
// 茶水间边界：
//   - 成员增减、建房与解散都在聊天页的「茶水间」里做；这里只调房间节奏/歇业/昨日回顾等运行参数。
//   - 房间不存在时不渲染房间参数，保存时也不携带 rooms 键 —— 既不凭空造出空房间，也不会把刚建的房覆盖回默认值。
//   - allow.onebot11 的私聊/群白名单只管 QQ（onebot11）外部消息；茶水间网页内部唤醒走桥内可信通道，不需要填群白名单。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const OPEN_KEY = 'yuebai-settings-open';

function readSavedOpen() {
  try {
    const raw = sessionStorage.getItem(OPEN_KEY);
    if (raw) return new Set(JSON.parse(raw));
  } catch { /* 隐私模式等忽略 */ }
  return new Set(['desktop', 'pace']);
}

function saveOpenSet(el) {
  try {
    const openIds = [...el.querySelectorAll('details.acc[data-acc][open]')].map((d) => d.dataset.acc);
    sessionStorage.setItem(OPEN_KEY, JSON.stringify(openIds));
  } catch { /* 忽略 */ }
}

function acc(id, title, sub, openSet, inner) {
  const open = openSet.has(id);
  return `<details class="acc" data-acc="${esc(id)}"${open ? ' open' : ''}>
    <summary>
      <span class="acc-t">${esc(title)}</span>
      <span class="acc-sub">${esc(sub)}</span>
      <span class="chev">▾</span>
    </summary>
    <div class="acc-b">${inner}</div>
  </details>`;
}

function sec(title, sub, inner) {
  return `<section class="grp">
    <h2 class="grp-t">${esc(title)}${sub ? `<span class="grp-sub">${esc(sub)}</span>` : ''}</h2>
    ${inner}
  </section>`;
}

export default {
  id: 'settings',
  title: '参数',
  order: 4,

  async render(el, api) {
    el.innerHTML = `
      <h1>参数</h1>
      <div class="sub">运行参数改完点保存即热加载到桥（标注「需重启桥」的除外），写前自动备份到 <code>state/config.bak.json</code>。</div>
      <div id="set-msg" class="msg"></div>
      <div class="sticky-bar">
        <button class="act primary" type="button" data-save>保存参数</button>
        <button class="act" type="button" data-reload>放弃改动</button>
        <span class="set-dirty" id="set-dirty" hidden>有未保存的修改</span>
        <span class="set-bar-tools">
          <button class="act" type="button" data-expand-all>全部展开</button>
          <button class="act" type="button" data-collapse-all>全部收起</button>
        </span>
      </div>
      <div id="set-body" class="settings-form"></div>
      <div class="set-bottom-save">
        <button class="act primary" type="button" data-save>保存参数</button>
        <button class="act" type="button" data-reload>放弃改动</button>
      </div>
    `;

    const msg = el.querySelector('#set-msg');
    const body = el.querySelector('#set-body');
    const dirtyBadge = el.querySelector('#set-dirty');

    let cfg = null;
    let catalog = [];

    function say(text, kind = 'ok') {
      msg.className = `msg show ${kind}`;
      msg.textContent = text;
    }
    function clearSay() {
      msg.className = 'msg';
      msg.textContent = '';
    }
    function markDirty() {
      if (dirtyBadge) dirtyBadge.hidden = false;
    }
    function markClean() {
      if (dirtyBadge) dirtyBadge.hidden = true;
    }

    const onOff = (id, value) => `
      <select id="${id}">
        <option value="true"${value ? ' selected' : ''}>开</option>
        <option value="false"${value ? '' : ' selected'}>关</option>
      </select>`;

    function renderForm() {
      const openSet = readSavedOpen();
      const hasRoom = Boolean(cfg.rooms?.main && typeof cfg.rooms.main === 'object');
      const b = cfg.behavior ?? {};
      const polName = cfg.policy ?? Object.keys(cfg.policies ?? {})[0] ?? 'default';
      const wake = cfg.policies?.[polName]?.wake ?? {};
      const pro = wake.proactive ?? {};
      const ob = cfg.allow?.onebot11 ?? {};
      const desktop = { closeToTray: true, notifications: true, autoStart: false, startWindow: 'maximized', ...(cfg.desktop ?? {}) };
      const room = hasRoom ? cfg.rooms.main : {};
      // 与 src/tea-room.js 的 defaultRoomSpec 保持一致
      const rest = {
        enabled: true, minMinutes: 5, maxMinutes: 240, defaultMinutes: 30, bufferMax: 10, keepAllAwake: true,
        ...(room.rest ?? {}),
      };
      const recap = { enabled: true, digest: false, lines: 10, chars: 50, ...(room.recap ?? {}) };
      const members = hasRoom && Array.isArray(room.members) ? room.members : [];
      const disabledSet = new Set(Array.isArray(cfg.tools?.disabled) ? cfg.tools.disabled : []);
      const toolCards = catalog.length
        ? catalog.map((t) => `
            <label class="tool-card">
              <input type="checkbox" data-tool="${esc(t.name)}"${disabledSet.has(t.name) ? '' : ' checked'}>
              <span class="tool-body">
                <span class="tool-name">${esc(t.name)}</span>
                <span class="tool-desc">${esc(t.desc)}</span>
              </span>
            </label>`).join('')
        : '<div class="acc-note">没拿到工具清单 —— 后端 /api/config 没回 tools。</div>';

      const roomStatusCard = hasRoom
        ? `<div class="set-room-card">
            <div class="set-room-head">
              <span class="set-room-title">${esc(room.name ?? '茶水间')}</span>
              <span class="tag ok">已创建</span>
            </div>
            <div class="set-chips">${members.map((m) => `<span class="set-chip">${esc(m.label ?? m.agent)}<span>${esc(String(m.card ?? m.agent).replace(/^roles[\\/]/, ''))}</span></span>`).join('')}</div>
            <div class="set-room-desc">成员增减、解散和 preset 信息都在聊天页的「茶水间 → 顶栏齿轮」里操作；这里只改运行参数，保存后桥会热加载房间节奏。</div>
            <div class="set-room-actions"><a class="act" href="/">去茶水间聊天 →</a></div>
          </div>`
        : `<div class="set-room-card">
            <div class="set-room-head">
              <span class="set-room-title">茶水间</span>
              <span class="tag">未创建</span>
            </div>
            <div class="set-room-desc">茶水间现在还没建房。去聊天页左侧点「茶水间 → 创建茶水间群聊」，挑 1–3 位角色卡就能开聊；建好后回到这里可以微调它的节奏、歇业和昨日回顾。</div>
            <div class="set-room-actions"><a class="act primary" href="/">去茶水间创建 →</a></div>
          </div>`;

      body.innerHTML = [
        sec('通用设置', '桌面窗口、托盘和通知（只在桌面版 yuebai-chat.exe 里生效）', [
          acc('desktop', '窗口与提醒', '启动窗口大小、关闭到托盘、新消息通知、开机自启', openSet, `
            <div class="field wide"><label>打开时的窗口大小</label>
              <select id="f-desk-window">
                <option value="maximized"${desktop.startWindow === 'maximized' || !['normal', 'compact'].includes(desktop.startWindow) ? ' selected' : ''}>最大化（默认，推荐）</option>
                <option value="normal"${desktop.startWindow === 'normal' ? ' selected' : ''}>标准窗口（1240 × 840）</option>
                <option value="compact"${desktop.startWindow === 'compact' ? ' selected' : ''}>小巧窗口（1020 × 700）</option>
              </select>
              <div class="acc-note">下次打开桌面版 yuebai-chat.exe 时生效；运行期间随时可用右上角按钮放大/还原。</div>
            </div>
            <div class="field wide"><label>关闭窗口时</label>
              ${onOff('f-desk-tray', desktop.closeToTray)}
              <div class="acc-note">开：点关闭按钮只是把窗口缩到托盘，后台继续收消息，双击托盘图标回来；关：直接退出窗口。</div>
            </div>
            <div class="field wide"><label>新消息桌面通知</label>
              ${onOff('f-desk-notice', desktop.notifications)}
              <div class="acc-note">开：窗口不在前台（最小化、在托盘或贴边圆球模式）时，收到新回复弹一条系统通知，点通知回到窗口。</div>
            </div>
            <div class="field wide"><label>开机自动启动</label>
              ${onOff('f-desk-autostart', desktop.autoStart)}
              <div class="acc-note">开：登录 Windows 后自动启动当前这份便携版的 yuebai-chat.exe（写入当前用户启动项）。</div>
            </div>`),
        ]),
        sec('通用与工具', '两边共用的发送、字数、工具和外部名单', [
          acc('send', '发送方式', '模型怎么把话发出去', openSet, `
            <div class="field wide"><label>发送模式<span class="need-restart">需重启桥</span></label>
              <select id="f-sendmode">
                <option value="mcp"${cfg.sendMode === 'inline' ? '' : ' selected'}>mcp —— 模型自己调 send（常态）</option>
                <option value="inline"${cfg.sendMode === 'inline' ? ' selected' : ''}>inline —— 生成完 core 直接发（逃生门）</option>
              </select>
              <div class="hint">这一项热加载不生效，改后需在「启停与日志」重启桥。</div>
            </div>
          `),

          acc('limits', '字数与批次', '单条长度、分段上限与在途租约', openSet, `
            <div class="field-grid">
              <div class="field"><label>单条字数上限</label>
                <input id="f-maxChars" type="number" min="1" value="${b.maxChars ?? 600}">
                <div class="hint">一条消息最多多少字，超了自动再切一条。</div>
              </div>
              <div class="field"><label>一轮最多几段</label>
                <input id="f-maxParts" type="number" min="1" value="${b.maxParts ?? 8}">
                <div class="hint">一次回复最多切成几段发，多了会被截掉。</div>
              </div>
              <div class="field"><label>一轮总字数上限</label>
                <input id="f-maxBatch" type="number" min="1" value="${b.maxBatchChars ?? 1200}">
                <div class="hint">一轮所有段加起来最多多少字。</div>
              </div>
              <div class="field"><label>在途租约（分钟）</label>
                <input id="f-lease" type="number" step="1" min="1" value="${(b.turnLeaseMs ?? 900000) / 60000}">
                <div class="hint">一轮超过这么久还挂着，send 就直接拒收（NO_TURN）。</div>
              </div>
            </div>
          `),

          acc('tools', '工具开关', `内置工具挂载（当前 ${catalog.length} 项）`, openSet, `
            <div class="pn-tools">${toolCards}</div>
            <div class="acc-note">关掉的工具不会出现在工具清单里。dsh 缓存的是启动时的清单，需重启 dsh 才彻底消失；没重启前调用也会被 MCP 拒掉。</div>
            <div style="margin-top:12px;padding-top:10px;border-top:1px dashed var(--line)">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
                <span style="font-size:12.5px;font-weight:600;color:var(--text-strong)">工具放行总览（桥侧开关 × DSH 守卫白名单）</span>
                <button type="button" class="act" id="btn-tools-view" style="padding:3px 10px;font-size:12px">查看放行清单</button>
              </div>
              <div id="tools-overview-box" style="display:none"></div>
            </div>
          `),

          acc('allow', '名单与白名单（QQ）', 'onebot11 外部私聊/群准入与空名单兜底', openSet, `
            <div class="field-grid">
              <div class="field wide"><label>私聊白名单（QQ 号）</label>
                <input id="f-priv" value="${esc((ob.private ?? []).join(', '))}" placeholder="逗号分隔">
                <div class="hint">逗号分隔。空 = 一个外部 QQ 私聊都不理。</div>
              </div>
              <div class="field wide"><label>QQ 群白名单（QQ 群号）</label>
                <input id="f-groups" value="${esc((ob.groups ?? []).join(', '))}" placeholder="逗号分隔">
                <div class="hint">填 QQ 群号，逗号分隔；空 = 外部 QQ 群消息不理。网页里的茶水间走桥内可信通道，不需要填到这里。</div>
              </div>
              <div class="field"><label>私聊和群名单都空时</label>
                <select id="f-allowall">
                  <option value="false"${cfg.allowAllWhenEmpty ? '' : ' selected'}>关 —— 谁都不理（推荐）</option>
                  <option value="true"${cfg.allowAllWhenEmpty ? ' selected' : ''}>开 —— 全放行（危险）</option>
                </select>
                <div class="hint">两个白名单都留空时，要不要对所有人放行。</div>
              </div>
            </div>
            <div class="acc-note">QQ 的接入密码、开关和新手三步引导在 <a href="#platform">「平台」页 →</a> 填（这里只管「谁能跟她说话」的白名单）。</div>
          `),
        ].join('')),

        sec('私聊', '只对单聊生效，不影响茶水间的节奏', [
          acc('pace', '合并窗口', '连着发几条时，等一等再合并送给模型', openSet, `
            <div class="field-grid">
              <div class="field"><label>合并窗口（秒）</label>
                <input id="f-agg" type="number" step="0.5" min="0" value="${(b.aggregateMs ?? 8000) / 1000}">
                <div class="hint">他连着几条消息，合并多久再送模型 —— 等他打完字，别半句就接。</div>
              </div>
              <div class="field"><label>最长等待（秒）</label>
                <input id="f-aggmax" type="number" step="5" min="0" value="${(b.aggregateMaxMs ?? 30000) / 1000}">
                <div class="hint">一直在说也不能无限后推：从这批第一条起最多等这么久（0 = 不设上限）。</div>
              </div>
            </div>
          `),

          acc('dm-wake', '唤醒与提示', '隔多久带时间提示、提示模板与常驻插槽', openSet, `
            <div class="field-grid">
              <div class="field"><label>安静多久才带提示（分钟）</label>
                <input id="f-hintAfter" type="number" step="0.5" min="0" value="${(wake.hintAfterMs ?? 300000) / 60000}">
                <div class="hint">安静这么久后，下轮消息里给她加一段「现在几点、隔了多久」。留 0 = 每轮都加。</div>
              </div>
              <div class="field wide"><label>提示模板</label>
                <textarea id="f-hintTpl" rows="3" placeholder="留空 = 用内置那句（现在是 X月X日 HH:MM，距上次对话约 …）">${esc(wake.hintTemplate ?? '')}</textarea>
                <div class="hint">可用占位符：<code>{time}</code> <code>{minutes}</code> <code>{last}</code>。</div>
              </div>
              <div class="field wide"><label>常驻插槽</label>
                <textarea id="f-resident" rows="3" placeholder="每轮提示都带这一段，空着就一个 token 都不花">${esc(wake.resident ?? '')}</textarea>
                <div class="hint">唤醒轮还会带「记忆」插件给的段落，那个开关与参数在左侧「插件」面板里调。</div>
              </div>
            </div>
          `),

          acc('dm-pro', '主动开口', '安静太久时她主动来找你的频率与概率', openSet, `
            <div class="field-grid">
              <div class="field"><label>让她自己开口</label>
                ${onOff('f-pro-enabled', !!pro.enabled)}
                <div class="hint">开了之后，安静够久她自己可能来找你；关着就只在有人说话时回。</div>
              </div>
              <div class="field"><label>通过概率（%）</label>
                <input id="f-pro-chance" type="number" step="5" min="0" max="100" value="${Math.round((pro.chance ?? 0.3) * 100)}">
                <div class="hint">掷不中就静默重排，不会跑去问她「要不要说话」。</div>
              </div>
              <div class="field"><label>最短安静（分钟）</label>
                <input id="f-pro-min" type="number" step="5" min="1" value="${(pro.idleMinMs ?? 3600000) / 60000}">
                <div class="hint">每次发完在「最短～最长」之间重抽一个等待点。</div>
              </div>
              <div class="field"><label>最长安静（分钟）</label>
                <input id="f-pro-max" type="number" step="5" min="1" value="${(pro.idleMaxMs ?? 4800000) / 60000}">
                <div class="hint">到点也不一定开口，还要过上面这道概率。</div>
              </div>
              <div class="field"><label>每小时最多主动开口</label>
                <input id="f-ask" type="number" min="0" value="${b.askOnceMaxPerHour ?? 2}">
                <div class="hint">一小时最多主动起几轮 —— 私聊主动配额，插件也绕不过这个数。</div>
              </div>
              <div class="field wide"><label>开口提示词</label>
                <textarea id="f-pro-prompt" rows="3" placeholder="留空 = 用内置那段（只告诉她现在几点、安静了多久，不说「该不该开口」）">${esc(pro.prompt ?? '')}</textarea>
              </div>
            </div>
          `),
        ].join('')),

        sec('茶水间（群聊）', hasRoom ? '成员在茶水间齿轮管理，参数在这里微调' : '当前为空 · 建房后可在这里调参数', [
          roomStatusCard,
          ...(hasRoom ? [
            acc('room-pace', '节奏与闸门', '基础间隔、接话链深与每日花费上限', openSet, `
              <div class="field-grid">
                <div class="field"><label>基础间隔 T（秒）</label>
                  <input id="f-room-t" type="number" step="1" min="0.5" value="${(room.T ?? 18000) / 1000}">
                  <div class="hint">每个人醒来后下一次醒来的基准间隔，大家靠它错开说话，不会一人一句秒接。</div>
                </div>
                <div class="field"><label>倍数上界 K</label>
                  <input id="f-room-k" type="number" step="1" min="1" value="${room.K ?? 2}">
                  <div class="hint">每次醒来自抽 1..K 乘在 T 上。T=18 秒、K=2 → 下次在 18 或 36 秒后。</div>
                </div>
                <div class="field"><label>人不在时限制互聊</label>
                  ${onOff('f-room-limitchain', room.limitChain === true)}
                  <div class="hint">关：保持自由互聊（默认）；开：你没说话且连续互聊达到「链深上限」后暂停叫醒，等你开口或冷却结束再继续。</div>
                </div>
                <div class="field"><label>链深上限</label>
                  <input id="f-room-chain" type="number" step="1" min="1" value="${room.maxChainDepth ?? 8}">
                  <div class="hint">配合上面「人不在时限制互聊」生效：一条链最多自发接多少层。</div>
                </div>
                <div class="field"><label>链冷却（秒）</label>
                  <input id="f-room-cool" type="number" step="5" min="0" value="${(room.chainCooldownMs ?? 60000) / 1000}">
                  <div class="hint">到顶或安静下来后，隔多久再有人说话才重新从 0 计链深。</div>
                </div>
                <div class="field"><label>每天最多几条消息</label>
                  <input id="f-room-msgs" type="number" step="5" min="0" value="${room.maxMessagesPerDay ?? 60}">
                  <div class="hint">按人算，防刷屏。0 = 不限。</div>
                </div>
                <div class="field"><label>每天最多几轮</label>
                  <input id="f-room-turns" type="number" step="10" min="0" value="${room.maxTurnsPerDay ?? 150}">
                  <div class="hint">按人算。0 = 不限。轮次才是花钱的那个，条数只是防刷屏。</div>
                </div>
                <div class="field"><label>上下文带几行</label>
                  <input id="f-room-ctx" type="number" step="5" min="1" value="${room.contextMaxLines ?? 60}">
                  <div class="hint">每次起轮额外带多少行房间近况（各自的会话上下文里本来就有一份）。</div>
                </div>
                <div class="field"><label>两次醒的最小间隔（秒）</label>
                  <input id="f-room-gap" type="number" step="1" min="0" value="${(room.minGapMs ?? 3000) / 1000}">
                  <div class="hint">防「刚说完又醒」。一般 3 秒就够。</div>
                </div>
              </div>
            `),

            acc('room-rest', '歇业（rest 工具）', '模型主动休息一阵、回来补看攒下的消息', openSet, `
              <div class="field-grid">
                <div class="field"><label>允许歇业</label>
                  ${onOff('f-rest-on', rest.enabled !== false)}
                  <div class="hint">关掉后模型调 rest 会被拒，房间永远全员在线。</div>
                </div>
                <div class="field"><label>没说时默认（分钟）</label>
                  <input id="f-rest-default" type="number" step="5" min="0" value="${rest.defaultMinutes}">
                  <div class="hint">模型调 rest 不写分钟数时用这个。</div>
                </div>
                <div class="field"><label>歇业最短（分钟）</label>
                  <input id="f-rest-min" type="number" step="1" min="0" value="${rest.minMinutes}">
                  <div class="hint">单次休息时长下限。</div>
                </div>
                <div class="field"><label>歇业最长（分钟）</label>
                  <input id="f-rest-max" type="number" step="10" min="0" value="${rest.maxMinutes}">
                  <div class="hint">单次休息时长上限。</div>
                </div>
                <div class="field"><label>最多替她攒几条</label>
                  <input id="f-rest-buf" type="number" step="1" min="0" value="${rest.bufferMax}">
                  <div class="hint">歇业期间的话先压着，回来一起看；超过丢最旧的（0 = 不攒）。</div>
                </div>
                <div class="field"><label>至少留一个人醒着</label>
                  ${onOff('f-rest-awake', rest.keepAllAwake !== false)}
                  <div class="hint">开着的话，最后一个醒着的人不许歇，免得整间屋子没人接话。</div>
                </div>
              </div>
            `),

            acc('room-recap', '昨天这屋', '每人每天第一次醒来时带一段昨日回顾', openSet, `
              <div class="field-grid">
                <div class="field"><label>带昨天的尾巴</label>
                  ${onOff('f-recap-on', recap.enabled !== false)}
                  <div class="hint">每人每天第一次醒来时，带上一段「昨天这屋聊了什么」。</div>
                </div>
                <div class="field"><label>用模型写总结</label>
                  ${onOff('f-recap-digest', recap.digest === true)}
                  <div class="hint">开：用模型压成四句以内回顾（有少量调用费，结果落盘不重复花）；关：直接贴最后几条原句。</div>
                </div>
                <div class="field"><label>覆盖多少条</label>
                  <input id="f-recap-lines" type="number" step="1" min="0" max="120" value="${recap.lines}">
                  <div class="hint">开总结时按「条数 × 3」取料（40～120 条）；关总结时就是贴最后这么多条原句。</div>
                </div>
                <div class="field"><label>每条最多几字</label>
                  <input id="f-recap-chars" type="number" step="5" min="10" max="200" value="${recap.chars}">
                  <div class="hint">贴原句时的单句截断长度。一天每人一次。</div>
                </div>
              </div>
            `),

            acc('room-hint', '批次头提示', '每批群消息头上附带的一句简短提醒', openSet, `
              <div class="field wide"><label>每批消息头上加的话</label>
                <textarea id="f-room-hint" rows="3" placeholder="留空 = 用内置那句（群里几个人在闲聊，不必句句接，不想说可以不发）">${esc(room.batchHint ?? '')}</textarea>
                <div class="hint">贴着消息说，比放在几万字外的角色卡开头更管用。留空用默认句。</div>
              </div>
            `),
          ] : []),
        ].join('')),
      ].join('');

      markClean();
    }

    function readForm() {
      const hasRoom = Boolean(cfg.rooms?.main && typeof cfg.rooms.main === 'object');
      const b = cfg.behavior ?? {};
      const polName = cfg.policy ?? Object.keys(cfg.policies ?? {})[0] ?? 'default';
      const wake = cfg.policies?.[polName]?.wake ?? {};
      const pro = wake.proactive ?? {};

      const q = (id) => body.querySelector(id);
      const val = (id, fb) => num(q(id)?.value, fb);
      const raw = (id) => (q(id)?.value ?? '').trim();
      const listOf = (id) => raw(id)
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
      // 群这一列存的是会话键或群号字符串，不能过 Number
      const strList = (id) => raw(id)
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      // 分钟 / 百分比 → 毫秒 / 小数。顺手把老字段 afterIdleMs 删掉：
      // 它已经是 idleMinMs/idleMaxMs 的前身，留着只会在配置里积灰。
      const proactive = {
        ...pro,
        enabled: raw('#f-pro-enabled') === 'true',
        idleMinMs: val('#f-pro-min', (pro.idleMinMs ?? 3600000) / 60000) * 60000,
        idleMaxMs: val('#f-pro-max', (pro.idleMaxMs ?? 4800000) / 60000) * 60000,
        chance: Math.min(1, Math.max(0, val('#f-pro-chance', (pro.chance ?? 0.3) * 100) / 100)),
        prompt: raw('#f-pro-prompt'),
      };
      delete proactive.afterIdleMs;

      const payload = {
        behavior: {
          ...b,
          aggregateMs: val('#f-agg', (b.aggregateMs ?? 8000) / 1000) * 1000,
          aggregateMaxMs: val('#f-aggmax', (b.aggregateMaxMs ?? 30000) / 1000) * 1000,
          maxChars: val('#f-maxChars', b.maxChars ?? 600),
          maxParts: val('#f-maxParts', b.maxParts ?? 8),
          maxBatchChars: val('#f-maxBatch', b.maxBatchChars ?? 1200),
          turnLeaseMs: val('#f-lease', (b.turnLeaseMs ?? 900000) / 60000) * 60000,
          askOnceMaxPerHour: val('#f-ask', b.askOnceMaxPerHour ?? 2),
        },
        policies: {
          ...(cfg.policies ?? {}),
          [polName]: {
            ...(cfg.policies?.[polName] ?? {}),
            wake: {
              ...wake,
              hintAfterMs: val('#f-hintAfter', (wake.hintAfterMs ?? 300000) / 60000) * 60000,
              hintTemplate: raw('#f-hintTpl'),
              resident: raw('#f-resident'),
              proactive,
            },
          },
        },
        allow: {
          ...(cfg.allow ?? {}),
          onebot11: {
            ...(cfg.allow?.onebot11 ?? {}),
            private: listOf('#f-priv'),
            groups: strList('#f-groups'),
          },
        },
        allowAllWhenEmpty: raw('#f-allowall') === 'true',
        sendMode: raw('#f-sendmode') === 'inline' ? 'inline' : 'mcp',
        // 全勾着也照写一个空数组：语义是「关掉的那些」，留着这一段比让键消失更好查。
        tools: {
          ...(cfg.tools ?? {}),
          disabled: [...body.querySelectorAll('[data-tool]')]
            .filter((c) => !c.checked)
            .map((c) => c.dataset.tool),
        },
        desktop: {
          ...(cfg.desktop ?? {}),
          closeToTray: raw('#f-desk-tray') === 'true',
          notifications: raw('#f-desk-notice') === 'true',
          autoStart: raw('#f-desk-autostart') === 'true',
          startWindow: raw('#f-desk-window') || 'maximized',
        },
      };

      // 只有房间当前确实存在才回写 rooms.main；否则一个字都不带 rooms，保护磁盘上的房间配置。
      if (hasRoom) {
        const roomBase = cfg.rooms.main;
        const room = {
          ...roomBase,
          T: val('#f-room-t', (roomBase.T ?? 18000) / 1000) * 1000,
          K: Math.max(1, val('#f-room-k', roomBase.K ?? 2)),
          limitChain: raw('#f-room-limitchain') === 'true',
          maxChainDepth: Math.max(1, val('#f-room-chain', roomBase.maxChainDepth ?? 8)),
          chainCooldownMs: val('#f-room-cool', (roomBase.chainCooldownMs ?? 60000) / 1000) * 1000,
          maxMessagesPerDay: val('#f-room-msgs', roomBase.maxMessagesPerDay ?? 60),
          maxTurnsPerDay: val('#f-room-turns', roomBase.maxTurnsPerDay ?? 150),
          contextMaxLines: Math.max(1, val('#f-room-ctx', roomBase.contextMaxLines ?? 60)),
          minGapMs: val('#f-room-gap', (roomBase.minGapMs ?? 3000) / 1000) * 1000,
          rest: {
            ...(roomBase.rest ?? {}),
            enabled: raw('#f-rest-on') === 'true',
            minMinutes: val('#f-rest-min', 5),
            maxMinutes: val('#f-rest-max', 240),
            defaultMinutes: val('#f-rest-default', 30),
            bufferMax: val('#f-rest-buf', 10),
            keepAllAwake: raw('#f-rest-awake') === 'true',
          },
          recap: {
            ...(roomBase.recap ?? {}),
            enabled: raw('#f-recap-on') === 'true',
            digest: raw('#f-recap-digest') === 'true',
            lines: val('#f-recap-lines', 10),
            chars: val('#f-recap-chars', 50),
          },
          batchHint: raw('#f-room-hint') || undefined,
        };
        payload.rooms = { ...(cfg.rooms ?? {}), main: room };
      }

      return payload;
    }

    async function load() {
      clearSay();
      try {
        const data = await api.get('/api/config');
        cfg = data.config;
        catalog = Array.isArray(data.tools) ? data.tools : [];
        renderForm();
      } catch (error) {
        body.innerHTML = `<div class="msg bad show">${esc(error.message)}</div>`;
      }
    }

    async function save() {
      const btns = [...el.querySelectorAll('[data-save]')];
      btns.forEach((b) => { b.disabled = true; });
      try {
        const payload = readForm();
        const res = await api.put('/api/config', payload);
        cfg = { ...cfg, ...payload };
        markClean();
        say(res.note ?? '已保存', 'ok');
      } catch (error) {
        say(`保存失败：${error.message}`, 'bad');
      } finally {
        btns.forEach((b) => { b.disabled = false; });
      }
    }

    el.querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', save));
    el.querySelectorAll('[data-reload]').forEach((b) => b.addEventListener('click', load));
    el.querySelector('[data-expand-all]').addEventListener('click', () => {
      body.querySelectorAll('details.acc').forEach((d) => { d.open = true; });
      saveOpenSet(el);
    });
    el.querySelector('[data-collapse-all]').addEventListener('click', () => {
      body.querySelectorAll('details.acc').forEach((d) => { d.open = false; });
      saveOpenSet(el);
    });
    // input/change 标脏；toggle 不冒泡，用捕获阶段记住展开状态。
    body.addEventListener('input', markDirty);
    body.addEventListener('change', markDirty);
    body.addEventListener('toggle', () => saveOpenSet(el), true);
    body.addEventListener('click', async (event) => {
      const btn = event.target.closest('#btn-tools-view');
      if (!btn) return;
      const box = body.querySelector('#tools-overview-box');
      if (!box) return;
      btn.disabled = true;
      btn.textContent = '读取中…';
      box.style.display = '';
      try {
        const d = await api.get('/api/tools/overview');
        const head = `Preset <code class="mono">${esc(d.preset)}</code> · 守卫 <code class="mono">${esc(d.guardFile)}</code>${d.guardFound ? '' : '（未找到文件）'}${d.prefixAllowed ? ` · 已放行 <code>mcp__${esc(d.serverName)}__*</code> 前缀` : ''}`;
        const rows = (d.rows ?? []).map((r) => `<tr>
          <td class="mono">${esc(r.name)}</td>
          <td>${esc(r.source)}</td>
          <td>${r.bridgeOn ? '<span class="tag ok">开</span>' : '<span class="tag bad">禁用</span>'}</td>
          <td>${r.guardOn === true ? '<span class="tag ok">放行</span>' : r.guardOn === false ? '<span class="tag bad">拦截</span>' : '<span class="tag">未知</span>'}</td>
          <td>${r.effective ? '<span class="tag ok">可用</span>' : '<span class="tag">不可用</span>'}</td>
        </tr>`).join('');
        box.innerHTML = `<div style="font-size:12px;color:var(--dim);margin-bottom:8px">${head}</div>
          <div class="tbl-wrap"><table>
            <tr><th>工具</th><th>来源</th><th>桥侧</th><th>DSH 守卫</th><th>最终</th></tr>
            ${rows || '<tr><td colspan="5" style="color:var(--dim)">没有检测到工具</td></tr>'}
          </table></div>`;
        btn.textContent = '刷新放行清单';
      } catch (error) {
        box.innerHTML = `<div class="msg bad show">读取失败：${esc(error.message)}</div>`;
        btn.textContent = '重试';
      } finally {
        btn.disabled = false;
      }
    });

    await load();
    // 没有定时器，不需要清理函数
  },
};
