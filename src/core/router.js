// 会话键 ↔ 后端会话 的持久映射。
//
// 为什么单独一个文件：换 adapter / 换 agent 都不该动它，而它自己必须能存盘。
// 键的格式固定为 platform:kind:id —— 换平台时键自然带上前缀，不会串到别人身上。
//
// 「会话键」和「记忆身份」是两件事，这里把它们分开：
//   会话键（key）   = 这条消息从哪来，adapter 如实报，用来隔离、去重、判忙；
//   记忆身份（memoryKey）= 这个人是谁，交给后端 agent 决定「进哪个 session」。
// 默认两者相等（没人配别名时行为完全不变）。真要接第三个平台、又想让同一个人
// 共用一份记忆，就配 aliases 把两个 key 指到同一个 memoryKey —— 不用再让 adapter
// 谎报自己的平台（`webchat` 报成 `onebot11` 那种做法是带债的捷径：platform 同时
// 承担「来源」和「身份」，再加一个平台就得再撒一次谎）。

import fs from 'node:fs';
import path from 'node:path';

export class Router {
  constructor({ file, aliases = {} }) {
    this.file = file;
    this.map = {};
    // { 'webchat:private:owner': 'onebot11:private:123456' } —— 谁的 key 归到谁的身份
    this.aliases = aliases && typeof aliases === 'object' ? aliases : {};
    try {
      const text = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') this.map = parsed;
    } catch {
      // 文件不存在或坏了，都从空表开始；坏文件先另存一份，别直接覆盖掉证据。
      if (fs.existsSync(file)) {
        try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
      }
    }
  }

  /** 把一条入站消息折算成会话键。 */
  keyOf(incoming) {
    const { platform, conversation } = incoming ?? {};
    if (!platform) throw new Error('Router.keyOf: incoming 缺少 platform');
    if (!conversation?.kind || conversation?.id == null) {
      throw new Error('Router.keyOf: incoming 缺少 conversation.kind / id');
    }
    return `${platform}:${conversation.kind}:${conversation.id}`;
  }

  /**
   * 会话键 → 记忆身份。没配别名就原样返回（默认行为）。
   * 只有交给 agent 的那个 key 走这里；core 内部的判忙、去重、合并仍用会话键。
   */
  memoryKeyOf(key) {
    const mapped = this.aliases?.[key];
    return typeof mapped === 'string' && mapped ? mapped : key;
  }

  get(key) {
    return this.map[key] ?? null;
  }

  set(key, value) {
    this.map[key] = value;
    this._save();
  }

  delete(key) {
    if (!(key in this.map)) return;
    delete this.map[key];
    this._save();
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // 先写临时文件再改名：崩在中间也不会留下半个 JSON。
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.map, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}
