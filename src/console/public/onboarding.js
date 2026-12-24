// 首次创建角色引导页（Onboarding）两幕交互逻辑
// - 独立单页，第一幕与第二幕共享双底图和顶栏，无路由重载闪屏
// - 严格适配 WinForms + WebView2 桌面壳子（postMessage('win-drag' / 'win-min' / 'win-max' / 'win-close')）
// - 与后端 /api/onboarding/{status,templates,polish,init} 对齐

const DRAFT_KEY = 'yuebai-onboarding-draft-v1';
const WAIT_FLAG_KEY = 'yuebai-ob-waiting';
const TOD_KEY = 'yuebai-tod';
const POLL_MS = 2000;
const TIMEOUT_HINT_MS = 20000;

const TAG_GROUPS = [
  { key: 'speech',      label: '说话', presets: ['短句吐槽', '爱加波浪号', '语气温柔', '冷幽默'] },
  { key: 'personality', label: '性格', presets: ['嘴硬心软', '死不认错', '爱撒娇', '安静陪伴'] },
  { key: 'hobbies',     label: '癖好', presets: ['干白米饭', '想吃红烧肉', '深夜刷视频', '窗边发呆'] },
  { key: 'taboos',      label: '雷区', presets: ['拒绝八股文', '别像客服', '别长篇说教'] },
];

const DESK_PLUGINS = [
  { id: 'memory-v2',     label: '不只七秒记忆', desc: '长期记忆' },
  { id: 'heartbeat',     label: '闹钟便条',     desc: '定时提醒' },
  { id: 'fish-notebook', label: '手账与小本本', desc: '日常手账' },
  { id: 'toys',          label: '零食与玩具',   desc: '桌角互动' },
  { id: 'weather-solar', label: '窗外天气',     desc: '实况节气' },
];

/* ── 状态 ── */
const state = {
  mode: 'tags', // 'tags' | 'templates' | 'markdown'
  name: '',
  userCall: '',
  city: '',
  avatarDataUrl: '',
  tags: {
    speech: ['短句吐槽'],
    personality: ['嘴硬心软'],
    hobbies: ['干白米饭'],
    taboos: ['拒绝八股文', '别像客服'],
  },
  customTags: { speech: [], personality: [], hobbies: [], taboos: [] },
  sampleLine: '',
  markdown: '',
  fromPolish: false,
  plugins: {
    'memory-v2': true,
    heartbeat: true,
    'fish-notebook': true,
    toys: true,
    'weather-solar': true,
  },
};

const URL_PARAMS = new URLSearchParams(location.search);
const IS_PREVIEW = URL_PARAMS.get('preview') === '1' || URL_PARAMS.get('onboarding') === '1';

let lastStatus = null;
let templatesLoaded = false;
let templatesCache = [];
let submitting = false;
let polishing = false;
let pollTimer = null;
let pollAbort = null;
let waitStartedAt = 0;
let toastTimer = null;
let previewReadyTimer = null;

/* ── DOM ── */
const $ = (id) => document.getElementById(id);
const act1El = $('act1');
const act2El = $('act2');
const fName = $('fName');
const fUserCall = $('fUserCall');
const fCity = $('fCity');
const fSampleLine = $('fSampleLine');
const fMarkdown = $('fMarkdown');
const avatarDrop = $('avatarDrop');
const avatarFile = $('avatarFile');
const avatarPreview = $('avatarPreview');
const avatarPh = $('avatarPh');
const tagRowsEl = $('tagRows');
const tplListEl = $('tplList');
const paneTags = $('paneTags');
const paneTemplates = $('paneTemplates');
const paneMarkdown = $('paneMarkdown');
const modeHeading = $('modeHeading');
const mdTip = $('mdTip');
const mdLen = $('mdLen');
const btnBackTags = $('btnBackTags');
const btnImportMd = $('btnImportMd');
const mdFile = $('mdFile');
const existingWarn = $('existingWarn');
const btnPolish = $('btnPolish');
const polishLabel = $('polishLabel');
const btnSubmit = $('btnSubmit');
const submitLabel = $('submitLabel');
const deskSummary = $('deskSummary');
const btnDeskAdj = $('btnDeskAdj');
const deskPop = $('deskPop');
const toastEl = $('obToast');

