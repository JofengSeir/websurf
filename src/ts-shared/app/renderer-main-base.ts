import { advanceWait, enterScene, type Scene } from '../scenario/scene.js';
/** debug ↔ game 共用的 renderer 主类基座：两端 `RendererMain` 的相机槽位池、视觉视角队列、待喂输入、出生点/速度查询、物理参数/传送/重生、实体 I/O 宿主装配与物理世界构建共用同一实现。 */

import {
  COMPUTE_CAP_DEFAULT,
  COMPUTE_CAP_MAX,
  COMPUTE_CAP_MIN,
} from './compute-cap.js';
import type { PredictionPhysState } from './player-presentation.js';
import type { SimClock } from './sim-clock.js';
import { interpolateBrushEuler, worldVec3 } from '../coords.js';
import { BASE_MOVE_SPEEDS, EntityGameplay, type VScriptRuntimeLike } from '../gameplay/entity-gameplay.js';
import type { EntitySystem, EntitySystemStats } from '../entity/entity-system.js';
import type { RawPlayerState } from '../entity/host.js';
import type { EntityEvent, ThrusterState, WorldTextUpdate } from '../entity/types.js';
import type { MapLoadType } from '../entity/classes/logic.js';
import type { MapZone, MapZoneLayout } from '../gameplay/map-zones.js';
import type { RoundController, RoundState } from '../gameplay/round-controller.js';
import type { RenderEntityCmd } from './render-entity-cmd.js';
import type { LightingMode } from './lighting-mode.js';
import type {
  RendererBrushVisibilitySlot,
  RendererBrushVisibilityHost,
  RendererSessionHost,
  RendererSessionSlot,
} from './renderer-host.js';
import { createScreenFade, type CoreScreenFade } from '../dom/screen-fade.js';
import { createGameTextOverlay, type CoreGameTextOverlay } from '../dom/game-text-overlay.js';
import type {
  AttackResult,
  FrameOverlay,
  ViewHit,
  ViewRay,
  WeaponControllerLike,
} from '../gameplay/weapons/weapon-types.js';
import { RuntimeTeleport } from '../gameplay/movement/runtime-teleport.js';

const DEG2RAD = Math.PI / 180;

/** 相机插值样本（眼位 + 物理 yaw/pitch，单位度）。 */
export interface CameraState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  eyeHeight: number;
}

/** `buildPredictionWorld` 的入参：地图世界数据。 */
export interface RendererWorldData {
  /** WSBW 二进制块；两块同时存在时优先，缺省回退 JSON。 */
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
  debug_line_trace?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): ArrayLike<number>;
  set_spawn_points(json: string): void;
  state(): unknown;
  set_max_horizontal_speed(limit: number): void;
  respawn(): void;
  teleport_to_spawn(index: number): void;
  /** 运行时传送（phys 包的新导出）；旧存根或测试 stubs 可省略。 */
  /** `entry` 为触发实体下标；旧载荷不带入口时用 0。 */
  teleport_from_trigger?(x: number, y: number, z: number, yaw: number, relative: boolean, entry: number): boolean;
  teleport_to?(x: number, y: number, z: number, yaw: number): void;
  set_death_y(y: number): void;
  set_hull(halfWidth: number, standHeight: number, duckHeight: number): void;
  set_noclip(active: boolean): void;
  set_velocity?(vx: number, vy: number, vz: number): void;
  set_params(json: string): void;
  set_state(
    x: number, y: number, z: number,
    yaw: number, pitch: number,
    vx: number, vy: number, vz: number,
    onGround: boolean,
  ): void;
}

/** 完整物理状态快照（存点/读点共用）。 */
export interface PlayerFullState {
  x: number; y: number; z: number;
  yaw: number; pitch: number;
  vx: number; vy: number; vz: number;
  onGround: boolean;
}

/** `setupGameplayHost` 的回调与可选扩展钩子（game 用来转发 RenderWorker 指令，debug 无额外转发）。 */
export interface GameplayHostOptions {
  initialUserSpeedCap: number;
  onEntityEvent?: (event: EntityEvent) => void;
  onChatMessage?: (text: string) => void;
  onMapPhysicsParam?: (name: string, value: number | boolean) => void;
  onRenderEntityCmd?: (cmd: RenderEntityCmd) => void;
  teleportJson?: string;
  mapName?: string;
  onZonesLoaded?: (layout: MapZoneLayout) => void;
  onActiveZonesChange?: (activeZones: readonly MapZone[]) => void;
  /** 首次加载的实体图语义；回合重开沿用 roundRestart=true。 */
  loadType?: MapLoadType;
  multiplayer?: boolean;
  roundRestart?: boolean;
  /** 可选 VScript 运行时；核心只注入，不装配具体 adapter。 */
  vscriptRuntime?: VScriptRuntimeLike | null;
  onPlayerHealthChange?: (health: number, alive: boolean) => void;
  onPlayerTeamChange?: (team: number) => void;
  onRoundStateChange?: (state: RoundState) => void;
  onRoundReset?: () => void;
  /** 运行期 worldtext 更新；默认已写入 RenderSession，再由该钩子转发到 Worker/宿主。 */
  onWorldTextChange?: (entity: number, update: WorldTextUpdate) => void;
  /** 运行期 thruster 状态；视觉侧方法或宿主钩子由上层接入。 */
  onThrusterChange?: (entity: number, state: ThrusterState) => void;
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

/** debug/game `RendererMain` 的公共基座。 */
export abstract class RendererMainBase<P extends PredictionPhysApi & PhysWorldBuilder & { free(): void }> {
  /** 累计鼠标增量（`feedInput` 累加，每个物理步后清零）。 */
  protected pendingDx = 0;
  protected pendingDy = 0;
  /** 待喂按键掩码（`feedInput` 直接覆盖）。 */
  protected pendingKeys = 0;

