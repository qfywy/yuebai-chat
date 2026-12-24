// 插件面板的后端：列表 / 开关 / 卸载。
//
// 和三件事刻意不同：
//   1. 不做「停用目录」回收站 —— 卸载就是删 plugins/<id>，记忆这些数据也一起走（用户要的就是这个）
//   2. 不在控制台里跑插件 —— 只有桥进程（4101/4102 之外的 src/main.js）才加载插件，
//      这里只读写 plugins.json，桥每 5 秒看一次文件，改完下一轮就生效
//   3. 卸载只认扫描出来的目录名，不拼用户传进来的路径

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function copyDirRecursive(src, dst, { skipNames = new Set() } = {}) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(ent.name)) continue;
    const from = path.join(src, ent.name);
    const to = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursive(from, to, { skipNames });
    else if (ent.isFile()) fs.copyFileSync(from, to);
  }
}

function findPluginRoot(extractDir) {
  const direct = readJson(path.join(extractDir, 'manifest.json')) ?? readJson(path.join(extractDir, 'plugin.json'));
  if (direct?.id) return { dir: extractDir, manifest: direct };
  const dirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== '__MACOSX');
  if (dirs.length === 1) {
    const sub = path.join(extractDir, dirs[0].name);
    const m = readJson(path.join(sub, 'manifest.json')) ?? readJson(path.join(sub, 'plugin.json'));
    if (m?.id) return { dir: sub, manifest: m };
  }
  return null;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = Number(status) || 500;
  return error;
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else {
      try { total += fs.statSync(full).size; } catch { /* 算不到就不算 */ }
    }
  }
  return total;
}

const pluginsDirOf = (root) => path.join(root, 'plugins');
const stateFileOf = (root) => path.join(root, 'state', 'plugins.json');

