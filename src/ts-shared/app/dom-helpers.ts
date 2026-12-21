/** 跨端共用的轻量化 DOM 查询、构建与嵌入态小工具。 */

import type { CrosshairConfig } from './runtime-config.js';

/** 按 id 查询 DOM 元素（缺失返回 `null`，不打警告）。 */
export function qs<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

/** 取可选控件；缺失时打一条 `console.warn`（点名 id）并返回 `null`。 */
export function optDom<T extends HTMLElement>(id: string): T | null {
  const el = document.getElementById(id) as T | null;
  if (!el) console.warn(`[app] 页面缺少可选控件 #${id}（对应入口不可用）`);
  return el;
}

type DomAttrs = Record<string, string | number | boolean | undefined>;

/** 创建带类名、文本与属性的 DOM 节点。 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
  attrs?: DomAttrs,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) {
        if (k === 'id') console.warn(`[dom] el(): id 为 ${String(v)} —— 该控件不会被外部查询到`);
        continue;
      }
      node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  return node;
}

/** 面板分区：`sec` 容器内建 `sec-title` 标题与 `sec-body` 内容容器，返回后者供填充。 */
export function section(parent: HTMLElement, title: string): HTMLElement {
  const box = el('div', 'sec');
  const head = el('div', 'sec-title', title);
  const body = el('div', 'sec-body');
  box.append(head, body);
  parent.appendChild(box);
  return body;
}

/** 可折叠分组（`<details>` / `<summary>`）：`fold` 容器 + `fold-title` 折叠头 + `fold-body` 内容容器。 */
export function foldBox(
  parent: HTMLElement,
  title: string,
  opts?: { open?: boolean },
): { details: HTMLDetailsElement; body: HTMLElement } {
  const details = el('details', 'fold');
  if (opts?.open) details.open = true;
  const head = el('summary', 'fold-title');
  head.appendChild(el('span', 'fold-name', title));
  details.appendChild(head);
  const body = el('div', 'fold-body');
  details.appendChild(body);
  parent.appendChild(details);
  return { details, body };
}

export interface NumFieldOptions {
  label: string;
  value: number;
  step?: number;
  hint?: string;
  onInput?: (v: number, valid: boolean) => void;
}

/** 数字输入行（`field` + `field-label` + `field-input field-num`），返回输入元素。 */
export function numField(parent: HTMLElement, opts: NumFieldOptions): HTMLInputElement {
  const row = el('label', 'field');
  row.appendChild(el('span', 'field-label', opts.label));
  const input = el('input', 'field-input field-num');
  input.type = 'number';
  if (opts.step !== undefined) input.step = String(opts.step);
  input.value = String(opts.value);
  if (opts.hint) input.title = opts.hint;
  input.addEventListener('input', () => {
    const raw = input.value.trim();
    const n = raw === '' ? Number.NaN : Number(raw);
    const valid = Number.isFinite(n);
    input.classList.toggle('invalid', !valid);
    if (valid) opts.onInput?.(n, true);
    else opts.onInput?.(Number.NaN, false);
  });
  row.appendChild(input);
  parent.appendChild(row);
  return input;
}

/** 勾选行（`field field-check`）：`input[type=checkbox]` + 标签文本，返回输入元素；`hint` 写到行元素的 title。 */
export function checkField(
  parent: HTMLElement,
  label: string,
  value: boolean,
  onChange: (v: boolean) => void,
  hint?: string,
): HTMLInputElement {
  const row = el('label', 'field field-check');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = value;
  if (hint) row.title = hint;
  input.addEventListener('change', () => onChange(input.checked));
  row.append(input, el('span', 'field-label', label));
  parent.appendChild(row);
  return input;
}

/** 一行按钮组（`btn-row`）：逐个建 `type=button` 的 `btn` 并绑 `click`，返回该行容器。 */
export function buttonRow(
  parent: HTMLElement,
  buttons: Array<{ label: string; onClick: () => void; title?: string }>,
): HTMLElement {
  const row = el('div', 'btn-row');
  for (const b of buttons) {
    const btn = el('button', 'btn', b.label, { type: 'button' });
    if (b.title) btn.title = b.title;
    btn.addEventListener('click', b.onClick);
    row.appendChild(btn);
  }
  parent.appendChild(row);
  return row;
}

/** 状态/错误提示行（`note`）：返回一个写文本的闭包。 */
export function noteLine(parent: HTMLElement): (text: string, kind?: 'info' | 'warn' | 'error') => void {
  const node = el('div', 'note');
  node.style.display = 'none';
  parent.appendChild(node);
  return (text, kind = 'info') => {
    if (!text) {
      node.style.display = 'none';
      node.textContent = '';
      return;
    }
    node.style.display = '';
    node.textContent = text;
    node.className = 'note note-' + kind;
  };
}

/** 读取单文件打包时注入到 `globalThis` 的内联资产（worker JS / wasm base64 / 默认纹理包）。 */
export function readEmbeddedGlobal(name: string): string | undefined {
  return (globalThis as unknown as Record<string, string | undefined>)[name];
}

/** 更新状态栏文字与样式类（`success` / `error` / 空）。 */
export function setStatusBadge(
  el: HTMLElement | null | undefined,
  msg: string,
  cls: 'success' | 'error' | '',
): void {
  if (!el) return;
  el.textContent = msg;
  el.className = cls ? `status ${cls}` : 'status';
}

/** 绑定构建版本号展示与点击复制按钮（复制后 1200ms 自动移除 `copied` 类）。 */
export function bindBuildRevCopy(
  btn: HTMLElement | null | undefined,
  textEl: HTMLElement | null | undefined,
  rev: string,
): void {
  if (textEl) {
    textEl.textContent = rev;
    textEl.title = rev;
  }
  let timer = 0;
  btn?.addEventListener('click', () => {
    void navigator.clipboard?.writeText(rev).catch(() => {});
    btn.classList.add('copied');
    window.clearTimeout(timer);
    timer = window.setTimeout(() => btn.classList.remove('copied'), 1200);
  });
}

/** 把准星 CSS 变量与线条描边状态同步到准星容器。 */
export function applyCrosshairDom(el: HTMLElement | null | undefined, style: CrosshairConfig): void {
  if (!el) return;
  const s = el.style;
  s.setProperty('--ch-color', style.color);
  s.setProperty('--ch-size', `${style.size}px`);
  s.setProperty('--ch-thickness', `${style.thickness}px`);
  s.setProperty('--ch-gap', `${style.gap}px`);
  el.querySelectorAll('.ch-line').forEach((line) => {
    line.classList.toggle('outline', style.outline);
  });
}
