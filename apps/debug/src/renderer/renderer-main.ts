/**
 * WebSurf debug 工程的主线程渲染器 `RendererMain`：一帧内做的事固定为
 * 「推进本地物理 → 相机同步 → LOD/可见性剔除 → 雾与可视化（碰撞箱、触发器、准星射线）
 * → draw call」。
 *
 * 物理线：本类自持 `PhysWorld`（`apps/debug/pkg/websurf_wasm.js`，由
 * `apps/debug/src/main-wasm.ts` 的 `ensureMainWasm` 完成 `initSync`），与 game 一样按
 * `physics.tickRate`（默认 64Hz）固定步进；渲染循环在 1000Hz 计算步里消费输入并用
 * 前后两份物理状态插值相机，视角不等待 64Hz 物理 tick。
 *
 * 场景数据来源：`loadScene` 收 `apps/debug/src/worker/worker-types.ts` 的 `SceneDataMessage`，
 * 由 `apps/debug/src/app.ts` 的 `handleLoadBsp` 经 `buildWorldBundle`
 * （`src/ts-shared/phys/world-builder.ts`）在主线程解析后传入。
 *
 * **渲染装配与每帧绘制全部委托共享 `RenderSession`**（`src/renderer-shared/scene/render-session.ts`）：
 * renderer/scene/camera、GLB 装配、分块合并、天空层、环境/雾、可见性、近平面、贴图画质、探针
 * 都只在共享层存在一份；本类只保留 debug 特有线（物理、相机输入、可视网格、路径/准星、
 * 按需渲染）与数据源。碰撞体交 `adaptBrushes`、传送触发器交 `TeleportManager`。
 *
 * debug 侧子管理器：`CameraController`（视角输入）、
 * `ColliderDebug`（碰撞体与触发器可视化）、`PathRecorder`（物理轨迹取样）、
 * `PlaneInspector`（准星射线）。主线程单权威物理，物理与渲染同帧同源。
 */

import { writeRenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { installPoseEntry, cameraPoseOf, yawPitchRadOf } from '../../../../src/renderer-shared/camera/pose-entry.js';
import * as THREE from 'three';
// mosaic 画质切换：主线程懒初始化同一 wasm 模块（与 worker 实例互不影响）
import { ensureMainWasm, mosaic_decode } from '../main-wasm.js';
// 主线程唯一物理线：PhysWorld 与 BspProcessor 同模块（main-wasm 已 initSync）
import { PhysWorld } from '../../pkg/websurf_wasm.js';
import type { RuntimeConfig } from '../config.js';
import type { PlaneInfo, SceneDataMessage } from '../worker/worker-types.js';

import { M_YAW } from '../../../../src/ts-shared/input/input-layer.js';
import { KEY_MASK } from '../../../../src/ts-shared/input/key-mask.js';
import type { Brush } from '../physics/physics/Collision/Collision.types.js';
import type { TeleportTrigger } from '../world/teleport-manager.js';
import { TeleportManager } from '../world/teleport-manager.js';
import { adaptBrushes } from '../world/collider-adapter.js';
import type { EntitySystemStats } from '../../../../src/ts-shared/entity/entity-system.js';
import type { RawPlayerState } from '../../../../src/ts-shared/entity/host.js';
import type { EntityEvent } from '../../../../src/ts-shared/entity/types.js';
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
import { CameraController } from './camera-controller.js';
import { ColliderDebug } from './collider-debug.js';
import { installDropRecorder, dropRecorderTick } from './drop-recorder.js';
import type { PhyBevelPiece } from './collider-debug.js';
import { PathRecorder } from './path-recorder.js';
import type { DistStats, PathGhostSample } from './path-recorder.js';
import { FlightPathRecorder } from './flight-path.js';
import type { FlightFileMeta, FlightLoadResult, FlightPathStatus } from './flight-path.js';
import { FlightPathVisuals } from './flight-path-visuals.js';
import type { InputReplayInitialState, InputReplayHull } from '../input/input-recorder.js';
import { buildDebugPredictionParams } from '../physics/prediction-params.js';
import { PlaneInspector } from './plane-inspector.js';
import type { LightingMode } from '../../../../src/renderer-shared/shader/lightmap-shader.js';
import { RenderSession } from '../../../../src/renderer-shared/scene/render-session.js';
import { BrushEntityVisibility } from '../../../../src/renderer-shared/scene/brush-entity-visibility.js';
import { InteractVisualizer } from './interact-visualizer.js';
import { InteractUi } from './interact-ui.js';
import { collectEntityChain, entityDisplayName, entityHasOutputs, resolveTargetEntities } from './entity-chain.js';

/**
 * 准星射线检测间距（帧）：`planeInspectCounter` 计满 `planeInspectInterval` 才调一次
 * `inspectPlane` 并清零。
 *
 * 为什么从 6 放宽到 12：这条射线要对**合并后的整块几何**逐三角形求交，实测单次 2.5 ms
 * （cand_c 机位、78 个可见块、最大块 1.5 万三角），每 6 帧一次的节奏在 3.2 ms 的基线上
 * 就是可见的周期性掉帧（回放实测 p90 9.36→6.28 ms、同段帧数 +22%）。准星读数本身是
 * 给人看的，12 帧 ≈ 200 ms 更新一次足够。
 *
 * 为什么再改成自适应：开阔视野（视距 32000、大合并块）下单次求交可到 6~19 ms（2026-11-16
 * 实测该机位每 12 帧一次、p99 18.7 ms），固定 12 帧仍会周期性掉 3~6 个 rAF 槽。改成
 * 「按上次耗时翻倍/减半」的区间调度（12~96 帧）后，重机位自动降到 96 帧一次（≈300 ms
 * 刷新，仍在可读范围），轻机位恢复 12 帧；读数本身是调试信息，不影响画面。
 */
const PLANE_INSPECT_INTERVAL_MIN = 12;
const PLANE_INSPECT_INTERVAL_MAX = 96;

/** HUD 剔除统计（`emitCullStats` 组装，交给 app.ts 注册的 `onCullStats`）。
 * `visible/total/cullDist` 与 `pvs.near/far/pvsHidden` 取自共享 `RenderSession.stats()`——判定
 * 本体在共享 `VisibilityController`（距离优先、档 `culling.pvs` 为真时再看 PVS），`near` =
 * 可见块数、`far` = 距离剔除块数、`pvsHidden` = PVS 剔除块数。
 * `pvs.cluster/visibleClusters/totalClusters` 取自共享会话持有的 `PvsManager`；无 PVS 时
 * `cluster` 恒 -1、`visibleClusters` 恒 0。块数为 0 时整个回调不下发。 */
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
  /** 共享渲染代码版本（`RENDER_REV`），HUD 直接显示，用来识别「还在跑旧包」。 */
  rev: string;
  /** 可见块「凭什么被画」的分项计数：`pvs` = PVS 判可见、`distance` = 只有距离档。 */
  reasons: { pvs: number; distance: number };
}

/** 渲染物理事件（`PhysWorld.take_event` 逐条取出、一次性消费；取到 null 即结束本轮）。
 * app.ts 的 `onRenderPhysEvent` 按 `kind` 分派：`teleport` 交给计时挑战记检查点/终点，
 * `death` 触发死亡统计并把玩家撤回检查点。 */
/** 相机插值样本（眼位 + 物理 yaw/pitch，单位度；与 game 同名结构保持同形）。 */
interface CameraState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export interface RenderPhysEvent {
  kind: string;
  /** teleport 事件的实体目标名。 */
  targetname?: string;
  /** teleport 事件的目标位置（Y-up 三元组）。 */
  origin?: number[];
  /** teleport 事件的目标 yaw（度）。 */
  yaw?: number;
}

// ── 空间分块合并（optimizeScene：GLB 挂载后执行一次；算法与参数在渲染共享核 ──
// 动机：GLTFLoader 对 GLB 的每个 primitive 建一个 THREE.Mesh，未合并时每帧三处开销都随
// Mesh 数线性增长——renderer.render 的视锥剔除与逐 mesh draw call、可见性控制器的
// 逐项距离判定（`visibility-controller.ts`）、近平面自适应的整树 traverse + 包围球测试。合并把对象压成「块」，一块的
// draw call 数 = 该块的材质数。载体见 `optimizeScene` 薄委托；合并前的归一由共享核的默认钩子承担
// （`scene-optimizer.ts` 的 `normalizeMergeGroup`，T-460 WP4 起三端同一份）。


/** 分块合并总开关：false 时 `loadScene` 不调 `optimizeScene`，保留 GLTFLoader 原始场景图。 */
const OPTIMIZE_SCENE_ENABLED = true;

/**
 * 读取会话级调试开关（localStorage；`'1'` 真 / `'0'` 假，缺省用 fallback）。
 *
 * 触发区线框的「加速板 / 其它实体」两组开关只做会话内持久化：它们不属于共享的表现配置，
 * 写 `render-prefs.ts` 会把调试偏好带进三端通用存档。
 */
