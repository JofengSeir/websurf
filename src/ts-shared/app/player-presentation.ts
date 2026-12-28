/** 主线程「预测呈现」同意循环（debug / game 共用一份；viewer 无物理不接）。 */

/** 预测物理实例的最小接口（`PhysWorld` 的子集；debug/game 的 wasm 实例都满足）。 */
export interface PredictionPhysLike {
  /** 推进一个物理步；dx/dy 为鼠标增量，keys 为按键掩码。 */
  tick(dt: number, keys: number, dx: number, dy: number): PredictionPhysState | void;
  /** 读取当前玩家状态（脚底 origin + 眼高 + 角度 + 速度 + 着地）。 */
  state(): PredictionPhysState;
  /** 可选零对象热路径：直接写入复用 `Float64Array(13)`，返回写入长度（13）。 */
  tick_into?(dt: number, keys: number, dx: number, dy: number, out: Float64Array): number;
  /** 可选零对象状态读取：布局与 `tick_into` 一致。 */
  state_into?(out: Float64Array): number;
  /** 非阻塞取一个物理事件（teleport/death 等）；无事件返回 null。 */
  take_event?(): unknown | null;
}

/** `state` 返回的字段子集（与 Rust `PhysWorld::state` 的 JS 形状一致）。 */
export interface PredictionPhysState {
  posX: number;
  posY: number;
  posZ: number;
  yaw: number;
  pitch: number;
  eyeHeight: number;
  velX: number;
  velY: number;
  velZ: number;
  onGround: boolean;
  ducked?: boolean;
}

/** 本帧待喂输入（app 从设备/回放缓冲合并后传入；本模块只喂给物理，不写任何共享槽）。 */
export interface PredictionInput {
  keys: number;
  dx: number;
  dy: number;
}

/** 物理 tick 前后的 app 钩子；所有钩子都可缺省（缺省即无该端特色行为）。 */
export interface PredictionHooks {
  /** 本帧是否推进物理 + 可选步长覆盖。 */
  beginFrame?(now: number): { run: boolean; dtOverride?: number | null; stepTimebase?: boolean };
  /** 物理 tick 前：app 诊断/记录。 */
  beforeTick?(now: number, dt: number): void;
  /** 物理 tick 后、读 state 前：game 的 holdPoint 冻结、debug 的速度诊断。 */
  afterTick?(now: number, dt: number): boolean | void;
  /** 物理事件（teleport/death 等）；debug 用它在传送时贴齐相机。 */
  onPhysEvent?(event: unknown): void;
  /** 读 state 后、摆相机前：debug 的 pathRecorder 渲染线记录。 */
  afterState?(state: PredictionPhysState, dt: number, now: number): void;
  /** 相机摆放（debug 走 cameraController + poseHold；game 直接写 camera）。 */
  applyCamera?(state: PredictionPhysState): void;
  /** 缺省钩子（可选）：供 app 在物理不推进时做自己的记账。 */
  onPhysicsSkipped?(now: number): void;
}

/** 实体运行期宿主的最小接口（`EntityGameplay` 满足）。 */
export interface PredictionGameplayLike {
  /** 需要物理 tick 前的位置/速度快照时置 true（`EntityGameplay` 的触碰检测使用）。 */
  readonly requiresPreTickState?: boolean;
  /** 本拍是否平移了实体刷子（用于着地载客后立即回读最新玩家位置，避免平台与相机错一帧）。 */
  readonly movedBrushThisStep?: boolean;
  /** 玩法写入玩家物理状态时递增，供步末判定 tick 快照是否失效。 */
  readonly playerStateRevision?: number;
  notifyTeleport?(): void;
  /** `preState` 仅在本帧 tick 前抓取，实现须视为只读快照。 */
  update(dt: number, state?: PredictionPhysState, preState?: PredictionPhysState): void;
}

export interface CreatePlayerPresentationOptions {
  phys(): PredictionPhysLike | null;
  gameplay(): PredictionGameplayLike | null;
  /** 读本帧输入。 */
  input(): PredictionInput;
  /** 物理 tick 后清零鼠标增量（按键掩码保留为按住状态）。 */
  clearInputDeltas(): void;
  hooks?: PredictionHooks;
}

export interface PlayerPresentation {
  /** 推进一帧物理/呈现；返回本帧是否真的推进了物理。 */
  update(now: number): boolean;
  /** 推进一个固定步长物理步（供 `sim-clock` 使用，与 rAF 解耦）。 */
  step(dtSeconds: number, now?: number): boolean;
  /** 复位墙钟时基（换图/重建物理后调用），下次物理步按首帧重新计时。 */
  resetTimebase(): void;
  /** 当前时基（诊断用；尚未起步时返回 0）。 */
  timebaseMs(): number;
}

/** 创建主线程「预测呈现」循环。 */
const STATE_BUF_LEN = 13;

function unpackStateBuf(buf: Float64Array): PredictionPhysState {
  return {
    posX: buf[0],
    posY: buf[1],
    posZ: buf[2],
    yaw: buf[3],
    pitch: buf[4],
    velX: buf[5],
    velY: buf[6],
    velZ: buf[7],
    onGround: buf[8] !== 0,
    ducked: buf[10] !== 0,
    eyeHeight: buf[12],
  };
}

