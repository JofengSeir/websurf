/** 三端唯一的渲染会话：GLB 字节 → 可渲染场景 → 每帧绘制。 */
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { resetWindowImposterTextures } from '../shader/window-imposter.js';
import { LightStyleController } from '../shader/lightmap/style-lightmap.js';
import {
  createRenderer,
  getRendererContextAttrs,
  precompileScene,
  type RendererContextAttrs,
} from '../render/create-renderer.js';
import type { RenderCanvas } from '../render/create-renderer.js';
import { installRenderProbe } from '../render/render-probe.js';
import { assembleScene } from './assemble-scene.js';
import { detectDxtCapabilities, type VbspDxtStats } from './dxt-texture.js';
import { mergeRigidPivotByMaterial, mergeStatsOf, type MergeStats } from './scene-optimizer.js';
import { disposeObject } from './dispose.js';
import { resetWaterShaders, renderWaterFramePasses } from '../shader/water.js';
import {
  clearSceneEnvironment,
  setSceneBackgroundColor,
  setSceneEnvironment,
} from '../environment/scene-environment.js';
import { lastSkyPassTiming, renderSkyPass, type MapFogParams } from '../environment/render-sky-pass.js';
import { BloomPostFx, DEFAULT_BLOOM_PARAMS, buildDepthProxy, markGlowMeshes, type BloomParams } from '../environment/post-fx.js';
import { CinematicPostFx, DEFAULT_MAP_ATMOSPHERE, extractMapAtmosphere, type MapAtmosphereParams } from '../environment/cinematic-post-fx.js';
import {
  emptyColorCorrectionState,
  type ColorCorrectionDebugState,
} from '../environment/color-correction.js';
import { ScreenOverlayFx } from '../environment/screen-overlay-fx.js';
import { createSkyCamera, syncSkyCamera, SKY_LAYER, type SkyCameraParams } from '../environment/miniature-sky.js';
import {
  CULL_DISTANCE_PVS_DEFAULT,
  VisibilityController,
  type VisibilityUpdateResult,
} from './visibility-controller.js';
import { PvsRegionOverlay } from './pvs-region-overlay.js';
import { applyClusterIndex, prepareClusterIndex, restoreClusterIndex, type ClusterIndexStats } from './cluster-filter.js';
import { applySceneCamera, shrinkNearPlane } from '../camera/scene-camera.js';
import { NearPlaneController } from '../camera/near-plane.js';
import {
  applySceneTextureQuality,
  type MosaicDeps,
  type TextureQualityResult,
} from './texture-quality.js';
import { applyRenderPrefs, readRenderPrefs } from '../config/render-prefs.js';
import { optimizeFlag, optimizeFlags, setOptimizeFlags } from '../config/optimize-flags.js';

/** 渲染代码版本标记（打包本地时间-短哈希，见 `src/scripts/lib/build-rev.mjs`）：`__vbspCulling.state.rev` 会带出来。 */
declare const __WEBSURF_BUILD_REV__: string | undefined;
export const RENDER_REV: string =
  typeof __WEBSURF_BUILD_REV__ === 'string' && __WEBSURF_BUILD_REV__.length > 0
    ? __WEBSURF_BUILD_REV__
    : 'dev';

import {
	getLightingMode,
	setLightingMode as setLightingModeInShader,
	setVhvLinear as setVhvLinearInShader,
	getVhvLinear,
	setWorldLightsPropCubeGainActive,
	type LightingMode,
  setMapExposureScale,
} from '../shader/lightmap-shader.js';
import { PvsManager } from '../../ts-shared/world/pvs-manager.js';
import {
  collectTextureScrolls,
  updateTextureScrolls,
  collectSineAlphaAnimations,
  updateSineAlphaAnimations,
  type TextureScrollEntry,
  type SineAlphaAnimation,
} from '../shader/texture-scroll.js';
import { setupRotButtons, updateRotButtons, type RotButtonPivot } from './rot-buttons.js';
import {
  collectDynamicEntityGroups,
  markDynamicEntities,
  parseDynamicEntityIndices,
} from './dynamic-entities.js';
import { createRenderFrameContext, mirrorFrameContext, type RenderFrameContext } from './render-context.js';
import { TransparentSorter } from './transparent-sorter.js';
import { SpotLightSelector } from './spot-light-selector.js';
import type { LightingAnchor } from '../../ts-shared/app/render-entity-cmd.js';
import { worldOffset, worldEulerRad } from '../../ts-shared/coords.js';
import { buildSpotBeams, collectBeamSpotlightsFromBlocks, type SpotBeamRig } from './spot-beams.js';
import { DynamicAmbientTracker } from './dynamic-ambient.js';
import { mergeMainRoots } from './merge-main.js';
import { FrameBudgetController } from './frame-budget.js';
import { buildClusterLoadTable, type ClusterLoadTable } from './cluster-load-table.js';
import { PredictiveBudgetController } from './predictive-budget.js';
import { runPrewarmPasses } from './prewarm.js';
import { resetWorldTransitionTextures } from '../shader/world-transition.js';
import { resetBumpTextures } from '../shader/bumpmap.js';
import { resetDetailTextures } from '../shader/detail.js';
import { advanceRefractAnimation, resetRefractTextures } from '../shader/refract.js';
import { resetLocalCubemaps } from '../environment/local-cubemaps.js';
import {
  isNonSolidSurface,
  isVisibleInHierarchy,
  raycastSolidFraction,
} from './lasers.js';
import { parseEntityIoBlocks, type EntityBlockRecords } from './particles.js';
import { loadMapPcfProfiles, type PcfEffectProfile } from './particle-profiles.js';
import { createPropAppearance, type PropAppearanceController } from './prop-appearance.js';
import type { ViewHit } from '../weapon/types.js';
import type { ColorCorrectionChange, TonemapChange, WorldTextUpdate } from '../../ts-shared/entity/types.js';
import {
  parseEntityVolumeBoxes,
  type DustVolumeBox,
  collectRopeMaterials,
  type RopeTextureSpec,
} from './entity-extras/index.js';
import { SceneExtrasManager } from './scene-extras.js';
import {
  DEFAULT_TONEMAP_BLOOM_SCALE,
  DEFAULT_TONEMAP_MAX_EXPOSURE,
  DEFAULT_TONEMAP_MIN_EXPOSURE,
  computeDirectMapExposureScale,
  resolveExposureRange,
  tonemapExposureFromEntityIo,
  tonemapExposureScaleFromEntityIo,
} from '../environment/tonemap-exposure.js';
import {
  installSessionDiagnostics,
  recordFrameDebugTimings,
  SessionSpikeRecorder,
} from '../render/session-diagnostics.js';
import type { PoseScope } from '../camera/pose-entry.js';
import {
  auditChunks,
  auditFrustum,
  chunkClusterSample,
  drawnChunkStats,
  leakChunks,
  pickChunkAt,
  probeChunkByName,
  pvsSnapshot,
  rayCheckChunk,
  type ChunkDiagnosticsHost,
} from './chunk-diagnostics.js';

/** 三端标识（同时用于探针 `scope` 与日志前缀）。 */
export type RenderSessionApp = 'viewer' | 'debug' | 'game';

/** 会话构造参数：只保留「创建一次」的东西；每张图的数据走 `loadScene`。 */
export interface RenderSessionOptions {
  canvas: RenderCanvas;
  width: number;
  height: number;
  dpr?: number;
  app: RenderSessionApp;
  /** 无天空盒时的清屏回落色（三端默认 0x222222）。 */
  backgroundColor?: number;
  /** mosaic 解码依赖（各端自己的 wasm 产物）；不传则贴图画质切换空跑。 */
  mosaic?: MosaicDeps | null;
  /** 探针视口声明：debug 的画布在布局内，viewer/game 整窗。 */
  viewportSource?: 'layout-canvas' | 'full-window';
  /** 探针读画布的回调；缺省用构造时传入的 canvas。 */
  canvasProvider?: () => RenderCanvas | null;
  /** 是否安装只读渲染探针（默认 true；自动化/单测可关）。 */
  probe?: boolean;
  /** 根对象的 `userData.isBspModel` 标记（game/debug 的既有释放路径按它识别；默认 true）。 */
  markBspModel?: boolean;
}

/** 一张图的全部渲染输入；数据来源由各端自己解析，形状统一在这里。 */
export interface RenderSceneInput {
  /** BSP 导出的 GLB 字节。 */
  glb: ArrayBuffer;
  /** PVS 载荷 JSON；缺省/空串时不做 PVS（天空区也不建）。 */
  pvsJson?: string | null;
  /** `sky_camera` 参数；无 3D 天空盒时 null。 */
  skyCamera?: SkyCameraParams | null;
  /** 地图线性雾（`env_fog_controller`）；null = 无雾。 */
  fogParams?: MapFogParams | null;
  /** 2D 天空盒立方体贴图（同时作背景与 `$envmap` 反射源）；null = 纯色回落。 */
  skyboxTexture?: THREE.CubeTexture | null;
  /** mosaic 清单（纹理名小写 → 字节码）；null = 本图无画质切换数据。 */
  mosaicManifest?: Record<string, string> | null;
  /** 载入后立即应用的画质档；缺省取本端呈现档 `textureQuality`。 */
  quality?: 'original' | 'mini';
  /** 是否做空间分块合并（debug 的 `OPTIMIZE_SCENE_ENABLED`）；缺省 true。 */
  merge?: boolean;
  /** 实体 lump 原文（`export_entity_io` 的 `entities_text`）：`env_laser` 光束与 Source 粒子（PCF）等「实体副产物」图元的数据源，由本会话统一装配（三端同一份）。 */
  entityIoJson?: string | null;
  /** `export_color_corrections()` 的 JSON 文本（`WorldBundle.colorCorrectionsJson`）；缺省 = 本图无 LUT。 */
  colorCorrectionsJson?: string | null;
  /** 装配核在 lightmap 前回调（debug 的 `collectMetadata` 用它）。 */
  onRootReady?: (root: THREE.Scene, gltf: GLTF) => void;
}

/** 一次场景装载的结果（三端共用；各端只取自己需要的字段）。 */
export interface RenderSceneResult {
  root: THREE.Object3D;
  skyGroup: THREE.Group | null;
  bbox: THREE.Box3;
  maxDim: number;
  /** lightmap 是否施加成功。 */
  applied: boolean;
  /** 终扫收敛的受光 mesh 数（主根 / 天空组）。 */
  converged: number;
  skyConverged: number;
  /** 场景对角线长度（主根；debug 的滑槽量程用它）。 */
  diagonal: number;
  /** 生效剔除距离（档值 0 时 = 自动值 `maxDim × 0.5`）。 */
  defaultCull: number;
  /** 剔除距离滑槽上限（`ceil(diagonal × 4 / 100) × 100`）。 */
  maxCull: number;
  /** 主模型合并统计（未合并 / 无输入时为 null）。 */
  merge: MergeStats | null;
}

/** `frame` 的每帧开关（只在端特有路径上关，默认都开）。 */
export interface RenderFrameOptions {
  /** 本帧是否做距离/PVS 判定（默认 true）。 */
  updateVisibility?: boolean;
  /** 本帧是否做近平面贴墙探测（默认 true；debug 的 noclip 关掉）。 */
  updateNearPlane?: boolean;
  /** 宿主测得的刷新率分类，供水体和泛光预算使用。 */
  lowRefresh?: boolean;
}

/** 可见性统计（形状与 debug 的 `LodStats` 兼容）。 */
export interface RenderSessionStats {
  visible: number;
  total: number;
  near: number;
  far: number;
  pvsHidden: number;
  cullDistance: number;
  diagonal: number;
  maxCull: number;
  /** 渲染代码版本（见 `RENDER_REV`）：HUD/控制台都能直接看到，用来识别「浏览器还在跑旧包」。 */
  rev: string;
  /** 可见块「凭什么被画」的分项计数：`pvs` = PVS 判可见、`distance` = 只有距离档（PVS 关）。 */
  reasons: { pvs: number; distance: number };
}

/** `!dbgOn` 时共用的空 `mark`：避免每帧新建闭包。 */
const NOOP_MARK = (): void => {};
/** `!dbgOn` 时共用的空 times 表：只在 `dbgOn` 分支内被读写。 */
const EMPTY_TIMES: Record<string, number> = {};

/** 三端唯一的渲染会话。 */

export class RenderSession {
  readonly app: RenderSessionApp;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly nearPlane = new NearPlaneController();