// Act 2
const waitEyebrow = $('waitEyebrow');
const waitTitle = $('waitTitle');
const waitSub = $('waitSub');
const progDot = $('progDot');
const progTxt = $('progTxt');
const progTrack = $('progTrack');
const stepCardTxt = $('stepCardTxt');
const stepDshTxt = $('stepDshTxt');
const waitStepsEl = $('waitSteps');
const timeoutBox = $('timeoutBox');
const btnCheckNow = $('btnCheckNow');
const btnBackEdit = $('btnBackEdit');
const btnEnterChat = $('btnEnterChat');
const enterLabel = $('enterLabel');
const btnEnterAnyway = $('btnEnterAnyway');
const waitFoot = $('waitFoot');

function toast(msg, ms = 2400) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
  if (!res.ok) throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
  return data;
}

/* ── 1. 日夜主题切换（与聊天页 localStorage['yuebai-tod'] 互通） ── */
function applyTheme(theme, persist = false) {
  const t = theme === 'night' ? 'night' : 'day';
  document.documentElement.dataset.theme = t;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'night' ? '#162134' : '#DCE8F4');
  if (persist) {
    try { localStorage.setItem(TOD_KEY, t); } catch {}
    if (window.chrome?.webview) {
      window.chrome.webview.postMessage({ type: 'win-orb-theme', night: t === 'night' });
    }
  }
}

(function initTheme() {
  let saved = '';
  try { saved = localStorage.getItem(TOD_KEY) || ''; } catch {}
  if (saved === 'night') applyTheme('night', false);
  else if (saved === 'day' || saved === 'morning' || saved === 'evening') applyTheme('day', false);
  else {
    const h = new Date().getHours();
    applyTheme(h >= 22 || h < 6 ? 'night' : 'day', false);
  }
  for (const btn of document.querySelectorAll('[data-set-theme]')) {
    btn.addEventListener('click', () => applyTheme(btn.dataset.setTheme, true));
  }
})();

/* ── 2. WinForms + WebView2 无边框窗口控制（不用失效的 -webkit-app-region） ── */
if (window.chrome?.webview) {
  document.body.classList.add('is-shell');
  const postWin = (type) => window.chrome.webview.postMessage({ type });
  $('obWinMin')?.addEventListener('click', () => postWin('win-min'));
  $('obWinMax')?.addEventListener('click', () => postWin('win-max'));
  $('obWinClose')?.addEventListener('click', () => postWin('win-close'));

  const topEl = $('obTop');
  topEl?.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button, a, input, textarea')) return;
    postWin('win-drag');
  });
  topEl?.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a, input, textarea')) return;
    postWin('win-max');
  });

  window.chrome.webview.addEventListener('message', (e) => {
    const d = e.data;
    if (d?.type === 'win-state') {
      const btn = $('obWinMax');
      if (!btn) return;
      btn.title = d.maximized ? '还原' : '最大化';
      btn.innerHTML = d.maximized
        ? '<svg viewBox="0 0 16 16"><rect x="3.5" y="5" width="7.5" height="7.5" rx="1"/><path d="M5.5 5V3.8a1 1 0 0 1 1-1h5.7a1 1 0 0 1 1 1v5.7a1 1 0 0 1-1 1H11"/></svg>'
        : '<svg viewBox="0 0 16 16"><rect x="3.5" y="3.5" width="9" height="9" rx="1.2"/></svg>';
    }
  });
}

/* ── 3. 草稿实时暂存（sessionStorage 防刷新/跳控制台丢稿） ── */
function saveDraft() {
  try {
    const { avatarDataUrl, ...rest } = state;
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
      ...rest,
      avatarDataUrl: avatarDataUrl.length <= 160_000 ? avatarDataUrl : '',
    }));
  } catch { /* ignore */ }
}

