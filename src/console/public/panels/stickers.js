// 表情包轻管理面板：直连 meme-packs/custom/memes/<分类>/，与聊天页表情面板和模型 sticker_list/look 共用同一份图库。
// 图片全部 loading="lazy"，零定时轮询，不占常驻内存。

const esc = (v) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const kb = (b) => `${Math.max(1, Math.round((Number(b) || 0) / 1024))} KB`;

export default {
  id: 'stickers',
  title: '表情包',
  order: 75,

  async render(el, api) {
    let disposed = false;
    let tagLabel = {};

    el.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <h1 style="margin-bottom:4px">表情包</h1>
          <div class="sub" id="stk-sub" style="margin-bottom:0">读取中…</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select id="stk-tag" title="上传到哪个情绪分类" style="padding:6px 10px">
            <option value="daily">日常 (daily)</option>
          </select>
          <input type="file" id="stk-input" accept="image/png,image/jpeg,image/gif,image/webp" multiple style="display:none">
          <button type="button" class="act primary" id="stk-upload">上传表情（可多选）</button>
        </div>
      </div>
      <div id="stk-msg" class="msg" style="margin-top:10px"></div>
      <div id="stk-packs" style="margin-top:12px"></div>
      <div id="stk-grid" style="margin-top:14px;display:grid;grid-template-columns:repeat(auto-fill,minmax(136px,1fr));gap:10px"></div>
    `;

    const sub = el.querySelector('#stk-sub');
    const msg = el.querySelector('#stk-msg');
    const tagSel = el.querySelector('#stk-tag');
    const packsBox = el.querySelector('#stk-packs');
    const grid = el.querySelector('#stk-grid');
    const picker = el.querySelector('#stk-input');
    const uploadBtn = el.querySelector('#stk-upload');

    function say(text, kind = 'ok') {
      msg.className = `msg show ${kind}`;
      msg.textContent = text;
    }

    async function draw() {
      if (disposed) return;
      let data;
      try {
        data = await api.get('/api/stickers');
      } catch (error) {
        grid.innerHTML = `<div class="msg bad show">拉不到表情列表：${esc(error.message)}</div>`;
        return;
      }
      const tags = Array.isArray(data.tags) ? data.tags : [];
      if (tags.length) {
        const cur = tagSel.value || 'daily';
        tagLabel = Object.fromEntries(tags);
        tagSel.innerHTML = tags.map(([id, label]) => `<option value="${esc(id)}" ${id === cur ? 'selected' : ''}>${esc(label)} (${esc(id)})</option>`).join('');
      }
      const items = Array.isArray(data.items) ? data.items : [];
      const packs = Array.isArray(data.packs) ? data.packs : [];
      sub.textContent = `自定义包 custom 共 ${items.length} 张 · 文件名即画面描述，直接供聊天页和她调用（单张 ≤ 3MB）`;

      if (packs.length) {
        const sum = packs.map((p) => `${esc(p.id)}（${p.count} 张）`).join(' · ');
        packsBox.innerHTML = `<div class="card" style="padding:10px 14px;font-size:12.5px;color:var(--dim)">当前 meme-packs 全部表情包：${sum}</div>`;
      } else {
        packsBox.innerHTML = '';
      }

      if (!items.length) {
        grid.innerHTML = '<div class="empty" style="grid-column:1/-1">custom 包还是空的。选好分类、起个看得懂的文件名（如「委屈认错.png」），点右上角上传即可。</div>';
        return;
      }
      grid.innerHTML = items.map((it) => `
        <div class="card" style="padding:10px;display:flex;flex-direction:column;gap:6px;align-items:center">
          <img src="${esc(it.url)}" alt="${esc(it.name)}" loading="lazy"
            style="width:96px;height:96px;object-fit:contain;border-radius:8px;background:var(--bg)">
          <div style="font-size:12px;color:var(--text-strong);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(it.id)}">${esc(it.name)}</div>
          <div style="display:flex;align-items:center;justify-content:space-between;width:100%;font-size:11px;color:var(--dim);gap:4px">
            <span class="tag" style="padding:1px 6px;font-size:10.5px">${esc(tagLabel[it.tag] ?? it.tag)}</span>
            <span style="margin-left:auto">${kb(it.bytes)}</span>
            <button type="button" class="act danger" data-del="${esc(it.file)}" data-tag="${esc(it.tag)}" style="padding:2px 7px;font-size:11px">删</button>
          </div>
        </div>
      `).join('');
    }

    uploadBtn.addEventListener('click', () => picker.click());
    picker.addEventListener('change', async () => {
      const files = [...(picker.files ?? [])];
      picker.value = '';
      if (!files.length) return;
      const tag = tagSel.value || 'daily';
      uploadBtn.disabled = true;
      let ok = 0;
      let createdPack = false;
      const errs = [];
      for (const file of files) {
        try {
          const buf = await file.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          const res = await api.post('/api/stickers/upload', { tag, filename: file.name, dataBase64: btoa(bin) });
          if (res?.isNewPack) createdPack = true;
          ok += 1;
        } catch (error) {
          errs.push(`${file.name}: ${error.message}`);
        }
      }
      uploadBtn.disabled = false;
      if (errs.length) {
        say(`成功 ${ok} 张，失败 ${errs.length} 张（${errs[0]}）`, 'bad');
      } else {
        say(
          createdPack
            ? `已上传 ${ok} 张到「${tagLabel[tag] ?? tag}」。首次创建 custom 包，请重启一次桥让它加载进表情库（之后增删图即时生效）。`
            : `已上传 ${ok} 张到「${tagLabel[tag] ?? tag}」，聊天页和她都可以直接用了（缓存约 30 秒内刷新）。`,
          'ok',
        );
      }
      await draw();
    });

    grid.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-del]');
      if (!btn) return;
      const file = btn.dataset.del;
      const tag = btn.dataset.tag;
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = '确认';
        setTimeout(() => {
          if (btn.isConnected && btn.dataset.armed === '1') {
            btn.dataset.armed = '0';
            btn.textContent = '删';
          }
        }, 3000);
        return;
      }
      btn.disabled = true;
      try {
        await api.post('/api/stickers/delete', { tag, file });
        say(`已删除 ${file}`, 'ok');
        await draw();
      } catch (error) {
        say(`删除失败：${error.message}`, 'bad');
        btn.disabled = false;
      }
    });

    await draw();
    return () => { disposed = true; };
  },
};
