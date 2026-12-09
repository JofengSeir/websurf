/** debug 与 game 共用的轻量化 DOM/嵌入态小工具（消除两端 app.ts 中逐字重复的胶水函数）。 */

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

export interface HealthLogger {
  push(message: string): void;
  clear(): void;
}

/** 创建带滚动上限的健康日志记录器（写入 `#health-log` 与 `#health-count`）。 */
export function createHealthLogger(maxLines = 30): HealthLogger {
  const lines: string[] = [];
  return {
    push(message: string) {
      const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      lines.unshift(`[${now}] ${message}`);
      if (lines.length > maxLines) lines.length = maxLines;
      const el = document.getElementById('health-log');
      if (el) el.textContent = lines.join('\n');
      const cnt = document.getElementById('health-count');
      if (cnt) cnt.textContent = String(lines.length);
    },
    clear() {
      lines.length = 0;
      const el = document.getElementById('health-log');
      if (el) el.textContent = '（无消息）';
      const cnt = document.getElementById('health-count');
      if (cnt) cnt.textContent = '0';
    },
  };
}
