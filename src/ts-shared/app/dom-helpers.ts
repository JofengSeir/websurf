/** debug 与 game 共用的轻量化 DOM/嵌入态小工具。 */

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
