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
  readRenderTelemetry,
  RENDER_FLAG_HIDDEN,
  RENDER_FLAG_LOW_REFRESH,
  RENDER_FLAG_PRED_READY,
  RENDER_FLAG_RUNNING,
  RENDER_SAB_BYTES,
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
import { createSimClock, type SimClockStats } from '../../../../src/ts-shared/app/sim-clock.js';
import {
  RendererMainBase,
  buildPhysWorldData,
  type RendererWorldData,
} from '../../../../src/ts-shared/app/renderer-main-base.js';
import { M_YAW } from '../../../../src/ts-shared/input/input-layer.js';
import { Variant } from '../../../../src/ts-shared/entity/variant.js';
import type { EntityEvent } from '../../../../src/ts-shared/entity/types.js';
import type { AttackResult, FrameOverlay, ViewHit, ViewRay } from '../../../../src/renderer-shared/weapon/types.js';
import { WeaponVisuals } from '../../../../src/renderer-shared/weapon/weapon-visuals.js';

/** 视觉俯仰钳制（度）：与 Rust `player::PITCH_CLAMP`（89）一致。 */
const VIEW_PITCH_CLAMP = 89;

/** 主线程渲染器（职责与数据流见文件头）；实例由 `apps/game/src/app.ts` 创建并驱动。 */
export class RendererMain extends RendererMainBase {
  /** 共享渲染会话的本地别名（`init` 建会话；物理/探针/回放既有读点；只读，不另建实例）。 */
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private frameOverlay: FrameOverlay | null = null;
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
  private readonly _inputScratch = { keys: 0, dx: 0, dy: 0 };
  private readonly _planRun = { run: true };
  private readonly _planSkip = { run: false };
  /** 主线程「预测呈现」同源循环（共享 `player-presentation`）：dt 时基、喂输入给主线程物理、消费物理事件、读状态、摆相机、推进实体运行期——与 debug 共用同一份序列。 */
  private presentation: PlayerPresentation | null = null;

  private lastEntityIoJson: string | undefined = undefined;
  private readonly pacer: FramePacer;

