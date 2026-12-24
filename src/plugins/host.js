// 插件宿主：扫 plugins/*/manifest.json，按 state/plugins.json 的开关决定谁生效。
//
// 约定很少，刻意少：
//   manifest.json  { id, name, version, description, entry?, enabled? }
//   entry 导出的模块  setup({ root, stateDir, log, manifest, pluginDir }) → { beforePrompt?, afterTurn? }
//   beforePrompt({ key, text, hint, now }) → string（拼进 prompt 的那一段，返回空就是什么都不加）
//   afterTurn({ key, text, reply, usage })  → void（在一轮结束、消息已发出后调）
//
// 插件抛错不能带崩桥：这里每个钩子都单独 try，失败只记日志、当它没返回。
// 卸载就是删目录（有意不做「停用目录」回收站），refresh 每几秒扫一次，删了下一轮就不在了。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPluginAllowedForKey } from '../friends.js';

function readJsonSafe(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createPluginHost({ root, log = () => {}, stateFile = null, intervalMs = 5000 } = {}) {
  const dir = path.join(root, 'plugins');
  const runtime = new Map(); // id -> { manifest, dir, hooks }
  const statePath = stateFile ?? path.join(root, 'state', 'plugins.json');
  let stateCache = { enabled: {} };
  let stateStamp = null;

  // 开关表：{ "memory": { "enabled": true } }，也容忍最简的 { "memory": true }。
  function readState() {
    try {
      const st = fs.statSync(statePath);
      const stamp = `${st.mtimeMs}:${st.size}`;
      if (stamp === stateStamp) return stateCache;
      const raw = readJsonSafe(statePath) ?? {};
      const map = {};
      for (const [id, value] of Object.entries(raw.enabled ?? raw)) {
        if (id === 'enabled') continue;
        map[id] = typeof value === 'object' && value ? value.enabled !== false : value !== false;
      }
      stateCache = { enabled: map };
      stateStamp = stamp;
    } catch {
      // 没有开关文件 = 全按 manifest 的缺省，不当成「全关」。
      stateCache = { enabled: {} };
      stateStamp = null;
    }
    return stateCache;
  }

  function scan() {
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
      // manifest.json 是规范名；plugin.json 是早期手写的那版，照认，免得为改个文件名动老目录。
      const manifest = readJsonSafe(path.join(pluginDir, 'manifest.json'))
        ?? readJsonSafe(path.join(pluginDir, 'plugin.json'));
      if (!manifest?.id) continue;
      found.push({ ...manifest, id: String(manifest.id), dir: pluginDir, entry: String(manifest.entry ?? 'index.mjs') });
    }
    return found;
  }

  let auxAsk = null;
  function setAuxAsk(fn) {
    auxAsk = typeof fn === 'function' ? fn : null;
  }

  let busBridgeRef = null;
  function setBusBridge(bridge) {
    busBridgeRef = bridge && typeof bridge === 'object' ? bridge : null;
  }

  async function loadOne(manifest, { bustCache = false } = {}) {
    const entryPath = path.join(manifest.dir, manifest.entry);
    const href = pathToFileURL(entryPath).href + (bustCache ? `?reload=${Date.now()}` : '');
    const mod = await import(href);
    const setup = typeof mod.setup === 'function' ? mod.setup : (typeof mod.default === 'function' ? mod.default : null);
    const askModel = (prompt, opts) => (auxAsk ? auxAsk(prompt, opts) : Promise.resolve(''));
    const busBridge = {
      askOnce: (p) => busBridgeRef?.askOnce?.(p) ?? { ok: false, reason: 'no-bus' },
      pickTarget: (k) => busBridgeRef?.pickTarget?.(k) ?? '',
      getLastSpeakAt: (k) => busBridgeRef?.getLastSpeakAt?.(k) ?? 0,
      pushLocalCard: (part) => busBridgeRef?.pushLocalCard?.(part) ?? false,
    };
    const hooks = setup
      ? await setup({ root, stateDir: path.join(root, 'state'), log, manifest, pluginDir: manifest.dir, askModel, busBridge })
      : (mod.default && typeof mod.default === 'object' ? mod.default : {});
    return hooks ?? {};
  }

  // 增删与启停都靠这一下：只加载已启用的插件；关掉或删掉的立刻调用 dispose() 并从内存释放。
  async function refresh() {
    const found = scan();
    const byId = new Map(found.map((m) => [m.id, m]));

    // 先卸载已删除或已停用的插件，释放定时器与文件句柄
    for (const [id, entry] of [...runtime.entries()]) {
      const manifest = byId.get(id);
      if (!manifest || !isOn(manifest)) {
        try { entry.hooks?.dispose?.(); } catch (error) {
          log(`[plugins] ${id}.dispose 出错：${error?.message ?? error}`);
        }
        runtime.delete(id);
        log(manifest ? `[plugins] 已停用并释放 ${id}` : `[plugins] 已从内存移除 ${id}`);
      }
    }

    // 再按需加载已启用的插件
    for (const manifest of found) {
      if (!isOn(manifest) || runtime.has(manifest.id)) continue;
      try {
        runtime.set(manifest.id, { manifest, dir: manifest.dir, hooks: await loadOne(manifest) });
        log(`[plugins] 加载 ${manifest.id}${manifest.name && manifest.name !== manifest.id ? `（${manifest.name}）` : ''}`);
      } catch (error) {
        log(`[plugins] ${manifest.id} 加载失败：${error?.message ?? error}`);
      }
    }
  }

  function isOn(manifest) {
    const value = readState().enabled[manifest.id];
    return value === undefined ? manifest.enabled !== false : value === true;
    }

  function active() {
    return [...runtime.values()].filter(({ manifest }) => isOn(manifest));
  }

  function beforePrompt(info) {
    const blocks = [];
    const isWakeOrFirst = Boolean(info?.firstTurn || info?.wake || info?.hint);
    for (const { manifest, hooks } of active()) {
      // 好友会话统一由宿主按好友的 plugins 开关 + manifest.friendSelectable 把关，插件本身零改造。
      if (!isPluginAllowedForKey(root, manifest, info?.key)) continue;
      // 默认只在唤醒轮或新会话首轮触发（保持旧版 memory 行为不变）；
      // 只有显式声明 everyTurn: true 的插件（如 memory-v2）才在连聊中按需做本地召回。
      if (!isWakeOrFirst && manifest.everyTurn !== true) continue;
      try {
        const out = typeof hooks.beforePrompt === 'function' ? hooks.beforePrompt(info) : '';
        if (typeof out === 'string' && out.trim()) blocks.push(out.trim());
      } catch (error) {
        log(`[plugins] ${manifest.id}.beforePrompt 出错：${error?.message ?? error}`);
      }
    }
    // 多个插件按 id 字典序拼，稳定；一个插件想控制顺序就自己排好再返回整块。
    return blocks.join('\n\n');
  }

  function afterTurn(info) {
    for (const { manifest, hooks } of active()) {
      if (!isPluginAllowedForKey(root, manifest, info?.key)) continue;
      try {
        hooks.afterTurn?.(info);
      } catch (error) {
        log(`[plugins] ${manifest.id}.afterTurn 出错：${error?.message ?? error}`);
      }
    }
  }

  // 会话轮转时喊一声：带上这一段的最近原话和 token 数，由插件决定要不要留成交接单。
  // 允许异步：插件可以在这一轮里把旧会话拿去写便条（info.ask），写完再返回。
  // 一个插件抛错/超时只影响它自己，别把轮转卡死 —— 所以每个钩子单独 await + try。
  async function onRotate(info) {
    for (const { manifest, hooks } of active()) {
      if (!isPluginAllowedForKey(root, manifest, info?.key)) continue;
      try {
        await hooks.onRotate?.(info);
      } catch (error) {
        log(`[plugins] ${manifest.id}.onRotate 出错：${error?.message ?? error}`);
      }
    }
  }

  // 该不该换会话：只在「沉睡之后」问一次（不是每轮），插件说换才换。
  // 没人认这件事（插件被卸了）就返回 null —— 桥不会自作主张换段。
  function shouldRotate(info) {
    for (const { manifest, hooks } of active()) {
      if (!isPluginAllowedForKey(root, manifest, info?.key)) continue;
      try {
        const out = hooks.shouldRotate?.(info);
        if (out && out.rotate === true) return { ...out, by: manifest.id };
      } catch (error) {
        log(`[plugins] ${manifest.id}.shouldRotate 出错：${error?.message ?? error}`);
      }
    }
    return null;
  }

  async function callAction(pluginId, action, payload) {
    const entry = runtime.get(String(pluginId));
    if (!entry || !isOn(entry.manifest)) {
      return { ok: false, error: `插件 ${pluginId} 未启用` };
    }
    if (typeof entry.hooks?.onAction !== 'function') {
      return { ok: false, error: `插件 ${pluginId} 不支持动作调用` };
    }
    try {
      return await entry.hooks.onAction(action, payload);
    } catch (error) {
      log(`[plugins] ${pluginId}.onAction(${action}) 出错：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  /** 单插件热重载：先释放旧实例（dispose），再跳过模块缓存重新加载。 */
  async function reload(pluginId) {
    const id = String(pluginId ?? '').trim();
    if (!id) return { ok: false, error: '缺少插件 id' };
    const existing = runtime.get(id);
    if (existing) {
      try { existing.hooks?.dispose?.(); } catch (error) {
        log(`[plugins] ${id}.dispose 出错：${error?.message ?? error}`);
      }
      runtime.delete(id);
    }
    stateStamp = null; // 强制重读一次开关状态
    const manifest = scan().find((m) => m.id === id);
    if (!manifest) return { ok: false, error: `找不到插件：${id}` };
    if (!isOn(manifest)) {
      log(`[plugins] ${id} 已释放（当前处于停用状态）`);
      return { ok: true, id, reloaded: false, note: '已释放（当前处于停用状态）' };
    }
    try {
      runtime.set(id, { manifest, dir: manifest.dir, hooks: await loadOne(manifest, { bustCache: true }) });
      log(`[plugins] 已热重载 ${id}`);
      return { ok: true, id, reloaded: true, note: `已热重载 ${id}，无需重启桥` };
    } catch (error) {
      log(`[plugins] ${id} 热重载失败：${error?.message ?? error}`);
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  // 给人看的状态：磁盘上有几个、哪些开着、哪些加载失败了。
  function describe() {
    const on = readState().enabled;
    return scan().map((manifest) => ({
      id: manifest.id,
      name: manifest.name ?? manifest.id,
      version: manifest.version ?? '',
      description: manifest.description ?? '',
      enabled: isOn(manifest),
      live: runtime.has(manifest.id),
      explicit: on[manifest.id] ?? null,
      dir: manifest.dir,
    }));
  }

  let ticker = null;
  function start() {
    if (ticker) return;
    ticker = setInterval(() => { refresh().catch(() => {}); }, intervalMs);
    ticker.unref?.();
  }

  return { refresh, reload, start, setAuxAsk, setBusBridge, callAction, beforePrompt, afterTurn, onRotate, shouldRotate, describe, readState, scan, runtime: () => [...runtime.keys()] };
}
