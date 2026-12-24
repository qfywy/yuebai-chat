// 副会话手账写作 Prompt 组装 + 严格 JSON 解析与校验 + 回执格式化。

import { VALID_MOODS } from './db.mjs';

const JSON_FENCE_RE = /```json[ \t]*\r?\n?([\s\S]*?)```/gi;

export const MOOD_LABELS = {
  lazy: '摸鱼躺平',
  happy: '开心撒欢',
  quiet: '安静发呆',
  poke: '使坏记仇',
  miss: '惦记想念',
  sigh: '有点叹气',
};

export function normalizeMood(raw) {
  const m = String(raw ?? '').trim().toLowerCase();
  return VALID_MOODS.includes(m) ? m : null;
}

export function buildNotebookPrompt({
  bizDate,
  personaCore = '',
  personaName = '月白',
  userCall = '老大',
  turns = [],
  clipped = false,
  jots = [],
  alarms = [],
  recentEntries = [],
  angle = '',
  source = 'model',
} = {}) {
  const roleName = String(personaName || '伙伴').trim();
  const callUser = String(userCall || '你').trim();
  const dialogLines = turns.map((t) => {
    const out = [];
    if (t.userText) out.push(`[${t.clock}] ${callUser}：${t.userText}`);
    if (t.replyText) out.push(`[${t.clock}] 我：${t.replyText}`);
    return out.join('\n');
  }).filter(Boolean).join('\n');

  const jotsSection = jots.length
    ? `\n【今天白天我自己顺手记进小本本的碎念（可作灵感，不要照抄凑字）】\n${jots.map((j) => `- ${j.text}`).join('\n')}\n`
    : '';

  const alarmsSection = alarms.length
    ? `\n【今天设过的小闹钟便条（仅作微锚，可不写）】\n${alarms.map((a) => `- [${a.clock}] ${a.note}`).join('\n')}\n`
    : '';

  const recentSection = recentEntries.length
    ? `\n【我最近写过的两页手账（仅用于风格去重，严禁复读旧梗或用同样的开头/收尾）】\n${recentEntries.map((e) => `- [${e.bizDate} | ${e.mood || 'quiet'}] ${(e.content || '').replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')}\n`
    : '';

  const angleSection = angle
    ? `\n【我此刻特意想写的切口/叮嘱】\n${String(angle).trim()}\n`
    : '';

  const triggerNote = source === 'model'
    ? `这是我（${roleName}）此刻自己翻开手账本，想给今天留的一小页随笔。`
    : '这是给这一天的私聊留的一小页随笔；如果实在没啥值得记的，果断选 skip 停笔。';

  return `你现在就是「${roleName}」本人，正在自己的私密手账本上写一小页随笔。
${triggerNote}

【我的人格底色（保持本人语气，但不写聊天分条、不写【内心】标签）】
${personaCore}

${angleSection}${jotsSection}${alarmsSection}${recentSection}
【这一天（业务日 ${bizDate}）我和${callUser}的私聊原文${clipped ? '（已按重点抽段）' : ''}】
${dialogLines || '（今天几乎没聊文字）'}

【写手账的四条硬护栏（防 AI 味）】
1. 严格事实锚定：只写上面真实聊过的事和真实情绪，**严禁脑补没发生过的物理场景**（绝不凭空编“窗外下雨了”“我泡了杯茶”“灯光暖暖的”，除非聊天里真提过）。
2. 切口越小越好：千万别写流水账总结，不用把今天聊的五件事全塞进去——只挑一个让你想偷笑、心软、气呼呼或走神的小瞬间，顺着写两三句碎碎念（80~200 字，口语化自然分段）。
3. 禁止作文式升华：严禁“真是充实的一天”“希望明天也这样”“无论如何我都会陪着你”这种标准 AI 结尾，停在半截吐槽、小得意或随口念叨上最自然。
4. 拥有停笔权（skip）：如果这一天全在贴代码报错/调配置/排查代理，或者只寒暄了几句“早/晚安/嗯嗯”毫无情绪波动，就老老实实返回 status="skip"，宁缺毋滥。

【只输出一个 \`\`\`json 代码块，不要任何多余解释】
写手账时：
\`\`\`json
{
  "status": "write",
  "mood": "lazy|happy|quiet|poke|miss|sigh",
  "title": "极短页眉（4~10字，不需要就写 null）",
  "content": "第一人称手账正文（80~200字，用 \\n 轻分段）",
  "ps_note": "可选角落小附言（≤30字，没有神来之笔就写 null，绝不强凑）",
  "anchors": ["当天聊过的1~2个真实词或原话碎屑"],
  "skip_reason": null
}
\`\`\`
决定停笔时：
\`\`\`json
{
  "status": "skip",
  "skip_reason": "简短说明为什么今天不落笔（≤30字）"
}
\`\`\``;
}

export function parseNotebookResult(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: '副会话返回为空' };

  let candidate = '';
  const fences = [...text.matchAll(JSON_FENCE_RE)];
  if (fences.length > 0) {
    candidate = String(fences[fences.length - 1][1] ?? '').trim();
  } else {
    const s = text.indexOf('{');
    const e = text.lastIndexOf('}');
    if (s >= 0 && e > s) candidate = text.slice(s, e + 1);
  }
  if (!candidate) return { ok: false, error: '未提取到 JSON' };

  let obj;
  try {
    obj = JSON.parse(candidate);
  } catch (err) {
    return { ok: false, error: `JSON 解析失败：${err?.message ?? err}` };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'JSON 根节点不是对象' };
  }

  const status = String(obj.status ?? '').trim().toLowerCase();
  if (status === 'skip' || obj.skip === true) {
    const skipReason = String(obj.skip_reason ?? obj.skipReason ?? '今天没什么值得写进手账的事').trim().slice(0, 80);
    return { ok: true, status: 'skipped', skipReason };
  }

  if (status !== 'write' && status !== 'written') {
    return { ok: false, error: `未知 status：${status || '(空)'}` };
  }

  const content = String(obj.content ?? '').replace(/\r\n/g, '\n').trim();
  if (content.length < 35) return { ok: false, error: `正文过短（${content.length} 字）` };
  if (content.length > 360) return { ok: false, error: `正文过长（${content.length} 字）` };

  const mood = normalizeMood(obj.mood) ?? 'quiet';
  const rawTitle = obj.title == null ? '' : String(obj.title).trim();
  const title = rawTitle && rawTitle.toLowerCase() !== 'null' ? rawTitle.slice(0, 20) : null;

  const rawPs = obj.ps_note == null && obj.psNote == null ? '' : String(obj.ps_note ?? obj.psNote).trim();
  const psNote = rawPs && rawPs.toLowerCase() !== 'null' ? rawPs.slice(0, 50) : null;

  const anchors = Array.isArray(obj.anchors)
    ? obj.anchors.map((a) => String(a ?? '').trim().slice(0, 30)).filter(Boolean).slice(0, 3)
    : [];

  return {
    ok: true,
    status: 'written',
    mood,
    title,
    content,
    psNote,
    anchors,
  };
}

/** 返回给月白的工具回执，让她完整看到自己写好的这一页手账。 */
export function formatEntryReceipt(entry, { existed = false } = {}) {
  if (!entry) return '手账还没写出来。';
  const head = existed
    ? `【${entry.bizDate} 的手账今天已经写过啦，这是原本那页】`
    : `【已写好 ${entry.bizDate} 的手账】`;
  const moodTag = entry.mood ? `${entry.mood}（${MOOD_LABELS[entry.mood] ?? entry.mood}）` : 'quiet';
  const lines = [head];
  if (entry.title) lines.push(`页眉：${entry.title}  [${moodTag}]`);
  else lines.push(`心情：${moodTag}`);
  lines.push(entry.content || '');
  if (entry.psNote) lines.push(`P.S. ${entry.psNote}`);
  if (!existed) lines.push('（已经收进手账本里了；这轮如果不需要再跟老大说话，直接回「。」结束即可。）');
  return lines.join('\n');
}
