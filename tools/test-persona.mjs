// 角色卡试聊（干净版）：起一个假网关，让 send 真的"发成功"，然后记录她到底发了什么。
//
//   node tools/test-persona.mjs
//
// 为什么需要假网关：
//   mcp 模式下模型的话是塞进 send 参数里的，正文只是漏出来的旁白。
//   真实部署时正文本来就该是空的 —— 只测正文等于测错东西。
//   但 yuebai-chat 主进程没起（不连 QQ、不碰 3001），gateway 4101 是空的，
//   send 必然失败，模型就会把"发不出去"写进正文，把人格测试搅浑。
//   所以这里在 4101 起一个只记录、真返回 ok 的桩。
//
// 隔离：不连 3001、不启 yuebai-chat 主进程、不往 QQ 发一个字节。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import createDshAgent from '../src/agents/dsh.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const TOKEN = String(cfg.gateway?.token ?? '');
const PORT = Number(cfg.gateway?.port ?? 4101);

const TURNS = ['今天好累', '你这话说得挺重', '在忙啥'];

const inbox = [];

const stub = http.createServer((req, res) => {
  const answer = (status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };
  const url = (req.url ?? '/').split('?')[0];
  if (url === '/health') return answer(200, { ok: true });
  if (req.method !== 'POST') return answer(405, { ok: false, error: '只接受 POST' });
  if (TOKEN && String(req.headers.authorization ?? '') !== `Bearer ${TOKEN}`) {
    return answer(401, { ok: false, error: 'token 不对' });
  }
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let payload = {};
    try { payload = JSON.parse(raw || '{}'); } catch { return answer(400, { ok: false, error: 'bad json' }); }
    inbox.push(payload);
    const n = Array.isArray(payload.parts) ? payload.parts.length : 1;
    return answer(200, { ok: true, dryRun: true, sent: n });
  });
});

await new Promise((resolve, reject) => {
  stub.once('error', reject);
  stub.listen(PORT, '127.0.0.1', () => { stub.off('error', reject); resolve(); });
});
console.log(`[stub] 假网关监听 ${PORT}（只记录，不发 QQ）`);

const agent = await createDshAgent(
  {
    baseUrl: '',
    agentPreset: 'yuebai-chat',
    reuseProtocolLayer: 'src/vendor/dsh-client.js',
    portCache: 'state/dsh-port.json',
    sessionCwd: 'state/agents-test',
    sessionsFile: 'state/test-sessions.json',
    requestTimeoutMs: 30000,
    turnTimeoutMs: 180000,
    model: 'deepseek-flash',
  },
  { log: (m) => console.log(String(m)) },
);

let total = 0;
for (const [i, text] of TURNS.entries()) {
  const before = inbox.length;
  const started = Date.now();
  try {
    const r = await agent.ask({ conversationKey: 'persona-test-v3', text });
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const fresh = inbox.slice(before);
    console.log(`\n──────── 第 ${i + 1} 轮（${secs}s）────────`);
    console.log(`他：${text}`);
    if (fresh.length) {
      for (const p of fresh) console.log(`她发：${JSON.stringify(p, null, 0)}`);
    } else {
      console.log('她发：（这一轮没调 send）');
    }
    if (r.text) console.log(`正文里多出来的字：${JSON.stringify(r.text)}`);
    if (r.usage) {
      total += Number(r.usage.total ?? 0) || 0;
      console.log(`[usage] ${JSON.stringify(r.usage)}`);
    }
  } catch (error) {
    console.log(`\n──────── 第 ${i + 1} 轮失败 ────────`);
    console.log(`他：${text}`);
    console.log(`错误：${error?.message ?? error}`);
  }
}

console.log(`\n合计约 ${total} token`);
await agent.stop();
await new Promise((resolve) => stub.close(resolve));
process.exit(0);
