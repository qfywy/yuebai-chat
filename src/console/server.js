// 控制台后端：本机 HTTP（只绑 127.0.0.1），静态页面 + 两套注册表。
//
// 注册表是这套设计的核心：以后加「群聊」「记忆」「表情」这些面板，
// 只需要往 console/api/ 丢一个文件（后端能力）+ console/public/panels/ 丢一个文件
// （前端界面），主程序一行都不用改。
//
// 安全边界：只监听回环地址。这是一台机器上的运维面板，没做登录 ——
// 挂在公网等于把 config.json 的写权限和启停权限一起送人。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const BODY_LIMIT = 4 * 1024 * 1024;

export async function createConsoleServer({
  host = '127.0.0.1',
  port = 4102,
  root,
  log = console.log,
}) {
  const apiDir = path.join(import.meta.dirname, 'api');
  const publicDir = path.join(import.meta.dirname, 'public');

  // ── 后端注册表：扫 api/*.js ─────────────────────────────
  const routes = [];
  for (const file of fs.readdirSync(apiDir).sort()) {
    if (!file.endsWith('.js')) continue;
    try {
      const mod = await import(pathToFileURL(path.join(apiDir, file)).href);
      const api = mod.default;
      if (!api?.id || !Array.isArray(api.routes)) {
        log(`[console] 跳过 ${file}：没导出 { id, routes }`);
        continue;
      }
      for (const route of api.routes) {
        routes.push({ ...route, apiId: api.id });
      }
      log(`[console] 挂上 API ${api.id}（${api.routes.length} 条）`);
    } catch (error) {
      log(`[console] 加载 ${file} 失败：${error?.message ?? error}`);
    }
  }

  const configFile = path.join(root, 'config.json');
  const exampleConfigFile = path.join(root, 'config.example.json');

  function config() {
    const file = fs.existsSync(configFile) ? configFile : exampleConfigFile;
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  }

  async function readJsonBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        const error = new Error('body 太大');
        error.status = 413;
        throw error;
      }
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(text);
    } catch {
      const error = new Error('body 不是合法 JSON');
      error.status = 400;
      throw error;
    }
  }

  function send(res, status, payload, extraHeaders = {}) {
    const body = Buffer.from(JSON.stringify(payload ?? null, null, 2), 'utf8');
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
      ...extraHeaders,
    });
    res.end(body);
  }

  function sendFile(res, target, stat) {
    res.writeHead(200, {
      'content-type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-cache',
    });
    fs.createReadStream(target).pipe(res);
  }

  // 插件自己的前端资源：/plugin/<id>/public/<file>，只允许读该插件的 public/ 目录。
  async function servePluginAsset(req, res, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    const id = parts[1] ?? '';
    const rel = parts.slice(2).join('/');
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || !rel) {
      send(res, 400, { error: 'bad plugin asset path' });
      return;
    }
    const pluginBase = path.resolve(root, 'plugins', id);
    const publicBase = path.resolve(pluginBase, 'public');
    const target = path.resolve(pluginBase, rel);
    if (!target.startsWith(publicBase + path.sep)) {
      send(res, 403, { error: 'forbidden' });
      return;
    }
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      send(res, 404, { error: `not found: ${pathname}` });
      return;
    }
    if (stat.isDirectory()) {
      send(res, 404, { error: 'is a directory' });
      return;
    }
    sendFile(res, target, stat);
  }

  async function serveStatic(req, res, pathname) {
    // 插件自带的界面脚本（manifest.panel）从插件目录的 public/ 提供
    if (pathname.startsWith('/plugin/')) {
      await servePluginAsset(req, res, pathname);
      return;
    }
    // 根路径给聊天页：exe / 浏览器打开就是「和她说话」。
    // 设置面板在 /index.html，聊天页右上角的齿轮会跳过去。
    const rel = pathname === '/' ? 'chat.html' : pathname.replace(/^\/+/, '');
    const target = path.resolve(publicDir, rel);

    // 目录穿越防护：解析后的路径必须还在 public 里
    if (!target.startsWith(path.resolve(publicDir))) {
      send(res, 403, { error: 'forbidden' });
      return;
    }

    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      send(res, 404, { error: `not found: ${pathname}` });
      return;
    }
    if (stat.isDirectory()) {
      send(res, 404, { error: 'is a directory' });
      return;
    }

    sendFile(res, target, stat);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    const pathname = decodeURIComponent(url.pathname);

    if (!pathname.startsWith('/api/')) {
      try {
        await serveStatic(req, res, pathname);
      } catch (error) {
        send(res, 500, { error: error?.message ?? String(error) });
      }
      return;
    }

    const route = routes.find((r) => r.path === pathname && r.method === req.method);
    if (!route) {
      // 给出「有哪些路由」而不是干巴巴 404 —— 加完面板忘了打字时能自查
      send(res, 404, {
        error: `no route: ${req.method} ${pathname}`,
        available: routes.map((r) => `${r.method} ${r.path}`),
      });
      return;
    }

    let body;
    try {
      body = req.method === 'GET' ? undefined : await readJsonBody(req);
    } catch (error) {
      send(res, error.status ?? 400, { error: error.message });
      return;
    }

    try {
      const result = await route.handler({ root, config, body, url, log, req, res });
      if (res.headersSent) return;
      send(res, 200, result);
    } catch (error) {
      const status = error?.status ?? 500;
      send(res, status, { error: error?.message ?? String(error), code: error?.code });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const listener = server.address();
  const actualPort = typeof listener === 'object' && listener ? listener.port : port;

  return {
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    routes,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
