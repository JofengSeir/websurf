/**
 * 可选桥接：Ctrl Blocker 浏览器扩展注入的网页模式询问入口。
 * 扩展不存在时为 no-op，不影响游戏启动。
 */
interface CtrlBlockerWindow extends Window {
  requestCtrlBlockerGameMode?: () => boolean;
}

export function requestCtrlBlockerGameMode(): void {
  const request = (window as CtrlBlockerWindow).requestCtrlBlockerGameMode;
  if (typeof request !== 'function') return;
  try {
    request();
  } catch {
    // 扩展接口异常不应阻断进入游戏。
  }
}
