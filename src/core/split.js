// 把一段回复切成若干条。
//
// 这是「模型没自己分条」时的兜底：它只给一段 text，桥按长度安全切，避免出现
// 「一条 3000 字」被 QQ 截断。模型显式给了 parts 就完全不走这里 —— 分几条归它自己定。
//
//   1. 先按空行/换行聚成不超过 maxChars 的块；
//   2. 没有换行的超长段，按标点（。！？；，)就近硬切；
//   3. 块数超过 maxParts 时，从第 maxParts 条开始全部并进最后一条 —— 宁可一条长一点，
//      也不把内容丢掉。显式 parts 超限的另一种处理（直接拒绝）在 bus.toParts 里。

const PUNCT = /[。！？；…，、!?;,.~]/;
const CJK = /[\u3400-\u9fff]/;

// 分条断点看着不自然的两类信号（都只做提示，不拦、不改写）：
//   ① 某条以逗号/顿号这种「话没说完」的标点收尾，且已经写到有点像半句的长度；
//   ② 某条以「把/被/让/给/从/因为/所以/但是/然后……」这类**后面必须接成分**的词收尾，
//      下一条又接着写中文。
//
// ② 的名单刻意压得很短：中文口语里「的/了/是/就/在/我/你」结尾绝大多数是完整句
// （「挺好的」「我吃过了」「他在」），全塞进来就变成每次 send 都误报。
const INCOMPLETE_TAIL_RE =
  /(?:把|被|让|给|从|因为|所以|但是|然后|而且|如果|虽然|即使|无论|不管|以及|或者)$/;
const NON_TERMINAL_TAIL = /[,，、；;:：]$/;
// 这些是「短，但完整」，不该因为以 的/了 结尾就被判成半句。
const COMPLETE_SHORT = new Set([
  '好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了',
  '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦',
]);

/**
 * 检查几条消息之间的断点像不像「把一句话拆成了两条」。
 * 只返回一句提示，不拦也不改 —— 该不该合并由模型自己判断。
 */
export function splitBoundaryWarning(texts) {
  const list = (texts ?? []).map((t) => String(t ?? '').trim());
  if (list.length <= 1) return null;
  const bad = [];
  for (let i = 0; i < list.length - 1; i += 1) {
    const prev = list[i];
    const next = list[i + 1];
    if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
    const nextStartsCjk = CJK.test(next[0] ?? '');
    // 逗号收尾只在「这条已经写够长」时才算可疑：一句「今天好累，」这种短气口是常态。
    const nonTerminal = NON_TERMINAL_TAIL.test(prev) && prev.length >= 8;
    const incomplete = nextStartsCjk && prev.length >= 4 && INCOMPLETE_TAIL_RE.test(prev);
    if (nonTerminal || incomplete) bad.push(`${i + 1}、${i + 2}`);
  }
  if (!bad.length) return null;
  return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；两条拼起来才完整的话，请合并成一条。`;
}

function hardWrap(text, maxChars) {
  const out = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = -1;
    for (let i = maxChars; i > maxChars * 0.6; i -= 1) {
      if (PUNCT.test(rest[i - 1] ?? '')) { cut = i; break; }
    }
    if (cut === -1) cut = maxChars;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function split(text, { maxChars = 600, maxParts = 8 } = {}) {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  // 1. 按行聚块
  const lines = clean.split('\n').map((s) => s.trim()).filter(Boolean);
  const blocks = [];
  let cur = '';
  for (const line of lines) {
    if (!cur) cur = line;
    else if (cur.length + 1 + line.length <= maxChars) cur = `${cur}\n${line}`;
    else { blocks.push(cur); cur = line; }
  }
  if (cur) blocks.push(cur);

  // 2. 单块本身超长就硬切
  const packed = [];
  for (const b of blocks) {
    if (b.length <= maxChars) packed.push(b);
    else packed.push(...hardWrap(b, maxChars));
  }

  // 3. 超过条数上限就并尾
  if (packed.length <= maxParts) return packed;
  const head = packed.slice(0, maxParts - 1);
  head.push(packed.slice(maxParts - 1).join('\n'));
  return head;
}
