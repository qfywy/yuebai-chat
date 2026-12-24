// 全项目唯一知道「adapter / agent 存在哪」的地方。
//
// 现在是仓库内的普通源文件：./adapters/<name>.js、./agents/<name>.js。
// 哪天要升级成「外部安装目录 + manifest」的插件式，只改这两个函数的路径拼接，
// core 与各 adapter 的实现一个字都不用动。

export async function loadAdapter(name, config = {}, ctx) {
  const mod = await import(new URL(`./adapters/${name}.js`, import.meta.url));
  const factory = mod.default ?? mod.create;
  if (typeof factory !== 'function') {
    throw new Error(`adapter "${name}" 没有导出工厂函数（export default / export create）`);
  }
  const instance = factory(config, ctx);
  if (!instance || typeof instance.start !== 'function' || typeof instance.send !== 'function') {
    throw new Error(`adapter "${name}" 返回值不满足接口：需要 start / send`);
  }
  return instance;
}

export async function loadAgent(name, config = {}, ctx) {
  const mod = await import(new URL(`./agents/${name}.js`, import.meta.url));
  const factory = mod.default ?? mod.create;
  if (typeof factory !== 'function') {
    throw new Error(`agent "${name}" 没有导出工厂函数（export default / export create）`);
  }
  const instance = await factory(config, ctx);
  if (!instance || typeof instance.ask !== 'function') {
    throw new Error(`agent "${name}" 返回值不满足接口：需要 ask`);
  }
  return instance;
}

// 策略层。将来群聊的唤醒判断（@ / 关键词 / 提问 / 指定人 / 概率）就落在这里，
// core 不实现任何具体规则，只调钩子并看返回值。
//
// 钩子是可选的：一个 policy 只实现 onAfterSend（比如「记成本」）也是合法的。
// 硬性要求只有一个 —— 至少实现一个，否则加载它没有意义，多半是名字写错了。
const POLICY_HOOKS = ['shouldWake', 'onIncoming', 'onBeforeAsk', 'onAfterSend', 'onTimer'];

export async function loadPolicy(name, config = {}, ctx) {
  const mod = await import(new URL(`./policies/${name}.js`, import.meta.url));
  const factory = mod.default ?? mod.create;
  if (typeof factory !== 'function') {
    throw new Error(`policy "${name}" 没有导出工厂函数（export default / export create）`);
  }
  const instance = await factory(config, ctx);
  if (!instance || typeof instance !== 'object') {
    throw new Error(`policy "${name}" 返回值不是对象`);
  }
  const implemented = POLICY_HOOKS.filter((h) => typeof instance[h] === 'function');
  if (!implemented.length) {
    throw new Error(`policy "${name}" 没有实现任何钩子（${POLICY_HOOKS.join(' / ')} 至少一个）`);
  }
  return instance;
}
