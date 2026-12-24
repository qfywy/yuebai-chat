// 表情库（meme-packs）的读取与检索。
//
// 为什么单独抽一层：工具层（MCP server）要知道「有哪些图、这张是什么」，
// 桥的核心（bus）要知道「这个 id 对应磁盘上哪个文件」。两边都得读同一个库，
// 但谁都不该知道对方的细节，所以把它们共同需要的那点东西放这儿。
//
// 库的形态：一个父目录下若干「包」，每个包里有 memes/ 子目录和 index.db。
// index.db 由 dsh-meme 生成与维护（caption 是给模型读的画面描述，keywords
// 是空格分隔的同义词）。这一层只读，不写 —— 增删表情仍然归 dsh-meme。
//
// 检索规则照搬 dsh-meme 的 searchRows：子串计分，命中词最多的那一档胜出，
// 同档内随机（同一个词反复搜能换一批），全都搜不到才降级成两字片段再搜一遍。
// 不做 embedding、不引 Fuse.js、不做多轮搜索：一百多张的量级，这些都不值。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

// 这是 ESM，没有全局 require；sqlite 也不是每个 node 版本都有，
// 所以用 createRequire 拿到一个可以按需、且能 try/catch 的加载器。
const require = createRequire(import.meta.url)

export const STICKER_EXTS = new Set(['.gif', '.png', '.jpg', '.jpeg', '.webp'])

/** id 的形态：`<包名>/memes/<情绪>/<文件名>`，包名只允许安全字符。 */
const ID_RE = /^([A-Za-z0-9_-]{1,64})\/memes\/([^\\/]+(?:\/[^\\/]+)*)$/

export function defaultPacksDir() {
  return path.join(os.homedir(), '.dsh', 'meme-packs')
}

/** 支持 `~` 开头和相对路径；相对路径相对仓库根。 */
export function resolvePacksDir(raw, root) {
  const text = String(raw ?? '').trim()
  if (!text) return defaultPacksDir()
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    return path.resolve(os.homedir(), text.slice(1).replace(/^[\\/]/, ''))
  }
  return path.resolve(root ?? process.cwd(), text)
}

/**
 * 扫包。一个包 = 一个带 memes/ 子目录的文件夹。
 * 没有 index.db 的包也收：只是检索时退化成按文件名找。
 */
export function scanPacks(dir) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const packs = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const packDir = path.join(dir, entry.name)
    const memesDir = path.join(packDir, 'memes')
    if (!fs.existsSync(memesDir)) continue
    const indexPath = path.join(packDir, 'index.db')
    packs.push({
      id: entry.name,
      dir: packDir,
      memesDir,
      indexPath: fs.existsSync(indexPath) ? indexPath : null,
    })
  }
  return packs
}

/** 没有 index.db 时的兜底：按文件名当描述，情绪取 memes/ 下的目录名。 */
function rowsFromFilesystem(pack) {
  const rows = []
  const walk = (dir, tag) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, tag || entry.name)
        continue
      }
      if (!STICKER_EXTS.has(path.extname(entry.name).toLowerCase())) continue
      const rel = path.relative(pack.dir, full).split(path.sep).join('/')
      rows.push({
        pack: pack.id,
        path: rel,
        tag: tag || '',
        file_name: entry.name,
        caption: path.basename(entry.name, path.extname(entry.name)),
        keywords: '',
      })
    }
  }
  walk(pack.memesDir, '')
  return rows
}

/**
 * 读所有包的索引，合并成一份扁平列表。
 * 每条补两个字段：`pack`（包名）和 `id`（写进 send 的那个键）。
 */
