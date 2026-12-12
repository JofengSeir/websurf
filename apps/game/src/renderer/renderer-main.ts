/** `apps/game` 主线程渲染器：主线程是唯一权威（物理、相机、场景与光照都在本线程）， Worker 只在 `renderMode === 'worker'` 时跑 OffscreenCanvas 渲染。 */

import * as THREE from 'three';
import { PhysWorld, mosaic_decode, initSync } from '../../pkg/websurf_wasm.js';
import { LOCKED_TICK_RATE, type RuntimeConfig } from '../config.js';
import type { SceneDataMessage } from '../../../../src/ts-shared/world/scene-data.js';
import { KEY_MASK } from '../../../../src/ts-shared/input/key-mask.js';
import { base64ToBytes } from '../../../../src/ts-shared/wasm/loader.js';
import { reportInjectStatsOnce } from '../../../../src/renderer-shared/scene/inject-stats.js';
import type { LightingMode } from '../../../../src/renderer-shared/shader/lightmap-shader.js';
import { applyLightingPresentation, type RenderLightingPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { installGameFrameProbe } from '../../../../src/renderer-shared/render/frame-probe.js';
import { RenderSession } from '../../../../src/renderer-shared/scene/render-session.js';
import { collectLaserBeams } from '../../../../src/renderer-shared/scene/lasers.js';
import { readRenderPrefs, type RenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { optimizeFlags, setOptimizeFlags as setSharedOptimizeFlags, type OptimizeFlags } from '../../../../src/renderer-shared/config/optimize-flags.js';
import { FramePacer, installPacingDiag } from '../../../../src/renderer-shared/render/frame-pacer.js';
import {
  createRenderSabViews,
  isRenderWorkerBusy,
  readRenderTelemetry,
  RENDER_FLAG_HIDDEN,
  RENDER_FLAG_LOW_REFRESH,
  RENDER_FLAG_PRED_READY,
  RENDER_FLAG_RUNNING,
  RENDER_SAB_BYTES,
  requestRenderFrame,
  resetRenderFrameSync,
  writeRenderPose,
  type RenderEntityCmd,
  type RenderPrefsCmd,
  type RenderSabViews,
  type RenderTelemetryScratch,
  type RenderWorkerInMessage,
  type RenderWorkerOutMessage,
} from '../../../../src/renderer-shared/render/render-sab.js';
import { BrushEntityVisibility } from '../../../../src/renderer-shared/scene/brush-entity-visibility.js';
import {
  createPlayerPresentation,
  type PlayerPresentation,
} from '../../../../src/ts-shared/app/player-presentation.js';
import { createSimClock, type SimClock, type SimClockStats } from '../../../../src/ts-shared/app/sim-clock.js';
import {
  RendererMainBase,
  buildPhysWorldData,
  computeCameraPhaseAlpha,
  type CameraState,
  type RendererWorldData,
} from '../../../../src/ts-shared/app/renderer-main-base.js';
import { M_YAW } from '../../../../src/ts-shared/input/input-layer.js';
import { Variant } from '../../../../src/ts-shared/entity/variant.js';
import type { EntityEvent } from '../../../../src/ts-shared/entity/types.js';

const DEG2RAD = Math.PI / 180;
/** 视觉俯仰钳制（度）：与 Rust `player::PITCH_CLAMP`（89）一致。 */
const VIEW_PITCH_CLAMP = 89;

/** 主线程渲染器（职责与数据流见文件头）；实例由 `apps/game/src/app.ts` 创建并驱动。 */
export class RendererMain extends RendererMainBase {
  /** 三端唯一渲染会话（`init` 建）：renderer/scene/camera 与所有共享渲染步骤都在里面。 */
  /** 会话字段的本地别名（物理/探针/回放既有读点；只读，不另建实例）。 */
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  /** brush 实体（func_brush / func_wall_toggle / func_door 等）的合并几何可见性。 */
  private camera: THREE.PerspectiveCamera | null = null;
  /** `usePressed` 的复用前向向量（每帧 +use 不分配新对象）。 */
  private readonly _useDir = new THREE.Vector3();
  /** 运行时配置（`init` 注入）：纹理画质、FOV 等端内配置。 */
  private config!: RuntimeConfig;

  /** rAF 句柄（`start` 写入、`stop` 取消）；0 = 当前没有在途回调。 */
  private rafId = 0;
  /** rAF 循环开关（`tick` 用它判断是否续帧）。 */
  private running = false;

  // 主线程唯一物理线
  /** 主线程物理实例（`buildPredictionWorld` 建、`disposeScene` 置空）：世界、碰撞、传送、死亡判定都在它内部，`tick` 每帧推进一次。 */
  private predPhys: PhysWorld | null = null;
  /** 主线程物理是否就绪（`tick` 的物理分支由它把关）。 */
  private predReady = false;
  /** 按住 C 读点时的冻结目标（非空即冻结中：`tick` 每帧把物理写回该位姿并把速度清零）。 */
  private holdPoint: {
    x: number; y: number; z: number;
    yaw: number; pitch: number;
    onGround: boolean;
  } | null = null;
  private readonly _inputScratch = { keys: 0, dx: 0, dy: 0 };
  private readonly _planRun = { run: true };
  private readonly _planSkip = { run: false };
  /** 主线程「预测呈现」同意循环（共享 `player-presentation`）：dt 时基、喂输入给主线程物理、消费物理事件、读状态、摆相机、推进实体运行期——与 debug 共用同一份序列。 */
  private presentation: PlayerPresentation | null = null;

  /** 计算频率上限（Hz）：固定步长模拟时钟每秒泵多少次「计算步」，主线程两种权威模式都用它。 */
  private lastEntityIoJson: string | undefined = undefined;

  // 视觉线（计算步频率）与物理线（physics.tickRate）分离
  /** 上上一步物理的眼位（供 vsync 回溯插值用）。 */
  /** 上一步物理的眼位（视觉线在上一份与当前份之间插值；传送/重生时置空强制贴齐）。 */
  /** 最新一步物理的眼位（`applyCamera` 每个物理步写入）。 */
  private workerBusySkipped = 0;
  private readonly pacer: FramePacer;
  /** `cameraCur` 对应的墙钟毫秒（插值分母使用有效物理频率）。 */

  /** 固定步长模拟时钟（共享 `sim-clock`）：把「计算」从 rAF 解耦——rAF 只负责渲染，时钟以 `1/computeRateCap` 泵计算步。 */
  private simClock: SimClock | null = null;

  /** 主线程单权威物理的固定步长累加器（秒）：simClock 按 computeRateCap 泵，物理只在累计时间 ≥ 1/physics.tickRate 时步进，余量留到下一次，避免 1000Hz 计算改变 64tick 手感。 */

  /** 待跑一次的注入生效性统计（`applyLightmap` 施加成功时置位、`tick` 在首帧 `renderer.render` 之后消费一次）。 */
  private pendingInjectReport = false;
  /** 注入生效性统计是否已跑（幂等保护，跨地图由 `disposeScene` 复位）。 */
  private injectReported = false;

  // Source 实体运行期（共享宿主）
  /** 实体副作用宿主（`src/ts-shared/gameplay/entity-gameplay.ts`）：装配 `EntitySystem`、把实体 I/O 落到渲染物理线并转发给权威 Worker、维护跳跃增幅区与玩家名门控。 */

  /** 默认跳高（HU）：由 config 的 `jumpSpeed²/(2·gravity)` 反推（与共享 `params.ts` 同式），「跳跃增幅区」离开时用这个值把跳高压回去；未 init 前保持 Rust 默认 57。 */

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

  constructor(
    renderMode: 'main' | 'worker' = 'main',
  ) {
    super();
    this.renderMode = renderMode;
    this.pacer = new FramePacer({ renderMode, supportsLatent: true });

    // 主线程物理/呈现同意循环：序列与 debug 共用一份（`src/ts-shared/app/player-presentation.ts`）。
    this.presentation = createPlayerPresentation({
      phys: () => this.predPhys,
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
      hooks: {
        beginFrame: () => (this.predReady && this.predPhys !== null ? this._planRun : this._planSkip),
        beforeTick: () => {},
        afterTick: () => {
          // 冻结分支：把物理写回存点位姿（位置/朝向 = 存点，速度 = 0，着地 = 存点值），
          // 悬停到解除（`releaseHoldPoint`）。
          if (this.holdPoint) {
            const h = this.holdPoint;
            this.predPhys?.set_state(h.x, h.y, h.z, h.yaw, h.pitch, 0, 0, 0, h.onGround);
            return true;
          }
          return false;
        },
        onPhysEvent: (event) => {
          const ev = event as { kind?: string } | null;
          if (ev && (ev.kind === 'teleport' || ev.kind === 'death')) {
            this.snapCamera();
          }
        },
        applyCamera: (st) => {
          if (!this.camera) return;
          const next = this.takeCameraSlot();
          next.x = st.posX;
          next.y = st.posY + st.eyeHeight;
          next.z = st.posZ;
          next.yaw = st.yaw;
          next.pitch = st.pitch;
          const now = performance.now();
          const prev = this.cameraCur;
          const snapped = !prev || this.shouldSnapCamera(prev, next, now);
          if (snapped) {
            this.cameraPrev2 = next;
            this.cameraPrev = next;
          } else {
            this.cameraPrev2 = this.cameraPrev ?? prev;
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

    // 固定步长模拟时钟：正常游玩时由它按 computeRateCap 泵计算步，rAF 只负责渲染（`tick` 不再调 `presentation.update`）；物理未就绪时 step 内部让路。
    this.simClock = createSimClock({
      step: (dt) => this.stepFixedSimulation(dt),
      getTargetHz: () => this.computeRateCap,
      getCapHz: () => this.computeRateCap,
      maxPumpMs: 1.5,
    });
  }

  /** 物理固定步进频率：主线程单权威模式取 `physics.tickRate`（48–128，锁定态 64）； worker 双线的预测线每个计算步推进一步，因此返回 `computeRateCap`（相机插值同口径）。 */
  private physicsTickHz(): number {
    const hz = this.config?.physics.tickRate;
    return Number.isFinite(hz) && hz > 0 ? hz : LOCKED_TICK_RATE;
  }

  /** 模拟时钟统计（HUD 用）：物理未就绪时返回 null，让 HUD 显示「—」。 */
  get simClockStats(): SimClockStats | null {
    if (!this.predReady) return null;
    return this.simClock?.stats ?? null;
  }

  /** 当前生效的横向限速（诊断/验收用；null = 尚未装配实体宿主或未下发）。 */
  get speedCapApplied(): number | null {
    return this.gameplay?.speedCapApplied ?? null;
  }

  /** 视觉/呈现线：每个计算步（默认 1000Hz）独立推进，和 64tick 物理完全解耦。 */
  private stepVisual(now: number, overshootSec = 0): void {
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
    this.updateCamera(now, overshootSec);
  }

  /** 固定步长模拟步（`sim-clock` 的 step 回调）：物理未就绪时让路，避免空转推进时基；页面隐藏时不推进（时钟不依赖 rAF，后台泵帧只会空烧 CPU，欠账由时钟截顶丢弃）。 */
  private stepFixedSimulation(dt: number): void {
    if (!this.running || !this.predReady || !this.predPhys) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const presentation = this.presentation;
    if (!presentation) return;

    // 视觉线先跑：即使本计算步没有物理步，视角/相机也按 1000Hz 更新；先消费视觉增量，
    // 物理随后消费同一份 pendingDx/Dy 时 applyCamera 会回到同一角度，不会重复叠加。
    const now = performance.now();
    this.stepVisual(now);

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
    if (steps > 0) this.updateCamera(now);
  }

  /** 渲染前钩子：由 app.ts 注入按键、Q/E 转向与滚轮跳采样，确保在同帧渲染前入队。 */
  onBeforeRender: ((now: number) => void) | null = null;

  /** 场景装载完成回调（`loadScene` 用场景包围盒最小 Y 调用一次）；`apps/game/src/app.ts` 注册它并转成 `setDeathY`。 */
  onSceneLoaded: ((deathThresholdY: number) => void) | null = null;

  /** 实体系统观测回调：I/O 输入、宿主副作用请求都会送到这里（缺省丢弃）。 */
  onEntityEvent: ((event: EntityEvent) => void) | null = null;

  /** 地图聊天文本回调（`point_servercommand` / `point_clientcommand` 的 `say ...`）。 */
  onChatMessage: ((text: string) => void) | null = null;

  /** 地图 `servercommand` 映射出的物理参数（`sv_airaccelerate` / `sv_enablebunnyhopping` 等）。 */
  onMapPhysicsParam: ((name: string, value: number | boolean) => void) | null = null;

  /** 建共享渲染会话并保留 renderer/scene/camera 别名；必须在 `loadScene` 之前调用。 */
  init(canvas: HTMLCanvasElement, width: number, height: number, dpr: number, config: RuntimeConfig): void {
    this.config = config;
    // 计算帧率上限取独立参数 `physics.computeRateCap`（不是 `physics.tickRate`：
    // 后者是权威物理步长/难度，48–128）；默认 1000Hz，面板可改（48–2000）。
    this.setComputeRateCap(config.physics.computeRateCap);
    // 默认跳高由面板参数反推（与 debug 端和共享 `params.ts` 的 jump_height 同式）；
    // 缺省留 57 是为了 init 之前就调用 `setupGameplay` 的异常路径。
    const p = config.physics;
    this.defaultJumpHeight = p.gravity > 0
      ? (p.jumpSpeed * p.jumpSpeed) / (2 * p.gravity)
      : 52.5625;
    if (this.renderMode === 'worker') {
      this.renderSab = new SharedArrayBuffer(RENDER_SAB_BYTES);
      this.renderSabViews = createRenderSabViews(this.renderSab);
      resetRenderFrameSync(this.renderSabViews);
      const offscreen = canvas.transferControlToOffscreen();
      const worker = new Worker('./render-worker.js', { type: 'module' });
      this.renderWorker = worker;
      worker.onmessage = (e: MessageEvent<RenderWorkerOutMessage>) => {
        const msg = e.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (msg.glAttrs) this.pacer.setGlAttrs(msg.glAttrs);
        } else if (msg.type === 'scene-loaded') {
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
        optimize: { ...optimizeFlags() },
      };
      worker.postMessage(initMsg, [offscreen]);
      this.camera = new THREE.PerspectiveCamera(readRenderPrefs().camera.fov, width / Math.max(height, 1), 7, 100000);
      this.camera.position.set(0, 100, 0);
      (globalThis as { __vbspWorkerStats?: () => Promise<unknown> }).__vbspWorkerStats = () => this.getWorkerStats();
      installPacingDiag(this.pacer, () => ({ workerBusySkipped: this.workerBusySkipped }));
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
    this.pacer.setGlAttrs(this.session.getContextAttributes());
    installPacingDiag(this.pacer, () => ({ workerBusySkipped: this.workerBusySkipped }));
  }

  /** 装载一张地图到渲染场景：GLB → 场景（摘灯 → lightmap → 分块合并 → 受光材质终扫 → 预编译）→ 相机 near/far → PVS/LOD 注册 → 剔除距离 → `onSceneLoaded` → 画质 manifest 与当前档位。 */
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
      this.lastEntityIoJson = data.entityIoJson;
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
    // brush 实体可见性索引必须在 `setupGameplay` 之前建：实体装载期 logic_auto 等
    // 可能立刻触发 brush 开关，晚建会把首批事件判成「未定位」丢掉（debug 端同序）。
    this.brushVisibility?.dispose();
    this.brushVisibility = new BrushEntityVisibility();
    this.brushVisibility.build(this.scene);
    this.setupGameplay(data.entityIoJson);
  }

  /** 从宿主按名字注入一条输入（调试 / 未来 +use 接线的入口）。 */
  entityFireInput(target: string, inputName: string, parameter?: string): number {
    const system = this.gameplay?.system;
    if (!system) return 0;
    const value = parameter === undefined ? Variant.void() : Variant.fromString(parameter);
    return system.acceptInputOn(target, inputName, value);
  }

  /** 玩家 `+use`（F 键）：从相机视线找 `reach` 内最近的可交互实体并触发。 */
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
      this.syncRenderPrefs(readRenderPrefs());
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
    this.pacer.resetTiming();
    this.syncPoseToSab();
    this.simClock?.stop();
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  /** 释放当前地图：摘除并释放 BSP 场景根（`userData.isBspModel` 的子树）、清 PVS/LOD 与主线程物理、丢弃待喂输入、复位注入统计开关与呈现循环时基。 */
  disposeScene(): void {
    this.pacer.cancelPending();
    // 实体副作用宿主（含实体系统）先释放：持有玩家实体与 I/O 队列，换图必须重建
    this.gameplay?.dispose();
    this.gameplay = null;
    // 可见性索引持有旧场景的几何引用/备份，换图前必须恢复并释放（否则旧 buffer 残留退化数据）
    this.brushVisibility?.dispose();
    this.brushVisibility = null;
    this.session?.disposeScene();
    if (this.renderWorker) this.renderWorker.postMessage({ type: 'dispose-scene' } satisfies RenderWorkerInMessage);
    // wasm 句柄显式释放。PhysWorld 持有 WASM 线性内存，只把 JS 引用置空不会归还堆，
    // 反复换图会持续增长 wasm 内存；free 后该实例不能再被使用（下方同步清空引用）。
    this.predPhys?.free();
    this.predPhys = null;
    // 换图清掉按 C 冻结的位姿：holdPoint 是旧地图坐标，残留会让新图首帧被拉回旧图位置。
    this.holdPoint = null;
    this.predReady = false;
    this.physicsAccumulator = 0;
    this.snapCamera();
    // 复位物理帧时基（共享呈现循环持有 lastTickMs）。
    this.presentation?.resetTimebase();
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    // 换图：注入生效性统计要对新场景重跑（否则第二张图不再报告注入状态）
    this.pendingInjectReport = false;
    this.injectReported = false;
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
    if (this.renderMode === 'worker') this.syncRenderPrefs(readRenderPrefs());
  }

  applyLighting(patch: Partial<RenderLightingPrefs>): void {
    applyLightingPresentation(patch);
    this.sendRenderPrefsCmd({ kind: 'lighting', patch });
    if (this.renderMode === 'worker') this.syncRenderPrefs(readRenderPrefs());
  }

  syncRenderPrefs(prefs: RenderPrefs): void {
    this.sendRenderPrefsCmd({ kind: 'render-prefs', prefs });
  }

  setOptimizeFlags(flags: Partial<OptimizeFlags>): void {
    setSharedOptimizeFlags(flags);
    this.sendRenderPrefsCmd({ kind: 'optimize-flags', flags });
  }

  getRenderedFrameCount(): number | null {
    if (this.renderMode !== 'worker' || !this.renderSabViews) return null;
    if (!readRenderTelemetry(this.renderSabViews, this.telemetryScratch)) return null;
    return this.telemetryScratch.frameCount;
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
    const writtenAbsMs = performance.timeOrigin + performance.now();
    if (this.cameraCur && this.cameraPrev && !this.holdPoint && this.simClock?.running) {
      const physStepSec = 1 / this.physicsTickHz();
      const physAccSec = this.physicsAccumulator + this.simClock.pendingMs / 1000;
      writeRenderPose(
        this.renderSabViews,
        this.cameraCur.x,
        this.cameraCur.y,
        this.cameraCur.z,
        this.camera.rotation.y,
        this.camera.rotation.x,
        this.camera.fov,
        this.cameraPrev.x,
        this.cameraPrev.y,
        this.cameraPrev.z,
        physAccSec,
        physStepSec,
        writtenAbsMs,
        flags,
      );
      return;
    }
    writeRenderPose(
      this.renderSabViews,
      this.camera.position.x,
      this.camera.position.y,
      this.camera.position.z,
      this.camera.rotation.y,
      this.camera.rotation.x,
      this.camera.fov,
      this.camera.position.x,
      this.camera.position.y,
      this.camera.position.z,
      1,
      1,
      writtenAbsMs,
      flags,
    );
  }

  // 主线程唯一物理线

  /** 初始化 wasm 模块（`PhysWorld` 与 `mosaic_decode` 同模块，全工程只初始化一次）。 */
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

  /** 建主线程物理世界（唯一物理线：世界 + 碰撞 + 输入 + 传送），并复位呈现循环时基。 */
  buildPredictionWorld(world: RendererWorldData): void {
    const phys = new PhysWorld();
    buildPhysWorldData(phys, world);
    this.predPhys = phys;
    // 物理世界就绪后用 `MASK_SOLID` 口径重新截断 env_laser（共享会话持有光束对象）：
    // 零体积线段扫掠只认实体 brush，触发体 / nodraw / 水面天然被忽略。
    this.session?.setLaserPhysicsTrace((s, e) => {
      const r = phys.debug_line_trace(s.x, s.y, s.z, e.x, e.y, e.z);
      return r[0];
    });
    if (this.renderMode === 'worker' && this.lastEntityIoJson) {
      const beams = collectLaserBeams(this.lastEntityIoJson);
      if (beams.length > 0) {
        const fractions = beams.map((b) => phys.debug_line_trace(b.start.x, b.start.y, b.start.z, b.end.x, b.end.y, b.end.z)[0]);
        this.sendRenderEntityCmd({ kind: 'laser-clips', fractions });
      }
    }
    this.predReady = true;
    this.syncPoseToSab();
    // 新世界从整步开始，不继承上一张图的物理累加余量。
    this.physicsAccumulator = 0;
    // 新世界首帧 dt 取 1/64，不继承上一张图的 rAF 时戳（同 disposeScene 处的说明）
    this.presentation?.resetTimebase();
  }

  /** 物理/视觉输入入队（app 事件回调喂入；dx/dy 为角度增量、keysMask 为键位掩码）。 */
  feedInput(dx: number, dy: number, keysMask: number): void {
    this.viewDx += dx;
    this.viewDy += dy;
    this.pendingDx += dx;
    this.pendingDy += dy;
    const wheelBit = (this.pendingKeys | keysMask) & KEY_MASK.wheelJump;
    this.pendingKeys = (keysMask & ~KEY_MASK.wheelJump) | wheelBit;
  }

  /** 按住 C 读点：登记冻结目标；此后 `tick` 每帧把物理写回该位姿并把速度归零（空中悬停、地面站定）。只写本类字段，不立即改物理；解除见 `releaseHoldPoint`。 */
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

  /** 绑定后的 rAF 回调（`start` 与 `tick` 都把它交给 rAF，避免每次 bind 产生新函数）。 */
  private readonly boundTick = this.tick.bind(this);

  /** 基座 `setSpawnPoints` / `getCurrentVel` 的物理实例入口（字段名各端历史不同，基座只认接口）。 */
  protected getPredictionPhys(): PhysWorld | null {
    return this.predPhys;
  }

  /** 把当前/上一步相机位姿插值到当前精确仿真相位（`physicsAccumulator + simClock.pendingMs - overshootSec`）。 */
  protected override isPoseHeld(): boolean {
    return this.holdPoint !== null;
  }

  private setupGameplay(entityIoJson?: string): void {
    this.setupGameplayHost(entityIoJson, {
      initialUserSpeedCap: this.config.physics.maxHorizontalSpeed,
      onEntityEvent: (event) => this.onEntityEvent?.(event),
      onChatMessage: (text) => this.onChatMessage?.(text),
      onMapPhysicsParam: (name, value) => this.onMapPhysicsParam?.(name, value),
      onRenderEntityCmd: (cmd) => this.sendRenderEntityCmd(cmd),
    });
  }

  protected override updateCamera(_now: number, overshootSec = 0): void {
    const cur = this.cameraCur;
    const cam = this.camera;
    if (!cur || !cam) return;
    const prev = this.cameraPrev;
    const yaw = this.viewInitialized ? this.viewYaw : cur.yaw;
    const pitch = this.viewInitialized ? this.viewPitch : cur.pitch;
    let px = cur.x;
    let py = cur.y;
    let pz = cur.z;

    if (prev && this.simClock?.running) {
      const stepSec = 1 / this.physicsTickHz();
      const clockRemSec = this.simClock.pendingMs / 1000;
      const rawPhaseSec = this.physicsAccumulator + clockRemSec - overshootSec;
      if (Number.isFinite(rawPhaseSec)) {
        if (rawPhaseSec >= 0) {
          const alpha = computeCameraPhaseAlpha(rawPhaseSec, stepSec, this.pacer.isLowRefresh);
          if (alpha !== 1) {
            px = prev.x + (cur.x - prev.x) * alpha;
            py = prev.y + (cur.y - prev.y) * alpha;
            pz = prev.z + (cur.z - prev.z) * alpha;
          }
        } else {
          const prev2 = this.cameraPrev2;
          if (prev2) {
            const alpha = Math.max(0, Math.min(1, 1 + rawPhaseSec / stepSec));
            px = prev2.x + (prev.x - prev2.x) * alpha;
            py = prev2.y + (prev.y - prev2.y) * alpha;
            pz = prev2.z + (prev.z - prev2.z) * alpha;
          } else {
            px = prev.x;
            py = prev.y;
            pz = prev.z;
          }
        }
      }
    }

    // worker 模式 1000Hz 下位姿常与上一次相同：跳过重复的 position/rotation 写入与四元数重算。
    const yawRad = yaw * DEG2RAD;
    const pitchRad = pitch * DEG2RAD;
    const last = this.lastCamPose;
    if (last.x !== px || last.y !== py || last.z !== pz || last.yaw !== yawRad || last.pitch !== pitchRad) {
      cam.position.set(px, py, pz);
      cam.rotation.set(pitchRad, yawRad, 0, 'YXZ');
      last.x = px;
      last.y = py;
      last.z = pz;
      last.yaw = yawRad;
      last.pitch = pitchRad;
    }
    // worker 模式的位姿由 rAF `tick` 的 `{ type: 'render' }` 消息精确投递，SAB 位姿在该模式下
    // 冗余；生命周期调用（start/stop/setHidden/buildPredictionWorld 等）仍各自同步，见调用点。
    if (this.renderMode !== 'worker') this.syncPoseToSab();
  }

  private dispatchWorkerRender(flags: number, countBusySkip: boolean): boolean {
    if (!this.renderWorker || !this.renderSabViews || this.renderHidden || !this.camera) return false;
    if (isRenderWorkerBusy(this.renderSabViews)) {
      if (countBusySkip) this.workerBusySkipped++;
      return false;
    }
    const seq = requestRenderFrame(this.renderSabViews);
    this.renderWorker.postMessage({
      type: 'render',
      seq,
      x: this.camera.position.x,
      y: this.camera.position.y,
      z: this.camera.position.z,
      yawRad: this.camera.rotation.y,
      pitchRad: this.camera.rotation.x,
      fovDeg: this.camera.fov,
      flags,
    } satisfies RenderWorkerInMessage);
    return true;
  }

  /** rAF 渲染回调：先采样本帧键位/Q-E，再立即 pump 一次模拟时钟并刷新视觉线，消除 `setTimeout` 4ms 量化与 rAF 节拍错位导致的重复冻结帧与相位锯齿。 */
  private tick(now: number): void {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.boundTick);
    this.onBeforeRender?.(now);
    if (this.renderMode === 'main' && (!this.renderer || !this.scene || !this.camera)) return;

    const frameNow = performance.now();
    const stepSec = 1 / this.physicsTickHz();
    const pacing = this.pacer.beginRaf(now, frameNow, stepSec);

    const alignOvershoot =
      (globalThis as { __vbspOvershootAlign?: boolean }).__vbspOvershootAlign !== false ? pacing.overshootSec : 0;
    if (this.simClock?.running) {
      this.simClock.pump(frameNow);
      this.stepVisual(frameNow, alignOvershoot);
    } else {
      this.stepVisual(frameNow);
      if (this.presentation?.update(now)) this.updateCamera(performance.now());
    }

    if (this.renderMode === 'worker') {
      if (this.renderWorker && this.renderSabViews && !this.renderHidden && this.camera) {
        if (readRenderTelemetry(this.renderSabViews, this.telemetryScratch)) {
          this.pacer.recordFrameCost(this.telemetryScratch.lastFrameMs);
        }
        let flags = 0;
        if (this.predReady) flags |= RENDER_FLAG_PRED_READY;
        if (this.running) flags |= RENDER_FLAG_RUNNING;
        if (this.renderHidden) flags |= RENDER_FLAG_HIDDEN;
        if (pacing.isLowRefresh) flags |= RENDER_FLAG_LOW_REFRESH;
        this.pacer.dispatch({
          canRun: () => this.running && !this.renderHidden && this.predReady,
          preparePose: (fNow) => {
            if (this.simClock?.running) this.simClock.pump(fNow);
            this.stepVisual(fNow);
          },
          submitMain: () => this.dispatchWorkerRender(flags, true),
        });
      }
      return;
    }

    // 2+3. 共享会话：可见性判定 → 近平面贴墙（隔帧）→ 天空/主世界绘制。
    // 近平面只在物理就绪后探测（物理未就绪时相机停在初始位姿，探测没有意义）。
    const tRender = performance.now();
    this.session?.frame({ updateNearPlane: this.predReady, lowRefresh: pacing.isLowRefresh });
    this.pacer.recordFrameCost(performance.now() - tRender);

    // 3b. 首帧之后跑一次注入生效性统计（此刻材质已编译、onBeforeCompile 的回填已到位）
    if (this.pendingInjectReport && !this.injectReported && this.scene) {
      this.injectReported = true;
      this.pendingInjectReport = false;
      reportInjectStatsOnce(this.scene);
    }
  }

  /** 画布尺寸变化：同步 renderer 尺寸与相机宽高比（高度为 0 时按 1 处理）。 */
  resize(width: number, height: number, dpr?: number): void {
    if (this.camera) {
      this.camera.aspect = width / Math.max(height, 1);
      this.camera.updateProjectionMatrix();
    }
    this.session?.resize(width, height, dpr);
    if (this.renderMode === 'worker' && this.renderWorker) {
      this.renderWorker.postMessage({ type: 'resize', width, height, dpr } satisfies RenderWorkerInMessage);
    }
  }

  /** 设置剔除距离（世界单位，面板「渲染距离」滑块；0 = 自动）。 */
  setRenderDistance(dist: number): void {
    this.session?.setCullDistance(dist);
    this.sendRenderPrefsCmd({ kind: 'cull-distance', dist });
    if (this.renderMode === 'worker') this.syncRenderPrefs(readRenderPrefs());
  }

  setLightingMode(mode: LightingMode): void {
    this.session?.setLightingMode(mode);
    this.sendRenderPrefsCmd({ kind: 'lighting-mode', mode });
    if (this.renderMode === 'worker') this.syncRenderPrefs(readRenderPrefs());
  }

  // 出帧探针（验证仪器；实现见 renderer/frame-probe.ts，不参与渲染逻辑）
  /** 安装 `globalThis.__vbspFrameProbe`（实现外置在 `renderer/frame-probe.ts`）。 */
  installFrameProbe(): void {
    installGameFrameProbe({
      isReady: () =>
        this.predReady && (this.scene !== null || this.renderMode === 'worker') && this.camera !== null,
      isRenderWorkerMode: () => this.renderMode === 'worker',
      phys: () => this.predPhys,
      gameplay: () => this.gameplay,
      scene: () => this.scene,
      camera: () => this.camera,
      respawn: () => {
        this.predPhys?.respawn();
      },
      setHoldPoint: (point) => {
        this.holdPoint = point;
      },
      feedInput: (dx, dy, mask) => this.feedInput(dx, dy, mask),
      applyTextureQuality: (quality) => this.applyTextureQuality(quality),
      speedCapApplied: () => this.speedCapApplied,
    });
  }
}
