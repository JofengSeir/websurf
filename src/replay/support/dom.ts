/** 极小 DOM 工具：面板 UI 大量构建 DOM，这里收敛样板。 */

export function qs<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

type Attrs = Record<string, string | number | boolean | undefined>;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
  attrs?: Attrs,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) { if (k === 'id') console.warn(`[viewer] el(): id 为 ${String(v)} —— 该控件不会被外部查询到（T-143）`); continue; }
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

/** 可折叠分组（`<details>` / `<summary>`）：`fold` 容器 + `fold-title` 折叠头 + `fold-body` 内容容器，返回 details 与 body 两个句柄。 */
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

interface NumOpts {
  label: string;
  value: number;
  step?: number;
  hint?: string;
  onInput?: (v: number, valid: boolean) => void;
}

/** 数字输入行（`field` + `field-label` + `field-input field-num`），返回输入元素。 */
export function numField(parent: HTMLElement, opts: NumOpts): HTMLInputElement {
  const row = el('label', 'field');
  row.appendChild(el('span', 'field-label', opts.label));
  const input = el('input', 'field-input field-num');
  input.type = 'number';
  if (opts.step !== undefined) input.step = String(opts.step);
  input.value = String(opts.value);
  if (opts.hint) input.title = opts.hint;
  input.addEventListener('input', () => {
    const raw = input.value.trim(); const n = raw === '' ? Number.NaN : Number(raw);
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
