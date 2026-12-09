/** 文本消息的分类与过滤（纯函数，无 DOM）+ 过关记录的跳转时刻换算。 */

/** 消息类别。看板的过滤多选框与过关跳转都按它分流。 */
export type ChatKind = 'chat' | 'join' | 'announce' | 'record';

/** 固定顺序（UI 按这个顺序摆多选框，测试也按它断言）。 */
export const CHAT_KINDS: readonly ChatKind[] = ['chat', 'join', 'announce', 'record'];

/** 多选框上的短标签。 */
export const CHAT_KIND_LABEL: Record<ChatKind, string> = {
  chat: '玩家对话',
  join: '进服公告',
  announce: '服务器公告',
  record: '过关记录',
};

/** 悬停说明（写清判据，免得用户以为分类是随意的）。 */
export const CHAT_KIND_HINT: Record<ChatKind, string> = {
  chat: '玩家自己打的字：去掉前缀标签后是「说话人: 正文」',
  join: '连接 / 断开的播报：▲ 进服、▼ 掉线（含 connected from / has joined / 已断开 等写法）',
  announce: '服务器播报：「[ 标签 ] - 正文」形状，以及说不出说话人的服务端打印',
  record: '过关记录：「… 以用时 18.714 完成了 [ 奖励关4 ]。 排名: 1/1」—— 可点击跳到这一跑',
};

/** 一条过关记录解析出来的东西。 */
export interface ChatRecord {
  /** 过的人（`以用时` 前面那个词）。 */
  player: string;
  /** 关卡名（`[ … ]` 里的内容；取不到给空串）。 */
  level: string;
  /** 这一跑的用时（秒）。 */
  durationSec: number;
}

/** 顶部标签（`[ Timer ]` / `<SM>` / `[ H a r d c o r e ]` 之类）——分类前先剥掉的一层壳。 */
const RE_LEAD_TAG = /^\s*[[<][^\]>]{1,32}[\]>]\s*/;

/** 进服 / 掉线的起头符号（SourceMod 的连接播报用这两个箭头）。 */
const RE_JOIN_ARROW = /^\s*[▲▼●○]/;

/** 进服 / 掉线的正文关键词（中英两套）。 */
const RE_JOIN_WORDS =
  /(has joined|connected from|disconnected|joined the game|left the game|已连接|已断开|加入了?游戏|加入服务器|离开服务器|进入服务器|退出服务器)/i;

/** 过关记录：中英各一套「用时 + 完成」。 */
const RE_RECORD_CN = /(?:以)?用时\s*([0-9]+(?::[0-9]+)?(?:\.[0-9]+)?)/;
const RE_RECORD_CN2 = /([0-9]+(?::[0-9]+)?(?:\.[0-9]+)?)\s*(?:秒|s)\s*(?:内)?\s*(?:完成|通关)/;
const RE_RECORD_CN_DONE = /(完成了|完成|通关了|通关|过关了)/;
const RE_RECORD_EN =
  /(?:finished|completed|cleared|beat)\b.{0,32}?(?:in|with(?:\s+a)?\s+time\s+of|time\s*[:：]?)\s*([0-9]+(?::[0-9]+)?(?:\.[0-9]+)?)/i;
const RE_RECORD_EN_DONE = /(finished|completed|cleared|beat)/i;
/** `(SR: +0.045 | PB: +0.045 )` / `排名: 1/1` —— 过关记录特有的追加读数（兜底判据）。 */
const RE_RECORD_EXTRA = /(\(\s*SR\s*:|排名\s*:|P?B\s*:\s*[+-])/;

/** 广播形状：「[ 标签 ] - 正文」（标签后紧跟一个短横）。 */
const RE_ANNOUNCE_SHAPE = /^\s*[[<][^\]>]{1,32}[\]>]\s*[-–—]\s*/;

/** 把「用时」写法化成秒：支持 `18.714`、`1:23.456`（分:秒.毫秒）、`83`。解析不出（负数 / 非数）返回 `null`。 */
export function parseDuration(text: string): number | null {
  const t = text.trim();
  if (t.length === 0) return null;
  const parts = t.split(':');
  if (parts.length > 2) return null;
  let total = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isFinite(v) || v < 0) return null;
    total = total * 60 + v;
  }
  return total;
}

