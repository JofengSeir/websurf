/** 关闭确认（`beforeunload`）的唯一判据。 */
export interface CloseGuardState {
  /** 已装载地图（三端各自的「当前地图」状态）。 */
  hasMap: boolean;
  /** 记录 / 录像回放会话进行中（仅 viewer 会传）。 */
  hasSession?: boolean;
}

/** 是否该在关闭 / 刷新时弹确认框。 */
export function shouldConfirmClose(state: CloseGuardState): boolean {
  return state.hasMap || state.hasSession === true;
}

/** 统一在 window 上注册 beforeunload 关闭确认守卫，返回卸载函数。 */
export function installCloseGuard(getState: () => CloseGuardState, beforeCheck?: () => void): () => void {
  const onBeforeUnload = (e: BeforeUnloadEvent): void => {
    beforeCheck?.();
    if (!shouldConfirmClose(getState())) return;
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => window.removeEventListener('beforeunload', onBeforeUnload);
}
