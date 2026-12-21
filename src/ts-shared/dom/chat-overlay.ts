/** 聊天浮层：兼容地图 `say` 实时推送模式与录像时间轴驱动模式。 */
export interface ChatOverlayOptions {
  /** 目标文档；缺省 `globalThis.document`。显式传 null 可强制 no-op（单测/无 DOM）。 */
  document?: Document | null;
  /** 挂载父节点（实时推送模式创建容器时使用）；缺省 `document.body`。 */
  parent?: HTMLElement | null;
  /** 外部已有容器（如观察者 `#chatOverlay`）；传入后直接挂载且不覆盖容器既有类名与样式。 */
  root?: HTMLElement | null;
  /** 底部 dock 元素；时间轴模式每次 `update` 时跟随其高度动态抬高 `bottom`。 */
  dock?: HTMLElement | null;
  /** 最多保留行数（超出丢最早），实时推送默认 10，时间轴模式默认 `CHAT_MAX_LINES`。 */
  maxLines?: number;
  /** 单行存活时间 ms，默认 20000；<= 0 表示保留到被新行挤出。 */
  lifetimeMs?: number;
  /** 距视口左侧 px，默认 12（debug 可传 312 避开左侧面板）。 */
  left?: number;
  /** 距视口底部 px，默认 72（给底部状态栏留位）。 */
  bottom?: number;
  /** 聊天行 CSS 类名（外部容器模式默认 `'co-line'`，自建容器默认 `'wsr-chat-line'`）。 */
  lineClass?: string;
  /** 外部容器模式淡入激活类名，默认 `'co-on'`。 */
  activeClass?: string;
}

/** 时间轴浮层里的一条对话：`t` = 会话内秒（与时间轴同一口径），`text` = 已解码文本。 */
export interface ChatLine {
  t: number;
  text: string;
}

/** 实时推送模式同一文本在该窗口内重复推送时折叠（地图倒计时同一句会反复 say）。 */
const REPEAT_WINDOW_MS = 2500;
/** 实时推送模式单条最大长度：防止畸形地图文本撑爆一行。 */
const MAX_TEXT_LENGTH = 180;

/** 时间轴模式每条在浮层上停留的秒数（15 秒后渐渐消失）。 */
export const CHAT_LIFE_SEC = 15;
/** 时间轴模式同屏最多几条（超出丢最早的那条）。 */
export const CHAT_MAX_LINES = 5;
/** 时间轴模式淡出时长（毫秒）：正常过期；`CHAT_EVICT_MS` 是被挤掉时用的更快时长。 */
const CHAT_FADE_MS = 420;
const CHAT_EVICT_MS = 140;

interface PushChatEntry {
  el: HTMLElement;
  timer: ReturnType<typeof setTimeout> | null;
}

/** 清洗聊天文本：去控制字符（Source 颜色码落在 0x00–0x1f）、折叠空白、限长。 */
export function cleanChatText(raw: string): string {
  const text = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
}

/** 此刻该显示哪些对话（纯函数，可单测）：取 `t <= now`（已发生）且 `now - t <= CHAT_LIFE_SEC` 的条目，再取最后 `CHAT_MAX_LINES` 条，按时间升序返回。 */
export function visibleChat(lines: readonly ChatLine[], now: number): ChatLine[] {
  const alive = lines.filter((l) => l.t <= now && now - l.t <= CHAT_LIFE_SEC);
  return alive.slice(Math.max(0, alive.length - CHAT_MAX_LINES));
}

/** 浮层条目的稳定键：时刻 + 文本（同一秒会有多条，故不能只用时刻）。 */
function keyOf(l: ChatLine): string {
  return `${l.t.toFixed(3)}|${l.text}`;
}

export class ChatOverlay {
  private readonly doc: Document | null;
  private readonly root: HTMLElement | null;
  private readonly dock: HTMLElement | null;
  private readonly ownsRoot: boolean;
  private readonly maxLines: number;
  private readonly lifetimeMs: number;
  private readonly lineClass: string;
  private readonly activeClass: string;
  private readonly pushLines: PushChatEntry[] = [];
  private timedLines: ChatLine[] = [];
  private dockH = -1;
  private lastText = '';
  private lastAt = 0;

  constructor(options: ChatOverlayOptions = {}) {
    this.doc = options.document !== undefined
      ? options.document
      : (options.root?.ownerDocument ?? (typeof document === 'undefined' ? null : document));
    this.dock = options.dock ?? null;
    this.maxLines = Math.max(1, Math.floor(options.maxLines ?? (options.root ? CHAT_MAX_LINES : 10)));
    this.lifetimeMs = options.lifetimeMs ?? 20000;
    this.lineClass = options.lineClass ?? (options.root ? 'co-line' : 'wsr-chat-line');
    this.activeClass = options.activeClass ?? 'co-on';

    if (options.root) {
      this.root = options.root;
      this.ownsRoot = false;
      return;
    }

    this.ownsRoot = true;
    if (!this.doc) {
      this.root = null;
      return;
    }
    const parent = options.parent ?? this.doc.body ?? null;
    if (!parent) {
      this.root = null;
      return;
    }
    const root = this.doc.createElement('div');
    root.className = 'wsr-chat';
    root.setAttribute('aria-live', 'polite');
    root.style.cssText = [
      'position:fixed',
      `left:${options.left ?? 12}px`,
      `bottom:${options.bottom ?? 72}px`,
      'display:flex',
      'flex-direction:column',
      'align-items:flex-start',
      'gap:4px',
      'max-width:46vw',
      'pointer-events:none',
      'z-index:30',
      'font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif',
      'color:#f4f4f4',
      'text-shadow:0 1px 2px rgba(0,0,0,.9)',
      'user-select:none',
    ].join(';');
    parent.appendChild(root);
    this.root = root;
  }