  /** 视觉视角（度）：由 `stepVisual` 在每个计算步消费 `viewDx/viewDy` 后累加，与输入事件回调、64tick 物理都解耦；`updateCamera` 直接用它摆相机。 */
  protected viewYaw = 0;
  protected viewPitch = 0;
  /** 待视觉线消费的鼠标增量：`feedInput` 只入队，不直接改相机/视角。 */
  protected viewDx = 0;
  protected viewDy = 0;
  /** 视觉视角是否已从第一份物理 state 初始化（初始化前 stepVisual 只清队列）。 */
  protected viewInitialized = false;

  /** 相机位姿槽位池（3 个预分配对象）：每个物理步轮转复写，避免 64Hz 每步新建 `CameraState`。任一时刻最多只有当前/上一份两个槽位被引用，第三槽可安全复用。 */
  protected readonly cameraSlots: CameraState[] = [
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, eyeHeight: 64 },
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, eyeHeight: 64 },
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, eyeHeight: 64 },
  ];
  /** 上次写入相机控制器的位姿（角度为弧度）：位姿未变时跳过重复同步与 `needsRender`。 */
  protected readonly lastCamPose = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN };
  /** 与 `lastCamPose` 同拍插值出的眼高（HU），用于从相机眼位反算脚底高度而不引入蹲起阶跃。 */
  protected lastCamEyeHeight = 64;

  /** 三槽相机物理采样记录（供低刷/高刷位置插值与突变判定）。 */
  protected cameraPrev2: CameraState | null = null;
  protected cameraPrev: CameraState | null = null;
  protected cameraCur: CameraState | null = null;
  /** `cameraCur` 对应的墙钟毫秒（停摆判断使用）。 */
  protected cameraCurAtMs = 0;
  /** 计算时钟余量与物理累计余量共同决定眼位插值相位。 */
  protected simClock: SimClock | null = null;
  protected physicsAccumulator = 0;

  /** 计算/呈现循环频率上限（Hz）。 */
  protected computeRateCap = COMPUTE_CAP_DEFAULT;
  /** 默认跳高基线（HU），随面板 `jump_height` 实时更新并同步给 `EntityGameplay`。 */
  protected defaultJumpHeight = 52.5625;
  protected defaultAutobhop = true;
  protected defaultBhopSpeedClamp = false;
  protected defaultGravity = 800;
  private readonly baseSpeeds = { ...BASE_MOVE_SPEEDS };

  /** 移动刷子/旋转实体的三槽插值轨迹：与相机共用同一固定步长相位，适配 60Hz/144Hz/240Hz 等所有刷新率。 */
  private readonly brushOffsetTracks = new Map<number, {
    prev2: [number, number, number];
    prev: [number, number, number];
    cur: [number, number, number];
    pending: [number, number, number] | null;
    lastApplied: [number, number, number];
    active: boolean;
  }>();
  private readonly brushRotTracks = new Map<number, {
    prev2: [number, number, number];
    prev: [number, number, number];
    cur: [number, number, number];
    pending: [number, number, number] | null;
    lastApplied: [number, number, number];
    active: boolean;
  }>();
  private emitRenderEntityCmd: ((cmd: RenderEntityCmd) => void) | undefined;

  /** 共享渲染会话与动态实体显隐/位移控制器。 */
  protected session: RendererSessionSlot | null = null;
  protected brushVisibility: RendererBrushVisibilitySlot | null = null;

  /** 基座内部只通过最小宿主端口访问会话；完整程序中子类字段的静态类型仍是具体 RenderSession。 */
  private get hostSession(): RendererSessionHost | null {
    return this.session;
  }

  /** 基座内部只通过最小宿主端口访问刷子显隐控制器；完整程序中子类字段的静态类型仍是具体 BrushEntityVisibility。 */
  private get hostBrushVisibility(): RendererBrushVisibilityHost | null {
    return this.brushVisibility;
  }
  /** 共享实体 I/O 与玩法宿主。 */
  protected gameplay: EntityGameplay | null = null;
  /** 核心运行时功能（地图/玩家语义，不再依赖插件宿主）。 */
  private screenFade: CoreScreenFade | null = null;
  private gameTextOverlay: CoreGameTextOverlay | null = null;
  private runtimeTeleport: RuntimeTeleport | null = null;
  private weapons: WeaponControllerLike | null = null;
  protected stepWeapons(dt: number): void {
    this.weapons?.step(dt);
  }
  /** 回合状态变化回调（端入口接聊天提示等）。 */
  onRoundStateChange: ((state: RoundState) => void) | null = null;

  protected predPhys: P | null = null;
  private deathY: number | null = null;

  protected get predReady(): boolean { return this.predPhys !== null; }
  protected getPredictionPhys(): P | null { return this.predPhys; }

  /** 场景包围盒可能先于物理世界就绪。构建成功前不发布实例，失败时归还 WASM 内存。 */
  protected bindPredictionWorld(phys: P, world: RendererWorldData): void {
    try {
      if (this.predPhys) throw new Error('切换物理世界前须先释放旧场景');
      buildPhysWorldData(phys, world);
      if (this.deathY !== null) phys.set_death_y(this.deathY);
      this.predPhys = phys;
    } catch (error) {
      phys.free();
      throw error;
    }
  }

  protected releasePredictionWorld(): void {
    const phys = this.predPhys;
    this.predPhys = null;
    this.deathY = null;
    this.holdPoint = null;
    this.snapCamera();
    this.clearPendingInput();
    phys?.free();
  }

  /** 子类实现：按当前相机状态刷新渲染相机。 */
  protected abstract updateCamera(now: number): void;

  /** 子类实现：一次开火尝试（未就绪/玩家死亡时 `fired=false`）。 */
  protected abstract attackAttempt(damage: number, reach: number): AttackResult;
  /** 子类实现：当前第一人称相机视图基；无相机返回 null。 */
  protected abstract getViewRay(): ViewRay | null;
  /** 弹着点与物理世界共用线段检测，避免开枪时遍历所有模型和调试碰撞面。 */
  raycastView(maxDistance = 4096): ViewHit | null {
    const phys = this.getPredictionPhys();
    const ray = this.getViewRay();
    if (!phys?.debug_line_trace || !ray || !Number.isFinite(maxDistance) || maxDistance <= 0) return null;
    const { origin: o, forward: d } = ray;
    const r = phys.debug_line_trace(o[0], o[1], o[2],
      o[0] + d[0] * maxDistance, o[1] + d[1] * maxDistance, o[2] + d[2] * maxDistance);
    if (!(r[0] >= 0 && r[0] < 1)) return null;
    const distance = r[0] * maxDistance;
    return { distance, point: [o[0] + d[0] * distance, o[1] + d[1] * distance, o[2] + d[2] * distance],
      normal: [r[1], r[2], r[3]] };
  }
  /** 子类实现：注册/注销主场景渲染后的第一人称叠加回调。 */
  protected abstract setFrameOverlay(overlay: FrameOverlay | null): void;
  /** 仅启用武器调试的端覆写返回控制器；未开放武器的端（如 game）默认返回 null，不打包武器逻辑与枪模。 */
  protected createWeaponController(): WeaponControllerLike | null {
    return null;
  }

  protected holdPoint: Omit<PlayerFullState, 'vx' | 'vy' | 'vz'> | null = null;

  setHoldPoint(point: PlayerFullState | null): void {
    this.holdPoint = point;
    if (point) this.loadSavepoint({ ...point, vx: 0, vy: 0, vz: 0 });
  }

  /** 返回 true 时通知呈现循环重新采样本步状态。 */
  protected applyPracticeHold(): boolean {
    const h = this.holdPoint;
    if (!h) return false;
    this.getPredictionPhys()?.set_state(h.x, h.y, h.z, h.yaw, h.pitch, 0, 0, 0, h.onGround);
    return true;
  }

  protected isPoseHeld(): boolean {
    return this.holdPoint !== null;
  }

  /** 取一个当前未被 `cameraCur` / `cameraPrev` 引用的位姿槽位（原地复写，零分配）。 3 槽里最多 2 个被引用，必有可用槽；若引用关系异常则回落到 0 号槽。 */
  protected takeCameraSlot(): CameraState {
    const cur = this.cameraCur;
    const prev = this.cameraPrev;
    for (let i = 0; i < this.cameraSlots.length; i++) {
      const slot = this.cameraSlots[i];
      if (slot !== cur && slot !== prev) return slot;
    }
    return this.cameraSlots[0];
  }

  /** 位置突变（传送/重生）或长时间停摆后不做插值，避免相机穿过地图。 */
  protected shouldSnapCamera(prev: CameraState, next: CameraState, now: number): boolean {
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const dz = next.z - prev.z;
    if (dx * dx + dy * dy + dz * dz > 256 * 256) return true;
    return now - this.cameraCurAtMs > 200;
  }

  /** 轮转物理眼位记录。正常步进保留视觉线的最新朝向，避免被较旧的物理角度覆盖。 */
  protected recordCameraSample(st: PredictionPhysState, now: number, forceSnap = false): void {
    const next = this.takeCameraSlot();
    next.x = st.posX;
    next.y = st.posY + st.eyeHeight;
    next.z = st.posZ;
    next.yaw = st.yaw;
    next.pitch = st.pitch;
    next.eyeHeight = st.eyeHeight;
    const prev = this.cameraCur;
    const snap = forceSnap || !prev || !this.viewInitialized || this.shouldSnapCamera(prev, next, now);
    this.cameraPrev2 = snap ? next : (this.cameraPrev ?? prev);
    this.cameraPrev = snap ? next : prev;
    this.cameraCur = next;
    this.cameraCurAtMs = now;
    this.commitBrushInterpStep(snap);
    if (snap || this.isPoseHeld()) {
      this.viewYaw = next.yaw;
      this.viewPitch = next.pitch;
      this.viewInitialized = true;
    }
  }

  /** 每次固定物理步结束时轮转移动刷子的三槽样本，静止超过两拍自动退出插值循环。 */
  private commitBrushInterpStep(snap: boolean): void {
    for (const [entity, track] of this.brushOffsetTracks) {
      if (!track.active && !track.pending) continue;
      const next = track.pending ?? track.cur;
      track.pending = null;
      const dx = next[0] - track.cur[0];
      const dy = next[1] - track.cur[1];
      const dz = next[2] - track.cur[2];
      const jumpSnap = snap || (dx * dx + dy * dy + dz * dz > 256 * 256);
      if (jumpSnap) {
        track.prev2 = [next[0], next[1], next[2]];
        track.prev = [next[0], next[1], next[2]];
        track.cur = [next[0], next[1], next[2]];
      } else {
        track.prev2 = track.prev;
        track.prev = track.cur;
        track.cur = [next[0], next[1], next[2]];
      }
      const still = track.prev2[0] === track.prev[0] && track.prev2[1] === track.prev[1] && track.prev2[2] === track.prev[2]
        && track.prev[0] === track.cur[0] && track.prev[1] === track.cur[1] && track.prev[2] === track.cur[2];
      if (still) {
        track.active = false;
        this.pushBrushOffsetToRender(entity, track.cur, track.lastApplied);
      } else {
        track.active = true;
      }
    }
    for (const [entity, track] of this.brushRotTracks) {
      if (!track.active && !track.pending) continue;
      const next = track.pending ?? track.cur;
      track.pending = null;
      if (snap) {
        track.prev2 = [next[0], next[1], next[2]];
        track.prev = [next[0], next[1], next[2]];
        track.cur = [next[0], next[1], next[2]];
      } else {
        track.prev2 = track.prev;
        track.prev = track.cur;
        track.cur = [next[0], next[1], next[2]];
      }
      const still = track.prev2[0] === track.prev[0] && track.prev2[1] === track.prev[1] && track.prev2[2] === track.prev[2]
        && track.prev[0] === track.cur[0] && track.prev[1] === track.cur[1] && track.prev[2] === track.cur[2];
      if (still) {
        track.active = false;
        this.pushBrushRotToRender(entity, track.cur, track.lastApplied);
      } else {
        track.active = true;
      }
    }
  }

  private pushBrushOffsetToRender(entity: number, offset: [number, number, number], last: [number, number, number]): boolean {
    if (last[0] === offset[0] && last[1] === offset[1] && last[2] === offset[2]) return false;
    last[0] = offset[0];
    last[1] = offset[1];
    last[2] = offset[2];
    this.hostBrushVisibility?.setEntityOffset(entity, offset);
    this.hostSession?.setEntityOffset(entity, offset);
    this.emitRenderEntityCmd?.({ kind: 'brush-offset', entity, offset: [offset[0], offset[1], offset[2]] });
    return true;
  }

  private pushBrushRotToRender(entity: number, angles: [number, number, number], last: [number, number, number]): boolean {
    if (last[0] === angles[0] && last[1] === angles[1] && last[2] === angles[2]) return false;
    last[0] = angles[0];
    last[1] = angles[1];
    last[2] = angles[2];
    this.hostBrushVisibility?.setEntityRotation(entity, angles);
    this.hostSession?.setEntityRotation(entity, angles);
    this.emitRenderEntityCmd?.({ kind: 'brush-rotation', entity, angles: [angles[0], angles[1], angles[2]] });
    return true;
  }

  /** 按与相机完全一致的插值相位刷新所有活跃移动/旋转刷子，消除跨刷新率拍频抖动。 */
  private interpolateBrushTransforms(signed: number): boolean {
    let changed = false;
    const alpha = signed < 0 ? 1 + signed : signed;
    for (const [entity, track] of this.brushOffsetTracks) {
      if (!track.active) continue;
      const from = signed < 0 ? track.prev2 : track.prev;
      const to = signed < 0 ? track.prev : track.cur;
      const ox = alpha === 1 ? to[0] : from[0] + (to[0] - from[0]) * alpha;
      const oy = alpha === 1 ? to[1] : from[1] + (to[1] - from[1]) * alpha;
      const oz = alpha === 1 ? to[2] : from[2] + (to[2] - from[2]) * alpha;
      if (this.pushBrushOffsetToRender(entity, [ox, oy, oz], track.lastApplied)) changed = true;
    }
    for (const [entity, track] of this.brushRotTracks) {
      if (!track.active) continue;
      const from = signed < 0 ? track.prev2 : track.prev;
      const to = signed < 0 ? track.prev : track.cur;
      if (this.pushBrushRotToRender(entity, interpolateBrushEuler(from, to, alpha), track.lastApplied)) changed = true;
    }
    return changed;
  }

  /** 仅对位置插值。相位早于上一步时回溯一个区间，转向始终用最新视觉角度；同时以同相位插值移动刷子。 */
  protected sampleCameraPose(tickHz: number, overshootSec: number): boolean {
    const cur = this.cameraCur;
    if (!cur) return false;
    const prev = this.cameraPrev;
    let x = cur.x, y = cur.y, z = cur.z;
    let eyeHeight = cur.eyeHeight;
    let brushesChanged = false;
    if (prev && this.simClock?.running) {
      const step = 1 / tickHz;
      const phase = this.physicsAccumulator + this.simClock.pendingMs / 1000 - overshootSec;
      if (Number.isFinite(phase)) {
        const signed = computeCameraPhaseAlpha(phase, step);
        const from = signed < 0 ? (this.cameraPrev2 ?? prev) : prev;
        const to = signed < 0 ? prev : cur;
        const alpha = signed < 0 ? 1 + signed : signed;
        x = alpha === 1 ? to.x : from.x + (to.x - from.x) * alpha;
        y = alpha === 1 ? to.y : from.y + (to.y - from.y) * alpha;
        z = alpha === 1 ? to.z : from.z + (to.z - from.z) * alpha;
        eyeHeight = alpha === 1 ? to.eyeHeight : from.eyeHeight + (to.eyeHeight - from.eyeHeight) * alpha;
        brushesChanged = this.interpolateBrushTransforms(signed);
      }
    }
    this.lastCamEyeHeight = eyeHeight;
    const yaw = (this.viewInitialized ? this.viewYaw : cur.yaw) * DEG2RAD;
    const pitch = (this.viewInitialized ? this.viewPitch : cur.pitch) * DEG2RAD;
    const last = this.lastCamPose;
    const camChanged = last.x !== x || last.y !== y || last.z !== z || last.yaw !== yaw || last.pitch !== pitch;
    if (!camChanged && !brushesChanged) return false;
    last.x = x;
    last.y = y;
    last.z = z;
    last.yaw = yaw;
    last.pitch = pitch;
    return true;
  }

  /** 把相机立刻贴齐当前物理位置与视角（传送/重生/回退等突变后调用）。 */
  protected snapCamera(): void {
    this.viewDx = 0;
    this.viewDy = 0;
    this.physicsAccumulator = 0;
    const phys = this.getPredictionPhys();
    if (phys && !this.isPoseHeld()) {
      const now = performance.now();
      this.recordCameraSample(phys.state() as PredictionPhysState, now, true);
      this.updateCamera(now);
      return;
    }
    this.cameraPrev2 = null;
    this.cameraPrev = null;
    this.cameraCur = null;
    this.viewInitialized = false;
  }

  /** 清空待喂输入（Pointer Lock 退锁/重锁时调用，防残留输入污染），并将视觉视角重新对齐到权威物理。 */
  clearPendingInput(): void {
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.viewDx = 0;
    this.viewDy = 0;
    if (this.viewInitialized && !this.isPoseHeld()) {
      const st = this.getPredictionPhys()?.state() as { yaw?: number; pitch?: number } | undefined;
      const yaw = typeof st?.yaw === 'number' && Number.isFinite(st.yaw) ? st.yaw : this.cameraCur?.yaw;
      const pitch = typeof st?.pitch === 'number' && Number.isFinite(st.pitch) ? st.pitch : this.cameraCur?.pitch;
      if (typeof yaw === 'number' && Number.isFinite(yaw)) this.viewYaw = yaw;
      if (typeof pitch === 'number' && Number.isFinite(pitch)) this.viewPitch = pitch;
    }
  }

  /** 设置计算循环频率上限（Hz，钳到 `[COMPUTE_CAP_MIN, COMPUTE_CAP_MAX]`）。 */
  setComputeRateCap(hz: number): void {
    if (!Number.isFinite(hz)) return;
    this.computeRateCap = Math.min(COMPUTE_CAP_MAX, Math.max(COMPUTE_CAP_MIN, Math.round(hz)));
  }

  /** 设置出生点列表（[[x,y,z,yaw], ...]，spawn 下拉切换用）。 */
  setSpawnPoints(list: Array<[number, number, number, number]>): void {
    try {
      this.getPredictionPhys()?.set_spawn_points(JSON.stringify(list));
    } catch (err) {
      console.error('[renderer] set_spawn_points 失败:', err);
    }
  }

  /** 用户横向限速（HU/s，0 = 关闭）：由共享 `EntityGameplay` 与地图 `sv_maxvelocity` 取小后下发。 */
  setHorizontalSpeedCap(cap: number): void {
    if (!Number.isFinite(cap)) return;
    this.gameplay?.setUserSpeedCap(cap);
  }

  /** 回到当前出生点并贴齐相机。 */
  respawn(): void {
    this.getPredictionPhys()?.respawn();
    this.snapCamera();
  }

  /** 传送到指定出生点索引并贴齐相机。 */
  teleportToSpawn(index: number): void {
    this.getPredictionPhys()?.teleport_to_spawn(index);
    this.snapCamera();
  }

  /** 设置掉落死亡 Y 阈值。 */
  setDeathY(y: number): void {
    this.deathY = y;
    this.getPredictionPhys()?.set_death_y(y);
  }

  /** 碰撞箱体型同步到物理实例。 */
  setPredictionHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    this.getPredictionPhys()?.set_hull(halfWidth, standHeight, duckHeight);
  }

  /** noclip 开关同步到物理实例并清空待喂输入；飞行速度由 Rust noclip_step 实时写入，关闭时保留飞行惯性。 */
  setPredictionNoclip(active: boolean): void {
    try {
      this.getPredictionPhys()?.set_noclip(active);
    } catch (err) {
      console.error('[renderer] set_noclip 失败:', err);
    }
    this.clearPendingInput();
  }

  /** 物理参数同步到物理实例，并把反算的 `jump_height` 同步给共享实体宿主。 */
  setPredictionParams(params: Record<string, unknown>): void {
    try {
      this.getPredictionPhys()?.set_params(JSON.stringify(this.gameplay?.withMovementScales(params) ?? params));
    } catch (err) {
      console.error('[renderer] set_params 失败:', err);
      return;
    }
    for (const key of Object.keys(this.baseSpeeds) as (keyof typeof BASE_MOVE_SPEEDS)[]) {
      const value = params[key];
      if (typeof value === 'number' && Number.isFinite(value)) this.baseSpeeds[key] = value;
    }
    const jumpHeight = params.jump_height;
    if (typeof jumpHeight === 'number' && Number.isFinite(jumpHeight) && jumpHeight > 0) {
      this.defaultJumpHeight = jumpHeight;
      this.gameplay?.setDefaultJumpHeight(jumpHeight);
    }
    if (typeof params.autobhop === 'boolean') {
      this.defaultAutobhop = params.autobhop;
      this.gameplay?.setDefaultAutobhop(params.autobhop);
    }
    if (typeof params.bhop_speed_clamp === 'boolean') {
      this.defaultBhopSpeedClamp = params.bhop_speed_clamp;
      this.gameplay?.setDefaultBhopSpeedClamp(params.bhop_speed_clamp);
    }
    if (typeof params.gravity === 'number' && Number.isFinite(params.gravity)) {
      this.defaultGravity = params.gravity;
      this.gameplay?.setBaseGravity(params.gravity);
    }
  }

  /** 当前实体系统统计（诊断/HUD 用）。 */
  entityStats(): EntitySystemStats | null {
    return this.gameplay?.entityStats() ?? null;
  }

  /** 当前光照模式（面板回填与诊断用；读共享会话）。 */
  getLightingMode(): LightingMode {
    return this.hostSession?.getLightingMode() ?? 'baked';
  }

  onPlayerDeath?: () => void;
  beforeEntityLoad?: (system: EntitySystem) => void;
  get scenarioSystem() { return this.gameplay?.system ?? null; }

  private seeking = false;
  advanceScenario(seconds: number): void {
    if (!this.gameplay || seconds <= 0 || seconds > 300) return;
    this.seeking = true;
    try { advanceWait(this.gameplay, seconds); } finally { this.seeking = false; }
  }

  startScenario(scene: Scene): void {
    if (!this.gameplay || !this.getPredictionPhys()) throw new Error('请先加载玩法地图');
    this.seeking = !!scene.leadIn;
    try {
      enterScene(this.gameplay, scene, () => {
        this.setHoldPoint(null);
        this.setPredictionNoclip(false);
        const [x, y, z] = scene.spawn;
        this.loadSavepoint({ x, y, z, yaw: scene.yaw, pitch: scene.pitch, vx: 0, vy: 0, vz: 0, onGround: false });
      });
    } finally { this.seeking = false; }
  }

  /** 读完整物理状态（位置/朝向/速度/着地），存点采样用；物理未建时返回全零。 */
  getFullState(): PlayerFullState {
    const phys = this.getPredictionPhys();
    if (!phys) return { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, vx: 0, vy: 0, vz: 0, onGround: false };
    const st = phys.state() as {
      posX: number; posY: number; posZ: number;
      yaw: number; pitch: number;
      velX: number; velY: number; velZ: number;
      onGround: boolean;
    };
    return {
      x: st.posX, y: st.posY, z: st.posZ,
      yaw: st.yaw, pitch: st.pitch,
      vx: st.velX, vy: st.velY, vz: st.velZ,
      onGround: st.onGround,
    };
  }

  /** 读点：把存点全状态写进主线程物理，随后贴齐相机并清待喂输入。 */
  loadSavepoint(sp: PlayerFullState): void {
    this.getPredictionPhys()?.set_state(sp.x, sp.y, sp.z, sp.yaw, sp.pitch, sp.vx, sp.vy, sp.vz, sp.onGround);
    this.snapCamera();
    this.clearPendingInput();
  }

  /** 当前物理速度（HUD/计时挑战采样用）。 */
  getCurrentVel(): { x: number; y: number; z: number } {
    const phys = this.getPredictionPhys();
    if (!phys) return { x: 0, y: 0, z: 0 };
    const st = phys.state() as { velX: number; velY: number; velZ: number };
    return { x: st.velX, y: st.velY, z: st.velZ };
  }

  /** 已装备枪械时左键归核心武器控制器，端入口不再触发默认徒手攻击。 */
  canUsePrimaryAttack(): boolean {
    return this.weapons?.canUsePrimaryAttack() ?? false;
  }

  /** 当前武器控制器（仅 debug 完整模式非空，供调试面板读取与操作）。 */
  getWeaponController(): WeaponControllerLike | null {
    return this.weapons;
  }

  /** 当前武器状态行（诊断/测试用）。 */
  weaponStatusText(): string {
    return this.weapons?.statusText() ?? '';
  }

  /** 调试端面板按钮领取测试枪。 */
  grantDebugWeapon(): boolean {
    return this.weapons?.grantDebugWeapon() ?? false;
  }

  /** 面板按钮触发主动换弹。 */
  reloadWeapon(): boolean {
    return this.weapons?.reloadWeapon() ?? false;
  }

  /** 释放核心运行时功能（两端换图/卸载时由子类调用）。 */
  protected disposeCoreFeatures(): void {
    this.weapons?.dispose();
    this.weapons = null;
    this.runtimeTeleport?.dispose();
    this.runtimeTeleport = null;
    this.screenFade?.dispose();
    this.screenFade = null;
    this.gameTextOverlay?.dispose();
    this.gameTextOverlay = null;
  }

  /** 装配共享 `EntityGameplay` 宿主（debug/game 同构的 6 条实体→渲染同步通道）。 */
  protected setupGameplayHost(entityIoJson: string | undefined, opts: GameplayHostOptions): void {
    this.gameplay?.dispose();
    this.disposeCoreFeatures();
    this.screenFade = createScreenFade();
    this.screenFade.onMapLoad();
    this.gameTextOverlay = createGameTextOverlay();
    this.gameTextOverlay.onMapLoad();
    this.runtimeTeleport = new RuntimeTeleport({
      applyPose: ({ command, pos, yawDeg, pitchDeg, velocity }) => {
        const phys = this.getPredictionPhys();
        if (!phys) return;
        const st = this.getFullState();
        // SetAngles 的实体原点可能仍是触碰检测用的步前位置。
        const [x, y, z] = command === 'angles' ? [st.x, st.y, st.z] : pos;
        const [vx, vy, vz] = velocity ?? [st.vx, st.vy, st.vz];
        phys.set_state(x, y, z, yawDeg ?? st.yaw, pitchDeg ?? st.pitch, vx, vy, vz,
          st.onGround && y === st.y && (!velocity || vy <= 0));
        this.gameplay?.invalidatePlayerState();
        this.snapCamera();
        this.clearPendingInput();
      },
      getPlayerState: () => {
        const st = this.getPredictionPhys()?.state() as
          | { posX?: number; posY?: number; posZ?: number }
          | undefined;
        if (!st || typeof st.posX !== 'number' || typeof st.posY !== 'number' || typeof st.posZ !== 'number') {
          return null;
        }
        return { posX: st.posX, posY: st.posY, posZ: st.posZ };
      },
      applyTrigger: (pos, yawDeg, relative, entry) => {
        const phys = this.getPredictionPhys();
        if (!phys) return false;
        const yaw = yawDeg ?? (phys.state() as { yaw?: number }).yaw ?? 0;
        if (phys.teleport_from_trigger) {
          if (!phys.teleport_from_trigger(...pos, yaw, relative, entry ?? 0)) return false;
        } else if (phys.teleport_to) {
          phys.teleport_to(...pos, yaw);
        } else return false;
        this.gameplay?.notifyTeleport();
        this.snapCamera();
        this.clearPendingInput();
        return true;
      },
      teleport: (pos, yawDeg) => {
        const phys = this.getPredictionPhys();
        if (!phys?.teleport_to) return;
        const curYaw = (phys.state() as { yaw?: number } | undefined)?.yaw;
        phys.teleport_to(pos[0], pos[1], pos[2], yawDeg ?? curYaw ?? 0);
        this.gameplay?.invalidatePlayerState();
        this.snapCamera();
        this.clearPendingInput();
      },
      log: (message) => console.info(`[runtime-teleport] ${message}`),
    });
    this.runtimeTeleport.onMapLoad();
    this.weapons = this.createWeaponController();
    this.weapons?.onMapLoad();
    this.hostBrushVisibility?.setCloneObserver((entityIndex, group) => {
      this.hostSession?.registerDynamicEntityGroup(entityIndex, group);
    });
    const emitCmd = opts.onRenderEntityCmd;
    this.emitRenderEntityCmd = emitCmd;
    this.brushOffsetTracks.clear();
    this.brushRotTracks.clear();
    this.gameplay = new EntityGameplay({
      beforeEntityLoad: system => this.beforeEntityLoad?.(system),
      baseSpeeds: this.baseSpeeds,
      getPlayerState: () =>
        ((this.getPredictionPhys()?.state() as RawPlayerState | undefined) ?? { posX: 0, posY: 0, posZ: 0 }),
      // EntityGameplay 期望完整 PhysWorld；此处按结构透传，物理侧实为 PhysWorld 实例。
      getPhys: () => this.getPredictionPhys() as unknown as Parameters<typeof EntityGameplay.prototype.load> extends never ? never : any,
      defaultJumpHeight: this.defaultJumpHeight,
      defaultAutobhop: this.defaultAutobhop,
      defaultBhopSpeedClamp: this.defaultBhopSpeedClamp,
      initialUserSpeedCap: opts.initialUserSpeedCap,
      onEntityEvent: (event) => {
        if (event.kind === 'beam-width' || event.kind === 'smoke-size' || event.kind === 'smoke-opacity') {
          const size = Number(event.detail);
          this.hostSession?.setEffectSize(event.kind, event.entityIndex, size);
          emitCmd?.({ kind: event.kind, entity: event.entityIndex, size });
        }
        this.screenFade?.onEvent(event);
        this.gameTextOverlay?.onEvent(event);
        this.runtimeTeleport?.onEntityEvent(event);
        this.weapons?.onEntityEvent(event);
        opts.onEntityEvent?.(event);
      },
      onChatMessage: text => { if (!this.seeking) opts.onChatMessage?.(text); },
      onMapPhysicsParam: opts.onMapPhysicsParam,
      onZonesLoaded: opts.onZonesLoaded,
      onActiveZonesChange: opts.onActiveZonesChange,
      loadType: opts.loadType,
      multiplayer: opts.multiplayer,
      roundRestart: opts.roundRestart,
      vscriptRuntime: opts.vscriptRuntime,
      onPlayerHealthChange: (health, alive) => {
        opts.onPlayerHealthChange?.(health, alive);
        if (!alive) this.onPlayerDeath?.();
      },
      onPlayerTeamChange: opts.onPlayerTeamChange,
      onRoundStateChange: (state) => {
        opts.onRoundStateChange?.(state);
        this.onRoundStateChange?.(state);
      },
      onRoundTransition: (kind, info) => {
        opts.onRoundReset?.();
        this.runtimeTeleport?.onMapLoad();
        // 新回合会复用实体编号，首个位姿必须直达主线程和 Worker，不能与旧样本插值。
        this.brushOffsetTracks.clear();
        this.brushRotTracks.clear();
        this.weapons?.onRoundTransition?.(kind, info.playerAlive);
        this.screenFade?.onMapLoad();
        this.gameTextOverlay?.onMapLoad();
        this.hostSession?.resetRoundVisualState();
        emitCmd?.({ kind: 'round-reset' });
      },
      onWorldTextChange: (entity, update) => {
        this.hostSession?.setWorldText(entity, update);
        emitCmd?.({ kind: 'worldtext', entity, update });
        opts.onWorldTextChange?.(entity, update);
      },
      onThrusterChange: (entity, state) => {
        this.hostSession?.setThruster?.(entity, state);
        opts.onThrusterChange?.(entity, state);
      },
      onColorCorrectionChange: (change) => {
        this.hostSession?.applyColorCorrectionChange(change);
        emitCmd?.({ kind: 'color-correction', change });
      },
      onTonemapChange: (change) => {
        this.hostSession?.applyTonemapChange(change);
        emitCmd?.({ kind: 'tonemap', change });
      },
      onBrushOffsetChange: (entity, offset) => {
        const copy: [number, number, number] = [offset[0], offset[1], offset[2]];
        if (!this.simClock?.running || this.isPoseHeld()) {
          this.brushOffsetTracks.delete(entity);
          this.hostBrushVisibility?.setEntityOffset(entity, copy);
          this.hostSession?.setEntityOffset(entity, copy);
          emitCmd?.({ kind: 'brush-offset', entity, offset: [copy[0], copy[1], copy[2]] });
          return;
        }
        let track = this.brushOffsetTracks.get(entity);
        if (!track) {
          track = {
            prev2: [copy[0], copy[1], copy[2]],
            prev: [copy[0], copy[1], copy[2]],
            cur: [copy[0], copy[1], copy[2]],
            pending: null,
            lastApplied: [NaN, NaN, NaN],
            active: false,
          };
          this.brushOffsetTracks.set(entity, track);
          this.pushBrushOffsetToRender(entity, copy, track.lastApplied);
          return;
        }
        track.pending = copy;
      },
      onBrushRotationChange: (entity, angles) => {
        const copy: [number, number, number] = [angles[0], angles[1], angles[2]];
        if (!this.simClock?.running || this.isPoseHeld()) {
          this.brushRotTracks.delete(entity);
          this.hostBrushVisibility?.setEntityRotation(entity, copy);
          this.hostSession?.setEntityRotation(entity, copy);
          emitCmd?.({ kind: 'brush-rotation', entity, angles: [copy[0], copy[1], copy[2]] });
          return;
        }
        let track = this.brushRotTracks.get(entity);
        if (!track) {
          track = {
            prev2: [copy[0], copy[1], copy[2]],
            prev: [copy[0], copy[1], copy[2]],
            cur: [copy[0], copy[1], copy[2]],
            pending: null,
            lastApplied: [NaN, NaN, NaN],
            active: false,
          };
          this.brushRotTracks.set(entity, track);
          this.pushBrushRotToRender(entity, copy, track.lastApplied);
          return;
        }
        track.pending = copy;
      },
      onBrushVisibleChange: (entity, visible) => {
        this.hostBrushVisibility?.setEntityHidden(entity, !visible);
        emitCmd?.({ kind: 'brush-hidden', entity, hidden: !visible });
      },
      onBrushClone: (srcEntity, dstEntity, offset, rotation) => {
        const cloned = this.hostBrushVisibility?.cloneEntityGroup(srcEntity, dstEntity, offset, rotation);
        if (cloned) {
          this.hostSession?.registerDynamicEntityGroup(dstEntity, cloned);
        }
        const system = this.gameplay?.system;
        const copy = system?.getEntity(dstEntity);
        // Resolve after template name fixup so simultaneous shots track their own movers.
        const anchor = (key: string) => {
          const name = copy?.getRaw(key)?.trim();
          return copy?.get<number>('instance:' + key.toLowerCase())
            ?? (name ? system?.entList.findFirstByName(name)?.index ?? null : null);
        };
        const probeIndex = copy?.get<number>('instance:lightingorigin');
        const probe = probeIndex == null ? null : system?.getEntity(probeIndex);
        const lighting = probe?.classname === 'info_target'
          ? { entity: probe.index, origin: worldVec3(...probe.origin) } : undefined;
        const anchors = copy?.classname === 'env_beam'
          ? [anchor('LightningStart'), anchor('LightningEnd')] as const : undefined;
        // 源实体 origin = 克隆后 origin − 本次平移；旋转绕它进行（与模版 CreateInstance 等价）。
        const pivot: [number, number, number] | undefined = copy
          ? [copy.origin[0] - offset[0], copy.origin[1] - offset[1], copy.origin[2] - offset[2]]
          : undefined;
        this.hostSession?.cloneExtraEntity(srcEntity, dstEntity, offset, anchors, rotation, pivot, lighting);
        emitCmd?.({
          kind: 'brush-clone', anchors, lighting,
          srcEntity,
          dstEntity,
          offset: [offset[0], offset[1], offset[2]],
          rotation: rotation ? [rotation[0], rotation[1], rotation[2]] : undefined,
          pivot,
        });
      },
      onBrushRemove: (entity) => {
        this.brushOffsetTracks.delete(entity);
        this.brushRotTracks.delete(entity);
        this.hostBrushVisibility?.removeEntityGroup(entity);
        this.hostSession?.unregisterDynamicEntityGroup(entity);
        this.hostSession?.removeExtraEntity(entity);
        emitCmd?.({ kind: 'brush-remove', entity });
      },
      onSpriteVisibleChange: (entity, visible) => {
        this.hostSession?.setSpriteVisible(entity, visible);
        emitCmd?.({ kind: 'sprite-visible', entity, visible });
      },
      onBeamVisibleChange: (entity, visible) => {
        this.hostSession?.setBeamVisible(entity, visible);
        emitCmd?.({ kind: 'beam-visible', entity, visible });
      },
      onDynamicLightActiveChange: (entity, active) => {
        this.hostSession?.setDynamicLightActive(entity, active);
        emitCmd?.({ kind: 'dlight-active', entity, active });
      },
      onLightStyleChange: (style, pattern) => {
        this.hostSession?.setLightStyle(style, pattern);
        emitCmd?.({ kind: 'lightstyle', style, pattern });
      },
      onParticleActiveChange: (entity, active) => {
        this.hostSession?.setParticleActive(entity, active);
        emitCmd?.({ kind: 'particle-active', entity, active });
      },
      onSmokeActiveChange: (entity, active) => {
        this.hostSession?.setSmokeActive(entity, active);
        emitCmd?.({ kind: 'smoke-active', entity, active });
      },
      onScriptOverlayChange: (material) => {
        this.hostSession?.setScriptOverlay(material);
        emitCmd?.({ kind: 'script-overlay', material });
      },
    });
    this.gameplay.setBaseGravity(this.defaultGravity);
    this.gameplay.load(entityIoJson, opts.teleportJson, opts.mapName);
  }

  /** 主动切入下一回合（保留关卡计数器与跨关状态）。 */
  startNextRound(): boolean {
    return this.gameplay?.startNextRound() ?? false;
  }

  /** 复原当前关卡（回合号与跨关进度不变，仅复位本关动态场景与本关内拾取）。 */
  resetCurrentStage(): boolean {
    return this.gameplay?.resetCurrentStage() ?? false;
  }

  /** 原地重载地图（归零回合数，不重解析 BSP/GLB）。 */
  restartMap(): boolean {
    return this.gameplay?.restartMap() ?? false;
  }

  /** 手动操作回合计时（结束/跳过冻结/暂停/加减时间/改 cvar），返回操作是否生效。 */
  controlRound(action: (controller: RoundController) => boolean): boolean {
    return this.gameplay?.controlRound(action) ?? false;
  }

  /** 当前回合与关卡计数器只读快照（供 debug 回合面板展示）。 */
  getRoundSnapshot(): { state: RoundState; levelCounter: number | null } | null {
    if (!this.gameplay) return null;
    return {
      state: this.gameplay.roundState,
      levelCounter: this.gameplay.levelCounterValue(),
    };
  }

  /** 诊断用：导出当前存活实体清单（供 debug F12 控制台查询）。 */
  inspectEntities() {
    return this.gameplay?.inspectEntities() ?? [];
  }

  /** 诊断用：导出当前地图全部 `point_template` 蓝图及成员（仅 debug 控制台使用）。 */
  inspectTemplates() {
    return this.gameplay?.inspectTemplates() ?? [];
  }

  /** 诊断用：查询实体 I/O 触发链（仅 debug 控制台使用）。 */
  inspectIO(keyword: string) {
    return this.gameplay?.inspectIO(keyword) ?? [];
  }

  /** 诊断用：等价于 `ent_fire` 手动触发实体输入（仅 debug 控制台使用）。 */
  fireEntityInput(target: string, inputName: string, param = ''): number {
    return this.gameplay?.fireEntityInput(target, inputName, param) ?? 0;
  }

  /** 玩家当前阵营（2=T 僵尸，3=CT 人类）。 */
  getPlayerTeam(): number {
    return this.gameplay?.getPlayerTeam() ?? 3;
  }

  /** 手动切换玩家阵营（仅 debug 调试面板 / F12 使用）。 */
  setPlayerTeam(team: number): boolean {
    return this.gameplay?.setPlayerTeam(team) ?? false;
  }
}

/** 以 prev 为零点，最多回溯到 prev2，最远采样到已完成的 cur。 */
export function computeCameraPhaseAlpha(rawPhaseSec: number, stepSec: number): number {
  if (!Number.isFinite(rawPhaseSec) || !(stepSec > 0)) return 1;
  return Math.max(-1, Math.min(1, rawPhaseSec / stepSec));
}