function scan(root) {
  const dir = pluginsDirOf(root);
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pluginDir = path.join(dir, entry.name);
    const manifest = readJson(path.join(pluginDir, 'manifest.json')) ?? readJson(path.join(pluginDir, 'plugin.json'));
    if (!manifest?.id) continue;
    found.push({
      id: String(manifest.id),
      dir: entry.name,
      name: String(manifest.name ?? manifest.id),
      version: String(manifest.version ?? ''),
      description: String(manifest.description ?? ''),
      hooks: Array.isArray(manifest.hooks) ? manifest.hooks.map(String) : [],
      defaultEnabled: manifest.enabled !== false,
      // 声明式界面：参数表单与自定义数据面板都由插件 manifest 自己描述，核心面板不认识具体插件。
      panel: typeof manifest.panel === 'string' ? manifest.panel : null,
      settings: manifest.settings && typeof manifest.settings === 'object' ? manifest.settings : null,
      bytes: dirSize(pluginDir),
    });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

function enabledMap(root) {
  const raw = readJson(stateFileOf(root)) ?? {};
  const map = {};
  for (const [id, value] of Object.entries(raw.enabled ?? raw)) {
    if (id === 'enabled') continue;
    map[id] = typeof value === 'object' && value ? value.enabled !== false : value !== false;
  }
  return map;
}

function saveEnabled(root, map) {
  writeJson(stateFileOf(root), { enabled: map });
}

export default {
  id: 'plugins',
  routes: [
    {
      method: 'GET',
      path: '/api/plugins',
      handler({ root }) {
        const on = enabledMap(root);
        const items = scan(root).map((item) => ({
          ...item,
          enabled: on[item.id] === undefined ? item.defaultEnabled : on[item.id],
        }));
        // 插件参数住在 config.json 的 plugins.<id> 段：桥每轮读它，改完下一轮生效。
        const cfg = readJson(path.join(root, 'config.json')) ?? {};
        return { dir: pluginsDirOf(root), items, config: cfg.plugins ?? {} };
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/toggle',
      handler({ root, body }) {
        const id = String(body?.id ?? '').trim();
        if (!ID_RE.test(id)) throw httpError(400, 'id 不合法');
        const target = scan(root).find((p) => p.id === id);
        if (!target) throw httpError(404, `没有这个插件：${id}`);
        const on = enabledMap(root);
        on[id] = body?.enabled === true;
        saveEnabled(root, on);
        return { ok: true, id, enabled: on[id], note: '桥每 5 秒扫一次开关，下一轮就生效' };
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/config',
      handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!ID_RE.test(id)) throw httpError(400, 'id 不合法');
        const params = body?.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          throw httpError(400, 'params 必须是对象');
        }
        const file = path.join(root, 'config.json');
        const cfg = readJson(file);
        if (!cfg) throw httpError(500, 'config.json 读不出来，不敢写');
        const clean = {};
        for (const [key, value] of Object.entries(params)) {
          if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key)) continue;
          if (typeof value === 'boolean') {
            clean[key] = value;
            continue;
          }
          if (typeof value === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(value.trim())) {
            const [h, m] = value.trim().split(':');
            clean[key] = `${String(Number(h)).padStart(2, '0')}:${m}`;
            continue;
          }
          if (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(value.trim())) {
            clean[key] = value.trim();
            continue;
          }
          if (typeof value === 'string' && key === 'city') {
            clean[key] = value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
            continue;
          }
          const n = Number(value);
          // 阈值/降权是小数（0.35、0.1），不能 round 成 0。
          if (Number.isFinite(n) && n >= 0) clean[key] = Number(n.toFixed(3));
        }
        cfg.plugins = { ...(cfg.plugins ?? {}), [id]: clean };
        writeJson(file, cfg);
        log?.(`[plugins] 写了 ${id} 的参数：${JSON.stringify(clean)}`);
        return { ok: true, id, params: clean, note: '桥下一轮读 config.json 就按新参数走，不用重启' };
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/uninstall',
      handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!ID_RE.test(id)) throw httpError(400, 'id 不合法');
        const target = scan(root).find((p) => p.id === id);
        if (!target) throw httpError(404, `没有这个插件：${id}`);

        // 可选备份 data/：卸载前留一份到 state/plugin-backups/，免得手滑丢记忆或手账。
        let backupDir = null;
        if (body?.backupData === true) {
          const dataSrc = path.join(root, 'plugins', target.dir, 'data');
          if (fs.existsSync(dataSrc)) {
            backupDir = path.join(root, 'state', 'plugin-backups', `${id}-${stampNow()}`);
            copyDirRecursive(dataSrc, backupDir);
          }
        }

        // 运行副本先删；项目根那份（如果存在）也删，否则下次同步会把它复制回来。
        const removed = [];
        const candidates = [
          path.join(root, 'plugins', target.dir),
          path.resolve(root, '..', '..', 'plugins', target.dir),
        ];
        for (const dir of candidates) {
          if (!fs.existsSync(dir)) continue;
          fs.rmSync(dir, { recursive: true, force: true });
          removed.push(dir);
        }
        if (!removed.length) throw httpError(500, '没删掉任何目录（权限？）');

        const on = enabledMap(root);
        if (Object.prototype.hasOwnProperty.call(on, id)) {
          delete on[id];
          saveEnabled(root, on);
        }
        log?.(`[plugins] 已卸载 ${id}${backupDir ? `（已备份 data 到 ${backupDir}）` : ''}：${removed.join('、')}`);
        return {
          ok: true,
          id,
          removed,
          backupDir,
          note: backupDir
            ? `已卸载，原 data 已备份到 ${path.relative(root, backupDir)}`
            : '插件目录连同里面的数据一起删了，桥下一轮就不再加载它',
        };
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/reload',
      async handler({ root, body, log }) {
        const id = String(body?.id ?? '').trim();
        if (!ID_RE.test(id)) throw httpError(400, 'id 不合法');
        const cfg = readJson(path.join(root, 'config.json')) ?? {};
        const gw = cfg.gateway ?? {};
        const host = String(gw.host ?? '127.0.0.1');
        const port = Number(gw.port) || 4101;
        let res;
        try {
          res = await fetch(`http://${host}:${port}/plugin-action`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(gw.token ? { authorization: `Bearer ${gw.token}` } : {}),
            },
            body: JSON.stringify({ plugin: id, action: '__reload__' }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch (error) {
          throw httpError(502, `桥网关连不上（桥没在跑？）：${error?.message ?? error}`);
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.ok === false) {
          throw httpError(400, data?.error ?? `热重载失败（HTTP ${res.status}）`);
        }
        log?.(`[plugins] 已触发热重载 ${id}`);
        return data;
      },
    },
    {
      method: 'POST',
      path: '/api/plugins/import',
      async handler({ root, body, log }) {
        const b64 = String(body?.dataBase64 ?? '').trim();
        if (!b64) throw httpError(400, '缺少 zip 数据');
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length || buf.length > 3 * 1024 * 1024) {
          throw httpError(400, '插件包为空或超过 3MB 上限');
        }
        const tag = crypto.randomBytes(4).toString('hex');
        const tmpZip = path.join(os.tmpdir(), `yuebai-plug-${tag}.zip`);
        const tmpDir = path.join(os.tmpdir(), `yuebai-plug-${tag}`);
        const cleanup = () => {
          try { fs.rmSync(tmpZip, { force: true }); } catch { /* ignore */ }
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        };
        try {
          fs.writeFileSync(tmpZip, buf);
          fs.mkdirSync(tmpDir, { recursive: true });
          if (process.platform === 'win32') {
            const src = tmpZip.replace(/'/g, "''");
            const dst = tmpDir.replace(/'/g, "''");
            await execFileAsync(
              'powershell.exe',
              ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${src}' -DestinationPath '${dst}' -Force`],
              { windowsHide: true, timeout: 30_000 },
            );
          } else {
            await execFileAsync('unzip', ['-o', tmpZip, '-d', tmpDir], { timeout: 30_000 });
          }

          const found = findPluginRoot(tmpDir);
          if (!found) throw httpError(400, 'zip 里找不到合法的 manifest.json（或 plugin.json）');
          const id = String(found.manifest.id).trim();
          if (!ID_RE.test(id)) throw httpError(400, `插件 id 不合法：${id}`);

          // 写入当前运行目录；若当前是 dist/yuebai-chat 且源码根存在，也同步一份免得被覆盖。
          const targets = [path.join(root, 'plugins', id)];
          const repoPlugins = path.resolve(root, '..', '..', 'plugins');
          if (fs.existsSync(repoPlugins) && path.resolve(repoPlugins) !== path.resolve(path.join(root, 'plugins'))) {
            targets.push(path.join(repoPlugins, id));
          }
          const upgraded = fs.existsSync(targets[0]);
          for (const dst of targets) {
            // 升级覆盖时保留原有 data/ 目录，不丢用户数据
            const keepData = fs.existsSync(path.join(dst, 'data'));
            copyDirRecursive(found.dir, dst, { skipNames: keepData ? new Set(['data']) : new Set() });
          }
          log?.(`[plugins] 已${upgraded ? '更新' : '导入'}插件 ${id}（${found.manifest.name ?? id}）`);
          return {
            ok: true,
            id,
            name: String(found.manifest.name ?? id),
            upgraded,
            note: upgraded
              ? `已更新插件 ${id}（已保留原有 data/ 数据），桥 5 秒内识别或点「热重载」立即生效`
              : `已导入插件 ${id}，桥会在 5 秒内自动加载`,
          };
        } finally {
          cleanup();
        }
      },
    },
  ],
};
