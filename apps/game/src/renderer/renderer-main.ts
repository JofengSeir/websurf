/**
 * `apps/game` 主线程渲染器：物理、相机、场景与光照都在本线程，Worker 只跑权威物理。
 *
 * 职责（按调用顺序）：
 * - `init`：建共享 `RenderSession`（renderer/scene/camera/光照/探针都在共享层）；
 * - `loadScene`：把 GLB/PVS/天空/雾/画质清单交给 `RenderSession.loadScene`，取回包围盒与
 *   `applied` 统计；
 * - `buildPredictionWorld`：用 `apps/game/pkg/websurf_wasm.js` 的 `PhysWorld` 建主线程物理世界；
 * - `tick`：每 rAF 一次 —— 输入写共享槽 → 消费权威帧 → 推进主线程物理 → 写渲染采样 →
 *   相机取物理状态 → `RenderSession.frame()`（可见性 + 近平面 + 天空/主世界 draw）。
 *
 * 关键不变量：
 * - 场景根（`userData.isBspModel`）由共享会话 `loadScene` 挂载、`disposeScene` 摘除；相机位姿
 *   只由 `tick` 从 `PhysWorld.state()` 写入（y = `posY + eyeHeight`）；
 * - 装配顺序（punctual 光源摘除 → lightmap → 合并 → 终扫 → 预编译）是共享
 *   `assembleScene` + `RenderSession` 的契约，本文件不得重写；
 * - 渲染采样与渲染状态读取同拍同源；采样流的失效世代由
 *   `src/ts-shared/auth/shared-state.ts` 的 `resetRenderSample` 独占维护，调用方不传世代。
 *
 * 消息与数据流：
 * - 上游：`apps/game/src/app.ts` 调 `init` / `loadScene` / `buildPredictionWorld` / `feedInput` /
 *   `start` 等，并注册 `onSceneLoaded` 与 `onSyncRenderState` 两个回调；
 * - 下行：`tick` 经 `shared.addInput` 把输入交给 Worker 权威帧；`onSyncRenderState` 由
 *   `apps/game/src/app.ts` 转成 `sync-render-state` 消息；权威碰撞事件 `phys-event` 由该文件转成
 *   `applyCollisionCorrection`；
 * - 与共享层的边界：本文件只按同签名调用 `ShmState` / `MsgState` 的 `addInput` /
 *   `readAuthoritative` / `writeRenderSample` / `resetRenderSample`（两者由
 *   `src/ts-shared/auth/shared-state.ts` 的 `createMainSharedState` 选择）；写出的渲染采样又被
 *   `apps/game/src/worker/main.ts` 读走，用于在渲染时钟上取点后发布权威位置。
 */

