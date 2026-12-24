// 启动前体检。
//
// 为什么要有这一步：旧桥 start.bat 的注释里写着——在 preflight 之前，"node_modules 或
// config.json 缺失会让守护每 5 秒重启一个死桥，永远刷屏，把真正的错误藏起来"。
// 我这边一样，而且 5 次之后才停，错误信息会被 5 份相同的日志稀释。
//
// 检查顺序就是坏掉的概率顺序：环境 → 入口 → 配置 → 配置指向的东西 → 磁盘。

import fs from 'node:fs';
import path from 'node:path';

const MIN_NODE = [22, 13, 0];

export function projectRoot() {
  return path.resolve(import.meta.dirname, '..');
}

/** 语义化版本比较，返回 -1 / 0 / 1。只按数字段比，忽略预发布后缀。 */
export function compareVersion(current, min = MIN_NODE) {
  const left = String(current).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < min.length; i += 1) {
    const a = left[i] ?? 0;
    const b = min[i];
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

/**
 * 体检。全部通过返回 { ok: true }；否则 ok 为 false 且 errors 里是人能读懂的原因。
 * @param {{root?: string, configFile?: string}} options
 */
export function preflight({ root = projectRoot(), configFile = 'config.json' } = {}) {
  const errors = [];
  const warnings = [];

  // 1. Node 版本。低于门槛时后面所有检查都没意义，但照样继续跑，把问题一次报全。
  if (compareVersion(process.versions.node) < 0) {
    errors.push(`Node.js ${process.versions.node} 太旧，需要 22.13 或更新。去 https://nodejs.org/ 装，然后开一个新窗口再跑。`);
  }

  // 2. 入口文件：跑错目录时这一条最先说话。
  const entry = path.join(root, 'src', 'main.js');
  if (!fs.existsSync(entry)) {
    errors.push(`找不到 ${path.relative(root, entry)}——你是在 ${root} 之外跑的？`);
  }

  // 3. 配置文件存在且能 parse。
  const configPath = path.join(root, configFile);
  let config = null;
  if (!fs.existsSync(configPath)) {
    errors.push(`${configFile} 不存在。`);
  } else {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      errors.push(`${configFile} 不是合法 JSON：${error.message}`);
    }
  }

  // 4. 依赖。如果声明了 dependencies，顺着 Node 模块解析路径往上找 node_modules
  //    （例如 dist/yuebai-chat 复用仓库根的 node_modules，免得重复存一份占外存）。
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const deps = Object.keys(pkg.dependencies ?? {});
      if (deps.length > 0) {
        let found = false;
        let dir = path.resolve(root);
        for (;;) {
          if (fs.existsSync(path.join(dir, 'node_modules'))) { found = true; break; }
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
        if (!found) {
          errors.push(`package.json 声明了 ${deps.length} 个依赖，但 node_modules 不在。先在这个目录跑 npm install。`);
        }
      }
    } catch (error) {
      warnings.push(`package.json 读不出来（${error.message}），跳过依赖检查。`);
    }
  }

  // 5. config 里写的 adapter / agent / policy 是不是真的有对应文件。
  //    这一条专治「复制了 config 但忘了复制源文件」，那种情况报错会是一句难懂的 ERR_MODULE_NOT_FOUND。
  if (config) {
    const checkRef = (kind, name, folder) => {
      if (!name) return;
      const file = path.join(root, 'src', folder, `${name}.js`);
      if (!fs.existsSync(file)) {
        errors.push(`config 里 ${kind} = "${name}"，但 ${path.relative(root, file)} 不存在。`);
      }
    };
    checkRef('adapter', config.adapter, 'adapters');
    checkRef('agent', config.agent, 'agents');
    checkRef('policy', config.policy, 'policies');
  }

  // 6. state/ 可写。
  //    这一条同时也是 ACL 破坏的现场检测：DACL 被清空时 mkdir/写入会被拒绝，
  //    而 icacls 自己会全程返回成功，只有真的写一次才发现。
  const stateDir = path.join(root, 'state');
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const probe = path.join(stateDir, `.preflight-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (error) {
    errors.push(`state/ 不可写：${error.message}。如果之前动过 icacls，先用 node src/state-acl.js 检查目录权限。`);
  }

  return { ok: errors.length === 0, errors, warnings, config };
}

// 作为脚本直接跑：node src/preflight.js
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isMain) {
  const result = preflight();
  for (const warning of result.warnings) console.warn(`[preflight] ⚠️ ${warning}`);
  for (const error of result.errors) console.error(`[preflight] ❌ ${error}`);
  if (result.ok) console.log('[preflight] ✅ 体检通过');
  process.exit(result.ok ? 0 : 1);
}
