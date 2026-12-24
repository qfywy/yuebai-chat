// 首次创建角色（Onboarding）后端 API（src/console/api/onboarding.js）：
//   - GET  /api/onboarding/status    : 首屏判断是否需要引导 + 第二幕等待页 2s 轮询（实时检测 DSH 重启就绪）
//   - GET  /api/onboarding/templates : 动态扫描 examples/roles/templates/*.md（以后随时丢新示范卡即生效）
//   - POST /api/onboarding/polish    : 「帮我润色成活人卡」（复用 DSH __none__ 无卡会话；连不上 DSH 时优雅降级本地模板）
//   - POST /api/onboarding/init      : 「写好这一页 →」一键建卡 + 补契约 + 存头像 + 写配置与插件开关 + 装 dsh-plugin + 重建 preset

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { dshPids, listeningPorts, probeDshApi, resolveBaseUrl } from '../../dsh-port.js';
import {
  resolveProjectRoot,
  readPersonaMeta,
  savePersonaMeta,
  saveAvatarDataUrl,
} from '../../persona-meta.js';

const execFileAsync = promisify(execFile);

const SAFE_NAME_RE = /^[^/\\:*?"<>|]{1,40}$/;
const DEFAULT_PRESET_ID = 'yuebai-chat';
const DESK_PLUGINS = ['memory-v2', 'heartbeat', 'fish-notebook', 'toys', 'weather-solar'];

function httpError(status, message) {
  const err = new Error(message);
  err.status = Number(status) || 500;
  return err;
}

function readJsonQuiet(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function cleanStr(v, max = 80) {
  return String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function cleanTagList(arr, maxItems = 12, maxLen = 24) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const s = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 根据第一幕的极简填表内容拼出一份干净、自然、兼容手账切片的角色卡 Markdown。 */
export function composeCardFromForm({
  name = '',
  userCall = '你',
  relation = '',
  tags = {},
  sampleLine = '',
} = {}) {
  const roleName = cleanStr(name, 24) || '新伙伴';
  const call = cleanStr(userCall, 20) || '你';
  const rel = cleanStr(relation, 60);
  const speech = cleanTagList(tags?.speech);
  const personality = cleanTagList(tags?.personality);
  const hobbies = cleanTagList(tags?.hobbies);
  const taboos = cleanTagList(tags?.taboos);
  const sample = cleanStr(sampleLine, 160);

  const lines = [`# ${roleName}`, ''];
  lines.push(
    rel
      ? `你是「${roleName}」，${rel}，平时称呼对方为「${call}」。`
      : `你是「${roleName}」，住在这个安静的桌面聊天窗里，平时称呼对方为「${call}」。`,
  );
  lines.push('');

  lines.push('## 性格与底色');
  if (personality.length) {
    lines.push(`- 性格关键词：${personality.join('、')}。`);
  } else {
    lines.push('- 真实自然、松弛好相处，有自己的小脾气和主见，不卑不亢。');
  }
  if (hobbies.length) {
    lines.push(`- 日常癖好与惦记的事：${hobbies.join('、')}。`);
  }
  lines.push('');

  lines.push('## 说话习惯');
  if (speech.length) {
    lines.push(`- 说话风格：${speech.join('、')}。`);
  }
  lines.push(`- 平时叫对方「${call}」，像熟人发消息一样自然，短句为主，不端着、不写客服式长文。`);
  lines.push('');

  if (taboos.length) {
    lines.push('## 雷区与底线');
    lines.push(`- 千万不要：${taboos.join('、')}。`);
    lines.push('');
  }

  if (sample) {
    lines.push('## 典型台词（口吻参考）');
    lines.push(`> ${sample}`);
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}

function presetIdOf(root) {
  const cfg = readJsonQuiet(path.join(root, 'config.json')) ?? {};
  const id = String(cfg?.agents?.dsh?.agentPreset ?? '').trim();
  return id || DEFAULT_PRESET_ID;
}

function presetFileOf(presetId) {
  return path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets', 'presets', `${presetId}.patch.yml`);
}

function readPluginSwitches(root) {
  const raw = readJsonQuiet(path.join(root, 'state', 'plugins.json')) ?? {};
  const src = raw.enabled ?? raw;
  const out = {};
  for (const id of DESK_PLUGINS) {
    const v = src[id];
    out[id] = v === undefined ? true : (typeof v === 'object' && v ? v.enabled !== false : v !== false);
  }
  return out;
}

function hasAnyRoleCard(projRoot) {
  const dir = path.join(projRoot, 'roles');
  try {
    return fs.readdirSync(dir).some((n) => n.toLowerCase().endsWith('.md'));
  } catch {
    return false;
  }
}

/** 实时检测 DSH 运行与重启状态（给第二幕等待页轮询用）。 */
async function probeDshStatus(root, meta) {
  const pids = dshPids();
  const running = pids.length > 0;
  let port = 0;

  if (running) {
    const ports = listeningPorts(pids);
    for (const p of ports) {
      const code = await probeDshApi(p, 1200);
      if (code === 200 || code === 401) {
        port = p;
        break;
      }
    }
  }
  if (!port) {
    const cached = readJsonQuiet(path.join(root, 'state', 'dsh-port.json'));
    const m = /:(\d+)/.exec(String(cached?.baseUrl ?? ''));
    const cp = m ? Number(m[1]) : 0;
    if (cp > 0) {
      const code = await probeDshApi(cp, 1000);
      if (code === 200 || code === 401) port = cp;
    }
  }

  const alive = running || port > 0;
  const builtAt = Number(meta?.presetBuiltAt) || 0;
  const prevPids = Array.isArray(meta?.dshPidsAtBuild) ? meta.dshPidsAtBuild : [];

  let restartedAfterBuild = false;
  if (!builtAt) {
    restartedAfterBuild = alive && port > 0;
  } else if (!prevPids.length) {
    // 建卡时 DSH 还没开：现在开起来且 API 通了就等于已加载新 preset
    restartedAfterBuild = alive && port > 0;
  } else if (alive && port > 0) {
    const prevSet = new Set(prevPids);
    const hasNewPid = pids.some((p) => !prevSet.has(p));
    let portFileUpdated = false;
    try {
      const mt = fs.statSync(path.join(root, 'state', 'dsh-port.json')).mtimeMs;
      if (mt > builtAt + 1000) portFileUpdated = true;
    } catch { /* ignore */ }
    restartedAfterBuild = hasNewPid || portFileUpdated;
  }

  return {
    running: alive,
    port: port || null,
    pids,
    restartedAfterBuild,
    ready: alive && port > 0 && restartedAfterBuild,
  };
}

/** 扫描 examples/roles/templates/*.md 返回官方/自定义示范卡。 */
function scanTemplates(projRoot) {
  const dir = path.join(projRoot, 'examples', 'roles', 'templates');
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith('.md'))
      .sort((a, b) => a.localeCompare(b, 'zh'));
  } catch {
    return [];
  }
  return files.map((file) => {
    const full = path.join(dir, file);
    try {
      const markdown = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '').trim();
      const name = file.replace(/\.md$/i, '');
      const lines = markdown.split('\n').map((l) => l.trim()).filter(Boolean);
      const summary = lines
        .filter((l) => !l.startsWith('#') && !/^---+$/.test(l))
        .slice(0, 2)
        .join(' ')
        .replace(/^[>*-\s]+/, '')
        .slice(0, 100);
      return {
        id: name,
        file: `examples/roles/templates/${file}`,
        name,
        summary,
        chars: [...markdown].length,
        markdown,
      };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

/** 若 roles/ 下缺少契约文件，从 examples/roles/ 自动补齐（已有则绝不覆盖）。 */
function ensureRoleContracts(projRoot) {
  const rolesDir = path.join(projRoot, 'roles');
  const exDir = path.join(projRoot, 'examples', 'roles');
  fs.mkdirSync(rolesDir, { recursive: true });
  const copied = [];
  for (const name of ['contract.txt', 'friend-contract.txt', 'group.txt']) {
    const dst = path.join(rolesDir, name);
    const src = path.join(exDir, name);
    if (!fs.existsSync(dst) && fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      copied.push(name);
    }
  }
  return copied;
}

/** 若 config.json 不存在，从 config.example.json 生成一份并签发随机 gateway.token。 */
function ensureConfigFile(root, projRoot) {
  const cfgPath = path.join(root, 'config.json');
  if (fs.existsSync(cfgPath)) return { created: false, path: cfgPath };
  const example = readJsonQuiet(path.join(root, 'config.example.json'))
    ?? readJsonQuiet(path.join(projRoot, 'config.example.json'))
    ?? {};
  const next = {
    ...example,
    adapter: example.adapter || 'webchat',
    agent: example.agent || 'dsh',
    gateway: {
      host: '127.0.0.1',
      port: 4101,
      ...(example.gateway ?? {}),
      token: crypto.randomBytes(16).toString('hex'),
    },
  };
  writeJsonAtomic(cfgPath, next);
  return { created: true, path: cfgPath };
}

/** 把仓库里的 dsh-plugin/ 同步到 ~/.dsh/plugins/yuebai-presets/（确保守卫脚本齐全）。 */
function syncDshPluginDir(projRoot) {
  const srcDir = path.join(projRoot, 'dsh-plugin');
  if (!fs.existsSync(srcDir)) return { synced: 0 };
  const dstDir = path.join(os.homedir(), '.dsh', 'plugins', 'yuebai-presets');
  fs.mkdirSync(path.join(dstDir, 'presets'), { recursive: true });
  let synced = 0;
  try {
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const src = path.join(srcDir, ent.name);
      const dst = path.join(dstDir, ent.name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
        synced += 1;
      }
    }
  } catch { /* ignore */ }
  return { synced, dstDir };
}

/** 复用 DSH 无卡 Flash 副会话润色角色卡（连不上 DSH 时返回 null 触发优雅降级）。 */
async function polishWithDsh(root, projRoot, draftMarkdown, form = {}) {
  const clientFile = fs.existsSync(path.join(root, 'src', 'vendor', 'dsh-client.js'))
    ? path.join(root, 'src', 'vendor', 'dsh-client.js')
    : path.join(projRoot, 'src', 'vendor', 'dsh-client.js');
  if (!fs.existsSync(clientFile)) return null;

  const cfg = readJsonQuiet(path.join(root, 'config.json')) ?? {};
  const dshCfg = cfg?.agents?.dsh ?? {};
  const baseUrl = await resolveBaseUrl({
    configBaseUrl: String(dshCfg.baseUrl ?? '').replace(/\/+$/, ''),
    cacheFile: path.join(root, 'state', 'dsh-port.json'),
    log: () => {},
  });
  const m = /:(\d+)/.exec(String(baseUrl ?? ''));
  const port = m ? Number(m[1]) : 0;
  if (!port) return null;
  const code = await probeDshApi(port, 1500);
  if (code !== 200 && code !== 401) return null;

  const protocol = await import(pathToFileURL(clientFile).href);
  const { NodeApiClient, unwrap, createTurnCollector } = protocol;
  const api = new NodeApiClient(baseUrl, 25_000, {
    token: String(dshCfg.authToken ?? ''),
    tokenExplicit: true,
    header: String(dshCfg.authHeader ?? 'authorization'),
    prefix: String(dshCfg.authPrefix ?? 'Bearer'),
    allowRemote: dshCfg.allowRemote === true,
  });

  const cwd = path.join(root, 'state', 'agents');
  fs.mkdirSync(cwd, { recursive: true });

  let sessionId = '';
  let unsub = null;
  try {
    const created = unwrap(await api.createSession({ cwd, preset: '__none__' }));
    sessionId = String(created?.id ?? created?.session?.id ?? '').trim();
    if (!sessionId) return null;

    const collector = createTurnCollector(sessionId);
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('润色超时')), 35_000);
      timer.unref?.();
      unsub = api.subscribeEvents(
        (ev) => {
          if (ev?.sessionId !== sessionId) return;
          collector.handleEvent(ev);
          if (ev.type === 'turn/end') {
            clearTimeout(timer);
            resolve(collector.getText?.() ?? collector.text ?? '');
          } else if (ev.type === 'turn/error') {
            clearTimeout(timer);
            reject(new Error(String(ev.data?.message ?? 'turn/error')));
          }
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });

    const prompt = [
      '请把下面这份极简角色设定，润色成一份自然、生动、像真人一样有活人感的 Markdown 角色卡（400~700 字）。',
      '要求：',
      '1. 严格保留用户写的名字、对用户的称呼、性格、癖好、雷区和典型台词，绝不篡改设定或擅自塞进俗套背景故事；',
      '2. 语气松弛接地气，拒绝八股文、拒绝客服腔、拒绝堆砌形容词；',
      '3. 不要写系统工具调用规范（那些由底层契约单独负责）；',
      '4. 直接输出润色后的 Markdown 正文，不要加任何开场白、解释或外层代码块。',
      '',
      '【用户填写的原始设定】',
      draftMarkdown,
      form.sampleLine ? `\n【典型台词】${form.sampleLine}` : '',
    ].join('\n');

    unwrap(await api.prompt(sessionId, prompt));
    const text = String(await done).trim().replace(/^```(?:markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
    return text.length >= 60 ? text : null;
  } catch {
    return null;
  } finally {
    try { unsub?.(); } catch { /* ignore */ }
    if (sessionId) {
      try { await api.deleteSession?.(sessionId); } catch { /* ignore */ }
    }
  }
}

export default {
  id: 'onboarding',
  routes: [
    {
      method: 'GET',
      path: '/api/onboarding/status',
      async handler({ root }) {
        const projRoot = resolveProjectRoot(root);
        const meta = readPersonaMeta(root);
        const hasConfig = fs.existsSync(path.join(root, 'config.json'));
        const hasRoleCard = Boolean(
          (meta.card && fs.existsSync(path.join(projRoot, meta.card)))
          || hasAnyRoleCard(projRoot),
        );
        const presetId = presetIdOf(root);
        const presetFile = presetFileOf(presetId);
        const hasPreset = fs.existsSync(presetFile);
        const dsh = await probeDshStatus(root, meta);
        const cfg = readJsonQuiet(path.join(root, 'config.json')) ?? {};
        const city = String(cfg?.plugins?.['weather-solar']?.city ?? '').trim();

        return {
          ok: true,
          needsOnboarding: !hasRoleCard || !hasPreset,
          hasConfig,
          hasRoleCard,
          hasPreset,
          presetId,
          persona: {
            card: meta.card,
            name: meta.name,
            userCall: meta.userCall,
            avatarUrl: meta.avatarUrl,
            onboardedAt: meta.onboardedAt,
            presetBuiltAt: meta.presetBuiltAt,
          },
          city,
          plugins: readPluginSwitches(root),
          dsh,
          steps: {
            cardWritten: hasRoleCard,
            configReady: hasConfig,
            presetBuilt: hasPreset,
            dshReady: dsh.ready,
          },
        };
      },
    },

    {
      method: 'GET',
      path: '/api/onboarding/templates',
      handler({ root }) {
        const projRoot = resolveProjectRoot(root);
        const items = scanTemplates(projRoot);
        return {
          ok: true,
          dir: 'examples/roles/templates',
          total: items.length,
          items,
        };
      },
    },

    {
      method: 'POST',
      path: '/api/onboarding/polish',
      async handler({ root, body }) {
        const projRoot = resolveProjectRoot(root);
        const rawMd = cleanStr(body?.markdown, 6000);
        const draft = rawMd || composeCardFromForm({
          name: body?.name,
          userCall: body?.userCall,
          relation: body?.relation,
          tags: body?.tags,
          sampleLine: body?.sampleLine,
        });
        const polished = await polishWithDsh(root, projRoot, draft, body ?? {});
        if (polished) {
          return {
            ok: true,
            polished: true,
            markdown: polished,
            note: '已为你润色成活人角色卡，可以直接预览微调或点「写好这一页」保存~',
          };
        }
        return {
          ok: true,
          polished: false,
          markdown: draft,
          note: '暂时连不上 DSH，已先用内置结构帮你拼好这份角色卡，可直接微调或使用~',
        };
      },
    },

    {
      method: 'POST',
      path: '/api/onboarding/init',
      async handler({ root, body, log }) {
        if (!body || typeof body !== 'object') throw httpError(400, '请求体必须是 JSON 对象');
        const projRoot = resolveProjectRoot(root);

        const name = cleanStr(body.name, 24);
        if (!name || !SAFE_NAME_RE.test(name) || name.includes('..')) {
          throw httpError(400, '请给 TA 起一个合法的名字（1~24 字，不含路径符号）');
        }
        const userCall = cleanStr(body.userCall, 20) || '你';
        const city = cleanStr(body.city, 30);

        // 1) 确保 config.json 与契约文件就绪
        const cfgState = ensureConfigFile(root, projRoot);
        const copiedContracts = ensureRoleContracts(projRoot);

        // 2) 角色卡正文：若用户传了自由 Markdown（贴卡 / 模板微调 / 润色后），完全原样保留；否则按表单拼卡
        const customMd = String(body.markdown ?? '').replace(/\r\n/g, '\n').trim();
        const cardText = customMd || composeCardFromForm({
          name,
          userCall,
          relation: body.relation,
          tags: body.tags,
          sampleLine: body.sampleLine,
        });
        if (!cardText.trim()) throw httpError(400, '角色卡内容不能为空');

        const cardRel = `roles/${name}.md`;
        const cardFull = path.join(projRoot, cardRel);
        fs.mkdirSync(path.dirname(cardFull), { recursive: true });
        const tmpCard = `${cardFull}.${process.pid}.tmp`;
        fs.writeFileSync(tmpCard, `${cardText.trimEnd()}\n`, 'utf8');
        fs.renameSync(tmpCard, cardFull);

        // 3) 可选头像保存
        let avatarRes = null;
        if (typeof body.avatarDataUrl === 'string' && body.avatarDataUrl.trim()) {
          avatarRes = saveAvatarDataUrl(root, body.avatarDataUrl);
          if (!avatarRes.ok) throw httpError(400, avatarRes.error);
        }

        // 4) 更新桌角插件开关（state/plugins.json）
        if (body.plugins && typeof body.plugins === 'object') {
          const pFile = path.join(root, 'state', 'plugins.json');
          const prevRaw = readJsonQuiet(pFile) ?? {};
          const nextMap = { ...(prevRaw.enabled ?? prevRaw) };
          delete nextMap.enabled;
          for (const id of DESK_PLUGINS) {
            if (body.plugins[id] !== undefined) nextMap[id] = Boolean(body.plugins[id]);
          }
          writeJsonAtomic(pFile, { enabled: nextMap });
        }

        // 5) 若填了窗外城市，写入 config.json -> plugins['weather-solar'].city
        if (city) {
          const cfgPath = path.join(root, 'config.json');
          const cfg = readJsonQuiet(cfgPath) ?? {};
          cfg.plugins = cfg.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
          cfg.plugins['weather-solar'] = {
            ...(cfg.plugins['weather-solar'] ?? {}),
            city,
          };
          writeJsonAtomic(cfgPath, cfg);
        }

        // 6) 记录元数据 + 建卡前的 DSH PID（用于第二幕精准检测用户是否已重启 DSH）
        const now = Date.now();
        const pidsBefore = dshPids();
        const persona = savePersonaMeta(root, {
          card: cardRel,
          name,
          userCall,
          onboardedAt: now,
          presetBuiltAt: now,
          dshPidsAtBuild: pidsBefore,
        });

        // 7) 同步 dsh-plugin 并构建 preset（主角色 + 若缺 friend-shell 顺手补建）
        const pluginSync = syncDshPluginDir(projRoot);
        const buildScript = path.join(projRoot, 'tools', 'build-preset.mjs');
        let buildOutput = '';
        if (fs.existsSync(buildScript)) {
          try {
            const r1 = await execFileAsync(process.execPath, [buildScript, `--card=${cardRel}`], {
              cwd: projRoot,
              timeout: 30_000,
              windowsHide: true,
            });
            buildOutput = `${r1.stdout ?? ''}${r1.stderr ?? ''}`.trim();
          } catch (error) {
            throw httpError(500, `角色卡已保存，但生成 preset 失败：${(error.stderr || error.message || '').trim().slice(0, 600)}`);
          }
          const friendPreset = presetFileOf('friend-shell');
          if (!fs.existsSync(friendPreset) && fs.existsSync(path.join(projRoot, 'roles', 'friend-contract.txt'))) {
            try {
              await execFileAsync(process.execPath, [buildScript, '--friend-shell'], {
                cwd: projRoot,
                timeout: 20_000,
                windowsHide: true,
              });
            } catch { /* 好友空壳失败不阻塞主角色 */ }
          }
        }

        // 8) 首次创建配置后，如果桥还没跑（比如用户直接起 console.bat 还没建 config.json），顺手拉起 guard
        let bridgeStarted = false;
        try {
          const pidFile = path.join(root, 'state', 'guard.pid');
          let alive = false;
          if (fs.existsSync(pidFile)) {
            const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
            if (Number.isFinite(pid) && pid > 0) {
              try { process.kill(pid, 0); alive = true; } catch (e) { alive = e?.code === 'EPERM'; }
            }
          }
          const guardScript = path.join(root, 'src', 'guard.js');
          if (!alive && fs.existsSync(guardScript)) {
            const child = spawn(process.execPath, [guardScript], {
              cwd: root,
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            });
            child.unref();
            bridgeStarted = true;
          }
        } catch { /* 拉桥失败不阻塞引导完成，可在控制页手动启动 */ }

        const dsh = await probeDshStatus(root, persona);
        log?.(`[onboarding] 已创建角色「${name}」（${cardRel}，称呼=${userCall}${city ? `，城市=${city}` : ''}${bridgeStarted ? '，已自动拉起桥' : ''}）`);

        return {
          ok: true,
          persona: {
            card: persona.card,
            name: persona.name,
            userCall: persona.userCall,
            avatarUrl: persona.avatarUrl,
            onboardedAt: persona.onboardedAt,
            presetBuiltAt: persona.presetBuiltAt,
          },
          configCreated: cfgState.created,
          bridgeStarted,
          copiedContracts,
          dshPluginSynced: pluginSync.synced,
          buildOutput,
          dsh,
          note: dsh.running
            ? `「${name}」已经住进窗边啦！重启一次 DSH 让它读到新预设，就可以推门打招呼了~`
            : `「${name}」已经准备好啦！启动 DSH 桌面版，检测到连接后就可以推门打招呼了~`,
        };
      },
    },
  ],
};
