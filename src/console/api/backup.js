// 数据备份与聊天记录导出：零第三方依赖，按需执行，临时文件流完即删（不占常驻内存与外存）。
//   - GET /api/backup/summary      : 统计可备份数据体积 + 列出可导出的聊天会话
//   - GET /api/backup/export-zip   : 打包核心数据（config / state 核心 / roles / plugins/*/data）下载 zip
//   - GET /api/backup/chat-export  : 按会话导出聊天记录为 Markdown 或 JSON

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveRolesRoot, loadFriends } from '../../friends.js';

const execFileAsync = promisify(execFile);

const SKIP_STATE_DIRS = new Set(['sync-backup', 'plugin-backups', 'agents']);
const SKIP_STATE_FILES = new Set(['guard.pid', 'health.json', 'dsh-port.json', 'bridge-boot.json', 'pending.json', 'pending-dropped.json']);

function shouldIncludeStateFile(name) {
  if (SKIP_STATE_FILES.has(name)) return false;
  if (/\.(log|pid|tmp)$/i.test(name)) return false;
  if (/\.bak/i.test(name)) return false;
  return true;
}

function shouldIncludeDataFile(name) {
  if (/\.bak/i.test(name) || /\.tmp$/i.test(name)) return false;
  return true;
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function copyFilteredDir(srcDir, dstDir, fileFilter = () => true, skipDirs = new Set()) {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(srcDir)) return { files, bytes };
  let entries = [];
  try { entries = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return { files, bytes }; }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (skipDirs.has(ent.name)) continue;
      const sub = copyFilteredDir(path.join(srcDir, ent.name), dstDir ? path.join(dstDir, ent.name) : null, fileFilter, skipDirs);
      files += sub.files;
      bytes += sub.bytes;
    } else if (ent.isFile() && fileFilter(ent.name)) {
      const from = path.join(srcDir, ent.name);
      try {
        const st = fs.statSync(from);
        bytes += st.size;
        files += 1;
        if (dstDir) {
          fs.mkdirSync(dstDir, { recursive: true });
          fs.copyFileSync(from, path.join(dstDir, ent.name));
        }
      } catch { /* 跳过锁住或临时消失的文件 */ }
    }
  }
  return { files, bytes };
}

function collectBackupTargets(root, stagingDir = null) {
  const groups = [];
  // 1. config.json
  const cfgPath = path.join(root, 'config.json');
  if (fs.existsSync(cfgPath)) {
    const size = fs.statSync(cfgPath).size;
    if (stagingDir) fs.copyFileSync(cfgPath, path.join(stagingDir, 'config.json'));
    groups.push({ id: 'config', label: '配置文件（config.json）', files: 1, bytes: size });
  }
  // 2. state 核心（聊天记录、账本、好友、收藏、统计等，跳过日志与临时状态）
  const stateStat = copyFilteredDir(
    path.join(root, 'state'),
    stagingDir ? path.join(stagingDir, 'state') : null,
    shouldIncludeStateFile,
    SKIP_STATE_DIRS,
  );
  groups.push({ id: 'state', label: '聊天记录与运行数据（state/）', ...stateStat });
  // 3. roles 角色卡
  const rolesRoot = resolveRolesRoot(root);
  const rolesStat = copyFilteredDir(
    path.join(rolesRoot, 'roles'),
    stagingDir ? path.join(stagingDir, 'roles') : null,
    (n) => !/\.bak/i.test(n),
  );
  groups.push({ id: 'roles', label: '角色卡与契约（roles/）', ...rolesStat });
  // 4. plugins/*/data
  let plugFiles = 0;
  let plugBytes = 0;
  const pluginsDir = path.join(root, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dataDir = path.join(pluginsDir, ent.name, 'data');
      if (!fs.existsSync(dataDir)) continue;
      const st = copyFilteredDir(
        dataDir,
        stagingDir ? path.join(stagingDir, 'plugins', ent.name, 'data') : null,
        shouldIncludeDataFile,
      );
      plugFiles += st.files;
      plugBytes += st.bytes;
    }
  }
  groups.push({ id: 'plugins-data', label: '插件数据（记忆库/手账/闹钟/小玩具）', files: plugFiles, bytes: plugBytes });

  const totalFiles = groups.reduce((n, g) => n + g.files, 0);
  const totalBytes = groups.reduce((n, g) => n + g.bytes, 0);
  return { groups, totalFiles, totalBytes };
}

function historyFileOf(root, cfg) {
  return path.join(root, String(cfg?.adapters?.webchat?.historyFile ?? 'state/webchat-history.jsonl'));
}

function scopeOfRecord(rec) {
  if (rec?.room) return `room:${rec.room}`;
  if (rec?.friendId) return `friend:${rec.friendId}`;
  return 'main';
}

function readHistoryRecords(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return rows;
}

function formatPartsText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => {
    if (typeof p === 'string') return p;
    if (p?.type === 'sticker') return `[表情:${p.name ?? ''}]`;
    if (p?.type === 'image') return '[图片]';
    return String(p?.text ?? '');
  }).filter(Boolean).join('\n');
}

