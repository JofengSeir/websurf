/** debug 与 game 共用的轻量化 DOM/嵌入态小工具。 */

import type { CrosshairConfig } from './runtime-config.js';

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