import * as THREE from 'three';
import { PhysWorld, mosaic_decode, initSync } from '../../pkg/websurf_wasm.js';
import { LOCKED_TICK_RATE, type RuntimeConfig } from '../config.js';
import type { SceneDataMessage } from '../worker/worker-types.js';
import { KEY_MASK, type ShmState, type MsgState } from '../../../../src/ts-shared/auth/shared-state.js';
import { AuthorityCalibrator } from '../../../../src/ts-shared/phys/authority-calibrator.js';
import { base64ToBytes } from '../../../../src/ts-shared/wasm/loader.js';
import { EYE_STAND } from '../../../../src/ts-shared/phys/constants.js';
import { reportInjectStatsOnce } from '../../../../src/renderer-shared/scene/inject-stats.js';
import type { LightingMode } from '../../../../src/renderer-shared/shader/lightmap-shader.js';
import { applyLightingPresentation, type RenderLightingPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { installPoseEntry, cameraPoseOf, feetFromCameraPose } from '../../../../src/renderer-shared/camera/pose-entry.js';
import { RenderSession } from '../../../../src/renderer-shared/scene/render-session.js';
import { readRenderPrefs, type RenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import {
  createRenderSabViews,
  readRenderTelemetry,
  RENDER_FLAG_HIDDEN,
  RENDER_FLAG_PRED_READY,
  RENDER_FLAG_RUNNING,
  RENDER_SAB_BYTES,
  writeRenderPose,
  type RenderEntityCmd,
  type RenderPrefsCmd,
  type RenderSabViews,
  type RenderTelemetryScratch,
  type RenderWorkerInMessage,
  type RenderWorkerOutMessage,
} from '../../../../src/renderer-shared/render/render-sab.js';
import { BrushEntityVisibility } from '../../../../src/renderer-shared/scene/brush-entity-visibility.js';
import type { EntitySystemStats } from '../../../../src/ts-shared/entity/entity-system.js';
import type { RawPlayerState } from '../../../../src/ts-shared/entity/host.js';
import { EntityGameplay } from '../../../../src/ts-shared/gameplay/entity-gameplay.js';
import {
  createPlayerPresentation,
  type PlayerPresentation,
} from '../../../../src/ts-shared/app/player-presentation.js';
import { createSimClock, type SimClock, type SimClockStats } from '../../../../src/ts-shared/app/sim-clock.js';
import {
  COMPUTE_CAP_DEFAULT,
  COMPUTE_CAP_MAX,
  COMPUTE_CAP_MIN,
} from '../../../../src/ts-shared/app/compute-cap.js';
import { M_YAW } from '../../../../src/ts-shared/input/input-layer.js';
import { Variant } from '../../../../src/ts-shared/entity/variant.js';
import type { EntityEvent } from '../../../../src/ts-shared/entity/types.js';

const DEG2RAD = Math.PI / 180;
/** 视觉俯仰钳制（度）：与 Rust `player::PITCH_CLAMP`（89）一致。 */
const VIEW_PITCH_CLAMP = 89;

/** 相机位姿快照（世界坐标眼位 + 角度，度）：固定步长物理每步记录一份，rAF 在两份之间插值。 */
interface CameraState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

/**
 * 渲染采样传输契约（两个实现见 `src/ts-shared/auth/shared-state.ts` 的 `ShmState` 与 `MsgState`，
 * 签名一致；本文件只按契约调用，由 typecheck 保证）：
 * ```ts
 * writeRenderSample(tMs, x, y, z, i0): void; // 本帧渲染时刻 + 渲染位置 + 采样序号
 * resetRenderSample(): void;                 // 失效世代 +1 并清样本槽（Worker 丢弃缓存）
 * ```
 * 载荷 = 4 个 f64（`tMs` / x / y / z）+ 采样序号与失效世代两个 i64 槽；写侧不加锁、不等对端，
 * 用 seqlock 序号把一个写入周期包成「偶数 → 奇数 → 偶数」。
 * 世代槽**不由本文件传入**：`resetRenderSample` 自增它、`writeRenderSample` 就地读它。
 */


/** 主线程渲染器（职责与数据流见文件头）；实例由 `apps/game/src/app.ts` 创建并驱动。 */
export class RendererMain {
  /** 三端唯一渲染会话（`init` 建）：renderer/scene/camera 与所有共享渲染步骤都在里面。 */
  private session: RenderSession | null = null;
  /** 会话字段的本地别名（物理/探针/回放既有读点；只读，不另建实例）。 */
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  /**
   * brush 实体（func_brush / func_wall_toggle / func_door 等）的合并几何可见性。
   * 与 `EntityGameplay` 的 `brushSolid` 镜像同源：事件与载图初态都会落到这里，
   * 否则 game 端只有物理变化、几何永远停在出生样式（#17 看得见却能穿、门开后不消失）。
   */
  private brushVisibility: BrushEntityVisibility | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  /** `usePressed` 的复用前向向量（每帧 +use 不分配新对象）。 */
  private readonly _useDir = new THREE.Vector3();
  /** 运行时配置（`init` 注入）：纹理画质、FOV 等端内配置。 */
  private config!: RuntimeConfig;

  /** rAF 句柄（`start` 写入、`stop` 取消）；0 = 当前没有在途回调。 */
  private rafId = 0;
  /** rAF 循环开关（`tick` 用它判断是否续帧）。 */
  private running = false;

  // ── 主线程唯一物理线 ───────────────────────────────────────
  /** 主线程物理实例（`buildPredictionWorld` 建、`disposeScene` 置空）：世界、碰撞、传送、
   *  死亡判定都在它内部，`tick` 每帧推进一次。 */
  private predPhys: PhysWorld | null = null;
  /** 主线程物理是否就绪（`tick` 的物理分支由它把关）。 */
  private predReady = false;
  /** 按住 C 读点时的冻结目标（非空即冻结中：`tick` 每帧把物理写回该位姿并把速度清零）。 */
  private holdPoint: {
    x: number; y: number; z: number;
    yaw: number; pitch: number;
    onGround: boolean;
  } | null = null;
  /** 待喂输入（`feedInput` 累加、`tick` 消费后把 dx/dy 清零）：dx/dy 为鼠标等效角度增量。 */
  private pendingDx = 0;
  private pendingDy = 0;
  /** 键位掩码（覆盖写：每次 `feedInput` 都替换，`tick` 消费后**不清**——按住状态要延续）。 */
  private pendingKeys = 0;
  private lastKnownOnLadder: boolean | undefined = undefined;
  private readonly _inputScratch = { keys: 0, dx: 0, dy: 0 };
  private readonly _planRun = { run: true };
  private readonly _planSkip = { run: false };
  /** 权威帧校准器（`src/ts-shared/phys/authority-calibrator.ts` 的 `AuthorityCalibrator`）：
   *  本类只做转发，并把读权威帧、取/写主线程物理、清待喂输入、`onSyncRenderState` 注入给它。 */
  private readonly calibrator: AuthorityCalibrator;
  /**
   * 主线程「预测呈现」同意循环（共享 `player-presentation`）：dt 时基、输入写共享槽、
   * 权威校准、推进预测物理、写渲染采样、摆相机、推进实体运行期——与 debug 共用同一份序列。
   * game 的特色只有两处 hooks：holdPoint 冻结分支与直接写 camera（无回放/单步/诊断）。
   */
  private presentation: PlayerPresentation | null = null;

  /**
   * 计算频率上限（Hz）：固定步长模拟时钟每秒泵多少次「计算步」，主线程两种权威模式都用它；
   * 它**不是**物理 tick 率——主线程单权威模式在每次计算步里按 `physics.tickRate` 的固定
   * 步长累积、只在攒够 1/tickRate 时推进一次 PhysWorld（见 `stepFixedSimulation`）。
   * 默认值来自共享常量 `COMPUTE_CAP_DEFAULT`（1000Hz，owner 2026-11-19 指定；最高 2000）；
   * 量程 48–2000，由 `setComputeRateCap` 改写。
   */
  private computeRateCap = COMPUTE_CAP_DEFAULT;

  // ── 视觉线（计算步频率）与物理线（physics.tickRate）分离 ─────────────
  /** 上一步物理的眼位（视觉线在上一份与当前份之间插值；传送/重生时置空强制贴齐）。 */
  private cameraPrev: CameraState | null = null;
  /** 最新一步物理的眼位（`applyCamera` 每个物理步写入）。 */
  private cameraCur: CameraState | null = null;
  /** `cameraCur` 对应的墙钟毫秒（插值分母使用有效物理频率）。 */
  private cameraCurAtMs = 0;
  /**
   * 视觉视角（度）：由 `stepVisual()` 在每个计算步消费 `viewDx/viewDy` 后累加，
   * 与输入事件回调、64tick 物理都解耦；`updateCamera` 直接用它摆相机，
   * 不等物理 tick（否则视角落后约 15.6ms）。
   * 物理 tick 的 `applyCamera` 会用权威 state 重新对齐（同一份输入已消费，正常无跳变）。
   */
  private viewYaw = 0;
  private viewPitch = 0;
  /** 待视觉线消费的鼠标增量：`feedInput` 只入队，不直接改相机/视角。 */
  private viewDx = 0;
  private viewDy = 0;
  /** 视觉视角是否已从第一份物理 state 初始化（初始化前 stepVisual 只清队列）。 */
  private viewInitialized = false;

  /**
   * 固定步长模拟时钟（共享 `sim-clock`）：把「计算」从 rAF 解耦——rAF 只负责渲染，
   * 时钟以 `1/computeRateCap` 泵计算步。主线程单权威模式在计算步内按 `physics.tickRate`
   * 做固定物理步进（通常 64tick）；worker 预测线则每个计算步推进一步预测物理。
   * game 没有回放/单步模式，正常游玩始终由时钟驱动；`holdPoint` 冻结在 hooks 的
   * `afterTick` 里完成。
   */
  private simClock: SimClock | null = null;

  /**
   * 主线程单权威物理的固定步长累加器（秒）：simClock 按 computeRateCap 泵，物理只在
   * 累计时间 ≥ 1/physics.tickRate 时步进，余量留到下一次，避免 1000Hz 计算改变 64tick 手感。
   */
  private physicsAccumulator = 0;

  // ── 渲染采样传输（Worker 按渲染时钟 τ 在本折线上取点后发布权威位置）──────
  // 契约见文件头（writeRenderSample / resetRenderSample）。
  /** 渲染采样序号（每写一次 +1；Worker 用它标注样本身份）。
   *  仅在 resetSampleStream()（失效世代 +1，索引空间重启）时归零。 */
  private renderSampleIndex = 0;
  /**
   * 渲染器侧的失效世代计数器：只在 `bumpSampleEpoch` 内自增，**本文件没有其它读取点**
   * （真正生效的是 `src/ts-shared/auth/shared-state.ts` 的 `resetRenderSample`，它自增共享槽
   * 里的世代，`writeRenderSample` 也不接收世代参数）。
   */
  private sampleEpoch = 0;
  /**
   * 待跑一次的注入生效性统计（`applyLightmap` 施加成功时置位、`tick` 在首帧
   * `renderer.render()` 之后消费一次）。
   *
   * 延后的原因：材质上的注入标记由 `src/renderer-shared/shader/lightmap-shader.ts` 的
   * `injectLightmapShader` 在 `onBeforeCompile` 里回填，而 `loadScene` 期间 three 还没编译材质，
   * 那时统计只会得到全 0。
   */
  private pendingInjectReport = false;
  /** 注入生效性统计是否已跑（幂等保护，跨地图由 `disposeScene` 复位）。 */
  private injectReported = false;

  // ── Source 实体运行期（共享宿主）────────────────────────────
  /**
   * 实体副作用宿主（`src/ts-shared/gameplay/entity-gameplay.ts`）：装配 `EntitySystem`、
   * 把实体 I/O 落到渲染物理线并转发给权威 Worker、维护跳跃增幅区与玩家名门控。
   *
   * 过去 game 端只把事件转给从未赋值的 `onEntityEvent`，accelerator/跳高/限速/传送门控
   * 全都不生效（三端不同步的直接原因）。现在与 debug 共用同一份实现。
   */
  private gameplay: EntityGameplay | null = null;

  /** 默认跳高（HU）：由 config 的 `jumpSpeed²/(2·gravity)` 反推（与共享 `params.ts` 同式），
   *  「跳跃增幅区」离开时用这个值把跳高压回去；未 init 前保持 Rust 默认 57。 */
  private defaultJumpHeight = 57;

  /**
   * 权威物理归属（T-D132）：`'main'` = 单权威主线程（没有权威帧，校准链整体让路）；
   * `'worker'` = 旧双线（消费权威帧做校准）。由端入口显式传入。
   */
  private readonly authorityMode: 'main' | 'worker';
  private readonly renderMode: 'main' | 'worker';
  private renderWorker: Worker | null = null;
  private renderSab: SharedArrayBuffer | null = null;
  private renderSabViews: RenderSabViews | null = null;
  private renderReqId = 1;
  private renderSceneWaiters = new Map<number, { res: (v: { deathThresholdY: number; applied: boolean }) => void; rej: (e: Error) => void }>();
  private renderStatsWaiters = new Map<number, (v: unknown) => void>();
  private renderHidden = false;
  private readonly telemetryScratch: RenderTelemetryScratch = {
    frameCount: 0,
    lastFrameMs: 0,
    emaFps: 0,
    drawnChunks: 0,
    totalChunks: 0,
    pvsHidden: 0,
    pvsClusters: 0,
    nearPlane: 7,
    farPlane: 100000,
  };

  /** 共享状态通道（SAB、消息回退，或单权威模式的惰性占位）；双线模式校准器从它读权威帧，
   *  `tick` 向它写输入与渲染采样。 */
  constructor(
    private readonly shared: ShmState | MsgState,
    authorityMode: 'main' | 'worker',
    renderMode: 'main' | 'worker' = 'main',
  ) {
    this.authorityMode = authorityMode;
    this.renderMode = renderMode;
    this.calibrator = new AuthorityCalibrator({
      readAuth: () => this.shared.readAuthoritative(),
      readAuthVersion: () => this.shared.readAuthoritativeVersion(),
      getPhys: () => this.predPhys,
      clearPendingInput: () => {
        this.pendingDx = 0;
        this.pendingDy = 0;
        this.pendingKeys = 0;
      },
      onSyncRenderState: (s, teleport) => this.onSyncRenderState?.(s, teleport),
    });

    // 主线程物理/呈现同意循环：序列与 debug 共用一份（`src/ts-shared/app/player-presentation.ts`）。
    // game 的特色只有两点——holdPoint 冻结（tick 后把物理写回存点位姿）与直接写 camera；
    // 权威校准、输入写共享槽、渲染采样、实体运行期推进都在共享实现里。
    this.presentation = createPlayerPresentation({
      phys: () => this.predPhys,
      shared: this.shared,
      gameplay: () => this.gameplay,
      input: () => {
        this._inputScratch.keys = this.pendingKeys;
        this._inputScratch.dx = this.pendingDx;
        this._inputScratch.dy = this.pendingDy;
        return this._inputScratch;
      },
      clearInputDeltas: () => {
        // 鼠标增量与滚轮跳是一次性的；常规键位掩码保留为按住状态（由下一次 feedInput 覆盖）。
        this.pendingDx = 0;
        this.pendingDy = 0;
        this.pendingKeys &= ~KEY_MASK.wheelJump;
      },
      nextRenderSampleIndex: () => this.renderSampleIndex++,
      hooks: {
        beginFrame: () => (this.predReady && this.predPhys !== null ? this._planRun : this._planSkip),
        beforeTick: (now) => {
          // 单权威主线程（T-D132）：主线程物理即唯一状态，不消费权威帧、不做速度校准——
          // 否则会把不存在的权威帧当成「无帧」反复清校准态，且让呈现线多一层无意义外推。
          if (this.authorityMode === 'main') return;
          // 消费权威帧（只读共享槽；首帧取起点、常规反向重锚、yaw 分叉兜底都在校准器内）。
          this.correctFromAuthority();
          // 权威速度外推校准（位置不由权威覆盖）。
          this.calibrateVelocity(now);
        },
        afterTick: () => {
          // 冻结分支：把物理写回存点位姿（位置/朝向 = 存点，速度 = 0，着地 = 存点值），
          // 悬停到解除（`releaseHoldPoint`）。
          if (this.holdPoint) {
            const h = this.holdPoint;
            this.predPhys?.set_state(h.x, h.y, h.z, h.yaw, h.pitch, 0, 0, 0, h.onGround);
          }
        },
        onPhysEvent: (event) => {
          const ev = event as { kind?: string } | null;
          if (ev && (ev.kind === 'teleport' || ev.kind === 'death')) {
            this.snapCamera();
            this.bumpSampleEpoch();
          }
        },
        applyCamera: (st) => {
          this.lastKnownOnLadder = (st as { onLadder?: boolean }).onLadder === true;
          // 固定步长物理（main=tickRate 64tick；worker=预测线 computeRateCap）每步只记录一份
          // 眼位，由 rAF 在前后两份之间插值，避免把 64Hz 的离散位置直接贴到每帧相机上。
          // 相机在 `init()` 之前可能尚未创建（手动构造、单元测试路径），此时跳过即可。
          if (!this.camera) return;
          const next: CameraState = {
            x: st.posX,
            y: st.posY + st.eyeHeight,
            z: st.posZ,
            yaw: st.yaw,
            pitch: st.pitch,
          };
          const now = performance.now();
          const prev = this.cameraCur;
          const snapped = !prev || this.shouldSnapCamera(prev, next, now);
          if (snapped) {
            this.cameraPrev = next;
          } else {
            this.cameraPrev = prev;
          }
          this.cameraCur = next;
          this.cameraCurAtMs = now;
          // 仅在首次初始化、定身冻结或位姿突变（传送/重生/读点）时从物理 state 对齐视角，
          // 正常转动不拿 64tick 物理步的旧角度覆盖高频 stepVisual 视角（防止顶角回弹）。
          if (!this.viewInitialized || this.holdPoint !== null || snapped) {
            this.viewYaw = next.yaw;
            this.viewPitch = next.pitch;
            this.viewInitialized = true;
          }
        },
      },
    });

    // 固定步长模拟时钟：正常游玩时由它按 computeRateCap 泵计算步，rAF 只负责渲染
    // （`tick` 不再调 `presentation.update`）；物理未就绪时 step 内部让路。
    // 主线程单权威模式在 stepFixedSimulation 内按 physics.tickRate 做固定物理步进，
    // worker 预测线则每个计算步推进一步（权威 Worker 自己的步长由 tickRate 决定）。
    this.simClock = createSimClock({
      step: (dt) => this.stepFixedSimulation(dt),
      getTargetHz: () => this.computeRateCap,
      getCapHz: () => this.computeRateCap,
    });
  }

  /** 计算频率上限（Hz，48–2000）：固定步长模拟时钟的泵频率（HUD「计算」读数）。
   *  主线程单权威模式下物理按 `physics.tickRate` 累积步进，与这个泵频率解耦。 */
  setComputeRateCap(hz: number): void {
    if (!Number.isFinite(hz)) return;
    this.computeRateCap = Math.min(COMPUTE_CAP_MAX, Math.max(COMPUTE_CAP_MIN, Math.round(hz)));
  }

  /** 物理固定步进频率：主线程单权威模式取 `physics.tickRate`（48–128，锁定态 64）；
   *  worker 双线的预测线每个计算步推进一步，因此返回 `computeRateCap`（相机插值同口径）。
   *  config 在 `init` 才注入，构造期回落到锁定 tick。 */
  private physicsTickHz(): number {
    if (this.authorityMode === 'worker') return this.computeRateCap;
    const hz = this.config?.physics.tickRate;
    return Number.isFinite(hz) && hz > 0 ? hz : LOCKED_TICK_RATE;
  }

  /** 模拟时钟统计（HUD 用）：物理未就绪时返回 null，让 HUD 显示「—」。 */
  get simClockStats(): SimClockStats | null {
    if (!this.predReady) return null;
    return this.simClock?.stats ?? null;
  }

  /**
   * 用户横向限速（HU/s，0 = 关闭）：面板「横向限速」项写入，实际生效值由共享
   * `EntityGameplay` 与地图 `sv_maxvelocity` 取小后下发（渲染物理线与权威侧同参）。
   */
  setHorizontalSpeedCap(cap: number): void {
    if (!Number.isFinite(cap)) return;
    this.gameplay?.setUserSpeedCap(cap);
  }

  /** 当前生效的横向限速（诊断/验收用；null = 尚未装配实体宿主或未下发）。 */
  get speedCapApplied(): number | null {
    return this.gameplay?.speedCapApplied ?? null;
  }

  /**
   * 视觉/呈现线：每个计算步（默认 1000Hz）独立推进，和 64tick 物理完全解耦。
   *
   * 只做视觉状态：消费 feedInput 入队的鼠标增量更新视角，并把相机插值到当前时刻；
   * 不写 PhysWorld、不推进实体 I/O。输入事件回调只负责入队，因此视觉更新不会随鼠标
   * 事件抖动，也不会被物理 tick 拖到 64Hz——即使这一计算步没有攒够一个物理步，视觉
   * 世界仍然更新。
   */
  private stepVisual(now: number): void {
    if (!this.camera) return;
    const dx = this.viewDx;
    const dy = this.viewDy;
    this.viewDx = 0;
    this.viewDy = 0;
    // holdPoint 冻结时物理会被 afterTick 拉回存点位姿，视觉角度也跟随存点，不叠加鼠标。
    if (this.viewInitialized && !this.holdPoint) {
      this.viewYaw -= dx * M_YAW;
      this.viewPitch = Math.max(
        -VIEW_PITCH_CLAMP,
        Math.min(VIEW_PITCH_CLAMP, this.viewPitch - dy * M_YAW),
      );
    }
    this.updateCamera(now);
  }

  /** 固定步长模拟步（`sim-clock` 的 step 回调）：物理未就绪时让路，避免空转推进时基；
   *  页面隐藏时不推进（时钟不依赖 rAF，后台泵帧只会空烧 CPU，欠账由时钟截顶丢弃）。 */
  private stepFixedSimulation(dt: number): void {
    if (!this.running || !this.predReady || !this.predPhys) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const presentation = this.presentation;
    if (!presentation) return;

    // 视觉线先跑：即使本计算步没有物理步，视角/相机也按 1000Hz 更新；先消费视觉增量，
    // 物理随后消费同一份 pendingDx/Dy 时 applyCamera 会回到同一角度，不会重复叠加。
    const now = performance.now();
    this.stepVisual(now);

    // worker 双线：预测线每个计算步推进一步（权威 Worker 自己跑 64tick）。
    if (this.authorityMode === 'worker') {
      presentation.step(dt, now);
      this.updateCamera(performance.now());
      return;
    }

    // main 单权威：计算时钟仍按 computeRateCap 泵（HUD 显示 1000Hz），但 PhysWorld 只在
    // 累计到 1/tickRate 时步进；用固定 dt 推进，保持 64tick 的加速/滑行/连跳手感。
    const step = 1 / this.physicsTickHz();
    this.physicsAccumulator += dt;
    // sim-clock 已按 maxCatchUpMs 截顶；这里再限一层，防异常长帧把主线程卡在补步循环。
    const maxAccumulator = step * 8;
    if (this.physicsAccumulator > maxAccumulator) this.physicsAccumulator = maxAccumulator;
    let steps = 0;
    while (this.physicsAccumulator + 1e-9 >= step && steps < 8) {
      presentation.step(step, now);
      this.physicsAccumulator -= step;
      steps++;
    }
    // 无论本拍是否跨过物理步边界，physicsAccumulator 都已推进 ⇒ 刷新一次位置插值，
    // 保证每计算步输出连续相位。
    this.updateCamera(now);
  }

  /** 渲染前钩子：由 app.ts 注入按键、Q/E 转向与滚轮跳采样，确保在同帧渲染前入队。 */
  onBeforeRender: ((now: number) => void) | null = null;

  /** 场景装载完成回调（`loadScene` 用场景包围盒最小 Y 调用一次）；`apps/game/src/app.ts` 注册它
   *  并转成 `setDeathY`。 */
  onSceneLoaded: ((deathThresholdY: number) => void) | null = null;

  /** 实体系统观测回调：I/O 输入、宿主副作用请求都会送到这里（缺省丢弃）。 */
  onEntityEvent: ((event: EntityEvent) => void) | null = null;

  /** 地图聊天文本回调（`point_servercommand` / `point_clientcommand` 的 `say ...`）。 */
  onChatMessage: ((text: string) => void) | null = null;

  /** 玩家速度副作用（`add` = 冲量 / `set` = 加速板覆盖）→ app.ts 转发权威 Worker。 */
  onPlayerVelocity: ((vel: [number, number, number], mode: 'add' | 'set') => void) | null = null;
  /** 地图 convar `sv_maxvelocity` → 水平速度上限（渲染线与权威必须同参）。 */
  onSpeedCapChange: ((cap: number) => void) | null = null;
  /** 「跳跃增幅区」进入/离开 → 起跳高度（渲染线与权威必须同参）。 */
  onJumpHeightChange: ((height: number) => void) | null = null;
  /** 玩家 targetname 变化（传送 filter 门控；权威侧需要它判 `filter_activator_name`）。 */
  onPlayerNameChange: ((name: string) => void) | null = null;
  /** 地图 `servercommand` 映射出的物理参数（`sv_airaccelerate` / `sv_enablebunnyhopping` 等）。 */
  onMapPhysicsParam: ((name: string, value: number | boolean) => void) | null = null;

  /**
   * brush 实心状态「权威同步」回调：app 接到 `InputBridge.sendBrushSolid`。
   *
   * 与 `brushVisibility.setEntityHidden`（渲染）和 `EntityGameplay` 的主线程预测物理不同，
   * 权威 Worker 的物理世界是独立的一份；不同步会出现「预测里门关了、权威里还开着」。
   * 缺省 null = 不同步。
   */
  onBrushSolidForAuthority: ((entity: number, solid: boolean) => void) | null = null;

  /** brush 位移「权威同步」回调（同 `onBrushSolidForAuthority`；电梯/移动平台每步都要发）。 */
  onBrushOffsetForAuthority:
    | ((entity: number, offset: readonly [number, number, number]) => void)
    | null = null;

  /** 失效世代 +1（本地计数器）并调 `shared.resetRenderSample()` 让 Worker 丢弃既有采样配对。 */
  private bumpSampleEpoch(): void {
    this.sampleEpoch++;
    this.shared.resetRenderSample();
  }

  /** 采样索引空间重启：序号归零 + 失效世代 +1（两者必须同时做，否则新序号会与旧代同号项混淆）。 */
  private resetSampleStream(): void {
    this.renderSampleIndex = 0;
    this.bumpSampleEpoch();
  }

  /**
   * 渲染主线 → 权威同步回调（校准器在传送豁免期、常规反向重锚、yaw 分叉兜底三条路径上携带
   * 渲染帧完整状态调用它）。`apps/game/src/app.ts` 注册后据此给 Worker 发 `sync-render-state`。
   *
   * @param teleport true = 真位置突变（Worker 允许丢弃未消费输入增量）；
   *   false = 常规反向重锚（Worker 保留输入增量）。
   */
  onSyncRenderState: ((s: {
    posX: number; posY: number; posZ: number;
    yaw: number; pitch: number;
    velX: number; velY: number; velZ: number;
    onGround: boolean;
    eyeHeight: number;
  }, teleport: boolean) => void) | null = null;

  /** 建共享渲染会话并保留 renderer/scene/camera 别名；必须在 `loadScene` 之前调用。 */
  init(canvas: HTMLCanvasElement, width: number, height: number, dpr: number, config: RuntimeConfig): void {
    this.config = config;
    // 计算帧率上限取独立参数 `physics.computeRateCap`（**不是** `physics.tickRate`：
    // 后者是权威物理步长/难度，48–128）；默认 1000Hz，面板可改（48–2000）。
    this.setComputeRateCap(config.physics.computeRateCap);
    // 默认跳高由面板参数反推（与 debug 端和共享 `params.ts` 的 jump_height 同式）；
    // 缺省留 57 是为了 init 之前就调用 `setupGameplay` 的异常路径。
    const p = config.physics;
    this.defaultJumpHeight = p.gravity > 0
      ? (p.jumpSpeed * p.jumpSpeed) / (2 * p.gravity)
      : 57;
    if (this.renderMode === 'worker') {
      this.renderSab = new SharedArrayBuffer(RENDER_SAB_BYTES);
      this.renderSabViews = createRenderSabViews(this.renderSab);
      const offscreen = canvas.transferControlToOffscreen();
      const worker = new Worker('./render-worker.js', { type: 'module' });
      this.renderWorker = worker;
      worker.onmessage = (e: MessageEvent<RenderWorkerOutMessage>) => {
        const msg = e.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'scene-loaded') {
          const g = globalThis as {
            __vbspLoadTimings?: Record<string, number>;
            __vbspSubdivPerf?: unknown;
            __vbspVLightPerf?: unknown;
          };
          if (msg.loadTimings) g.__vbspLoadTimings = msg.loadTimings;
          if (msg.subdivPerf) g.__vbspSubdivPerf = msg.subdivPerf;
          if (msg.vlightPerf) g.__vbspVLightPerf = msg.vlightPerf;
          const w = this.renderSceneWaiters.get(msg.reqId);
          if (w) {
            this.renderSceneWaiters.delete(msg.reqId);
            w.res({ deathThresholdY: msg.deathThresholdY, applied: msg.applied });
          }
        } else if (msg.type === 'scene-error') {
          const w = this.renderSceneWaiters.get(msg.reqId);
          if (w) {
            this.renderSceneWaiters.delete(msg.reqId);
            w.rej(new Error(msg.message));
          }
        } else if (msg.type === 'stats') {
          const w = this.renderStatsWaiters.get(msg.reqId);
          if (w) {
            this.renderStatsWaiters.delete(msg.reqId);
            w(msg);
          }
        } else if (msg.type === 'error') {
          console.error('[render-worker] 错误:', msg.message);
        }
      };
      const initMsg: RenderWorkerInMessage = {
        type: 'init',
        canvas: offscreen,
        renderSab: this.renderSab,
        width,
        height,
        dpr,
        wasmUrl: './websurf_wasm_bg.wasm',
        prefs: readRenderPrefs(),
      };
      worker.postMessage(initMsg, [offscreen]);
      this.camera = new THREE.PerspectiveCamera(readRenderPrefs().camera.fov, width / Math.max(height, 1), 7, 100000);
      this.camera.position.set(0, 100, 0);
      (globalThis as { __vbspWorkerStats?: () => Promise<unknown> }).__vbspWorkerStats = () => this.getWorkerStats();
      (globalThis as { __vbspRenderProbe?: { snapshot: () => unknown } }).__vbspRenderProbe = {
        snapshot: () => {
          if (this.renderSabViews) readRenderTelemetry(this.renderSabViews, this.telemetryScratch);
          return {
            scope: 'game',
            renderMode: 'worker',
            prefs: readRenderPrefs(),
            cull: { distance: 0, auto: 0, configured: readRenderPrefs().culling.distance },
            pvs: {
              enabled: readRenderPrefs().culling.pvs,
              pvsHidden: this.telemetryScratch.pvsHidden,
              clusters: this.telemetryScratch.pvsClusters,
            },
            telemetry: { ...this.telemetryScratch },
          };
        },
      };
      return;
    }

    this.session = new RenderSession({
      canvas,
      width,
      height,
      dpr,
      app: 'game',
      backgroundColor: 0x222222,
      mosaic: { decode: mosaic_decode },
      viewportSource: 'full-window',
    });
    this.renderer = this.session.renderer;
    this.scene = this.session.scene;
    this.camera = this.session.camera;
    this.camera.position.set(0, 100, 0); // 初始位姿；之后每帧由 tick 从物理状态覆盖
  }

  /**
   * 装载一张地图到渲染场景：GLB → 场景（摘灯 → lightmap → 分块合并 → 受光材质终扫 → 预编译）
   * → 相机 near/far → PVS/LOD 注册 → 剔除距离 → `onSceneLoaded` → 画质 manifest 与当前档位。
   * 入口先 `disposeScene`（换图释放上一张图）。`data` 由 `apps/game/src/app.ts` 用
   * `buildWorldBundle` 的产物装配，本工程内没有其它发送方。
   */
  async loadScene(data: SceneDataMessage): Promise<void> {
    const mosaicManifest = data.mosaicManifest
      ? (JSON.parse(data.mosaicManifest) as Record<string, string>)
      : null;
    if (this.renderMode === 'worker' && this.renderWorker) {
      const reqId = this.renderReqId++;
      const res = await new Promise<{ deathThresholdY: number; applied: boolean }>((res, rej) => {
        this.renderSceneWaiters.set(reqId, { res, rej });
        const transfer: Transferable[] = [data.glb];
        if (data.skyboxFaces) {
          for (const f of data.skyboxFaces) {
            if (f.png.byteOffset === 0 && f.png.byteLength === f.png.buffer.byteLength) {
              transfer.push(f.png.buffer);
            }
          }
        }
        const msg: RenderWorkerInMessage = {
          type: 'load-scene',
          reqId,
          glb: data.glb,
          pvsJson: data.pvsJson,
          skyCamera: data.skyCamera ?? null,
          fogParams: data.fogParams ?? null,
          skyboxFaces: data.skyboxFaces ?? null,
          mosaicManifest,
          quality: this.config.texture.quality,
          entityIoJson: data.entityIoJson ?? null,
        };
        this.renderWorker!.postMessage(msg, transfer);
      });
      this.pendingInjectReport = res.applied;
      this.onSceneLoaded?.(res.deathThresholdY);
      this.setupGameplay(data.entityIoJson);
      return;
    }
    if (!this.session) return;
    const result = await this.session.loadScene({
      glb: data.glb,
      pvsJson: data.pvsJson,
      skyCamera: data.skyCamera ?? null,
      fogParams: data.fogParams ?? null,
      skyboxTexture: data.skyboxTexture ?? null,
      mosaicManifest,
      quality: this.config.texture.quality,
      // 实体 lump 原文：共享会话在载图期装配 PCF 粒子与 `env_laser` 光束并预编译（三端同一份）。
      entityIoJson: data.entityIoJson ?? null,
    });
    this.pendingInjectReport = result.applied;
    // 回传场景包围盒最小 Y（`onSceneLoaded` 的调用方把它当死亡阈值转给 setDeathY）
    this.onSceneLoaded?.(result.bbox.min.y);
    // brush 实体可见性索引必须在 `setupGameplay()` 之前建：实体装载期 logic_auto 等
    // 可能立刻触发 brush 开关，晚建会把首批事件判成「未定位」丢掉（debug 端同序）。
    this.brushVisibility?.dispose();
    this.brushVisibility = new BrushEntityVisibility();
    this.brushVisibility.build(this.scene);
    this.setupGameplay(data.entityIoJson);
  }

  /**
   * 装配实体副作用宿主（实体 I/O → 物理线 + 权威 Worker；实现在
   * `src/ts-shared/gameplay/entity-gameplay.ts`，与 debug/viewer 共用）。
   *
   * 宿主内部完成速度/限速/跳高/玩家名的落地，并把每次变化经 `on*Change` 回调交给 app.ts
   * 转发给权威 Worker —— 渲染线与权威必须同参，否则位置分叉。
   */
  private setupGameplay(entityIoJson?: string): void {
    this.gameplay?.dispose();
    this.gameplay = new EntityGameplay({
      getPlayerState: () =>
        ((this.predPhys?.state() as RawPlayerState | undefined) ?? { posX: 0, posY: 0, posZ: 0 }),
      getPhys: () => this.predPhys,
      defaultJumpHeight: this.defaultJumpHeight,
      initialUserSpeedCap: this.config.physics.maxHorizontalSpeed,
      onEntityEvent: (event) => this.onEntityEvent?.(event),
      onChatMessage: (text) => this.onChatMessage?.(text),
      onPlayerVelocity: (vel, mode) => this.onPlayerVelocity?.(vel, mode),
      onSpeedCapChange: (cap) => this.onSpeedCapChange?.(cap),
      onJumpHeightChange: (height) => this.onJumpHeightChange?.(height),
      onPlayerNameChange: (name) => this.onPlayerNameChange?.(name),
      onMapPhysicsParam: (name, value) => this.onMapPhysicsParam?.(name, value),
      // brush 实体开关 → 合并几何区间隐藏（`solid=false` ⇒ 隐藏），与物理侧
      // `set_brush_solid` 同期生效。载图初态（spawnpos=1 的门 / START_OFF 墙 /
      // StartDisabled 的 func_brush）也经这里同步，否则正式端会「看着关着却能穿」。
      onBrushSolidChange: (entity, solid) => {
        this.onBrushSolidForAuthority?.(entity, solid);
        this.brushVisibility?.setEntityHidden(entity, !solid);
        this.sendRenderEntityCmd({ kind: 'brush-hidden', entity, hidden: !solid });
      },
      // 移动 brush 位移 → 合并几何顶点偏移（与物理侧 `set_brush_offset` 同期生效；
      // 渲染端只改 position 顶点，物理端由 EntityGameplay 统一驱动）。
      onBrushOffsetChange: (entity, offset) => {
        this.onBrushOffsetForAuthority?.(entity, [offset[0], offset[1], offset[2]]);
        this.brushVisibility?.setEntityOffset(entity, offset);
        this.session?.setEntityOffset(entity, offset);
        this.sendRenderEntityCmd({ kind: 'brush-offset', entity, offset: [offset[0], offset[1], offset[2]] });
      },
      // 旋转 brush 角度 → 动态实体组绕 BSP origin 旋转（仅影响渲染几何，碰撞保持出生姿态）。
      onBrushRotationChange: (entity, angles) => {
        this.brushVisibility?.setEntityRotation(entity, angles);
        this.session?.setEntityRotation(entity, angles);
        this.sendRenderEntityCmd({ kind: 'brush-rotation', entity, angles: [angles[0], angles[1], angles[2]] });
      },
      // prop_dynamic TurnOn/TurnOff 与 StartDisabled 初态 → 隐藏/显示 prop_ 合并区间（不改碰撞）。
      onPropVisibleChange: (entity, visible) => {
        this.brushVisibility?.setEntityHidden(entity, !visible);
        this.sendRenderEntityCmd({ kind: 'brush-hidden', entity, hidden: !visible });
      },
      // env_sprite ShowSprite/HideSprite/ToggleSprite 与 info_particle_system Start/Stop → 驱动渲染图元。
      onSpriteVisibleChange: (entity, visible) => {
        this.session?.setSpriteVisible(entity, visible);
        this.sendRenderEntityCmd({ kind: 'sprite-visible', entity, visible });
      },
      onParticleActiveChange: (entity, active) => {
        this.session?.setParticleActive(entity, active);
        this.sendRenderEntityCmd({ kind: 'particle-active', entity, active });
      },
    });
    this.gameplay.load(entityIoJson);
  }

  /** 实体运行期统计（调试面板 / 控制台诊断）；未装配返回 null。 */
  entityStats(): EntitySystemStats | null {
    return this.gameplay?.entityStats() ?? null;
  }

  /** 从宿主按名字注入一条输入（调试 / 未来 +use 接线的入口）。 */
  entityFireInput(target: string, inputName: string, parameter?: string): number {
    const system = this.gameplay?.system;
    if (!system) return 0;
    const value = parameter === undefined ? Variant.void() : Variant.fromString(parameter);
    return system.acceptInputOn(target, inputName, value);
  }

  /**
   * 玩家 `+use`（F 键）：从相机视线找 `reach` 内最近的可交互实体并触发。
   *
   * 眼位用相机位置、前向用相机朝向；实体层按 brush 体积选靶（`func_button` /
   * `func_door` 等），按钮压制与门的开合走既有实体 `Use` 与输出链。
   * 返回触发的实体数（0 = 视线内没有可交互物 / 实体系统未就绪）。
   */
  usePressed(reach = 80): number {
    if (!this.camera || !this.gameplay) return 0;
    this._useDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const eye: [number, number, number] = [this.camera.position.x, this.camera.position.y, this.camera.position.z];
    const dir: [number, number, number] = [this._useDir.x, this._useDir.y, this._useDir.z];
    return this.gameplay.useFromView(eye, dir, reach);
  }

  /** 贴图画质切换：算法与状态在共享会话，本端只转发。 */
  async applyTextureQuality(quality: 'original' | 'mini'): Promise<void> {
    if (this.renderMode === 'worker') {
      this.sendRenderPrefsCmd({ kind: 'texture-quality', quality });
      return;
    }
    await this.session?.applyTextureQuality(quality);
  }

  /** 启动 rAF 循环（重复调用无副作用：已在跑时直接返回）。模拟时钟一并启动，rAF 只负责渲染。 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.syncPoseToSab();
    this.simClock?.start();
    this.rafId = requestAnimationFrame(this.boundTick);
  }

  /** 停止 rAF 循环并注销句柄（在途回调由 `tick` 开头的 `running` 判定自行退出）；模拟时钟一并停止。 */
  stop(): void {
    this.running = false;
    this.syncPoseToSab();
    this.simClock?.stop();
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  /** 释放当前地图：摘除并释放 BSP 场景根（`userData.isBspModel` 的子树）、清 PVS/LOD 与主线程
   *  物理、丢弃待喂输入、复位注入统计开关与校准器、重启渲染采样流。
   *  不销毁 renderer/scene/camera 本身——换图后由 `loadScene` 继续复用。 */
  disposeScene(): void {
    // 实体副作用宿主（含实体系统）先释放：持有玩家实体与 I/O 队列，换图必须重建
    this.gameplay?.dispose();
    this.gameplay = null;
    // 可见性索引持有旧场景的几何引用/备份，换图前必须恢复并释放（否则旧 buffer 残留退化数据）
    this.brushVisibility?.dispose();
    this.brushVisibility = null;
    this.session?.disposeScene();
    if (this.renderWorker) this.renderWorker.postMessage({ type: 'dispose-scene' } satisfies RenderWorkerInMessage);
    this.predPhys = null;
    this.predReady = false;
    this.lastKnownOnLadder = undefined;
    this.physicsAccumulator = 0;
    this.snapCamera();
    // T-731/F4：复位物理帧时基（共享呈现循环持有 lastTickMs）。换图不清会带着上一张图的
    // 最后 rAF 时戳进入新图 —— 新图首个物理帧的 dt = (now − 旧时戳)/1000 被钳到 0.1s
    // （实测 warm reload 间隔 10.5s 时首帧 dt=0.1），一步积分 0.1 秒的物理。归零让首帧
    // 走「首个物理帧取 1/64」的既有分支。
    this.presentation?.resetTimebase();
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    // 换图：注入生效性统计要对新场景重跑（否则第二张图不再报告注入状态）
    this.pendingInjectReport = false;
    this.injectReported = false;
    // 权威帧校准状态清零（防上一张图的权威帧注入新地图）
    this.calibrator.clear();
    // 换图后渲染采样流不连续 → 索引空间重启（世代 +1，Worker 丢弃旧图缓存）
    this.resetSampleStream();
  }

  /** 面板实时调整探测距离与收缩系数：转发共享会话的近平面控制器。 */
  setNearParams(probeDist?: number, ratio?: number): void {
    this.session?.setNearParams(probeDist, ratio);
    this.sendRenderPrefsCmd({ kind: 'near-params', probeDist, ratio });
  }

  /** 设置视野角 FOV（度）：写相机并立刻更新投影矩阵。 */
  setFov(fov: number): void {
    if (this.camera && Number.isFinite(fov) && fov > 0) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
    this.session?.setFov(fov);
    this.sendRenderPrefsCmd({ kind: 'fov', fov });
  }

  applyLighting(patch: Partial<RenderLightingPrefs>): void {
    applyLightingPresentation(patch);
    this.sendRenderPrefsCmd({ kind: 'lighting', patch });
  }

  syncRenderPrefs(prefs: RenderPrefs): void {
    this.sendRenderPrefsCmd({ kind: 'render-prefs', prefs });
  }

  setHidden(hidden: boolean): void {
    this.renderHidden = hidden;
    this.syncPoseToSab();
  }

  private sendRenderEntityCmd(cmd: RenderEntityCmd): void {
    if (this.renderMode !== 'worker' || !this.renderWorker) return;
    this.renderWorker.postMessage({ type: 'entity-cmd', cmd } satisfies RenderWorkerInMessage);
  }

  private sendRenderPrefsCmd(cmd: RenderPrefsCmd): void {
    if (this.renderMode !== 'worker' || !this.renderWorker) return;
    this.renderWorker.postMessage({ type: 'prefs-cmd', cmd } satisfies RenderWorkerInMessage);
  }

  private async getWorkerStats(): Promise<unknown> {
    if (this.renderMode !== 'worker' || !this.renderWorker) return null;
    const reqId = this.renderReqId++;
    return new Promise((res) => {
      this.renderStatsWaiters.set(reqId, res);
      this.renderWorker!.postMessage({ type: 'get-stats', reqId } satisfies RenderWorkerInMessage);
    });
  }

  private syncPoseToSab(): void {
    if (!this.renderSabViews || !this.camera) return;
    let flags = 0;
    if (this.predReady) flags |= RENDER_FLAG_PRED_READY;
    if (this.running) flags |= RENDER_FLAG_RUNNING;
    if (this.renderHidden) flags |= RENDER_FLAG_HIDDEN;
    writeRenderPose(
      this.renderSabViews,
      this.camera.position.x,
      this.camera.position.y,
      this.camera.position.z,
      this.camera.rotation.y,
      this.camera.rotation.x,
      this.camera.fov,
      flags,
    );
  }

  // ── 主线程唯一物理线 ───────────────────────────────────────

  /** 初始化 wasm 模块（`PhysWorld` 与 `mosaic_decode` 同模块，全工程只初始化一次）。
   *  dist 内嵌模式传 wasmB64（file:// 下取不到 wasm）。
   * 用 initSync({ module })：生成胶水的 async init(module_or_path) 会解构 `{ module_or_path }`，
   * 传 `{ module }` 会解构出 undefined 并回落到 `new URL('websurf_wasm_bg.wasm', import.meta.url)`
   * （dist 下 import.meta.url 被 define 成 about:blank ⇒ 构造 URL 抛错；dev 下多一次 fetch）。 */
  async initPrediction(wasmUrl: string, wasmB64?: string): Promise<void> {
    if (wasmB64) {
      const bytes = base64ToBytes(wasmB64);
      initSync({ module: bytes.buffer as ArrayBuffer });
      return;
    }
    const resp = await fetch(wasmUrl);
    const buf = await resp.arrayBuffer();
    initSync({ module: buf });
  }

  /** 建主线程物理世界（唯一物理线：世界 + 碰撞 + 输入 + 传送），并复位校准器与渲染采样流。 */
  buildPredictionWorld(world: {
    /** WSBW 二进制块（T-D135）；两块同时存在时优先，缺省回退 JSON。 */
    brushBin?: ArrayBuffer;
    triBin?: ArrayBuffer;
    brushJson: string;
    triJson: string;
    teleportJson: string;
    spawn: { x: number; y: number; z: number; yawDeg: number };
  }): void {
    const phys = new PhysWorld();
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
    this.predPhys = phys;
    this.lastKnownOnLadder = undefined;
    // 物理世界就绪后用 `MASK_SOLID` 口径重新截断 env_laser（共享会话持有光束对象）：
    // 零体积线段扫掠只认实体 brush，触发体 / nodraw / 水面天然被忽略。
    this.session?.setLaserPhysicsTrace((s, e) => {
      const r = phys.debug_line_trace(s.x, s.y, s.z, e.x, e.y, e.z);
      return r[0];
    });
    this.predReady = true;
    this.syncPoseToSab();
    // 新世界从整步开始，不继承上一张图的物理累加余量。
    this.physicsAccumulator = 0;
    // T-731/F4：新世界首帧 dt 取 1/64，不继承上一张图的 rAF 时戳（同 disposeScene 处的说明）
    this.presentation?.resetTimebase();
    // 权威帧校准状态清零（首帧权威帧将作为新起点）
    this.calibrator.clear();
    // 新世界：渲染采样流不连续 → 索引空间重启（世代 +1，Worker 丢弃旧世界缓存）
    this.resetSampleStream();
  }

  /** 物理/视觉输入入队（app 事件回调喂入；dx/dy 为角度增量、keysMask 为键位掩码）。
   *  这里**只入队**：视觉增量交给 `stepVisual` 在计算步消费，物理增量交给 64tick 物理消费；
   *  输入回调不直接改相机/视角，避免视觉更新跟事件抖动或退化成事件驱动。
   *  `KEY_MASK.wheelJump` 采用锁存合并：防止高频输入回调在两次 64tick 物理步之间把滚轮跳冲掉。 */
  feedInput(dx: number, dy: number, keysMask: number): void {
    this.viewDx += dx;
    this.viewDy += dy;
    this.pendingDx += dx;
    this.pendingDy += dy;
    const wheelBit = (this.pendingKeys | keysMask) & KEY_MASK.wheelJump;
    this.pendingKeys = (keysMask & ~KEY_MASK.wheelJump) | wheelBit;
  }

  /** 清空待喂输入（退锁/重锁、读点、noclip 切换与校准器兜底同步时调用，防残留增量污染新状态）。 */
  clearPendingInput(): void {
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.viewDx = 0;
    this.viewDy = 0;
  }

  /** 重生：直接让主线程物理调 `respawn`（不经 Worker），随后重启渲染采样流。 */
  respawn(): void {
    this.predPhys?.respawn();
    this.snapCamera();
    // 位置突变 → 采样流不连续：世代 +1（Worker 丢弃旧位置缓存）
    this.bumpSampleEpoch();
  }

  /** 传送至指定出生点索引（面板 spawn 下拉；索引空间由 `setSpawnPoints` 设入）。 */
  teleportToSpawn(idx: number): void {
    this.predPhys?.teleport_to_spawn(idx);
    this.snapCamera();
    this.bumpSampleEpoch();
  }

  /** 设置物理实例的出生点列表（`[[x, y, z, yaw], ...]`，序列化成 JSON 传入）；失败只打日志。 */
  setSpawnPoints(list: Array<[number, number, number, number]>): void {
    try {
      this.predPhys?.set_spawn_points(JSON.stringify(list));
    } catch (err) {
      console.error('[renderer] set_spawn_points 失败:', err);
    }
  }

  /** 设置掉落死亡 Y 阈值（`loadScene` 之后由 `onSceneLoaded` 的调用方转交）。 */
  setDeathY(y: number): void {
    this.predPhys?.set_death_y(y);
  }

  /** 读当前物理速度（面板速度显示按 8Hz 采样）；物理未建时返回零向量。 */
  getCurrentVel(): { x: number; y: number; z: number } {
    if (!this.predPhys) return { x: 0, y: 0, z: 0 };
    const st = this.predPhys.state() as { velX: number; velY: number; velZ: number };
    return { x: st.velX, y: st.velY, z: st.velZ };
  }

  /** 读完整物理状态（位置/朝向/速度/着地），X 键存点采样用；物理未建时返回全零。 */
  getFullState(): {
    x: number; y: number; z: number;
    yaw: number; pitch: number;
    vx: number; vy: number; vz: number;
    onGround: boolean;
  } {
    const empty = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, vx: 0, vy: 0, vz: 0, onGround: false };
    if (!this.predPhys) return empty;
    const st = this.predPhys.state() as {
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

  /** 读点：把存点全状态写进主线程物理，随后按传送口径处理——重启渲染采样流、清待喂输入，并以
   * `teleport = true` 调 `onSyncRenderState`（`apps/game/src/app.ts` 据此发 `sync-render-state`，
   * 让 Worker 也把权威状态置到存点并丢弃未消费输入增量）。
   * `eyeHeight` 取当前姿态值（存点不含蹲伏态），物理未建时回落 `EYE_STAND`。 */
  loadSavepoint(sp: {
    x: number; y: number; z: number;
    yaw: number; pitch: number;
    vx: number; vy: number; vz: number;
    onGround: boolean;
  }): void {
    this.predPhys?.set_state(sp.x, sp.y, sp.z, sp.yaw, sp.pitch, sp.vx, sp.vy, sp.vz, sp.onGround);
    this.snapCamera();
    // 位置突变 → 采样流不连续：世代 +1（Worker 丢弃旧位置缓存）
    this.bumpSampleEpoch();
    this.clearPendingInput();
    // 权威同步（复用 sync-render-state）：eyeHeight 取当前姿态值（存点不含蹲伏态）
    const cur = this.predPhys?.state() as
      | { eyeHeight: number }
      | undefined;
    this.onSyncRenderState?.(
      {
        posX: sp.x, posY: sp.y, posZ: sp.z,
        yaw: sp.yaw, pitch: sp.pitch,
        velX: sp.vx, velY: sp.vy, velZ: sp.vz,
        onGround: sp.onGround,
        eyeHeight: cur?.eyeHeight ?? EYE_STAND,
      },
      true, // 存点 load = 真位置突变：允许 Worker 丢弃未消费输入增量
    );
  }

  /**
   * 按住 C 读点：登记冻结目标；此后 `tick` 每帧把物理写回该位姿并把速度归零（空中悬停、地面站定）。
   * 只写本类字段，不立即改物理；解除见 `releaseHoldPoint`。
   */
  setHoldPoint(sp: {
    x: number; y: number; z: number;
    yaw: number; pitch: number;
    onGround: boolean;
  }): void {
    this.holdPoint = sp;
  }

  /** 松开 C：清冻结目标，并按存点全量恢复（含速度与权威同步，见 `loadSavepoint`）。 */
  releaseHoldPoint(sp: {
    x: number; y: number; z: number;
    yaw: number; pitch: number;
    vx: number; vy: number; vz: number;
    onGround: boolean;
  }): void {
    this.holdPoint = null;
    this.loadSavepoint(sp);
  }

  /** 每帧消费一次权威帧（实现见 `src/ts-shared/phys/authority-calibrator.ts` 的
   *  `AuthorityCalibrator`）：豁免期同步、首帧取起点、常规反向重锚、yaw 分叉兜底。 */
  private correctFromAuthority(): void {
    this.calibrator.correctFromAuthority();
  }

  /** 用权威帧的速度与加速度把渲染物理速度外推到当前时刻；帧龄按读到该帧的时刻算（`now` 取同一
   *  rAF 时间戳）。实现见 `src/ts-shared/phys/authority-calibrator.ts` 的 `calibrateVelocity`。 */
  private calibrateVelocity(now: number): void {
    this.calibrator.calibrateVelocity(now, this.lastKnownOnLadder);
  }

  /** 显式位置突变：把物理写到指定位置/角度（速度清零、置着地）、清待喂输入、复位校准状态、
   *  开权威豁免窗口，并重启渲染采样流。
   *  本工程内没有调用点（respawn / 传送 / 读点各走自己的路径，见 app.ts 的对应接线）。 */
  resetTo(pos: number[], yawDeg: number): void {
    this.lastKnownOnLadder = undefined;
    this.calibrator.resetTo(pos, yawDeg);
    // 位置突变 → 采样流不连续：世代 +1（Worker 丢弃旧位置缓存）
    this.bumpSampleEpoch();
  }

  /**
   * 权威碰撞事件入口（`apps/game/src/app.ts` 收到 `phys-event` 后调用）：只有 `land` 且渲染自身
   * 已着地时才写物理——把 `onGround` 置真、速度取事件携带的权威速度（缺省回落渲染自身速度），
   * 位置与角度写回刚读到的当前值（故零变化）。`blocked` 与三个位置/角度入参不生效，细节见
   * `src/ts-shared/phys/authority-calibrator.ts` 的 `applyCollisionCorrection`。
   */
  applyCollisionCorrection(kind: 'land' | 'blocked', pos: number[], yawDeg: number, pitchDeg: number, vel?: number[]): void {
    // 单权威主线程没有权威碰撞事件；万一误接也不覆盖主线程物理（唯一状态由 predPhys 自持）
    if (this.authorityMode === 'main') return;
    this.calibrator.applyCollisionCorrection(kind, pos, yawDeg, pitchDeg, vel);
  }

  /** 面板参数实时同步到主线程物理实例（JSON 走 `set_params`）；失败只打日志。 */
  setPredictionParams(params: Record<string, unknown>): void {
    try {
      this.predPhys?.set_params(JSON.stringify(params));
    } catch (err) {
      console.error('[renderer] set_params 失败:', err);
    }
    // 面板 `jumpSpeed` 应用时把由它反算的默认跳高同步给实体宿主：宿主 `load()` / 离开
    // autohop_zone 都用 `defaultJumpHeight` 作基线，只在 init 时算一次会拿 stale config
    // 把面板设定值覆盖回 57（panel prefs 晚于 renderer.init 合并）。
    const jumpHeight = params.jump_height;
    if (typeof jumpHeight === 'number' && Number.isFinite(jumpHeight) && jumpHeight > 0) {
      this.defaultJumpHeight = jumpHeight;
      this.gameplay?.setDefaultJumpHeight(jumpHeight);
    }
  }

  /**
   * noclip 开关同步到主线程物理（`set_noclip`，物理内部切换到无碰撞移动），随后重启渲染采样流
   * 并清待喂输入（轨迹不连续）。渲染侧无额外分支——`tick` 照常读物理状态。
   */
  setPredictionNoclip(active: boolean): void {
    try {
      this.predPhys?.set_noclip(active);
    } catch (err) {
      console.error('[renderer] set_noclip 失败:', err);
    }
    // 模式切换后轨迹不连续 → 世代 +1
    this.bumpSampleEpoch();
    this.clearPendingInput();
  }

  /** 面板体型（碰撞箱半宽 / 站立高 / 蹲下高）实时同步到主线程物理实例。 */
  setPredictionHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    this.predPhys?.set_hull(halfWidth, standHeight, duckHeight);
  }

  /** 绑定后的 rAF 回调（`start` 与 `tick` 都把它交给 rAF，避免每次 bind 产生新函数）。 */
  private readonly boundTick = this.tick.bind(this);

  /** 传送/重生/读点后清空相机历史：下一步物理直接贴齐，不从旧位置插值飞过去。 */
  private snapCamera(): void {
    this.cameraPrev = null;
    this.cameraCur = null;
    // 下一份物理 state 将重建视觉视角；在此之前丢弃旧视角增量，避免传送后残留鼠标把视角甩偏。
    this.viewInitialized = false;
    this.viewDx = 0;
    this.viewDy = 0;
  }

  /** 位置突变（传送/重生）或长时间停摆后不做插值，避免相机穿过地图（正常快速甩鼠标不打断插值）。 */
  private shouldSnapCamera(prev: CameraState, next: CameraState, now: number): boolean {
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const dz = next.z - prev.z;
    if (dx * dx + dy * dy + dz * dz > 256 * 256) return true;
    // 时钟停摆/页面隐藏后不要拿很旧的一步插值；直接贴当前。
    return now - this.cameraCurAtMs > 200;
  }

  /** 把当前/上一步相机位姿插值到当前精确仿真相位（`physicsAccumulator + simClock.pendingMs`）。 */
  private updateCamera(_now: number): void {
    const cur = this.cameraCur;
    const cam = this.camera;
    if (!cur || !cam) return;
    const prev = this.cameraPrev;
    let alpha = 1;
    if (prev && this.simClock?.running) {
      if (this.authorityMode === 'worker') {
        const stepMs = 1000 / this.physicsTickHz();
        alpha = this.simClock.pendingMs / stepMs;
      } else {
        const stepSec = 1 / this.physicsTickHz();
        const clockRemSec = this.simClock.pendingMs / 1000;
        alpha = (this.physicsAccumulator + clockRemSec) / stepSec;
      }
      if (!Number.isFinite(alpha)) alpha = 1;
      alpha = Math.max(0, Math.min(1, alpha));
    }
    // 角度不吃物理插值：`viewYaw/viewPitch` 由 stepVisual 按计算步累加，
    // 直接摆相机才是零物理 tick 延迟；位置按精确仿真相位在前后两份 state 间插值。
    const yaw = this.viewInitialized ? this.viewYaw : cur.yaw;
    const pitch = this.viewInitialized ? this.viewPitch : cur.pitch;
    if (!prev || alpha >= 1) {
      cam.rotation.set(pitch * DEG2RAD, yaw * DEG2RAD, 0, 'YXZ');
      cam.position.set(cur.x, cur.y, cur.z);
      this.syncPoseToSab();
      return;
    }
    cam.rotation.set(pitch * DEG2RAD, yaw * DEG2RAD, 0, 'YXZ');
    cam.position.set(
      prev.x + (cur.x - prev.x) * alpha,
      prev.y + (cur.y - prev.y) * alpha,
      prev.z + (cur.z - prev.z) * alpha,
    );
    this.syncPoseToSab();
  }

  /**
   * rAF 渲染回调：先采样本帧键位/Q-E，再立即 pump 一次模拟时钟并刷新视觉线，
   * 消除 `setTimeout` 4ms 量化与 rAF 节拍错位导致的重复冻结帧与相位锯齿。
   */
  private tick(now: number): void {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.boundTick);
    this.onBeforeRender?.(now);
    if (this.renderMode === 'main' && (!this.renderer || !this.scene || !this.camera)) return;

    const frameNow = performance.now();
    if (this.simClock?.running) {
      this.simClock.pump(frameNow);
      this.stepVisual(frameNow);
    } else {
      this.stepVisual(frameNow);
      if (this.presentation?.update(now)) this.updateCamera(performance.now());
    }

    if (this.renderMode === 'worker') return;

    // 2+3. 共享会话：可见性判定 → 近平面贴墙（隔帧）→ 天空/主世界绘制。
    // 近平面只在物理就绪后探测（物理未就绪时相机停在初始位姿，探测没有意义）。
    this.session?.frame({ updateNearPlane: this.predReady });

    // 3b. 首帧之后跑一次注入生效性统计（此刻材质已编译、onBeforeCompile 的回填已到位）
    if (this.pendingInjectReport && !this.injectReported && this.scene) {
      this.injectReported = true;
      this.pendingInjectReport = false;
      reportInjectStatsOnce(this.scene);
    }
  }


  /** 画布尺寸变化：同步 renderer 尺寸与相机宽高比（高度为 0 时按 1 处理）。 */
  resize(width: number, height: number): void {
    if (this.camera) {
      this.camera.aspect = width / Math.max(height, 1);
      this.camera.updateProjectionMatrix();
    }
    this.session?.resize(width, height);
    if (this.renderMode === 'worker' && this.renderWorker) {
      this.renderWorker.postMessage({ type: 'resize', width, height } satisfies RenderWorkerInMessage);
    }
  }

  /** 设置剔除距离（世界单位，面板「渲染距离」滑块；0 = 自动）。 */
  setRenderDistance(dist: number): void {
    this.session?.setCullDistance(dist);
    this.sendRenderPrefsCmd({ kind: 'cull-distance', dist });
  }

  setLightingMode(mode: LightingMode): void {
    this.session?.setLightingMode(mode);
    this.sendRenderPrefsCmd({ kind: 'lighting-mode', mode });
  }

  /** 读当前光照模式（诊断用；转发给共享会话）。 */
  getLightingMode(): LightingMode {
    return this.session?.getLightingMode() ?? 'baked';
  }



  // ── 出帧探针（验证仪器；只往 globalThis 挂一个对象，不参与渲染逻辑）──────────────────
  /**
   * 安装 `globalThis.__vbspFrameProbe`：给外部自动化脚本提供「确定性相机位姿」与「lightmap 运行时
   * 状态」的读取口。
   *
   * 用途：A/B 出帧对比要求同一相机位姿可复现。相机在 `tick` 里被钉在主线程物理状态上，只靠 spawn
   * 默认朝向时视野里大量是天空与远景，地图表面占比不可控。本探针用 `setHoldPoint`（生产路径里的
   * 「按住 C 读点」机制：`tick` 每帧把物理写回该位姿）把相机确定性地锁住。
   *
   * 生产路径零影响：只有显式调用 `applyPose` 才会冻结；正常游玩不触发。
   */
  installFrameProbe(): void {
    const self = this;
    const probe = {
      /** 物理、场景与相机是否都已就绪（脚本据此判断探针可用时机）。 */
      get ready(): boolean {
        return self.predReady && (self.scene !== null || self.renderMode === 'worker') && self.camera !== null;
      },
      /**
       * 预测物理世界句柄（验证仪器）：给行为回放脚本直接读写 `set_state` /
       * `set_teleport_player_name` / `tick` 的能力，用于隔离「引擎行为」与「实体→权威转发链路」。
       * 与 debug 端的 `__wsInput.renderer().predPhys` 同口径；不参与生产逻辑。
       */
      get phys(): unknown {
        return self.predPhys;
      },
      /**
       * 模拟实体宿主派发「玩家名变化」回调（验证仪器）：走与生产相同的
       * `onPlayerNameChange` 通道 → app 侧转发给权威 Worker。用于验证转发链路是否接通，
       * 不参与生产逻辑。
       */
      simulatePlayerName(name: string): boolean {
        if (typeof self.onPlayerNameChange !== 'function') return false;
        self.onPlayerNameChange(name);
        return true;
      },
      /**
       * 确定性推进世界若干固定步（验证仪器）：物理 tick + 实体/宿主副作用（`gameplay.update`）。
       * 用于隔离「实体层驱动物理」的行为（加速板/跳跃增幅区/传送门控），不依赖 rAF 与真实输入。
       * 不参与生产逻辑。
       */
      stepWorld(frames: number, dt: number): boolean {
        if (!self.predPhys || !self.gameplay) return false;
        const n = Math.max(0, Math.min(100000, Math.floor(frames)));
        const step = Number.isFinite(dt) && dt > 0 ? dt : 1 / 64;
        for (let i = 0; i < n; i++) {
          self.predPhys.tick(step, 0, 0, 0);
          self.gameplay.update(step);
        }
        return true;
      },
      /** 当前相机的世界位姿（截图可复现性的直接证据；角度已从弧度换回度）。 */
      cameraPose(): {
        pos: [number, number, number];
        yawDeg: number;
        pitchDeg: number;
        fov: number;
        near: number;
        far: number;
      } | null {
        const cam = self.camera;
        if (!cam) return null;
        return {
          pos: [cam.position.x, cam.position.y, cam.position.z],
          yawDeg: +(cam.rotation.y / DEG2RAD).toFixed(4),
          pitchDeg: +(cam.rotation.x / DEG2RAD).toFixed(4),
          fov: cam.fov,
          near: cam.near,
          far: cam.far,
        };
      },
      /** lightmap 施加结果的运行时快照（材质级统计，不做日志推断）。 */
      lightmapState(): {
        meshes: number;
        withLightMapSlot: number;
        withUv2: number;
        uv1Only: number;
        uv2Only: number;
        bothUv: number;
        neitherUv: number;
        hasLightmapTrue: number;
        hasLightmapFalse: number;
        hasLightmapMissing: number;
        atlasName: string | null;
        atlasSize: [number, number] | null;
        lightMapChannels: number[];
        injectedMaterials: number;
        atlasSizeUniformBound: number;
      } | null {
        if (!self.scene) return null;
        let meshes = 0;
        let withLightMapSlot = 0;
        let withUv2 = 0;
        let injectedMaterials = 0;
        let atlasSizeUniformBound = 0;
        let atlasName: string | null = null;
        let atlasSize: [number, number] | null = null;
        let lightMapChannels: number[] = [];
        let uv1Only = 0;
        let uv2Only = 0;
        let bothUv = 0;
        let neitherUv = 0;
        let hasLightmapFalse = 0;
        let hasLightmapTrue = 0;
        let hasLightmapMissing = 0;
        self.scene.traverse((obj) => {
          const m = obj as THREE.Mesh;
          if (!m.isMesh) return;
          meshes++;
          const g1 = !!m.geometry?.getAttribute('uv1');
          const g2 = !!m.geometry?.getAttribute('uv2');
          if (g2) withUv2++;
          if (g1 && g2) bothUv++;
          else if (g1) uv1Only++;
          else if (g2) uv2Only++;
          else neitherUv++;
          // 与 applyLightmapToMeshes 同口径：primitive 的 extras 落在 geometry.userData
          // （GLTFLoader 的 assignExtrasToUserData 写进 geometry），故 geometry 优先于 mesh
          const hlGeom = (m.geometry?.userData as { hasLightmap?: unknown } | undefined)?.hasLightmap;
          const hlMesh = (m.userData as { hasLightmap?: unknown }).hasLightmap;
          const hl = hlGeom !== undefined ? hlGeom : hlMesh;
          if (hl === false) hasLightmapFalse++;
          else if (hl === true) hasLightmapTrue++;
          else hasLightmapMissing++;
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (const mat of mats) {
            if (!mat) continue;
            const lm = (mat as unknown as { lightMap?: THREE.Texture | null }).lightMap;
            if (!lm) continue;
            withLightMapSlot++;
            const ch = (lm as unknown as { channel?: number }).channel;
            if (typeof ch === 'number' && !lightMapChannels.includes(ch)) lightMapChannels.push(ch);
            if (!atlasName) {
              atlasName = lm.name ?? null;
              const img = lm.image as { width?: number; height?: number } | undefined;
              if (img?.width && img?.height) atlasSize = [img.width, img.height];
            }
            // 注入标记：injectLightmapShader 在 onBeforeCompile 里留下的痕迹
            if ((mat as unknown as { __vbspLightmapInjected?: boolean }).__vbspLightmapInjected) {
              injectedMaterials++;
            }
            if (
              (mat as unknown as { __vbspLightmapUniformBound?: boolean }).__vbspLightmapUniformBound
            ) {
              atlasSizeUniformBound++;
            }
          }
        });
        return {
          meshes,
          withLightMapSlot,
          withUv2,
          uv1Only,
          uv2Only,
          bothUv,
          neitherUv,
          hasLightmapTrue,
          hasLightmapFalse,
          hasLightmapMissing,
          atlasName,
          atlasSize,
          lightMapChannels,
          injectedMaterials,
          atlasSizeUniformBound,
        };
      },
      /**
       * 直读前 3 个 ambient 注入材质的 cube 值（mesh 或父节点 userData）与注入记录。
       * 「cube 取值是否真的影响画面」这类定位用的仪器。
       */
      ambientProbe(): unknown {
        if (!self.scene) return { count: 0, samples: [], note: 'no scene' };
        const found: unknown[] = [];
        const seen = new Set<THREE.Material>();
        self.scene.traverse((obj) => {
          const m = obj as THREE.Mesh;
          if (!m.isMesh || found.length >= 3) return;
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (const mat of mats) {
            if (seen.has(mat)) continue;
            const inject = (
              mat as unknown as { __vbspAmbientInject?: unknown }
            ).__vbspAmbientInject;
            if (!inject) continue;
            seen.add(mat);
            const own = (m.userData as { ambientCube?: number[] }).ambientCube ?? [];
            const parent = (m.parent?.userData as { ambientCube?: number[] }).ambientCube ?? [];
            const cube = own.length ? own : parent;
            found.push({
              cubeHead: cube.slice(0, 6).map((v) => +(+v).toFixed(6)),
              ownLen: own.length,
              parentLen: parent.length,
              inject,
            });
            break;
          }
        });
        return { count: found.length, samples: found };
      },
      /**
       * 应用确定性位姿并冻结物理（冻结机制见本方法上方说明）。
       * `spawn`：回出生点并保持出生朝向；
       * `surface`：回出生点后把 pitch 压到 -35°（俯视地表，能直接看出 lightmap 是否参与画面），
       * 再用 `setHoldPoint` 冻结；其余取值返回失败原因。
       */
      async applyPose(
        preset: string,
      ): Promise<{ ok: boolean; why?: string; preset?: string; pose?: unknown }> {
        if (!self.predPhys || !self.scene) return { ok: false, why: '场景/物理未就绪' };
        if (preset === 'spawn') {
          self.holdPoint = null;
          self.predPhys.respawn();
          await new Promise((r) => setTimeout(r, 400));
          return { ok: true, preset, pose: probe.cameraPose() };
        }
        if (preset !== 'surface') return { ok: false, why: `未知位姿预设：${preset}` };

        // 先回出生点，再把 pitch 压到 -35°（俯视地表）
        self.holdPoint = null;
        self.predPhys.respawn();
        await new Promise((r) => setTimeout(r, 400));
        const st = self.predPhys.state() as {
          posX: number; posY: number; posZ: number;
          yaw: number; eyeHeight: number;
        };
        const PITCH_DEG = -35;
        const freeze = {
          x: st.posX,
          y: st.posY,
          z: st.posZ,
          yaw: st.yaw,
          pitch: PITCH_DEG,
          onGround: true,
        };
        // setHoldPoint 是生产路径里的机制（按住 C 读点）：tick 每帧覆盖位姿并把速度归零 ⇒
        // 相机被确定性地锁在该位姿
        self.setHoldPoint(freeze);
        await new Promise((r) => setTimeout(r, 600));
        return { ok: true, preset, pose: probe.cameraPose() };
      },
      /** 解除冻结（脚本收尾用）。 */
      release(): void {
        self.holdPoint = null;
      },

      /**
       * 「假亮」判别器：把所有 lightMap 纹理的 image 换成同色常量图。
       *
       * 用途：若画面亮度随之变得均匀（方差塌缩）⇒ 明暗来自 lightmap 采样；若画面几乎不变 ⇒ 明暗来自
       * 贴图与几何，lightmap 未真正参与。纯验证手段，不参与生产逻辑。
       */
      replaceAtlasWithConstant(r: number, g: number, b: number): { replaced: number } {
        if (!self.scene) return { replaced: 0 };
        let replaced = 0;
        const seen = new Set<THREE.Texture>();
        self.scene.traverse((obj) => {
          const m = obj as THREE.Mesh;
          if (!m.isMesh) return;
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (const mat of mats) {
            if (!mat) continue;
            const lm = (mat as unknown as { lightMap?: THREE.Texture | null }).lightMap;
            if (!lm || seen.has(lm)) continue;
            seen.add(lm);
            const w = (lm.image as { width?: number } | undefined)?.width ?? 4;
            const h = (lm.image as { height?: number } | undefined)?.height ?? 4;
            const buf = new Uint8Array(w * h * 4);
            for (let i = 0; i < w * h; i++) {
              buf[i * 4] = r;
              buf[i * 4 + 1] = g;
              buf[i * 4 + 2] = b;
              buf[i * 4 + 3] = 128; // α=128：解码端 exp = 128*255/255−128 = 0 ⇒ 亮度倍数 2^0 = 1
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              const img = ctx.createImageData(w, h);
              img.data.set(buf);
              ctx.putImageData(img, 0, 0);
            }
            lm.dispose();
            lm.image = canvas;
            lm.needsUpdate = true;
            replaced++;
          }
        });
        return { replaced };
      },
      /** 外部自动化脚本：注入一帧输入（与真实键鼠同一条 `feedInput` 通道），
       *  用于量「移动/转视角时」的帧率（静止帧率会掩盖逐帧重排、上传、剔除开销）。 */
      drive(dx: number, dy: number, mask = 0): void {
        self.feedInput(dx, dy, mask);
      },
    };
    (globalThis as unknown as { __vbspFrameProbe?: unknown }).__vbspFrameProbe = probe; installPoseEntry({ applyPose: (p) => { self.setHoldPoint({ x: p.pos[0], y: feetFromCameraPose(p)[1], z: p.pos[2], yaw: p.yawDeg, pitch: p.pitchDeg, onGround: true }); }, readPose: () => cameraPoseOf(self.camera), releasePose: () => { self.holdPoint = null; } }, 'game'); (globalThis as unknown as { __vbspTextureQuality?: (q: 'original' | 'mini') => Promise<void> }).__vbspTextureQuality = (q) => self.applyTextureQuality(q); (globalThis as unknown as { __vbspSpeedCap?: () => number | null }).__vbspSpeedCap = () => self.speedCapApplied;
  }
}
