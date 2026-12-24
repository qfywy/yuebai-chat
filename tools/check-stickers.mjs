// 表情库自检：确认三包都读到了，检索和 id 解析都对。
// 用法：node tools/check-stickers.mjs
import {
  resolvePacksDir, scanPacks, loadRows, searchRows, tagStats, resolveId,
} from '../src/sticker-lib.js'

const dir = resolvePacksDir(undefined, process.cwd())
console.log('库目录:', dir)

const packs = scanPacks(dir)
console.log('包:', packs.map((p) => `${p.id}(${p.indexPath ? 'db' : 'files'})`).join(', '))

const rows = loadRows(packs)
console.log('条目:', rows.length, '｜带 caption:', rows.filter((r) => r.caption).length)
console.log('分类:', tagStats(rows).map((s) => `${s.tag}=${s.count}`).join(' '))

for (const query of ['委屈道歉', '别催我', '开心', '猫', '完全不存在的词']) {
  const r = searchRows(rows, query, 5)
  console.log(`\n[${query}] 命中 ${r.memes.length} 张`)
  for (const m of r.memes) console.log('   ', m.id, '｜', m.caption)
}

const sample = rows[0]
console.log('\n解析正常 id:', resolveId(packs, sample.id))
console.log('解析穿越 id:', resolveId(packs, 'whale-girl-emoji/memes/../../index.db'))
console.log('解析乱写 id:', resolveId(packs, 'whale-girl-emoji/../../config.json'))
console.log('解析旧名字:', resolveId(packs, '无语'))