  /** 待跑一次的注入生效性统计（`applyLightmap` 施加成功时置位、`tick` 在首帧 `renderer.render` 之后消费一次）。 */
  private pendingInjectReport = false;
  /** 注入生效性统计是否已跑（幂等保护，跨地图由 `disposeScene` 复位）。 */
  private injectReported = false;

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
    this.pacer = new FramePacer({ renderMode });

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
        afterTick: () => this.applyPracticeHold(),
        onPhysEvent: (event) => {
          const ev = event as { kind?: string } | null;
          if (ev && (ev.kind === 'teleport' || ev.kind === 'death')) {
            this.snapCamera();
          }
        },
        applyCamera: (st) => {
          if (this.camera) this.recordCameraSample(st, performance.now());
        },
      },
    });

    // 固定步长模拟时钟：正常游玩时由它按 computeRateCap 泵计算步，rAF 只负责渲染（模拟时钟未运行时 `tick` 才回退 `presentation.update`）；物理未就绪时 step 内部让路。
    this.simClock = createSimClock({
      step: (dt) => this.stepFixedSimulation(dt),
      getTargetHz: () => this.computeRateCap,
      getCapHz: () => this.computeRateCap,
      maxPumpMs: 1.5,
    });
  }

  /** 物理固定步进频率：取 `physics.tickRate`（48–128，锁定态 64）；相机插值同口径。 */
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

  /** 视觉/呈现线：每个计算步（默认 1000Hz）独立推进，和固定 tick 物理完全解耦。 */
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

    // 主线程单权威：计算时钟按 computeRateCap 泵（HUD 显示 1000Hz），但 PhysWorld 只在
    // 累计到 1/tickRate 时步进；用固定 dt 推进，保持固定 tick 物理的加速/滑行/连跳手感。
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

  /** 建共享渲染会话并保留 renderer/scene/camera 别名；必须在 `loadScene` 前调用。 */
  init(canvas: HTMLCanvasElement, width: number, height: number, dpr: number, config: RuntimeConfig): void {
    this.config = config;
    // 计算帧率上限取独立参数 `physics.computeRateCap`（不是 `physics.tickRate`：
    // 后者是权威物理步长/难度，48–128）；默认 1000Hz，面板可改（48–2000）。
    this.setComputeRateCap(config.physics.computeRateCap);
    // 默认跳高由面板参数反推（与 debug 端和共享 `params.ts` 的 jump_height 同式）；
    // 缺省留 57 是为了 init 前就调用 `setupGameplay` 的异常路径。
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
      installPacingDiag(this.pacer);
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
    installPacingDiag(this.pacer);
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
    // brush 实体可见性索引必须在 `setupGameplay` 前建：实体装载期 logic_auto 等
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

  /** 玩家开火（左键）：从相机视线对最近的可受击实体造成伤害（Boss / 破坏物 / 射击按钮）。 */
  attackPressed(damage = 25, reach = 4096): number {
    return this.attackAttempt(damage, reach).hit;
  }

  /** 核心武器控制器用的开火尝试：未就绪或玩家死亡时 `fired=false`，不扣弹也不反馈。 */
  attackAttempt(damage = 25, reach = 4096): AttackResult {
    if (!this.camera || !this.gameplay || !this.gameplay.playerAlive) return { fired: false, hit: 0 };
    this._useDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const eye: [number, number, number] = [this.camera.position.x, this.camera.position.y, this.camera.position.z];
    const dir: [number, number, number] = [this._useDir.x, this._useDir.y, this._useDir.z];
    return { fired: true, hit: this.gameplay.damageFromView(eye, dir, damage, reach) };
  }

  /** 当前第一人称相机的世界空间视图基。 */
  getViewRay(): ViewRay | null {
    if (!this.camera) return null;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion).normalize();
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion).normalize();
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion).normalize();
    const origin = this.camera.position;
    return {
      origin: [origin.x, origin.y, origin.z],
      forward: [forward.x, forward.y, forward.z],
      right: [right.x, right.y, right.z],
      up: [up.x, up.y, up.z],
    };
  }

  /** 沿当前视线查询静态世界表面；worker 模式主线程无场景，返回 null。 */
  raycastView(maxDistance = 4096): ViewHit | null {
    return this.session?.raycastView(maxDistance) ?? null;
  }

  /** 注册/注销主场景渲染之后的第一人称叠加层。 */
  setFrameOverlay(callback: FrameOverlay | null): void {
    this.frameOverlay = callback;
  }

  /** 主线程渲染器存在时使用 Three 构建枪模；worker 模式由 Worker 出画面，主线程不重复绘制。 */
  protected createWeaponVisuals(): WeaponVisuals | null {
    return this.renderMode === 'main' && this.renderer ? new WeaponVisuals() : null;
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
    // 实体副作用宿主（含实体系统）先释放：持有玩家实体与 I/O 队列，换图必须重建
    this.gameplay?.dispose();
    this.gameplay = null;
    this.disposeCoreFeatures();
    this.frameOverlay = null;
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
    if (this.pacer.isLowRefresh) flags |= RENDER_FLAG_LOW_REFRESH;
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
    // 新世界首帧 dt 取 1/64，不继承上一张图的 rAF 时戳。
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
    // 视角直通：worker 自驱动模式下鼠标增量立即刷入 SAB，不等下一拍主线程 rAF 或物理步。
    if (this.renderMode === 'worker' && (dx !== 0 || dy !== 0) && this.running && this.viewInitialized && !this.holdPoint) {
      this.stepVisual(performance.now());
    }
  }

  /** 绑定后的 rAF 回调（`start` 与 `tick` 都把它交给 rAF，避免每次 bind 产生新函数）。 */
  private readonly boundTick = this.tick.bind(this);

  /** 基座 `setSpawnPoints` / `getCurrentVel` 等物理同步方法读取的物理实例（基座只认结构接口）。 */
  protected getPredictionPhys(): PhysWorld | null {
    return this.predPhys;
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
    const cam = this.camera;
    if (!cam || !this.cameraCur) return;
    if (this.sampleCameraPose(this.physicsTickHz(), overshootSec)) {
      const pose = this.lastCamPose;
      cam.position.set(pose.x, pose.y, pose.z);
      cam.rotation.set(pose.pitch, pose.yaw, 0, 'YXZ');
    }
    // 无锁双环路：worker 自驱动 rAF 直接从 SAB 读最新位姿并插值，零 postMessage 乒乓。
    this.syncPoseToSab();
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

    if (this.simClock?.running) {
      this.simClock.pump(frameNow);
      this.stepVisual(frameNow, pacing.overshootSec);
    } else {
      this.stepVisual(frameNow);
      if (this.presentation?.update(now)) this.updateCamera(performance.now());
    }

    if (this.renderMode === 'worker') {
      // Worker 独立跑 self.requestAnimationFrame 并从 SAB 无锁读位姿，主线程不再发逐帧 render 消息。
      this.syncPoseToSab();
      return;
    }

    this.session?.frame({ updateNearPlane: this.predReady, lowRefresh: pacing.isLowRefresh });
    if (this.frameOverlay) this.renderFrameOverlay();

    // 首帧材质编译完成后统计注入结果。
    if (this.pendingInjectReport && !this.injectReported && this.scene) {
      this.injectReported = true;
      this.pendingInjectReport = false;
      reportInjectStatsOnce(this.scene);
    }
  }

  /** 主场景渲染完成后用同一个 WebGLRenderer 绘制第一人称枪模；必须恢复自改的 renderer 状态。 */
  private renderFrameOverlay(): void {
    const renderer = this.renderer;
    const callback = this.frameOverlay;
    if (!renderer || !callback) return;
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    try {
      renderer.setRenderTarget(null);
      renderer.autoClear = false;
      renderer.clearDepth();
      callback(renderer);
    } catch (err) {
      this.frameOverlay = null;
      console.error('[render] 第一人称叠加渲染失败，已停用回调：', err);
    } finally {
      renderer.autoClear = previousAutoClear;
      renderer.setRenderTarget(previousTarget);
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

  // 出帧探针（验证仪器；实现见 src/renderer-shared/render/frame-probe.ts，不参与渲染逻辑）
  /** 安装 `globalThis.__vbspFrameProbe`（实现外置在 `src/renderer-shared/render/frame-probe.ts`）。 */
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