  /** 当前保留的行数（诊断/测试用）。 */
  get lineCount(): number {
    return this.pushLines.length;
  }

  /** 实时推送模式：推入一行聊天文本。 */
  push(raw: string): void {
    const root = this.root;
    if (!root) return;
    const text = cleanChatText(raw);
    if (!text) return;
    const now = Date.now();
    if (text === this.lastText && now - this.lastAt < REPEAT_WINDOW_MS) return;
    this.lastText = text;
    this.lastAt = now;

    const doc = this.doc;
    if (!doc) return;
    const line = doc.createElement('div');
    line.className = this.lineClass;
    line.textContent = text;
    if (this.ownsRoot) {
      line.style.cssText = [
        'max-width:100%',
        'padding:3px 10px',
        'border-radius:4px',
        'background:rgba(0,0,0,.45)',
        'overflow-wrap:anywhere',
        'white-space:pre-wrap',
      ].join(';');
    }
    root.appendChild(line);

    const entry: PushChatEntry = { el: line, timer: null };
    this.pushLines.push(entry);
    while (this.pushLines.length > this.maxLines) {
      const oldest = this.pushLines.shift();
      if (oldest) this.dropLine(oldest, false);
    }
    if (this.lifetimeMs > 0) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.dropLine(entry, true);
      }, this.lifetimeMs);
    }
  }

  /** 时间轴模式：换一份录像（或清空）。传入的秒数必须是会话内秒；`null` / 空数组清空浮层。 */
  set(lines: readonly ChatLine[] | null): void {
    this.timedLines = lines ? [...lines].sort((a, b) => a.t - b.t) : [];
    this.root?.replaceChildren();
  }

  /** 显示 / 隐藏（切到无对话数据的会话时隐藏，保留数据便于切回即刻恢复）。 */
  setShown(on: boolean): void {
    this.root?.classList.toggle('hidden', !on);
  }

  /** 时间轴模式：按当前播放头刷新，只在可见集合变化时更新 DOM。 */
  update(now: number): void {
    const root = this.root;
    if (!root) return;
    if (this.dock) {
      const h = Math.round(this.dock.getBoundingClientRect().height);
      if (h !== this.dockH) {
        this.dockH = h;
        root.style.bottom = `${h + 24}px`;
      }
    }
    const want = visibleChat(this.timedLines, now);
    const wantKeys = want.map(keyOf);
    const haveKeys = (Array.from(root.children) as HTMLElement[]).map((c) => c.dataset.k ?? '');
    if (wantKeys.join('\u0000') === haveKeys.join('\u0000')) return;

    const wantSet = new Set(wantKeys);
    for (const child of Array.from(root.children) as HTMLElement[]) {
      const k = child.dataset.k ?? '';
      if (wantSet.has(k)) continue;
      const evicted = !this.timedLines.some((l) => keyOf(l) === k && l.t <= now && now - l.t <= CHAT_LIFE_SEC);
      const ms = evicted ? CHAT_EVICT_MS : CHAT_FADE_MS;
      child.style.transitionDuration = `${ms}ms`;
      child.classList.remove(this.activeClass);
      window.setTimeout(() => child.remove(), ms);
    }

    const doc = this.doc;
    if (!doc) return;
    const present = new Set((Array.from(root.children) as HTMLElement[]).map((c) => c.dataset.k ?? ''));
    for (const line of want) {
      const k = keyOf(line);
      if (present.has(k)) continue;
      const node = doc.createElement('div');
      node.className = this.lineClass;
      node.textContent = line.text;
      node.dataset.k = k;
      node.title = line.text;
      root.appendChild(node);
      window.requestAnimationFrame(() => node.classList.add(this.activeClass));
    }
  }

  /** 清空全部行（换图时调用，避免上一张图的提示留在屏上）。 */
  clear(): void {
    // 逆序逐个摘除：`dropLine` 会 `splice` 同一数组，`for...of` 边遍历边删会跳过
    // 一半元素——漏删的行既留在 DOM 上，其定时器也会继续持有已卸载的节点。
    while (this.pushLines.length > 0) {
      const line = this.pushLines.pop();
      if (line) this.dropLine(line, false);
    }
    this.timedLines = [];
    if (!this.ownsRoot) this.root?.replaceChildren();
    this.lastText = '';
    this.lastAt = 0;
  }

  /** 卸载：清空并在自建容器模式下移除根节点。 */
  dispose(): void {
    this.clear();
    if (this.ownsRoot) this.root?.remove();
  }

  /** 从列表移除一行；`fade` = 带 350ms 淡出再删节点。 */
  private dropLine(entry: PushChatEntry, fade: boolean): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const index = this.pushLines.indexOf(entry);
    if (index >= 0) this.pushLines.splice(index, 1);
    if (fade) {
      entry.el.style.transition = 'opacity .35s ease';
      entry.el.style.opacity = '0';
      setTimeout(() => entry.el.remove(), 350);
    } else {
      entry.el.remove();
    }
  }
}
