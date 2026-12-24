// 表情包轻管理（直连 meme-packs/custom/memes/<tag>/，与聊天页和 MCP sticker_list/look 同一份图库）。
// sticker-lib.js 原生支持无 index.db 的包：目录名 = 情绪分类，文件名 = 画面描述（建议起看得懂的中文名）。
// 只在 meme-packs 存一份，不在项目和 dist 里重复存副本。
//   - GET  /api/stickers        : 列出 custom 包的表情 + 全部 meme-packs 只读概览
//   - GET  /api/stickers/file   : 返回 custom 包的单张图片
//   - POST /api/stickers/upload : 上传一张图片到 custom/memes/<tag>/（≤3MB）
//   - POST /api/stickers/delete : 删除 custom/memes/<tag>/ 中的一张图片

import fs from 'node:fs';
import path from 'node:path';
import { resolvePacksDir, scanPacks, loadRows, STICKER_EXTS } from '../../sticker-lib.js';

const CUSTOM_PACK_ID = 'custom';
export const STICKER_TAGS = [
  ['daily', '日常'],
  ['happy', '开心'],
  ['angry', '生气'],
  ['sad', '难过'],
  ['confused', '疑惑'],
  ['shy', '害羞'],
  ['speechless', '无语'],
  ['surprised', '惊讶'],
  ['sleep', '困倦'],
  ['work', '搬砖'],
];
const VALID_TAGS = new Set(STICKER_TAGS.map(([id]) => id));
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const MAX_BYTES = 3 * 1024 * 1024;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function customMemesDirOf(root, cfg) {
  const packsDir = resolvePacksDir(cfg?.stickers?.packsDir, root);
  return { packsDir, memesDir: path.join(packsDir, CUSTOM_PACK_ID, 'memes') };
}

function safeTag(raw) {
  const t = String(raw ?? 'daily').trim().toLowerCase();
  return VALID_TAGS.has(t) ? t : '';
}

function safeFileName(raw) {
  const base = path.basename(String(raw ?? '').trim());
  if (!base || base.includes('..') || /[<>:"/\\|?*\x00-\x1f]/.test(base)) return '';
  const ext = path.extname(base).toLowerCase();
  if (!STICKER_EXTS.has(ext)) return '';
  return base;
}

export default {
  id: 'stickers',
  routes: [
    {
      method: 'GET',
      path: '/api/stickers',
      handler({ root, config }) {
        const cfg = config();
        const { packsDir, memesDir } = customMemesDirOf(root, cfg);
        const items = [];

        if (fs.existsSync(memesDir)) {
          for (const tagEnt of fs.readdirSync(memesDir, { withFileTypes: true })) {
            if (!tagEnt.isDirectory()) continue;
            const tag = tagEnt.name;
            const tagDir = path.join(memesDir, tag);
            for (const ent of fs.readdirSync(tagDir, { withFileTypes: true })) {
              if (!ent.isFile()) continue;
              const ext = path.extname(ent.name).toLowerCase();
              if (!STICKER_EXTS.has(ext)) continue;
              const full = path.join(tagDir, ent.name);
              try {
                const st = fs.statSync(full);
                items.push({
                  id: `${CUSTOM_PACK_ID}/memes/${tag}/${ent.name}`,
                  tag,
                  file: ent.name,
                  name: path.basename(ent.name, ext),
                  bytes: st.size,
                  mtime: st.mtimeMs,
                  url: `/api/stickers/file?tag=${encodeURIComponent(tag)}&name=${encodeURIComponent(ent.name)}`,
                });
              } catch { /* ignore */ }
            }
          }
        }
        items.sort((a, b) => b.mtime - a.mtime);

        // 只读概览全部 meme-packs（不读图片内容）
        let packs = [];
        try {
          const list = scanPacks(packsDir);
          const rows = loadRows(list);
          packs = list.map((p) => ({
            id: p.id,
            count: rows.filter((r) => String(r.id ?? '').startsWith(`${p.id}/`)).length,
          }));
        } catch { /* ignore */ }

        return {
          packsDir,
          customPack: CUSTOM_PACK_ID,
          customReady: fs.existsSync(memesDir),
          tags: STICKER_TAGS,
          items,
          packs,
        };
      },
    },
    {
      method: 'GET',
      path: '/api/stickers/file',
      handler({ root, config, url, res }) {
        const tag = safeTag(url?.searchParams?.get('tag'));
        const name = safeFileName(url?.searchParams?.get('name'));
        if (!tag || !name) throw httpError(400, '参数不合法');
        const { memesDir } = customMemesDirOf(root, config());
        const full = path.resolve(memesDir, tag, name);
        if (!full.startsWith(path.resolve(memesDir) + path.sep) || !fs.existsSync(full)) {
          throw httpError(404, '找不到该表情');
        }
        const ext = path.extname(name).toLowerCase();
        const st = fs.statSync(full);
        res.writeHead(200, {
          'content-type': MIME[ext] ?? 'application/octet-stream',
          'content-length': st.size,
          'cache-control': 'public, max-age=300',
        });
        fs.createReadStream(full).pipe(res);
      },
    },
    {
      method: 'POST',
      path: '/api/stickers/upload',
      handler({ root, config, body, log }) {
        const tag = safeTag(body?.tag ?? 'daily');
        if (!tag) throw httpError(400, '分类不合法');
        const name = safeFileName(body?.filename);
        if (!name) throw httpError(400, '文件名不合法或格式不支持（仅支持 png/jpg/gif/webp）');
        const b64 = String(body?.dataBase64 ?? '').trim();
        if (!b64) throw httpError(400, '缺少图片数据');
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length || buf.length > MAX_BYTES) throw httpError(400, '图片为空或超过 3MB 上限');

        const { memesDir } = customMemesDirOf(root, config());
        const isNewPack = !fs.existsSync(memesDir);
        const tagDir = path.join(memesDir, tag);
        fs.mkdirSync(tagDir, { recursive: true });
        fs.writeFileSync(path.join(tagDir, name), buf);

        log?.(`[stickers] 已上传表情 ${CUSTOM_PACK_ID}/memes/${tag}/${name}（${Math.round(buf.length / 1024)} KB）`);
        return {
          ok: true,
          id: `${CUSTOM_PACK_ID}/memes/${tag}/${name}`,
          tag,
          file: name,
          bytes: buf.length,
          isNewPack,
        };
      },
    },
    {
      method: 'POST',
      path: '/api/stickers/delete',
      handler({ root, config, body, log }) {
        const tag = safeTag(body?.tag);
        const name = safeFileName(body?.file);
        if (!tag || !name) throw httpError(400, '参数不合法');
        const { memesDir } = customMemesDirOf(root, config());
        const full = path.resolve(memesDir, tag, name);
        if (!full.startsWith(path.resolve(memesDir) + path.sep) || !fs.existsSync(full)) {
          throw httpError(404, '找不到该表情');
        }
        fs.unlinkSync(full);
        log?.(`[stickers] 已删除表情 ${CUSTOM_PACK_ID}/memes/${tag}/${name}`);
        return { ok: true, tag, file: name };
      },
    },
  ],
};
