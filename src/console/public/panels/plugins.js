// 插件面板：列表只放插件本身，点进去才是那个插件的设置。
//
// 声明式界面：核心面板不认识任何具体插件。
//   - manifest.json 的 "settings" 描述参数分组 / 默认值 / 字段类型 → 这里通用渲染并保存；
//   - manifest.json 的 "panel" 指向插件目录里的前端模块：浏览器按 /plugin/<id>/<path> 动态加载，
//     模块导出 render({ body, api, plugin, params, refresh, state }) 就能挂自己的数据面板。
// 这样新增插件只改它自己的目录，不用回来改这个文件。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function sizeOf(n) {
  const bytes = Number(n) || 0;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function listView(items) {
  if (!items.length) {
    return `<div class="card"><div class="k">空</div>
      <div style="font-size:13px;line-height:1.7;color:var(--dim)">还没有插件。往 <code>plugins/</code> 里放一个带 <code>manifest.json</code> 的目录，桥会自己发现。</div></div>`;
  }
  return `<div class="cards plugins-grid">${items.map((item) => `
    <div class="card" data-act="open" data-id="${esc(item.id)}" style="cursor:pointer">
      <div class="k" style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
        <span>${esc(item.id)}${item.version ? ` · ${esc(item.version)}` : ''} · ${sizeOf(item.bytes)}</span>
        <span style="margin-left:auto">${item.enabled ? '<span class="tag ok">已启用</span>' : '<span class="tag">已关闭</span>'}</span>
      </div>
      <div style="font-size:16.5px;font-weight:600;color:var(--text-strong);margin-bottom:6px">${esc(item.name)}</div>
      <div style="font-size:13px;line-height:1.65;color:var(--dim)">${esc(item.description)}</div>
      <div style="margin-top:auto;padding-top:12px;font-size:12px;color:var(--accent)">点开设置 →</div>
    </div>`).join('')}</div>`;
}

function fieldTypeOf(key, def, defaults) {
  if (def?.type) return def.type;
  if (Array.isArray(def?.options)) return 'select';
  const sample = defaults[key];
  if (typeof sample === 'boolean') return 'bool';
  if (typeof sample === 'number') return 'number';
  return 'text';
}

function fieldHtml(key, def, defaults, params) {
  const label = def?.label ?? key;
  const type = fieldTypeOf(key, def, defaults);
  const hasCur = params[key] !== undefined;
  const cur = params[key];
  const fallback = defaults[key];

  if (type === 'bool') {
    const checked = hasCur ? (cur === true || Number(cur) === 1) : fallback === true;
    return `
      <label for="param-${esc(key)}" class="plugin-bool">
        <input type="checkbox" id="param-${esc(key)}" data-param="${esc(key)}" ${checked ? 'checked' : ''}>
        <span>${esc(label)}</span>
      </label>`;
  }
  if (type === 'select') {
    const options = Array.isArray(def?.options) ? def.options : [];
    const value = String(hasCur ? cur : (fallback ?? options[0]?.[0] ?? ''));
    return `
      <div class="field span-all">
        <label>${esc(label)}</label>
        <select data-param="${esc(key)}">
          ${options.map(([v, text]) => `<option value="${esc(v)}" ${value === String(v) ? 'selected' : ''}>${esc(text)}</option>`).join('')}
        </select>
      </div>`;
  }
  if (type === 'time') {
    return `
      <div class="field">
        <label>${esc(label)}</label>
        <input type="time" data-param="${esc(key)}" value="${esc(hasCur ? cur : (fallback ?? '00:00'))}">
      </div>`;
  }
  if (type === 'text' || type === 'textarea') {
    const value = hasCur ? cur : (fallback ?? '');
    return `
      <div class="field span-all">
        <label>${esc(label)}</label>
        <input type="text" maxlength="${Number(def?.maxLength) || 60}" data-param="${esc(key)}" placeholder="${esc(def?.placeholder ?? '')}" value="${esc(value)}">
      </div>`;
  }
  const step = def?.step !== undefined ? def.step : 1;
  const minAttr = def?.min !== undefined ? ` min="${esc(def.min)}"` : ' min="0"';
  const numValue = Number(hasCur ? cur : (fallback ?? def?.min ?? 0));
  return `
      <div class="field">
        <label>${esc(label)}</label>
        <input type="number"${minAttr} step="${esc(step)}" data-param="${esc(key)}" value="${Number.isFinite(numValue) ? numValue : 0}">
      </div>`;
}

