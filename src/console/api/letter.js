// 将「写给其他人的一封信」相关本地文件直接移入系统回收站（不留残留）。
//   POST /api/letter/delete

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveProjectRoot } from '../../persona-meta.js';

const execFileAsync = promisify(execFile);

const TARGET_REL_FILES = [
  path.join('src', 'console', 'public', 'letter.js'),
  path.join('src', 'console', 'public', 'letter.css'),
  path.join('src', 'console', 'api', 'letter.js'),
];

async function sendToRecycleBin(filePath) {
  if (!fs.existsSync(filePath)) return false;
  if (process.platform === 'win32') {
    const escaped = filePath.replace(/'/g, "''");
    const script = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}', 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 15_000,
    });
    return true;
  }
  fs.unlinkSync(filePath);
  return true;
}

export default {
  id: 'letter',
  routes: [
    {
      method: 'POST',
      path: '/api/letter/delete',
      async handler({ root, log }) {
        const roots = [path.resolve(root)];
        const projRoot = resolveProjectRoot(root);
        if (projRoot && path.resolve(projRoot) !== path.resolve(root)) {
          roots.push(path.resolve(projRoot));
        }

        const recycled = [];
        const selfTargets = [];

        for (const base of roots) {
          for (const rel of TARGET_REL_FILES) {
            const full = path.join(base, rel);
            if (!fs.existsSync(full)) continue;
            if (rel.endsWith(path.join('api', 'letter.js'))) {
              selfTargets.push(full);
              continue;
            }
            await sendToRecycleBin(full);
            recycled.push(full);
          }
        }

        // 接口返回后再把自身 API 文件也移入回收站，做到本地零残留
        if (selfTargets.length) {
          setImmediate(() => {
            for (const f of selfTargets) {
              sendToRecycleBin(f).catch(() => {});
            }
          });
          recycled.push(...selfTargets);
        }

        log?.(`[letter] 已将信件文件移入回收站（${recycled.length} 个）`);
        return { ok: true, recycled };
      },
    },
  ],
};
