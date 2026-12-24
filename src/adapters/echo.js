// 终端 adapter：把 stdin 的每一行当成一条私聊消息。
// 存在的意义：不开 QQ、不碰 SnowLuma，也能把 core 全链路跑一遍。

import readline from 'node:readline';

export default function createEchoAdapter(config = {}, ctx = {}) {
  const log = ctx.log ?? console.log;
  let rl = null;
  let handler = null;

  return {
    name: 'echo',
    capabilities: { private: true, group: false, image: false, voice: false, file: false },

    async start(onMessage) {
      handler = onMessage;
      rl = readline.createInterface({ input: process.stdin, terminal: false });
      rl.on('line', (line) => {
        const text = line.trim();
        if (!text) return;
        handler?.({
          platform: 'echo',
          conversation: { kind: 'private', id: 'local' },
          sender: { id: 'local', name: '终端' },
          text,
          raw: null,
          at: Date.now(),
        });
      });
      rl.on('close', () => log('[echo] 输入结束（EOF），不会再收到新消息'));
      log('[echo] 已启动：直接打字回车算一条消息。Ctrl+C 退出。');
    },

    async send(outgoing) {
      const conv = outgoing.conversation ?? {};
      log(`[echo → ${conv.kind}:${conv.id}] 共 ${outgoing.parts.length} 条`);
      for (const p of outgoing.parts) {
        if (p.type === 'text') log(`  │ ${p.text}`);
        else log(`  │ <${p.type}${p.text ? `: ${p.text}` : ''}>`);
      }
    },

    async stop() {
      rl?.close();
      rl = null;
    },
  };
}
