// 参数编辑。只放行「运行期参数」那几段；装配项（adapter/agent/policy/端口/token）
// 一律不写 —— 写了也不会生效，还会让人以为是自己操作错了。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { TOOLS } from '../../tool-catalog.js';

// 可写字段：这几段桥都支持热加载（behavior 里的连接级项除外，桥会自己喊「要重启」）。
// rooms 只放行参数（T/K/歇业/昨天这屋/批次头），成员表改不了 —— 那是装配项。
const EDITABLE = ['behavior', 'policies', 'allow', 'allowAllWhenEmpty', 'pricing', 'rooms', 'sendMode', 'tools', 'desktop'];

export default {
  id: 'config',
  routes: [
    {
      method: 'GET',
      path: '/api/config',
      handler({ root }) {
        const file = path.join(root, 'config.json');
        const raw = maskConfig(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
        return {
          file,
          editable: EDITABLE,
          config: raw,
          // 工具清单跟着目录走，面板不自己硬编码：catalog 里加一个工具，卡片就多一张。
          tools: TOOLS,
        };
      },
    },

    {
      method: 'PUT',
      path: '/api/config',
      handler({ root, body, log }) {
        if (!body || typeof body !== 'object') throw httpError(400, 'body 必须是 JSON 对象');
        const file = path.join(root, 'config.json');
        const current = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        const next = JSON.parse(JSON.stringify(current));

        for (const key of EDITABLE) {
          if (body[key] === undefined) continue;
          next[key] = body[key];
        }

        // 类型兜底：这几段必须是对象，写坏的会直接让桥拒绝加载
        for (const key of ['behavior', 'policies', 'allow', 'pricing', 'rooms', 'tools', 'desktop']) {
          if (next[key] != null && typeof next[key] !== 'object') {
            throw httpError(400, `${key} 必须是对象`);
          }
        }

        // 桌面版通用设置：写入 config.json 的同时把开机自启同步到当前用户 Run 项
        const autoStartNote = next.desktop ? syncAutoStart(root, next.desktop.autoStart === true) : '';

        // rooms 里的成员表是装配项：面板不碰它，写回来也必须是数组，防止被清空
        if (next.rooms && typeof next.rooms === 'object') {
          for (const [id, room] of Object.entries(next.rooms)) {
            if (!room || typeof room !== 'object') throw httpError(400, `rooms.${id} 必须是对象`);
            if (!Array.isArray(room.members)) throw httpError(400, `rooms.${id}.members 必须是数组`);
          }
        }

        // 备份一份再写，出错能手工回滚
        const bak = path.join(root, 'state', 'config.bak.json');
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        fs.writeFileSync(bak, JSON.stringify(current, null, 2), 'utf8');

        // 原子写：先写临时候再 rename，避免桥在轮询那一刻读到半截
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
        fs.renameSync(tmp, file);

        log?.('[console] config.json 已更新，等热加载应用');
        return { ok: true, note: `已写入 config.json，桥在 1~2 秒内自动应用（装配项需重启）${autoStartNote ? `；${autoStartNote}` : ''}` };
      },
    },
  ],
};

/** 脱敏：token 只留前 6 位。控制台是给人看的界面，没必要把凭据摊在屏幕上。 */
function maskConfig(cfg) {
  const out = JSON.parse(JSON.stringify(cfg));
  const cut = (s) => (typeof s === 'string' && s.length > 8 ? `${s.slice(0, 6)}••••${s.slice(-4)}` : s);

  if (out.gateway?.token) out.gateway.token = cut(out.gateway.token);
  for (const a of Object.values(out.adapters ?? {})) {
    for (const k of ['wsToken', 'httpToken', 'token']) if (a?.[k]) a[k] = cut(a[k]);
  }
  for (const a of Object.values(out.agents ?? {})) {
    if (a?.authToken) a.authToken = cut(a.authToken);
  }
  return out;
}

export function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

// 把「开机自动启动」落到 Windows 注册表（当前用户 Run 项）；只有便携版目录里有 exe 才写。
function syncAutoStart(root, enabled) {
  if (process.platform !== 'win32') return '';
  const exe = path.join(root, 'yuebai-chat.exe');
  if (!fs.existsSync(exe)) return '当前不是便携版目录（没有 yuebai-chat.exe），开机自启只在打包版里生效';
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  try {
    if (enabled) {
      execFileSync('reg', ['add', key, '/v', 'YuebaiChat', '/t', 'REG_SZ', '/d', `"${exe}"`, '/f'], { stdio: 'ignore' });
      return '开机自启已开启';
    }
    execFileSync('reg', ['delete', key, '/v', 'YuebaiChat', '/f'], { stdio: 'ignore' });
    return '开机自启已关闭';
  } catch (error) {
    if (!enabled) return ''; // 本来就没有这项，删不掉不算错
    return `开机自启没写进去（${error?.message ?? '注册表不可写'}）`;
  }
}