function loadDraft() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.name === 'string') state.name = raw.name;
    if (typeof raw.userCall === 'string') state.userCall = raw.userCall;
    if (typeof raw.city === 'string') state.city = raw.city;
    if (typeof raw.sampleLine === 'string') state.sampleLine = raw.sampleLine;
    if (typeof raw.markdown === 'string') state.markdown = raw.markdown;
    if (typeof raw.avatarDataUrl === 'string') state.avatarDataUrl = raw.avatarDataUrl;
    if (raw.mode === 'tags' || raw.mode === 'templates' || raw.mode === 'markdown') state.mode = raw.mode;
    if (raw.tags && typeof raw.tags === 'object') {
      for (const g of TAG_GROUPS) {
        if (Array.isArray(raw.tags[g.key])) state.tags[g.key] = raw.tags[g.key].slice(0, 12);
      }
    }
    if (raw.customTags && typeof raw.customTags === 'object') {
      for (const g of TAG_GROUPS) {
        if (Array.isArray(raw.customTags[g.key])) state.customTags[g.key] = raw.customTags[g.key].slice(0, 12);
      }
    }
    if (raw.plugins && typeof raw.plugins === 'object') {
      for (const p of DESK_PLUGINS) {
        if (typeof raw.plugins[p.id] === 'boolean') state.plugins[p.id] = raw.plugins[p.id];
      }
    }
  } catch { /* ignore */ }
}

/* ── 4. 头像上传：点击 + 拖拽 + Canvas 居中裁方压缩（256x256） ── */
function paintAvatar() {
  if (state.avatarDataUrl) {
    avatarPreview.src = state.avatarDataUrl;
    avatarPreview.hidden = false;
    avatarPh.hidden = true;
  } else {
    avatarPreview.hidden = true;
    avatarPh.hidden = false;
  }
}

function compressAvatarFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) {
      reject(new Error('请选一张图片文件'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片格式无法解析'));
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) / 2;
        const sy = (img.height - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        let url = canvas.toDataURL('image/webp', 0.86);
        if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/png');
        resolve(url);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

async function handleAvatarFile(file) {
  if (!file) return;
  try {
    state.avatarDataUrl = await compressAvatarFile(file);
    paintAvatar();
    saveDraft();
    toast('头像已裁好放进去啦');
  } catch (err) {
    toast(err.message || '头像处理失败');
  }
}

avatarDrop.addEventListener('click', () => avatarFile.click());
avatarDrop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); avatarFile.click(); }
});
avatarFile.addEventListener('change', () => {
  if (avatarFile.files?.[0]) handleAvatarFile(avatarFile.files[0]);
  avatarFile.value = '';
});
avatarDrop.addEventListener('dragover', (e) => {
  e.preventDefault();
  avatarDrop.classList.add('dragover');
});
avatarDrop.addEventListener('dragleave', () => avatarDrop.classList.remove('dragover'));
avatarDrop.addEventListener('drop', (e) => {
  e.preventDefault();
  avatarDrop.classList.remove('dragover');
  if (e.dataTransfer?.files?.[0]) handleAvatarFile(e.dataTransfer.files[0]);
});