/** 关卡名：取 `[ … ]` 里的最后一个（`[ Timer ]` 这种外壳在调用前已由 `stripLeadTag` 剥掉）。 */
function levelFrom(body: string): string {
  const groups = [...body.matchAll(/[[［]\s*([^\]］]{1,24}?)\s*[\]］]/g)].map((m) => m[1]);
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g.length === 0) continue;
    // 只跳过「明显是标签」的那几个词：`StripLeadTag` 之后一般不会剩下它们，
    // 留一道保险免得把 `[ SM ]` 当成关卡名。不能再按「纯 ASCII」跳 ——
    // 实测英文服把关卡写成 `[ Stage 1 ]`，早先那条 ASCII 规则会把关卡名吞掉。
    if (/^(timer|sm|server|sourcemod|admin|vip|spec|spectator)$/i.test(g)) continue;
    return g;
  }
  return '';
}

/** 剥掉「`[ 标签 ]`」与紧随的分隔短横 —— 公告与过关记录都带这层壳。 */
export function stripLeadTag(text: string): string {
  return text.replace(RE_LEAD_TAG, '').replace(/^\s*[-–—]\s*/, '');
}

/** 剥掉玩家对话会叠着好几层的前缀。 */
export function stripChatPrefixes(text: string): string {
  let s = text.trim();
  for (let i = 0; i < 6; i++) {
    const before = s;
    s = s.replace(/^\*[^*]{1,16}\*\s*/, ''); // *SPEC* / *DEAD*
    // 客户端号 / 编号：别的服会在最前面印 `c86`、`727`。不剥掉的话它挡在
    // 方括号标签前面，后面的 `[ A d m i n ]` 永远剥不到 ⇒ 整条落到兜底。
    s = s.replace(/^[A-Za-z]?\d{1,4}\s*/, '');
    // 队伍名最长见 `(Counter-Terrorist)`（括号内 17 字符）—— 原先上限 16 会整条漏掉。
    s = s.replace(/^\([^)]{1,24}\)\s*/, ''); // (Spectator) / (Counter-Terrorist) / (CT) / (T)
    // 方括号两边都必须转义：JS 里 `[]]` 会被解析成「空字符类 + 字面量 ]」⇒ 永不匹配
    // （这一版就是踩了这个：`*SPEC*` 剥掉了、`[ 标签 ]` 没剥掉，于是聊天全落到兜底 —— 实测 62 条）
    s = s.replace(/^\[[^\]]{1,24}\]\s*/, ''); // [ 标签 ]（含 [ V e t e r a n ] 这种字间带空格的）
    s = s.replace(/^\s*[-–—]\s*/, ''); // 标签后的分隔短横
    if (s === before) break;
  }
  return s;
}

/** 说话人：剥壳后取「`用时` 之前紧邻的那个人名」（中英两套句式共用）。 */
function playerFrom(body: string, durationText: string): string {
  const cn = body.match(/^\s*([^\s，,。]{1,32})\s+在\s/);
  if (cn) return cn[1];
  const en = body.match(/^\s*([^\s，,。]{1,32})\s+(?:finished|completed|cleared)/i);
  if (en) return en[1];
  // 兜底：`用时` 前面那一串里，从后往前找第一个不含「用时 / in / 下以」的词
  const at = body.indexOf(durationText);
  const head = (at > 0 ? body.slice(0, at) : body).trim();
  const toks = head.split(/\s+/).filter((t) => t.length > 0);
  for (let i = toks.length - 1; i >= 0; i--) {
    const t = toks[i];
    if (/用时|^in$|^以$|^下$|^模式$/i.test(t)) continue;
    return t;
  }
  return '';
}

/** 解析一条过关记录；不是过关记录返回 `null`。 */
export function parseChatRecord(text: string): ChatRecord | null {
  let m = text.match(RE_RECORD_CN) ?? text.match(RE_RECORD_CN2);
  let done = RE_RECORD_CN_DONE.test(text);
  if (!m) {
    const en = text.match(RE_RECORD_EN);
    if (en) {
      m = en;
      done = true;
    }
  }
  if (!m) return null;
  const durationSec = parseDuration(m[1]);
  if (durationSec === null) return null;
  // 「用时 / 完成」字样本身已经足够（中文服的写法）；英文那支上面已置 done；除此之外还认追加读数
  if (!done && !RE_RECORD_EXTRA.test(text)) return null;
  const body = stripLeadTag(text);
  return { player: playerFrom(body, m[1]), level: levelFrom(body), durationSec };
}

/** 判据名字（哪一条规则命中的）。 */
export type ChatRule =
  | 'join-arrow'
  | 'join-words'
  | 'record-cn'
  | 'record-en'
  | 'announce-shape'
  | 'chat-speaker'
  | 'fallback';

