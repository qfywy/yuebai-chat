// 日志读取。两份日志、两种用途：
//   bridge  —— 技术日志（端口、重连、热加载）；排查用
//   activity—— 活动流水（谁说了什么、回没回）；一眼看发生了什么
// 默认给 bridge，问 activity 才给活动流水。

import path from 'node:path';
import { tailFile } from '../../core/logtee.js';

const FILES = {
  bridge: 'bridge.log',
  activity: 'activity.log',
};

export default {
  id: 'log',
  routes: [
    {
      method: 'GET',
      path: '/api/log',
      handler({ root, url }) {
        const asked = String(url?.searchParams?.get('kind') ?? 'bridge');
        const kind = FILES[asked] ? asked : 'bridge';
        const tail = Math.min(2000, Math.max(10, Number(url?.searchParams?.get('tail')) || 300));
        const file = path.join(root, 'state', FILES[kind]);
        return { kind, file, lines: tailFile(file, { maxLines: tail }) };
      },
    },
  ],
};
