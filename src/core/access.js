// 访问白名单：谁的消息才允许进入 core。
//
// 为什么放在 core 而不是 adapter：判定口径是 (平台, 会话类型, 会话 id)，这三样都是
// 接口契约里本来就有的字段，和具体平台无关。放在 core，将来换 adapter 也不会漏掉。
//
// 为什么必须按平台分组：不同平台的 id 体系会撞。QQ 的 10001 和另一个平台的
// 10001 是两个人。扁平的 allow.private 列表在接入第二个平台那天就会串号。
//
// 语义照旧桥（包括那个「静默无响应」的坑）：
//   · deny 命中一律拒，优先级高于 allow
//   · allow 命中放行
//   · allowAllWhenEmpty 且该平台该类型的名单为空 → 放行（开发期用）
//   · 其余一律拒
//
// 完全没有配置 allow/deny 时不启用过滤 —— 否则 selftest 和 echo 这种开发期 adapter
// 会被自己挡住。但调用方必须把 describe() 打出来，让「没配 = 谁都能唤醒」这件事是
// 明面上的，而不是默认状态。

function listFor(section, platform, kind) {
  const entry = section?.[platform];
  if (!entry) return [];
  const key = kind === 'group' ? 'groups' : 'private';
  const list = entry[key];
  return Array.isArray(list) ? list : [];
}

function has(list, id) {
  if (id === undefined || id === null) return false;
  const target = String(id);
  return list.some((item) => String(item) === target);
}

/**
 * @param {{allow?: object, deny?: object, allowAllWhenEmpty?: boolean}} config
 */
export function createAccessGuard({ allow, deny, allowAllWhenEmpty = false } = {}) {
  const configured = allow !== undefined || deny !== undefined;

  /** 这条消息允许进入 core 吗。 */
  function allowed(incoming) {
    if (!configured) return true;

    const platform = String(incoming?.platform ?? '');
    const kind = incoming?.conversation?.kind;
    const id = incoming?.conversation?.id;

    if (has(listFor(deny, platform, kind), id)) return false;
    if (has(listFor(allow, platform, kind), id)) return true;

    if (allowAllWhenEmpty) {
      const allowList = listFor(allow, platform, kind);
      const denyList = listFor(deny, platform, kind);
      if (allowList.length === 0 && denyList.length === 0) return true;
    }
    return false;
  }

  /** 给人看的一行摘要，启动时打出来。 */
  function describe() {
    if (!configured) return '未配置白名单，任何人都能唤醒';
    const parts = [];
    for (const platform of Object.keys(allow ?? {})) {
      const entry = allow[platform] ?? {};
      const priv = Array.isArray(entry.private) ? entry.private.length : 0;
      const groups = Array.isArray(entry.groups) ? entry.groups.length : 0;
      parts.push(`${platform} 私聊 ${priv} 个 / 群 ${groups} 个`);
    }
    const denyPlatforms = Object.keys(deny ?? {});
    const base = parts.length ? parts.join('；') : '名单为空';
    const denyNote = denyPlatforms.length ? `；另有 deny 规则（${denyPlatforms.join('/')}）` : '';
    const tail = allowAllWhenEmpty ? '；空名单时放行' : '；其余一律拒';
    return `${base}${denyNote}${tail}`;
  }

  return { configured, allowed, describe };
}