function detailView(item, params) {
  const schema = item.settings ?? {};
  const defaults = schema.defaults && typeof schema.defaults === 'object' ? schema.defaults : {};
  const groups = Array.isArray(schema.groups) ? schema.groups.filter((g) => Array.isArray(g?.keys)) : [];
  const collapsible = groups.length > 1;

  const paramsHtml = groups.length ? `
    <div class="cards" style="grid-template-columns:1fr;gap:12px">
      ${groups.map((group) => `
        <div class="card" style="padding:14px 16px">
          <div class="k" style="margin-bottom:2px">${esc(group.title ?? '参数')}</div>
          <div style="font-size:12px;color:var(--dim);margin-bottom:10px">${esc(group.hint ?? '')}</div>
          <div class="plugin-param-grid">
            ${group.keys.map((key) => {
              const def = schema.fields?.[key] ?? {};
              return fieldHtml(key, def, defaults, params);
            }).join('')}
          </div>
        </div>`).join('')}
    </div>
    <div class="row" style="margin:12px 0 0;align-items:center;gap:10px">
      <button type="button" class="act primary" data-act="save">保存参数</button>
      <span data-role="msg" style="font-size:12px;color:var(--dim)">写进 config.json 的 plugins.${esc(item.id)}，下一轮生效</span>
    </div>` : `
    <div class="card" style="padding:14px 16px">
      <span style="font-size:13px;color:var(--dim)">这个插件没有声明可调参数。</span>
    </div>`;

  return `
    <div class="row" style="margin:0 0 6px;align-items:center">
      <button type="button" class="act" data-act="back">← 返回插件列表</button>
      <span style="margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        ${item.enabled ? '<span class="tag ok">已启用</span>' : '<span class="tag">已关闭</span>'}
        <button type="button" class="act" data-act="reload" title="释放并重新加载该插件脚本，无需重启整个桥">热重载</button>
        <button type="button" class="act" data-act="toggle" data-next="${item.enabled ? '0' : '1'}">${item.enabled ? '停用' : '启用'}</button>
        <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--dim);cursor:pointer" title="卸载前把插件的 data/ 备份到 state/plugin-backups/">
          <input type="checkbox" id="pl-bak-data" checked style="margin:0"> 留备份
        </label>
        <button type="button" class="act danger" data-act="remove">卸载</button>
      </span>
    </div>
    <div style="font-size:21px;font-weight:700;color:var(--text-strong);margin:8px 0 4px">${esc(item.name)}</div>
    <div class="sub" style="margin-bottom:16px">${esc(item.description)}　<span style="color:var(--dim)">${esc(item.id)}${item.version ? ` · ${esc(item.version)}` : ''} · ${sizeOf(item.bytes)}</span></div>

    ${collapsible ? `
    <details class="acc plugin-acc" style="margin-bottom:18px">
      <summary><span class="acc-t">参数设置</span><span class="pl-sub">参数由插件自己声明</span><span class="chev">▾</span></summary>
      <div class="acc-b" style="padding-top:14px">${paramsHtml}</div>
    </details>` : paramsHtml}`;
}

const panelModules = new Map();

async function loadPluginPanel(item) {
  if (!item?.panel) return null;
  const rel = String(item.panel)
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  if (!rel) return null;
  const url = `/plugin/${encodeURIComponent(item.id)}/${rel}`;
  if (!panelModules.has(url)) panelModules.set(url, await import(url));
  return panelModules.get(url);
}