  /** 可见性判定本体（距离优先、PVS 可选；天空层不参与）。 */
  private readonly visibility = new VisibilityController();
  /** PVS 区域着色（debug 诊断）：按 cluster 给块上色。 */
  private readonly pvsOverlay = new PvsRegionOverlay();
  /** 诊断覆盖：`__vbspCulling.pvs` 设的值优先于 prefs（null = 跟随 prefs）。 */
  private pvsOverride: boolean | null = null;
  /** 上一帧「PVS 是开还是关」，用来在开关变化时重算自动距离档（`null` = 还没算过）。 */
  private pvsAutoCull: boolean | null = null;
  /** 探针读的「上一帧判定结果」。 */
  private lastVisibility: VisibilityUpdateResult | null = null;
  /** PVS 查询器（`loadScene` 按 `pvsJson` 建；无 PVS 时 null）。 */
  private pvs: PvsManager | null = null;
  /** 装载期按 cluster 拆分合并块的统计（`state.split` 可读）。 */
  private clusterIndex: ClusterIndexStats | null = null;
  private clusterIndexReady = false;
  /** 逐三角形 index 当前是否处于「按房间裁过」的状态（关 PVS 时要还原）。 */
  private pvsIndexActive = false;
  /** 高速擦过固体 leaf 接缝的去抖计数（≥2 帧才触发全量 restoreClusterIndex）。 */
  private solidSeamFrames = 0;
  /** 本帧（含 frame 外调用 updateVisibility）是否刚做过耗时的 clusterIndex 重建。 */
  private clusterRebuiltHeavy = false;
  /** debug 在 frame 外单独调用 updateVisibility 时的耗时（ms），用于填充 __vbspFrameLog.vis。 */
  private lastVisMs = 0;
  /** 全局 `__vbspColorCorrectionState()` 的状态读取闭包；dispose 时只移除自己挂的那个。 */
  private readonly colorCorrectionStateGetter = (): ColorCorrectionDebugState => this.getColorCorrectionState();
  /** 主模型根（`mergeIntoNewRoot` 的产物；未合并时是 `assembleScene` 的 mapRoot）。 */
  private root: THREE.Object3D | null = null;
  /** `shrinkNearPlane` 的根列表：预分配后原地复用，避免每帧 `[this.root]` 分配。 */
  private readonly nearRoots: THREE.Object3D[] = [];
  /** 声明了 Source `TextureScroll` 的共享贴图（装配后收集一次，见 `frame`）。 */
  private textureScrolls: TextureScrollEntry[] = [];
  /** Source `Sine` proxy 写 `$alpha` 的材质（SkyClouds 等）；每帧只改 opacity。 */
  private sineAlphaAnimations: SineAlphaAnimation[] = [];
  /** 地图显式设置的曝光范围（后处理关闭时直画路径据此遵循地图曝光语义）。 */
  private mapTonemapCustomMin: number | null = null;
  private mapTonemapCustomMax: number | null = null;
  private initialMapTonemapCustomMin: number | null = null;
  private initialMapTonemapCustomMax: number | null = null;
  /** 上一帧时间戳（毫秒）：给 `TextureScroll` 算 `dt`。 */
  private lastFrameAt = 0;
  /** 颜色校正渐变的上一次帧时刻（ms）；换图/卸载清零，避免把上一张图的间隔带进新图。 */
  private lastColorCorrectionFrameAt = 0;
  /** `momentary_rot_button` 实体（符文盘等）的 pivot；空 = 本图没有旋转实体。 */
  private rotButtons: RotButtonPivot[] = [];
  /** 动态实体组（`dynamic-entities.ts` 收集）；`__vbspDynamicEntityGroups === false` 时恒为空 Map。 */
  private dynGroups: Map<number, THREE.Group> = new Map();
  /** 本图待脱静态合并的实体下标；`loadScene` 按开关决定，关闭时为 null（零执行路径）。 */
  private pendingDynamicEntityIndices: ReadonlySet<number> | null = null;
  /** 主根里的半透明块（每帧按相机距离重排 `renderOrder`，见 `TransparentSorter`）。 */
  private readonly sorter = new TransparentSorter();
  /** Source prop 实体外观（rendermode / renderamt / skin 等）：随当前场景根建、换图释放。 */
  private propAppearance: PropAppearanceController | null = null;
  /** 天空层：第二相机 + 只挂 `SKY_LAYER` 的图元组。 */
  private skyCamera: THREE.PerspectiveCamera | null = null;
  private skyGroup: THREE.Group | null = null;
  /** spot 光源的可见光柱（`point_spotlight`）；null = 本图没有 spot。 */
  private spotBeams: THREE.Group | null = null;
  /** 「优化处理」skipDecorEffects 当前是否处于隐藏状态（避免每帧重复改 visible）。 */
  private decorHiddenByOpt = false;
  /** 首帧/场景结构变更后需要全量刷一次矩阵；常规帧只刷动态子树，避免每帧遍历整棵静态 BSP 树。 */
  private sceneMatrixFullDirty = true;
  /** 本帧被 `setEntityOffset`/`setEntityRotation` 改过变换的动态实体序号集合。 */
  private readonly dirtyDynamicEntities = new Set<number>();
  /** 每帧 Top-8 spot / Top-2 dlight 筛选（见 `SpotLightSelector`，零分配）。 */
  private readonly spots = new SpotLightSelector();
  /** 动态实体实时光照：节流重采 BSP leaf ambientCube + 平滑插值。 */
  private readonly dynamicAmbient = new DynamicAmbientTracker();
  /** 场景扩展图元管理器（`env_laser` / PCF 粒子 / 资产实体）。 */
  private readonly extras = new SceneExtrasManager();
  private readonly lightStyles = new LightStyleController();
  private skyParams: SkyCameraParams | null = null;
  private skyFog: THREE.Fog | null = null;
  /** 屏幕泛光（HDR 亮部软晕）。 */
  private bloomFx: BloomPostFx | null = null;
  /** 地图参数驱动的电影级全链路光影后处理（SSAO + 太阳丁达尔 + 多级 HDR 泛光 + 米氏散射）。 */
  private cinematicFx: CinematicPostFx | null = null;
  private mapAtmosphere: MapAtmosphereParams = { ...DEFAULT_MAP_ATMOSPHERE };
  /** 地图 env_tonemap_controller 的自动曝光范围与 bloom 倍率；换图时由 loadScene 重填。 */
  private mapTonemap = {
    authoredBloom: false,
    minExposure: DEFAULT_TONEMAP_MIN_EXPOSURE,
    maxExposure: DEFAULT_TONEMAP_MAX_EXPOSURE,
    bloomScale: DEFAULT_TONEMAP_BLOOM_SCALE,
  };
  private initialMapTonemap = {
    authoredBloom: false,
    minExposure: DEFAULT_TONEMAP_MIN_EXPOSURE,
    maxExposure: DEFAULT_TONEMAP_MAX_EXPOSURE,
    bloomScale: DEFAULT_TONEMAP_BLOOM_SCALE,
  };
  private screenOverlayFx: ScreenOverlayFx | null = null;
  /** 上一次标记到 `GLOW_LAYER` 的加色光效 mesh 数（变化时打日志，便于核对）。 */
  private glowMarked = 0;
  /** 场景结构变更或子节点数变化时才重新扫描 `GLOW_LAYER`，避免每帧全树遍历。 */
  private glowDirty = true;
  private glowSceneChildCount = -1;
  /** 上一帧标进泛光层的加色 mesh（供 `renderGlow` 的深度预渲跳过它们）。 */
  private readonly glowMeshes: THREE.Object3D[] = [];
  /** bloom 光效层的静态深度代理：建图后把实体几何合并成一张网格（1 次 draw），替代每帧「整场景只写深度」的 400+ 次 draw。null = 退回整场景预渲。 */
  private glowDepthProxy: THREE.Object3D | null = null;
  /** 帧预算控制器：0=不降级，1=bloom 光晕降频，2=再叠加镜面降频。 */
  private readonly budget = new FrameBudgetController();
  /** 帧运行期上下文：预算等级 / 上一帧 dt / 水面强制 pass 的显式载体。 */
  private readonly frameCtx: RenderFrameContext = createRenderFrameContext();
  /** 预测预算：装载期按「PVS 行 × 可见块加权三角形数」建好的静态负载表。 null = 无 PVS / 无块，控制器退化为纯时间账本（仍可用）。 */
  private clusterLoadTable: ClusterLoadTable | null = null;
  /** 预测预算：同帧预算预估 + 高速运动态门控。`predictiveBudget` 关闭时不调用任何方法，水面/泛光的既有执行路径完全不变。 */
  private readonly predictive = new PredictiveBudgetController();
  /** 相机朝向复用向量（每帧 `getWorldDirection`；热路径不新建对象）。 */
  private readonly predCamDir = new THREE.Vector3();
  private readonly spotRaycaster = new THREE.Raycaster();
  private readonly viewRaycaster = new THREE.Raycaster();
  private readonly viewRayDir = new THREE.Vector3();
  private readonly spotRayDir = new THREE.Vector3();
  private readonly spotNormalMat = new THREE.Matrix3();
  private readonly spotHitNormal = new THREE.Vector3();
  private readonly fallbackSpotTrace = (s: THREE.Vector3, e: THREE.Vector3): number =>
    this.root ? raycastSolidFraction(this.root, s, e, this.spotRaycaster, this.spotRayDir, this.spotNormalMat, this.spotHitNormal) : 1;
  /** 自动尖峰环形缓冲（32 槽预分配，热路径零分配）。 */
  private readonly spikes = new SessionSpikeRecorder();
  private inPrewarm = false;
  /** 低刷屏判定：渲染段帧间隔的平滑值（EMA 0.9/0.1）与有效样本数。 */
  private emaFrameDtMs = 0;
  private emaFrameSamples = 0;
  /** 可见性切回的首帧间隔跨了整个不可见期，丢弃一次（与预算控制器的 skipSampleOnce 同口径）。 */
  private emaSkipNext = false;
  /** 后台/前台切换的软重置：只清采样窗口/稳定计数，保留档位与粘滞。 */
  private readonly onVisibilityChange = (): void => {
    this.budget.softResetWindow();
    this.emaSkipNext = true;
  };

  private bbox = new THREE.Box3();
  private maxDim = 0;
  private diagonal = 0;
  private maxCull = 0;

  private readonly backgroundColor: THREE.Color;
  private readonly mosaic: MosaicDeps | null;
  private mosaicManifest: Record<string, string> | null = null;
  private quality: 'original' | 'mini' = 'original';
  /** 切 mini 前的原图缓存（键 = 纹理对象；换图时清空）。 */
  private readonly origTextureImages = new Map<THREE.Texture, unknown>();

  private readonly markBspModel: boolean;

