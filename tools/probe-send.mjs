// 单轮探测：她到底能不能调 send。
// 起假网关 → 新会话 → 一条明确指令 → 看 inbox 有没有东西。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import createDshAgent from '../src/agents/dsh.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const TOKEN = String(cfg.gateway?.token ?? '');
const PORT = Number(cfg.gateway?.port ?? 4101);

const inbox = [];
const stub = http.createServer((req, res) => {
  const answer = (status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  const url = (req.url ?? '/').split('?')[0];
  if (url === '/health') return answer(200, { ok: true });
  if (req.method !== 'POST') return answer(405, { ok: false, error: '只接受 POST' });
  if (TOKEN && String(req.headers.authorization ?? '') !== `Bearer ${TOKEN}`) return answer(401, { ok: false, error: 'token 不对' });
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let p = {};
    try { p = JSON.parse(raw || '{}'); } catch { return answer(400, { ok: false, error: 'bad json' }); }
    inbox.push(p);
    return answer(200, { ok: true, dryRun: true, sent: Array.isArray(p.parts) ? p.parts.length : 1 });
  });
});
await new Promise((resolve, reject) => { stub.once('error', reject); stub.listen(PORT, '127.0.0.1', () => { stub.off('error', reject); resolve(); }); });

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

const text = '用 send 工具给我发一句「在」，别的什么都别写，正文一个字都不要留。';
const r = await agent.ask({ conversationKey: 'probe-send-2', text });
console.log('\n──────── 探测结果 ────────');
console.log('他：' + text);
console.log('inbox 收到：' + (inbox.length ? JSON.stringify(inbox, null, 0) : '（一条都没有，她没调 send）'));
console.log('正文：' + JSON.stringify(r.text || ''));

await agent.stop();
await new Promise((resolve) => stub.close(resolve));
process.exit(0);