function formatChatMarkdown(rows, scopeLabel) {
  const lines = [`# 聊天记录导出 — ${scopeLabel}`, '', `> 导出时间：${new Date().toLocaleString('zh-CN')} · 共 ${rows.length} 条`, ''];
  let lastDay = '';
  for (const r of rows) {
    const d = new Date(Number(r.at) || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (day !== lastDay) {
      lines.push(`## ${day}`, '');
      lastDay = day;
    }
    const speaker = r.role === 'user' ? '我' : (r.agent || r.senderName || '她');
    const body = formatPartsText(r.parts) || String(r.text ?? '');
    lines.push(`**${speaker}** \`${hm}\``, '', body, '');
  }
  return `${lines.join('\n')}\n`;
}

export default {
  id: 'backup',
  routes: [
    {
      method: 'GET',
      path: '/api/backup/summary',
      handler({ root, config }) {
        const cfg = config();
        const summary = collectBackupTargets(root, null);
        const hFile = historyFileOf(root, cfg);
        const rows = readHistoryRecords(hFile);
        const friendsById = new Map(loadFriends(root).map((f) => [f.id, f.name]));
        const counts = new Map();
        for (const r of rows) {
          const s = scopeOfRecord(r);
          counts.set(s, (counts.get(s) ?? 0) + 1);
        }
        const scopes = [
          { id: 'all', label: `全部会话（${rows.length} 条）`, count: rows.length },
          ...[...counts.entries()].map(([id, count]) => {
            let label = id;
            if (id === 'main') label = '主私聊';
            else if (id.startsWith('friend:')) label = `好友 · ${friendsById.get(id.slice(7)) ?? id.slice(7)}`;
            else if (id.startsWith('room:')) label = `茶水间 · ${id.slice(5)}`;
            return { id, label: `${label}（${count} 条）`, count };
          }),
        ];
        return { ...summary, scopes };
      },
    },
    {
      method: 'GET',
      path: '/api/backup/export-zip',
      async handler({ root, res, log }) {
        const tag = crypto.randomBytes(4).toString('hex');
        const tmpDir = path.join(os.tmpdir(), `yuebai-bak-${tag}`);
        const zipPath = path.join(os.tmpdir(), `yuebai-backup-${stampNow()}-${tag}.zip`);
        const fileName = `yuebai-backup-${stampNow()}.zip`;
        const cleanup = () => {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
          try { fs.rmSync(zipPath, { force: true }); } catch { /* ignore */ }
        };

        try {
          fs.mkdirSync(tmpDir, { recursive: true });
          const info = collectBackupTargets(root, tmpDir);
          fs.writeFileSync(
            path.join(tmpDir, 'backup-meta.json'),
            JSON.stringify({ createdAt: new Date().toISOString(), ...info }, null, 2) + '\n',
            'utf8',
          );
          if (process.platform === 'win32') {
            const srcGlob = path.join(tmpDir, '*').replace(/'/g, "''");
            const dstZip = zipPath.replace(/'/g, "''");
            await execFileAsync(
              'powershell.exe',
              ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${srcGlob}' -DestinationPath '${dstZip}' -Force`],
              { windowsHide: true, timeout: 60_000 },
            );
          } else {
            await execFileAsync('zip', ['-r', zipPath, '.'], { cwd: tmpDir, timeout: 60_000 });
          }

          const stat = fs.statSync(zipPath);
          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-length': stat.size,
            'content-disposition': `attachment; filename="${fileName}"`,
            'cache-control': 'no-store',
          });
          const stream = fs.createReadStream(zipPath);
          stream.on('close', cleanup);
          stream.on('error', cleanup);
          stream.pipe(res);
          log?.(`[backup] 已导出备份包 ${fileName}（${info.totalFiles} 个文件）`);
        } catch (error) {
          cleanup();
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: '/api/backup/chat-export',
      handler({ root, config, url, res }) {
        const cfg = config();
        const format = url?.searchParams?.get('format') === 'json' ? 'json' : 'md';
        const scope = String(url?.searchParams?.get('scope') ?? 'all').trim() || 'all';
        const all = readHistoryRecords(historyFileOf(root, cfg));
        const rows = scope === 'all' ? all : all.filter((r) => scopeOfRecord(r) === scope);

        const safeScope = scope.replace(/[^a-z0-9_-]/gi, '_');
        const ext = format === 'json' ? 'json' : 'md';
        const fileName = `yuebai-chat-${safeScope}-${stampNow()}.${ext}`;
        const content = format === 'json'
          ? JSON.stringify({ exportedAt: new Date().toISOString(), scope, count: rows.length, messages: rows }, null, 2) + '\n'
          : formatChatMarkdown(rows, scope === 'all' ? '全部会话' : scope);

        const buf = Buffer.from(content, 'utf8');
        res.writeHead(200, {
          'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
          'content-length': buf.length,
          'content-disposition': `attachment; filename="${fileName}"`,
          'cache-control': 'no-store',
        });
        res.end(buf);
      },
    },
  ],
};
