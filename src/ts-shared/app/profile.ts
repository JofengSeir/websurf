/** 只有 debug 能按 URL 切换宿主，每次启动只建立一个会话。 */
export type DebugMode = 'debug' | 'game' | 'observe' | 'viewer';
function debugMode(): DebugMode {
  if ((globalThis as { __VBSP_APP__?: string }).__VBSP_APP__ !== 'debug' || typeof location === 'undefined') return 'debug';
  const value = new URLSearchParams(location.search).get('mode');
  return value === 'game' || value === 'viewer' || value === 'observe' ? value : 'debug';
}
export const mode = debugMode();
export const simulating = mode === 'game' || mode === 'viewer';
export const observing = mode === 'observe' || mode === 'viewer';

// 复现模式在同一页内保留设置和分地图存点，退出时自动释放。
const temporary = new Map<string, string>();
const memory = {
  getItem: (key: string) => temporary.get(key) ?? null,
  setItem: (key: string, value: string) => { temporary.set(key, value); },
  removeItem: (key: string) => { temporary.delete(key); },
};
export function preferences(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  if (simulating) return memory;
  try { return globalThis.localStorage ?? memory; } catch { return memory; }
}
