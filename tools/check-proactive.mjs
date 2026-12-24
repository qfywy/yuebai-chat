// 主动开口行为验证：区间是否随机、概率是否接近配置值、提示词长什么样。
// 用法：node tools/check-proactive.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import createDefaultPolicy from '../src/policies/default.js'

const KEY = 'onebot11:private:1'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuebai-chat-proactive-'))
const stateFile = path.join(dir, 'state', 'wake.json')
fs.mkdirSync(path.dirname(stateFile), { recursive: true })

const params = {
  wake: {
    hintAfterMs: 1000,
    proactive: {
      enabled: true, idleMinMs: 30_000, idleMaxMs: 60_000, chance: 0.3,
    },
  },
}

const seed = (speakAgoMs, lastProactiveAt = 0) => {
  fs.writeFileSync(stateFile, JSON.stringify({
    [KEY]: {
      lastSpeakAt: Date.now() - speakAgoMs, lastProactiveAt, lastHintAt: 0, lastSeen: '我洗个澡，马上回来',
    },
  }))
}

// ① 本轮结束后排的定时，落点应该在 [30s, 60s]
const waits = []
for (let i = 0; i < 20; i += 1) {
  seed(0)
  const p = await createDefaultPolicy(params, { log: () => {}, root: dir })
  const captured = []
  p.onAfterSend({
    key: KEY,
    parts: [{ type: 'text', text: '嗯' }],
    schedule: { set: (o) => captured.push(o.afterMs), clear: () => {} },
  })
  waits.push(Math.round(captured[0] / 1000))
}
console.log('① 20 次排出的等待（秒）:', waits.join(' '))
console.log('   最小', Math.min(...waits), '最大', Math.max(...waits), '（应全部落在 30–60）')

// ② 到点后真的发起的比例
let asks = 0
const N = 200
for (let i = 0; i < N; i += 1) {
  seed(120_000)
  const p = await createDefaultPolicy(params, { log: () => {}, root: dir })
  p.onTimer({
    key: KEY, tag: 'proactive', askOnce: () => { asks += 1; return { ok: true } }, schedule: { set() {}, clear() {} },
  })
}
console.log(`② ${N} 次到点里发起 ${asks} 次 = ${(asks / N).toFixed(2)}（期望 ≈0.30）`)

// ③ 主动轮喂给她的提示词
seed(90 * 60_000)
const p3 = await createDefaultPolicy(params, { log: () => {}, root: dir })
let promptText = null
p3.onTimer({
  key: KEY,
  tag: 'proactive',
  askOnce: ({ prompt }) => { promptText = prompt; return { ok: true } },
  schedule: { set() {}, clear() {} },
})
console.log('\n③ 主动轮喂进去的原文：\n---')
console.log(promptText ?? '(这轮没发起)')
console.log('---')

fs.rmSync(dir, { recursive: true, force: true })
