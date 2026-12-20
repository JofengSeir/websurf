import { preferences } from '../../../../src/ts-shared/app/profile.js';
/** WebSurf debug 工程的主线程渲染器 `RendererMain`：一帧内做的事固定为「推进本地物理 → 相机同步 → LOD/可见性剔除 → 雾与可视化（碰撞箱、触发器、准星射线）→ draw call」。 */

import { installPoseEntry, cameraPoseOf, yawPitchRadOf } from '../../../../src/renderer-shared/camera/pose-entry.js';
import { installGameFrameProbe } from '../../../../src/renderer-shared/render/frame-probe.js';
import * as THREE from 'three';
// mosaic 画质切换：使用主线程 wasm 模块（main-wasm 懒初始化）
import { ensureMainWasm, mosaic_decode } from '../main-wasm.js';
// 主线程唯一物理线：PhysWorld 与 BspProcessor 同模块（main-wasm 已 initSync）
import { PhysWorld } from '../../pkg/websurf_wasm.js';
import type { RuntimeConfig } from '../config.js';
import type { PlaneInfo, SceneDataMessage } from '../worker/worker-types.js';

import { M_YAW } from '../../../../src/ts-shared/input/input-layer.js';
import { KEY_MASK } from '../../../../src/ts-shared/input/key-mask.js';
import type { Brush } from '../../../../src/ts-shared/world/collision-types.js';
import type { TeleportTrigger } from '../world/teleport-manager.js';
import { TeleportManager } from '../world/teleport-manager.js';
import { adaptBrushes } from '../world/collider-adapter.js';
import type { EntityEvent } from '../../../../src/ts-shared/entity/types.js';
import type { AttackResult, FrameOverlay, ViewHit, ViewRay } from '../../../../src/renderer-shared/weapon/types.js';
import { WeaponVisuals } from '../../../../src/renderer-shared/weapon/weapon-visuals.js';
import {
  createPlayerPresentation,
  type PlayerPresentation,
} from '../../../../src/ts-shared/app/player-presentation.js';
import { createSimClock, type SimClockStats } from '../../../../src/ts-shared/app/sim-clock.js';
import {
  RendererMainBase,
  buildPhysWorldData,
  type CameraState,
  type RendererWorldData,
} from '../../../../src/ts-shared/app/renderer-main-base.js';
import { CameraController } from '../../../../src/debug-tools/camera-controller.js';
import { FramePacer, installPacingDiag } from '../../../../src/renderer-shared/render/frame-pacer.js';
import { ColliderDebug } from '../../../../src/debug-tools/collider-debug.js';
import { installDropRecorder, dropRecorderTick } from '../../../../src/debug-tools/drop-recorder.js';
import type { MapZone, MapZoneLayout } from '../../../../src/ts-shared/gameplay/map-zones.js';
import type { MapZoneBoxView, PhyBevelPiece } from '../../../../src/debug-tools/collider-debug.js';
import { PathRecorder } from '../../../../src/debug-tools/path-recorder.js';
import type { DistStats, PathGhostSample } from '../../../../src/debug-tools/path-recorder.js';
import { FlightPathRecorder } from '../../../../src/debug-tools/flight-path.js';
import type { FlightFileMeta, FlightLoadResult, FlightPathStatus } from '../../../../src/debug-tools/flight-path.js';
import { FlightPathVisuals } from '../../../../src/debug-tools/flight-path-visuals.js';
import { formatFlightTrailLabel, type FlightStatusSnapshot } from '../../../../src/debug-tools/flight-status.js';
import type { InputReplayInitialState, InputReplayHull } from '../../../../src/debug-tools/input-recorder.js';
import { buildDebugPredictionParams } from '../physics/prediction-params.js';
import { PlaneInspector } from '../../../../src/debug-tools/plane-inspector.js';
import type { LightingMode } from '../../../../src/renderer-shared/shader/lightmap-shader.js';
import { RenderSession } from '../../../../src/renderer-shared/scene/render-session.js';
import { BrushEntityVisibility } from '../../../../src/renderer-shared/scene/brush-entity-visibility.js';
import { InteractVisualizer } from '../../../../src/debug-tools/interact-visualizer.js';
import { InteractUi } from '../../../../src/debug-tools/interact-ui.js';
import { collectEntityChain, entityDisplayName, entityHasOutputs, resolveTargetEntities } from '../../../../src/debug-tools/entity-chain.js';

/** 准星射线检测间距（帧）：`planeInspectCounter` 计满 `planeInspectInterval` 才调一次 `inspectPlane` 并清零。 */
const PLANE_INSPECT_INTERVAL_MIN = 12;
const PLANE_INSPECT_INTERVAL_MAX = 96;

/** HUD 剔除统计（`emitCullStats` 组装，交给 app.ts 注册的 `onCullStats`）。 */
export interface CullStatsLike {
  visible: number;
  total: number;
  cullDist: number;
  pvs: {
    cluster: number;
    visibleClusters: number;
    totalClusters: number;
    pvsHidden: number;
    near: number;
    far: number;
  };
  /** 共享渲染代码版本（`RENDER_REV`），HUD 直接显示，用于识别页面仍在运行缓存中的过期构建。 */
  rev: string;
  /** 可见块「凭什么被画」的分项计数：`pvs` = PVS 判可见、`distance` = 只有距离档。 */
  reasons: { pvs: number; distance: number };
}

/** 渲染物理事件（`PhysWorld.take_event` 逐条取出、一次性消费；取到 null 即结束本轮）。 */

export interface RenderPhysEvent {
  kind: string;
  /** teleport 事件的实体目标名。 */
  targetname?: string;
  /** teleport 事件的目标位置（Y-up 三元组）。 */
  origin?: number[];
  /** teleport 事件的目标 yaw（度）。 */
  yaw?: number;
}

// 空间分块合并

/** 分块合并总开关：false 时 `loadScene` 不合并（`merge: false`），保留 GLTFLoader 原始场景图。 */
const OPTIMIZE_SCENE_ENABLED = true;