export function createPlayerPresentation(options: CreatePlayerPresentationOptions): PlayerPresentation {
  const hooks = options.hooks ?? {};
  let lastTickMs = 0;
  const stateBuf = new Float64Array(STATE_BUF_LEN);

  /** 墙钟步长：首帧 1/66 秒，之后取与上一物理步的间隔，上限 0.1 秒。 */
  const wallDt = (now: number): number =>
    lastTickMs === 0 ? 1 / 66 : Math.min((now - lastTickMs) / 1000, 0.1);

  /** 一次物理步的共同实现：`dt` 由调用方决定（rAF 变步长 / 固定步长时钟）。 */
  const runStep = (
    now: number,
    dt: number,
    precomputedPlan?: { run: boolean; stepTimebase?: boolean; dtOverride?: number | null },
  ): boolean => {
    const phys = options.phys();
    if (!phys) return false;

    const plan = precomputedPlan ?? (hooks.beginFrame ? hooks.beginFrame(now) : { run: true });
    if (!plan.run) {
      // 物理未推进：只有单步闸门这类「本帧跳过但时基要继续走」的场景才推进基准。
      if (plan.stepTimebase !== false) lastTickMs = now;
      hooks.onPhysicsSkipped?.(now);
      return false;
    }

    lastTickMs = now;

    const input = options.input();
    hooks.beforeTick?.(now, dt);

    // 实体触碰按物理推进前的位置判定；没有声明需要该快照的 gameplay 保持省掉这次读取。
    let preState: PredictionPhysState | undefined;
    if (options.gameplay()?.requiresPreTickState === true) {
      if (typeof phys.state_into === 'function' && phys.state_into(stateBuf) >= STATE_BUF_LEN) {
        preState = unpackStateBuf(stateBuf);
      } else {
        preState = { ...phys.state() };
      }
    }

    // 推进主线程单权威物理：碰撞/传送/死亡判定都在物理内部。
    // 优先走 `tick_into(Float64Array)` 避免每次 tick 跨 WASM 构造 JS 对象与 13 次 Reflect::set；
    // 未实现 `tick_into` 的 wasm 绑定或测试桩自动回退到 `tick()`。
    let tickBufValid = false;
    let tickState: PredictionPhysState | void = undefined;
    if (typeof phys.tick_into === 'function') {
      tickBufValid = phys.tick_into(dt, input.keys, input.dx, input.dy, stateBuf) >= STATE_BUF_LEN;
    } else {
      tickState = phys.tick(dt, input.keys, input.dx, input.dy);
    }
    // afterTick 返回 true = 钩子改写了 phys 状态（如 game 的 holdPoint 冻结），快照失效。
    let mutated = hooks.afterTick?.(now, dt) === true;

    // 鼠标增量是一次性的；按键掩码保留为「按住」状态。
    options.clearInputDeltas();

    // 物理事件：传送/死亡等；app 在 onPhysEvent 里做相机贴齐与状态机回调。
    // 回调可能联动改写物理状态，因此只要取到过事件就回退重读 state。
    let landingEvent: unknown;
    if (hooks.onPhysEvent && typeof phys.take_event === 'function') {
      for (;;) {
        const event = phys.take_event();
        if (!event) break;
        if ((event as { kind?: string }).kind === 'teleport') landingEvent = event;
        else hooks.onPhysEvent(event);
        mutated = true;
      }
    }

    // 读状态：渲染、相机、实体都基于同一份状态（同拍同源）。
    let state: PredictionPhysState;
    if (!mutated && tickBufValid) {
      state = unpackStateBuf(stateBuf);
    } else if (
      !mutated
      && !!tickState
      && typeof tickState === 'object'
      && typeof (tickState as PredictionPhysState).posX === 'number'
    ) {
      state = tickState as PredictionPhysState;
    } else if (typeof phys.state_into === 'function' && phys.state_into(stateBuf) >= STATE_BUF_LEN) {
      state = unpackStateBuf(stateBuf);
    } else {
      state = phys.state();
    }
    // 玩家写入和平台载客都可能使 tick 快照失效。同一步多次写入只回读一次。
    const gameplay = options.gameplay();
    const revision = gameplay?.playerStateRevision;
    if (landingEvent) gameplay?.notifyTeleport?.();
    gameplay?.update(dt, state, preState);
    if (hooks.onPhysEvent && (landingEvent || gameplay?.playerStateRevision !== revision)) {
      const last = phys.take_event?.() ?? landingEvent;
      if (last) hooks.onPhysEvent?.(last);
    }
    if (gameplay?.movedBrushThisStep || gameplay?.playerStateRevision !== revision) {
      if (typeof phys.state_into === 'function' && phys.state_into(stateBuf) >= STATE_BUF_LEN) {
        state = unpackStateBuf(stateBuf);
      } else {
        state = phys.state();
      }
    }
    hooks.afterState?.(state, dt, now);
    hooks.applyCamera?.(state);
    return true;
  };

  return {
    update(now: number): boolean {
      const phys = options.phys();
      if (!phys) return false;
      const plan = hooks.beginFrame ? hooks.beginFrame(now) : { run: true };
      if (!plan.run) {
        if (plan.stepTimebase !== false) lastTickMs = now;
        hooks.onPhysicsSkipped?.(now);
        return false;
      }
      const dt = plan.dtOverride ?? wallDt(now);
      return runStep(now, dt, plan);
    },

    step(dtSeconds: number, now?: number): boolean {
      if (!(dtSeconds > 0) || !Number.isFinite(dtSeconds)) return false;
      return runStep(now ?? performance.now(), dtSeconds);
    },

    resetTimebase(): void {
      lastTickMs = 0;
    },

    timebaseMs(): number {
      return lastTickMs;
    },
  };
}