/** 判据的可读说明（悬停提示直接用）。 */
export const CHAT_RULE_HINT: Record<ChatRule, string> = {
  'join-arrow': '▲ / ▼ 起头的连接播报',
  'join-words': '正文含 has joined / connected from / disconnected / 已断开 等连接用语',
  'record-cn': '中文计时器：「以用时 <秒> 完成了 [ 关卡 ]」或 <秒> + 完成 的近似写法',
  'record-en': '英文计时器：finished / completed / cleared … in|with a time of <秒>',
  'announce-shape': '服务器播报形状：「[ 标签 ] - 正文」',
  'chat-speaker': '玩家对话：剥掉前缀标签后是「说话人: 正文」',
  fallback: '没命中任何具体规则 ⇒ 按服务端打印归到「服务器公告」（新录像里这类行值得补判据）',
};

/** 分类结果 + 命中的判据（`classifyChat` 是它的薄封装）。 */
/** 从一条消息里取出说话人（取不到给空串）。 */
export function parseSpeaker(text: string): string {
  const body = stripChatPrefixes(text);
  const m = /^([^:：<>]{1,40}?)\s*[:：]\s*\S/.exec(body);
  if (m) return m[1].trim();
  // 无冒号形态：`*SPEC* cnm 为什么过不去`（观察者发言实测就长这样）。只认行首带状态星标的，
  // 否则服务端打印（`- 地图剩余时间 5:00`）也会被抓成发言人。
  if (/^\s*\*[^*]{1,16}\*/.test(text)) {
    const m2 = /^([^\s:：<>]{1,40})\s+\S/.exec(body);
    if (m2) return m2[1].trim();
  }
  return '';
}

export function classifyChatDetailed(text: string): { kind: ChatKind; rule: ChatRule } {
  if (RE_JOIN_ARROW.test(text)) return { kind: 'join', rule: 'join-arrow' };
  if (RE_JOIN_WORDS.test(text)) return { kind: 'join', rule: 'join-words' };
  if (parseChatRecord(text)) return { kind: 'record', rule: RE_RECORD_CN.test(text) ? 'record-cn' : 'record-en' };
  if (RE_ANNOUNCE_SHAPE.test(text)) return { kind: 'announce', rule: 'announce-shape' };
  // 玩家对话：剥掉可叠加的前缀（`*SPEC*` / `(Spectator)` / `[ 标签 ]`）后是「说话人: 正文」。
  // 注意顺序：带标签的服务器播报（`[ Timer ] - 正文`）在上面已被 announce-shape 认走，
  // 所以这里剥到「`地图剩余时间: 20 分钟。`」也不会被误判成聊天。
  if (parseSpeaker(text).length > 0) return { kind: 'chat', rule: 'chat-speaker' };
  return { kind: 'announce', rule: 'fallback' };
}

/** 判一条消息属于哪一类（顺序即优先级，见文件头说明）。 */
export function classifyChat(text: string): ChatKind {
  return classifyChatDetailed(text).kind;
}

/** 走了兜底判据的条数（既不是进服 / 过关，也不是「[ 标签 ] - 正文」形状，又看不出说话人）。 */
export function countFallback(lines: readonly { text: string }[]): number {
  let n = 0;
  for (const l of lines) if (classifyChatDetailed(l.text).rule === 'fallback') n++;
  return n;
}

/** 过关记录的跳转时刻（会话内秒）。 */
export function recordJumpSeconds(announceSec: number, durationSec: number, bufferSec = 5): number {
  if (!Number.isFinite(announceSec) || announceSec <= 0) return 0;
  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const buf = Number.isFinite(bufferSec) && bufferSec > 0 ? bufferSec : 0;
  return Math.max(0, Math.min(announceSec, announceSec - dur - buf));
}

/** 过滤：`allow` 是白名单（只留这些类别）；传 `null` = 不过滤、全留。 */
export function filterChat<T extends { text: string }>(
  lines: readonly T[],
  allow: ReadonlySet<ChatKind> | null,
): T[] {
  return allow ? lines.filter((l) => allow.has(classifyChat(l.text))) : [...lines];
}

/** 每条类别各有几条（看板的过滤行用它显示「3/40」这类实时读数）。 */
export function countByKind(lines: readonly { text: string }[]): Record<ChatKind, number> {
  const out: Record<ChatKind, number> = { chat: 0, join: 0, announce: 0, record: 0 };
  for (const l of lines) out[classifyChat(l.text)]++;
  return out;
}