function readLocalDebugFlag(key: string, fallback: boolean): boolean {
  try {
    const v = globalThis.localStorage?.getItem(key);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {
    /* 隐私模式 / 无 localStorage：用默认值 */
  }
  return fallback;
}


/** 主线程渲染器：持有 WebGL 渲染器、场景、相机与全部子管理器。物理按固定 tick 步进，
 * 相机在 `stepVisual` / `updateCamera` 里按前后两份物理状态插值，视角按计算步消费。 */
export class RendererMain {
  /** 三端唯一渲染会话（`init` 建）：renderer/scene/camera 与所有共享渲染步骤都在里面。 */
  private session: RenderSession | null = null;
  /** 合并几何上的实体级可见性（`func_brush`/门开关时隐藏/恢复区间；与 game 共用共享模块）。 */
  private brushVisibility: BrushEntityVisibility | null = null;
  /** 可交互机关高亮与按钮连锁连线（载图建、换图释放；只读实体数据，不改状态）。 */
  private interactVisualizer: InteractVisualizer | null = null;
  /** 可交互实体 UI（准星 F/G 提示 + G 关联浮层 + 完整信息抽屉）；DOM 常驻，换图只 reset。 */
  private interactUi: InteractUi | null = null;
  /** 会话字段的本地别名（物理/可视化/探针既有读点；只读，不另建实例）。 */
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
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

  // 三盏基础灯默认 intensity=0：渲染侧装配已移除以避免死代码；若将来要启用需同时接装回 LightManager（applyLights + syncFromConfig）。

  /** 物理轨迹记录器：渲染物理线每物理步一点、tick 物理线每条新权威帧一点，采样点均为脚底中心。 */
  private readonly pathRecorder = new PathRecorder();
  private pathGhostRatio = 1;
  private pathGhostPlaying = false;
  private pathGhostLastMs = 0;
  /**
   * 飞行轨迹（相机位姿）录制/复播：noclip 自由飞一遍再原样重放，用于复现「说不清坐标」的场景。
   * 与 `pathRecorder` 的区别见 `flight-path.ts` 文件头：这个是相机、那个是物理节点。
   */
  private readonly flightPath = new FlightPathRecorder();
  private readonly flightVisuals = new FlightPathVisuals();
  private flightPreviewRatio = 1;
  /** 当前地图名（导出轨迹时写进 meta，换图后一眼能看出轨迹属于哪张图）。 */
  private flightMapName = '';
  /**
   * 复播状态；`null` = 没在复播。复播不驱动物理，只把样本位姿写进 `poseHold`（与
   * `__vbspPose.setPose()` 同一条路），因此 noclip 穿过几何也能重放，且可反复 seek 截图。
   */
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

  // ── Source 实体运行期（共享宿主）────────────────────────────
  /**
   * 实体副作用宿主（`src/ts-shared/gameplay/entity-gameplay.ts`）：装配 `EntitySystem`、
   * 把实体 I/O 落到渲染物理线并转发给权威 Worker、维护跳跃增幅区与玩家名门控。
   *
   * 过去这段是 debug 手写的（`setupEntitySystem`/`applyServerCommand`/…），game 端没接，
   * 于是「debug 里加速板/跳高有效果、game 里没效果」。下沉到共享层后三端同一份实现。
   * 粒子/激光场景节点也已下沉到 `RenderSession.loadScene`（`entityIoJson` 一路传入），
   * 这里只剩物理副作用与碰撞可视化数据。
   */
  private gameplay: EntityGameplay | null = null;

  // ── 主线程物理线（渲染直读 state()，无插值副本）──
  /** 渲染物理实例：`buildPredictionWorld` 里构造并 `build_world`，`disposeScene` 置空。 */
  private predPhys: PhysWorld | null = null;
  /** 物理就绪标记：`buildPredictionWorld` 置真；`tick` 据此决定是否推进物理、是否渲染。 */
  private predReady = false;
  /** 累计鼠标增量（`feedInput` 累加，每个物理步后清零）。 */
  private pendingDx = 0;
  private pendingDy = 0;
  /** 待喂按键掩码（`feedInput` 直接覆盖）。 */
  private pendingKeys = 0;
  /** noclip 标记（`setPredictionNoclip` 写入并透传 Rust `set_noclip`）：为真时 `tick` 跳过近平面探测。 */
  private noclipActive = false;
  // ── 视觉线（计算步频率）与物理线（physics.tickRate）分离 ─────────────
  /** 上一步物理的眼位（视觉线在上一份与当前份之间插值；传送/重生时置空强制贴齐）。 */
  private prev2PhysState: CameraState | null = null;
  private prevPhysState: CameraState | null = null;
  private readonly rafDtRing = new Float64Array(240);
  private rafDtWriteIdx = 0;
  private rafDtCount = 0;
  private lastRafNow = 0;
  private lastOvershootMs = 0;
  private rafEmaMs = 0;
  private rafEmaSamples = 0;
  private lastRenderMs = 0;
  private subFrameTimers: Array<ReturnType<typeof setTimeout>> = [];
  private subFramesSubmitted = 0;
  private activeLowLatencyMode: 'subframe' | 'latent' | 'off' = 'off';
  /** 最新一步物理的眼位（`applyCamera` 每个物理步写入）。 */
  private currPhysState: CameraState | null = null;
  /** `currPhysState` 对应的墙钟毫秒（插值分母/停摆判断使用）。 */
  private currPhysStateAtMs = 0;
  /**
   * 相机位姿槽位池（3 个预分配对象）：`applyCamera` 每个物理步轮转复写，避免 64Hz
   * 每步新建 `CameraState`。任一时刻最多只有 `currPhysState` / `prevPhysState` 两个槽位
   * 被引用，第三槽可安全复用（`prev2PhysState` 的旧值在 `applyCamera` 里会被先重算）。
   */
  private readonly cameraSlots: CameraState[] = [
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
  ];
  /** 上次写入相机控制器的位姿（角度为弧度）：位姿未变时跳过重复同步与 `needsRender`。 */
  private readonly lastCamPose = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN };
  /**
   * 视觉视角（度）：由 `stepVisual()` 在每个计算步消费 `viewDx/viewDy` 后累加，
   * 与输入事件回调、64tick 物理都解耦；`updateCamera` 直接用它摆相机。
   * 物理 tick 的 `applyCamera` 只在首次初始化/位姿突变/定身时从 state 对齐角度。
   */
  private viewYaw = 0;
  private viewPitch = 0;
  /** 待视觉线消费的鼠标增量：`feedInput` 只入队，不直接改相机/视角。 */
  private viewDx = 0;
  private viewDy = 0;
  /** 视觉视角是否已从第一份物理 state 初始化（初始化前 stepVisual 只清队列）。 */
  private viewInitialized = false;
  /** 上一份物理状态是否处于 poseHold（释放后需强制重建相机样本）。 */
  private wasPoseHeld = false;
  /** 本地物理步序号（pathRecorder 的 tick 线去重键；传送/重生也不归零）。 */
  private tickSeq = 0;
  /**
   * 主线程单权威物理的固定步长累加器（秒）：simClock 按 computeRateCap 泵，物理只在
   * 累计时间 ≥ 1/physics.tickRate 时步进，余量留到下一次，避免 1000Hz 计算改变 64tick 手感。
   */
  private physicsAccumulator = 0;
  private readonly _inputScratch = { keys: 0, dx: 0, dy: 0 };
  private readonly _planRun: { run: boolean; dtOverride?: number | null; stepTimebase?: boolean } = {
    run: true,
    dtOverride: null,
  };
  private readonly _planSkip: { run: boolean; stepTimebase?: boolean } = { run: false, stepTimebase: false };
  /**
   * 主线程「预测呈现」同意循环（共享 `player-presentation`）：dt 时基、输入采样、
   * 推进物理步、消费物理事件、读状态、摆相机、推进实体运行期。
   *
   * 过去这套逐帧序列 debug 与 game 各写一份（且 game 缺校准/事件/相机细节），顺序一旦分叉就会
   * 表现成「同一张图两端手感不同」。debug 的特色（回放步长、单步闸门、replayMode、路径记录、
   * 速度诊断、poseHold 相机）全部在 `constructor` 构造时登记的 hooks 里，序列本身与 game 共用。
   */
  private presentation: PlayerPresentation | null = null;

  /**
   * 计算频率上限（Hz）：固定步长模拟时钟的目标频率。默认值来自共享常量
   * `COMPUTE_CAP_DEFAULT`（1000Hz，owner 2026-11-19 指定；最高 2000）；
   * 量程 48–2000，由 `setComputeRateCap` 改写。**不是** `physics.tickRate`
   * （那是权威物理步长/难度，48–128）。
   */
  private computeRateCap = COMPUTE_CAP_DEFAULT;

  /** 物理固定步长（Hz，48–128）：面板 `tickRate` 经 InputBridge 写入，D2 起由呈现循环按此累积步进。 */
  private physicsTickRate = 66;

  /**
   * 固定步长模拟时钟（共享 `sim-clock`）：把「模拟」从 rAF 解耦——rAF 只负责渲染，
   * 时钟以 `1/computeRateCap` 固定步长驱动物理/呈现循环。回放/单步闸门等
   * debug 特色模式仍走 rAF 变步长路径（`presentation.update`），二者互斥。
   */
  private simClock: SimClock | null = null;

  // ── 速度突降诊断（2026-11-17 排查「区域内速度被清零」）──
  /**
   * 物理段每个阶段后采样一次速度/位置；发现「水平速度从 >150 一步掉到 <40% 且掉了 >100」
   * 就把这一跳记进 `globalThis.__vbspDropDiag`（最多 200 条，含阶段名与调用栈）。
   * 只读诊断：不写物理、不改渲染；默认关闭，排障时在控制台先 `__vbspDropDiagOn = true` 再复现，
   * 然后 `copy(JSON.stringify(__vbspDropDiag))` 取结果。
   */
  private dropDiagLast: { x: number; y: number; z: number; px: number; py: number; pz: number } | null = null;

  /** 采样一次速度并与上一次比对（见 `dropDiagLast` 与 `__vbspDropDiag`）。 */
  private diagVelocity(tag: string, now: number): void {
    const phys = this.predPhys;
    if (!phys) return;
    // 默认关闭：每帧 4 次 state() 虽便宜，但不必在正常游玩时付这份开销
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

  // ── 输入回放模式（debug 专属确定性复现工具；见 input/input-recorder.ts）──────
  /**
   * 回放期本帧的物理步长（秒）：由 app.ts 每帧写入，`tick` 消费后立刻置回 null。
   *
   * 非 null 时用它替代墙钟 dt——录制端的帧步长序列是录制内容的一部分（同一份输入配不同
   * 步长即不同轨迹），用墙钟 dt 会让轨迹从第二帧起分叉。
   */
  replayDtS: number | null = null;
  /** 回放模式：为真时 `tick` 由录制步长直接驱动 `presentation.update`，不走固定步长累积；
   * 输入照写入队，渲染/相机/路径记录不变。 */
  private replayMode = false;
  /**
   * 单步闸门（诊断用，见 `setManualSteps`）：为真时 `tick` 每帧最多推进 `stepQuota` 个
   * 物理步，配额耗尽即跳过物理推进（渲染与统计照常），用于把物理步进次数与 rAF 次数解耦。
   */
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
  /**
   * 地图聊天文本回调（`point_servercommand` / `point_clientcommand` 的 `say ...`）。
   *
   * debug/game 的 app 层各挂一个聊天框；不赋值时聊天文本直接丢弃（不影响实体 I/O 与物理）。
   */
  onChatMessage: ((text: string) => void) | null = null;
  /** 最近一次生效的水平速度上限（HU/s）；`null` = 还没收到过 `sv_maxvelocity`。
   *  公开只读：HUD/脚本排查要能看到当前地图实际生效的 cap（值由共享宿主维护）。 */
  get speedCapApplied(): number | null {
    return this.gameplay?.speedCapApplied ?? null;
  }

  /** 最近一次下发的起跳高度（HU）；`null` = 还没有下发过（首帧会补发默认值）。 */
  get jumpHeightApplied(): number | null {
    return this.gameplay?.jumpHeightApplied ?? null;
  }

  /**
   * 地图 `servercommand` 映射出的物理参数（`sv_airaccelerate` / `sv_enablebunnyhopping` 等）
   * → app.ts 写入面板参数表（来源记「地图」）；主线程物理已由共享宿主直接写入。
   */
  onMapPhysicsParam: ((name: string, value: number | boolean) => void) | null = null;

  /** config 默认起跳高度（HU）：`jumpSpeed²/(2·gravity)`，debug 默认 302/800 = 57。 */
  private defaultJumpHeight = 52.5625;

  /** 加速板（trigger_push）线框开关（会话内，默认开；与传送触发器分开）。 */
  private pushTriggerDebugVisible = readLocalDebugFlag('vbsp:debug:pushTriggers', true);
  /** 其它实体 trigger 体积线框开关（会话内，默认开）。 */
  private otherTriggerDebugVisible = readLocalDebugFlag('vbsp:debug:otherTriggers', true);

  /** 渲染物理事件回调（共享呈现循环的 `onPhysEvent` 钩子逐条转发；app.ts 注册为计时挑战状态机）。 */
  onPhysEvent: ((ev: RenderPhysEvent) => void) | null = null;
  onBeforeRender: ((now: number) => void) | null = null;


  constructor() {
    // config 由 init() 赋值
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
          // 主线程单权威后不再消费跨线权威帧；只保留诊断采样点，便于对比 input/tick 两阶段。
          this.diagVelocity('input', now);
        },
        afterTick: (now, _dt) => {
          this.diagVelocity('tick', now);
          // afterTick 只做只读诊断采样、从不改写 predPhys：返回 false 让共享呈现循环
          // 复用本步 `phys.tick()` 已取到的状态，跳过重复 `phys.state()`（P6）。
          return false;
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
        afterState: (st, dt, now) => {
          // 路径记录 —— tick 物理线：主线程单权威后 tick 与渲染物理同源，用本地单调步号
          // 替代旧 Worker 的 `va`；tickSeq 不因传送/重生归零，避免路径点去重键回卷。
          const tick = this.tickSeq++;
          if (this.pathRecorder.isRecording) {
            this.pathRecorder.addTick(tick, now, st.posX, st.posY, st.posZ, undefined, {
              yaw: st.yaw,
              pitch: st.pitch,
              g: st.onGround ? 1 : 0,
              eye: st.eyeHeight,
            });
            this.pathRecorder.addRender(now, st.posX, st.posY, st.posZ, {
              vx: st.velX, vy: st.velY, vz: st.velZ, g: st.onGround ? 1 : 0, k: this.pendingKeys, dt,
              yaw: st.yaw, pitch: st.pitch,
              eye: st.eyeHeight,
              duck: (st as { ducked?: boolean }).ducked ? 1 : 0,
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
            this.prev2PhysState = held;
            this.prevPhysState = held;
            this.currPhysState = held;
            this.currPhysStateAtMs = now;
            this.viewYaw = yawDeg;
            this.viewPitch = pitchDeg;
            this.viewInitialized = true;
            return;
          }
          if (this.wasPoseHeld) {
            // poseHold 释放：丢弃冻结期间的样本，下一份物理 state 重建视角/位置。
            this.wasPoseHeld = false;
            this.viewInitialized = false;
            this.prev2PhysState = null;
            this.prevPhysState = null;
            this.currPhysState = null;
          }
          const next = this.takeCameraSlot();
          next.x = st.posX;
          next.y = st.posY + st.eyeHeight;
          next.z = st.posZ;
          next.yaw = st.yaw;
          next.pitch = st.pitch;
          const prev = this.currPhysState;
          const snapped = !prev || !this.viewInitialized || this.shouldSnapCamera(prev, next, now);
          this.prev2PhysState = snapped ? next : (this.prevPhysState ?? prev);
          this.prevPhysState = snapped ? next : prev;
          this.currPhysState = next;
          this.currPhysStateAtMs = now;
          if (!this.viewInitialized || snapped) {
            this.viewYaw = next.yaw;
            this.viewPitch = next.pitch;
            this.viewInitialized = true;
          }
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
    });
  }

  /** 计算频率上限（Hz，48–2000）；面板控件通过 `setComputeRateCap` 写入，HUD 读 `simClockStats`。 */
  setComputeRateCap(hz: number): void {
    if (!Number.isFinite(hz)) return;
    this.computeRateCap = Math.min(COMPUTE_CAP_MAX, Math.max(COMPUTE_CAP_MIN, Math.round(hz)));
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

  /**
   * 取一个当前未被 `currPhysState` / `prevPhysState` 引用的位姿槽位（原地复写，零分配）。
   * 3 槽里最多 2 个被引用，必有可用槽；若引用关系异常则回落到 0 号槽（行为与新建对象一致）。
   */
  private takeCameraSlot(): CameraState {
    const cur = this.currPhysState;
    const prev = this.prevPhysState;
    for (let i = 0; i < this.cameraSlots.length; i++) {
      const slot = this.cameraSlots[i];
      if (slot !== cur && slot !== prev) return slot;
    }
    return this.cameraSlots[0];
  }

  /** 传送/重生/读点后立即将相机贴齐物理最新状态，消除任何跨图插值或暂停延迟。 */
  private snapCamera(): void {
    this.viewDx = 0;
    this.viewDy = 0;
    this.physicsAccumulator = 0;
    if (this.predPhys && !this.poseHold) {
      const now = performance.now();
      const st = this.predPhys.state() as {
        posX: number; posY: number; posZ: number;
        yaw: number; pitch: number; eyeHeight: number;
      };
      const next = this.takeCameraSlot();
      next.x = st.posX;
      next.y = st.posY + st.eyeHeight;
      next.z = st.posZ;
      next.yaw = st.yaw;
      next.pitch = st.pitch;
      this.prev2PhysState = next;
      this.prevPhysState = next;
      this.currPhysState = next;
      this.currPhysStateAtMs = now;
      this.viewYaw = next.yaw;
      this.viewPitch = next.pitch;
      this.viewInitialized = true;
      this.updateCamera(now);
      return;
    }
    this.prev2PhysState = null;
    this.prevPhysState = null;
    this.currPhysState = null;
    this.viewInitialized = false;
  }

  /** 位置突变（传送/重生）或长时间停摆后不做插值，避免相机穿过地图。 */
  private shouldSnapCamera(prev: CameraState, next: CameraState, now: number): boolean {
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const dz = next.z - prev.z;
    if (dx * dx + dy * dy + dz * dz > 256 * 256) return true;
    return now - this.currPhysStateAtMs > 200;
  }

  /**
   * 视觉/呈现线：每个计算步（默认 1000Hz）独立推进，和 64tick 物理解耦。
   * 只消费 `feedInput` 入队的鼠标增量并摆相机；不写 PhysWorld、不推进实体 I/O。
   */
  private stepVisual(now: number): void {
    if (!this.camera) return;
    const dx = this.viewDx;
    const dy = this.viewDy;
    this.viewDx = 0;
    this.viewDy = 0;
    if (this.viewInitialized && !this.poseHold) {
      const pitchLimit = this.config?.input.pitchLimit ?? 89;
      this.viewYaw -= dx * M_YAW;
      this.viewPitch = Math.max(-pitchLimit, Math.min(pitchLimit, this.viewPitch - dy * M_YAW));
    }
    this.updateCamera(now);
  }

  /** 把当前/上一步相机位姿插值到当前精确仿真相位（`physicsAccumulator + simClock.pendingMs - overshootSec`）。 */
  private updateCamera(_now: number, overshootSec = 0): void {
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
      this.needsRender = true;
      return;
    }
    if (this.wasPoseHeld) {
      this.wasPoseHeld = false;
      this.viewInitialized = false;
      this.prev2PhysState = null;
      this.prevPhysState = null;
      this.currPhysState = null;
      return;
    }
    const cur = this.currPhysState;
    if (!cur) return;
    const prev = this.prevPhysState;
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
          const alpha = Math.min(1, rawPhaseSec / stepSec);
          if (alpha < 1) {
            px = prev.x + (cur.x - prev.x) * alpha;
            py = prev.y + (cur.y - prev.y) * alpha;
            pz = prev.z + (cur.z - prev.z) * alpha;
          }
        } else {
          const prev2 = this.prev2PhysState;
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
    // 1000Hz 计算步里位姿常与上一次相同：跳过重复的 yaw/pitch/position 同步与 needsRender 置位。
    const yawRad = yaw * DEG2RAD;
    const pitchRad = pitch * DEG2RAD;
    const last = this.lastCamPose;
    if (last.x === px && last.y === py && last.z === pz && last.yaw === yawRad && last.pitch === pitchRad) return;
    cc.setYawPitch(yawRad, pitchRad, false);
    cc.update();
    cc.setPosition(px, py, pz);
    last.x = px;
    last.y = py;
    last.z = pz;
    last.yaw = yawRad;
    last.pitch = pitchRad;
    this.needsRender = true;
  }

  /**
   * 用户横向限速（HU/s，0 = 关闭）：面板「横向限速」项写入，实际生效值由共享
   * `EntityGameplay` 与地图 `sv_maxvelocity` 取小后下发（渲染物理线与权威侧同参）。
   */
  setHorizontalSpeedCap(cap: number): void {
    if (!Number.isFinite(cap)) return;
    this.gameplay?.setUserSpeedCap(cap);
  }

  /** 模拟时钟统计（HUD 用）：回放/单步闸门/物理未就绪时不代表真实物理频率，返回 null 让 HUD 显示「—」。 */
  get simClockStats(): SimClockStats | null {
    if (!this.predReady || this.replayMode || this.stepGated) return null;
    return this.simClock?.stats ?? null;
  }

  /**
   * 固定步长模拟步（`sim-clock` 的 step 回调）：只在「正在运行 + 物理就绪 + 非回放 + 非单步闸门」
   * 时推进；其它模式由 rAF 的 `tick` 调 `presentation.update(now)`，避免同一物理被两条路径重复推进。
   * 页面隐藏时也不推进：模拟时钟不依赖 rAF，若照常泵帧会在后台空烧 CPU/物理；隐藏期间
   * 积攒的时间由时钟的欠账截顶（50ms）丢弃，回到前台后从当前状态继续。
   */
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
    // 1/physicsTickHz 时步进，保持 64tick 的加速/滑行/连跳手感。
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

  // ── 生命周期 ───────────────────────────────────────────────

  /** 初始化渲染器、场景、相机与子管理器：设定光照模式，建 `WebGLRenderer`/`Scene`/
   * `PerspectiveCamera`（视场角 `FOV`，near/far 在 `loadScene` 中按场景尺寸重算）、
   * `CameraController` 与碰撞可视化，并把 config 里的四组调试开关灌下去。 */
  init(canvas: HTMLCanvasElement, width: number, height: number, dpr: number, config: RuntimeConfig): void {
    this.config = config;
    // 物理固定步长跟 physics.tickRate 走（与 game 同口径，默认 64Hz）。
    this.setPhysicsTickRate(config.physics.tickRate);
    // 计算帧率上限取独立参数 `physics.computeRateCap`（**不是** `physics.tickRate`：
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
      toggleGhostPlay: (): boolean => this.togglePathGhostPlay(),
      getGhostStatus: () => this.getPathGhostStatus(),
    };

    this.cameraController = new CameraController(this.camera, config.input); installPoseEntry({ applyPose: (p) => { const [yawRad, pitchRad] = yawPitchRadOf(p); this.poseHold = { x: p.pos[0], y: p.pos[1], z: p.pos[2], yawRad, pitchRad }; }, readPose: () => cameraPoseOf(this.camera), releasePose: () => { this.poseHold = null; } }, 'debug'); (globalThis as unknown as { __vbspTextureQuality?: (q: 'original' | 'mini') => Promise<void> }).__vbspTextureQuality = (q) => this.applyTextureQuality(q);
    // 掉帧记录器（**debug 专属**，不进共享层）：常驻记录单帧超阈值时的现场，
    // 玩到掉帧后用控制台 `__vbspDropRec.dump()` 取 JSON。见 `./drop-recorder.ts`。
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
    this.planeInfoEnabled = config.debug.showPlaneInfo;
    (globalThis as { __vbspPacing?: () => unknown }).__vbspPacing = () => {
      const arr: number[] = [];
      const start = (this.rafDtWriteIdx - this.rafDtCount + this.rafDtRing.length) % this.rafDtRing.length;
      for (let i = 0; i < this.rafDtCount; i++) arr.push(this.rafDtRing[(start + i) % this.rafDtRing.length]);
      arr.sort((a, b) => a - b);
      const pct = (p: number) => (arr.length ? +arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(2) : 0);
      return {
        renderMode: 'main',
        glAttrs: this.session?.getContextAttributes() ?? null,
        lowRefreshDisplay: this.rafEmaSamples >= 8 && this.rafEmaMs > 10.5,
        lowLatencyMode: this.activeLowLatencyMode,
        subFramesSubmitted: this.subFramesSubmitted,
        rafCount: this.rafDtCount,
        rafDt: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1) },
        lastOvershootMs: +this.lastOvershootMs.toFixed(2),
        gpuQueue: (globalThis as { __vbspGpuQueue?: unknown }).__vbspGpuQueue ?? null,
      };
    };

    this.needsRender = true;
  }

  /**
   * 卸载当前地图的渲染资源与本地状态（`loadScene` 开头、app.ts 的换图入口都会调用）。
   *
   * three.js 的 `scene.remove()` 只摘除场景图，geometry/material/纹理仍留在 GPU 侧，反复
   * 加载会持续占用显存与 JS 堆。本方法递归 dispose 每个 `userData.isBspModel` 子树，释放
   * three.js 的渲染列表缓存，再清空本地引用、子管理器状态与本地物理状态。
   */
  disposeScene(): void {
    this.clearSubFrameTimers();
    // 实体副作用宿主（含实体系统）先释放：它持有玩家实体与 I/O 队列，换图必须重建
    this.gameplay?.dispose();
    this.gameplay = null;
    // 渲染资源（根/天空/环境/渲染列表/PVS/可见性/粒子/激光）全部由共享会话释放
    this.session?.disposeScene();
    this.brushVisibility?.dispose();
    this.brushVisibility = null;
    this.interactVisualizer?.dispose();
    this.interactVisualizer = null;
    this.interactUi?.reset();
    this.bspModelScene = null;

    // 子管理器与本地引用清零
    this.teleportManager = null;
    this.colliders = [];
    this.solids = [];
    this.ladders = [];
    this.triggers = [];
    // 碰撞可视化清空（group 与 scene 引用保留，新地图直接复用）
    this.colliderDebug.clearAll();

    // 渲染物理线状态清零（待喂输入一并清掉）
    this.predPhys = null;
    this.predReady = false;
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

  /**
   * 切换光照模式（面板「预烘焙 / 纯纹理」）：转交 `lightmap-shader` 的 `setLightingMode`，
   * 由它改写全场景材质共享的 bakedMix uniform，立即生效——不重建场景、不重编译材质、
   * 不打断输入与物理。模式与当前一致时直接返回。
   */
  setLightingMode(mode: LightingMode): void {
    this.session?.setLightingMode(mode);
  }

  /** 当前光照模式（面板回填与日志用；读共享会话）。 */
  getLightingMode(): LightingMode {
    return this.session?.getLightingMode() ?? 'baked';
  }

  /**
   * 调试面板「vhv 线性（去伽马）」：转交共享会话，改全场景材质共享的 uniform，
   * 下一次绘制即生效（不重建场景、不重编译材质）。
   */
  setVhvLinear(on: boolean): void {
    this.session?.setVhvLinear(on);
  }

  /** 当前 vhv 伽马处理（面板回填用）。 */
  getVhvLinear(): boolean {
    return this.session?.getVhvLinear() ?? false;
  }

  /** 加载一副地图：GLB → lightmap atlas → 空间分块合并 → 包围盒与 near/far → 可见性/PVS/
   *  传送触发器/贴图 manifest/碰撞体，返回共享会话校准出的对角线与剔除距离
   *  （`diagonal` / `defaultCull` / `maxCull`）。 */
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
      // debug 的 A/B 开关：半透明单独分块（默认开）
      translucentSplit: (globalThis as { __vbspTransChunking?: unknown }).__vbspTransChunking !== false,
      merge: OPTIMIZE_SCENE_ENABLED,
      // 实体 lump 原文：共享会话在载图期装配 PCF 粒子（`info_particle_system`）与
      // `env_laser` 光束并预编译它们，三端同一份实现（过去只在 debug 侧手写，game/viewer 没有）。
      entityIoJson: data.entityIoJson ?? null,
      onRootReady: (root) => this.collectMetadata(root),
    });

    this.bspModelScene = result.root;

    // 传送触发器：进碰撞可视化，同时作为准星射线的 trigger 命中面
    this.teleportManager = new TeleportManager(data.teleportJson);
    this.triggers = [...this.teleportManager.getTriggers()];
    this.colliderDebug.setTriggers(this.triggers);
    if (data.triJson) {
      this.colliderDebug.setTriMeshes(JSON.parse(data.triJson));
    }
    if (data.phyBevelsJson) {
      this.colliderDebug.setPhyBevels(JSON.parse(data.phyBevelsJson) as PhyBevelPiece[]);
    }

    // 实体碰撞体：solids 与 ladders 分别留档（可视化用合并列表，准星射线用分类列表）
    const adaptResult = adaptBrushes(data.brushJson);
    this.colliders = [...adaptResult.solids, ...adaptResult.ladders];
    this.solids = adaptResult.solids;
    this.ladders = adaptResult.ladders;

    // 剔除距离以共享会话的校准结果为准（面板滑块只改这个值）
    this.config.lod.cullDistance = result.defaultCull;

    this.needsRender = true;
    this.onSceneLoaded?.(result.bbox.min.y);
    // 实体级可见性：必须在 `setupGameplay()` 之前建（实体装载期 logic_auto 等事件可能
    // 立刻触发 brush 开关），否则首批事件会被判「未定位」丢掉。
    this.brushVisibility?.dispose();
    this.brushVisibility = new BrushEntityVisibility();
    this.brushVisibility.build(this.getSceneRoot());
    // 可交互机关高亮 / 按钮连锁连线 / F/G 提示浮层：与 brush 可见性同一个「载图期建、换图释放」的生命周期。
    this.interactUi?.reset();
    if (!this.interactUi) {
      this.interactUi = new InteractUi();
      // G 浮层关闭时收起连锁连线（浮层与连线都由 G 触发，同开同关）；
      // 根实体在浮层打开期间被移除时只收起连线，浮层保留为「已移除」冻结态。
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
    // 实体副作用宿主（实体 I/O → 物理线 + 权威 Worker）。渲染侧的粒子/激光已在
    // `session.loadScene()` 内部装配并进了载图期预热帧，这里不再手动 update/预热。
    this.setupGameplay(data.entityIoJson);
    this.emitCullStats();
    return {
      diagonal: result.diagonal,
      defaultCull: result.defaultCull,
      maxCull: result.maxCull,
    };
  }

  /**
   * 装配实体副作用宿主（实体 I/O → 物理线 + 权威 Worker；实现在
   * `src/ts-shared/gameplay/entity-gameplay.ts`，与 game/viewer 共用）。
   *
   * 这里只负责注入 debug 的运行期依赖（物理线、面板回调）与把实体 trigger 体积交给
   * 碰撞可视化；速度/限速/跳高/玩家名的具体副作用全部由宿主完成，避免三端再手写三份。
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
      // 地图 `say` 提示：与实体事件分开走（实体事件只有 enhance 插件启用时才有人接，
      // 聊天框必须始终可见）。
      onChatMessage: (text) => this.onChatMessage?.(text),
      onMapPhysicsParam: (name, value) => this.onMapPhysicsParam?.(name, value),
      // brush 实体开关 → 合并几何区间隐藏（`solid=false` ⇒ 隐藏；与物理侧 set_brush_solid
      // 同期生效）。只影响渲染，不改碰撞语义（碰撞已由 EntityGameplay 落到物理线）。
      onBrushSolidChange: (entity, solid) => {
        // 物理侧已由 EntityGameplay 处理，这里只管渲染显隐。
        this.brushVisibility?.setEntityHidden(entity, !solid);
      },
      // 移动 brush 位移 → 合并几何顶点偏移（与物理侧 `set_brush_offset` 同期生效）。
      onBrushOffsetChange: (entity, offset) => {
        this.session?.setEntityOffset(entity, offset);
        this.brushVisibility?.setEntityOffset(entity, offset);
      },
      // 旋转 brush 角度 → 动态实体组绕 BSP origin 旋转。
      onBrushRotationChange: (entity, angles) => {
        this.session?.setEntityRotation(entity, angles);
        this.brushVisibility?.setEntityRotation(entity, angles);
      },
      // prop_dynamic 显隐 → 隐藏/显示 prop_ 区间（不改碰撞）。
      onPropVisibleChange: (entity, visible) => {
        this.brushVisibility?.setEntityHidden(entity, !visible);
      },
      // env_sprite / info_particle_system 运行期显隐与启停 → 驱动 RenderSession 渲染图元。
      onSpriteVisibleChange: (entity, visible) => {
        this.session?.setSpriteVisible(entity, visible);
      },
      onParticleActiveChange: (entity, active) => {
        this.session?.setParticleActive(entity, active);
      },
    });
    this.gameplay.load(entityIoJson);
    // 实体装配完成后把带体积的 trigger（加速板等）送进碰撞可视化；换图时会被下次装配覆盖。
    // 传送触发器仍由 `ColliderDebug.setTriggers` 用更精确的凸包绘制。
    this.colliderDebug.setEntityTriggerBoxes(this.gameplay.entityTriggerBoxes());
  }

  /**
   * 触发区线框的三段式开关：传送触发器仍走 `config.debug.showTriggers`，本方法只控制
   * 实体层的「加速板 / 其它」两类（会话内持久化到 localStorage）。
   *
   * 用户反馈原来三类全塞在「触发区域」一个按钮里太复杂；拆开后按语义各自开关。
   */
  setEntityTriggerVisibility(showPush: boolean, showOther: boolean): void {
    this.pushTriggerDebugVisible = showPush;
    this.otherTriggerDebugVisible = showOther;
    try {
      globalThis.localStorage?.setItem('vbsp:debug:pushTriggers', showPush ? '1' : '0');
      globalThis.localStorage?.setItem('vbsp:debug:otherTriggers', showOther ? '1' : '0');
    } catch {
      /* 隐私模式 / 无 localStorage：只影响下次启动的初值 */
    }
    this.colliderDebug.setEntityTriggerVisibility(showPush, showOther);
    this.needsRender = true;
  }

  /** 实体运行期统计（实体浏览器 / 诊断面板）；未装配返回 null。 */
  entityStats(): EntitySystemStats | null {
    return this.gameplay?.entityStats() ?? null;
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
    this.clearSubFrameTimers();
    this.simClock?.stop();
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  // ── 渲染循环 ───────────────────────────────────────────────

  private clearSubFrameTimers(): void {
    for (let i = 0; i < this.subFrameTimers.length; i++) {
      clearTimeout(this.subFrameTimers[i]);
    }
    this.subFrameTimers.length = 0;
  }

  private resolveLowLatencyMode(isLowRefresh: boolean): 'subframe' | 'latent' | 'off' {
    if (!isLowRefresh) return 'off';
    const ov = (globalThis as { __vbspLowLatencyMode?: unknown }).__vbspLowLatencyMode;
    if (ov === 'off' || ov === 'latent' || ov === 'subframe') return ov;
    return this.session?.getContextAttributes().desynchronized ? 'subframe' : 'latent';
  }

  /** 绑定一次的 tick 引用（rAF 每帧登记同一函数对象）。 */
  private readonly boundTick = this.tick.bind(this);

  /** 一个渲染帧的全部工作，顺序固定：① 物理段——喂输入 → 推进本地物理 → 消费物理事件 →
   * 摆放相机 → 隔帧近平面探测；② 视距剔除；③ 碰撞可视化更新；④ 限流的准星射线；⑤ 渲染；
   * ⑥ 每 100ms 一次的剔除统计。物理段只在 `predReady` 为真且单步闸门有余量时执行，
   * 其余各步每帧都跑。 */
  private tick(now: number): void {
    if (!this.running) return;
    this.clearSubFrameTimers();
    this.rafId = requestAnimationFrame(this.boundTick);
    // 掉帧记录器钩子放最前：它只看 rAF 间隔与上一帧留下的分段数据，不参与渲染。
    dropRecorderTick(now);
    this.onBeforeRender?.(now);
    if (!this.renderer || !this.scene || !this.camera || !this.cameraController) return;

    // ⓪ 飞行轨迹复播：先按墙钟推进样本、写进 `poseHold`，下面的物理段再把它摆到相机上。
    //    放在物理段之前是必须的——相机摆放只读 `poseHold`，放在后面就会晚一帧。
    this.advanceFlightPlayback(now);

    // ① 物理/呈现同意循环（共享 `player-presentation`）：喂输入 → 推进本地物理 → 消费物理事件 →
    //    读状态 → 摆相机 → 推进实体运行期。
    //    debug 特色（回放步长、单步闸门、replayMode 跳过物理、路径记录、速度诊断、poseHold
    //    相机）全部在构造时登记的 hooks 里，逐帧序列本身与 game 共用。
    //    默认（正常游玩）由固定步长时钟 `simClock` 驱动，见 `stepFixedSimulation`；
    //    渲染前补 pump 一次消除 setTimeout 4ms 量化与 rAF 节拍错位导致的重复冻结帧；
    //    回放/单步闸门这类需要 rAF 变步长的模式仍走这里的 `update(now)`。
    if (this.lastRafNow > 0) {
      const dt = now - this.lastRafNow;
      if (dt > 0 && dt < 500) {
        this.rafDtRing[this.rafDtWriteIdx] = dt;
        this.rafDtWriteIdx = (this.rafDtWriteIdx + 1) % this.rafDtRing.length;
        if (this.rafDtCount < this.rafDtRing.length) this.rafDtCount++;
        this.rafEmaMs = this.rafEmaSamples === 0 ? dt : this.rafEmaMs * 0.9 + dt * 0.1;
        this.rafEmaSamples++;
      }
    }
    this.lastRafNow = now;
    const isLowRefresh = this.rafEmaSamples >= 8 && this.rafEmaMs > 10.5;
    const llMode = this.resolveLowLatencyMode(isLowRefresh);
    this.activeLowLatencyMode = llMode;
    const frameNow = performance.now();
    const diffMs = frameNow - now;
    const stepSec = 1 / this.physicsTickHz();
    const overshootSec = diffMs > 0 && diffMs < 50 ? Math.min(diffMs / 1000, stepSec * 1.5) : 0;
    this.lastOvershootMs = overshootSec * 1000;

    if (this.replayMode || this.stepGated) this.presentation?.update(now);
    else if (this.simClock?.running) this.simClock.pump(frameNow);
    // 渲染前补跑一次视觉线：消费本 rAF 新入队的鼠标增量，并消除定时器量化/相位锯齿。
    this.stepVisual(frameNow);
    if (overshootSec > 0 && !this.replayMode && !this.stepGated && this.simClock?.running) {
      this.updateCamera(frameNow, overshootSec);
    }

    // ⓪-2 飞行轨迹录制：记**相机**位姿（不是脚底），所以放在相机摆放之后、渲染之前；
    //      复播中也照记（可以把一条轨迹的某一段再录成新轨迹）。
    if (this.flightPath.isRecording) {
      const pose = cameraPoseOf(this.camera);
      if (pose) this.flightPath.add(now, pose.pos[0], pose.pos[1], pose.pos[2], pose.yawDeg, pose.pitchDeg);
    }

    if (this.pathGhostPlaying) {
      const range = this.pathRecorder.timeRange();
      if (!range || range.durationMs <= 0 || this.pathRecorder.isRecording) {
        this.pathGhostPlaying = false;
      } else {
        const dtMs = Math.max(0, now - this.pathGhostLastMs);
        this.pathGhostLastMs = now;
        this.pathGhostRatio += dtMs / range.durationMs;
        if (this.pathGhostRatio >= 1) {
          this.pathGhostRatio = 1;
          this.pathGhostPlaying = false;
        }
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
    const shouldRender = this.predReady || this.needsRender;
    if (shouldRender) {
      const tRender = performance.now();
      this.session?.frame({
        updateVisibility: false,
        updateNearPlane: !this.noclipActive && !!this.bspModelScene,
        lowRefresh: isLowRefresh,
      });
      this.lastRenderMs = performance.now() - tRender;
      this.needsRender = false;
      if (
        llMode === 'subframe' &&
        this.predReady &&
        !this.replayMode &&
        !this.stepGated &&
        (typeof document === 'undefined' || !document.hidden) &&
        this.lastRenderMs < 5.5
      ) {
        const t1 = Math.max(4, Math.round(this.rafEmaMs / 3));
        const t2 = Math.max(t1 + 4, Math.round((this.rafEmaMs * 2) / 3));
        const maxOffset = this.rafEmaMs - 4.5;
        const offsets = [t1, t2];
        for (let i = 0; i < offsets.length; i++) {
          const offset = offsets[i];
          if (offset > maxOffset) continue;
          this.subFrameTimers.push(
            setTimeout(() => {
              if (
                !this.running ||
                !this.predReady ||
                this.replayMode ||
                this.stepGated ||
                (typeof document !== 'undefined' && document.hidden) ||
                this.lastRenderMs >= 6.5
              ) {
                return;
              }
              const fNow = performance.now();
              if (this.simClock?.running) this.simClock.pump(fNow);
              this.stepVisual(fNow);
              this.updateCamera(fNow, 0);
              const tSub = performance.now();
              this.session?.frame({
                updateVisibility: false,
                updateNearPlane: false,
                lowRefresh: true,
              });
              this.lastRenderMs = performance.now() - tSub;
              if (!this.session?.lastFrameSkipped) this.subFramesSubmitted++;
            }, offset),
          );
        }
      }
    }

    // ⑥ 剔除统计：至少间隔 100ms 才下发一次
    if (now - this.lastStatsAt > 100) {
      this.lastStatsAt = now;
      this.emitCullStats();
    }
  }

  /** 上次下发剔除统计的墙钟毫秒。 */
  private lastStatsAt = 0;

  /** 准星射线检测：从相机位置沿相机前方发射，与 BSP mesh、碰撞体与触发器求交，
   * 结果存 `lastPlaneInfo` 供 HUD 读取。 */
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

  /**
   * 玩家 `+use`（F 键）：从相机视线找 `reach` 内最近的可交互实体并触发。
   *
   * 眼位用相机位置、前向用相机朝向；实体层按 brush 体积选靶（`func_button` /
   * `func_door` 等），按钮压制与门的开合走既有实体 `Use` 与输出链，副作用与地图 I/O 一致。
   * 返回触发的实体数（0 = 视线内没有可交互物 / 实体系统未就绪）。
   */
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

  /**
   * 玩家按 G（关联）：对视线命中的可交互实体展开右侧关联浮层（常驻、可折叠/删除条目），
   * 连锁连线同时常驻；对同一实体再按 G 关闭（连线一起收起）；视线内没有可交互物时，
   * 若浮层开着也按 G 收起（根实体被移除后的冻结态也能关掉）。
   *
   * 与 F 分开：F 只负责 `Use`，关联信息由 G 显式打开（owner 2026-11-24 要求）。
   * 返回 1 = 命中并已打开/关闭/收起，0 = 视线内没有可交互实体且浮层未打开。
   */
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

  /** 指针锁定状态变化：未锁定时不显示准星 F/G 提示（该状态下 F/G 也不会响应）；
   *  浮层保留，但只有解锁后鼠标才能点列表（浮层底部有状态文案提示）。 */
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

  /** 面板实时调整近平面参数：转发共享控制器（判据见 `src/renderer-shared/camera/near-plane.ts`）；
   * debug 的按需渲染标记照旧置位。 */
  setNearParams(probeDist?: number, ratio?: number): void {
    this.session?.setNearParams(probeDist, ratio);
    this.needsRender = true;
  }

  /** PVS 区域着色开关（debug 面板）：转发共享 RenderSession；返回是否真的开启。 */
  setPvsRegionOverlay(on: boolean): boolean {
    const applied = this.session?.setPvsRegionOverlay(on) ?? false;
    this.needsRender = true;
    return applied;
  }

  // ── 外部接口 ───────────────────────────────────────────────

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

  /** 设置视距剔除距离：夹到 [0, maxCull] 后交给共享会话，并写共享档 `culling.distance`。 */
  setCullDistance(dist: number): void {
    if (!this.session) return;
    const clamped = Math.max(0, Math.min(dist, this.session.stats().maxCull));
    const applied = this.session.setCullDistance(clamped);
    writeRenderPrefs({ culling: { distance: clamped } });
    this.config.lod.cullDistance = applied;
    this.needsRender = true;
  }

  // ── 物理路径记录（面板控制）──────────────────────────────────
  // 两条线各自独立：渲染物理线（本地 predPhys，每个 rAF 物理步一点）、tick 物理线（Worker 权威帧，
  // 每条新帧一点）；采样点都是脚底中心（PhysWorld 的 x/y/z 原点）。

  /** 让记录器开始收点（之后每个物理步与每条权威帧都会各落一点）。 */
  startPathRecording(): void {
    this.pathGhostPlaying = false;
    this.pathRecorder.start();
    this.syncPathGhosts();
    this.needsRender = true;
  }

  /** 停止收点，已落的点保留在记录器里。 */
  stopPathRecording(): void {
    this.pathRecorder.stop();
    this.pathGhostRatio = 1;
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
    this.pathGhostRatio = 1;
    this.pathRecorder.clear();
    this.needsRender = true;
  }

  /** 单独显隐渲染物理线（两条线对比时可只留 tick 线）。
   *
   * 2026-09-26：原 `setPathVisible`（整组显隐）随其唯一调用方 `#pathVisibleChk` 一并删除
   * ——该 id 在页面不存在，且四个分量开关（`setPathRenderVisible` / `setPathTickVisible` /
   * `setPathDotsVisible` / `setPathDeviVisible`）已覆盖其语义。 */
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

  private syncPathGhosts(): { render: PathGhostSample | null; tick: PathGhostSample | null } {
    const range = this.pathRecorder.timeRange();
    if (!range) return this.pathRecorder.updateGhostsAt(null, { hideWhileRecording: true });
    const tMs = range.startMs + range.durationMs * Math.max(0, Math.min(1, this.pathGhostRatio));
    return this.pathRecorder.updateGhostsAt(tMs, { hideWhileRecording: true });
  }

  setPathGhostVisible(visible: boolean): void {
    this.pathRecorder.setGhostVisible(visible);
    this.syncPathGhosts();
    this.needsRender = true;
  }

  setPathGhostRatio(ratio: number): void {
    this.pathGhostPlaying = false;
    this.pathGhostRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 1));
    this.syncPathGhosts();
    this.needsRender = true;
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
    if (this.pathGhostRatio >= 0.999) this.pathGhostRatio = 0;
    this.pathGhostPlaying = true;
    this.pathGhostLastMs = performance.now();
    this.syncPathGhosts();
    this.needsRender = true;
    return true;
  }

  getPathGhostStatus(): {
    visible: boolean;
    playing: boolean;
    ratio: number;
    elapsedMs: number;
    durationMs: number;
    renderPosture: string;
    tickPosture: string;
  } {
    const range = this.pathRecorder.timeRange();
    const durationMs = range?.durationMs ?? 0;
    const elapsedMs = durationMs * this.pathGhostRatio;
    const samples = this.syncPathGhosts();
    const fmt = (s: PathGhostSample | null): string =>
      !s ? '无' : s.ducked ? (s.onGround ? '地面蹲' : '空中蹲') : s.onGround ? '地面站' : '空中站';
    return {
      visible: this.pathRecorder.isGhostVisible(),
      playing: this.pathGhostPlaying,
      ratio: this.pathGhostRatio,
      elapsedMs,
      durationMs,
      renderPosture: fmt(samples.render),
      tickPosture: fmt(samples.tick),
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

  /**
   * 路径距离统计（HU）：三组量口径不同，不可混用。
   * - `perp`：垂距——tick 点到渲染折线的最短距离，只扫 ±250ms 时间窗内的线段；面板 p95 读数
   *   用它（面板近似窗，非全量最近搜索口径）。
   * - `mean/max/green/yellow/red`：偏差梳——tick 点与其同时刻渲染位置的直线距离。
   * - `residual`：残差——权威 post-tick 位置与发布位置的距离；本类的调用点拿不到该读数，
   *   故这组统计的样本数恒为 0。
   */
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

  // ── 飞行轨迹录制 / 复播（面板「飞行轨迹」与 `__vbspFlight` 共用）──────────
  // 与上面的物理路径记录是两件事：这里采的是**相机**位姿，复播直接把相机钉到样本上，
  // 不推进物理、不吃输入，所以 noclip 穿过几何、反复 seek 到同一时刻，画面都一致。

  private syncFlightVisuals(): void {
    const hideActive = this.flightPath.isRecording || this.flightPlayback !== null;
    this.flightVisuals.update(this.flightPath, this.flightPreviewRatio, hideActive);
  }

  /** 开始录制飞行轨迹（清空旧轨迹；复播中调用会先停掉复播，避免把复播位姿录进去）。 */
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

  /** 轨迹状态：点数、时长、是否在录（复播状态另见 `getFlightPlayback()`）。 */
  getFlightStatus(): FlightPathStatus {
    return this.flightPath.status();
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

  /**
   * 从头复播（需要已载入轨迹）。`speed` 夹到 [0.05, 16]，`loop` 为真时播到末尾回绕。
   * 复播期间输入被清零（否则物理会把角色推走），相机完全由轨迹决定。
   */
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

  /**
   * 定位到轨迹 `tMs` 并不再自动前进（复播中调用则改为暂停在该时刻）。
   * 截图脚本用它：`load` → `seek(t)` → 等两帧 → 截图。
   */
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

  /**
   * 每帧推进复播：按墙钟前进 `tMs`，取插值样本写进 `poseHold`。
   * 播到末尾时 `loop` 回绕，否则停在末尾（保持画面，不弹回玩家位置）。
   */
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

  /** 应用配置 patch：先按 `section` 把字段并进 `config[section]`，再做该段的联动——
   * `lighting` 只标脏重渲（三盏基础灯已移除装配，见字段区注释）、`debug` 重灌三组可视化开关
   * 与准星开关、`input` 交给相机控制器、`texture` 触发一次画质应用、`lod` 只需重渲一帧。
   * 段不存在或不是对象时直接返回。 */
  applyConfigPatch(section: keyof RuntimeConfig, patch: Record<string, unknown>): void {
    const target = this.config[section];
    if (!target || typeof target !== 'object') return;
    Object.assign(target, patch);
    if (section === 'lighting') {
      // 三盏基础灯已移除装配（默认 intensity=0，见字段区注释）：该段当前只需重渲一帧。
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

  // ── 纹理画质切换（原始 / mosaic 压缩低清）────────────────────

  /**
   * 按画质档位替换场景全部贴图：mini = mosaic 字节码还原低清 PNG；
   * original = 恢复缓存的原图。即时生效（替换 texture.image），无需重载地图。
   * 算法本体在共享核 `src/renderer-shared/scene/texture-quality.ts`（2026-10-04 与 game
   * 的同源副本合并而来）；debug 侧包装保留诊断日志（消息与合并前一致）、
   * `ensureMainWasm` 钩子与 `needsRender` 置位（按需渲染）。
   */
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

  // ── 缺失材质纹理回退 ───────────────────────────────────────
  // 已在 GLB 导出期完成（export_glb_with_pakfile_models_with_defaults）：
  // Rust 侧对缺失材质直接嵌入默认纹理包的低清纹理，渲染端零后期处理。

  // ── 主线程唯一物理线（app.ts 接线入口）────────────────────

  /** 主线程构建 PhysWorld（唯一物理：世界+碰撞+输入+渲染）。 */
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
    if (this.deathY !== null) {
      phys.set_death_y(this.deathY);
    }
    this.predPhys = phys;
    // 物理世界就绪后用 `MASK_SOLID` 口径重新截断 env_laser：零体积线段扫掠只认实体 brush，
    // 触发体 / nodraw / 水面天然被忽略（之前用渲染网格 Raycaster 会把梁误截，坡上该有的光线消失）。
    // 光束对象由共享会话持有（载图期装配），这里只把「物理线截断函数」注入给它。
    this.session?.setLaserPhysicsTrace((s, e) => {
      const r = phys.debug_line_trace(s.x, s.y, s.z, e.x, e.y, e.z);
      return r[0];
    });
    this.predReady = true;
    this.noclipActive = false;
    this.presentation?.resetTimebase();
    // 新世界：相机历史清空后由首帧重新贴齐。
    this.clearPendingInput();
    this.snapCamera();
  }

  /**
   * 相机立即对齐当前物理状态（相机位置 = 眼睛 = origin + eyeHeight）。
   *
   * 用途：回放 arm 写回起点状态后调用——否则首帧相机仍停在上一处位置，一帧后
   * `tick()` 才纠正，回放第一帧的读数会带残留（诊断口径会误判）。
   */
  syncCameraToCurrentState(): void {
    const st = this.predPhys?.state() as
      | { posX: number; posY: number; posZ: number; yaw: number; pitch: number; eyeHeight: number }
      | undefined;
    if (!st || !this.cameraController) return;
    // 事件级路径（回放写回）不复用槽位池：`prev2PhysState` 可能仍指向池内对象，
    // 原地复写会改写插值历史；此路径每次人工触发一次，分配开销无关紧要。
    const next: CameraState = {
      x: st.posX,
      y: st.posY + st.eyeHeight,
      z: st.posZ,
      yaw: st.yaw,
      pitch: st.pitch,
    };
    this.prevPhysState = next;
    this.currPhysState = next;
    this.currPhysStateAtMs = performance.now();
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

  // ── 输入回放模式（debug 专属；见 input/input-recorder.ts）──────────────────

  /**
   * 开/关回放模式。
   *
   * 回放期物理步长由录制帧数据直接给出（`replayDtS`），`tick` 只调
   * `presentation.update(now)`，不走墙钟固定步长累积；因此同一份输入在任何帧率下
   * 都能复现同一轨迹。
   *
   * **不动**的：输入照常入队，渲染/相机/路径记录等一切其它逻辑。live 路径零改动
   * （replayMode 默认 false）。
   */
  setReplayMode(on: boolean): void {
    this.replayMode = on;
    this.replayDtS = null;
    this.clearPendingInput();
  }

  /** 当前是否回放模式（`__wsInput.counts()` 用）。 */
  isReplayMode(): boolean {
    return this.replayMode;
  }

  /**
   * 单步闸门（**诊断/确定性验证专用**）：`setManualSteps(n>0)` 打开闸门——渲染主循环
   * 每帧最多推进 1 个物理步、共 n 次，之后跳过物理推进直到再次调用；
   * `setManualSteps(0)` 关闭闸门，恢复逐帧连续推进（正常游玩路径）。
   *
   * 用途：无头验证要把"物理步进次数"与"rAF 次数"解耦，否则两轮比较会混入 ±1 步的
   * 相位差（实测：同种子同输入的两轮，第 1 帧就出现 1e-2 HU 级差异——那正是
   * "这一帧物理走没走"的假象，而非物理不确定）。
   */
  setManualSteps(n: number): void {
    if (n <= 0) {
      this.stepGated = false;
      this.stepQuota = 0;
      return;
    }
    this.stepGated = true;
    this.stepQuota = Math.floor(n);
  }

  /** 清空待喂输入（Pointer Lock 退锁/重锁时调用，防残留输入污染）。 */
  clearPendingInput(): void {
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.pendingKeys = 0;
    this.viewDx = 0;
    this.viewDy = 0;
  }

  /**
   * 直接把玩家全状态写进渲染物理（**输入回放起点对齐专用**；debug 专属）。
   *
   * 与 `resetTo` 的分工：`resetTo` 只负责"位置突变"的记账（清待喂输入 + 相机贴齐），
   * 本方法负责把 pos/yaw/pitch/**vel/onGround** 写进 Rust 物理实例。`teleportToPos` 做不到
   * 后者——传送会把速度清零，而回放起点可能是空中高速状态（清了速度就复现不出那一步）。
   */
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

  /**
   * **全量状态快照**（Rust 种子面 v2，`state_full_json(false)`）——输入回放起点
   * 对齐的**唯一正确做法**（debug 专属）。
   *
   * 为什么不能用 9 参 `set_state` 代替：它只写 origin/velocity/yaw/pitch/on_ground，
   * 其余承重字段（`ground_normal`（nopre 钳制）/`contact_ticks`（传送 B 路径门）/
   * `ducked`+`duck_frac`/`ground_ticks_since_landing`/`surfing`/`blocked_ticks`/
   * teleport cooldown 与 trigger inside 位）**保持调用方实例的当前值**。实测后果：
   * 同一份录制在**同一个页面**连放两遍（两次 arm 之间换图重建世界），首帧速度就
   * 差 1.6e-2 HU/s（≈1e-5 相对），480 帧后位置差 12.9 HU——即"输入逐帧相同，
   * 轨迹却不可复现"。用种子面写回后该差值按定义恒为 0（f64 位级往返）。
   *
   * 事件槽**不导出**（`false`）：事件不可播种（不可跨边界消费）。
   * @returns 种子 JSON；物理未就绪时返回 null（回放退化为部分对齐）
   */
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

  /**
   * 用全量种子 JSON 写回渲染物理（`set_state_ex`）。校验为**严格**的（schema 版本 /
   * triggers 数量 / on_ladder 越界 / 非有限值），失败即 Err——此时调用方应回退到
   * `setPredictionState`（部分对齐）。
   * @returns 是否写入成功
   */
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

  /** 物理参数（主线程实例直接 set_params；面板参数阶段 4 迁主线程）。 */
  setPredictionParams(params: Record<string, unknown>): void {
    try {
      this.predPhys?.set_params(JSON.stringify(params));
    } catch (err) {
      console.error('[renderer] set_params 失败:', err);
    }
    // 与 game 端同一口径：面板 `jumpSpeed` 应用时把反算出的默认跳高同步给共享实体宿主，
    // 否则宿主 `load()` / 离开 autohop_zone 会用 init 时的 stale 默认值覆盖面板设定。
    const jumpHeight = params.jump_height;
    if (typeof jumpHeight === 'number' && Number.isFinite(jumpHeight) && jumpHeight > 0) {
      this.defaultJumpHeight = jumpHeight;
      this.gameplay?.setDefaultJumpHeight(jumpHeight);
    }
  }

  /** 碰撞箱体型（立即生效）。 */
  setPredictionHull(halfWidth: number, standHeight: number, duckHeight: number): void {
    this.predPhys?.set_hull(halfWidth, standHeight, duckHeight);
    this.pathRecorder.setHull(halfWidth, standHeight, duckHeight);
    this.flightVisuals.setHull(halfWidth, standHeight, duckHeight);
    this.flightVisuals.rebuildTrail(this.flightPath);
    this.syncPathGhosts();
    this.syncFlightVisuals();
  }

  /** noclip 模式（Rust set_noclip：tick 走 noclip_step 无碰撞纯移动）。 */
  setPredictionNoclip(active: boolean): void {
    this.noclipActive = active;
    try {
      this.predPhys?.set_noclip(active);
    } catch (err) {
      console.error('[renderer] set_noclip 失败:', err);
    }
    this.clearPendingInput();
  }

  /** 重生（主线程物理直接 respawn）。 */
  respawn(): void {
    this.predPhys?.respawn();
    this.snapCamera();
  }

  /** 传送至指定出生点索引（spawn 下拉）。 */
  teleportToSpawn(idx: number): void {
    this.predPhys?.teleport_to_spawn(idx);
    this.snapCamera();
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

  /** 当前预测物理状态（脚底原点 + yaw；增强插件/诊断用，只读）。 */
  predictionState(): { posX: number; posY: number; posZ: number; yaw: number } | null {
    const st = this.predPhys?.state() as
      | { posX: number; posY: number; posZ: number; yaw: number }
      | undefined;
    return st ? { posX: st.posX, posY: st.posY, posZ: st.posZ, yaw: st.yaw } : null;
  }

  /**
   * 合并后的渲染场景根（增强插件遍历几何用；只读，不暴露 three 具体类型）。
   * 换图后 `session` 里的 root 会重建，所以插件每次 onMapLoad 都要重新取。
   */
  getSceneRoot(): unknown {
    return this.scene;
  }

  /** 设置出生点列表（[[x,y,z,yaw], ...]，spawn 下拉切换用）。 */
  setSpawnPoints(list: Array<[number, number, number, number]>): void {
    try {
      this.predPhys?.set_spawn_points(JSON.stringify(list));
    } catch (err) {
      console.error('[renderer] set_spawn_points 失败:', err);
    }
  }

  /** 设置死亡 Y 阈值（loadScene 后由 onSceneLoaded 回调传入）。 */
  setDeathY(y: number): void {
    this.deathY = y;
    this.predPhys?.set_death_y(y);
  }

  /** 当前物理速度（HUD/计时挑战采样用）。 */
  getCurrentVel(): { x: number; y: number; z: number } {
    if (!this.predPhys) return { x: 0, y: 0, z: 0 };
    const st = this.predPhys.state() as { velX: number; velY: number; velZ: number };
    return { x: st.velX, y: st.velY, z: st.velZ };
  }

  /**
   * 位置突变归零（显式重置允许覆盖：respawn/teleport/noclip 切换/检查点回退）。
   * 主线程单权威后没有权威帧回拉，只需把状态写进 PhysWorld 并让相机直接贴齐。
   */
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

  /**
   * 当前**相机**位姿（HUD 朝向显示 / 复现截图用）。
   *
   * 注意：`getCurrentState()` 给的是**脚底**与物理 yaw/pitch，而相机受 `poseHold`、眼高、
   * 视角回摆影响，两者可能不一致。要复现一张截图必须用相机位姿——HUD 里没有朝向时，
   * 只靠脚底坐标根本没法复刻视角（这是我反复复现失败的原因）。
   */
  getCameraPose(): { pos: [number, number, number]; yawDeg: number; pitchDeg: number } | null {
    const pose = cameraPoseOf(this.camera);
    if (!pose) return null;
    return { pos: pose.pos, yawDeg: pose.yawDeg, pitchDeg: pose.pitchDeg };
  }

  /**
   * 输入回放起点快照（debug 专属；见 input/input-recorder.ts）。
   *
   * 返回"要让回放逐帧复现必须原样写回渲染物理"的那一组量：
   * 玩家全状态（pos/yaw/pitch/vel/onGround）+ 碰撞箱 + 物理参数（`config.physics`
   * 的 snake_case 子集，含 `autobhop`）。
   *
   * 物理参数取 `config.physics` 而非 Rust `get_params()`：Rust 侧没有全量读取口，
   * 而 config 就是喂给 `setPredictionParams` 的同一份来源（`buildPredictionParams`），
   * 因此它**就是**当前渲染物理与权威 Worker 共用的那份参数。
   */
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

  // ── GLB 加载：2026-10-04 起走共享 buildMapScene（src/renderer-shared/scene/scene-builder.ts），
  //    私有 loadGlb / resetRootRotations 副本随装配链对齐一并删除。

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
}

const DEG2RAD = Math.PI / 180;
