// 表情工具探针：起真的 MCP server，按协议走一遍 sticker_list / sticker_look。
// 用法：node tools/probe-stickers.mjs
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const server = spawn(process.execPath, [path.join(root, 'src/mcp/server.js')], { stdio: ['pipe', 'pipe', 'pipe'] })

let buffer = ''
const pending = new Map()

server.stdout.on('data', (chunk) => {
  buffer += chunk.toString()
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx)
    buffer = buffer.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    const resolve = pending.get(msg.id)
    if (resolve) { pending.delete(msg.id); resolve(msg) }
  }
})
server.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`))

let seq = 0
const call = (method, params) => {
  seq += 1
  const id = seq
  return new Promise((resolve) => {
    pending.set(id, resolve)
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

const init = await call('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'probe' } })
console.log('server:', init.result.serverInfo.name, init.result.serverInfo.version)

const list = await call('tools/list', {})
console.log('工具:', list.result.tools.map((t) => t.name).join(', '))
const send = list.result.tools.find((t) => t.name === 'send')
console.log('send 的 sticker 说明:', send.inputSchema.properties.parts.items.anyOf[1].properties.sticker.description)

const stats = await call('tools/call', { name: 'sticker_list', arguments: {} })
console.log(`\n[无参]\n${stats.result.content[0].text}`)

const hit = await call('tools/call', { name: 'sticker_list', arguments: { query: '委屈道歉' } })
console.log(`\n[委屈道歉]\n${hit.result.content[0].text}`)

const byTag = await call('tools/call', { name: 'sticker_list', arguments: { tag: 'shy' } })
console.log(`\n[tag=shy]\n${byTag.result.content[0].text}`)

const miss = await call('tools/call', { name: 'sticker_list', arguments: { query: '量子力学' } })
console.log(`\n[量子力学]\n${miss.result.content[0].text}`)

const look = await call('tools/call', { name: 'sticker_look', arguments: { name: 'whale-girl-emoji/memes/sad/1790141444477_754.png' } })
console.log('\n[look] 段数:', look.result.content.length, '｜首段:', look.result.content[0].type,
  '｜', look.result.content[0].mimeType, '｜说明:', look.result.content[1]?.text)

const bad = await call('tools/call', { name: 'sticker_look', arguments: { name: '../../config.json' } })
console.log('\n[穿越]', bad.result.content[0].text, '｜isError:', bad.result.isError)

server.kill()
