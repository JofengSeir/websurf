/** Pointer Lock 管理：请求锁定、查询状态、派发锁定变化与错误。 */

type LockChangeCallback = (locked: boolean) => void;
type LockErrorCallback = () => void;

/** `requestPointerLock` 的运行时签名：支持选项的实现返回 `Promise<void>`，不支持选项的实现忽略参数并返回 `void`。两者都要在运行时分辨，故统一按可选 Promise 处理。 */
type RequestPointerLockFn = (
  options?: { unadjustedMovement?: boolean },
) => Promise<void> | void;

/** Pointer Lock 控制器；构造即开始监听 document 上的两个 pointerlock 事件。 */
export class PointerLockController {
  /** 最新锁定状态（由 `handleLockChange` 重算，不是请求成功的回声）。 */
  private locked = false;
  /** 当前请求锁定的元素；`handleLockChange` 用它比对 `document.pointerLockElement`。 */
  private currentTarget: HTMLElement | null = null;
  /** 锁定变化的回调集合（Set 语义：同一函数重复注册只保留一份）。 */
  private lockChangeCallbacks = new Set<LockChangeCallback>();
  /** 锁定失败的回调集合。 */
  private lockErrorCallbacks = new Set<LockErrorCallback>();

  /** 注册 document 级监听（`pointerlockchange` / `pointerlockerror`）。 */
  constructor() {
    document.addEventListener('pointerlockchange', this.handleLockChange);
    document.addEventListener('pointerlockerror', this.handleLockError);
  }

  /** 请求把 Pointer Lock 锁到 `target`。 */
  requestLock(target: HTMLElement): Promise<boolean> {
    if (this.locked) {
      return Promise.resolve(true);
    }
    this.currentTarget = target;

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        document.removeEventListener('pointerlockchange', onSettleChange);
        document.removeEventListener('pointerlockerror', onSettleError);
        resolve(ok);
      };

      // 事件判定专供降级路径：以「锁定的元素是否就是 target」定成败
      const onSettleChange = (): void => {
        done(document.pointerLockElement === target);
      };
      const onSettleError = (): void => {
        done(false);
      };

      document.addEventListener('pointerlockchange', onSettleChange);
      document.addEventListener('pointerlockerror', onSettleError);

      // 兜底超时：三条路径都没结果时按失败收尾，不留挂起的 Promise
      const timeoutId = setTimeout(() => done(false), 3000);

      // 无选项重调：适用于忽略参数、返回 void 的实现
      const tryFallback = (): void => {
        const r = callRequestPointerLock(target);
        if (r) {
          r.then(() => done(true)).catch(() => done(false));
        }
        // 返回 void 时不在这里判定，交给上面注册的两个事件监听
      };

      // 首选路径：带 unadjustedMovement 请求原始（不做 OS 级加速）位移
      const p = callRequestPointerLock(target, { unadjustedMovement: true });
      if (p) {
        p
          .then(() => {
            // 首选路径成功；不再比对 pointerLockElement
            done(true);
          })
          .catch(() => {
            // 该类实现不支持该选项，退到无选项重调
            console.warn(
              '[PointerLock] unadjustedMovement 不可用，降级为普通锁定',
            );
            tryFallback();
          });
      }
      // p 为 undefined 时不发起降级重调，直接等事件判定
    });
  }

  /** 当前是否已锁定（取最近一次 `handleLockChange` 的记录）。 */
  isLocked(): boolean {
    return this.locked;
  }

  /** 主动解锁；`document.pointerLockElement` 为空时不调用 `exitPointerLock`。 */
  unlock(): void {
    if (document.pointerLockElement !== null) {
      document.exitPointerLock();
    }
  }

  /** 注册 `pointerlockchange` 回调。锁定与解锁都会触发，回调收到新状态。 */
  onLockChange(callback: LockChangeCallback): void {
    this.lockChangeCallbacks.add(callback);
  }

  /** 注册 `pointerlockerror` 回调（无参数）。 */
  onLockError(callback: LockErrorCallback): void {
    this.lockErrorCallbacks.add(callback);
  }

  /** `pointerlockchange` 处理：按「锁定元素是否就是 `currentTarget`」重算 `locked`，再以新状态逐个通知回调。外部触发的解锁因此也能落进同一状态机。 */
  private handleLockChange = (): void => {
    this.locked =
      this.currentTarget !== null &&
      document.pointerLockElement === this.currentTarget;
    for (const cb of this.lockChangeCallbacks) {
      cb(this.locked);
    }
  };

  /** `pointerlockerror` 处理：逐个通知错误回调（不改动 `locked`）。 */
  private handleLockError = (): void => {
    for (const cb of this.lockErrorCallbacks) {
      cb();
    }
  };
}

/** 调用 `element.requestPointerLock` 并归一返回类型。 */
function callRequestPointerLock(
  target: HTMLElement,
  options?: { unadjustedMovement?: boolean },
): Promise<void> | undefined {
  const fn = target.requestPointerLock as unknown as RequestPointerLockFn;
  const result: unknown = fn.call(target, options);
  if (result && typeof (result as Promise<void>).then === 'function') {
    return result as Promise<void>;
  }
  return undefined;
}