  constructor(opts: RenderSessionOptions) {
    this.app = opts.app;
    this.backgroundColor = new THREE.Color(opts.backgroundColor ?? 0x222222);
    this.mosaic = opts.mosaic ?? null;
    this.markBspModel = opts.markBspModel !== false;

    // 三端唯一渲染器构造点（上下文/输出链参数都在 create-renderer 里定死）
    this.renderer = createRenderer({
      canvas: opts.canvas,
      width: opts.width,
      height: opts.height,
      dpr: opts.dpr,
    });
    // 静态光照呈现参数：共享层唯一呈现档（含本端作用域）
    applyRenderPrefs(readRenderPrefs());

    this.scene = new THREE.Scene();
    // 一帧内会调 6~9 次 `renderer.render(scene, …)`（水面折射/深度/镜像、天空两遍、光效 glow 深预渲、合成），每次 render 都会 `scene.updateMatrixWorld`。
    this.scene.matrixWorldAutoUpdate = false;
    setSceneBackgroundColor(this.scene, this.backgroundColor);

    const w = Math.max(opts.width, 1);
    const h = Math.max(opts.height, 1);
    this.camera = new THREE.PerspectiveCamera(readRenderPrefs().camera.fov, w / h, 0.1, 100000);
    this.camera.position.set(0, 0, 0);
    // 天空层只由第二相机渲染：主相机显式关掉 SKY_LAYER（三端同一个口径）
    this.camera.layers.disable(SKY_LAYER);

    this.spikes.installGlobals();
    (globalThis as { __vbspColorCorrectionState?: () => ColorCorrectionDebugState }).__vbspColorCorrectionState =
      this.colorCorrectionStateGetter;

    if (opts.probe !== false) {
      installRenderProbe({
        scope: this.app as PoseScope,
        viewportSource: opts.viewportSource ?? (this.app === 'debug' ? 'layout-canvas' : 'full-window'),
        canvas: opts.canvasProvider ?? (() => opts.canvas),
        cull: () => ({
          distance: this.visibility.cullDistance,
          auto: this.visibility.autoCullDistance,
          configured: readRenderPrefs().culling.distance,
        }),
        pvs: () => ({
          enabled: this.visibility.enablePvs,
          pvsHidden: this.lastVisibility?.culledByPvs ?? 0,
          clusters: this.pvs?.getStats().visibleCount ?? 0,
        }),
        merge: () => mergeStatsOf(this.root),
        sky: () => ({ hasGroup: !!this.skyGroup, children: this.skyGroup?.children.length ?? 0 }),
      });
    }

    // 切后台会暂停 rAF；切回后的首帧间隔不可信（可达秒级）。挂一个软重置，
    // 只在浏览器环境注册，`dispose` 里对称摘掉。
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  /** 当前主模型根（供端特有功能挂射线/碰撞/拾取用；不要在这里改材质/可见性）。 */
  get rootObject(): THREE.Object3D | null {
    return this.root;
  }

  /** 当前 WebGL2 上下文属性（alpha / antialias / desynchronized），供帧间隔诊断显示。 */
  getContextAttributes(): RendererContextAttrs {
    return getRendererContextAttrs(this.renderer);
  }

  /** 动态 brush 实体组（实体下标 → 独立 `THREE.Group`）。默认开启；`globalThis.__vbspDynamicEntityGroups === false` 可关闭（A/B 逃生舱）。 */
  get dynamicEntityGroups(): ReadonlyMap<number, THREE.Group> {
    return this.dynGroups;
  }

  /** 当前天空组（没有 3D 天空盒时为 null）。 */
  get skyGroupObject(): THREE.Group | null {
    return this.skyGroup;
  }

  /** 当前 PVS（探针/端特有统计用）。 */
  get pvsManager(): PvsManager | null {
    return this.pvs;
  }

  /** 上一帧可见性判定结果（只读）。 */
  get visibilityResult(): VisibilityUpdateResult | null {
    return this.lastVisibility;
  }

  /** 是否有地图。 */
  hasModel(): boolean {
    return this.root !== null;
  }

  /** 当前主模型的世界包围盒（无图时为 null）。 */
  worldBox(): THREE.Box3 | null {
    if (!this.root) return null;
    return new THREE.Box3().setFromObject(this.root);
  }

  /** 相机 near/far/fov 按地图尺寸重算（共享口径；`loadScene` 末尾自动调一次）。 */
  fitCamera(maxDim: number = this.maxDim): void {
    applySceneCamera(this.camera, this.nearPlane, maxDim, readRenderPrefs().camera.fov);
  }

  /** 装载一张图：三端唯一顺序（见文件头）。重复调用会先释放上一张图。 */
  async loadScene(input: RenderSceneInput): Promise<RenderSceneResult> {
    // 换图先把控制器打回干净状态：上一张图的 60 帧窗口/稳定计数只会误导新图，
    // 而载图前后的长帧也不该算进新图的预算；档位清零让新图从默认画质起评。
    this.budget.reset();
    this.disposeScene();
    // 动态 brush 实体脱静态合并默认开启（`__vbspDynamicEntityGroups === false` 可关闭做 A/B）。
    // 关闭时 pending 为 null：mark / exclude / collect / 矩阵冻结豁免全都不执行。
    // 只在 loadScene 入口解析一次 entityIoJson，同时喂给动态实体筛查与 setupSceneExtras。
    const entityBlocks = input.entityIoJson ? parseEntityIoBlocks(input.entityIoJson) : null;
    const entityVolumeBoxes = input.entityIoJson ? parseEntityVolumeBoxes(input.entityIoJson) : undefined;
    const tonemap = tonemapExposureFromEntityIo(input.entityIoJson);
    const hasTonemapController = Boolean(
      entityBlocks?.some((b) => (b.classname ?? '').toLowerCase() === 'env_tonemap_controller'),
    );
    // 旧直画回退路径才消费折算式曝光倍率；CinematicPostFx 生效时固定 1.0，只由
    // min/max 自动曝光与 AgX 决定最终亮度，避免修复 maxExposure<1 后被二次压暗。
    const legacyInfo = tonemapExposureScaleFromEntityIo(input.entityIoJson);
    this.mapTonemapCustomMin = legacyInfo.min;
    this.mapTonemapCustomMax = legacyInfo.max;
    this.initialMapTonemapCustomMin = legacyInfo.min;
    this.initialMapTonemapCustomMax = legacyInfo.max;
    const legacyScale = computeDirectMapExposureScale(this.mapTonemapCustomMin, this.mapTonemapCustomMax);
    // 无 env_tonemap_controller 的地图保持 1.0× 中性曝光，避免满屏白雪/亮雾被默认 0.55× 压暗发青。
    this.mapTonemap = hasTonemapController
      ? { ...tonemap, authoredBloom: legacyInfo.authoredBloom }
      : { ...tonemap, minExposure: 1.0, maxExposure: 1.0, authoredBloom: false };
    this.initialMapTonemap = { ...this.mapTonemap };
    // 即使性能预设关掉 Bloom，也先建 CinematicPostFx（随后由帧循环切到轻量模式），
    // 让自动曝光 / 色调映射始终走同一条路径。
    const cinematicReady = this.ensureCinematicFx() !== null;
    setMapExposureScale(cinematicReady ? 1.0 : legacyScale);
    this.cinematicFx?.setTonemapParams(this.mapTonemap);
    this.cinematicFx?.loadColorCorrections(input.colorCorrectionsJson ?? null);
    if (
      (!cinematicReady && legacyScale !== 1.0) ||
      tonemap.minExposure !== DEFAULT_TONEMAP_MIN_EXPOSURE ||
      tonemap.maxExposure !== DEFAULT_TONEMAP_MAX_EXPOSURE ||
      tonemap.bloomScale !== DEFAULT_TONEMAP_BLOOM_SCALE
    ) {
      console.info(
        `[${this.app}][tonemap] env_tonemap_controller 自动曝光 [${tonemap.minExposure}, ${tonemap.maxExposure}]，bloom 倍率 ${tonemap.bloomScale}×`
          + (!cinematicReady && legacyScale !== 1.0 ? `，旧直画曝光倍率 ${legacyScale.toFixed(2)}x` : ''),
      );
    }
    const dynamicGroupsOn = (globalThis as Record<string, unknown>).__vbspDynamicEntityGroups !== false;
    this.pendingDynamicEntityIndices = dynamicGroupsOn && entityBlocks
      ? parseDynamicEntityIndices(entityBlocks)
      : null;
    const rp = readRenderPrefs();
    this.pvs = input.pvsJson ? new PvsManager(input.pvsJson) : null;
    setWorldLightsPropCubeGainActive(this.pvs?.hasWorldLights() ?? false);

    const dxtCaps = detectDxtCapabilities(this.renderer);
    const asm = await assembleScene({
      glb: input.glb,
      logPrefix: this.app,
      pvs: this.pvs,
      skyCamera: input.skyCamera ?? null,
      dxtCaps,
      meshInCluster: (m, c) => this.meshInCluster(m, c),
      onRootReady: input.onRootReady,
      mergeMain: input.merge === false ? undefined : (root) => this.mergeMain(root),
    });
    const dxtStats = (globalThis as { __vbspDxtStats?: VbspDxtStats }).__vbspDxtStats;
    if (dxtStats && (dxtStats.compressed > 0 || dxtStats.fallback > 0)) {
      console.info(
        `[${this.app}][dxt] 原生压缩贴图=${dxtStats.compressed} CPU回退=${dxtStats.fallback} mips=${dxtStats.mipCountTotal} 载荷=${(dxtStats.totalBytes / 1048576).toFixed(1)}MB`,
      );
    }

    this.root = asm.root;
    this.nearRoots.length = 0;
    this.nearRoots.push(asm.root);
    // `merge === false` 时装配阶段不走 `mergeMain`，动态实体因此既没打标
    // 也没收组，`dynGroups` 恒空 ⇒ 动态 brush 的矩阵冻结豁免与 docs 里的「动态组」全部失效。
    // 这里在装配后补同一份 mark/collect；A/B 关闭（pending 为 null）时整段不执行。
    if (input.merge === false && this.pendingDynamicEntityIndices && this.pendingDynamicEntityIndices.size > 0) {
      const marked = markDynamicEntities(this.root, this.pendingDynamicEntityIndices);
      this.dynGroups = collectDynamicEntityGroups(this.root);
      if (marked > 0) {
        console.info(`[${this.app}][dynamic] merge=false：补标动态实体 ${marked} 个，收组 ${this.dynGroups.size} 个`);
      }
    }
    // Source `TextureScroll` proxy（烟幕/水面流动）：装配后收集一次「共享贴图 + 每秒 UV 周期」，
    // 之后每帧在 `frame` 里推进（见 `shader/texture-scroll.ts`）。
    // 3D 天空层（skyGroup）已经从 root 摘出；天空渐变与云层 Sine 也必须收进来。
    this.textureScrolls = collectTextureScrolls(asm.root, asm.skyGroup);
    this.sineAlphaAnimations = collectSineAlphaAnimations(asm.root, asm.skyGroup);
    await this.lightStyles.load(asm.gltf, entityBlocks);
    this.lastFrameAt = 0;
    // Source `momentary_rot_button`（符文盘这类会转的 brush 实体）：装配时已在合并阶段被
    // 保留下来（`rot-buttons.ts` 打标 + `mergeMain` 的 exclude），这里把它们挂到各自 pivot 上。
    this.rotButtons = setupRotButtons(asm.root);
    if (this.rotButtons.length > 0) {
      let rotMergedBefore = 0;
      let rotMergedAfter = 0;
      for (const rb of this.rotButtons) {
        const s = mergeRigidPivotByMaterial(rb.pivot);
        if (s.mergedMeshes > 0) {
          rotMergedBefore += s.removedMeshes;
          rotMergedAfter += s.mergedMeshes;
        }
      }
      console.info(
        `[${this.app}][rot] 旋转实体 ${this.rotButtons.length} 个 pivot` +
          (rotMergedBefore > 0 ? `（旋钮内合批：${rotMergedBefore} mesh → ${rotMergedAfter} 块）` : ''),
      );
    }
    installSessionDiagnostics({
      rev: RENDER_REV,
      camera: this.camera,
      visibility: this.visibility,
      getPvs: () => this.pvs,
      getSkyGroup: () => this.skyGroup,
      getTextureScrolls: () => this.textureScrolls,
      getRotButtons: () => this.rotButtons,
      getBloom: () => this.bloom,
      setBloom: (p) => this.setBloom(p),
      getMaxDim: () => this.maxDim,
      getClusterIndex: () => this.clusterIndex,
      getLastVisibility: () => this.lastVisibility,
      getPvsOverride: () => this.pvsOverride,
      setPvsOverride: (on) => {
        this.pvsOverride = on;
      },
      setCullDistance: (v) => this.setCullDistance(v),
      worldBox: () => this.worldBox(),
      drawnChunkStats: () => this.drawnChunkStats(),
      chunkAudit: (limit) => this.chunkAudit(limit),
      chunkLeak: (limit) => this.chunkLeak(limit),
      probeChunk: (name) => this.probeChunk(name),
      rayCheck: (idx) => this.rayCheck(idx),
      frustumAudit: (sx, sy) => this.frustumAudit(sx, sy),
      pvsInfo: (limit) => this.pvsInfo(limit),
      pickAt: (x, y) => this.pickAt(x, y),
      chunkClusterDetail: (idx, near) => this.chunkClusterDetail(idx, near),
    });
    if (this.markBspModel) this.root.userData.isBspModel = true;
    this.bbox = asm.bbox;
    this.maxDim = asm.maxDim;
    this.scene.add(this.root);
    // spot 光源的可见光柱（起源 point_spotlight / beam_spotlight 的丁达尔体积光锥）：不参与剔块，单独挂场景。
    this.spotBeams = asm.spotBeams;
    if (entityBlocks && entityBlocks.length > 0) {
      const extraBeamSpots = collectBeamSpotlightsFromBlocks(entityBlocks);
      if (extraBeamSpots.length > 0) {
        const existingSpots = this.spotRig?.allSpots() ?? [];
        if (this.spotBeams) disposeObject(this.spotBeams);
        this.spotBeams = buildSpotBeams([...existingSpots, ...extraBeamSpots], this.root);
      }
    }
    if (this.spotBeams) this.scene.add(this.spotBeams);
    if (entityBlocks && entityBlocks.length > 0) {
      (this.spotBeams?.userData.rig as SpotBeamRig | undefined)?.attachEntityHierarchy(entityBlocks);
    }
    if (this.dynGroups.size > 0) {
      this.dynamicAmbient.collect(this.dynGroups, entityBlocks);
    }
    // 合并后的块把顶点烘焙成世界坐标、local 矩阵清成单位阵，但 `matrixWorld` 要等一次 updateMatrixWorld 才会跟上（mergeIntoChunks 里只调了 `m.updateMatrix`，从未刷新 matrixWorld；`renderer.compile` 也不刷）。
    this.root.updateMatrixWorld(true);
    this.propAppearance = createPropAppearance((message) => console.info(`[${this.app}][prop] ${message}`));
    this.propAppearance.apply(this.root, input.entityIoJson ?? undefined);
    this.sorter.collect(this.root);

    this.skyGroup = asm.skyGroup;
    this.skyParams = asm.skyGroup && input.skyCamera ? input.skyCamera : null;
    this.skyCamera = createSkyCamera();
    if (this.skyGroup) {
      for (const [id, group] of collectDynamicEntityGroups(this.skyGroup)) {
        this.dynGroups.set(id, group);
      }
      this.scene.add(this.skyGroup);
      console.info(
        `[${this.app}][skybox] 3D 天空盒：天空区 ${this.skyGroup.children.length} 个图元挂第 ${SKY_LAYER} 层，由第二相机渲染`,
      );
    } else {
      console.info(`[${this.app}][skybox] 无可用 3D 天空盒（无 sky_camera 或天空区不可分离）⇒ 不加天空层`);
    }

    // 静态矩阵冻结：到这一步场景里的对象（世界块、天空盒、光柱）已经全部挂好、矩阵已刷新，之后只有「旋钮 pivot 每帧转」和运行期才挂的粒子/激光会动。
    this.scene.updateMatrixWorld(true);
    this.freezeStaticMatrices();
    this.sceneMatrixFullDirty = false;
    this.dirtyDynamicEntities.clear();

    // 场景扩展（env_laser / PCF 粒子）：实体 lump 的副产物，三端统一在这里装配。
    // 必须早于 `precompileScene`，且先推一拍 `update`——粒子的网格/材质是在第一次
    // update 里才建出来的；晚于预编译就会在首帧现编 program（造成首帧明显卡顿）。
    const ropeMaterials = await collectRopeMaterials(asm.gltf);
    const mapPcfProfiles = await loadMapPcfProfiles(asm.gltf);
    this.setupSceneExtras(entityBlocks, ropeMaterials, entityVolumeBoxes, mapPcfProfiles);

    // 预编译必须在 scene.add(root) 之后：早于它编译的是空场景。
    precompileScene(this.renderer, this.scene, this.camera);

    // bloom 的遮挡预渲：把不透明实体几何合并成按 PVS + 视锥剔除的空间深度代理。
    this.applyGlowDepthProxy(buildDepthProxy(this.root, this.pvs));

    // 相机 near/far/fov：共享口径（viewer 原 far 下限已取消，三端同一个 maxDim×100）
    applySceneCamera(this.camera, this.nearPlane, this.maxDim, rp.camera.fov);

    // 可见性：收集主根块 → 补 PVS cluster → 定剔除距离（天空层在收集阶段跳过）
    this.visibility.enablePvs = rp.culling.pvs;
    await this.visibility.collectAsync(this.root, this.pvs);
    // 装载期预热半透明块的斜向分离面与逐面 PVS 簇归属，避免首次飞入洞穴时懒计算掉帧。
    this.sorter.warmupPvs(this.visibility.enablePvs ? this.pvs : null);
    // 预测预算：装载期一次性把「cluster → 可见集加权负载」压成表；换图即重建，
    // 运行期只沿速度矢量查表。控制器同时复位（上一个图的位姿/EMA 不能带进新图）。
    this.clusterLoadTable = buildClusterLoadTable(this.pvs, this.visibility.items);
    this.predictive.reset();
    // PVS 粒度下沉：合并块经常横跨多个房间，而运行期只能判「块里有没有一个 cluster 可见」，于是「任一分区可见 ⇒ 整块画」会把别的房间的三角形一起画出来（666 隔着窗看到别处关卡结构）。
    this.clusterIndex = this.visibility.enablePvs && this.pvs
      ? prepareClusterIndex(this.visibility.items, this.pvs, 2)
      : null;
    this.clusterIndexReady = Boolean(this.visibility.enablePvs && this.pvs);
    if (!this.clusterIndex) this.visibility.chunkIndexActive = false;
    else this.visibility.chunkIndexActive = this.clusterIndex.prepared > 0;
    this.pvsIndexActive = false;
    const box = this.worldBox();
    const size = box ? box.getSize(new THREE.Vector3()) : new THREE.Vector3();
    this.diagonal = size.length();
    this.maxCull = Math.ceil((this.diagonal * 4) / 100) * 100;
    // 默认剔除距离：距离场 + PVS 两层同时生效（用户 定的运行模型）——以玩家为球心、半径 `CULL_DISTANCE_PVS_DEFAULT`（18000 HU）的距离场先判一次：场外的块直接不画、也不参与 PVS 判定（省掉这部分的 `isVisible` 查询与提交）。
    const autoCull = rp.culling.pvs ? CULL_DISTANCE_PVS_DEFAULT : this.maxDim * 0.25;
    const defaultCull = this.visibility.setCullDistance(autoCull, this.cullConfigValue(rp.culling.distance));

    // 环境：背景/反射源/雾逐字段登记（无天空盒时用纯色回落）
    setSceneEnvironment(this.scene, {
      background: input.skyboxTexture ?? this.backgroundColor.clone(),
      skyboxReflection: input.skyboxTexture ?? null,
      fog: input.fogParams ?? null,
    });

    // 贴图画质：manifest 就位后按当前档立即应用一次
    this.mosaicManifest = input.mosaicManifest ?? null;
    this.quality = input.quality ?? rp.textureQuality;
    if (this.mosaicManifest && this.mosaic) void this.applyTextureQuality(this.quality);

    // 走到这里相机/可见性/环境/贴图档都已就位，可以做「整帧预热」：把场景全部对象临时置可见并关掉视锥剔除，跑一帧真实 frame（主遍 + 水面折射/镜像 + 天空 + 泛光 pas 全部执行），让每个材质在每种 pass 的 render target 形态下都编译一次。
    this.glowDirty = true;
    this.prewarmPasses();

    return {
      root: this.root,
      skyGroup: this.skyGroup,
      bbox: this.bbox,
      maxDim: this.maxDim,
      applied: asm.applied,
      converged: asm.converged,
      skyConverged: asm.skyConverged,
      diagonal: this.diagonal,
      defaultCull,
      maxCull: this.maxCull,
      merge: mergeStatsOf(this.root),
    };
  }

  /** 冻结静态对象的本地矩阵（`matrixAutoUpdate = false`），仅作用于场景自身子树，不触碰宿主挂载的叠加层。 */
  private freezeStaticMatrices(): number {
    let frozen = 0;
    // `__vbspDynamicEntityGroups=false` 时 dynGroups 恒为空：下面的组检查整段跳过。
    const groupNodes = new Set<THREE.Object3D>();
    const groupAncestors = new Set<THREE.Object3D>();
    for (const group of this.dynGroups.values()) {
      groupNodes.add(group);
      // 蓝图只要求豁免「组及其祖先」；组内 mesh 的几何已世界烘焙、局部矩阵恒等，
      // 冻结后仍会随 group.matrixWorld 移动，不能因为祖先带标记就把整棵子树留在
      // matrixAutoUpdate=true（77 组约 1804 mesh，自动更新矩阵会让帧时间明显增加）。
      for (let node = group.parent; node; node = node.parent) groupAncestors.add(node);
    }
    const freezeSubtree = (subtree: THREE.Object3D | null): void => {
      if (!subtree) return;
      subtree.traverse((obj) => {
        if (obj.userData.vbspRotPivot === true) return;
        if (obj.userData.vbspDynamicSpot === true) return;
        // 组节点运行期要改 `position`，祖先也要保持可更新；组内子节点照常冻结。
        if (groupNodes.has(obj) || groupAncestors.has(obj)) return;
        obj.matrixAutoUpdate = false;
        frozen++;
      });
    };
    freezeSubtree(this.root);
    freezeSubtree(this.skyGroup);
    freezeSubtree(this.spotBeams);
    (globalThis as { __vbspStaticFrozen?: number }).__vbspStaticFrozen = frozen;
    return frozen;
  }

  /** 载图期整帧预热：实现见 `prewarm.ts`。 */
  prewarmPasses(): void {
    const savedOpt = { ...optimizeFlags() };
    this.inPrewarm = true;
    setOptimizeFlags({
      skipWaterRt: false,
      skipBloom: false,
      skip3dSkybox: false,
      skipDecorEffects: false,
      predictiveBudget: false,
    });
    try {
      runPrewarmPasses({
        app: this.app,
        renderer: this.renderer,
        scene: this.scene,
        camera: this.camera,
        nearPlane: this.nearPlane,
        visibility: this.visibility,
        frameCtx: this.frameCtx,
        budget: this.budget,
        getRoot: () => this.root,
        getPvsOverride: () => this.pvsOverride,
        setPvsOverride: (v) => { this.pvsOverride = v; },
        getPvsAutoCull: () => this.pvsAutoCull,
        setPvsAutoCull: (v) => { this.pvsAutoCull = v; },
        updateVisibility: () => this.updateVisibility(),
        frame: (o) => this.frame(o),
      });
      try {
        this.bloomFx?.prewarmDepthProxy(this.camera);
      } catch (err) {
        console.warn(`[${this.app}][prewarm] 深度代理 VBO 预热失败（不影响运行）:`, err);
      }
    } finally {
      this.inPrewarm = false;
      setOptimizeFlags(savedOpt);
      // 预热帧的耗时与位姿不能污染首个真实帧的 EMA/速度。
      this.predictive.reset();
    }
  }

  /** 换图/卸载：释放根、天空组、环境与渲染列表；renderer/scene/camera 本身复用。 */
  disposeScene(): void {
    this.propAppearance?.dispose();
    this.propAppearance = null;
    setMapExposureScale(1.0);
    this.cinematicFx?.resetColorCorrection();
    this.cinematicFx?.resetAutoExposure();
    this.mapAtmosphere = { ...DEFAULT_MAP_ATMOSPHERE };
    this.cinematicFx?.setAtmosphere(this.mapAtmosphere);
    this.lastColorCorrectionFrameAt = 0;
    this.mapTonemapCustomMin = null;
    this.mapTonemapCustomMax = null;
    this.mapTonemap = {
      authoredBloom: false,
      minExposure: DEFAULT_TONEMAP_MIN_EXPOSURE,
      maxExposure: DEFAULT_TONEMAP_MAX_EXPOSURE,
      bloomScale: DEFAULT_TONEMAP_BLOOM_SCALE,
    };
    this.cinematicFx?.setTonemapParams(this.mapTonemap);
    resetWindowImposterTextures();
    // 滚动贴图属于被换下的根，disposeScene 后不能再推进（会写已释放的贴图）。
    this.textureScrolls = [];
    // pivot 属于被换下的根（mesh 已被 disposeObject 释放），清空引用即可。
    this.rotButtons = [];
    // 动态实体组属于被换下的根（mesh 随 root 一起 dispose），引用与待标记集合都要清，
    // 否则下一张图会沿用残留的下标集合。
    this.dynGroups = new Map();
    this.dynamicAmbient.clear();
    this.pendingDynamicEntityIndices = null;
    this.lastFrameAt = 0;
    if (this.root) {
      disposeObject(this.root);
      this.scene.remove(this.root);
      this.root = null;
      this.nearRoots.length = 0;
    }
    if (this.skyGroup) {
      disposeObject(this.skyGroup);
      this.scene.remove(this.skyGroup);
      this.skyGroup = null;
    }
    if (this.spotBeams) {
      disposeObject(this.spotBeams);
      this.scene.remove(this.spotBeams);
      this.spotBeams = null;
    }
    // 动态灯是全局 uniform：换图不清空，上一张图的 spot/dlight 参数会继续照亮新场景
    // （表现为新图出现不属于它的光斑 / 方向光）。这里显式传空表并复位筛选器缓存。
    this.spots.reset();
    this.lightStyles.dispose();
    resetWaterShaders();
    // 自定义注入的贴图（双贴图过渡 / $bumpmap）不挂在材质标准槽位上，disposeObject 扫不到；
    // 这两个注册表是模块级强引用，不在这里清就会把上一张图的整批贴图留在显存里。
    resetWorldTransitionTextures();
    resetBumpTextures();
    resetDetailTextures();
    resetRefractTextures();
    resetLocalCubemaps();
    this.sorter.clear();
    // 近平面的滞回状态（上一帧是否已有网格）跨图沿用会让新图首帧跳过 TriGrid 预建。
    this.nearPlane.invalidateCache();
    clearSceneEnvironment(this.scene, { disposeBackground: true });
    this.renderer.renderLists.dispose();
    this.pvs = null;
    setWorldLightsPropCubeGainActive(false);
    this.clusterIndex = null;
    this.clusterIndexReady = false;
    this.clusterLoadTable = null;
    this.predictive.reset();
    this.skyCamera = null;
    this.skyParams = null;
    this.skyFog = null;
    this.bbox.makeEmpty();
    this.maxDim = 0;
    this.diagonal = 0;
    this.maxCull = 0;
    this.mosaicManifest = null;
    this.origTextureImages.clear();
    this.visibility.clear();
    this.pvsOverlay.reset();
    this.lastVisibility = null;
    this.solidSeamFrames = 0;
    this.lastVisMs = 0;
    // 深度代理是主根的合并副本，换图后必须释放（几何可能几十 MB）。
    this.applyGlowDepthProxy(null);
    // 场景扩展（激光 / 粒子）也属于被换下的图，换图时一起释放。
    this.disposeSceneExtras();
    this.decorHiddenByOpt = false;
    // 泛光层缓存（加色 mesh 列表 / 标记数 / 场景结构指纹）都属于被换下的图：只置 glowDirty 不够，
    // renderGlow 每帧都会读 glowMeshes，残留 mesh 已随 root 被 disposeObject 释放。
    this.glowMeshes.length = 0;
    this.glowMarked = 0;
    this.glowSceneChildCount = -1;
    this.glowDirty = true;
  }

  /** 装配 `env_laser` 光束、PCF 粒子与地图资产实体图元（实体 lump 的副产物），并先推一拍 `update`。 */
  private setupSceneExtras(
    entityBlocks?: EntityBlockRecords | null,
    ropeMaterials?: Map<string, RopeTextureSpec>,
    volumeBoxes?: Map<number, DustVolumeBox>,
    mapPcfProfiles?: ReadonlyMap<string, PcfEffectProfile>,
  ): void {
    const pvs = this.pvs;
    const origin = this.skyParams?.origin;
    const cluster = origin && pvs ? pvs.getClusterAt({ x: origin[0], y: origin[1], z: origin[2] }) : -1;
    const sky = this.skyCamera && pvs && cluster >= 0 ? {
      camera: this.skyCamera,
      contains: ([x, y, z]: readonly number[]) => pvs.getClusterAt({ x, y, z }) === cluster,
    } : undefined;
    this.extras.setup(this.app, this.scene, this.camera, this.root, entityBlocks, ropeMaterials, volumeBoxes, mapPcfProfiles, sky);
    this.mapAtmosphere = extractMapAtmosphere(entityBlocks);
    this.cinematicFx?.setAtmosphere(this.mapAtmosphere);
    this.decorHiddenByOpt = false;
    this.glowDirty = true;
  }

  /** 运行期 `light` / `light_spot` / `light_environment` 样式更新。 */
  setLightStyle(style: number, pattern: string): boolean {
    return this.lightStyles.setPattern(style, pattern);
  }

  /** 复原多样式光照层到关卡初始状态。 */
  resetLightStyles(): void {
    this.lightStyles.reset();
  }

  /** 运行期 `ShowSprite` / `HideSprite`；未知下标（不是 env_sprite）返回 false。 */
  setSpriteVisible(entityIndex: number, visible: boolean): boolean {
    return this.extras.setSpriteVisible(entityIndex, visible);
  }

  /** 当前 sprite 可见性；null = 没有该实体的图元。 */
  spriteVisible(entityIndex: number): boolean | null {
    return this.extras.spriteVisible(entityIndex);
  }

  /** 运行期 `TurnOn` / `TurnOff`；未知下标（不是 env_beam）返回 false。 */
  setEffectSize(kind: 'beam-width' | 'smoke-size' | 'smoke-opacity', entityIndex: number, size: number): void {
    this.extras.setEffectSize(kind, entityIndex, size);
  }

  private get spotRig(): SpotBeamRig | undefined {
    return this.spotBeams?.userData.rig as SpotBeamRig | undefined;
  }

  setBeamVisible(entityIndex: number, visible: boolean): boolean {
    return this.spotRig?.setEntityVisible(entityIndex, visible) || this.extras.setBeamVisible(entityIndex, visible);
  }

  /** 运行期 `light_dynamic` 开关；未知下标返回 false。 */
  setDynamicLightActive(entityIndex: number, active: boolean): boolean {
    return this.extras.setDynamicLightActive(entityIndex, active);
  }

  /** 运行期克隆 `light_dynamic` / `env_sprite` / `env_beam` 模板成员。 */
  cloneExtraEntity(
    srcIndex: number,
    dstIndex: number,
    offset: readonly [number, number, number],
    anchors?: readonly [number | null, number | null],
    rotation?: readonly [number, number, number],
    pivot?: readonly [number, number, number],
    lighting?: LightingAnchor,
  ): boolean {
    if (lighting) this.dynamicAmbient.bindCloneProbe(dstIndex, lighting);
    return this.spotRig?.cloneEntity(srcIndex, dstIndex, worldOffset(...offset), rotation && worldEulerRad(...rotation))
      || this.extras.cloneExtraEntity(srcIndex, dstIndex, offset, anchors, rotation, pivot);
  }

  /** 运行期移除动态克隆的 `light_dynamic` / `env_sprite` / `env_beam`。 */
  removeExtraEntity(entityIndex: number): boolean {
    return this.spotRig?.removeEntity(entityIndex) || this.extras.removeExtraEntity(entityIndex);
  }

  /** 运行期 `Start` / `Stop`；未知/未覆盖的 effect 返回 false。 */
  setParticleActive(entityIndex: number, active: boolean): boolean {
    return this.extras.setParticleActive(entityIndex, active);
  }

  /** 运行期 `env_smoketrail` / `env_smokestack` / `env_steam` / `func_smokevolume` / `func_dustcloud` 启停。 */
  setSmokeActive(entityIndex: number, active: boolean): boolean {
    return this.extras.setSmokeActive(entityIndex, active);
  }

  /** 当前粒子门控状态；null = 该实体没有可门控的粒子对象。 */
  particleActive(entityIndex: number): boolean | null {
    return this.extras.particleActive(entityIndex);
  }

  /** 运行期 point_worldtext 文本/样式更新；实体不存在或不是文字实体时返回 false 且不抛错。 */
  setWorldText(entityIndex: number, update: Partial<WorldTextUpdate>): boolean {
    return this.extras.setWorldText(entityIndex, update);
  }

  /** `color_correction` 实体 I/O 的 Enable / Disable / SetWeight（按 entityIndex 匹配本图导出的 LUT）。 */
  applyColorCorrectionChange(change: ColorCorrectionChange): boolean {
    return this.cinematicFx?.applyColorCorrectionChange(change) ?? false;
  }

  /** 回合重开时复位 tonemap、自动曝光、color_correction 与动态光照样式到本图初始状态。 */
  resetRoundVisualState(): void {
    this.spotRig?.resetRound();
    this.extras.resetRoundState();
    this.mapTonemap = { ...this.initialMapTonemap };
    this.mapTonemapCustomMin = this.initialMapTonemapCustomMin;
    this.mapTonemapCustomMax = this.initialMapTonemapCustomMax;
    this.cinematicFx?.setTonemapParams(this.mapTonemap);
    const postFxOn = (globalThis as Record<string, unknown>).__vbspCinematicPostFx !== false && Boolean(this.cinematicFx?.enabled);
    setMapExposureScale(postFxOn ? 1.0 : computeDirectMapExposureScale(this.mapTonemapCustomMin, this.mapTonemapCustomMax));
    this.cinematicFx?.resetColorCorrectionToInitial();
    this.cinematicFx?.resetAutoExposure();
    this.lightStyles.reset();
  }

  /** `env_tonemap_controller` 实体 I/O 的运行期曝光与泛光变更。 */
  applyTonemapChange(change: TonemapChange): void {
    const next = { ...this.mapTonemap };
    if (change.resetExposure) {
      this.mapTonemapCustomMin = null;
      this.mapTonemapCustomMax = null;
    } else {
      if (change.minExposure === null) {
        this.mapTonemapCustomMin = null;
      } else if (typeof change.minExposure === 'number' && Number.isFinite(change.minExposure) && change.minExposure > 0) {
        this.mapTonemapCustomMin = change.minExposure;
      }
      if (change.maxExposure === null) {
        this.mapTonemapCustomMax = null;
      } else if (typeof change.maxExposure === 'number' && Number.isFinite(change.maxExposure) && change.maxExposure > 0) {
        this.mapTonemapCustomMax = change.maxExposure;
      }
    }
    if (change.resetExposure || change.minExposure !== undefined || change.maxExposure !== undefined) {
      Object.assign(next, resolveExposureRange(this.mapTonemapCustomMin, this.mapTonemapCustomMax));
    }
    if (change.resetBloom || change.bloomScale === null) {
      next.bloomScale = DEFAULT_TONEMAP_BLOOM_SCALE;
      next.authoredBloom = false;
    } else if (typeof change.bloomScale === 'number' && Number.isFinite(change.bloomScale) && change.bloomScale >= 0) {
      next.bloomScale = change.bloomScale;
      next.authoredBloom = true;
    }
    this.mapTonemap = next;
    this.cinematicFx?.setTonemapParams(this.mapTonemap);
    const postFxOn = (globalThis as Record<string, unknown>).__vbspCinematicPostFx !== false && Boolean(this.cinematicFx?.enabled);
    setMapExposureScale(postFxOn ? 1.0 : computeDirectMapExposureScale(this.mapTonemapCustomMin, this.mapTonemapCustomMax));
  }

  /** 颜色校正状态快照（验收/调试）；无 LUT 或未载图时返回同形空状态。 */
  getColorCorrectionState(): ColorCorrectionDebugState {
    return this.cinematicFx?.getColorCorrectionState() ?? emptyColorCorrectionState();
  }

  /** 把一条源实体输入事件（`EntityEvent.kind === 'input'` 的 `detail` = `classname.InputName`）映射到图元显隐/启停。 */
  applyEntityInput(event: { classname: string; entityIndex: number; detail?: string }): boolean {
    if (event.classname === 'point_spotlight' || event.classname === 'beam_spotlight') {
      const rig = this.spotBeams?.userData.rig as SpotBeamRig | undefined;
      if (!rig) return false;
      const detail = event.detail ?? '';
      const dot = detail.lastIndexOf('.');
      const input = dot >= 0 ? detail.slice(dot + 1) : detail;
      if (input === 'LightOn' || input === 'TurnOn') return rig.setEntityVisible(event.entityIndex, true);
      if (input === 'LightOff' || input === 'TurnOff') return rig.setEntityVisible(event.entityIndex, false);
      if (input === 'Toggle') {
        const cur = rig.isEntityVisible(event.entityIndex);
        return cur === null ? false : rig.setEntityVisible(event.entityIndex, !cur);
      }
      return false;
    }
    return this.extras.applyEntityInput(event);
  }

  /** 更新实体平移偏移：同步随 parentname 挂载的 point_spotlight / light_dynamic 与动态实体实时光照采样。 */
  setEntityOffset(entityIndex: number, offset: readonly [number, number, number]): void {
    this.spotRig?.setEntityOffset(entityIndex, worldOffset(...offset));
    this.extras.setEntityOffset(entityIndex, offset);
    this.dynamicAmbient.markMoved(entityIndex, offset);
    this.dirtyDynamicEntities.add(entityIndex);
    this.nearPlane.invalidateCache();
  }

  /** 更新实体旋转角度（世界 XYZ 欧拉角，弧度）：同步随 parentname 挂载的 point_spotlight / light_dynamic。 */
  setEntityRotation(entityIndex: number, angles: readonly [number, number, number]): void {
    this.spotRig?.setEntityRotation(entityIndex, worldEulerRad(...angles));
    this.extras.setEntityRotation(entityIndex, angles);
    this.dynamicAmbient.markMoved(entityIndex);
    this.dirtyDynamicEntities.add(entityIndex);
    this.nearPlane.invalidateCache();
  }

  /** 注册运行期克隆出的动态实体组，确保矩阵更新、环境光采样与近平面缓存同步。 */
  registerDynamicEntityGroup(entityIndex: number, group: THREE.Group): void {
    group.matrixAutoUpdate = true;
    group.updateMatrixWorld(true);
    this.dynamicAmbient.registerClone(entityIndex, group);
    this.dynGroups.set(entityIndex, group);
    this.dirtyDynamicEntities.add(entityIndex);
    this.nearPlane.invalidateCache();
  }

  /** 注销运行期移除的动态实体组。 */
  unregisterDynamicEntityGroup(entityIndex: number): void {
    this.dynamicAmbient.remove(entityIndex);
    this.dynGroups.delete(entityIndex);
    this.dirtyDynamicEntities.delete(entityIndex);
    this.nearPlane.invalidateCache();
  }

  /** 释放场景扩展图元（激光束 / PCF 粒子 / 地图资产实体）及其根节点；幂等。 */
  private disposeSceneExtras(): void {
    this.extras.dispose(this.scene);
    this.glowDirty = true;
  }

  /** 物理世界就绪后重截断 `env_laser`（三端在 buildPredictionWorld / 物理注入之后调一次）。 */
  setLaserPhysicsTrace(trace: ((start: THREE.Vector3, end: THREE.Vector3) => number) | null): void {
    this.extras.setLaserPhysicsTrace(trace);
  }

  setLaserClipFractions(fractions: readonly number[]): void {
    this.extras.setLaserClipFractions(fractions);
  }

  /** 只做可见性判定（debug 的按需渲染需要在决定是否出帧前先知道有无变化）。 */
  updateVisibility(): VisibilityUpdateResult {
    const dbgVis = !!(globalThis as { __vbspDrawDebug?: { on?: boolean } }).__vbspDrawDebug?.on;
    const tVis = dbgVis ? performance.now() : 0;
    const cullAll = (globalThis as { __vbspPvsCullAll?: boolean }).__vbspPvsCullAll === true;
    // 档即开关：面板/深链改 `culling.pvs` 后下一帧生效。
    // 区域着色开启时强制关掉 PVS 剔除——否则「不可见的区域」根本不会被画出来，就看不到对照。
    this.visibility.enablePvs = this.pvsOverride ?? (!this.pvsOverlay.enabled && (cullAll || readRenderPrefs().culling.pvs));
    // PVS 开关一变，自动距离档跟着换：PVS 开 ⇒ 距离场半径 `CULL_DISTANCE_PVS_DEFAULT`（18000）；
    // PVS 关 ⇒ `maxDim × 0.25` 的纯距离档。两层同时生效时距离场先判（场外不画、也不进 PVS），
    // 面板显式「视距」始终覆盖默认值。
    if (this.pvsAutoCull !== this.visibility.enablePvs) {
      this.pvsAutoCull = this.visibility.enablePvs;
      const rp = readRenderPrefs();
      this.visibility.setCullDistance(
        this.pvsAutoCull ? CULL_DISTANCE_PVS_DEFAULT : this.maxDim * 0.25,
        this.cullConfigValue(rp.culling.distance),
      );
    }
    // PVS 是装载之后才被打开的（面板勾选、或存档里上次是关的）时补建逐三角形 cluster 表：装载期那条快路径会跳过（`enablePvs` 当时还是 false），不补建就一直停在块级并集上。
    if (this.visibility.enablePvs && !this.clusterIndexReady && this.pvs) {
      // 先补算 cluster：PVS 打开前 `collect` 没采样过，空 clusterIds 会让过滤没有候选。
      this.visibility.ensureClusters(this.pvs);
      this.clusterIndex = prepareClusterIndex(this.visibility.items, this.pvs, 2);
      this.clusterIndexReady = true;
      this.visibility.chunkIndexActive = this.clusterIndex.prepared > 0;
    }
    if (this.visibility.enablePvs && this.clusterIndex && this.clusterIndex.prepared > 0) {
      this.visibility.chunkIndexActive = true;
    }
    this.lastVisibility = this.visibility.update(this.camera, this.pvs);
    // 相机换房间才重建 index（PVS 与视角无关）：可见三角形集合一次算好，逐帧零成本。
    const camCluster = this.lastVisibility?.clusterAtCamera ?? -1;
    const camClusterValid = this.lastVisibility?.pvsClusterValid === true;
    const camInSolid = this.lastVisibility?.cameraInSolid === true;
    const competitiveFast = !this.inPrewarm && optimizeFlag('skipWaterRt') && optimizeFlag('skipBloom') && optimizeFlag('skip3dSkybox') && optimizeFlag('skipDecorEffects');
    if (competitiveFast) {
      // 极速单 Pass 路径：跳过切簇时的同步 CPU 索引重建与 GPU bufferSubData 上传，保留块级 PVS 剔除。
      if (this.pvsIndexActive) {
        restoreClusterIndex(this.visibility.items);
        this.pvsIndexActive = false;
      }
    } else if (this.visibility.enablePvs && this.clusterIndex && this.clusterIndex.prepared > 0 && this.pvs) {
      if (cullAll) {
        this.solidSeamFrames = 0;
        const tCluster = performance.now();
        const rebuilt = applyClusterIndex(this.visibility.items, this.pvs, -999);
        if (rebuilt > 0 || performance.now() - tCluster >= 0.35) this.clusterRebuiltHeavy = true;
        this.pvsIndexActive = true;
      } else if (camClusterValid && camCluster >= 0 && !camInSolid) {
        this.solidSeamFrames = 0;
        const tCluster = performance.now();
        const rebuilt = applyClusterIndex(this.visibility.items, this.pvs, camCluster);
        if (rebuilt > 0 || performance.now() - tCluster >= 0.35) this.clusterRebuiltHeavy = true;
        this.pvsIndexActive = true;
      } else if (this.pvsIndexActive) {
        if (camInSolid) {
          this.solidSeamFrames++;
          if (this.solidSeamFrames >= 2) {
            restoreClusterIndex(this.visibility.items);
            this.pvsIndexActive = false;
          }
        } else {
          restoreClusterIndex(this.visibility.items);
          this.pvsIndexActive = false;
        }
      }
    } else if (!this.visibility.enablePvs) {
      if (!this.clusterIndex || this.clusterIndex.prepared === 0) {
        this.clusterIndexReady = false;
      }
      if (this.pvsIndexActive) {
        // 关 PVS（面板/深链/区域着色）后必须把裁过的 index 还原：`applyClusterIndex` 只认相机 cluster，
        // 不会因为开关关掉就把墙补回来；不还原就是「PVS 关了、缺的那块还在」。
        restoreClusterIndex(this.visibility.items);
        this.visibility.chunkIndexActive = false;
        this.pvsIndexActive = false;
      }
    }
    this.spots.update(this.spotBeams, this.camera, this.extras.dynamicLightInputs);
    if (dbgVis) this.lastVisMs = +(performance.now() - tVis).toFixed(2);
    return this.lastVisibility;
  }

  /** PVS 区域着色开关（debug 面板用；开启期间不按 PVS/距离剔除，只上色，才能看清「不可见的区域」）。 */
  setPvsRegionOverlay(on: boolean): boolean {
    this.pvsOverlay.setEnabled(on, this.root, this.pvs);
    if (on) {
      // 暂时关掉距离剔除：否则远处块根本不画，看不到「存在但从当前簇不可见」的灰区
      this.visibility.setCullDistance(Number.POSITIVE_INFINITY, 0);
      // 立刻按当前相机算一遍，避免第一帧全是「不可见」灰
      this.pvsOverlay.update(this.root, this.pvs, this.camera.position);
    } else {
      const rp = readRenderPrefs();
      this.visibility.setCullDistance(
        rp.culling.pvs ? CULL_DISTANCE_PVS_DEFAULT : this.maxDim * 0.25,
        this.cullConfigValue(rp.culling.distance),
      );
    }
    return this.pvsOverlay.enabled;
  }

  /** 泛光诊断/调参口（debug HUD、CDP A/B 用）。 */
  get bloom(): BloomParams | null {
    return this.bloomFx?.currentParams ?? null;
  }

  /** 运行期开关/调参泛光：`null` 关闭（回到直画），对象则按参数启用并更新。关闭后再打开需要重建，故这里只改参数、不销毁实例（强度 0 = 关闭）。 */
  setBloom(params: Partial<BloomParams> | null): BloomParams | null {
    if (params === null) {
      this.bloomFx?.setParams({ strength: 0 });
      return this.bloomFx?.currentParams ?? null;
    }
    const fx = this.getOrCreateBloomFx();
    fx?.setParams(params);
    return fx?.currentParams ?? null;
  }

  /** 设置 VScript 全屏覆盖滤镜（如 `chroma` / `null`）。 */
  setScriptOverlay(material: string | null): void {
    if (!material) {
      this.screenOverlayFx?.setMaterial(null);
      return;
    }
    if (!this.screenOverlayFx) {
      this.screenOverlayFx = new ScreenOverlayFx(this.renderer);
    }
    this.screenOverlayFx.setMaterial(material);
  }

  /** 懒建泛光实例（首次 setBloom 时；上下文不支持时返回 null）。 */
  private getOrCreateBloomFx(): BloomPostFx | null {
    if (this.bloomFx) return this.bloomFx;
    try {
      this.bloomFx = new BloomPostFx(this.renderer, DEFAULT_BLOOM_PARAMS);
      this.bloomFx.setDepthProxy(this.glowDepthProxy);
      // 泛光降级点从上下文读预算/dt，不再自己读 globalThis。
      this.bloomFx.setFrameContext(this.frameCtx);
      return this.bloomFx;
    } catch (err) {
      console.warn('[render] 泛光初始化失败，回退直画：', err);
      this.bloomFx = null;
      return null;
    }
  }

  /** 安装/替换 bloom 光效层的静态深度代理（建图后一次）。实例可能还没懒建，所以先存到 session 上，等 `getOrCreateBloomFx` 时再挂过去。 */
  private applyGlowDepthProxy(
    proxy: { mesh: THREE.Object3D; vertices: number; triangles: number; cells?: number } | null,
  ): void {
    const mesh = proxy?.mesh ?? null;
    if (this.glowDepthProxy === mesh) return;
    // bloom 实例不存在时没人替我们释放被替换的代理。
    if (this.glowDepthProxy && !this.bloomFx) {
      const mats = new Set<THREE.Material>();
      this.glowDepthProxy.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (!m.isMesh) return;
        m.geometry?.dispose();
        const list = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of list) if (mat) mats.add(mat);
      });
      for (const mat of mats) mat.dispose();
    }
    this.glowDepthProxy = mesh;
    this.bloomFx?.setDepthProxy(mesh);
    if (proxy) {
      const cells = proxy.cells ?? 1;
      (globalThis as { __vbspDepthProxy?: { vertices: number; triangles: number; cells: number } }).__vbspDepthProxy = {
        vertices: proxy.vertices,
        triangles: proxy.triangles,
        cells,
      };
      console.info(
        `[${this.app}][bloom] 深度代理：${proxy.triangles.toFixed(0)} 三角 / ${proxy.vertices} 顶点（${cells} 块），预渲按视锥与光效距离剔除`,
      );
    }
  }

  /** 当前可用的泛光实例（强度 0 时返回 null ⇒ 走直画路径）。 */
  private ensureBloomFx(): BloomPostFx | null {
    // 默认参数是开启的，所以实例在首帧懒建；`setBloom({strength:0})` 之后为 null。
    const fx = this.getOrCreateBloomFx();
    if (!fx) return null;
    fx.ensureSize();
    return fx.enabled ? fx : null;
  }

  /** 懒建电影级全链路光影后处理实例。 */
  private ensureCinematicFx(): CinematicPostFx | null {
    if (!this.cinematicFx) {
      try {
        this.cinematicFx = new CinematicPostFx(this.renderer);
        this.cinematicFx.setAtmosphere(this.mapAtmosphere);
        this.cinematicFx.setTonemapParams(this.mapTonemap);
      } catch (err) {
        console.warn('[render] 电影级光影后处理初始化失败，回退直画：', err);
        this.cinematicFx = null;
        return null;
      }
    }
    return this.cinematicFx.enabled ? this.cinematicFx : null;
  }

  /** 每帧绘制：可见性 → 近平面贴墙（隔帧）→ 起源两遍法（天空相机 + 主相机）。 */
  frame(opts: RenderFrameOptions = {}): VisibilityUpdateResult | null {
    // 帧预算控制器：rAF 只有 320Hz 一档（3.125ms/帧），一帧渲染提交只要超过 3.125ms 就会被推到 6.25ms 槽 ⇒ 观感「320/160 交替」。
    const tBudget = performance.now();
    const budgetDt = this.budget.lastStart > 0 ? tBudget - this.budget.lastStart : 0;
    // 低刷屏：平滑判定 60Hz。只吃有效样本（>0 且 <500ms）；可见性切回首帧丢弃一次，
    // 否则一次切页的长间隔会把 EMA 拉高。高刷屏 EMA ≤10ms ⇒ 保持 false，节拍不变。
    if (this.emaSkipNext) {
      this.emaSkipNext = false;
    } else if (budgetDt > 0 && budgetDt < 500) {
      this.emaFrameDtMs = this.emaFrameSamples === 0 ? budgetDt : this.emaFrameDtMs * 0.9 + budgetDt * 0.1;
      this.emaFrameSamples++;
    }
    const lowRefresh =
      typeof opts.lowRefresh === 'boolean'
        ? opts.lowRefresh
        : this.emaFrameSamples >= 8 && this.emaFrameDtMs > 10;
    this.frameCtx.lowRefresh = lowRefresh;
    // 预测预算：高刷（>100Hz）开启前瞻让路；60Hz 屏帧预算 16.67ms 极宽裕，不拿 320Hz 的 2.45ms 槽阈值压低水面/泛光更新频次。
    const predOn = optimizeFlag('predictiveBudget') && !lowRefresh;
    this.frameCtx.predictiveActive = predOn;
    this.frameCtx.predSkipWaterRt = false;
    this.frameCtx.predSuppressWaterForce = false;
    this.frameCtx.predSkipBloom = false;
    this.frameCtx.lastWaterPassMs = 0;
    this.frameCtx.lastBloomPassMs = 0;
    this.budget.lastStart = tBudget;
    this.frameCtx.heavyPassUsed = this.clusterRebuiltHeavy;
    this.clusterRebuiltHeavy = false;
    // 分阶段耗时采样：默认关闭（只在每帧多几次 performance.now），排查「某一帧突然变长」
    // 时在控制台执行 `__vbspDrawDebug = { on: true }`，帧末可从 `__vbspDraws.times` 读到
    // vis/near/sort/water/sky 各段的毫秒数，用于定位「人一动就掉帧」这类长帧。
    const dbgOn = !!(globalThis as { __vbspDrawDebug?: { on?: boolean } }).__vbspDrawDebug?.on;
    const tFrame = dbgOn ? performance.now() : 0;
    // 关闭时共用 EMPTY_TIMES 与 NOOP_MARK，热路径不建对象/闭包；`times` 只在 dbgOn 分支读写。
    const times: Record<string, number> = dbgOn ? {} : EMPTY_TIMES;
    let tLast = dbgOn ? performance.now() : 0;
    const mark: (n: string) => void = dbgOn
      ? (n: string): void => {
          const now = performance.now();
          times[n] = +(now - tLast).toFixed(2);
          tLast = now;
        }
      : NOOP_MARK;
    const frameNow = performance.now();
    const ccDt = this.lastColorCorrectionFrameAt > 0
      ? Math.min(0.1, (frameNow - this.lastColorCorrectionFrameAt) / 1000)
      : 0;
    this.lastColorCorrectionFrameAt = frameNow;
    this.cinematicFx?.updateColorCorrection(ccDt);
    const cullAll = (globalThis as { __vbspPvsCullAll?: boolean }).__vbspPvsCullAll === true;
    const activePvs =
      this.visibility.enablePvs && this.pvs && this.pvs.enabled && (cullAll || this.lastVisibility?.pvsClusterValid !== false)
        ? this.pvs
        : null;
    // Source `TextureScroll` / `momentary_rot_button` / 激光 UV / 粒子：按真实时间推进。
    this.camera.updateMatrixWorld();
    const skipDecor = cullAll || optimizeFlag('skipDecorEffects');
    if (skipDecor !== this.decorHiddenByOpt) {
      this.decorHiddenByOpt = skipDecor;
      this.extras.setHidden(skipDecor);
      if (this.spotBeams) this.spotBeams.visible = !skipDecor;
    }
    const extrasAnimating = !skipDecor && this.extras.hasAny;
    this.lightStyles.update(frameNow * 0.001);
    if (this.textureScrolls.length > 0 || this.rotButtons.length > 0 || extrasAnimating) {
      const dt = this.lastFrameAt > 0 ? Math.min(0.1, (frameNow - this.lastFrameAt) / 1000) : 0;
      this.lastFrameAt = frameNow;
      // 首帧给一个固定小步长（1/64 秒），避免 dt=0 时激光/粒子不推进。
      const animDt = dt > 0 ? dt : 1 / 64;
      if (this.textureScrolls.length > 0) updateTextureScrolls(this.textureScrolls, dt);
      if (this.sineAlphaAnimations.length > 0) updateSineAlphaAnimations(this.sineAlphaAnimations, dt);
      if (this.rotButtons.length > 0) updateRotButtons(this.rotButtons, dt);
      if (!skipDecor && this.extras.hasAny) {
        const viewH = this.renderer.domElement.height / Math.max(1, this.renderer.getPixelRatio());
        if (this.skyCamera && this.skyParams) syncSkyCamera(this.skyCamera, this.camera, this.skyParams);
        this.extras.update(animDt, this.camera, activePvs, viewH);
      }
    }
    this.dynamicAmbient.update(this.pvs, frameNow);
    if (!skipDecor) {
      const spotTrace = this.extras.physicsTrace ?? (this.root ? this.fallbackSpotTrace : null);
      (this.spotBeams?.userData.rig as SpotBeamRig | undefined)?.updateOcclusion(this.camera, spotTrace, frameNow, activePvs);
    }
    // 仅刷新真正变化的动态子树（旋钮/移动 brush/未隐藏的装饰物），避免每帧遍历整棵静态 BSP 树。
    if (this.sceneMatrixFullDirty || this.inPrewarm) {
      this.scene.updateMatrixWorld();
      this.sceneMatrixFullDirty = false;
      this.dirtyDynamicEntities.clear();
    } else {
      for (let i = 0; i < this.rotButtons.length; i++) {
        this.rotButtons[i].pivot.updateMatrixWorld(true);
      }
      if (this.dirtyDynamicEntities.size > 0) {
        for (const entIdx of this.dirtyDynamicEntities) {
          const grp = this.dynGroups.get(entIdx);
          if (grp) grp.updateMatrixWorld(true);
        }
        this.dirtyDynamicEntities.clear();
      }
      if (!skipDecor) {
        this.extras.updateMatrixWorld();
        if (this.spotBeams) this.spotBeams.updateMatrixWorld(true);
      }
      // 宿主挂载的叠加层（路径记录器、回放幽灵/起终点标记等）同样需要刷新世界矩阵。
      const children = this.scene.children;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (
          !child.visible ||
          child === this.root ||
          child === this.skyGroup ||
          child === this.spotBeams ||
          this.extras.isOwnRoot(child)
        ) {
          continue;
        }
        child.updateMatrixWorld();
      }
    }
    const tMatEnd = performance.now();
    mark('mat');
    if (opts.updateVisibility !== false) {
      this.updateVisibility();
      if (this.clusterRebuiltHeavy) {
        this.frameCtx.heavyPassUsed = true;
        this.clusterRebuiltHeavy = false;
      }
      mark('vis');
    } else if (dbgOn) {
      times.vis = this.lastVisMs;
      this.lastVisMs = 0;
      tLast = performance.now();
    }
    const tVisEnd = performance.now();
    if (this.pvsOverlay.enabled) this.pvsOverlay.update(this.root, this.pvs, this.camera.position);
    const competitiveFast = !this.inPrewarm && skipDecor && optimizeFlag('skipWaterRt') && optimizeFlag('skipBloom') && optimizeFlag('skip3dSkybox');
    if (opts.updateNearPlane !== false && !competitiveFast && this.root) {
      shrinkNearPlane(
        this.nearPlane,
        this.camera,
        this.scene,
        this.camera.position.x,
        this.camera.position.y,
        this.camera.position.z,
        this.nearRoots,
      );
    }
    const tNearEnd = performance.now();
    mark('near');
    const sorterPvs =
      this.visibility.enablePvs && this.pvs && this.pvs.enabled && (cullAll || this.lastVisibility?.pvsClusterValid !== false)
        ? this.pvs
        : null;
    this.sorter.update(this.camera, sorterPvs, cullAll ? -999 : (this.lastVisibility?.clusterAtCamera ?? -1));
    const tSortEnd = performance.now();
    mark('sort');
    // 预测预算：开画前先算水面这笔账 —— 已花时间（tBudget 到此处）+ 主通道 EMA ×
    // 前瞻负载比 + 天空 EMA，预计超槽 / 高速弯中让路时就复用上一帧 RT。
    if (predOn) {
      this.camera.getWorldDirection(this.predCamDir);
      this.predictive.beginFrame(
        this.camera.position,
        this.predCamDir,
        performance.now(),
        this.pvs,
        this.lastVisibility?.clusterAtCamera ?? -1,
        this.clusterLoadTable,
      );
      const waterDecision = this.predictive.evaluateBeforeWater(performance.now() - tBudget);
      this.frameCtx.predSkipWaterRt = waterDecision.skipWaterRt;
      this.frameCtx.predSuppressWaterForce = waterDecision.suppressForce;
    }
    // 水面折射/深度 RT：必须在主渲染前的干净上下文渲染。不能嵌套在水面 onBeforeRender 里：
    // 嵌套 render 会被外层半途状态污染且随视角变化。
    if (!optimizeFlag('skipWaterRt')) advanceRefractAnimation();
    renderWaterFramePasses(this.renderer, this.scene, this.camera, this.frameCtx);
    const tWaterEnd = performance.now();
    mark('water');
    const chromaActive = Boolean(this.screenOverlayFx?.active);
    // skipBloom 只关闭附加光效 pass，不关闭曝光与色调映射：否则 competitive 会退回
    // 没有 AgX 肩部保护的直画路径，亮部直接硬裁白。
    // 后处理全关时同步直画曝光倍率，不回退到旧 BloomPostFx。
    const cinematicFx = this.ensureCinematicFx();
    setMapExposureScale(cinematicFx ? 1.0 : computeDirectMapExposureScale(this.mapTonemapCustomMin, this.mapTonemapCustomMax));
    cinematicFx?.setLightweight(optimizeFlag('skipBloom'));
    const overlayFx = !cinematicFx && chromaActive ? this.screenOverlayFx : null;
    const prevOutTarget = cinematicFx || overlayFx ? this.renderer.getRenderTarget() : null;
    const sceneRt = cinematicFx ? cinematicFx.beginScenePass() : overlayFx ? overlayFx.beginScenePass() : null;
    this.skyFog = renderSkyPass({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      skyCamera: this.skyCamera,
      skyGroup: cullAll ? null : this.skyGroup,
      skyParams: this.skyParams,
      skyFog: this.skyFog,
    });
    const passTiming = predOn ? lastSkyPassTiming() : null;
    // 当电影级全链路 HDR 后处理启用或全局后处理关闭时，不走旧 GLOW_LAYER 泛光。
    const postFxDisabled = (globalThis as Record<string, unknown>).__vbspCinematicPostFx === false;
    const bloom = optimizeFlag('skipBloom') || cinematicFx || postFxDisabled ? null : this.ensureBloomFx();
    if (bloom) {
      // 粒子/激光由各端在装配之后挂进 scene（晚于载图），仅在场景结构变更时重扫。
      if (this.glowDirty || this.scene.children.length !== this.glowSceneChildCount) {
        this.glowDirty = false;
        this.glowSceneChildCount = this.scene.children.length;
        this.glowMeshes.length = 0;
        const marked = markGlowMeshes(this.scene, this.glowMeshes);
        if (marked !== this.glowMarked) {
          this.glowMarked = marked;
          (globalThis as { __vbspGlowMarked?: number }).__vbspGlowMarked = marked;
          console.info(`[${this.app}][bloom] 加色光效 mesh：${marked} 个`);
        }
      }
      if (predOn) {
        this.frameCtx.predSkipBloom = this.predictive.evaluateBeforeBloom(performance.now() - tBudget).skipBloom;
      }
      bloom.renderGlow(this.scene, this.camera, this.glowMeshes, activePvs?.visibleRow?.() ?? null);
      bloom.overlay(sceneRt);
    }
    if (cinematicFx && sceneRt) {
      cinematicFx.present(this.camera, chromaActive, prevOutTarget);
    } else if (overlayFx) {
      overlayFx.present(prevOutTarget);
    }
    // 预测预算：帧末回填四个通道的记录耗时（没跑的通道是 0，不参与 EMA）。
    // bloom 为 null 时也要回填 —— main/sky 已经有值。
    if (predOn && passTiming) {
      this.predictive.recordFrame(
        passTiming.mainMs,
        passTiming.skyMs,
        this.frameCtx.lastWaterPassMs,
        this.frameCtx.lastBloomPassMs,
      );
    }
    mark('sky');
    if (dbgOn) {
      recordFrameDebugTimings(this.renderer, tFrame, times);
    }
    const frameCpuMs = performance.now() - tBudget;
    // 供水面 RT 的「按预算跳过」判断用：上一帧的整帧 CPU 成本与 rAF 帧间隔（都来自更早的帧）。
    const gLast = globalThis as { __vbspLastFrameMs?: number };
    gLast.__vbspLastFrameMs = frameCpuMs;
    // dt 与等级走上下文（updateFrameBudget 的 write 更新 `frameCtx.budgetLevel`），
    // 帧末再镜像兼容全局键 + `__vbspDebug` 供外部诊断（只写）。
    this.frameCtx.lastFrameDtMs = lowRefresh ? 0 : budgetDt;
    this.budget.update(frameCpuMs, budgetDt, this.frameCtx, lowRefresh);
    mirrorFrameContext(this.frameCtx);
    if (!this.inPrewarm && budgetDt > 0 && budgetDt < 500 && (budgetDt > (lowRefresh ? 22 : 5.5) || frameCpuMs > 8)) {
      this.spikes.record(
        tBudget,
        budgetDt,
        frameCpuMs,
        tMatEnd,
        tVisEnd,
        tNearEnd,
        tSortEnd,
        tWaterEnd,
        performance.now(),
        this.renderer.info.render.calls,
        this.renderer.info.render.triangles,
        lowRefresh,
      );
    }
    return this.lastVisibility;
  }

  /** 端特有动画/叠加层用：重画一帧但不重复可见性/近平面（只做天空+主世界 draw）。 */
  redraw(): void {
    this.frame({ updateVisibility: false, updateNearPlane: false });
  }

  /** 画布尺寸变化：renderer 尺寸 + 相机宽高比（高为 0 按 1 处理）。 */
  resize(width: number, height: number, dpr?: number): void {
    const rawDpr = dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio : undefined);
    if (typeof rawDpr === 'number' && Number.isFinite(rawDpr) && rawDpr > 0) {
      this.renderer.setPixelRatio(Math.min(rawDpr, 2));
    }
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(height, 1);
    this.camera.updateProjectionMatrix();
  }

  /** 存档/面板给的「视距」有效值：0、非有限值、或超过地图对角线（`maxDim`）都按「自动档」处理。 */
  cullConfigValue(dist: number): number {
    return Number.isFinite(dist) && dist > 0 && dist <= this.maxDim ? dist : 0;
  }

  /** 面板/配置改剔除距离（0 = 自动：PVS 开时为 `CULL_DISTANCE_PVS_DEFAULT`（18000）的距离场， PVS 关时为 `maxDim×0.25`）；返回生效值。 */
  setCullDistance(dist: number): number {
    const auto = this.visibility.enablePvs ? CULL_DISTANCE_PVS_DEFAULT : this.maxDim * 0.25;
    this.visibility.autoCullDistance = auto;
    return this.visibility.setCullDistance(auto, this.cullConfigValue(dist));
  }

  /** 面板/配置改 FOV（度）：写相机并刷新投影矩阵。 */
  setFov(fov: number): void {
    if (!Number.isFinite(fov) || fov <= 0) return;
    this.camera.fov = fov;
    this.camera.updateProjectionMatrix();
  }

  /** 切换光照模式（共享 uniform；三端同一入口）。 */
  setLightingMode(mode: LightingMode): void {
    if (getLightingMode() === mode) return;
    setLightingModeInShader(mode);
    console.info(`[${this.app}][lighting] 光照模式 → ${mode}（运行期 uniform 切换，未重建场景）`);
  }

  /** 读当前光照模式。 */
  getLightingMode(): LightingMode {
    return getLightingMode();
  }

  /** 调试面板「vhv 线性（去伽马）」：决定 prop 逐顶点烘焙项是否先 `pow(2.2)`。只改共享 uniform，下一次绘制即生效（不重编译材质）。 */
  setVhvLinear(on: boolean): void {
    if (getVhvLinear() === on) return;
    setVhvLinearInShader(on);
    console.info(`[${this.app}][lighting] vhv 伽马处理 → ${on ? 'gamma-space（直接乘）' : 'linear（pow 2.2）'}`);
  }

  /** 读 vhv 伽马处理。 */
  getVhvLinear(): boolean {
    return getVhvLinear();
  }

  /** 贴图画质切换（manifest 缺失时返回 null）；算法本体在 `texture-quality.ts`。 */
  async applyTextureQuality(quality: 'original' | 'mini'): Promise<TextureQualityResult | null> {
    this.quality = quality;
    if (!this.mosaicManifest || !this.root || !this.mosaic) return null;
    return applySceneTextureQuality({
      mainRoot: this.root,
      skyRoot: this.skyGroup,
      manifest: this.mosaicManifest,
      quality,
      origImages: this.origTextureImages,
      deps: this.mosaic,
    });
  }

  /** 当前画质档（探针/诊断）。 */
  get textureQuality(): 'original' | 'mini' {
    return this.quality;
  }

  /** 诊断：主根（PVS 作用域）之外的可见 mesh 数 / 最远距离 / 前几个名字。 */
  sceneOutsideRootStats(): { meshes: number; maxDist: number; sample: string[] } {
    return { meshes: 0, maxDist: 0, sample: [] };
  }

  /** 诊断集合的只读现场。 */
  private diagHost(): ChunkDiagnosticsHost {
    return { camera: this.camera, root: this.root, pvs: this.pvs, visibility: this.visibility };
  }

  /** 诊断：逐块审计（谁在画、离多远、有几个 cluster、PVS 怎么判的）。 */
  chunkAudit(limit = 40): {
    cull: number;
    total: number;
    drawn: number;
    noCluster: number;
    pvsActive: boolean;
    far: Array<{ name: string; d: number; r: number; boxD: number | null; clusters: number; pvsVisible: boolean | null; visible: boolean; tris: number }>;
    nearCulled: Array<{ idx: number; name: string; d: number; r: number; clusters: number; pvsVisible: boolean | null; tris: number }>;
  } {
    return auditChunks(this.diagHost(), limit);
  }

  /** 诊断：块级并集到底放进来多少「来自不可见 cluster」的三角形。 */
  chunkLeak(limit = 20): {
    pvsActive: boolean;
    sampled: number;
    leaked: number;
    farLeaked: number;
    chunks: Array<{ name: string; tris: number; sampled: number; leaked: number; farLeaked: number; clusters: number }>;
  } {
    return leakChunks(this.diagHost(), limit);
  }

  /** 诊断：几何真值——从相机朝该块的最近顶点射一条线，看第一个挡住它的是谁。 `sameChunk: true` 就说明「这块肉眼可见却被剔了」＝PVS 判错（先用它区分 PVS 误剔与单纯背对相机）。 */
  rayCheck(idx: number): { name: string; chunkVisible: boolean; sameChunk: boolean; hitName: string; hitDist: number; targetDist: number } | null {
    return rayCheckChunk(this.diagHost(), idx);
  }

  /** 诊断：视锥网格射线审计——「眼前这一片，第一眼看到的东西里有多少是被剔掉的块」。这是 PVS 误剔的像素级真值：`culledFirst` 就是「本该画却没了」的采样点，比看截图快，也不需要知道相机朝向。 */
  frustumAudit(sx = 40, sy = 24): { rays: number; hits: number; culledFirst: number; samples: Array<{ name: string; d: number; clusters: number; pvsVisible: boolean | null }> } {
    return auditFrustum(this.diagHost(), sx, sy);
  }

  /** 诊断：PVS 判定链路的现场快照——相机在哪个 leaf/cluster、可见集多大、最近 N 个块的 cluster 集合里是否含相机 cluster（不含才是「看不见自己所在房间」的真因）。 */
  pvsInfo(limit = 8): {
    camera: number[];
    clusterAtCamera: number;
    current: number;
    visible: number;
    total: number;
    selfVisible: boolean | null;
    nearest: Array<{ name: string; d: number; clusters: number[]; hasCamera: boolean; visible: boolean }>;
  } | null {
    return pvsSnapshot(this.diagHost(), limit);
  }

  /** 诊断：屏幕某点（NDC）射线打中的第一个块，及其 cluster / 可见性——「眼前这面墙到底被谁剔了」。 */
  pickAt(ndcX = 0, ndcY = 0): { idx: number; name: string; d: number; clusters: number[]; cameraCluster: number; hasCamera: boolean; pvsVisible: boolean | null; visible: boolean; mat: string; matTransparent: boolean; matMap: string; matWater: boolean; srcMesh: string; srcFace: number | null; srcTri: number } | null {
    return pickChunkAt(this.diagHost(), ndcX, ndcY);
  }

  /** 第一人称武器用：从当前相机沿视线查询主根上可见、实心的世界表面。 */
  raycastView(maxDistance = 4096): ViewHit | null {
    if (!this.root || !this.camera) return null;
    this.viewRayDir.set(0, 0, -1).applyQuaternion(this.camera.quaternion).normalize();
    this.viewRaycaster.set(this.camera.position, this.viewRayDir);
    this.viewRaycaster.near = 0;
    this.viewRaycaster.far = maxDistance;
    const hits = this.viewRaycaster.intersectObject(this.root, true);
    for (const hit of hits) {
      if (!isVisibleInHierarchy(hit.object) || isNonSolidSurface(hit)) continue;
      let normal: [number, number, number] | null = null;
      if (hit.face) {
        const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
        normal = [n.x, n.y, n.z];
      }
      return { distance: hit.distance, point: [hit.point.x, hit.point.y, hit.point.z], normal };
    }
    return null;
  }

  /** 诊断：某个块（按索引）的 cluster 采样明细——每个顶点落到哪个 cluster、多少落进固体、以及离相机最近的顶点们分别落在哪个 cluster。 */
  chunkClusterDetail(idx: number, nearHU = 600): {
    name: string;
    tris: number;
    verts: number;
    solid: number;
    clusters: Array<{ c: number; n: number }>;
    nearVerts: Array<{ d: number; c: number }>;
    center: [number, number, number];
    radius: number;
    matrixBaked: boolean;
  } | null {
    return chunkClusterSample(this.diagHost(), idx, nearHU);
  }

  /** 诊断：按名字查块级可见性（「这个模型到底是被剔了还是没画」）。 */
  probeChunk(name: string): { name: string; found: number; d: number; r: number; clusters: number; pvsVisible: boolean | null; visible: boolean; tris: number; collider: boolean } | null {
    return probeChunkByName(this.diagHost(), name);
  }

  /** 诊断：主根内「当前被绘制」的块按距离分桶（判断 PVS 是否把很远的东西也留着）。 */
  drawnChunkStats(): { drawn: number; buckets: Record<string, number>; far: string[] } {
    return drawnChunkStats(this.diagHost());
  }

  /** 可见性统计（形状与 debug 的 `LodStats` 兼容）。 */
  stats(): RenderSessionStats {
    const r = this.lastVisibility;
    return {
      visible: r?.visible ?? this.visibility.items.length,
      total: this.visibility.items.length,
      near: r?.visible ?? this.visibility.items.length,
      far: r?.culledByDistance ?? 0,
      pvsHidden: r?.culledByPvs ?? 0,
      cullDistance: this.visibility.cullDistance,
      diagonal: this.diagonal,
      maxCull: this.maxCull,
      rev: RENDER_REV,
      reasons: r?.reasons ?? { pvs: 0, distance: 0 },
    };
  }

  /** PVS 统计（`currentCluster` / `visibleCount` / `totalClusters`）；无 PVS 时全 0/-1。 */
  pvsStats(): { currentCluster: number; visibleCount: number; totalClusters: number } {
    const s = this.pvs?.getStats();
    return {
      currentCluster: s?.currentCluster ?? -1,
      visibleCount: s?.visibleCount ?? 0,
      totalClusters: s?.totalClusters ?? 0,
    };
  }

  /** 页面卸载：释放当前图 + renderer。 */
  dispose(): void {
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    const g = globalThis as { __vbspColorCorrectionState?: () => ColorCorrectionDebugState };
    if (g.__vbspColorCorrectionState === this.colorCorrectionStateGetter) delete g.__vbspColorCorrectionState;
    this.disposeScene();
    this.bloomFx?.dispose();
    this.bloomFx = null;
    this.cinematicFx?.dispose();
    this.cinematicFx = null;
    this.screenOverlayFx?.dispose();
    this.screenOverlayFx = null;
    this.renderer.dispose();
  }

  /** 主模型分块合并：三端唯一入口，返回新的合并根。 */
  private async mergeMain(root: THREE.Scene): Promise<THREE.Object3D> {
    // 合并流水线搬到 `merge-main.ts`（顺序即契约，详见该文件头）。
    const res = await mergeMainRoots(root, {
      dynamicEntityIndices: this.pendingDynamicEntityIndices,
      app: this.app,
    });
    // 开关关闭时 `dynGroups` 为 null：保持会话里原有的表。
    if (res.dynGroups) this.dynGroups = res.dynGroups;
    return res.root;
  }

  /** 判某个 mesh 是否落在指定 BSP cluster（包围盒中心 + 6 个 ±r 轴点；全仓唯一实现）。 */
  private meshInCluster(mesh: THREE.Mesh, cluster: number): boolean {
    if ((mesh.userData as { __vbspSkyInstanced?: boolean }).__vbspSkyInstanced === true) return true;
    if ((mesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh) return false;
    if (!this.pvs) return false;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox;
    if (!box) return false;
    const center = box.getCenter(new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
    if (this.pvs.getClusterAt(center) === cluster) return true;
    const size = box.getSize(new THREE.Vector3());
    const r = Math.max(1, Math.max(size.x, size.y, size.z) * 0.25);
    for (const axis of ['x', 'y', 'z'] as const) {
      for (const sign of [1, -1]) {
        const probe = center.clone();
        probe[axis] += sign * r;
        if (this.pvs.getClusterAt(probe) === cluster) return true;
      }
    }
    return false;
  }
}