/** 读取会话级调试开关（localStorage；`'1'` 真 / `'0'` 假，缺省用 fallback）。 */
function readLocalDebugFlag(key: string, fallback: boolean): boolean {
  try {
    const v = preferences().getItem(key);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {
    /* 隐私模式 / 无 localStorage：用默认值 */
  }
  return fallback;
}

/** 主线程渲染器：持有 WebGL 渲染器、场景、相机与全部子管理器。物理按固定 tick 步进，相机在 `stepVisual` / `updateCamera` 里按前后两份物理状态插值，视角按计算步消费。 */
export class RendererMain extends RendererMainBase {
  /** 三端唯一渲染会话（`init` 建）：renderer/scene/camera 与所有共享渲染步骤都在里面。 */
  /** 合并几何上的实体级可见性（`func_brush`/门开关时隐藏/恢复区间；与 game 共用共享模块）。 */
  /** 可交互机关高亮与按钮连锁连线（载图建、换图释放；只读实体数据，不改状态）。 */
  private interactVisualizer: InteractVisualizer | null = null;
  /** 可交互实体 UI（准星 F/G 提示 + G 关联浮层 + 完整信息抽屉）；DOM 常驻，换图只 reset。 */
  private interactUi: InteractUi | null = null;
  /** 会话字段的本地别名（物理/可视化/探针既有读点；只读，不另建实例）。 */
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  /** 核心武器在场景主渲染之后追加的第一人称叠加层（例如枪模）；null 表示零成本。 */
  private frameOverlay: FrameOverlay | null = null;
  private cameraController: CameraController | null = null; /** 位姿冻结（共享位姿入口写入；每帧相机同步消费，见 `tick`）。 */ poseHold: { x: number; y: number; z: number; yawRad: number; pitchRad: number } | null = null;
  private teleportManager: { getTriggers(): readonly TeleportTrigger[] } | null = null;
  /** 实体碰撞体列表 = `solids` + `ladders`（`ColliderDebug` 的碰撞箱可视化数据源）。 */
  private colliders: Brush[] = [];
  /** 固体 brush（`PlaneInspector.cast` 用它区分命中物的 brushType）。 */
  private solids: Brush[] = [];
  /** 梯子 brush（同上，命中物分类用）。 */
  private ladders: Brush[] = [];
  /** 传送触发器（`TeleportManager.getTriggers` 的快照；可视化与准星射线共用）。 */
  private triggers: TeleportTrigger[] = [];
  /** BSP 模型场景根（共享会话合并后的根；`inspectPlane` / 可视网格从它开始遍历）。 */
  private bspModelScene: THREE.Object3D | null = null;

  // 三盏基础灯默认 intensity=0 且未在渲染侧装配；若将来启用需同时在 LightManager 按 config.lighting 装配（applyLights + syncFromConfig）。

  /** 物理轨迹记录器：渲染物理线与 tick 物理线都按本地物理步采样，采样点均为脚底中心。 */
  private readonly pathRecorder = new PathRecorder();
  private pathGhostTMs: number | null = null;
  private pathGhostPlaying = false;
  private pathGhostLastMs = 0;
  private pathGhostSpeed = 1;
  private pathGhostLoop = true;
  private pathGhostRangeA: number | null = null;
  private pathGhostRangeB: number | null = null;
  /** 飞行轨迹（相机位姿）录制/复播：noclip 自由飞一遍再原样重放，用于复现「说不清坐标」的场景。与 `pathRecorder` 的区别见 `flight-path.ts` 文件头：这个是相机、那个是物理节点。 */
  private readonly flightPath = new FlightPathRecorder();
  private readonly flightVisuals = new FlightPathVisuals();
  private flightPreviewRatio = 1;
  /** 当前地图名（导出轨迹时写进 meta，换图后一眼能看出轨迹属于哪张图）。 */
  private flightMapName = '';
  /** 复播状态；`null` = 没在复播。复播不驱动物理，只把样本位姿写进 `poseHold`（与 `__vbspPose.setPose` 同一条路），因此 noclip 穿过几何也能重放，且可反复 seek 截图。 */
  private flightPlayback: {
    /** 已播放到的轨迹时间（毫秒）。 */
    tMs: number;
    /** 播放速率（1 = 原速）。 */
    speed: number;
    /** 播到末尾是否回绕。 */
    loop: boolean;
    /** 暂停时只重摆位姿、不推进时钟。 */
    paused: boolean;
    /** 上一帧墙钟（毫秒）：每帧用它算增量，暂停/seek 后重设以丢弃间隙。 */
    lastWallMs: number;
    /** 复播前用户原本的位姿冻结（结束时还原，避免把 `__vbspPose.setPose` 的钉点弄丢）。 */
    holdBackup: { x: number; y: number; z: number; yawRad: number; pitchRad: number } | null;
  } | null = null;
  /** 碰撞体/触发器/三角面可视化；`hasDebugWork` 为假时 `tick` 跳过它的 `update`。 */
  private readonly colliderDebug = new ColliderDebug();
  /** 准星射线检测器：从相机前方发射，与 mesh/碰撞体/触发器求交，结果经 `getPlaneInfo` 给 HUD。 */
  private readonly planeInspector = new PlaneInspector();

  private planeInfoEnabled = false;
  private planeInspectCounter = 0;
  /** 当前自适应间距（帧）：按 `inspectPlane` 实测耗时在 MIN~MAX 之间翻倍/减半。 */
  private planeInspectInterval = PLANE_INSPECT_INTERVAL_MIN;
  private lastPlaneInfo: PlaneInfo | null = null;

  /** 运行期配置（`init` 赋值；`applyConfigPatch` 就地改写其子段）。 */
  private config: RuntimeConfig = null as unknown as RuntimeConfig;
  /** 强制渲染标记：`tick` 渲染一次后清零，场景变化处置真。 */
  private needsRender = true;
  /** rAF 句柄（`start` 登记，`stop` 取消）。 */
  private rafId = 0;
  /** 渲染循环开关：`stop` 置假后 `tick` 直接返回。 */
  private running = false;

  // Source 实体运行期（共享宿主）
  /** 实体副作用宿主（`src/ts-shared/gameplay/entity-gameplay.ts`）：装配 `EntitySystem`、把实体 I/O 落到主线程物理线、维护功能区与玩家名门控。 */
  onZonesLoaded?: (layout: MapZoneLayout) => void;
  onActiveZonesChange?: (activeZones: readonly MapZone[]) => void;
  private zoneBoxesVisible = false;

  // 主线程物理线（渲染直读 state，无插值副本）
  /** 渲染物理实例：`buildPredictionWorld` 里构造并 `build_world`，`disposeScene` 置空。 */
  private predPhys: PhysWorld | null = null;
  /** 物理就绪标记：`buildPredictionWorld` 置真；`tick` 据此决定是否推进物理、是否渲染。 */
  private predReady = false;
  /** noclip 标记（`setPredictionNoclip` 写入并透传 Rust `set_noclip`）：为真时 `tick` 跳过近平面探测。 */
  private noclipActive = false;
  private readonly pacer = new FramePacer({ renderMode: 'main' });
  /** 上一份物理状态是否处于 poseHold（释放后需强制重建相机样本）。 */
  private wasPoseHeld = false;
  /** 本地物理步序号（pathRecorder 的 tick 线去重键；传送/重生也不归零）。 */
  private tickSeq = 0;
  private lastPhysEyeHeight = 64;
  private lastPhysOnGround = false;
  private lastPhysDucked = false;
  private lastPhysVelX = 0;
  private lastPhysVelY = 0;
  private lastPhysVelZ = 0;
  private lastRenderRecordAtMs = 0;
  private readonly _inputScratch = { keys: 0, dx: 0, dy: 0 };
  private readonly _planRun: { run: boolean; dtOverride?: number | null; stepTimebase?: boolean } = {
    run: true,
    dtOverride: null,
  };
  private readonly _planSkip: { run: boolean; stepTimebase?: boolean } = { run: false, stepTimebase: false };
  /** 主线程「预测呈现」同意循环（共享 `player-presentation`）：dt 时基、输入采样、推进物理步、消费物理事件、读状态、摆相机、推进实体运行期。 */
  private presentation: PlayerPresentation | null = null;

  /** 物理固定步长（Hz，48–128）：面板 `tickRate` 经 InputBridge 写入，由呈现循环按此累积步进。 */
  private physicsTickRate = 66;

  // 速度突降诊断（排查「区域内速度被清零」）
  /** 物理段每个阶段后采样一次速度/位置；发现「水平速度从 >150 一步掉到 <40% 且掉了 >100」就把这一跳记进 `globalThis.__vbspDropDiag`（最多 200 条，含阶段名与调用栈）。 */
  private dropDiagLast: { x: number; y: number; z: number; px: number; py: number; pz: number } | null = null;

  /** 采样一次速度并与上一次比对（见 `dropDiagLast` 与 `__vbspDropDiag`）。 */
  private diagVelocity(tag: string, now: number): void {
    const phys = this.predPhys;
    if (!phys) return;
    // 默认关闭：每帧 4 次 state 虽便宜，但不必在正常游玩时付这份开销
    if ((globalThis as { __vbspDropDiagOn?: boolean }).__vbspDropDiagOn !== true) return;
    const st = phys.state() as {
      posX: number; posY: number; posZ: number;
      velX: number; velY: number; velZ: number;
      onGround: boolean;
    };
    const cur = { x: st.velX, y: st.velY, z: st.velZ, px: st.posX, py: st.posY, pz: st.posZ };
    const prev = this.dropDiagLast;
    if (prev) {
      const hp = Math.hypot(prev.x, prev.z);
      const hc = Math.hypot(cur.x, cur.z);
      const dp = Math.hypot(cur.px - prev.px, cur.py - prev.py, cur.pz - prev.pz);
      if (hp > 150 && hc < hp * 0.4 && hp - hc > 100) {
        const g = globalThis as { __vbspDropDiag?: Array<Record<string, unknown>> };
        const list = (g.__vbspDropDiag ??= []);
        if (list.length < 200) {
          list.push({
            t: now, tag, hp, hc, dp,
            prev: [prev.x, prev.y, prev.z],
            cur: [cur.x, cur.y, cur.z],
            pos: [cur.px, cur.py, cur.pz],
            g: st.onGround ? 1 : 0,
            name: this.gameplay?.playerName() ?? '',
            keys: this.pendingKeys,
            stack: String(new Error().stack ?? '').slice(0, 800),
          });
        }
      }
    }
    this.dropDiagLast = cur;
  }

  // 输入回放模式（debug 专属确定性复现工具；见 src/debug-tools/input-recorder.ts）
  /** 回放期本帧的物理步长（秒）：由 app.ts 每帧写入，`tick` 消费后立刻置回 null。 */
  replayDtS: number | null = null;
  /** 回放模式：为真时 `tick` 由录制步长直接驱动 `presentation.update`，不走固定步长累积；输入照写入队，渲染/相机/路径记录不变。 */
  private replayMode = false;
  /** 单步闸门（诊断用，见 `setManualSteps`）：为真时 `tick` 每帧最多推进 `stepQuota` 个物理步，配额耗尽即跳过物理推进（渲染与统计照常），用于把物理步进次数与 rAF 次数解耦。 */
  private stepGated = false;
  private stepQuota = 0;
  /** 死亡 Y 阈值：`loadScene` 末尾经 `onSceneLoaded` 回调上报，`setDeathY` 记录并透传物理实例。 */
  private deathY: number | null = null;

  /** 剔除统计回调（app.ts 注册为 HUD 刷新；`emitCullStats` 最多每 100ms 触发一次）。 */
  onCullStats: ((stats: CullStatsLike) => void) | null = null;
  /** 场景加载完成回调：`loadScene` 末尾传出场景包围盒最小 Y（死亡阈值的下界）。 */
  onSceneLoaded: ((deathThresholdY: number) => void) | null = null;
  /** 实体系统观测回调：I/O 输入、宿主副作用请求都会送到这里（缺省丢弃）。 */
  onEntityEvent: ((event: EntityEvent) => void) | null = null;
  /** 地图聊天文本回调（`point_servercommand` / `point_clientcommand` 的 `say ...`）。 */
  onChatMessage: ((text: string) => void) | null = null;
  /** 最近一次生效的水平速度上限（HU/s）；`null` = 还没收到过 `sv_maxvelocity`。公开只读：HUD/脚本排查要能看到当前地图实际生效的 cap（值由共享宿主维护）。 */
  get speedCapApplied(): number | null {
    return this.gameplay?.speedCapApplied ?? null;
  }

  /** 最近一次下发的起跳高度（HU）；`null` = 还没有下发过（首帧会补发默认值）。 */
  get jumpHeightApplied(): number | null {
    return this.gameplay?.jumpHeightApplied ?? null;
  }

  /** 地图 `servercommand` 映射出的物理参数（`sv_airaccelerate` / `sv_enablebunnyhopping` 等）→ app.ts 写入面板参数表（来源记「地图」）；主线程物理已由共享宿主直接写入。 */
  onMapPhysicsParam: ((name: string, value: number | boolean) => void) | null = null;

  /** config 默认起跳高度（HU）：`jumpSpeed²/(2·gravity)`，debug 默认 302/800 = 57。 */

  /** 加速板（trigger_push）线框开关（会话内，默认开；与传送触发器分开）。 */
  private pushTriggerDebugVisible = readLocalDebugFlag('vbsp:debug:pushTriggers', true);
  /** 其它实体 trigger 体积线框开关（会话内，默认开）。 */
  private otherTriggerDebugVisible = readLocalDebugFlag('vbsp:debug:otherTriggers', true);

  /** 渲染物理事件回调（共享呈现循环的 `onPhysEvent` 钩子逐条转发；app.ts 注册为计时挑战状态机）。 */
  onPhysEvent: ((ev: RenderPhysEvent) => void) | null = null;
  onBeforeRender: ((now: number) => void) | null = null;

  constructor() {
    super();
    // config 由 init 赋值
    // 主线程物理/呈现同意循环：序列与 game 共用一份（`src/ts-shared/app/player-presentation.ts`）；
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
        // 鼠标增量是一次性的；按键掩码保留为「按住」状态（由下一次 feedInput 覆盖）。
        this.pendingDx = 0;
        this.pendingDy = 0;
        this.pendingKeys &= ~KEY_MASK.wheelJump;
      },
      hooks: {
        beginFrame: (_now) => {
          // 单步闸门：打开时每帧最多推进一个物理步（配额见 `setManualSteps`），耗尽即跳过本帧物理。
          const canRun = this.predReady && this.predPhys !== null && (!this.stepGated || this.stepQuota > 0);
          if (!canRun) {
            // 物理未就绪不动时基；单步闸门跳过的帧必须推进时基（与原 `else if (stepGated)` 一致），
            // 否则闸门恢复时会拿到一个异常大的 dt。
            this._planSkip.stepTimebase = this.stepGated;
            return this._planSkip;
          }
          if (this.stepGated) this.stepQuota--;
          // 录制步长是一次性载荷：只有 replayMode 为真时才会取到（`replayPending`），用掉即清；
          // 取不到就回落墙钟 dt——两条路都要推进物理（录制点挂在物理步上）。
          const dtOverride = this.replayMode ? this.replayDtS : null;
          this.replayDtS = null;
          this._planRun.dtOverride = dtOverride;
          return this._planRun;
        },
        beforeTick: (now) => {
          // 诊断采样点：对比 input/tick 两阶段的水平速度。
          this.diagVelocity('input', now);
        },
        afterTick: (now, _dt) => {
          this.diagVelocity('tick', now);
          return this.applyPracticeHold();
        },
        onPhysEvent: (event) => {
          const ev = event as RenderPhysEvent;
          // Rust 内部传送（地图触发区）是位置突变：相机必须立即贴齐，否则会从旧位置
          // 线性插值穿过地图。
          if (ev.kind === 'teleport') {
            this.snapCamera();
          }
          this.onPhysEvent?.(ev);
        },
        afterState: (st, _dt, now) => {
          // 路径记录 —— tick 物理线：固定步长步进后采样，用本地单调步号（tickSeq）去重。
          const tick = this.tickSeq++;
          const ducked = Boolean((st as { ducked?: boolean }).ducked);
          this.lastPhysEyeHeight = st.eyeHeight;
          this.lastPhysOnGround = st.onGround;
          this.lastPhysDucked = ducked;
          this.lastPhysVelX = st.velX;
          this.lastPhysVelY = st.velY;
          this.lastPhysVelZ = st.velZ;
          if (this.pathRecorder.isRecording) {
            this.pathRecorder.addTick(tick, now, st.posX, st.posY, st.posZ, undefined, {
              yaw: st.yaw,
              pitch: st.pitch,
              g: st.onGround ? 1 : 0,
              eye: st.eyeHeight,
              duck: ducked ? 1 : 0,
            });
          }
        },
        applyCamera: (st) => {
          // 只记账，不写相机：`updateCamera` 是相机唯一写者（回放/单步也在 tick 里补调）。
          const now = performance.now();
          const hold = this.poseHold;
          if (hold) {
            this.wasPoseHeld = true;
            const yawDeg = hold.yawRad * (180 / Math.PI);
            const pitchDeg = hold.pitchRad * (180 / Math.PI);
            const held = this.takeCameraSlot();
            held.x = hold.x;
            held.y = hold.y;
            held.z = hold.z;
            held.yaw = yawDeg;
            held.pitch = pitchDeg;
            held.eyeHeight = st.eyeHeight;
            this.cameraPrev2 = held;
            this.cameraPrev = held;
            this.cameraCur = held;
            this.cameraCurAtMs = now;
            this.viewYaw = yawDeg;
            this.viewPitch = pitchDeg;
            this.viewInitialized = true;
            return;
          }
          if (this.wasPoseHeld) {
            // poseHold 释放：丢弃冻结期间的样本，下一份物理 state 重建视角/位置。
            this.wasPoseHeld = false;
            this.viewInitialized = false;
            this.cameraPrev2 = null;
            this.cameraPrev = null;
            this.cameraCur = null;
          }
          this.recordCameraSample(st, now);
        },
      },
    });

    // 固定步长模拟时钟：把预测物理/实体从 rAF 解耦，按 `computeRateCap` 稳定步进；
    // 回放（replayMode）、单步闸门（stepGated）、未就绪等模式由 step 回调内部让路，
    // 仍走 `presentation.update(now)` 的 rAF 变步长路径（见 `tick` 与 `stepFixedSimulation`）。
    this.simClock = createSimClock({
      step: (dt) => this.stepFixedSimulation(dt),
      getTargetHz: () => this.computeRateCap,
      getCapHz: () => this.computeRateCap,
      maxPumpMs: 1.5,
    });
  }

  /** 物理固定步长（Hz，48–128，与 game 的 tickRate 同量程）；面板参数迁主线程后由此落地。 */
  setPhysicsTickRate(hz: number): void {
    if (!Number.isFinite(hz)) return;
    this.physicsTickRate = Math.min(128, Math.max(48, Math.round(hz)));
    // 面板 tickRate 与 config 保持同步，避免 physicsTickHz 和配置回灌读到两个值。
    if (this.config?.physics) this.config.physics.tickRate = this.physicsTickRate;
  }

  /** 当前物理固定步长（Hz；呈现循环按此累积步进）。 */
  physicsTickHz(): number {
    return this.physicsTickRate;
  }

  /** 基座 `setSpawnPoints` / `getCurrentVel` 的物理实例入口（各端通过 PredictionPhysApi 提供）。 */
  protected getPredictionPhys(): PhysWorld | null {
    return this.predPhys;
  }

  /** 视觉/呈现线：每个计算步（默认 1000Hz）独立推进，与固定步长物理解耦。只消费 `feedInput` 入队的鼠标增量并摆相机；不写 PhysWorld、不推进实体 I/O。 */
  private stepVisual(now: number, overshootSec = 0): void {
    if (!this.camera) return;
    const dx = this.viewDx;
    const dy = this.viewDy;
    this.viewDx = 0;
    this.viewDy = 0;
    if (this.viewInitialized && !this.isPoseHeld()) {
      const pitchLimit = this.config?.input.pitchLimit ?? 89;
      this.viewYaw -= dx * M_YAW;
      this.viewPitch = Math.max(-pitchLimit, Math.min(pitchLimit, this.viewPitch - dy * M_YAW));
    }
    this.updateCamera(now, overshootSec);
  }

  protected override isPoseHeld(): boolean {
    return this.poseHold !== null || super.isPoseHeld();
  }

  private setupGameplay(entityIoJson?: string, teleportJson?: string, mapName?: string): void {
    this.setupGameplayHost(entityIoJson, {
      initialUserSpeedCap: this.config.physics.maxHorizontalSpeed,
      teleportJson,
      mapName,
      onEntityEvent: (event) => this.onEntityEvent?.(event),
      onChatMessage: (text) => this.onChatMessage?.(text),
      onMapPhysicsParam: (name, value) => this.onMapPhysicsParam?.(name, value),
      onZonesLoaded: (layout) => {
        const boxes: MapZoneBoxView[] = [];
        for (const z of layout.zones) {
          for (const v of z.volumes) {
            boxes.push({
              kind: z.kind,
              label: z.label,
              min: { x: v.min[0], y: v.min[1], z: v.min[2] },
              max: { x: v.max[0], y: v.max[1], z: v.max[2] },
            });
          }
        }
        this.colliderDebug.setMapZoneBoxes(boxes);
        this.onZonesLoaded?.(layout);
      },
      onActiveZonesChange: (activeZones) => this.onActiveZonesChange?.(activeZones),
    });
    this.colliderDebug.setEntityTriggerBoxes(this.gameplay!.entityTriggerBoxes());
  }

  protected override updateCamera(_now: number, overshootSec = 0): void {
    const cc = this.cameraController;
    if (!cc) return;
    const hold = this.poseHold;
    if (hold) {
      cc.setYawPitch(hold.yawRad, hold.pitchRad, false);
      cc.update();
      cc.setPosition(hold.x, hold.y, hold.z);
      this.lastCamPose.x = hold.x;
      this.lastCamPose.y = hold.y;
      this.lastCamPose.z = hold.z;
      this.lastCamPose.yaw = hold.yawRad;
      this.lastCamPose.pitch = hold.pitchRad;
      this.lastCamEyeHeight = this.lastPhysEyeHeight;
      this.needsRender = true;
      return;
    }
    if (this.wasPoseHeld) {
      this.wasPoseHeld = false;
      this.viewInitialized = false;
      this.cameraPrev2 = null;
      this.cameraPrev = null;
      this.cameraCur = null;
      return;
    }
    if (!this.sampleCameraPose(this.physicsTickHz(), overshootSec)) return;
    const pose = this.lastCamPose;
    cc.setYawPitch(pose.yaw, pose.pitch, false);
    cc.update();
    cc.setPosition(pose.x, pose.y, pose.z);
    this.needsRender = true;
  }

  /** 模拟时钟统计（HUD 用）：回放/单步闸门/物理未就绪时不代表真实物理频率，返回 null 让 HUD 显示「—」。 */
  get simClockStats(): SimClockStats | null {
    if (!this.predReady || this.replayMode || this.stepGated) return null;
    return this.simClock?.stats ?? null;
  }

  /** 固定步长模拟步（`sim-clock` 的 step 回调）：只在「正在运行 + 物理就绪 + 非回放 + 非单步闸门」时推进；其它模式由 rAF 的 `tick` 调 `presentation.update(now)`，避免同一物理被两条路径重复推进。 */
  private stepFixedSimulation(dt: number): void {
    if (!this.running || !this.predReady || !this.predPhys) return;
    if (this.replayMode || this.stepGated) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const presentation = this.presentation;
    if (!presentation) return;

    // 视觉线先跑：即使本计算步没有攒够一个物理步，视角/相机也按计算步更新。
    const now = performance.now();
    this.stepVisual(now);

    // 主线程单权威：计算时钟仍按 computeRateCap 泵，但 PhysWorld 只在累计到
    // 1/physicsTickHz 时步进，保持固定 tick 物理的加速/滑行/连跳手感。
    const step = 1 / this.physicsTickHz();
    this.physicsAccumulator += dt;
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

  // 生命周期

  /** 初始化渲染器、场景、相机与子管理器：设定光照模式，建 `WebGLRenderer`/`Scene`/ `PerspectiveCamera`（视场角 `FOV`，near/far 在 `loadScene` 中按场景尺寸重算）、 `CameraController` 与碰撞可视化，并把 config 里的四组调试开关灌下去。 */
  init(canvas: HTMLCanvasElement, width: number, height: number, dpr: number, config: RuntimeConfig): void {
    this.config = config;
    // 物理固定步长跟 physics.tickRate 走（与 game 同口径，默认 64Hz）。
    this.setPhysicsTickRate(config.physics.tickRate);
    // 计算帧率上限取独立参数 `physics.computeRateCap`（不是 `physics.tickRate`：
    // 后者是权威物理步长/难度，48–128）；默认 1000Hz，面板可改（48–2000）。
    this.setComputeRateCap(config.physics.computeRateCap);
    // 默认跳高由面板参数反推（与 `src/ts-shared/phys/params.ts` 的 jump_height 同式），
    // 「跳跃增幅区」离开时用这个值把跳高压回去。
    const p = config.physics;
    this.defaultJumpHeight = p.gravity > 0
      ? (p.jumpSpeed * p.jumpSpeed) / (2 * p.gravity)
      : 52.5625;
    console.log('[renderer] 单权威主线程物理已启用');

    this.session = new RenderSession({
      canvas,
      width,
      height,
      dpr,
      app: 'debug',
      backgroundColor: config.lighting?.bgColor ?? 0x222222,
      // debug 的画质切换要等主线程 wasm 就绪（`ensureMainWasm`）
      mosaic: { decode: mosaic_decode, ensureWasm: ensureMainWasm },
      viewportSource: 'layout-canvas',
    });
    this.renderer = this.session.renderer;
    this.scene = this.session.scene;
    this.camera = this.session.camera;
    this.camera.position.set(2000, 2000, 2000);

    // 物理路径可视化挂在根场景而不是 bspModelScene 下：后者每次换图重建，而路径要跨图保留；
    // 该 group 自身 frustumCulled=false，不受剔除影响
    this.pathRecorder.setHull(this.config.player.radius, this.config.player.standHeight, this.config.player.duckHeight);
    this.flightVisuals.setHull(this.config.player.radius, this.config.player.standHeight, this.config.player.duckHeight);
    this.scene.add(this.pathRecorder.group);
    this.scene.add(this.flightVisuals.group);

    (globalThis as unknown as { __vbspPath?: unknown }).__vbspPath = {
      start: (): void => this.startPathRecording(),
      stop: (): void => this.stopPathRecording(),
      clear: (): void => this.clearPath(),
      counts: (): { render: number; tick: number } => this.getPathCounts(),
      setGhostVisible: (v: boolean): void => this.setPathGhostVisible(v),
      setGhostRatio: (r: number): void => this.setPathGhostRatio(r),
      seekMs: (ms: number): void => this.setPathGhostElapsedMs(ms),
      step: (line: 'render' | 'tick', delta: number): boolean => this.stepPathGhost(line, delta),
      setSpeed: (s: number): void => this.setPathGhostSpeed(s),
      setLoop: (on: boolean): void => this.setPathGhostLoop(on),
      setRangeA: (): void => this.setPathGhostRangeA(),
      setRangeB: (): void => this.setPathGhostRangeB(),
      clearRange: (): void => this.clearPathGhostRange(),
      toggleGhostPlay: (): boolean => this.togglePathGhostPlay(),
      getGhostStatus: () => this.getPathGhostStatus(),
    };

    this.cameraController = new CameraController(this.camera, config.input); installPoseEntry({ applyPose: (p) => { const [yawRad, pitchRad] = yawPitchRadOf(p); this.poseHold = { x: p.pos[0], y: p.pos[1], z: p.pos[2], yawRad, pitchRad }; }, readPose: () => cameraPoseOf(this.camera), releasePose: () => { this.poseHold = null; } }, 'debug'); (globalThis as unknown as { __vbspTextureQuality?: (q: 'original' | 'mini') => Promise<void> }).__vbspTextureQuality = (q) => this.applyTextureQuality(q);
    this.installFrameProbe();
    // 掉帧记录器（debug 专属，不进共享层）：常驻记录单帧超阈值时的现场，
    // 玩到掉帧后用控制台 `__vbspDropRec.dump` 取 JSON。见 `src/debug-tools/drop-recorder.ts`。
    installDropRecorder({
      getPose: () => this.getCameraPose(),
      getPlayerState: () => {
        const s = this.predPhys?.state();
        return s
          ? { posX: s.posX, posY: s.posY, posZ: s.posZ, velX: s.velX, velY: s.velY, velZ: s.velZ, onGround: s.onGround }
          : null;
      },
      getDrawn: () => this.session?.drawnChunkStats().drawn ?? 0,
      getComputeRateCap: () => this.computeRateCap,
      getSimClockHz: () => this.simClockStats?.actualHz ?? null,
      isReplay: () => this.replayMode,
      getEntityStats: () => this.gameplay?.entityStats() ?? null,
    });
    // 飞行轨迹入口（自动化脚本用）：录一条 noclip 飞行、导出、之后再 load + seek 复播截图。
    // 面板按同样的方法接（`apps/debug/src/app.ts` 的「飞行轨迹」区）。
    (globalThis as unknown as { __vbspFlight?: unknown }).__vbspFlight = {
      start: (): void => this.startFlightRecording(),
      stop: (): void => this.stopFlightRecording(),
      clear: (): void => this.clearFlightPath(),
      status: (): FlightPathStatus & { playback: ReturnType<RendererMain['getFlightPlayback']> } => ({
        ...this.flightPath.status(),
        playback: this.getFlightPlayback(),
      }),
      export: (meta?: FlightFileMeta): string => this.exportFlightJson(meta),
      load: (text: string): FlightLoadResult => this.loadFlightJson(text),
      play: (opts?: { speed?: number; loop?: boolean }): boolean => this.playFlight(opts),
      pause: (): void => this.pauseFlight(),
      resume: (): void => this.resumeFlight(),
      seek: (tMs: number): void => this.seekFlight(tMs),
      stopPlay: (): void => this.stopFlightPlayback(),
      map: (name?: string): string => (name === undefined ? this.flightMapName : this.setFlightMapName(name)),
    };

    this.colliderDebug.init(this.scene);
    this.colliderDebug.setDebugFlags(
      config.debug.showSolids,
      config.debug.showTriggers,
      config.debug.triggerViewDistance,
      config.debug.brushViewDistance,
    );
    this.colliderDebug.setTriDebugFlags(
      config.debug.showPhy,
      config.debug.showVis,
      config.debug.phyViewDistance,
      config.debug.visViewDistance,
    );
    this.colliderDebug.setBevelVisible(config.debug.showBevel);
    this.colliderDebug.setPhyBevelVisible(config.debug.showPhyBevel);
    // 实体 trigger 的两类线框（加速板 / 其它）是会话内开关，不来自共享 config
    this.colliderDebug.setEntityTriggerVisibility(
      this.pushTriggerDebugVisible,
      this.otherTriggerDebugVisible,
    );
    this.colliderDebug.setZoneBoxesVisible(this.zoneBoxesVisible);
    this.planeInfoEnabled = config.debug.showPlaneInfo;
    this.pacer.setGlAttrs(this.session.getContextAttributes());
    installPacingDiag(this.pacer);

    this.needsRender = true;
  }

  /** 卸载当前地图的渲染资源与本地状态（`loadScene` 开头、app.ts 的换图入口都会调用）。 */
  disposeScene(): void {
    // 实体副作用宿主（含实体系统）先释放：它持有玩家实体与 I/O 队列，换图必须重建
    this.gameplay?.dispose();
    this.gameplay = null;
    this.disposeCoreFeatures();
    // 渲染资源（根/天空/环境/渲染列表/PVS/可见性/粒子/激光）全部由共享会话释放
    this.session?.disposeScene();
    this.brushVisibility?.dispose();
    this.brushVisibility = null;
    this.interactVisualizer?.dispose();
    this.interactVisualizer = null;
    this.interactUi?.reset();
    this.bspModelScene = null;
    this.frameOverlay = null;

    // 子管理器与本地引用清零
    this.teleportManager = null;
    this.colliders = [];
    this.solids = [];
    this.ladders = [];
    this.triggers = [];
    // 碰撞可视化清空（group 与 scene 引用保留，新地图直接复用）
    this.colliderDebug.clearAll();

    // 渲染物理线状态清零（待喂输入一并清掉）
    // wasm 句柄显式释放（PhysWorld 持有 WASM 线性内存，只把 JS 引用置空不会归还堆）。
    this.predPhys?.free();
    this.predPhys = null;
    this.predReady = false;
    // 换图残留的固定步累加器 / 单步闸门 / 位姿冻结：不清会让新图首帧继承旧图余量，
    // 或继续按旧图姿态冻结相机。
    this.physicsAccumulator = 0;
    this.stepGated = false;
    this.stepQuota = 0;
    this.poseHold = null;
    this.holdPoint = null;
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.noclipActive = false;
    this.snapCamera();
    // 换图/重建物理后时基清零（共享呈现循环持有 lastTickMs，首帧重新取 1/64 秒）
    this.presentation?.resetTimebase();
    // 速度突降诊断的跨帧基准也清掉，避免换图后第一帧拿旧图的速度做比较
    this.dropDiagLast = null;
    this.deathY = null;
    // 换图时停掉飞行复播（轨迹本身保留：同一张图重载后还能直接 seek）
    this.stopFlightPlayback();
    this.needsRender = true;
  }

  /** 切换光照模式（面板「预烘焙 / 纯纹理」）：转交 `lightmap-shader` 的 `setLightingMode`，由它改写全场景材质共享的 bakedMix uniform，立即生效——不重建场景、不重编译材质、不打断输入与物理。 */
  setLightingMode(mode: LightingMode): void {
    this.session?.setLightingMode(mode);
    this.needsRender = true;
  }

  /** 调试面板「vhv 线性（去伽马）」：转交共享会话，改全场景材质共享的 uniform，下一次绘制即生效（不重建场景、不重编译材质）。 */
  setVhvLinear(on: boolean): void {
    this.session?.setVhvLinear(on);
  }

  /** 当前 vhv 伽马处理（面板回填用）。 */
  getVhvLinear(): boolean {
    return this.session?.getVhvLinear() ?? false;
  }

  /** 加载一副地图：GLB → lightmap atlas → 空间分块合并 → 包围盒与 near/far → 可见性/PVS/ 传送触发器/贴图 manifest/碰撞体，返回共享会话校准出的对角线与剔除距离（`diagonal` / `defaultCull` / `maxCull`）。 */
  async loadScene(data: SceneDataMessage): Promise<{ diagonal: number; defaultCull: number; maxCull: number } | null> {
    if (!this.session) return null;

    const result = await this.session.loadScene({
      glb: data.glb,
      pvsJson: data.pvsJson,
      skyCamera: data.skyCamera ?? null,
      fogParams: data.fogParams ?? null,
      skyboxTexture: data.skyboxTexture ?? null,
      mosaicManifest: data.mosaicManifest
        ? (JSON.parse(data.mosaicManifest) as Record<string, string>)
        : null,
      quality: this.config.texture.quality,
      merge: OPTIMIZE_SCENE_ENABLED,
      // 实体 lump 原文：共享会话在载图期装配 PCF 粒子（`info_particle_system`）与
      // `env_laser` 光束并预编译它们，三端同一份实现。
      entityIoJson: data.entityIoJson ?? null,
      onRootReady: (root) => this.collectMetadata(root),
    });

    this.bspModelScene = result.root;

    // 传送触发器：进碰撞可视化，同时作为准星射线的 trigger 命中面
    this.teleportManager = new TeleportManager(data.teleportJson ?? '');
    this.triggers = [...this.teleportManager.getTriggers()];
    this.colliderDebug.setTriggers(this.triggers);
    if (data.triJson) {
      this.colliderDebug.setTriMeshes(JSON.parse(data.triJson));
    }
    if (data.phyBevelsJson) {
      this.colliderDebug.setPhyBevels(JSON.parse(data.phyBevelsJson) as PhyBevelPiece[]);
    }

    // 实体碰撞体：solids 与 ladders 分别留档（可视化用合并列表，准星射线用分类列表）
    const adaptResult = adaptBrushes(data.brushJson ?? '');
    this.colliders = [...adaptResult.solids, ...adaptResult.ladders];
    this.solids = adaptResult.solids;
    this.ladders = adaptResult.ladders;

    // 剔除距离以共享会话的校准结果为准（面板滑块只改这个值）
    this.config.lod.cullDistance = result.defaultCull;

    this.needsRender = true;
    this.onSceneLoaded?.(result.bbox.min.y);
    // 实体级可见性：必须在 `setupGameplay` 前建（实体装载期 logic_auto 等事件可能
    // 立刻触发 brush 开关），否则首批事件会被判「未定位」丢掉。
    this.brushVisibility?.dispose();
    this.brushVisibility = new BrushEntityVisibility();
    this.brushVisibility.build(this.getSceneRoot());
    // 可交互机关高亮 / 按钮连锁连线 / F/G 提示浮层：与 brush 可见性同一个「载图期建、换图释放」的生命周期。
    this.interactUi?.reset();
    if (!this.interactUi) {
      this.interactUi = new InteractUi();
      // G 浮层关闭时收起连锁连线（浮层与连线都由 G 触发，同开同关）；
      // 根实体在浮层打开期间失效时只收起连线，浮层保留为失效实体的冻结态。
      this.interactUi.onPanelClosed = () => this.interactVisualizer?.hideChain();
      this.interactUi.onChainStale = () => this.interactVisualizer?.hideChain();
    }
    // 浮层/抽屉与画面连线同源：都用同一份 `collectEntityChain`（gameplay 在下方才建，
    // provider 是惰性闭包，G 打开时 gameplay 必然已就绪）。
    this.interactUi.setChainProvider((rootIndex) =>
      this.gameplay ? collectEntityChain(this.gameplay.system, rootIndex) : null,
    );
    this.interactUi.setEntityResolver((name) => {
      const system = this.gameplay?.system ?? null;
      return system ? resolveTargetEntities(system, name) : [];
    });
    this.interactVisualizer?.dispose();
    this.interactVisualizer = new InteractVisualizer();
    this.interactVisualizer.attach(this.getSceneRoot() as THREE.Object3D);
    // 实体副作用宿主（实体 I/O → 主线程物理线）。渲染侧的粒子/激光已在
    // `session.loadScene` 内部装配并进入载图期预热帧，这里不重复 update/预热。
    this.setupGameplay(
      data.entityIoJson,
      (data as { teleportJson?: string }).teleportJson,
      (data as { mapName?: string }).mapName,
    );
    this.emitCullStats();
    return {
      diagonal: result.diagonal,
      defaultCull: result.defaultCull,
      maxCull: result.maxCull,
    };
  }

  /** 触发区线框的三段式开关：传送触发器仍走 `config.debug.showTriggers`，本方法只控制实体层的「加速板 / 其它」两类（会话内持久化到 localStorage）。 */
  setEntityTriggerVisibility(showPush: boolean, showOther: boolean): void {
    this.pushTriggerDebugVisible = showPush;
    this.otherTriggerDebugVisible = showOther;
    try {
      preferences().setItem('vbsp:debug:pushTriggers', showPush ? '1' : '0');
      preferences().setItem('vbsp:debug:otherTriggers', showOther ? '1' : '0');
    } catch {
      /* 隐私模式 / 无 localStorage：只影响下次启动的初值 */
    }
    this.colliderDebug.setEntityTriggerVisibility(showPush, showOther);
    this.needsRender = true;
  }

  /** 开关地图区域框线（起点/终点/关卡/CP/功能区），会话内持久化到 localStorage。 */
  setZoneBoxesVisible(visible: boolean): void {
    this.zoneBoxesVisible = visible;
    try {
      preferences().setItem('vbsp:debug:zoneBoxes', visible ? '1' : '0');
    } catch {
      /* 隐私模式 / 无 localStorage：只影响下次启动的初值 */
    }
    this.colliderDebug.setZoneBoxesVisible(visible);
    this.needsRender = true;
  }

  /** 启动渲染循环（幂等：已在运行时直接返回）。 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.simClock?.start();
    this.rafId = requestAnimationFrame(this.boundTick);
  }

  /** 停止渲染循环并取消已登记的 rAF。 */
  stop(): void {
    this.running = false;
    this.pacer.resetTiming();
    this.simClock?.stop();
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  // 渲染循环

  /** 绑定一次的 tick 引用（rAF 每帧登记同一函数对象）。 */
  private readonly boundTick = this.tick.bind(this);

  /** 一个渲染帧的全部工作，顺序固定：① 物理段——喂输入 → 推进本地物理 → 消费物理事件 →摆放相机 → 隔帧近平面探测；② 视距剔除；③ 碰撞可视化更新；④ 限流的准星射线；⑤ 渲染；⑥ 每 100ms 一次的剔除统计。 */
  private tick(now: number): void {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.boundTick);
    // 掉帧记录器钩子放最前：它只看 rAF 间隔与上一帧留下的分段数据，不参与渲染。
    dropRecorderTick(now);
    this.onBeforeRender?.(now);
    if (!this.renderer || !this.scene || !this.camera || !this.cameraController) return;

    // ⓪ 飞行轨迹复播：先按墙钟推进样本、写进 `poseHold`，下面的物理段再把它摆到相机上。
    // 放在物理段前是必须的——相机摆放只读 `poseHold`，放在后面就会晚一帧。
    this.advanceFlightPlayback(now);

    // ① 物理/呈现同意循环（共享 `player-presentation`）：喂输入 → 推进本地物理 → 消费物理事件 →读状态 → 摆相机 → 推进实体运行期。
    const frameNow = performance.now();
    const stepSec = 1 / this.physicsTickHz();
    const pacing = this.pacer.beginRaf(now, frameNow, stepSec);

    if (this.replayMode || this.stepGated) this.presentation?.update(now);
    else if (this.simClock?.running) this.simClock.pump(frameNow);
    // 渲染前补跑一次视觉线：消费本 rAF 新入队的鼠标增量，并按 VSync 相位扣减唤醒抖动。
    this.stepVisual(frameNow, pacing.overshootSec);

    if (this.pathRecorder.isRecording && this.predReady && !this.isPoseHeld() && Number.isFinite(this.lastCamPose.x)) {
      const dtRender = this.lastRenderRecordAtMs > 0
        ? Math.max(0, Math.min(0.1, (frameNow - this.lastRenderRecordAtMs) / 1000))
        : 0;
      this.lastRenderRecordAtMs = frameNow;
      this.pathRecorder.addRender(
        frameNow,
        this.lastCamPose.x,
        this.lastCamPose.y - this.lastCamEyeHeight,
        this.lastCamPose.z,
        {
          vx: this.lastPhysVelX,
          vy: this.lastPhysVelY,
          vz: this.lastPhysVelZ,
          g: this.lastPhysOnGround ? 1 : 0,
          k: this.pendingKeys,
          dt: dtRender,
          yaw: this.viewYaw,
          pitch: this.viewPitch,
          eye: this.lastCamEyeHeight,
          duck: this.lastPhysDucked ? 1 : 0,
        },
      );
    }

    // ⓪-2 飞行轨迹录制：记相机位姿（不是脚底），所以放在相机摆放后、渲染前；
    // 复播中也照记（可以把一条轨迹的某一段再录成新轨迹）。
    if (this.flightPath.isRecording) {
      const pose = cameraPoseOf(this.camera);
      if (pose) this.flightPath.add(now, pose.pos[0], pose.pos[1], pose.pos[2], pose.yawDeg, pose.pitchDeg);
    }

    if (this.pathGhostPlaying) {
      const range = this.pathRecorder.timeRange();
      if (!range || range.durationMs <= 0 || this.pathRecorder.isRecording) {
        this.pathGhostPlaying = false;
      } else {
        const dtMs = Math.max(0, Math.min(100, now - this.pathGhostLastMs));
        this.pathGhostLastMs = now;
        const { minMs, maxMs } = this.pathGhostBounds(range);
        let nextT = this.currentPathGhostTMs(range) + dtMs * this.pathGhostSpeed;
        if (nextT >= maxMs) {
          if (this.pathGhostLoop && maxMs > minMs) {
            nextT = minMs + ((nextT - minMs) % (maxMs - minMs));
          } else {
            nextT = maxMs;
            this.pathGhostPlaying = false;
          }
        } else if (nextT < minMs) {
          nextT = minMs;
        }
        this.pathGhostTMs = nextT;
        this.syncPathGhosts();
        this.needsRender = true;
      }
    }

    const camPos = this.camera.position;

    // ② 可见性：共享会话判定（距离优先 → PVS）；有变化时按需渲染补一帧
    const vis = this.session?.updateVisibility();
    if (vis?.changed) this.needsRender = true;

    // ③ 碰撞体/触发器/三角面可视化
    if (this.colliderDebug.hasDebugWork) {
      if (this.colliderDebug.update(camPos, this.colliders, this.config)) {
        this.needsRender = true;
      }
    }

    // ③-2 可交互机关高亮 / 按钮连锁连线：只读实体数据，视线选靶与 F 键走同一规则。
    // 有内容显示时置 needsRender，物理未就绪的按需渲染路径也能看到高亮。
    if (this.interactVisualizer && this.gameplay) {
      const sys = this.gameplay.system;
      let picked = -1;
      if (sys && sys.useEntities.length > 0) {
        this._fwdDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
        this._useEye[0] = this.camera.position.x;
        this._useEye[1] = this.camera.position.y;
        this._useEye[2] = this.camera.position.z;
        this._useDir[0] = this._fwdDir.x;
        this._useDir[1] = this._fwdDir.y;
        this._useDir[2] = this._fwdDir.z;
        picked = this.gameplay.pickUseFromView(this._useEye, this._useDir);
      }
      if (this.interactVisualizer.update(this.camera, sys, picked, now)) {
        this.needsRender = true;
      }
      this.updateInteractAim(picked);
    }

    // ④ 准星射线：计数器满自适应间距才检测一次；开关关闭时清掉上次结果
    if (this.planeInfoEnabled) {
      this.planeInspectCounter++;
      if (this.planeInspectCounter >= this.planeInspectInterval) {
        this.planeInspectCounter = 0;
        const t0 = performance.now();
        this.inspectPlane();
        const cost = performance.now() - t0;
        // 单次超过 4 ms 就让下一轮间隔翻倍（上限 96 帧），低于 1 ms 再减半（下限 12 帧）。
        if (cost > 4 && this.planeInspectInterval < PLANE_INSPECT_INTERVAL_MAX) {
          this.planeInspectInterval = Math.min(PLANE_INSPECT_INTERVAL_MAX, this.planeInspectInterval * 2);
        } else if (cost < 1 && this.planeInspectInterval > PLANE_INSPECT_INTERVAL_MIN) {
          this.planeInspectInterval = Math.max(PLANE_INSPECT_INTERVAL_MIN, Math.floor(this.planeInspectInterval / 2));
        }
      }
    } else if (this.lastPlaneInfo !== null) {
      this.lastPlaneInfo = null;
    }

    // ⑤ 渲染：物理就绪后每帧都渲染；needsRender 只用于物理未就绪时的强制刷新。
    // 近平面在 noclip 下跳过（位置不受碰撞约束）。
    const shouldRender = this.predReady || this.needsRender || this.frameOverlay !== null;
    if (shouldRender) {
      this.needsRender = false;
      this.session?.frame({
        updateVisibility: false,
        updateNearPlane: !this.noclipActive && !!this.bspModelScene,
        lowRefresh: pacing.isLowRefresh,
      });
      if (this.frameOverlay) this.renderFrameOverlay();
    }

    // ⑥ 剔除统计：至少间隔 100ms 才下发一次
    if (now - this.lastStatsAt > 100) {
      this.lastStatsAt = now;
      this.emitCullStats();
    }
  }

  /** 上次下发剔除统计的墙钟毫秒。 */
  private lastStatsAt = 0;

  /** 在共享会话完成主场景渲染后，用同一个 WebGLRenderer 绘制第一人称叠加层。 */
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
      // 叠加层异常不能拖垮主渲染；撤销回调，等下次场景重载再注册。
      this.frameOverlay = null;
      console.error('[render] 第一人称叠加渲染失败，已停用回调：', err);
    } finally {
      renderer.autoClear = previousAutoClear;
      renderer.setRenderTarget(previousTarget);
    }
  }

  /** 注册/注销主场景渲染之后的第一人称叠加层。 */
  setFrameOverlay(callback: FrameOverlay | null): void {
    this.frameOverlay = callback;
    this.needsRender = true;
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

  /** 从当前相机中心沿视线查询静态世界表面（不含触发器）。 */
  raycastView(maxDistance = 4096): ViewHit | null {
    if (!this.camera || !this.bspModelScene) return null;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion).normalize();
    const hit = this.planeInspector.cast(
      this.camera.position,
      forward,
      this.bspModelScene,
      this.solids,
      this.ladders,
      [],
      maxDistance,
    );
    if (!hit) return null;
    return { distance: hit.distance, point: hit.point, normal: hit.normal };
  }

  /** 准星射线检测：从相机位置沿相机前方发射，与 BSP mesh、碰撞体与触发器求交，结果存 `lastPlaneInfo` 供 HUD 读取。 */
  private inspectPlane(): void {
    if (!this.camera || !this.bspModelScene) return;
    this._fwdDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    this.lastPlaneInfo = this.planeInspector.cast(
      this.camera.position,
      this._fwdDir,
      this.bspModelScene,
      this.solids,
      this.ladders,
      this.triggers,
    );
  }

  /** 玩家 `+use`（F 键）：从相机视线找 `reach` 内最近的可交互实体并触发。 */
  usePressed(reach = 80): number {
    if (!this.camera || !this.gameplay) return 0;
    this._fwdDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const eye: [number, number, number] = [this.camera.position.x, this.camera.position.y, this.camera.position.z];
    const dir: [number, number, number] = [this._fwdDir.x, this._fwdDir.y, this._fwdDir.z];
    const picked = this.gameplay.pickUseFromView(eye, dir, reach);
    if (picked < 0) return 0;
    this.gameplay.useEntity(picked);
    this.needsRender = true;
    return 1;
  }

  /** 玩家开火（左键）：从相机视线对最近的可受击实体造成伤害（Boss / 破坏物 / 射击按钮）。 */
  attackPressed(damage = 25, reach = 4096): number {
    return this.attackAttempt(damage, reach).hit;
  }

  /** 核心武器控制器用的开火尝试：区分「没有发射」（未就绪/玩家死亡）和「已发射但未命中」。 */
  attackAttempt(damage = 25, reach = 4096): AttackResult {
    if (!this.camera || !this.gameplay || !this.gameplay.playerAlive) return { fired: false, hit: 0 };
    this._fwdDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const eye: [number, number, number] = [this.camera.position.x, this.camera.position.y, this.camera.position.z];
    const dir: [number, number, number] = [this._fwdDir.x, this._fwdDir.y, this._fwdDir.z];
    const hit = this.gameplay.damageFromView(eye, dir, damage, reach);
    if (hit > 0) this.needsRender = true;
    return { fired: true, hit };
  }

  /** debug 保留主线程 Three，用于第一人称枪模叠加层。 */
  protected createWeaponVisuals(): WeaponVisuals | null {
    return this.renderer ? new WeaponVisuals() : null;
  }

  /** 仅 debug 提供 B 键测试领取入口；正式玩法只认地图武器拾取。 */
  protected override weaponDebugGrant(): boolean {
    return true;
  }

  /** 玩家按 G（关联）：对视线命中的可交互实体展开右侧关联浮层（常驻、可折叠/删除条目），连锁连线同时常驻；对同一实体再按 G 关闭（连线一起收起）；视线内没有可交互物时，若浮层开着也按 G 收起（根实体失效后的冻结态也能关掉）。 */
  chainPressed(reach = 80): number {
    if (!this.camera || !this.gameplay) return 0;
    this._fwdDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const eye: [number, number, number] = [this.camera.position.x, this.camera.position.y, this.camera.position.z];
    const dir: [number, number, number] = [this._fwdDir.x, this._fwdDir.y, this._fwdDir.z];
    const picked = this.gameplay.pickUseFromView(eye, dir, reach);
    if (picked < 0) {
      if (this.interactUi?.hasPanelOpen()) {
        this.interactUi.closePanel();
        this.needsRender = true;
        return 1;
      }
      return 0;
    }
    if (this.interactUi?.isOpenFor(picked)) {
      this.interactUi.closePanel();
      this.needsRender = true;
      return 1;
    }
    const chain = collectEntityChain(this.gameplay.system, picked);
    if (!chain) return 0;
    // 无输出的实体同样打开：浮层里解释「没有输出连接」，比静默无反应更好。
    this.interactUi?.openPanel(chain);
    this.interactVisualizer?.showChainPersistent(picked, this.gameplay.system);
    this.needsRender = true;
    return 1;
  }

  /** 指针锁定状态变化：未锁定时不显示准星 F/G 提示（该状态下 F/G 也不会响应）；浮层保留，但只有解锁后鼠标才能点列表（浮层底部有状态文案提示）。 */
  setInteractHintsEnabled(on: boolean): void {
    this.interactUi?.setEnabled(on);
    this.interactUi?.setPointerLocked(on);
  }

  /** 解锁态按 ESC：先关抽屉再关浮层；返回 true 表示本次 ESC 已被 UI 消费。 */
  dismissInteractUi(): boolean {
    return this.interactUi?.dismissTop() ?? false;
  }

  /** 准星 F/G 提示：与 F/G 同一选靶结果（`pickUseFromView`），无命中时隐藏。 */
  private updateInteractAim(picked: number): void {
    if (!this.interactUi) return;
    const system = this.gameplay?.system ?? null;
    const entity = picked >= 0 ? (system?.getEntity(picked) ?? null) : null;
    if (!entity) {
      this.interactUi.setAim(null);
      return;
    }
    this.interactUi.setAim({
      entityIndex: entity.index,
      title: entityDisplayName(entity),
      subtitle: `${entity.classname || '?'} #${entity.index}`,
      hasChain: entityHasOutputs(entity),
    });
  }

  /** PVS 区域着色开关（debug 面板）：转发共享 RenderSession；返回是否真的开启。 */
  setPvsRegionOverlay(on: boolean): boolean {
    const applied = this.session?.setPvsRegionOverlay(on) ?? false;
    this.needsRender = true;
    return applied;
  }

  // 外部接口

  /** 最近一次准星检测结果（准星开关关闭时被清为 null）。 */
  getPlaneInfo(): PlaneInfo | null {
    return this.lastPlaneInfo;
  }

  /** 调整渲染器与相机的输出尺寸（aspect = width / max(height, 1)，与 near/far 无关）。 */
  resize(width: number, height: number, dpr?: number): void {
    this.session?.resize(width, height, dpr);
    this.needsRender = true;
  }

  /** 面板用：即时改相机 FOV。 */
  setFov(fov: number): void {
    this.session?.setFov(fov);
    this.needsRender = true;
  }

  /** 设置视距剔除距离：夹到 [0, maxCull] 后交给共享会话。 */
  setCullDistance(dist: number): void {
    if (!this.session) return;
    const clamped = Math.max(0, Math.min(dist, this.session.stats().maxCull));
    const applied = this.session.setCullDistance(clamped);
    this.config.lod.cullDistance = applied;
    this.needsRender = true;
  }

  // 物理路径记录（面板控制）
  // 两条线各自独立：渲染物理线（本地 predPhys，每个物理步一点）、tick 物理线（按本地单调步号，
  // 每个物理步一点）；采样点都是脚底中心（PhysWorld 的 x/y/z 原点）。

  /** 让记录器开始收点（之后每个物理步都会在两条线上各落一点）。 */
  startPathRecording(): void {
    this.pathGhostPlaying = false;
    this.lastRenderRecordAtMs = 0;
    this.pathRecorder.start();
    this.syncPathGhosts();
    this.needsRender = true;
  }

  /** 停止收点，已落的点保留在记录器里。 */
  stopPathRecording(): void {
    this.pathRecorder.stop();
    const range = this.pathRecorder.timeRange();
    this.pathGhostTMs = range ? range.endMs : null;
    this.pathGhostPlaying = false;
    this.syncPathGhosts();
    this.needsRender = true;
  }

  /** 记录器当前是否在收点。 */
  isPathRecording(): boolean {
    return this.pathRecorder.isRecording;
  }

  /** 清空已落的点与序号空间，但不改变当前的记录状态。 */
  clearPath(): void {
    this.pathGhostPlaying = false;
    this.pathGhostTMs = null;
    this.pathGhostRangeA = null;
    this.pathGhostRangeB = null;
    this.lastRenderRecordAtMs = 0;
    this.pathRecorder.clear();
    this.needsRender = true;
  }

  /** 单独显隐渲染物理线（两条线对比时可只留 tick 线）。 */
  setPathRenderVisible(visible: boolean): void {
    this.pathRecorder.setRenderVisible(visible);
    this.syncPathGhosts();
    this.needsRender = true;
  }

  /** 单独显隐 tick 物理线（其节点方点标记随该线一起显隐）。 */
  setPathTickVisible(visible: boolean): void {
    this.pathRecorder.setTickVisible(visible);
    this.syncPathGhosts();
    this.needsRender = true;
  }

  /** 单独显隐偏差梳：每条连线从 tick 节点指向渲染线在同一时刻的位置。 */
  setPathDeviVisible(visible: boolean): void {
    this.pathRecorder.setDeviVisible(visible);
    this.needsRender = true;
  }

  /** 单独显隐 tick 节点的方点标记（只关心折线走向时可关掉）。 */
  setPathDotsVisible(visible: boolean): void {
    this.pathRecorder.setDotsVisible(visible);
    this.needsRender = true;
  }

  private pathGhostBounds(range: { startMs: number; endMs: number }): { minMs: number; maxMs: number } {
    const minMs = this.pathGhostRangeA !== null
      ? Math.max(range.startMs, Math.min(range.endMs, this.pathGhostRangeA))
      : range.startMs;
    const rawMax = this.pathGhostRangeB !== null
      ? Math.max(range.startMs, Math.min(range.endMs, this.pathGhostRangeB))
      : range.endMs;
    const maxMs = rawMax > minMs ? rawMax : range.endMs;
    return { minMs, maxMs };
  }

  private currentPathGhostTMs(range: { startMs: number; endMs: number }): number {
    if (this.pathGhostTMs === null) return range.endMs;
    return Math.max(range.startMs, Math.min(range.endMs, this.pathGhostTMs));
  }

  private syncPathGhosts(): { render: PathGhostSample | null; tick: PathGhostSample | null } {
    const range = this.pathRecorder.timeRange();
    if (!range) return this.pathRecorder.updateGhostsAt(null, { hideWhileRecording: true });
    const tMs = this.currentPathGhostTMs(range);
    return this.pathRecorder.updateGhostsAt(tMs, { hideWhileRecording: true });
  }

  setPathGhostVisible(visible: boolean): void {
    this.pathRecorder.setGhostVisible(visible);
    this.syncPathGhosts();
    this.needsRender = true;
  }

  setPathGhostRatio(ratio: number): void {
    this.pathGhostPlaying = false;
    const range = this.pathRecorder.timeRange();
    if (range) {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
      this.pathGhostTMs = range.startMs + range.durationMs * clamped;
    }
    this.syncPathGhosts();
    this.needsRender = true;
  }

  setPathGhostElapsedMs(elapsedMs: number): void {
    this.pathGhostPlaying = false;
    const range = this.pathRecorder.timeRange();
    if (range) {
      const clamped = Math.max(0, Math.min(range.durationMs, Number.isFinite(elapsedMs) ? elapsedMs : range.durationMs));
      this.pathGhostTMs = range.startMs + clamped;
    }
    this.syncPathGhosts();
    this.needsRender = true;
  }

  stepPathGhost(line: 'render' | 'tick', delta: number): boolean {
    this.pathGhostPlaying = false;
    const range = this.pathRecorder.timeRange();
    if (!range) return false;
    const nextT = this.pathRecorder.stepTimeFrom(line, this.currentPathGhostTMs(range), delta);
    if (nextT === null) return false;
    this.pathGhostTMs = nextT;
    this.syncPathGhosts();
    this.needsRender = true;
    return true;
  }

  seekPathGhostEdge(edge: 'start' | 'end'): void {
    this.pathGhostPlaying = false;
    const range = this.pathRecorder.timeRange();
    if (!range) return;
    const { minMs, maxMs } = this.pathGhostBounds(range);
    this.pathGhostTMs = edge === 'start' ? minMs : maxMs;
    this.syncPathGhosts();
    this.needsRender = true;
  }

  setPathGhostSpeed(speed: number): void {
    if (!Number.isFinite(speed)) return;
    this.pathGhostSpeed = Math.max(0.05, Math.min(4, speed));
  }

  setPathGhostLoop(loop: boolean): void {
    this.pathGhostLoop = loop;
  }

  setPathGhostRangeA(): void {
    const range = this.pathRecorder.timeRange();
    if (!range) return;
    const cur = this.currentPathGhostTMs(range);
    this.pathGhostRangeA = cur;
    if (this.pathGhostRangeB !== null && this.pathGhostRangeB <= cur) this.pathGhostRangeB = null;
  }

  setPathGhostRangeB(): void {
    const range = this.pathRecorder.timeRange();
    if (!range) return;
    const cur = this.currentPathGhostTMs(range);
    this.pathGhostRangeB = cur;
    if (this.pathGhostRangeA !== null && this.pathGhostRangeA >= cur) this.pathGhostRangeA = null;
  }

  clearPathGhostRange(): void {
    this.pathGhostRangeA = null;
    this.pathGhostRangeB = null;
  }

  isPathGhostPlaying(): boolean {
    return this.pathGhostPlaying;
  }

  togglePathGhostPlay(): boolean {
    const range = this.pathRecorder.timeRange();
    if (!range || range.durationMs <= 0 || this.pathRecorder.isRecording) {
      this.pathGhostPlaying = false;
      return false;
    }
    if (this.pathGhostPlaying) {
      this.pathGhostPlaying = false;
      return false;
    }
    const { minMs, maxMs } = this.pathGhostBounds(range);
    const cur = this.currentPathGhostTMs(range);
    if (cur >= maxMs - 0.5 || cur < minMs) this.pathGhostTMs = minMs;
    else this.pathGhostTMs = cur;
    this.pathGhostPlaying = true;
    this.pathGhostLastMs = performance.now();
    this.syncPathGhosts();
    this.needsRender = true;
    return true;
  }

  getPathGhostStatus(): {
    visible: boolean;
    playing: boolean;
    speed: number;
    loop: boolean;
    ratio: number;
    elapsedMs: number;
    durationMs: number;
    renderIndex: number;
    renderCount: number;
    tickIndex: number;
    tickCount: number;
    renderPosture: string;
    tickPosture: string;
    gapHu: number | null;
    rangeStartMs: number | null;
    rangeEndMs: number | null;
  } {
    const range = this.pathRecorder.timeRange();
    const durationMs = range?.durationMs ?? 0;
    const tMs = range ? this.currentPathGhostTMs(range) : null;
    const elapsedMs = range && tMs !== null ? Math.max(0, tMs - range.startMs) : 0;
    const ratio = durationMs > 0 ? Math.max(0, Math.min(1, elapsedMs / durationMs)) : 1;
    const samples = this.syncPathGhosts();
    const fmt = (s: PathGhostSample | null): string =>
      !s ? '无' : s.ducked ? (s.onGround ? '地面蹲' : '空中蹲') : s.onGround ? '地面站' : '空中站';
    const gapHu = samples.render && samples.tick
      ? Math.hypot(
          samples.render.pos[0] - samples.tick.pos[0],
          samples.render.pos[1] - samples.tick.pos[1],
          samples.render.pos[2] - samples.tick.pos[2],
        )
      : null;
    return {
      visible: this.pathRecorder.isGhostVisible(),
      playing: this.pathGhostPlaying,
      speed: this.pathGhostSpeed,
      loop: this.pathGhostLoop,
      ratio,
      elapsedMs,
      durationMs,
      renderIndex: tMs !== null ? this.pathRecorder.nodeIndexAt('render', tMs) : -1,
      renderCount: this.pathRecorder.nodeCount('render'),
      tickIndex: tMs !== null ? this.pathRecorder.nodeIndexAt('tick', tMs) : -1,
      tickCount: this.pathRecorder.nodeCount('tick'),
      renderPosture: fmt(samples.render),
      tickPosture: fmt(samples.tick),
      gapHu,
      rangeStartMs: range && this.pathGhostRangeA !== null ? Math.max(0, this.pathGhostRangeA - range.startMs) : null,
      rangeEndMs: range && this.pathGhostRangeB !== null ? Math.max(0, this.pathGhostRangeB - range.startMs) : null,
    };
  }

  /** 折线形状统计：段数、轴对齐段数、折角超过 45° 的段数、绘制长度、节点间直线长度与两者比值。 */
  getPathShapeStats(): {
    total: number;
    axis: number;
    hard45: number;
    drawnLen: number;
    directLen: number;
    lenRatio: number;
  } {
    return this.pathRecorder.shapeStats();
  }

  /** 路径距离统计（HU）：三组量口径不同，不可混用。 */
  getPathDeviStats(): {
    n: number;
    mean: number;
    max: number;
    green: number;
    yellow: number;
    red: number;
    perp: DistStats;
    residual: DistStats;
  } {
    return this.pathRecorder.deviStats();
  }

  /** 两条线各自已落的点数。 */
  getPathCounts(): { render: number; tick: number } {
    return this.pathRecorder.counts();
  }

  /** 导出路径 JSON（两条线的时间序列；`meta` 原样并入导出对象，供会话标签用）。 */
  exportPathJson(meta?: Record<string, unknown>): string {
    return this.pathRecorder.toJson(meta);
  }

  /** 导出 CSV，列为 line,t_ms,x_hu,y_hu,z_hu。 */
  exportPathCsv(): string {
    return this.pathRecorder.toCsv();
  }

  // 飞行轨迹录制 / 复播（面板「飞行轨迹」与 `__vbspFlight` 共用）
  // 与上面的物理路径记录是两件事：这里采的是相机位姿，复播直接把相机钉到样本上，
  // 不推进物理、不吃输入，所以 noclip 穿过几何、反复 seek 到同一时刻，画面都一致。

  private syncFlightVisuals(): void {
    const hideActive = this.flightPath.isRecording || this.flightPlayback !== null;
    const label = this.config.debug.showFlightStatus ? formatFlightTrailLabel(this.getFlightStatusSnapshot()) : null;
    this.flightVisuals.update(this.flightPath, this.flightPreviewRatio, hideActive, label);
  }

  /** 开始录制飞行轨迹（清空已有轨迹；复播中调用会先停掉复播，避免把复播位姿录进去）。 */
  startFlightRecording(): void {
    this.stopFlightPlayback();
    this.flightPath.start(performance.now());
    this.flightVisuals.rebuildTrail(this.flightPath);
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  /** 停止录制：已落的点保留，可继续导出 / 复播。 */
  stopFlightRecording(): void {
    this.flightPath.stop();
    this.flightPreviewRatio = 1;
    this.flightVisuals.rebuildTrail(this.flightPath);
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  /** 是否正在录制飞行轨迹。 */
  isFlightRecording(): boolean {
    return this.flightPath.isRecording;
  }

  /** 清空飞行轨迹（不改录制状态；复播中调用会先停掉复播）。 */
  clearFlightPath(): void {
    this.stopFlightPlayback();
    this.flightPath.clear();
    this.flightPreviewRatio = 1;
    this.flightVisuals.rebuildTrail(this.flightPath);
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  /** 记录当前地图名（导出轨迹时写进 meta；`loadScene` 成功后由 app.ts 调用）。 */
  setFlightMapName(name: string): string {
    this.flightMapName = name;
    return this.flightMapName;
  }

  /** 轨迹状态：点数、时长、是否在录（复播状态另见 `getFlightPlayback`）。 */
  getFlightStatus(): FlightPathStatus {
    return this.flightPath.status();
  }

  /** 准星旁状态条与轨迹旁标签共用的完整状态快照（录制/复播/预览）。 */
  getFlightStatusSnapshot(): FlightStatusSnapshot {
    const status = this.flightPath.status();
    const preview = this.getFlightPreviewStatus();
    return {
      recording: status.recording,
      count: status.count,
      durationMs: status.durationMs,
      playback: this.getFlightPlayback(),
      preview: { ratio: preview.ratio, tMs: preview.tMs, durationMs: preview.durationMs },
    };
  }

  /** 导出轨迹 JSON：`meta.map` 缺省填当前地图名。 */
  exportFlightJson(meta: FlightFileMeta = {}): string {
    return this.flightPath.toJson({ map: this.flightMapName, ...meta });
  }

  /** 载入轨迹 JSON（替换当前轨迹，不开始录制）；格式错时抛错，由 UI/脚本显示。 */
  loadFlightJson(text: string): FlightLoadResult {
    const result = this.flightPath.loadJson(text);
    this.flightPreviewRatio = 1;
    this.flightVisuals.rebuildTrail(this.flightPath);
    this.syncFlightVisuals();
    this.needsRender = true;
    return result;
  }

  /** 从头复播（需要已载入轨迹）。`speed` 夹到 [0.05, 16]，`loop` 为真时播到末尾回绕。复播期间输入被清零（否则物理会把角色推走），相机完全由轨迹决定。 */
  playFlight(opts: { speed?: number; loop?: boolean } = {}): boolean {
    if (this.flightPath.count === 0) return false;
    this.flightPlayback = {
      tMs: 0,
      speed: Math.max(0.05, Math.min(opts.speed ?? 1, 16)),
      loop: opts.loop === true,
      paused: false,
      lastWallMs: performance.now(),
      holdBackup: this.poseHold,
    };
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.syncFlightVisuals();
    this.needsRender = true;
    return true;
  }

  /** 暂停复播：停住时钟，但仍每帧把当前样本摆到相机上。 */
  pauseFlight(): void {
    if (this.flightPlayback) this.flightPlayback.paused = true;
  }

  /** 继续复播（丢弃暂停期间的时间间隙）。 */
  resumeFlight(): void {
    const pb = this.flightPlayback;
    if (!pb) return;
    pb.paused = false;
    pb.lastWallMs = performance.now();
  }

  /** 定位到轨迹 `tMs` 并停在当前样本（复播中调用则暂停在该时刻）。截图脚本用它：`load` → `seek(t)` → 等两帧 → 截图。 */
  seekFlight(tMs: number): void {
    const duration = this.flightPath.durationMs;
    const t = Math.max(0, Math.min(Number.isFinite(tMs) ? tMs : 0, duration));
    const now = performance.now();
    const pb = this.flightPlayback;
    if (pb) {
      pb.tMs = t;
      pb.paused = true;
      pb.lastWallMs = now;
    } else {
      this.flightPlayback = {
        tMs: t,
        speed: 1,
        loop: false,
        paused: true,
        lastWallMs: now,
        holdBackup: this.poseHold,
      };
    }
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  /** 结束复播并把位姿冻结还原成复播前的状态（相机随即回到物理/用户钉点）。 */
  stopFlightPlayback(): void {
    const pb = this.flightPlayback;
    if (!pb) return;
    this.flightPlayback = null;
    this.poseHold = pb.holdBackup;
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  setFlightVisualVisible(visible: boolean): void {
    this.flightVisuals.setVisible(visible);
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  setFlightPreviewRatio(ratio: number): void {
    this.flightPreviewRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
    this.syncFlightVisuals();
    this.needsRender = true;
  }

  getFlightPreviewStatus(): { visible: boolean; ratio: number; tMs: number; durationMs: number } {
    const durationMs = this.flightPath.durationMs;
    return {
      visible: this.flightVisuals.isVisible(),
      ratio: this.flightPreviewRatio,
      tMs: durationMs * this.flightPreviewRatio,
      durationMs,
    };
  }

  /** 是否处于复播（含暂停）。 */
  isFlightPlaying(): boolean {
    return this.flightPlayback !== null;
  }

  /** 运行期改复播速率（面板下拉即时生效，不必重播）。 */
  setFlightSpeed(speed: number): void {
    const pb = this.flightPlayback;
    if (!pb || !Number.isFinite(speed)) return;
    pb.speed = Math.max(0.05, Math.min(speed, 16));
  }

  /** 运行期改循环开关（播到末尾时才用得上）。 */
  setFlightLoop(loop: boolean): void {
    if (this.flightPlayback) this.flightPlayback.loop = loop;
  }

  /** 复播进度快照（面板状态行/脚本用）；未复播返回 null。 */
  getFlightPlayback(): { tMs: number; durationMs: number; speed: number; loop: boolean; paused: boolean } | null {
    const pb = this.flightPlayback;
    if (!pb) return null;
    return { tMs: pb.tMs, durationMs: this.flightPath.durationMs, speed: pb.speed, loop: pb.loop, paused: pb.paused };
  }

  /** 每帧推进复播：按墙钟前进 `tMs`，取插值样本写进 `poseHold`。播到末尾时 `loop` 回绕，否则停在末尾（保持画面，不弹回玩家位置）。 */
  private advanceFlightPlayback(nowMs: number): void {
    const pb = this.flightPlayback;
    if (!pb) return;
    const duration = this.flightPath.durationMs;
    if (!pb.paused) {
      pb.tMs += Math.max(0, nowMs - pb.lastWallMs) * pb.speed;
      pb.lastWallMs = nowMs;
      if (pb.tMs >= duration) {
        if (pb.loop && duration > 0) pb.tMs = pb.tMs % duration;
        else {
          pb.tMs = duration;
          pb.paused = true;
        }
      }
    }
    // 复播期不让输入影响物理：相机由轨迹决定，但角色乱跑会把实体/触发器带偏
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    const sample = this.flightPath.sampleAt(pb.tMs);
    if (!sample) {
      this.stopFlightPlayback();
      return;
    }
    this.poseHold = {
      x: sample.x,
      y: sample.y,
      z: sample.z,
      yawRad: sample.yaw * DEG2RAD,
      pitchRad: sample.pitch * DEG2RAD,
    };
    this.needsRender = true;
  }

  /** 应用配置 patch：先按 `section` 把字段并进 `config[section]`，再做该段的联动—— `lighting` 只标脏重渲（基础灯未装配，见字段区注释）、`debug` 重灌三组可视化开关与准星开关、`input` 交给相机控制器、`texture` 触发一次画质应用、`lod` 只需重渲一帧。 */
  applyConfigPatch(section: keyof RuntimeConfig, patch: Record<string, unknown>): void {
    const target = this.config[section];
    if (!target || typeof target !== 'object') return;
    Object.assign(target, patch);
    if (section === 'lighting') {
      // 基础灯未装配（默认 intensity=0，见字段区注释）：该段当前只需重渲一帧。
      this.needsRender = true;
    } else if (section === 'debug') {
      this.colliderDebug.setDebugFlags(
        this.config.debug.showSolids,
        this.config.debug.showTriggers,
        this.config.debug.triggerViewDistance,
        this.config.debug.brushViewDistance,
      );
      this.colliderDebug.setTriDebugFlags(
        this.config.debug.showPhy,
        this.config.debug.showVis,
        this.config.debug.phyViewDistance,
        this.config.debug.visViewDistance,
      );
      this.colliderDebug.setBevelVisible(this.config.debug.showBevel);
      this.colliderDebug.setPhyBevelVisible(this.config.debug.showPhyBevel);
      this.colliderDebug.setEntityTriggerVisibility(
        this.pushTriggerDebugVisible,
        this.otherTriggerDebugVisible,
      );
      this.planeInfoEnabled = this.config.debug.showPlaneInfo;
      this.syncFlightVisuals();
      this.needsRender = true;
    } else if (section === 'input' && this.cameraController) {
      this.cameraController.applyInputConfig(this.config.input);
    } else if (section === 'physics') {
      // 计算帧率上限是独立参数 `physics.computeRateCap`（与权威物理步长 tickRate 无关），
      // 运行期面板改动/配置回灌都从这里统一对齐时钟目标频率。
      this.setComputeRateCap(this.config.physics.computeRateCap);
      // 权威物理步长随面板 tickRate 即时生效（48–128）。
      this.setPhysicsTickRate(this.config.physics.tickRate);
      // 横向限速同理：面板「横向限速」与地图 `sv_maxvelocity` 由共享宿主取小后下发。
      this.setHorizontalSpeedCap(this.config.physics.maxHorizontalSpeed);
    } else if (section === 'lod') {
      this.needsRender = true;
    } else if (section === 'texture') {
      void this.applyTextureQuality(this.config.texture.quality);
    }
  }

  // 纹理画质切换（原始 / mosaic 压缩低清）

  /** 按画质档位替换场景全部贴图：mini = mosaic 字节码还原低清 PNG； original = 恢复缓存的原图。 */
  async applyTextureQuality(quality: 'original' | 'mini'): Promise<void> {
    console.log(`[renderer] 画质切换 → ${quality}，bspModelScene=${!!this.bspModelScene}`);
    const stats = await this.session?.applyTextureQuality(quality);
    if (!stats) return;
    console.log(`[renderer] 场景贴图 ${stats.mapCount} 个`);
    console.log(
      `[renderer] mini 匹配 ${stats.matched}/${stats.mapCount}；未匹配:`,
      stats.noMatch.slice(0, 12),
    );
    this.needsRender = true;
  }

  // 缺失材质纹理回退
  // 已在 GLB 导出期完成（export_glb_with_pakfile_models_with_defaults）：
  // Rust 侧对缺失材质直接嵌入默认纹理包的低清纹理，渲染端零后期处理。

  // 主线程唯一物理线（app.ts 接线入口）

  /** 主线程构建 PhysWorld（唯一物理：世界+碰撞+输入+渲染）。 */
  buildPredictionWorld(world: RendererWorldData): void {
    const phys = new PhysWorld();
    buildPhysWorldData(phys, world);
    if (this.deathY !== null) {
      phys.set_death_y(this.deathY);
    }
    this.predPhys = phys;
    // 物理世界就绪后用 `MASK_SOLID` 口径重新截断 env_laser：零体积线段扫掠只认实体 brush，
    // 触发体 / nodraw / 水面天然被忽略（改用渲染网格 Raycaster 会把梁误截，坡上应有的光线消失）。
    // 光束对象由共享会话持有（载图期装配），这里只把「物理线截断函数」注入给它。
    this.session?.setLaserPhysicsTrace((s, e) => {
      const r = phys.debug_line_trace(s.x, s.y, s.z, e.x, e.y, e.z);
      return r[0];
    });
    this.predReady = true;
    this.noclipActive = false;
    this.pacer.resetTiming();
    this.presentation?.resetTimebase();
    // 新世界：清空相机插值样本，由首帧重新贴齐。
    this.clearPendingInput();
    this.snapCamera();
  }

  /** 相机立即对齐当前物理状态（相机位置 = 眼睛 = origin + eyeHeight）。 */
  syncCameraToCurrentState(): void {
    const st = this.predPhys?.state() as
      | { posX: number; posY: number; posZ: number; yaw: number; pitch: number; eyeHeight: number }
      | undefined;
    if (!st || !this.cameraController) return;
    // 事件级路径（回放写回）不复用槽位池：`prev2PhysState` 可能仍指向池内对象，
    // 原地复写会污染插值样本；此路径每次人工触发一次，分配开销无关紧要。
    const next: CameraState = {
      x: st.posX,
      y: st.posY + st.eyeHeight,
      z: st.posZ,
      yaw: st.yaw,
      pitch: st.pitch,
      eyeHeight: st.eyeHeight,
    };
    this.lastCamEyeHeight = st.eyeHeight;
    this.cameraPrev = next;
    this.cameraCur = next;
    this.cameraCurAtMs = performance.now();
    this.viewYaw = next.yaw;
    this.viewPitch = next.pitch;
    this.viewInitialized = true;
    this.physicsAccumulator = 0;
    this.updateCamera(performance.now());
  }

  /** 物理实例输入（app 事件回调喂入；唯一输入通道）。 */
  feedInput(dx: number, dy: number, keysMask: number): void {
    // 只入队：鼠标增量由 stepVisual 按计算步消费（与 game 同形），输入回调绝不写相机。
    this.viewDx += dx;
    this.viewDy += dy;
    this.pendingDx += dx;
    this.pendingDy += dy;
    const wheelBit = (this.pendingKeys | keysMask) & KEY_MASK.wheelJump;
    this.pendingKeys = (keysMask & ~KEY_MASK.wheelJump) | wheelBit;
  }

  // 输入回放模式（debug 专属；见 src/debug-tools/input-recorder.ts）

  /** 开/关回放模式。 */
  setReplayMode(on: boolean): void {
    this.replayMode = on;
    this.replayDtS = null;
    this.clearPendingInput();
  }

  /** 当前是否回放模式（`__wsInput.counts` 用）。 */
  isReplayMode(): boolean {
    return this.replayMode;
  }

  /** 单步闸门（诊断/确定性验证专用）：`setManualSteps(n>0)` 打开闸门——渲染主循环每帧最多推进 1 个物理步、共 n 次，之后跳过物理推进直到再次调用； `setManualSteps(0)` 关闭闸门，恢复逐帧连续推进（正常游玩路径）。 */
  setManualSteps(n: number): void {
    if (n <= 0) {
      this.stepGated = false;
      this.stepQuota = 0;
      return;
    }
    this.stepGated = true;
    this.stepQuota = Math.floor(n);
  }

  /** 直接把玩家全状态写进渲染物理（输入回放起点对齐专用；debug 专属）。 */
  setPredictionState(
    posX: number, posY: number, posZ: number,
    yawDeg: number, pitchDeg: number,
    velX: number, velY: number, velZ: number,
    onGround: boolean,
  ): void {
    try {
      this.predPhys?.set_state(posX, posY, posZ, yawDeg, pitchDeg, velX, velY, velZ, onGround);
    } catch (err) {
      console.error('[renderer] set_state（回放起点对齐）失败:', err);
    }
    // 相机立即跟上（否则回放首帧会从上一处位置插值过来，首帧位置读数失真）
    this.snapCamera();
    this.syncCameraToCurrentState();
  }

  /** 全量状态快照（`state_full_json(false)`）：输入回放起点对齐使用完整状态，不依赖部分字段（debug 专属）。 */
  captureFullPhysState(): string | null {
    const phys = this.predPhys;
    if (!phys) return null;
    try {
      return phys.state_full_json(false);
    } catch (err) {
      console.error('[renderer] state_full_json（回放起点快照）失败:', err);
      return null;
    }
  }

  /** 用全量种子 JSON 写回渲染物理（`set_state_ex`）。 */
  restoreFullPhysState(json: string): boolean {
    const phys = this.predPhys;
    if (!phys) return false;
    try {
      phys.set_state_ex(json);
      return true;
    } catch (err) {
      console.warn('[renderer] set_state_ex（回放起点写回）失败，回退部分对齐:', err);
      return false;
    }
  }

  /** 碰撞箱体型（立即生效）。 */
  override setPredictionHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    super.setPredictionHull(halfWidth, standHeight, duckHeight);
    this.pathRecorder.setHull(halfWidth, standHeight, duckHeight);
    this.flightVisuals.setHull(halfWidth, standHeight, duckHeight);
    this.flightVisuals.rebuildTrail(this.flightPath);
    this.syncPathGhosts();
    this.syncFlightVisuals();
  }

  /** noclip 模式（Rust set_noclip：tick 走 noclip_step 无碰撞纯移动）。 */
  override setPredictionNoclip(active: boolean): void {
    this.noclipActive = active;
    super.setPredictionNoclip(active);
  }

  /** 传送到任意坐标（自定义传送点；yaw 缺省 = 保持当前朝向）。 */
  teleportToPos(pos: number[], yawDeg?: number): void {
    const phys = this.predPhys;
    if (!phys) return;
    const cur = phys.state() as { yaw: number };
    phys.teleport_to(pos[0], pos[1], pos[2], yawDeg ?? cur.yaw);
    this.snapCamera();
  }

  /** 当前主线程物理实例（InputBridge 绑定面板参数/碰撞箱用；未建图时为 null）。 */
  getPhysWorld(): PhysWorld | null {
    return this.predPhys;
  }

  /** 当前预测物理状态（脚底原点 + yaw；核心运行时/诊断用，只读）。 */
  predictionState(): { posX: number; posY: number; posZ: number; yaw: number } | null {
    const st = this.predPhys?.state() as
      | { posX: number; posY: number; posZ: number; yaw: number }
      | undefined;
    return st ? { posX: st.posX, posY: st.posY, posZ: st.posZ, yaw: st.yaw } : null;
  }

  /** 合并后的渲染场景根（核心呈现层遍历几何用；只读，不暴露 three 具体类型）。换图后 `session` 里的 root 会重建，消费方须重新取。 */
  getSceneRoot(): unknown {
    return this.scene;
  }

  /** 设置死亡 Y 阈值（loadScene 后由 onSceneLoaded 回调传入）。 */
  override setDeathY(y: number): void {
    this.deathY = y;
    super.setDeathY(y);
  }

  /** 位置突变归零（显式重置允许覆盖：respawn/teleport/noclip 切换/检查点回退）：把状态写进主线程 PhysWorld 并让相机直接贴齐。 */
  resetTo(pos: number[], yawDeg: number, pitchDeg = 0): void {
    this.predPhys?.set_state(pos[0], pos[1], pos[2], yawDeg, pitchDeg, 0, 0, 0, true);
    this.clearPendingInput();
    this.snapCamera();
  }

  /** 当前物理全状态（自定义传送点保存位置 / HUD 采样用）。 */
  getCurrentState(): {
    pos: { x: number; y: number; z: number };
    yaw: number;
    pitch: number;
    vel: { x: number; y: number; z: number };
    onGround: boolean;
  } {
    if (!this.predPhys) return { pos: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, vel: { x: 0, y: 0, z: 0 }, onGround: false };
    const st = this.predPhys.state() as {
      posX: number; posY: number; posZ: number;
      yaw: number; pitch: number;
      velX: number; velY: number; velZ: number;
      onGround: boolean;
    };
    return {
      pos: { x: st.posX, y: st.posY, z: st.posZ },
      yaw: st.yaw,
      pitch: st.pitch,
      vel: { x: st.velX, y: st.velY, z: st.velZ },
      onGround: st.onGround,
    };
  }

  /** 当前 PVS cluster（HUD cluster 显示用；无 PVS = -1）。 */
  getPvsCluster(): number {
    return this.session?.pvsManager?.currentClusterId ?? -1;
  }

  /** 当前相机位姿（HUD 朝向显示 / 复现截图用）。 */
  getCameraPose(): { pos: [number, number, number]; yawDeg: number; pitchDeg: number } | null {
    const pose = cameraPoseOf(this.camera);
    if (!pose) return null;
    return { pos: pose.pos, yawDeg: pose.yawDeg, pitchDeg: pose.pitchDeg };
  }

  /** 输入回放起点快照（debug 专属；见 src/debug-tools/input-recorder.ts）。 */
  captureReplayState(): {
    state: InputReplayInitialState | null;
    hull: InputReplayHull;
    physics: Record<string, unknown>;
    seed: string | null;
  } {
    const st = this.predPhys?.state() as
      | {
          posX: number; posY: number; posZ: number;
          yaw: number; pitch: number;
          velX: number; velY: number; velZ: number;
          onGround: boolean;
        }
      | undefined;
    const rp = this.config?.player ?? ({} as RuntimeConfig['player']);
    return {
      state: st
        ? {
            pos: { x: st.posX, y: st.posY, z: st.posZ },
            yaw: st.yaw,
            pitch: st.pitch,
            vel: { x: st.velX, y: st.velY, z: st.velZ },
            onGround: st.onGround,
          }
        : null,
      hull: { halfWidth: rp.radius, standHeight: rp.standHeight, duckHeight: rp.duckHeight },
      physics: this.config ? buildDebugPredictionParams(this.config) : {},
      seed: this.captureFullPhysState(),
    };
  }

  // GLB 加载：走共享 buildMapScene（src/renderer-shared/scene/scene-builder.ts）。

  /** 遍历 mesh 存储 userData 元数据（材质/纹理分类，供调试/剔除）。 */
  private collectMetadata(scene: THREE.Scene): void {
    scene.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      const mat = mesh.material as THREE.Material | THREE.Material[];
      const firstMat = Array.isArray(mat) ? mat[0] : mat;
      if (!firstMat) return;
      const materialName = (firstMat.name ?? '').toLowerCase();
      const basicMat = firstMat as THREE.MeshBasicMaterial;
      const map = (basicMat as unknown as { map?: THREE.Texture | null }).map;
      const textureName = map?.name ? map.name.toLowerCase() : '';
      const combined = `${materialName} ${textureName}`;
      mesh.userData.vbsp = {
        isTools: combined.includes('tools/') || combined.includes('tools\\'),
        isNodraw: combined.includes('nodraw'),
        hasTexture: !!map,
        isWater: combined.includes('water'),
        isTrans: !!firstMat.transparent,
        isLightEmissive:
          combined.includes('light') ||
          combined.includes('emit') ||
          combined.includes('glow') ||
          combined.includes('sky'),
        textureName: map?.name ?? '',
        materialName: firstMat.name ?? '',
      };
    });
  }

  /** 回传剔除统计（共享会话的可见性 + PVS 数据）。 */
  private emitCullStats(): void {
    if (!this.onCullStats || !this.session) return;
    const lodStats = this.session.stats();
    if (lodStats.total <= 0) return;
    const pvsStats = this.session.pvsStats();
    this.onCullStats({
      visible: lodStats.visible,
      total: lodStats.total,
      cullDist: lodStats.cullDistance,
      rev: lodStats.rev,
      reasons: lodStats.reasons,
      pvs: {
        cluster: pvsStats.currentCluster,
        visibleClusters: pvsStats.visibleCount,
        totalClusters: pvsStats.totalClusters,
        pvsHidden: lodStats.pvsHidden,
        near: lodStats.near,
        far: lodStats.far,
      },
    });
  }

  // 复用向量
  private readonly _fwdDir = new THREE.Vector3();
  private readonly _useEye: [number, number, number] = [0, 0, 0];
  private readonly _useDir: [number, number, number] = [0, 0, 0];
  /** 安装 `globalThis.__vbspFrameProbe`（与 game 共用 `src/renderer-shared/render/frame-probe.ts`）。 */
  installFrameProbe(): void {
    installGameFrameProbe({
      isReady: () => this.predReady && this.scene !== null && this.camera !== null,
      isRenderWorkerMode: () => false,
      phys: () => this.predPhys,
      gameplay: () => this.gameplay,
      scene: () => this.scene,
      camera: () => this.camera,
      respawn: () => {
        this.predPhys?.respawn();
      },
      setHoldPoint: (point) => {
        if (!point) {
          this.poseHold = null;
          return;
        }
        const [yawRad, pitchRad] = yawPitchRadOf({ pos: [point.x, point.y, point.z], yawDeg: point.yaw, pitchDeg: point.pitch });
        const eyeH = (this.predPhys?.state() as { eyeHeight?: number } | undefined)?.eyeHeight ?? 64;
        this.poseHold = { x: point.x, y: point.y + eyeH, z: point.z, yawRad, pitchRad };
      },
      feedInput: (dx, dy, mask) => this.feedInput(dx, dy, mask),
      applyTextureQuality: (quality) => this.applyTextureQuality(quality),
      speedCapApplied: () => this.speedCapApplied,
    });
  }

}

const DEG2RAD = Math.PI / 180;