export default {
  id: 'plugins',
  title: '插件',
  order: 80,

  async render(el, api) {
    let disposed = false;
    const view = { mode: 'list', id: null, panelState: {} };
    el.innerHTML = `<h1>插件</h1><div id="pl-body" style="margin-top:16px"></div>`;
    const body = el.querySelector('#pl-body');

    async function draw() {
      if (disposed) return;
      let data;
      try {
        data = await api.get('/api/plugins');
      } catch (error) {
        body.innerHTML = `<div class="msg bad show">拉不到插件列表：${esc(error.message)}</div>`;
        return;
      }
      const items = Array.isArray(data.items) ? data.items : [];
      const target = view.mode === 'detail' ? items.find((it) => it.id === view.id) : null;
      if (view.mode === 'detail' && !target) view.mode = 'list';

      if (view.mode === 'detail') {
        const params = (data.config ?? {})[target.id] ?? {};
        body.innerHTML = detailView(target, params);
        if (target.panel) {
          try {
            const mod = await loadPluginPanel(target);
            const entry = mod?.default ?? mod;
            const renderPanel = typeof entry === 'function' ? entry : entry?.render;
            if (typeof renderPanel === 'function') {
              await renderPanel({
                body,
                api,
                plugin: target,
                params,
                refresh: draw,
                state: view.panelState,
              });
            }
          } catch (error) {
            body.insertAdjacentHTML('beforeend',
              `<div class="card" style="margin-top:14px;padding:14px 16px"><span style="font-size:13px;color:var(--dim)">插件面板加载失败（${esc(error.message)}）。刷新页面或重启控制台再试。</span></div>`);
          }
        }
      } else {
        body.innerHTML = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <div class="sub" style="margin:0">桥启动时扫 <code>plugins/</code>，之后每 5 秒看一眼：新丢进去的自己加载，删掉的从内存移除。点一个插件进去，才是它的设置。</div>
            <div style="display:flex;align-items:center;gap:8px">
              <input type="file" id="pl-import-file" accept=".zip" style="display:none">
              <button type="button" class="act" data-act="import">导入插件 (.zip)</button>
            </div>
          </div>
          <div id="pl-import-msg" style="margin-top:8px"></div>
          <div style="margin-top:16px">${listView(items)}</div>`;
      }
    }

    body.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;

      if (act === 'open') {
        view.mode = 'detail';
        view.id = btn.dataset.id;
        view.panelState = {};
        await draw();
        return;
      }
      if (act === 'back') {
        view.mode = 'list';
        await draw();
        return;
      }

      const id = view.mode === 'detail' ? view.id : btn.dataset.id;
      try {
        if (act === 'save') {
          const params = {};
          for (const input of body.querySelectorAll('[data-param]')) {
            if (input.type === 'checkbox') params[input.dataset.param] = input.checked;
            else if (input.type === 'time' || input.type === 'text' || input.tagName === 'SELECT') params[input.dataset.param] = input.value;
            else params[input.dataset.param] = Number(input.value);
          }
          const res = await api.post('/api/plugins/config', { id, params });
          const msg = body.querySelector('[data-role="msg"]');
          if (msg) msg.textContent = res?.note ?? '已保存';
        } else if (act === 'import') {
          const picker = body.querySelector('#pl-import-file');
          if (!picker) return;
          picker.onchange = async () => {
            const file = picker.files?.[0];
            picker.value = '';
            if (!file) return;
            const msgBox = body.querySelector('#pl-import-msg');
            if (msgBox) msgBox.innerHTML = '<div class="msg show">正在导入插件包…</div>';
            try {
              const buf = await file.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let bin = '';
              for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              }
              const res = await api.post('/api/plugins/import', { filename: file.name, dataBase64: btoa(bin) });
              await draw();
              const nextMsg = body.querySelector('#pl-import-msg');
              if (nextMsg) nextMsg.innerHTML = `<div class="msg ok show">${esc(res?.note ?? '导入成功')}</div>`;
            } catch (error) {
              if (msgBox) msgBox.innerHTML = `<div class="msg bad show">导入失败：${esc(error.message)}</div>`;
            }
          };
          picker.click();
        } else if (act === 'reload') {
          btn.disabled = true;
          btn.textContent = '重载中…';
          try {
            const res = await api.post('/api/plugins/reload', { id });
            const msg = body.querySelector('[data-role="msg"]');
            if (msg) msg.textContent = res?.note ?? '已热重载';
            btn.textContent = '已重载';
            setTimeout(() => { if (btn.isConnected) { btn.textContent = '热重载'; btn.disabled = false; } }, 1500);
          } catch (error) {
            btn.textContent = '热重载';
            btn.disabled = false;
            throw error;
          }
        } else if (act === 'toggle') {
          await api.post('/api/plugins/toggle', { id, enabled: btn.dataset.next === '1' });
          await draw();
        } else if (act === 'remove') {
          const backupData = body.querySelector('#pl-bak-data')?.checked === true;
          if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = backupData ? '确认卸载（备份 data）' : '确认删除（含数据）';
            setTimeout(() => {
              if (btn.isConnected && btn.dataset.armed === '1') {
                btn.dataset.armed = '0';
                btn.textContent = '卸载';
              }
            }, 4000);
            return;
          }
          btn.textContent = '卸载中…';
          await api.post('/api/plugins/uninstall', { id, backupData });
          view.mode = 'list';
          await draw();
        }
      } catch (error) {
        alert(`没成：${error.message}`);
      }
    });

    await draw();
    // 只在列表页自动刷新：详情页正在填参数，定时重绘会把没保存的输入清掉。
    const timer = setInterval(() => {
      if (view.mode === 'list') draw();
    }, 8000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  },
};