export function loadRows(packs) {
  const rows = []
  for (const pack of packs) {
    let packRows = null
    if (pack.indexPath) {
      try {
        // 只为读索引而引入 sqlite；拿不到就安静降级成扫文件。
        const { DatabaseSync } = require('node:sqlite')
        let db
        try {
          db = new DatabaseSync(pack.indexPath, { readOnly: true })
        } catch {
          // 只读模式打不开（旧版本或不支持）时退回普通打开；这一层仍然只发 SELECT。
          db = new DatabaseSync(pack.indexPath)
        }
        packRows = db.prepare(
          'SELECT path, tag, file_name, caption, COALESCE(keywords, \'\') AS keywords FROM memes',
        ).all()
        db.close()
      } catch {
        packRows = null
      }
    }
    const list = packRows ?? rowsFromFilesystem(pack)
    for (const row of list) {
      const rel = String(row.path ?? '').split(path.sep).join('/')
      if (!rel || !STICKER_EXTS.has(path.extname(rel).toLowerCase())) continue
      rows.push({
        pack: pack.id,
        path: rel,
        id: `${pack.id}/${rel}`,
        tag: String(row.tag ?? ''),
        file_name: String(row.file_name ?? path.basename(rel)),
        caption: String(row.caption ?? ''),
        keywords: String(row.keywords ?? ''),
      })
    }
  }
  return rows
}

/** 分词：逗号、空格、顿号、竖线都算隔开，全小写。 */
export function keywordTokens(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,，、;；|/]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

/** 两字片段：汉字拿不准分词时的兜底。 */
function biGrams(tokens) {
  const set = new Set()
  for (const token of tokens) {
    for (let i = 0; i + 2 <= token.length; i++) set.add(token.slice(i, i + 2))
  }
  return [...set]
}

function pickRandom(rows, n) {
  const pool = rows.slice()
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = pool[i]
    pool[i] = pool[j]
    pool[j] = tmp
  }
  return pool.slice(0, Math.max(0, n))
}

const rowHay = (row) => (
  `${row.tag || ''} ${row.caption || ''} ${row.keywords || ''} ${row.file_name || ''}`
).toLowerCase()

/**
 * 按描述搜图。返回 `{ query, tokens, memes }`；一条没命中就返回空，由调用方
 * 把真实分类统计交给模型 —— 不硬塞一张不相关的图。
 */
export function searchRows(rows, query, limit = 8) {
  const tokens = keywordTokens(query)
  if (tokens.length === 0) return { query: '', tokens: [], memes: [] }

  const scan = (words) => {
    const hits = []
    for (const row of rows) {
      const hay = rowHay(row)
      let score = 0
      for (const w of words) if (hay.includes(w)) score += 1
      if (score > 0) hits.push({ row, score })
    }
    return hits
  }

  let hits = scan(tokens)
  if (hits.length === 0) {
    const grams = biGrams(tokens)
    if (grams.length) hits = scan(grams)
  }
  if (hits.length === 0) return { query: tokens.join(' '), tokens, memes: [] }

  const best = Math.max(...hits.map((h) => h.score))
  return {
    query: tokens.join(' '),
    tokens,
    memes: pickRandom(hits.filter((h) => h.score === best).map((h) => h.row), limit),
  }
}

/** 分类统计：让模型在搜不到时知道手上有些什么桶。 */
export function tagStats(rows) {
  const stats = new Map()
  for (const row of rows) {
    const tag = row.tag || '未分类'
    stats.set(tag, (stats.get(tag) ?? 0) + 1)
  }
  return [...stats.entries()].sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count }))
}

/**
 * 把一个 id 解析成磁盘上的文件，顺带做路径穿越防护。
 * 只认 `<包名>/memes/...`，解析结果必须落在该包目录之内。
 */
export function resolveId(packs, rawId) {
  const text = String(rawId ?? '').trim()
  const match = ID_RE.exec(text)
  if (!match) return { ok: false, reason: 'BAD_ID' }
  const packId = match[1]
  const pack = packs.find((p) => p.id === packId)
  if (!pack) return { ok: false, reason: 'NO_PACK' }

  const rel = match[2]
  if (rel.split('/').includes('..')) return { ok: false, reason: 'BAD_ID' }
  const file = path.resolve(pack.dir, 'memes', ...rel.split('/'))
  if (!file.startsWith(`${pack.dir}${path.sep}`)) return { ok: false, reason: 'BAD_ID' }
  const ext = path.extname(file).toLowerCase()
  if (!STICKER_EXTS.has(ext)) return { ok: false, reason: 'BAD_ID' }
  if (!fs.existsSync(file)) return { ok: false, reason: 'MISSING' }

  return {
    ok: true,
    id: `${packId}/memes/${rel}`,
    file,
    format: ext.slice(1),
    name: path.basename(file, ext),
    pack: packId,
  }
}
