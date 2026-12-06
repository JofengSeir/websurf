/**
 * debug ↔ game 共用的 renderer 主类基座：两端 `RendererMain` 的相机槽位池、视觉视角队列、待喂输入、
 * 出生点/速度查询与物理世界构建口径完全同构，抽到这里只做「同一份实现」，不改变任何时序；
 * `feedInput` / `stepVisual` / `stepFixedSimulation` 仍留在各端 `apps/<app>/src/renderer/renderer-main.ts`
 * （三端视觉线契约门禁 check-visual-loop.mjs 按原文校验各端文件）。
 *
 * 零 import、零顶层副作用：import 方只有 debug/game 两端 renderer-main，两个 bundle 内本模块文本一致
 * （check-shared-artifacts.mjs 的跨端一致性判据）。
 */

/** 相机插值样本（眼位 + 物理 yaw/pitch，单位度）。 */
export interface CameraState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

/** `buildPredictionWorld` 的入参：地图世界数据。 */
export interface RendererWorldData {
  /** WSBW 二进制块（T-D135）；两块同时存在时优先，缺省回退 JSON。 */
  brushBin?: ArrayBuffer;
  triBin?: ArrayBuffer;
  brushJson: string;
  triJson: string;
  teleportJson: string;
  spawn: { x: number; y: number; z: number; yawDeg: number };
}

/** `PhysWorld`（wasm-bindgen 导出）构世界用的最小接口；共享层因此不必 import 各端 pkg 类型。 */
export interface PhysWorldBuilder {
  build_world(
    brushJson: string,
    triJson: string,
    teleportJson: string,
    spawnX: number,
    spawnY: number,
    spawnZ: number,
    spawnYaw: number,
  ): void;
  build_world_binary(
    brushBin: Uint8Array,
    triBin: Uint8Array,
    teleportJson: string,
    spawnX: number,
    spawnY: number,
    spawnZ: number,
    spawnYaw: number,
  ): void;
}

/** 基座要用的物理实例侧能力（`PhysWorld` 结构满足，无需 import pkg）。 */
export interface PredictionPhysApi {
  set_spawn_points(json: string): void;
  state(): unknown;
}

/** 把地图世界数据喂进物理实例（两端逐字相同的构建口径：二进制优先，缺省回退 JSON）。 */
export function buildPhysWorldData(phys: PhysWorldBuilder, world: RendererWorldData): void {
  if (world.brushBin && world.triBin) {
    phys.build_world_binary(
      new Uint8Array(world.brushBin),
      new Uint8Array(world.triBin),
      world.teleportJson,
      world.spawn.x,
      world.spawn.y,
      world.spawn.z,
      world.spawn.yawDeg,
    );
  } else {
    phys.build_world(
      world.brushJson,
      world.triJson,
      world.teleportJson,
      world.spawn.x,
      world.spawn.y,
      world.spawn.z,
      world.spawn.yawDeg,
    );
  }
}

/**
 * debug/game `RendererMain` 的公共基座。
 *
 * 只收两端**逐字同构**的状态与工具方法；端点专属逻辑（tick / 相机插值 / 呈现 / 回放等）仍留子类。
 * 子类必须实现 `getPredictionPhys`，供 `setSpawnPoints` / `getCurrentVel` 走同一份物理实例。
 */
export abstract class RendererMainBase {
  /** 累计鼠标增量（`feedInput` 累加，每个物理步后清零）。 */
  protected pendingDx = 0;
  protected pendingDy = 0;
  /** 待喂按键掩码（`feedInput` 直接覆盖）。 */
  protected pendingKeys = 0;

  /**
   * 视觉视角（度）：由 `stepVisual()` 在每个计算步消费 `viewDx/viewDy` 后累加，
   * 与输入事件回调、64tick 物理都解耦；`updateCamera` 直接用它摆相机。
   */
  protected viewYaw = 0;
  protected viewPitch = 0;
  /** 待视觉线消费的鼠标增量：`feedInput` 只入队，不直接改相机/视角。 */
  protected viewDx = 0;
  protected viewDy = 0;
  /** 视觉视角是否已从第一份物理 state 初始化（初始化前 stepVisual 只清队列）。 */
  protected viewInitialized = false;

  /**
   * 相机位姿槽位池（3 个预分配对象）：`applyCamera` 每个物理步轮转复写，避免 64Hz 每步新建
   * `CameraState`。任一时刻最多只有当前/上一份两个槽位被引用，第三槽可安全复用。
   */
  protected readonly cameraSlots: CameraState[] = [
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
  ];
  /** 上次写入相机控制器的位姿（角度为弧度）：位姿未变时跳过重复同步与 `needsRender`。 */
  protected readonly lastCamPose = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN };

  /** 子类返回当前渲染物理实例（未建世界时为 null）。 */
  protected abstract getPredictionPhys(): PredictionPhysApi | null;

  /** 清空待喂输入（Pointer Lock 退锁/重锁时调用，防残留输入污染）。 */
  clearPendingInput(): void {
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.viewDx = 0;
    this.viewDy = 0;
  }

  /** 设置出生点列表（[[x,y,z,yaw], ...]，spawn 下拉切换用）。 */
  setSpawnPoints(list: Array<[number, number, number, number]>): void {
    try {
      this.getPredictionPhys()?.set_spawn_points(JSON.stringify(list));
    } catch (err) {
      console.error('[renderer] set_spawn_points 失败:', err);
    }
  }

  /** 当前物理速度（HUD/计时挑战采样用）。 */
  getCurrentVel(): { x: number; y: number; z: number } {
    const phys = this.getPredictionPhys();
    if (!phys) return { x: 0, y: 0, z: 0 };
    const st = phys.state() as { velX: number; velY: number; velZ: number };
    return { x: st.velX, y: st.velY, z: st.velZ };
  }
}


/**
 * 计算相机位置插值/前导相位 `alpha`：
 * - 高刷屏（`!lowRefresh`）：`[0, 1]` 纯插值；
 * - 低刷屏（`lowRefresh`，59.94/60Hz）：默认叠加 `+0.5` 物理步前导（`[0.5, 1.5]`，可通过
 *   `globalThis.__vbspLowRefreshLead` 在 `[0, 1]` 覆盖），把 66Hz 位置插值滞后减半，且跨物理步边界
 *   连续（$C^1$）、静止时 `cur === prev` 零过冲。
 */
export function computeCameraPhaseAlpha(rawPhaseSec: number, stepSec: number, lowRefresh: boolean): number {
  if (!Number.isFinite(rawPhaseSec) || !(stepSec > 0)) return 1;
  const ov = (globalThis as { __vbspLowRefreshLead?: unknown }).__vbspLowRefreshLead;
  const lead = typeof ov === 'number' && Number.isFinite(ov) ? Math.max(0, Math.min(1, ov)) : lowRefresh ? 0.5 : 0;
  return Math.max(0, Math.min(1 + lead, rawPhaseSec / stepSec + lead));
}