/* ── 5. 标签胶囊渲染 & 自定义 + 添加（带完整中文 IME 保护） ── */
function renderTags() {
  tagRowsEl.textContent = '';
  for (const group of TAG_GROUPS) {
    const row = document.createElement('div');
    row.className = 'ob-tag-row';

    const cat = document.createElement('span');
    cat.className = 'ob-tag-cat';
    cat.textContent = group.label;

    const list = document.createElement('div');
    list.className = 'ob-tags';

    const selected = new Set(state.tags[group.key] || []);
    const customs = state.customTags[group.key] || [];
    const allItems = [...group.presets, ...customs.filter((t) => !group.presets.includes(t))];

    for (const label of allItems) {
      const isCustom = customs.includes(label) && !group.presets.includes(label);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ob-tag${selected.has(label) ? ' on' : ''}`;
      btn.textContent = label;

      btn.addEventListener('click', () => {
        const cur = state.tags[group.key] || [];
        if (cur.includes(label)) {
          state.tags[group.key] = cur.filter((x) => x !== label);
        } else if (cur.length < 10) {
          state.tags[group.key] = [...cur, label];
        }
        saveDraft();
        renderTags();
      });

      if (isCustom) {
        const x = document.createElement('span');
        x.className = 'ob-tag-x';
        x.textContent = '×';
        x.title = '删掉这个自定义标签';
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          state.customTags[group.key] = (state.customTags[group.key] || []).filter((t) => t !== label);
          state.tags[group.key] = (state.tags[group.key] || []).filter((t) => t !== label);
          saveDraft();
          renderTags();
        });
        btn.append(x);
      }
      list.append(btn);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'ob-tag-add';
    addBtn.textContent = '+ 添加';
    addBtn.addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'ob-tag-input';
      inp.maxLength = 12;
      inp.placeholder = '回车添加…';
      let composing = false;
      let done = false;

      const commit = () => {
        if (done) return;
        done = true;
        const val = inp.value.replace(/\s+/g, ' ').trim().slice(0, 12);
        if (val) {
          if (!group.presets.includes(val) && !(state.customTags[group.key] || []).includes(val)) {
            state.customTags[group.key] = [...(state.customTags[group.key] || []), val];
          }
          if (!(state.tags[group.key] || []).includes(val)) {
            state.tags[group.key] = [...(state.tags[group.key] || []), val];
          }
          saveDraft();
        }
        renderTags();
      };

      inp.addEventListener('compositionstart', () => { composing = true; });
      inp.addEventListener('compositionend', () => { composing = false; });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !composing && !e.isComposing) {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          done = true;
          renderTags();
        }
      });
      inp.addEventListener('blur', commit);
      addBtn.replaceWith(inp);
      inp.focus();
    });

    list.append(addBtn);
    row.append(cat, list);
    tagRowsEl.append(row);
  }
}

/* ── 6. 三入口原地切换（不丢草稿） ── */
function setMode(nextMode) {
  state.mode = nextMode;
  paneTags.hidden = nextMode !== 'tags';
  paneTemplates.hidden = nextMode !== 'templates';
  paneMarkdown.hidden = nextMode !== 'markdown';

  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.classList.toggle('on', btn.dataset.mode === nextMode);
  }
  if (nextMode === 'tags') modeHeading.textContent = '给 TA 贴几个小标签';
  else if (nextMode === 'templates') {
    modeHeading.textContent = '挑一位示范窗边搭子';
    loadTemplates();
  } else {
    modeHeading.textContent = state.fromPolish ? '润色好的角色卡（可直接微调）' : '贴入角色卡 Markdown';
    syncMdMeta();
  }
  saveDraft();
}

for (const btn of document.querySelectorAll('[data-mode]')) {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
}

function syncMdMeta() {
  mdLen.textContent = `${fMarkdown.value.trim().length} 字`;
  btnBackTags.hidden = !state.fromPolish;
}

async function loadTemplates() {
  if (templatesLoaded) return;
  templatesLoaded = true;
  tplListEl.innerHTML = '<div class="ob-tpl-empty">正在翻开示范角色册…</div>';
  try {
    const data = await fetchJson('/api/onboarding/templates', { cache: 'no-store' });
    templatesCache = Array.isArray(data?.items) ? data.items : [];
    renderTemplates();
  } catch (err) {
    templatesLoaded = false;
    tplListEl.innerHTML = `<div class="ob-tpl-empty">示范卡暂时读不出来（${err.message}）</div>`;
  }
}

function renderTemplates() {
  tplListEl.textContent = '';
  if (!templatesCache.length) {
    const em = document.createElement('div');
    em.className = 'ob-tpl-empty';
    em.textContent = '示范目录里还没有模板卡，可以先用「标签捏卡」或「贴 Markdown」创建';
    tplListEl.append(em);
    return;
  }
  for (const item of templatesCache) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'ob-tpl-card';

    const top = document.createElement('div');
    top.className = 'ob-tpl-top';
    const nm = document.createElement('span');
    nm.className = 'ob-tpl-name';
    nm.textContent = item.name || item.id;
    const sz = document.createElement('span');
    sz.className = 'ob-tpl-sz';
    sz.textContent = `${item.chars || (item.markdown || '').length} 字 · 点此选用`;
    top.append(nm, sz);

    const sum = document.createElement('div');
    sum.className = 'ob-tpl-sum';
    sum.textContent = item.summary || '点击加载完整设定并可自由修改';

    card.append(top, sum);
    card.addEventListener('click', () => {
      if (item.name) {
        state.name = item.name;
        fName.value = item.name;
      }
      state.markdown = item.markdown || '';
      state.fromPolish = false;
      fMarkdown.value = state.markdown;
      mdTip.textContent = `已选用示范卡「${item.name}」，可按喜好自由修改或直接点「写好这一页」`;
      setMode('markdown');
      toast(`已载入示范卡「${item.name}」`);
    });
    tplListEl.append(card);
  }
}

btnImportMd.addEventListener('click', () => mdFile.click());
mdFile.addEventListener('change', async () => {
  const file = mdFile.files?.[0];
  mdFile.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    state.markdown = text;
    state.fromPolish = false;
    fMarkdown.value = text;
    if (!state.name.trim()) {
      const baseName = file.name.replace(/\.(md|txt)$/i, '').trim().slice(0, 24);
      if (baseName) { state.name = baseName; fName.value = baseName; }
    }
    syncMdMeta();
    saveDraft();
    toast(`已导入 ${file.name}`);
  } catch {
    toast('文件读取失败');
  }
});

btnBackTags.addEventListener('click', () => {
  state.fromPolish = false;
  setMode('tags');
});

/* ── 7. 底部桌角插件开关 Popover ── */
function renderDeskPlugins() {
  const activeLabels = DESK_PLUGINS.filter((p) => state.plugins[p.id]).map((p) => `✓ ${p.label}`);
  deskSummary.textContent = activeLabels.length
    ? `桌角已摆好：${activeLabels.join(' · ')}`
    : '桌角已清空：仅保留纯净聊天';

  deskPop.textContent = '';
  for (const p of DESK_PLUGINS) {
    const lbl = document.createElement('label');
    lbl.className = 'ob-desk-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(state.plugins[p.id]);
    cb.addEventListener('change', () => {
      state.plugins[p.id] = cb.checked;
      saveDraft();
      renderDeskPlugins();
    });
    const txt = document.createElement('span');
    txt.textContent = p.label;
    const sm = document.createElement('small');
    sm.textContent = p.desc;
    lbl.append(cb, txt, sm);
    deskPop.append(lbl);
  }
}

btnDeskAdj.addEventListener('click', (e) => {
  e.stopPropagation();
  const next = deskPop.hidden;
  deskPop.hidden = !next;
  btnDeskAdj.setAttribute('aria-expanded', String(next));
});
document.addEventListener('click', (e) => {
  if (deskPop.hidden) return;
  if (!e.target.closest('.ob-desk-pop-wrap')) {
    deskPop.hidden = true;
    btnDeskAdj.setAttribute('aria-expanded', 'false');
  }
});

/* ── 8. 表单双向同步 ── */
fName.addEventListener('input', () => { state.name = fName.value; fName.closest('.ob-field')?.classList.remove('shake'); saveDraft(); });
fUserCall.addEventListener('input', () => { state.userCall = fUserCall.value; saveDraft(); });
fCity.addEventListener('input', () => { state.city = fCity.value; saveDraft(); });
fSampleLine.addEventListener('input', () => { state.sampleLine = fSampleLine.value; saveDraft(); });
fMarkdown.addEventListener('input', () => { state.markdown = fMarkdown.value; syncMdMeta(); saveDraft(); });

/* ── 9. 「帮我润色成活人卡」与「写好这一页 →」 ── */
function validateName() {
  const n = fName.value.trim();
  if (!n) {
    const fld = fName.closest('.ob-field');
    fld?.classList.remove('shake');
    void fld?.offsetWidth;
    fld?.classList.add('shake');
    fName.focus();
    toast('先给 TA 起个名字吧');
    return '';
  }
  return n;
}

btnPolish.addEventListener('click', async () => {
  if (polishing || submitting) return;
  const name = validateName();
  if (!name) return;

  polishing = true;
  btnPolish.disabled = true;
  const origText = polishLabel.textContent;
  polishLabel.textContent = lastStatus?.dsh?.running ? '正在润色成活人卡…' : '正在拼合预览稿…';

  try {
    const res = await fetchJson('/api/onboarding/polish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name,
        userCall: fUserCall.value.trim() || '你',
        tags: state.tags,
        sampleLine: fSampleLine.value.trim(),
        markdown: state.mode === 'markdown' ? fMarkdown.value.trim() : '',
      }),
    });
    state.markdown = res.markdown || '';
    state.fromPolish = true;
    fMarkdown.value = state.markdown;
    mdTip.textContent = res.note || (res.polished ? '已为你润色成活人卡，可自由微调' : '未连 DSH，已按标签生成预览稿');
    setMode('markdown');
    toast(res.polished ? '润色好了，看看合不合心意~' : '已生成预览稿，可直接保存');
  } catch (err) {
    toast(`润色失败：${err.message}`);
  } finally {
    polishing = false;
    btnPolish.disabled = false;
    polishLabel.textContent = origText;
  }
});

btnSubmit.addEventListener('click', async () => {
  if (submitting) return;
  const name = validateName();
  if (!name) return;

  // 预览演练模式：绝不调用 /api/onboarding/init 写盘，纯前端演示两幕过渡效果
  if (IS_PREVIEW) {
    submitting = true;
    btnSubmit.disabled = true;
    btnPolish.disabled = true;
    submitLabel.textContent = '演练翻页中…';
    setTimeout(() => {
      enterPreviewAct2(name);
    }, 320);
    return;
  }

  const useMarkdown = state.mode === 'markdown' && fMarkdown.value.trim().length > 0;
  submitting = true;
  btnSubmit.disabled = true;
  btnPolish.disabled = true;
  submitLabel.textContent = '正在写好这一页…';

  try {
    const res = await fetchJson('/api/onboarding/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: useMarkdown ? 'markdown' : 'tags',
        name,
        userCall: fUserCall.value.trim() || '你',
        city: fCity.value.trim(),
        avatarDataUrl: state.avatarDataUrl || '',
        tags: state.tags,
        sampleLine: fSampleLine.value.trim(),
        markdown: useMarkdown ? fMarkdown.value.trim() : '',
        plugins: state.plugins,
      }),
    });
    try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
    enterAct2(res?.status || null, name);
  } catch (err) {
    toast(`保存失败：${err.message}`, 3600);
    submitting = false;
    btnSubmit.disabled = false;
    btnPolish.disabled = false;
    submitLabel.textContent = '写好这一页 →';
  }
});

/* ── 10. 第二幕：同卡平滑变形 + 链式 setTimeout 探活 ── */
function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
  clearTimeout(previewReadyTimer);
  previewReadyTimer = null;
  pollAbort?.abort();
  pollAbort = null;
}

function enterPreviewAct2(roleName) {
  stopPolling();
  document.body.classList.add('is-waiting');
  act1El.hidden = true;
  act2El.hidden = false;
  waitStartedAt = Date.now();
  timeoutBox.hidden = false;
  $('timeoutMsg').textContent = '当前为预览演练模式，未改动任何本地配置。2.5 秒后会模拟感应就绪，也可随时返回第一幕。';

  const mockWaiting = {
    persona: { name: roleName },
    steps: { cardWritten: true, configReady: true, presetBuilt: true, dshReady: false },
    dsh: { running: true, port: lastStatus?.dsh?.port || 51265, ready: false },
  };
  updateAct2View(mockWaiting, roleName);
  waitFoot.textContent = `预览演练模式 · 未写入本地文件 · DSH 端口 ${mockWaiting.dsh.port}`;

  previewReadyTimer = setTimeout(() => {
    const mockReady = {
      persona: { name: roleName },
      steps: { cardWritten: true, configReady: true, presetBuilt: true, dshReady: true },
      dsh: { running: true, port: mockWaiting.dsh.port, ready: true },
    };
    updateAct2View(mockReady, roleName);
    timeoutBox.hidden = false;
    waitFoot.textContent = '预览演练模式 · 已模拟就绪（本地「月白」配置原样未动）';
  }, 2500);
}

function updateAct2View(st, fallbackName = '') {
  const roleName = st?.persona?.name || fallbackName || state.name.trim() || '新伙伴';
  const steps = st?.steps || {};
  const dsh = st?.dsh || {};
  const isReady = Boolean(dsh.ready || steps.dshReady);

  waitEyebrow.textContent = isReady ? `${roleName} 已经安顿好了` : `正在替 ${roleName} 收拾窗边`;
  stepCardTxt.textContent = `角色卡与人设已落盘（${roleName}）`;

  const stepStates = {
    cardWritten: Boolean(steps.cardWritten ?? true),
    configReady: Boolean(steps.configReady ?? true),
    presetBuilt: Boolean(steps.presetBuilt ?? true),
    dshReady: isReady,
  };
  let foundActive = false;
  for (const li of waitStepsEl.querySelectorAll('li[data-step]')) {
    const key = li.dataset.step;
    const done = stepStates[key];
    li.classList.toggle('done', done);
    if (!done && !foundActive) {
      li.classList.add('active');
      foundActive = true;
    } else {
      li.classList.remove('active');
    }
  }

  progTrack.classList.toggle('ready', isReady);
  progDot.classList.toggle('done', isReady);

  if (isReady) {
    waitTitle.textContent = `${roleName} 已经在窗边等你啦`;
    waitSub.textContent = '所有设定与预设已感应就绪，推门去打个招呼吧';
    progTxt.textContent = 'DSH 已就绪，新预设加载完成';
    stepDshTxt.textContent = 'DSH 已重启并感应到新预设';
    btnEnterChat.disabled = false;
    enterLabel.textContent = '推门去打招呼 →';
    btnEnterAnyway.hidden = true;
    timeoutBox.hidden = true;
    // 顺手预热主聊天页资源
    fetch('/', { cache: 'force-cache' }).catch(() => {});
  } else {
    if (dsh.running) {
      waitTitle.textContent = '配置已写好，请重启一下 DSH';
      waitSub.textContent = '重启本地 DSH 后，这边每 2 秒会自动感应并亮起进门按钮';
      progTxt.textContent = '等待你重启 DSH 以加载新预设…';
      stepDshTxt.textContent = '等待 DSH 重启并加载新预设…';
    } else {
      waitTitle.textContent = '配置已写好，请打开本地 DSH';
      waitSub.textContent = '启动 DSH 后这边会自动感应就绪';
      progTxt.textContent = '正在等待 DSH 启动…';
      stepDshTxt.textContent = '等待启动 DSH 并加载新预设…';
    }
    btnEnterChat.disabled = true;
    enterLabel.textContent = '等待 DSH 就绪…';
    btnEnterAnyway.hidden = false;

    if (waitStartedAt > 0 && Date.now() - waitStartedAt >= TIMEOUT_HINT_MS) {
      timeoutBox.hidden = false;
    }
  }

  // 诚实展示真实 DSH 端口，绝不硬编码假端口
  const portText = dsh.port ? `DSH 端口 ${dsh.port}` : '未检测到 DSH 端口';
  const dshState = dsh.running ? (isReady ? '已就绪' : '运行中（待重启）') : '未运行';
  waitFoot.textContent = `本地控制台已连接 · ${portText} · ${dshState}`;
}

async function pollOnce(fallbackName = '') {
  stopPolling();
  pollAbort = new AbortController();
  try {
    const st = await fetchJson('/api/onboarding/status', {
      cache: 'no-store',
      signal: pollAbort.signal,
    });
    lastStatus = st;
    updateAct2View(st, fallbackName);
    if (st?.dsh?.ready) return; // 就绪后停止轮询
  } catch (err) {
    if (err?.name === 'AbortError') return;
    waitFoot.textContent = `状态探测暂时受阻：${err.message}`;
  }
  pollTimer = setTimeout(() => pollOnce(fallbackName), POLL_MS);
}

function enterAct2(initialStatus = null, roleName = '') {
  try { sessionStorage.setItem(WAIT_FLAG_KEY, '1'); } catch {}
  document.body.classList.add('is-waiting');
  act1El.hidden = true;
  act2El.hidden = false;
  waitStartedAt = Date.now();
  timeoutBox.hidden = true;
  if (initialStatus) {
    lastStatus = initialStatus;
    updateAct2View(initialStatus, roleName);
  }
  pollOnce(roleName);
}

function returnToAct1() {
  try { sessionStorage.removeItem(WAIT_FLAG_KEY); } catch {}
  stopPolling();
  submitting = false;
  btnSubmit.disabled = false;
  btnPolish.disabled = false;
  submitLabel.textContent = IS_PREVIEW ? '演练写好这一页 →' : '写好这一页 →';
  document.body.classList.remove('is-waiting');
  act2El.hidden = true;
  act1El.hidden = false;
}

btnCheckNow.addEventListener('click', () => {
  toast('正在检测 DSH 状态…', 1400);
  pollOnce();
});
btnBackEdit.addEventListener('click', returnToAct1);
btnEnterChat.addEventListener('click', () => {
  try { sessionStorage.removeItem(WAIT_FLAG_KEY); } catch {}
  stopPolling();
  location.replace('/');
});
btnEnterAnyway.addEventListener('click', () => {
  try { sessionStorage.removeItem(WAIT_FLAG_KEY); } catch {}
  stopPolling();
  location.replace('/');
});
window.addEventListener('beforeunload', stopPolling);

/* ── 虚化信息卡看全背景 ── */
const btnPeekBg = $('btnPeekBg');
const obStage = $('obStage');
function setPeekBg(on) {
  document.body.classList.toggle('is-peek', on);
  if (btnPeekBg) {
    btnPeekBg.classList.toggle('active', on);
    btnPeekBg.setAttribute('aria-pressed', on ? 'true' : 'false');
    btnPeekBg.title = on ? '恢复显示信息卡' : '虚化信息卡，看全背景';
  }
}
btnPeekBg?.addEventListener('click', () => setPeekBg(!document.body.classList.contains('is-peek')));
obStage?.addEventListener('click', (e) => {
  if (document.body.classList.contains('is-peek') && e.target === obStage) setPeekBg(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('is-peek')) setPeekBg(false);
});

/* ── 11. 首屏初始化：读草稿 + 探后端状态（支持刷新自动续接第二幕） ── */
async function boot() {
  loadDraft();
  fName.value = state.name;
  fUserCall.value = state.userCall;
  fCity.value = state.city;
  fSampleLine.value = state.sampleLine;
  fMarkdown.value = state.markdown;
  paintAvatar();
  renderTags();
  renderDeskPlugins();
  setMode(state.mode);

  const forcePreview = IS_PREVIEW;
  if (IS_PREVIEW) {
    submitLabel.textContent = '演练写好这一页 →';
  }

  try {
    const st = await fetchJson('/api/onboarding/status', { cache: 'no-store' });
    lastStatus = st;

    // 同步未连 DSH 时的润色按钮文案（后端会优雅降级拼稿，不锁死）
    polishLabel.textContent = st?.dsh?.running ? '帮我润色成活人卡' : '生成预览稿（未连 DSH）';

    // 如果后端已有插件偏好且草稿未改过，可同步城市默认提示
    if (!state.city && st?.city) {
      state.city = st.city;
      fCity.value = st.city;
    }

    // 刷新续接第二幕：卡与 preset 都刚落盘、但 DSH 还没重启就绪时，直接停在第二幕继续探活
    if (!forcePreview && st?.hasRoleCard && st?.hasPreset && !st?.dsh?.ready) {
      enterAct2(st, st?.persona?.name || '');
      return;
    }

    // 预览演练模式提示 vs 真实已有角色提醒
    if (IS_PREVIEW) {
      const curName = st?.persona?.name || '月白';
      existingWarn.textContent = `预览演练模式 · 仅在前端演示两幕流程，不会写入文件或改动你的「${curName}」配置。`;
      existingWarn.hidden = false;
    } else if (st?.hasRoleCard && st?.persona?.name) {
      existingWarn.textContent = `当前已有主角色「${st.persona.name}」，点击「写好这一页」会将其替换为主角色卡（旧卡文件仍保留在 roles/ 目录）。`;
      existingWarn.hidden = false;
    }
  } catch {
    polishLabel.textContent = '生成预览稿（未连 DSH）';
  }
}

boot();
