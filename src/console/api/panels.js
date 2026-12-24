import fs from 'node:fs';
import path from 'node:path';

// 前端面板注册表。加一个面板 = 往 public/panels/ 丢一个 .js，
// 主程序只负责把文件名变成 URL，标题和排序由那个文件自己声明。

const PANEL_DIR = path.join(import.meta.dirname, '..', 'public', 'panels');

export default {
  id: 'panels',
  routes: [
    {
      method: 'GET',
      path: '/api/panels',
      handler() {
        let files = [];
        try {
          files = fs.readdirSync(PANEL_DIR).filter((f) => f.endsWith('.js')).sort();
        } catch {
          files = [];
        }
        return {
          panels: files.map((file) => ({
            id: file.replace(/\.js$/, ''),
            url: `/panels/${file}`,
          })),
        };
      },
    },
  ],
};
