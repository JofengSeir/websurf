/**
 * apps/debug 的主线程装配入口。
 * 依次完成：取得全部 DOM 句柄 → 建共享缓冲（SAB）→ 起物理 Worker → 装配渲染物理
 * （主线程自己在 WASM 里跑一份物理并驱动渲染）→ 绑定键盘/鼠标与参数面板 → 注册文件加载入口。
 * 与 Worker 的分工：Worker 只算权威帧并回传快照/事件，主线程负责渲染、面板、HUD 与输入采集。
 */

import { InputBridge } from './input/input-bridge.js';
import { KeyboardInput } from './input/keyboard.js';
import { shouldConfirmClose } from '../../../src/ts-shared/dom/close-guard.js';
import { createLoadingOverlay } from '../../../src/ts-shared/dom/loading-overlay.js';
import { offerFullscreenAfterLoad, requestAppFullscreen } from '../../../src/ts-shared/dom/fullscreen.js';
import { ChatOverlay } from '../../../src/ts-shared/dom/chat-overlay.js';
import { MouseBuffer } from '../../../src/ts-shared/input/mouse-buffer.js';
import { PointerLockController } from '../../../src/ts-shared/input/pointer-lock.js';
import {
	InputPlayer,
	InputRecorder,
	INPUT_REPLAY_SCHEMA,
} from './input/input-recorder.js';
import type { InputReplayMeta } from './input/input-recorder.js';
import { createConfig, applyConfigPatch } from './config.js';
import { PHYSICS_PARAM_DEFAULTS } from '../../../src/ts-shared/phys/param-defaults.js';
import { loadDefaultTexturePack } from './default-pack.js';
import { ensureMainWasm, mainWasmUrl } from './main-wasm.js';
// 主线程侧的 WASM 入口：BSP 解析与 MTZ 解压（与 Worker 各自的 wasm 模块实例）
import { BspProcessor, decode_vtf_to_png, decompress_mtz } from '../pkg/websurf_wasm.js';
import type { RuntimeConfig } from './config.js';
import type {
	SceneDataMessage,
	PhysicsSnapshotMessage,
	PhysicsEventMessage,
	PlaneInfo,
} from './worker/worker-types.js';
import { keysToMask, KEY_MASK } from '../../../src/ts-shared/auth/shared-state.js';
import { createAppRuntime, type AppHooks } from '../../../src/ts-shared/app/app-runtime.js';
import { createConfigSync, type ConfigSync } from '../../../src/ts-shared/app/config-sync.js';
import { COMPUTE_CAP_DEFAULT, formatComputeHudText } from '../../../src/ts-shared/app/compute-cap.js';
import type { SharedState } from '../../../src/ts-shared/auth/shared-state.js';
import { layerMouseDelta, qeEquivalentDx } from '../../../src/ts-shared/input/input-layer.js';
import { buildWorldBundle } from '../../../src/ts-shared/phys/world-builder.js'; import { loadBspInWorker } from '../../../src/ts-shared/app/bsp-worker-client.js'; import { buildSkyboxCubeTexture, collectSkyboxFaces, type SkyboxProcessorLike } from '../../../src/renderer-shared/environment/skybox.js'; import { fogParamsFromEntities } from '../../../src/renderer-shared/environment/fog-controller.js'; import { skyCameraFromEntities } from '../../../src/renderer-shared/environment/miniature-sky.js'; import { readRenderPrefs, writeRenderPrefs, applyRenderPrefs, applyRenderDebugSwitches, defaultRenderPrefs, readPrefsPath as readPrefsField, prefsPathPatch } from '../../../src/renderer-shared/config/render-prefs.js'; import { buildRenderPanel, type RenderPanelApi } from '../../../src/renderer-shared/config/render-panel-ui.js';
// 「优化处理」运行时开关：面板勾选 → config.optimize → setOptimizeFlags()（定义见共享模块头注释）
import { OPTIMIZE_PRESETS, matchOptimizePreset, setOptimizeFlags } from '../../../src/renderer-shared/config/optimize-flags.js';
import type { WorldMetadata } from '../../../src/ts-shared/phys/world-builder.js';
import { RendererMain, type CullStatsLike, type RenderPhysEvent } from './renderer/renderer-main.js';
import { RENDER_REV } from '../../../src/renderer-shared/scene/render-session.js';
// 可选增强插件宿主（默认全关；见 src/ts-shared/enhance/ 与本文件 main() 的装配点）
import { EnhanceHost } from './enhance/enhance-host.js';
import { formatTime, GameState } from './game-state.js';
// 物理控制面板：参数定义表（主线程渲染用，不含物理实现依赖）
import { PARAM_DEFS, PARAM_NAMES, type ParamSource } from './physics/param-defs.js';
// 面板参数名 → Rust set_params snake_case（physics-params.ts 导出）
import { PARAM_TO_RUST } from './physics/physics-params.js';
// 物理参数持久化（D4）：主线程 localStorage 读写；Worker 没有 localStorage，故不在 physics-params.ts 内做
import {
	loadPhysicsParamPrefs,
	savePhysicsParamPrefs,
	clearPhysicsParamPrefs,
	type PhysicsParamOverrides,
} from '../../../src/ts-shared/phys/param-prefs.js';
// 自定义传送点：localStorage 数据层
import {
	loadCustomTeleports,
	addCustomTeleport,
	removeCustomTeleport,
	clearCustomTeleports,
} from './world/custom-teleports.js';
import type { CustomTeleport } from './world/custom-teleports.js';
// 物理参数映射（渲染物理 + 输入录制 meta 共用同一份实现）
import { buildDebugPredictionParams } from './physics/prediction-params.js';
import { installDeployFreshness } from '../../../src/ts-shared/app/deploy-freshness.js';

// 部署新鲜度自检：线上页面检测到新部署时提示并默认强制刷新；本地占位符下自动 no-op。
installDeployFreshness();

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------

const config: RuntimeConfig = createConfig();

/** config-sync（P5）：启动偏好段（与旧 sendPrefsToWorker 一致：5 段，无 renderer 副作用）。 */
const CONFIG_PREFS_SECTIONS: ReadonlyArray<keyof RuntimeConfig> = ['input', 'hud', 'debug', 'lod', 'player'];
/** config-sync（P5）：载图后全量段（与旧 syncFullConfig 一致：7 段，逐段 send + renderer 副作用）。 */
const CONFIG_FULL_SECTIONS: ReadonlyArray<keyof RuntimeConfig> = [
	'physics',
	'player',
	'lod',
	'lighting',
	'input',
	'hud',
	'debug',
];

const dom = {
	canvas: document.getElementById('preview') as HTMLCanvasElement | null,
	fileInput: document.getElementById('bspFile') as HTMLInputElement | null,
	statusEl: document.getElementById('status') as HTMLElement | null,
	metadataEl: document.getElementById('metadata') as HTMLElement | null,
	statsEl: document.getElementById('stats') as HTMLElement | null,
	cullStatsEl: document.getElementById('cullStats') as HTMLElement | null,
	gameStatsEl: document.getElementById('gameStats') as HTMLElement | null,
	hudEl: document.getElementById('hud') as HTMLElement | null,
	crosshairEl: document.getElementById('crosshair') as HTMLElement | null,
	hudVisibleChk: document.getElementById('hudVisible') as HTMLInputElement | null,
	showCrosshairChk: document.getElementById('showCrosshair') as HTMLInputElement | null,
	// 准星风格化
	chColor: document.getElementById('chColor') as HTMLInputElement | null,
	chSizeRange: document.getElementById('chSize') as HTMLInputElement | null,
	chSizeNum: document.getElementById('chSizeNum') as HTMLInputElement | null,
	chThicknessRange: document.getElementById('chThickness') as HTMLInputElement | null,
	chThicknessNum: document.getElementById('chThicknessNum') as HTMLInputElement | null,
	chGapRange: document.getElementById('chGap') as HTMLInputElement | null,
	chGapNum: document.getElementById('chGapNum') as HTMLInputElement | null,
	chOutlineChk: document.getElementById('chOutline') as HTMLInputElement | null,
	chDotChk: document.getElementById('chDot') as HTMLInputElement | null,
	physicsModeSelect: document.getElementById('physicsMode') as HTMLSelectElement | null,
	colliderSourceSelect: document.getElementById('colliderSource') as HTMLSelectElement | null,
	mouseSensRange: document.getElementById('mouseSens') as HTMLInputElement | null,
	mouseSensNum: document.getElementById('mouseSensNum') as HTMLInputElement | null,
	yawBindSpeedRange: document.getElementById('yawBindSpeed') as HTMLInputElement | null,
	yawBindSpeedNum: document.getElementById('yawBindSpeedNum') as HTMLInputElement | null,
	pitchLimitRange: document.getElementById('pitchLimit') as HTMLInputElement | null,
	pitchLimitNum: document.getElementById('pitchLimitNum') as HTMLInputElement | null,
	cullDistRange: document.getElementById('cullDistance') as HTMLInputElement | null,
	cullDistNum: document.getElementById('cullDistanceNum') as HTMLInputElement | null,
	respawnBtn: document.getElementById('respawnBtn') as HTMLButtonElement | null,
	spawnSelect: document.getElementById('spawnSelect') as HTMLSelectElement | null,
	// 纹理画质（显示设置面板）
	textureQualityRadios: document.querySelectorAll('input[name="textureQuality"]') as NodeListOf<HTMLInputElement>,
	// 光照模式（预烘焙 / 纯纹理：预烘焙纹理多、进图更卡；纯纹理最快但无明暗）
	lightingModeRadios: document.querySelectorAll('input[name="lightingMode"]') as NodeListOf<HTMLInputElement>,
	// vhv 逐顶点烘焙项的伽马处理（运行期 uniform 切换，见 renderer-main.setVhvLinear）
	vhvLinearChk: document.getElementById('vhvLinearChk') as HTMLInputElement | null,
	// 缺失材质纹理确认弹窗
	missingTexturesModal: document.getElementById('missingTexturesModal') as HTMLElement | null,
	missingTexturesSummary: document.getElementById('missingTexturesSummary') as HTMLElement | null,
	missingTexturesList: document.getElementById('missingTexturesList') as HTMLElement | null,
	missingTexturesOk: document.getElementById('missingTexturesOk') as HTMLButtonElement | null,
	// 物理路径记录（渲染物理线 + tick 物理线）
	pathToggleBtn: document.getElementById('pathToggleBtn') as HTMLButtonElement | null,
	pathClearBtn: document.getElementById('pathClearBtn') as HTMLButtonElement | null,
	pathExportJsonBtn: document.getElementById('pathExportJsonBtn') as HTMLButtonElement | null,
	pathExportCsvBtn: document.getElementById('pathExportCsvBtn') as HTMLButtonElement | null,
	pathRenderVisibleChk: document.getElementById('pathRenderVisibleChk') as HTMLInputElement | null,
	pathTickVisibleChk: document.getElementById('pathTickVisibleChk') as HTMLInputElement | null,
	pathDeviVisibleChk: document.getElementById('pathDeviVisibleChk') as HTMLInputElement | null,
	pathDotsVisibleChk: document.getElementById('pathDotsVisibleChk') as HTMLInputElement | null,
	pathGhostVisibleChk: document.getElementById('pathGhostVisibleChk') as HTMLInputElement | null,
	pathGhostPlayBtn: document.getElementById('pathGhostPlayBtn') as HTMLButtonElement | null,
	pathGhostTimeEl: document.getElementById('pathGhostTime') as HTMLElement | null,
	pathGhostScrub: document.getElementById('pathGhostScrub') as HTMLInputElement | null,
	pathCountsEl: document.getElementById('pathCounts') as HTMLElement | null,
	// 飞行轨迹（noclip 复播）：录相机位姿，导出 JSON 后可原样重放
	flightRecBtn: document.getElementById('flightRecBtn') as HTMLButtonElement | null,
	flightPlayBtn: document.getElementById('flightPlayBtn') as HTMLButtonElement | null,
	flightStopBtn: document.getElementById('flightStopBtn') as HTMLButtonElement | null,
	flightClearBtn: document.getElementById('flightClearBtn') as HTMLButtonElement | null,
	flightExportBtn: document.getElementById('flightExportBtn') as HTMLButtonElement | null,
	flightImportBtn: document.getElementById('flightImportBtn') as HTMLButtonElement | null,
	flightImportInput: document.getElementById('flightImportInput') as HTMLInputElement | null,
	flightSpeedSel: document.getElementById('flightSpeed') as HTMLSelectElement | null,
	flightLoopChk: document.getElementById('flightLoopChk') as HTMLInputElement | null,
	flightVisualVisibleChk: document.getElementById('flightVisualVisibleChk') as HTMLInputElement | null,
	flightPreviewTimeEl: document.getElementById('flightPreviewTime') as HTMLElement | null,
	flightPreviewScrub: document.getElementById('flightPreviewScrub') as HTMLInputElement | null,
	flightStatusEl: document.getElementById('flightStatus') as HTMLElement | null,
	// 显示设置（显示设置面板）
	showSolidsChk: document.getElementById('showSolids') as HTMLInputElement | null,
	showBevelChk: document.getElementById('showBevel') as HTMLInputElement | null,
	showPhyBevelChk: document.getElementById('showPhyBevel') as HTMLInputElement | null,
	brushViewDistanceRange: document.getElementById('brushViewDistance') as HTMLInputElement | null,
	brushViewDistanceNum: document.getElementById('brushViewDistanceNum') as HTMLInputElement | null,
	showTriggersChk: document.getElementById('showTriggers') as HTMLInputElement | null,
	showPushTriggersChk: document.getElementById('showPushTriggers') as HTMLInputElement | null,
	showOtherTriggersChk: document.getElementById('showOtherTriggers') as HTMLInputElement | null,
	triggerViewDistanceRange: document.getElementById('triggerViewDistance') as HTMLInputElement | null,
	triggerViewDistanceNum: document.getElementById('triggerViewDistanceNum') as HTMLInputElement | null,
	showPhyChk: document.getElementById('showPhy') as HTMLInputElement | null,
	phyViewDistanceRange: document.getElementById('phyViewDistance') as HTMLInputElement | null,
	phyViewDistanceNum: document.getElementById('phyViewDistanceNum') as HTMLInputElement | null,
	showVisChk: document.getElementById('showVis') as HTMLInputElement | null,
	pvsRegionsChk: document.getElementById('showPvsRegions') as HTMLInputElement | null,
	visViewDistanceRange: document.getElementById('visViewDistance') as HTMLInputElement | null,
	visViewDistanceNum: document.getElementById('visViewDistanceNum') as HTMLInputElement | null,
	showPlaneInfoChk: document.getElementById('showPlaneInfo') as HTMLInputElement | null,
	planeInfoEl: document.getElementById('planeInfo') as HTMLElement | null,
	// 「优化处理」三个默认关的帧预算兜底开关（勾选 → config.optimize → setOptimizeFlags；
	// 共享层 water.ts / post-fx.ts 每帧读 optimizeFlag()，见 src/renderer-shared/config/optimize-flags.ts）
	optWaterRtReuseChk: document.getElementById('optWaterRtReuse') as HTMLInputElement | null,
	optBloomDirectChk: document.getElementById('optBloomDirect') as HTMLInputElement | null,
	optMirrorLowResChk: document.getElementById('optMirrorLowRes') as HTMLInputElement | null,
	optSkipWaterRtChk: document.getElementById('optSkipWaterRt') as HTMLInputElement | null,
	optSkipBloomChk: document.getElementById('optSkipBloom') as HTMLInputElement | null,
	optSkip3dSkyboxChk: document.getElementById('optSkip3dSkybox') as HTMLInputElement | null,
	optSkipDecorEffectsChk: document.getElementById('optSkipDecorEffects') as HTMLInputElement | null,
	optPredictiveBudgetChk: document.getElementById('optPredictiveBudget') as HTMLInputElement | null,
	// 「增强插件（实验）」区：默认全关；勾选 → EnhanceHost.setEnabled → 动态 import 插件
	enhRuntimeTeleportChk: document.getElementById('enhRuntimeTeleport') as HTMLInputElement | null,
	enhBrushVisibilityChk: document.getElementById('enhBrushVisibility') as HTMLInputElement | null,
	enhPropAppearanceChk: document.getElementById('enhPropAppearance') as HTMLInputElement | null,
	enhDamageHealthChk: document.getElementById('enhDamageHealth') as HTMLInputElement | null,
	enhFadeScreenChk: document.getElementById('enhFadeScreen') as HTMLInputElement | null,
	enhanceStatusLine: document.getElementById('enhanceStatusLine') as HTMLElement | null,
	enhBrushVisibilityStatus: document.getElementById('enhBrushVisibilityStatus') as HTMLElement | null,
	enhPropAppearanceStatus: document.getElementById('enhPropAppearanceStatus') as HTMLElement | null,
	enhDamageHealthStatus: document.getElementById('enhDamageHealthStatus') as HTMLElement | null,
	enhFadeScreenStatus: document.getElementById('enhFadeScreenStatus') as HTMLElement | null,
	// 贴墙近平面自适应：两张滑块分别写 rendererMain.setNearParams 的探测距离与收缩系数
	nearProbeDistRange: document.getElementById('nearProbeDist') as HTMLInputElement | null,
	nearProbeDistNum: document.getElementById('nearProbeDistNum') as HTMLInputElement | null,
	nearRatioRange: document.getElementById('nearRatio') as HTMLInputElement | null,
	nearRatioNum: document.getElementById('nearRatioNum') as HTMLInputElement | null,
	// 物理控制面板（碰撞箱体型控件 + 参数表容器 + 全部复位按钮）
	hullScale: document.getElementById('hullScale') as HTMLInputElement | null,
	hullScaleNum: document.getElementById('hullScaleNum') as HTMLInputElement | null,
	hullHalfWidth: document.getElementById('hullHalfWidth') as HTMLInputElement | null,
	hullHalfWidthNum: document.getElementById('hullHalfWidthNum') as HTMLInputElement | null,
	hullStandHeight: document.getElementById('hullStandHeight') as HTMLInputElement | null,
	hullStandHeightNum: document.getElementById('hullStandHeightNum') as HTMLInputElement | null,
	hullDuckHeight: document.getElementById('hullDuckHeight') as HTMLInputElement | null,
	hullDuckHeightNum: document.getElementById('hullDuckHeightNum') as HTMLInputElement | null,
	autoRestoreHullChk: document.getElementById('autoRestoreHull') as HTMLInputElement | null,
	resetHullBtn: document.getElementById('resetHullBtn') as HTMLButtonElement | null,
	hullSourceBadge: document.getElementById('hullSourceBadge') as HTMLElement | null,
	physicsParamList: document.getElementById('physicsParamList') as HTMLElement | null,
	resetAllPhysicsBtn: document.getElementById('resetAllPhysicsBtn') as HTMLButtonElement | null,
	// 自定义传送点面板（新增表单、列表、折叠区）
	capturePosBtn: document.getElementById('capturePosBtn') as HTMLButtonElement | null,
	addTeleportBtn: document.getElementById('addTeleportBtn') as HTMLButtonElement | null,
	customTeleportList: document.getElementById('customTeleportList') as HTMLElement | null,
	customTeleportDetails: document.getElementById('customTeleportDetails') as HTMLDetailsElement | null,
	addTeleportForm: document.getElementById('addTeleportForm') as HTMLFormElement | null,
	tpX: document.getElementById('tpX') as HTMLInputElement | null,
	tpY: document.getElementById('tpY') as HTMLInputElement | null,
	tpZ: document.getElementById('tpZ') as HTMLInputElement | null,
	tpName: document.getElementById('tpName') as HTMLInputElement | null,
	tpYaw: document.getElementById('tpYaw') as HTMLInputElement | null,
	tpCancel: document.getElementById('tpCancel') as HTMLButtonElement | null,
	errorEl: document.getElementById('error') as HTMLElement | null,
} as const;

const keyboard = new KeyboardInput();
const mouseBuffer = new MouseBuffer();
const pointerLock = new PointerLockController();

let inputBridge: InputBridge | null = null;
/** 跨线程状态通道（src/ts-shared/auth/shared-state.ts 的 createMainSharedState）：有 SAB 时输入与权威帧走共享槽，无 SAB 时走 MsgState 的 postMessage 通道（phys-frame 由 recvFrame 收回）。 */
let sharedState: SharedState | null = null;
/**
 * 出生点传送去重游标：与上一次相同（或非数）的索引不再下发，
 * 换图时由 handleBspFile 置 -1 重新开放。
 */
let lastTeleportIdx = -1;
/** 主线程渲染器：持主线程 WASM 物理与 Three.js 场景，渲染、剔除与面板即时生效都经它。 */
let rendererMain: RendererMain | null = null;
/**
 * 地图聊天框：渲 `point_servercommand` / `point_clientcommand` 的 `say` 提示
 * （ze 类图的倒计时、「门 20 秒后开」等）。放在 body 上、避开左侧面板。
 */
let chatOverlay: ChatOverlay | null = null;
/** 可选增强插件宿主：默认全关时零成本（不 import 插件、不挂实体事件）；面板/控制台可开。 */
let enhanceHost: EnhanceHost | null = null;

/**
 * 刷新「增强插件（实验）」区的状态行。
 * 两行分开：通用行报启用/装载总览；brush 行报插件自报的「已隐藏实体数/最后事件」。
 * 由 EnhanceHost 的 onStatusChanged 钩子（启停、装载完成、换图、brush 事件后）与面板 change 调用。
 */
function refreshEnhanceStatusLines(): void {
	if (dom.enhanceStatusLine) {
		dom.enhanceStatusLine.textContent = `增强插件：${enhanceHost?.describe() ?? '未初始化'}`;
	}
	const setPluginLine = (el: HTMLElement | null, id: string, label: string): void => {
		if (!el) return;
		const status = enhanceHost?.statusOf(id) ?? '';
		el.classList.toggle('hidden', !status);
		el.textContent = status ? `${label}：${status}` : '';
	};
	setPluginLine(dom.enhBrushVisibilityStatus, 'brush-visibility', '动态 brush');
	setPluginLine(dom.enhPropAppearanceStatus, 'prop-appearance', 'prop 外观');
	setPluginLine(dom.enhDamageHealthStatus, 'damage-health', '伤害 / 生命');
	setPluginLine(dom.enhFadeScreenStatus, 'fade-screen', '屏幕渐变');
}

/**
 * 动态 brush 可见性的「几何所有者」只能有一个：
 * - 插件 brush-visibility 启用时由插件隐藏/恢复合并几何（主渲染器让位）；
 * - 插件关闭后主渲染器按 `EntityGameplay` 已生效的实心状态重放并接管。
 *
 * 两套 `BrushEntityVisibility` 同时改同一批顶点时，恢复顺序会把对方的恢复覆盖掉，
 * 表现为「Enable 后几何仍然隐藏」（2026-11-23 recheck 复测），所以这里做交接。
 */
let brushVisibilityPluginActive = false;
function syncBrushVisibilityOwner(): void {
	const active =
		enhanceHost?.status().some((item) => item.id === 'brush-visibility' && item.enabled && item.loaded) ?? false;
	if (active === brushVisibilityPluginActive) return;
	brushVisibilityPluginActive = active;
	rendererMain?.setBrushVisibilityDeferred(active);
	if (!active) rendererMain?.resyncBrushVisibility();
}
/** config 段同步实例（P5）：AppRuntime 就绪后构造；sendConfig + renderer.applyConfigPatch 走适配器。 */
let configSync: ConfigSync<RuntimeConfig> | null = null;
let sceneReady = false;

/** 计时挑战状态机（主线程本地持有）：由渲染物理事件与输入循环驱动，权威 Worker 不参与。 */
const game = new GameState();

/** 场景死亡阈值 Y（rendererMain.onSceneLoaded 的回调入参）：写渲染物理与权威 Worker 双方；
 * handleLoadBsp 在 world-json 之后再发一次，使权威侧在本次世界重建后持有同一阈值。 */
let sceneDeathY: number | null = null;

// 自定义传送点的 localStorage 分组键（当前地图名）
let teleportMapName = '';
/** 最近一次加载的 BSP 文件（__wsInput.reloadForTest 重建世界用；诊断入口）。 */
let lastBspFile: File | null = null;
/** 滚轮连跳脉冲：滚轮事件置位，下一次输入循环并进按键掩码后清零。 */
let wheelJumpPending = false;

// ── 确定性回放（载入录制 JSON，开发者无头复现）───────────────────────────
// 播放器实现见 apps/debug/src/input/input-recorder.ts。
// 2026-09-26：原「用户录制器」链路（`inputRecorder` + 面板七个控件 + `__wsInput` 的
// start/stop/clear/exportJson）整体删除——页面 `web/index.html` 从来没有那七个控件，
// 且该录制器在全仓没有 `record` 调用点（导出恒为空载荷），属"通路不通"的死链
// （见根 `AGENTS.md` §7.3 #72）。**保留**：回放捕获器 `replayCapture`（由回放分支落样本）
// 与回放器 `inputPlayer`，`__wsInput.load` / `play` / `stopPlay` 等回放 API 照旧可用。
// 常态（不回放）下输入直接来自设备：鼠标由 mousemove 直连 rendererMain.feedInput，按键由输入循环合成。
/** 回放期「实际喂出去的帧」捕获器（确定性自检用）。 */
const replayCapture = new InputRecorder();
replayCapture.setAlwaysOn(true); // 常开落样本，不受录制状态门控
/** 回放器（载入 JSON 后由输入循环或 __wsInput.tickReplay 驱动）。 */
const inputPlayer = new InputPlayer();
/** 回放中：输入改由回放样本决定，设备键鼠与合成队列不参与本帧。 */
let inputReplaying = false;
/** 回放捕获闸门：只在回放期把喂出去的值写进 replayCapture。 */
let replayCaptureArmed = false;
/** 回放期走过回放分支的帧数（__wsInput.counts() 报出，用于确认覆盖真的发生）。 */
let replayLoopFrames = 0;
/**
 * 上一次真正喂出去的回放样本下标（初值 -2 = 尚未喂过）。
 *
 * 输入循环每帧跑一次，而 __wsInput.tickReplay 要走两拍 rAF 才结算，同一个样本会被看到两次；
 * rendererMain.feedInput 的 dx/dy 是累加语义，重复喂会给该帧双倍位移，回放捕获也会变成
 * 一帧两条。故同一游标只喂一次（input-recorder.ts 的 next() 保持当前帧、不推游标）。
 */
let lastFedReplayIndex = -2;
/** 回放元数据（载入 JSON 时保存、可被 __wsInput.setPlaybackMeta 覆盖；armReplay 依它还原起点并核对地图名）。 */
let playbackMeta: Partial<InputReplayMeta> = {};
/**
 * 确定性回放的等待计数（__wsInput.tickReplay → replayAdvanceAndWait）。
 * 0 = 可推进；1 = 已推进一帧、等输入循环消费后自减回 0；推进中再调返回 busy。
 */
let replayTickWait = 0;
/**
 * 回放游标推进权归属：`false` = 输入循环自己推进（面板路径，由 rAF 驱动）；
 * `true` = 由 __wsInput.tickReplay → replayAdvanceAndWait 推进（无头协议）。
 *
 * 推进权只有一份：拿到权的一侧调 inputPlayer.stepReplay，另一侧只消费当前游标。
 */
let externalReplayClock = false;
/**
 * 合成输入队列（**只由 __wsInput.pushSynthetic 填充**，用户操作不写入）。
 *
 * 用途：让无头验证的合成输入与真实设备输入走同一条输入路径（同一处 Q/E 合并、同一录制点），
 * 「录制 → 回放」比对才处于同一口径。
 */
const syntheticQueue: Array<{ dx: number; dy: number; keys: number }> = [];
/** 出队一帧合成输入；null = 本帧没有合成输入（改用设备输入）。 */
function takeSynthetic(): { dx: number; dy: number; keys: number } | null {
	return syntheticQueue.length > 0 ? syntheticQueue.shift() ?? null : null;
}

// HUD 本地采样：FPS 由主线程 rAF 计数，累计满 1 秒刷新一次 localFps
let localFps = 0;
let fpsFrames = 0;
let fpsTime = 0;

/** 主线程 wasm 就绪 promise（默认已 resolved；渲染器初始化处改赋 ensureMainWasm 的结果）。
 * handleBspFile 在解析前 await 它，保证 BspProcessor / decompress_mtz 可用。 */
let mainWasmReady: Promise<void> = Promise.resolve();

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

/**
 * P2 Step1：入口前段（共享内存判定后的通道/Worker/wasm 注入/共享状态/渲染器与通用回调骨架）
 * 已下沉为 `src/ts-shared/app/app-runtime.ts` 的 createAppRuntime()；本函数只保留端特有点：
 * 共享内存可用性判定与日志、UI/面板/回放/输入循环装配。
 */
async function main(): Promise<void> {
	if (!dom.canvas) {
		console.error('[app] canvas#preview 元素未找到');
		return;
	}

	// 0. 共享内存通道判定（条件不满足退回 postMessage 数据通道；判定/提示是端体验的一部分）
	const sharedMemory = resolveSharedMemory();

	// 1-2. 通道/Worker/wasm/共享状态/渲染器/通用回调骨架 → 共享 bootstrap（9 步固定序见 runtime 文件头）
	const runtime = createAppRuntime<RuntimeConfig, RendererMain, InputBridge>(
		{
			id: 'debug',
			canvas: dom.canvas,
			config,
			sharedMemory,
			worker: { inlineJs: readEmbedded('__VBSP_WORKER_JS__'), url: './worker.js' },
			wasm: {
				inlineB64: readEmbedded('__VBSP_WASM_B64__'),
				mtzB64: readEmbedded('__VBSP_TEXTURES_MTZ_B64__'),
				url: mainWasmUrl(),
			},
		},
		createDebugHooks(),
	);

	// 旧模块级引用直接指向 runtime 装配结果（后续 UI/加载/输入循环代码不改）
	sharedState = runtime.shared;
	inputBridge = runtime.bridge;
	rendererMain = runtime.renderer;
	// 地图聊天框（`point_servercommand` / `point_clientcommand` 的 `say`）；debug 左侧面板占
	// 300px，左移避开，底部给状态栏留位。换图时由载图入口清空（见 handleLoadBsp 开头）。
	chatOverlay = new ChatOverlay({ left: 312, bottom: 56 });
	if (rendererMain) rendererMain.onChatMessage = (text) => chatOverlay?.push(text);
	mainWasmReady = runtime.wasmReady;

	// 实体副作用（共享宿主 EntityGameplay）→ 权威 Worker：渲染物理线已由宿主写，这里只做转发。
	// 注：这组转发在 P2 Step3 收口时随 legacy 块被误删（C1 行为回放回归发现），缺了会让
	// 加速板/跳高/限速/玩家名门控只在主线程生效，权威与主线程速度、传送门控分叉。
	rendererMain.onPlayerVelocity = (vel, mode) => {
		if (mode === 'set') inputBridge?.sendSetPushVelocity(vel);
		else inputBridge?.sendAddVelocity(vel);
	};
	rendererMain.onSpeedCapChange = (cap) => inputBridge?.sendSetSpeedCap(cap);
	rendererMain.onJumpHeightChange = (height) => inputBridge?.sendSetJumpHeight(height);
	rendererMain.onPlayerNameChange = (name) => {
		const filterOff = (globalThis as unknown as { __vbspTeleportFilterOff?: boolean }).__vbspTeleportFilterOff === true;
		inputBridge?.sendSetPlayerName(name, !filterOff);
	};
	rendererMain.onMapPhysicsParam = (name, value) => inputBridge?.sendSetMapPhysicsParam(name, value);
	// brush 实心状态/位移必须同步权威 Worker：不同步时预测里门关了、权威里还开着，
	// 电梯/移动平台在权威侧不动，玩家会被权威帧拉回。
	rendererMain.onBrushSolidForAuthority = (entity, solid) => inputBridge?.sendBrushSolid(entity, solid);
	rendererMain.onBrushOffsetForAuthority = (entity, offset) => inputBridge?.sendBrushOffset(entity, offset);

	// 可选增强插件宿主（默认全关 ⇒ 不动态 import 插件、rendererMain.onEntityEvent 保持 null、零成本）。
	// 传送必须双端一致：主线程预测物理（teleportToPos，含 bumpSampleEpoch）+ Worker 权威（sendTeleportToPos）。
	// 落点朝向缺省时保持当前朝向；实体的 angles 已由 EntitySystem 换算成项目 yaw 度。
	enhanceHost = new EnhanceHost(
		{
			teleport: (pos, yawDeg) => {
				const yaw = yawDeg ?? rendererMain?.predictionState()?.yaw ?? 0;
				rendererMain?.teleportToPos([pos[0], pos[1], pos[2]], yaw);
				inputBridge?.sendTeleportToPos([pos[0], pos[1], pos[2]], yaw);
			},
			getPlayerState: () => rendererMain?.predictionState() ?? null,
			log: (message) => console.info(`[enhance] ${message}`),
		},
		{
			setEventSink: (handler) => {
				if (rendererMain) rendererMain.onEntityEvent = handler;
			},
			// 插件自报状态变化（含 brush 事件后的「已隐藏实体数/最后事件」）→ 刷新面板两行。
			// 同时同步 brush 可见性所有者：插件接管/交还主渲染器，避免两套实例互相覆盖。
			onStatusChanged: () => {
				refreshEnhanceStatusLines();
				syncBrushVisibilityOwner();
			},
		},
	);
	enhanceHost.installConsoleApi();

	// 3. config 段同步实例（P5）：构造点=AppRuntime 就绪后（bridge/renderer 已存在）。
	//    段顺序与副作用同旧实现：send=直接 sendConfig；render=逐段 renderer.applyConfigPatch；
	//    applyPatch 用端 applyConfigPatch 以保留旧 `!patch`/非对象早退守卫。
	configSync = createConfigSync<RuntimeConfig, RendererMain | null, InputBridge | null>({
		config,
		sections: CONFIG_FULL_SECTIONS,
		applyPatch: (section, patch) => applyConfigPatch(config, section, patch),
		send: (section, patch) => inputBridge?.sendConfig(section, patch),
		render: {
			physics: (patch) => rendererMain?.applyConfigPatch('physics', patch),
			player: (patch) => rendererMain?.applyConfigPatch('player', patch),
			lod: (patch) => rendererMain?.applyConfigPatch('lod', patch),
			lighting: (patch) => rendererMain?.applyConfigPatch('lighting', patch),
			input: (patch) => rendererMain?.applyConfigPatch('input', patch),
			hud: (patch) => rendererMain?.applyConfigPatch('hud', patch),
			debug: (patch) => rendererMain?.applyConfigPatch('debug', patch),
		},
	});

	// 3. 绑定输入（以下均为端层：DOM/面板/回放/输入循环）
	bindInput(dom.canvas);
	loadUiPrefs();
	// 启动回填：把落盘的 optimize 段写进共享运行时开关（默认全关；之后每次勾选再走 applyOptimizeFlags）
	applyOptimizeFlags();
	setupRenderPanel();
	syncPrefsControls();
	applyCrosshairStyle();
	// 启动期偏好下发：5 段、零 renderer 副作用（旧 sendPrefsToWorker 行为）
	configSync.syncConfig({ sections: CONFIG_PREFS_SECTIONS, render: false });
	bindUI();
	// 3.3 初始控件状态（config 默认值 → 面板）
	if (dom.colliderSourceSelect) dom.colliderSourceSelect.value = config.physics.colliderSource;
	if (dom.physicsModeSelect) dom.physicsModeSelect.value = config.physics.mode;

	// 4. 输入循环（设备 / 回放 / 合成三条路径）
	startInputLoop();
}

/** 共享内存可用性判定 + 端侧提示（回退语义/日志措辞由端保留，runtime 只接收结果）。 */
function resolveSharedMemory(): boolean {
	const isolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
	const sharedMemory = isolated && typeof SharedArrayBuffer !== 'undefined';
	if (sharedMemory) {
		console.log('[app] crossOriginIsolated 已启用，使用共享内存输入/物理通道');
	} else {
		console.warn('[app] 未启用 crossOriginIsolated，回退 postMessage 输入通道（延迟较高）');
	}
	return sharedMemory;
}

/** 读取构建注入的全局（内嵌 worker/wasm/纹理包 base64；dev 模式为 undefined）。 */
function readEmbedded(
	name: '__VBSP_WORKER_JS__' | '__VBSP_WASM_B64__' | '__VBSP_TEXTURES_MTZ_B64__',
): string | undefined {
	return (globalThis as unknown as Record<string, string | undefined>)[name];
}

/**
 * debug 端特有 hook：createAppRuntime() 只负责通用 9 步骨架，端差异全部在这里声明。
 * （game/viewer 迁移时各自实现同形 hooks；Step2 会把 scene-loader 的差异也收进来。）
 */
function createDebugHooks(): AppHooks<RuntimeConfig, RendererMain, InputBridge> {
	return {
		// 主线程 wasm 懒初始化：handleBspFile 解析前 await（与旧实现同一函数/时序）
		ensureMainWasm: () => ensureMainWasm(),
		// debug：onSceneLoaded 立即下发（world-json 后 handleLoadBsp 会再发一次）
		deathThresholdPolicy: 'immediate',
		// debug：InputBridge 早于 RendererMain 构建（sendInit 先到 worker）
		bridgePhase: 'before-renderer',
		// Step2（scene-loader）接管点：debug 的 renderMetadata / missingTextures 将迁到这里；
		// Step1 不搬 BSP→SceneData 流程，故此处仅占位。
		onSceneBundle: (_bundle, _message) => {},
		createRenderer: (shared) => new RendererMain(shared),
		createInputBridge: (ctx) => new InputBridge(ctx.worker),
		initBridge: (bridge, ctx) => {
			bridge.sendInit(ctx.sharedBuffer, ctx.width, ctx.height, ctx.dpr);
		},
		// 材质编译期开关：必须在 renderer.init 之前写（与旧实现同位置）
		beforeRendererInit: () => {
			applyRenderDebugSwitches(readRenderPrefs().debug);
		},
		status: (message, kind) => setStatus(message, kind ?? ''),
		error: (message) => setError(message),
		health: (message) => pushHealthLog(message),
		// debug 独有的 Worker 消息（通用 ready/phys-frame/phys-event/health/error 由 runtime 处理）
		onWorkerMessage: (message) => {
			switch (message.type) {
				case 'physics-snapshot':
					renderPhysicsSnapshot(message as unknown as PhysicsSnapshotMessage);
					return true;
				case 'physics-event':
					onPhysicsEvent(message as unknown as PhysicsEventMessage);
					return true;
				default:
					return false;
			}
		},
		onCullStats: (stats) => updateCullStatsUI(stats as CullStatsLike),
		onSceneLoaded: (deathY) => {
			// 双端阈值由 runtime 按 policy 立即下发；这里只记录端侧副本
			sceneDeathY = deathY;
		},
		onPhysEvent: (event) => onRenderPhysEvent(event as RenderPhysEvent),
	};
}

/**
 * 场景就绪（主线程解析完成）：启用控件 + 同步面板状态 + 缺失纹理弹窗。
 * 原 handleSceneData 的 UI 部分（渲染已由主线程 loadScene 本地完成）。
 */
async function onSceneReadyUi(
	diag: { diagonal: number; defaultCull: number; maxCull: number } | null,
	msg: SceneDataMessage,
): Promise<void> {
	setStatus(
		`场景已加载（GLB ${msg.glbSizeKb} KB，${msg.metadata.numBrushes} brushes，` +
			`${msg.numSpawnPoints} 出生点，PVS 已停用（照搬 game），` +
			`对角线 ${(diag?.diagonal ?? 0).toFixed(0)} HU）`,
		'success',
	);
	// 缺失材质纹理：与默认纹理包比对后列出，等待用户确认
	void showMissingTextures(msg.missingTextures);
	// 动态设置视距剔除滑块范围（真实值由主线程 LOD 计算；控件本身进入地图前已可用）。
	// 默认全加载（`Infinity`）时 UI 用 0 表达；0 也正好是「自动/全加载」的档值。
	if (dom.cullDistRange && diag) {
		dom.cullDistRange.min = '0';
		dom.cullDistRange.max = String(Math.ceil(diag.maxCull));
		dom.cullDistRange.value = String(Number.isFinite(diag.defaultCull) ? diag.defaultCull : 0);
	}
	if (dom.cullDistNum && diag) {
		dom.cullDistNum.min = '0';
		dom.cullDistNum.max = String(Math.ceil(diag.maxCull));
		dom.cullDistNum.value = String(Number.isFinite(diag.defaultCull) ? diag.defaultCull : 0);
	}
	// 启用控件（进入地图前即可设置的：物理模式/碰撞来源/视距已在 HTML 初始可用）
	if (dom.respawnBtn) dom.respawnBtn.disabled = false;
	if (dom.spawnSelect) dom.spawnSelect.disabled = false;
	// 自定义传送点：启用两个按钮并从 localStorage 刷新列表
	if (dom.capturePosBtn) dom.capturePosBtn.disabled = false;
	if (dom.addTeleportBtn) dom.addTeleportBtn.disabled = false;
	renderCustomTeleports();
	// 显示设置：把 config.debug 的显示开关与视距回填到控件
	if (dom.showSolidsChk) dom.showSolidsChk.checked = config.debug.showSolids;
	if (dom.brushViewDistanceRange) dom.brushViewDistanceRange.value = String(config.debug.brushViewDistance);
	if (dom.brushViewDistanceNum) dom.brushViewDistanceNum.value = String(config.debug.brushViewDistance);
	if (dom.showBevelChk) dom.showBevelChk.checked = config.debug.showBevel;
	if (dom.showPhyBevelChk) dom.showPhyBevelChk.checked = config.debug.showPhyBevel;
	if (dom.showTriggersChk) dom.showTriggersChk.checked = config.debug.showTriggers;
	// 实体 trigger 线框的两类开关是会话内偏好（localStorage），不来自共享 config
	{
		const readFlag = (k: string): boolean => {
			try {
				return globalThis.localStorage?.getItem(k) !== '0';
			} catch {
				return true;
			}
		};
		if (dom.showPushTriggersChk) dom.showPushTriggersChk.checked = readFlag('vbsp:debug:pushTriggers');
		if (dom.showOtherTriggersChk) dom.showOtherTriggersChk.checked = readFlag('vbsp:debug:otherTriggers');
	}
	if (dom.triggerViewDistanceRange) dom.triggerViewDistanceRange.value = String(config.debug.triggerViewDistance);
	if (dom.triggerViewDistanceNum) dom.triggerViewDistanceNum.value = String(config.debug.triggerViewDistance);
	if (dom.showPhyChk) dom.showPhyChk.checked = config.debug.showPhy;
	if (dom.phyViewDistanceRange) dom.phyViewDistanceRange.value = String(config.debug.phyViewDistance);
	if (dom.phyViewDistanceNum) dom.phyViewDistanceNum.value = String(config.debug.phyViewDistance);
	if (dom.showVisChk) dom.showVisChk.checked = config.debug.showVis;
	if (dom.visViewDistanceRange) dom.visViewDistanceRange.value = String(config.debug.visViewDistance);
	if (dom.visViewDistanceNum) dom.visViewDistanceNum.value = String(config.debug.visViewDistance);
	if (dom.showPlaneInfoChk) dom.showPlaneInfoChk.checked = config.debug.showPlaneInfo;
	// 纹理画质：按 config.texture.quality 勾选对应 radio
	dom.textureQualityRadios.forEach((radio) => {
		radio.checked = radio.value === config.texture.quality;
	});
	// 光照模式：按 config.lighting.mode（缺省 baked）勾选 radio；渲染器 init 时已按 config 设好模块级开关
	dom.lightingModeRadios.forEach((radio) => {
		radio.checked = radio.value === (config.lighting.mode ?? 'baked');
	});
	// vhv 伽马处理：默认关（= 现有观感），按运行期现状回填
	if (dom.vhvLinearChk) dom.vhvLinearChk.checked = rendererMain?.getVhvLinear() ?? false;
}

// ---------------------------------------------------------------------------
// 缺失材质纹理：与默认纹理包（textures.mtz）的键集合比对后列成清单，等用户点确认
//（本段只做展示与统计，不在这里改场景材质）
// ---------------------------------------------------------------------------

/** 确认按钮：只隐藏弹窗（本模块不执行纹理回退）。 */
function handleMissingFallback(): void {
	dom.missingTexturesModal?.classList.add('hidden');
}

/**
 * 展示缺失材质纹理清单（场景就绪后由 onSceneReadyUi 调用；无缺失立即返回）。
 *
 * 逐项与默认纹理包比对：`materials/<小写名>` 命中归入「可覆盖」，未命中归入「缺失」；
 * 两组都只写进弹窗 DOM，不改变场景材质。
 */
async function showMissingTextures(missing: string[] | undefined): Promise<void> {
	if (!missing || missing.length === 0) return;
	const pack = await loadDefaultTexturePack();
	const covered: string[] = [];
	const orphan: string[] = [];
	for (const name of missing) {
		const key = `materials/${name}`.toLowerCase();
		if (pack && key in pack) {
			covered.push(name);
		} else {
			orphan.push(name);
		}
	}
	// 先移除旧监听再挂新监听：弹窗重复展示时不叠加处理器
	dom.missingTexturesOk?.removeEventListener('click', handleMissingFallback);
	dom.missingTexturesOk?.addEventListener('click', handleMissingFallback);
	const listEl = dom.missingTexturesList;
	const summaryEl = dom.missingTexturesSummary;
	const modal = dom.missingTexturesModal;
	if (!listEl || !summaryEl || !modal) return;

	summaryEl.innerHTML =
		`本图有 <b>${missing.length}</b> 个材质纹理缺失（BSP 内找不到 VMT/VTF）：` +
		`<br/>默认纹理包已自动回退 <b class="mt-ok-num">${covered.length}</b> 个（低清纹理），` +
		`完全缺失 <b class="mt-bad-num">${orphan.length}</b> 个（保持占位色）。`;
	listEl.innerHTML = '';
	const rows: HTMLElement[] = [];
	for (const name of covered) {
		const row = document.createElement('div');
		row.className = 'mt-row';
		row.innerHTML = `<span class="mt-covered">✓ 可覆盖</span> ${escapeHtml(name)}`;
		rows.push(row);
	}
	for (const name of orphan) {
		const row = document.createElement('div');
		row.className = 'mt-row';
		row.innerHTML = `<span class="mt-orphan">✗ 缺失</span> ${escapeHtml(name)}`;
		rows.push(row);
	}
	listEl.append(...rows);
	modal.classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// HUD（主线程本地采样，无 Worker 回传）
// ---------------------------------------------------------------------------

/** 主 HUD 统计行：固定结构行防换行抖动，计算/呈现双指标读 simClockStats + localFps（task-95）。 */
function updateStatsUI(): void {
	if (!dom.statsEl) return;
	const st = rendererMain?.getCurrentState();
	if (!st) return;
	const lateral = Math.hypot(st.vel.x, st.vel.z);
	const stateLabel = (st as { onLadder?: boolean }).onLadder ? '梯子' : st.onGround ? '地面' : '空中';
	const cam = rendererMain?.getCameraPose() ?? null;
	const angText = cam ? `${cam.yawDeg.toFixed(1)}, ${cam.pitchDeg.toFixed(1)}` : '—';
	const camPosText = cam ? `${cam.pos[0].toFixed(0)}, ${cam.pos[1].toFixed(0)}, ${cam.pos[2].toFixed(0)}` : '—';
	const computeText = formatComputeHudText(rendererMain?.simClockStats ?? null, localFps);
	dom.statsEl.innerHTML =
		`<div class="hud-row"><span class="hud-k">帧率</span><span class="hud-v">${computeText}</span></div>` +
		`<div class="hud-row"><span class="hud-k">移动</span><span class="hud-v hud-split"><span>${stateLabel} · ${lateral.toFixed(0)} u/s</span><span class="hud-sub">朝向 ${angText}</span></span></div>` +
		`<div class="hud-row"><span class="hud-k">位置</span><span class="hud-v">${st.pos.x.toFixed(0)}, ${st.pos.y.toFixed(0)}, ${st.pos.z.toFixed(0)}</span></div>` +
		`<div class="hud-row"><span class="hud-k">相机</span><span class="hud-v">${camPosText}</span></div>`;
	if (dom.planeInfoEl) {
		const show = config.debug.showPlaneInfo;
		dom.planeInfoEl.classList.toggle('hidden', !show);
		if (show) {
			const detail = escapeHtml(formatPlaneInfo(rendererMain?.getPlaneInfo() ?? null));
			dom.planeInfoEl.innerHTML = `<div class="hud-row"><span class="hud-k">准星</span><span class="hud-plane">${detail}</span></div>`;
		}
	}
}

/** 准星信息格式化（按 PlaneInfo.type 分 mesh / solid / ladder / trigger 四支）。 */
function formatPlaneInfo(info: PlaneInfo | null): string {
	if (!info) return '—';
	const [px, py, pz] = info.point;
	const dist = info.distance.toFixed(0);
	switch (info.type) {
		case 'mesh': {
			const m = info.meshMeta;
			const flags = m
				? [
						m.isTools ? '工具' : null,
						m.isNodraw ? 'nodraw' : null,
						m.isWater ? '水面' : null,
						m.isTrans ? '半透明' : null,
						m.isLightEmissive ? '发光' : null,
					]
						.filter(Boolean)
						.join(' ')
				: '';
			return (
				`模型「${info.meshName ?? ''}」 ${dist}HU [${px.toFixed(0)},${py.toFixed(0)},${pz.toFixed(0)}]` +
				(info.bspFace != null ? ` 面#${info.bspFace}` : '') +
				(info.sourceTri != null && info.sourceTri >= 0 ? ` tri${info.sourceTri}` : '') +
				(info.materialName ? ` 材质:${info.materialName}` : '') +
				(info.textureName ? ` 纹理:${info.textureName}` : '') +
				(flags ? ` (${flags})` : '')
			);
		}
		case 'solid':
		case 'ladder': {
			const n = info.normal ? info.normal.map((v) => v.toFixed(2)).join(',') : '—';
			return (
				`${info.type === 'solid' ? '实体面' : '梯子面'}` +
				`#${info.brushIndex} ${dist}HU 法线(${n}) [${px.toFixed(0)},${py.toFixed(0)},${pz.toFixed(0)}]`
			);
		}
		case 'trigger': {
			const t = info.triggerTarget ?? '—';
			const dest = info.triggerDestIdx ?? -1;
			return (
				`触发面「${info.triggerClassname ?? 'trigger'}」→${t}(dest#${dest}) ${dist}HU` +
				(info.triggerStartDisabled ? ' [禁用]' : '')
			);
		}
		default:
			return '—';
	}
}

/** 剔除统计行（rendererMain.onCullStats 回调；可见数、PVS cluster、LOD 远近由渲染器本地给出）。 */
function updateCullStatsUI(msg: CullStatsLike): void {
	if (dom.cullStatsEl) {
		const p = msg.pvs;
		const distText = Number.isFinite(msg.cullDist) ? msg.cullDist.toFixed(0) : '全加载';
		const clusterTag = p.cluster >= 0 ? `C#${p.cluster}` : 'C#—';
		const pvsText = p.totalClusters > 0
			? `${clusterTag} · ${p.visibleClusters}/${p.totalClusters} (-${p.pvsHidden})`
			: `${clusterTag} · 未接线`;
		dom.cullStatsEl.innerHTML =
			`<div class="hud-row"><span class="hud-k">渲染</span><span class="hud-v hud-split"><span>可见 ${msg.visible}/${msg.total}</span><span class="hud-sub">视距 ${distText}</span></span></div>` +
			`<div class="hud-row"><span class="hud-k">PVS</span><span class="hud-v">${pvsText}</span></div>` +
			`<div class="hud-row"><span class="hud-k">LOD</span><span class="hud-v hud-split"><span>近 ${p.near} / 远 ${p.far}</span><span class="hud-sub">pvs ${msg.reasons?.pvs ?? 0} · 距 ${msg.reasons?.distance ?? 0}</span></span></div>`;
	}
	updatePathCountsUI(); // 顺带刷新路径记录点数（~10Hz，够用）
	updateFlightStatusUI(); // 飞行轨迹状态行同频刷新（录/播状态与进度）
}

// ---------------------------------------------------------------------------
// 物理路径记录（面板接线）
// 两条线共用一个 PathRecorder：渲染线 = 主线程渲染物理每个物理步一个节点，
// tick 线 = 权威帧节点。节点取脚底中心（PhysWorld origin 的 x/y/z），按计算节点采样而非定时轮询。
// ---------------------------------------------------------------------------

/** 刷新记录状态、点数、垂距/偏差梳与折线自检（面板与导出按钮都调它）。 */
function updatePathCountsUI(): void {
	if (!dom.pathCountsEl || !rendererMain) return;
	const c = rendererMain.getPathCounts();
	const rec = rendererMain.isPathRecording() ? '● 记录中' : '未开始';
	const d = rendererMain.getPathDeviStats();
	// ── 两个度量分开显示、分开标注（口径不同）──────────────────────────
	// 垂距 perp = tick 点到渲染折线的最短距离（不敏感于采样相位）；
	// 偏差梳 = tick 点与渲染线同一时刻位置的差（时间对齐，含切向滞后）。
	const perp = d.perp.n
		? `　<b>垂距</b> p50 ${d.perp.p50.toFixed(1)} / <b>p95 ${d.perp.p95.toFixed(1)}</b> / max ${d.perp.max.toFixed(1)} HU` +
			`（n=${d.perp.n}；HUD 近似 ±250ms 窗，**验收以 CI 脚本为准**）`
		: '';
	const devi = d.n
		? `　<b>偏差梳</b>（时间对齐）均值 ${d.mean.toFixed(1)} / 最大 ${d.max.toFixed(1)} HU` +
			`（<span style="color:#26d966">≤10:${d.green}</span> <span style="color:#ffd926">≤30:${d.yellow}</span> <span style="color:#ff2626">&gt;30:${d.red}</span>）`
		: '';
	const resid = d.residual.n ? `　残差 p95 ${d.residual.p95.toFixed(2)} HU` : '';
	// 折线形状自检：长度比 = 绘制长度 / 节点直线长度；直连为 1.000，ratio > 1.15 即标红
	const sh = rendererMain.getPathShapeStats();
	let shape = '';
	if (sh.total > 0) {
		const ratio = sh.lenRatio;
		const bad = ratio > 1.15;
		shape =
			`<br />折线自检：段 ${sh.total}　长度比 ${ratio.toFixed(3)}（直连=1.000）` +
			`　轴对齐 ${((100 * sh.axis) / sh.total).toFixed(0)}%　折角&gt;45° ${((100 * sh.hard45) / sh.total).toFixed(0)}%` +
			(bad
				? ` <span style="color:#ff2626">← 长度比 >1.15：折线被展开成阶梯（异常）</span>`
				: ` <span style="color:#26d966">← 节点直连（正常）</span>`);
	}
	dom.pathCountsEl.innerHTML =
		`${rec} · 渲染 ${c.render} 点 / tick ${c.tick} 点${perp}${devi}${resid}${shape}`;
	const gs = rendererMain.getPathGhostStatus();
	if (dom.pathGhostPlayBtn) dom.pathGhostPlayBtn.textContent = gs.playing ? '暂停模型' : '播放模型';
	if (dom.pathGhostTimeEl) {
		dom.pathGhostTimeEl.textContent =
			gs.durationMs > 0
				? `${(gs.elapsedMs / 1000).toFixed(2)}s / ${(gs.durationMs / 1000).toFixed(2)}s · 渲染:${gs.renderPosture} / tick:${gs.tickPosture}`
				: '无记录';
	}
	if (dom.pathGhostScrub && document.activeElement !== dom.pathGhostScrub) {
		dom.pathGhostScrub.value = String(Math.round(gs.ratio * 1000));
	}
}

// ---------------------------------------------------------------------------
// 飞行轨迹（noclip 复播，面板接线）
//
// 录的是**相机**位姿：先 noclip 飞一遍、导出 JSON；之后 `__vbspFlight.load(text)` +
// `seek(ms)` 就能把任一时刻的画面复现出来（「从头复播」走同一条路，只多了个时钟）。
// 复播不推进物理、不读键鼠：相机完全由轨迹决定，所以穿过几何也能重放、可反复重来。
// ---------------------------------------------------------------------------

/** 刷新飞行轨迹状态行与录制/复播按钮文案（~10Hz，跟剔除统计一起刷；动作后也手动调）。 */
function updateFlightStatusUI(): void {
	if (!dom.flightStatusEl || !rendererMain) return;
	const st = rendererMain.getFlightStatus();
	const pb = rendererMain.getFlightPlayback();
	const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
	const mode = st.recording ? '● 录制中' : pb ? (pb.paused ? '⏸ 复播（暂停）' : '▶ 复播中') : st.count > 0 ? '已有轨迹' : '未录';
	const progress = pb
		? `　进度 ${secs(pb.tMs)} / ${secs(pb.durationMs)}　${pb.speed}×${pb.loop ? ' 循环' : ''}`
		: '';
	dom.flightStatusEl.textContent = `${mode} · ${st.count} 点 · 时长 ${secs(st.durationMs)}${progress}`;
	if (dom.flightRecBtn) dom.flightRecBtn.textContent = st.recording ? '停止录制' : '开始录制';
	if (dom.flightPlayBtn) dom.flightPlayBtn.textContent = pb && !pb.paused ? '暂停复播' : pb ? '继续复播' : '从头复播';
	const fp = rendererMain.getFlightPreviewStatus();
	if (dom.flightPreviewTimeEl) {
		dom.flightPreviewTimeEl.textContent =
			st.count > 0 ? `预览：${(fp.tMs / 1000).toFixed(2)}s / ${(fp.durationMs / 1000).toFixed(2)}s` : '预览：无轨迹';
	}
	if (dom.flightPreviewScrub && document.activeElement !== dom.flightPreviewScrub) {
		dom.flightPreviewScrub.value = String(Math.round(fp.ratio * 1000));
	}
}

dom.flightRecBtn?.addEventListener('click', () => {
	if (!rendererMain) return;
	if (rendererMain.isFlightRecording()) rendererMain.stopFlightRecording();
	else rendererMain.startFlightRecording();
	updateFlightStatusUI();
});

dom.flightPlayBtn?.addEventListener('click', () => {
	if (!rendererMain) return;
	const pb = rendererMain.getFlightPlayback();
	if (pb && !pb.paused) rendererMain.pauseFlight();
	else if (pb) rendererMain.resumeFlight();
	else {
		rendererMain.playFlight({
			speed: Number(dom.flightSpeedSel?.value ?? '1'),
			loop: dom.flightLoopChk?.checked ?? false,
		});
	}
	updateFlightStatusUI();
});

dom.flightStopBtn?.addEventListener('click', () => {
	rendererMain?.stopFlightPlayback();
	updateFlightStatusUI();
});

dom.flightClearBtn?.addEventListener('click', () => {
	rendererMain?.clearFlightPath();
	updateFlightStatusUI();
});

dom.flightExportBtn?.addEventListener('click', () => {
	if (!rendererMain) return;
	if (rendererMain.getFlightStatus().count === 0) return;
	// map 用当前载入的地图名：轨迹换图后没有意义，导出文件里留个认领线索
	downloadText(`flight-path-${pathStamp()}.json`, rendererMain.exportFlightJson({ map: teleportMapName }), 'application/json');
});

dom.flightImportBtn?.addEventListener('click', () => dom.flightImportInput?.click());

dom.flightImportInput?.addEventListener('change', async () => {
	const file = dom.flightImportInput?.files?.[0];
	if (!file || !rendererMain) return;
	try {
		const res = rendererMain.loadFlightJson(await file.text());
		console.info('[flight] 已载入轨迹', res);
		setError('');
	} catch (err) {
		setError(`飞行轨迹载入失败：${err instanceof Error ? err.message : String(err)}`);
	}
	if (dom.flightImportInput) dom.flightImportInput.value = '';
	updateFlightStatusUI();
});

dom.flightSpeedSel?.addEventListener('change', () => {
	rendererMain?.setFlightSpeed(Number(dom.flightSpeedSel?.value ?? '1'));
	updateFlightStatusUI();
});

dom.flightLoopChk?.addEventListener('change', () => {
	rendererMain?.setFlightLoop(dom.flightLoopChk?.checked ?? false);
	updateFlightStatusUI();
});

dom.flightVisualVisibleChk?.addEventListener('change', () => {
	rendererMain?.setFlightVisualVisible(dom.flightVisualVisibleChk?.checked ?? true);
});

dom.flightPreviewScrub?.addEventListener('input', () => {
	const v = Number(dom.flightPreviewScrub?.value ?? '1000');
	rendererMain?.setFlightPreviewRatio(v / 1000);
	updateFlightStatusUI();
});

/** 以隐藏 anchor + Blob URL 触发浏览器下载。 */
function downloadText(filename: string, text: string, mime: string): void {
	const url = URL.createObjectURL(new Blob([text], { type: mime }));
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	a.style.display = 'none';
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 文件名时间戳：YYYYMMDD-HHMMSS。 */
function pathStamp(): string {
	const d = new Date();
	const p = (n: number): string => String(n).padStart(2, '0');
	return (
		`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
		`-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
	);
}

dom.pathToggleBtn?.addEventListener('click', () => {
	if (!rendererMain) return;
	if (rendererMain.isPathRecording()) {
		rendererMain.stopPathRecording();
		if (dom.pathToggleBtn) dom.pathToggleBtn.textContent = '开始记录';
	} else {
		rendererMain.startPathRecording();
		if (dom.pathToggleBtn) dom.pathToggleBtn.textContent = '停止记录';
	}
	updatePathCountsUI();
});

dom.pathClearBtn?.addEventListener('click', () => {
	rendererMain?.clearPath();
	updatePathCountsUI();
});

dom.pathRenderVisibleChk?.addEventListener('change', () => {
	rendererMain?.setPathRenderVisible(dom.pathRenderVisibleChk?.checked ?? true);
});

dom.pathTickVisibleChk?.addEventListener('change', () => {
	rendererMain?.setPathTickVisible(dom.pathTickVisibleChk?.checked ?? true);
});

dom.pathDeviVisibleChk?.addEventListener('change', () => {
	rendererMain?.setPathDeviVisible(dom.pathDeviVisibleChk?.checked ?? false);
});

dom.pathDotsVisibleChk?.addEventListener('change', () => {
	rendererMain?.setPathDotsVisible(dom.pathDotsVisibleChk?.checked ?? true);
});

dom.pathGhostVisibleChk?.addEventListener('change', () => {
	rendererMain?.setPathGhostVisible(dom.pathGhostVisibleChk?.checked ?? true);
	updatePathCountsUI();
});

dom.pathGhostPlayBtn?.addEventListener('click', () => {
	rendererMain?.togglePathGhostPlay();
	updatePathCountsUI();
});

dom.pathGhostScrub?.addEventListener('input', () => {
	const v = Number(dom.pathGhostScrub?.value ?? '1000');
	rendererMain?.setPathGhostRatio(v / 1000);
	updatePathCountsUI();
});

// ---------------------------------------------------------------------------
// 确定性回放（调试 API；面板「输入录制」区已于 2026-09-26 随死链删除）
//
// 用法：把录制 JSON 交给 `__wsInput.load`，再 `__wsInput.play` 逐帧复现。
// 回放优先：回放期输入循环用回放样本覆盖设备输入，mousemove 处理器也直接返回。
// 落样本：本文件里 `InputRecorder.record` 的调用点只有回放分支的 `replayCapture`
// （`apps/debug/src/app.ts` 的回放喂值处），用户录制器已删除。
// ---------------------------------------------------------------------------

/** 合成输入入队（见 syntheticQueue 说明）。 */
function enqueueSynthetic(dx: number, dy: number, keys: number): void {
	syntheticQueue.push({ dx, dy, keys });
}

/**
 * 对齐回放起点：把 meta 里的物理参数、碰撞箱与起点状态写回渲染物理（参数另经 inputBridge 下发 Worker）。
 *
 * 缺 initialState 时返回 false，调用方据此拒绝回放。
 */
function armReplay(meta: Partial<InputReplayMeta>): boolean {
	if (!rendererMain) return false;
	const init = meta.initialState;
	if (!init) return false;
	// 1) 物理参数 + 碰撞箱：渲染物理走 setter，Worker 走 inputBridge 消息
	if (meta.physics && Object.keys(meta.physics).length > 0) {
		rendererMain.setPredictionParams(meta.physics);
		inputBridge?.sendConfig('physics', meta.physics);
	}
	if (meta.hull) {
		rendererMain.setPredictionHull(meta.hull.halfWidth, meta.hull.standHeight, meta.hull.duckHeight);
		inputBridge?.sendSetHull(meta.hull);
	}
	// 2) 起点状态：优先用全量种子（apps/debug/src/renderer/renderer-main.ts 的 captureFullPhysState /
	//    restoreFullPhysState，位级一致）；无种子时退化为 9 参部分对齐（initialState）
	rendererMain.resetTo([init.pos.x, init.pos.y, init.pos.z], init.yaw, init.pitch);
	const seedRestored = typeof meta.physSeed === 'string' && meta.physSeed.length > 0
		? rendererMain.restoreFullPhysState(meta.physSeed)
		: false;
	if (!seedRestored) {
		rendererMain.setPredictionState(
			init.pos.x, init.pos.y, init.pos.z,
			init.yaw, init.pitch,
			init.vel.x, init.vel.y, init.vel.z,
			init.onGround,
		);
	}
	// 相机与渲染状态立即跟上，避免首帧位置读数带上残留
	rendererMain.syncCameraToCurrentState();
	lastSeedRestored = seedRestored;
	// 3) 回放模式：物理 dt 改用录制步长并关闭权威实时耦合（apps/debug/src/renderer/renderer-main.ts 的 setReplayMode）
	rendererMain.setReplayMode(true);
	rendererMain.clearPendingInput();
	return true;
}

/**
 * 上一次 armReplay 是否用全量种子写回起点（false = 退化为 9 参部分对齐，起点状态不保证一致）。
 * 仅诊断用，由 __wsInput.counts() 报出。
 */
let lastSeedRestored = false;

/** 结束回放：交还设备输入并退出回放模式（可重复调用）。 */
function endPlayback(): void {
	inputReplaying = false;
	replayCaptureArmed = false;
	inputPlayer.stop();
	rendererMain?.setReplayMode(false);
	rendererMain?.clearPendingInput();
}

/**
 * 开始回放（面板「载入并回放」与 __wsInput.play 都走这里）。
 *
 * deterministic = true（默认）= 逐帧回放：帧号与录制帧号一一对应，推进一拍用两拍 rAF 结算；
 * false = 按墙钟实时回放（帧率不足会丢样本，丢帧数由 inputPlayer.counts().skipped 报出）。
 *
 * @returns 是否真的开始（未载入数据或缺 initialState 时为 false）
 */
function startPlayback(deterministic = true): boolean {
	if (!inputPlayer.counts().total) return false;
	if (inputReplaying) endPlayback();
	const init = playbackMeta.initialState;
	if (!init) {
		console.warn('[input-recorder] 该录制缺少 meta.initialState（起点状态）→ 无法对齐起点，拒绝回放。');
		return false;
	}
	// 地图名不符只告警不阻断：换图后仍可回放，结果由调用方自行判断
	if (playbackMeta.mapFile && teleportMapName && playbackMeta.mapFile !== teleportMapName) {
		console.warn(
			`[input-recorder] 录制地图 ${playbackMeta.mapFile} ≠ 当前地图 ${teleportMapName}——回放结果不可信。`,
		);
	}
	// 回放期不请求 Pointer Lock：键鼠输入已被回放覆盖，锁定反而会被鼠标拖动窗口
	if (pointerLock.isLocked()) document.exitPointerLock();
	keyboard.reset();
	if (!armReplay(playbackMeta)) return false;
	if (deterministic) inputPlayer.playDeterministic();
	else inputPlayer.playRealtime();
	// 面板/API 发起的回放：推进权归输入循环；改用 __wsInput.tickReplay 时，
	// replayAdvanceAndWait 会把该标志置回 true 收回推进权。
	externalReplayClock = false;
	inputReplaying = true;
	replayCaptureArmed = true;
	replayCapture.clear();
	replayTickWait = 0;
	lastFedReplayIndex = -2;
	return true;
}

/** 回放入口只剩调试 API：见 `__wsInput.load` / `play` / `stopPlay`。
 * 面板「开始录制 / 停止录制 / 清空 / 导出 / 载入并回放 / 停止回放」六个按钮与其七个 id
 * 已于 2026-09-26 随用户录制器链路一并删除（页面从未提供这些元素）。 */

/**
 * 载入录制 JSON 到回放器（不自动开始；开始时机由面板或 __wsInput.play 决定）。
 * @param override 覆盖 meta 字段（面板传文件名，无头可传 mapFile 校正）
 * @returns 载入后的总帧数
 */
function loadPlaybackFromJson(text: string, override?: Partial<InputReplayMeta>): number {
	// 接受 JSON 文本（__wsInput.load 的契约）或已解析对象；其余非对象输入一律拒绝。
	const parsed = (typeof text === 'string' ? JSON.parse(text) : text) as {
		meta?: Partial<InputReplayMeta>;
		schema?: unknown;
	} | null;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('不是合法 JSON 对象');
	if (parsed.schema !== INPUT_REPLAY_SCHEMA) {
		throw new Error(`schema 不符：期望 ${INPUT_REPLAY_SCHEMA}，实际 ${String(parsed.schema)}`);
	}
	inputPlayer.load(parsed);
	playbackMeta = { ...(parsed.meta ?? {}), ...(override ?? {}) };
	return inputPlayer.counts().total;
}

// ---------------------------------------------------------------------------
// 永久调试 API：globalThis.__wsInput
//
// **这是产品功能，不是临时插桩**（用户明确要求：不要求用户做测试，开发者自己在
// 无头浏览器里复现）——确定性复现所需的全部动作（录制/导出/载入/逐帧回放/取状态）
// 都必须能被 CDP 脚本无点击驱动，故该 API 永久保留在本应用（仅 debug 应用注册；
// game 应用不注册）。
//
// 契约（签名固定，改动须同步面板 title）：
//   start(): void                       开始录制（锚定当前状态为回放起点）
//   stop(): void                        停止录制
//   clear(): void                       清空已录帧
//   isRecording(): boolean
//   isPlaying(): boolean
//   exportJson(): string                录制载荷 JSON 文本（面板「导出 JSON」同源）
//   load(text, meta?): number           载入录制 JSON → 返回帧数（>0 成功）
//   play(deterministic?): boolean       开始回放（默认逐帧确定性）
//   stopPlay(): void
//   tickReplay(): Promise<…>            **确定性推进一帧**（等渲染主循环消费后再结算）
//   counts(): {…}                       录制/回放/捕获计数（含丢帧数）
//   captureText(): string               回放期**实际喂出去**的帧（自检用）
//   setPlaybackMeta(patch): void        覆盖回放 meta（无头跳过地图名核对等）
//   pushSynthetic({dx,dy,keys}): void   注入合成输入（走真实输入路径；无头录制用）
//   clearSynthetic(): number
//   status(): string                    状态行文本
// ---------------------------------------------------------------------------

/**
 * 逐帧确定性回放：推进一帧 → 等渲染主循环**消费完**该帧再结算。
 *
 * 为什么要"等两拍 rAF"：渲染主循环（RendererMain.tick）与输入循环（本文件
 * startInputLoop）注册顺序固定为「渲染先、输入后」。本函数在输入循环之外调用，
 * 于是：拍 N 推进样本 → 拍 N+1 渲染 tick 用 `replayDtS` 推物理、输入循环喂入该样本
 * → 拍 N+2 结算时 `getCurrentState()` 已是 post-tick 状态。
 *
 * 返回 `{ frame, dtS, index, total, done, state }`；`reason` 出现在异常路径
 * （`not-playing` / `busy`（上一帧还没消费完）/ `exhausted`）。
 */
function replayAdvanceAndWait(): Promise<Record<string, unknown>> {
	externalReplayClock = true; // 无头协议接管推进权（输入循环不再自行 step）
	if (!inputReplaying) return Promise.resolve({ frame: null, done: true, reason: 'not-playing' });
	if (replayTickWait > 0) return Promise.resolve({ frame: null, done: false, reason: 'busy' });
	const r = inputPlayer.stepReplay(1 / 64);
	if (!r.frame) return Promise.resolve({ frame: null, done: true, reason: 'exhausted' });
	// **必须**把录制步长交给渲染主循环：不设的话物理回落到墙钟 dt，两条独立回放
	// 因此分叉（实测首个分叉帧 67、最大差 3968 HU）。
	if (rendererMain) rendererMain.replayDtS = r.dtS;
	const frame = { t: r.frame.t, dx: r.frame.dx, dy: r.frame.dy, keys: r.frame.keys };
	replayTickWait = 1;
	return new Promise((resolve) => {
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				const st = rendererMain?.getCurrentState() ?? null;
				resolve({
					frame,
					dtS: r.dtS,
					index: r.index,
					total: r.total,
					done: r.done,
					state: st
						? { pos: st.pos, yaw: st.yaw, pitch: st.pitch, vel: st.vel, onGround: st.onGround }
						: null,
				});
			});
		});
	});
}

/** 永久调试 API（无头验证用）。2026-09-26：随用户录制器删除的旧成员有
 * `start` / `stop` / `clear` / `isRecording` / `exportJson` / `status`，以及
 * `counts()` 里的 `recording` / `frames`——它们依赖的录制器没有落样本调用点。 */
(globalThis as unknown as { __wsInput?: Record<string, unknown> }).__wsInput = {
	isPlaying: (): boolean => inputReplaying,
	/** 载入录制 JSON（字符串）→ 返回帧数。 */
	load: (text: string, meta?: Partial<InputReplayMeta>): number => loadPlaybackFromJson(text, meta),
	/** 开始回放；deterministic=false 走墙钟实时（默认逐帧确定性）。 */
	play: (deterministic = true): boolean => startPlayback(deterministic),
	/** 停止回放。 */
	stopPlay: (): void => endPlayback(),
	/** 确定性推进一帧（无头验证用；见 replayAdvanceAndWait）。 */
	tickReplay: replayAdvanceAndWait,
	/** 回放期诊断计数。2026-09-26：随用户录制器删除，`recording` 与 `frames` 两项已移除。 */
	counts: (): Record<string, unknown> => ({
		playing: inputReplaying,
		playerIndex: inputPlayer.state().index,
		playerTotal: inputPlayer.state().total,
		skipped: inputPlayer.state().skipped,
		captureFrames: replayCapture.counts().frames,
		replayLoopFrames,
		seedRestored: lastSeedRestored,
		replayMode: rendererMain?.isReplayMode() ?? false,
		syntheticPending: syntheticQueue.length,
	}),
	/** 回放期实际喂出的帧（逐帧自检口径；空 = 尚未回放过）。 */
	captureText: (): string => replayCapture.toJson({ capturedAt: new Date().toISOString() }),
	/** 覆盖回放 meta（无头补 mapFile / 跳过地图名核对用）。 */
	setPlaybackMeta: (patch: Partial<InputReplayMeta>): void => {
		playbackMeta = { ...playbackMeta, ...patch };
	},
	/** 注入一帧合成输入（走真实输入路径：Q/E 合并 + 录制点）。 */
	pushSynthetic: (v: { dx?: number; dy?: number; keys?: number }): void =>
		enqueueSynthetic(v.dx ?? 0, v.dy ?? 0, v.keys ?? 0),
	/**
	 * 注入一次**设备级**输入——等价于一次 `mousemove` 事件：**直连 `feedInput`，
	 * 不经过输入循环**（无头驱动鼠标路径用）。
	 *
	 * 存在意义：录制点已从输入循环移到物理步（见 `rendererMain.onPhysicsStep`），
	 * 本 API 正是用来证明"循环外到达的输入也会被录进去"——旧实现里这条路径的
	 * `dy` 永远录不到（恒为 0）。
	 */
	feedDeviceInput: (v: { dx?: number; dy?: number; keys?: number }): void => {
		rendererMain?.feedInput(v.dx ?? 0, v.dy ?? 0, v.keys ?? 0);
	},
	/** 清空未消费的合成输入 → 返回清掉的条数。 */
	clearSynthetic: (): number => {
		const n = syntheticQueue.length;
		syntheticQueue.length = 0;
		return n;
	},
	/** 渲染器与碰撞可视化句柄（无头验证用，只读探查）：取 RendererMain 实例引用，
	 * 供 CDP 脚本数各线框 Group 的子对象、读开关状态；调用方不得借它改动渲染状态。 */
	renderer: (): unknown => rendererMain,
	/** 回放进度（与 `__wsInput.counts` 同源，供无头脚本断言）。 */
	progress: (): { index: number; total: number; skipped: number; deterministic: boolean } => {
		const s = inputPlayer.state();
		return {
			index: s.index,
			total: s.total,
			skipped: s.skipped,
			deterministic: inputPlayer.isSampleClock(),
		};
	},
	/** 回放起点快照（诊断：确认 meta 会记下什么）。 */
	replayState: (): unknown => rendererMain?.captureReplayState() ?? null,
	/** 渲染物理当前全量种子 JSON（诊断：直接搬运/播种用的位级状态）。 */
	physSeed: (): string | null => rendererMain?.captureFullPhysState() ?? null,
	/** 用全量种子 JSON 写回渲染物理（诊断/确定性验证用；返回是否成功）。 */
	seedPhys: (json: string): boolean => rendererMain?.restoreFullPhysState(json) ?? false,
	/**
	 * 单步闸门（诊断/确定性验证用）：n>0 → 渲染主循环最多再推进 n 个物理步；
	 * n=0 → 恢复逐帧连续推进。见 renderer-main.setManualSteps。
	 */
	setManualSteps: (n: number): void => rendererMain?.setManualSteps(n),
	/**
	 * 直接开关渲染器的"回放模式"（关权威实时耦合 + dt 覆盖；见 renderer-main）。
	 * 只给无头验证的对照实验用（模块内部由 play()/stopPlay() 自动管理）：
	 * 对照 A = 录制时也关掉权威耦合 → 轨迹应当逐位复现；
	 * 对照 B（默认，用户真实情形）= 录制时权威耦合是开的 → 轨迹带权威线抖动。
	 */
	setReplayMode: (on: boolean): void => rendererMain?.setReplayMode(on),
	/**
	 * 重建物理世界（重新解析并加载已缓存的 BSP）——**只给无头验证的干净复位用**。
	 * 用途：排除"物理世界内部残留状态"对两次回放的影响（诊断非确定性用）。
	 */
	reloadForTest: (): Promise<unknown> => {
		const file = lastBspFile;
		if (!file) return Promise.resolve({ ok: false, reason: 'no-bsp-loaded' });
		return handleBspFile(file).then(() => ({ ok: true }));
	},
};

dom.pathExportJsonBtn?.addEventListener('click', () => {
	if (!rendererMain) return;
	const meta = { source: 'websurf-debug', href: location.href, recordedAt: new Date().toISOString() };
	downloadText(`phys-path-${pathStamp()}.json`, rendererMain.exportPathJson(meta), 'application/json');
});

dom.pathExportCsvBtn?.addEventListener('click', () => {
	if (!rendererMain) return;
	downloadText(`phys-path-${pathStamp()}.csv`, rendererMain.exportPathCsv(), 'text/csv');
});

/** 计时挑战 HUD（主线程本地快照 + justDied 闪烁）。 */
function updateGameStatsUI(): void {
	if (!dom.gameStatsEl) return;
	const snap = game.getSnapshot();
	let phaseLabel: string;
	let timeLabel: string;
	switch (snap.phase) {
		case 'idle':
			phaseLabel = '待开始';
			timeLabel = formatTime(snap.elapsedMs);
			break;
		case 'running':
			phaseLabel = '挑战中';
			timeLabel = formatTime(snap.elapsedMs);
			break;
		case 'finished':
			phaseLabel = '已完成';
			timeLabel = formatTime(snap.finishTimeMs);
			break;
	}
	const cpLabel = snap.checkpointCount > 0
		? `${snap.checkpointCount}(${snap.lastCheckpointName})`
		: '0';
	dom.gameStatsEl.innerHTML =
		`<div class="hud-row"><span class="hud-k">计时</span><span class="hud-v hud-split"><span>${phaseLabel} · ${timeLabel}</span><span class="hud-sub">CP ${escapeHtml(cpLabel)} · 死 ${snap.deaths}</span></span></div>`;
	// justDied 闪烁提示（500ms 后恢复）；色值取页面样式的 --err（index.html 的 <style> 块）
	if (game.consumeJustDied()) {
		dom.gameStatsEl.style.color = 'var(--err)';
		dom.gameStatsEl.style.fontWeight = 'bold';
		window.setTimeout(() => {
			if (dom.gameStatsEl) {
				dom.gameStatsEl.style.color = '';
				dom.gameStatsEl.style.fontWeight = '';
			}
		}, 500);
	}
}

// ---------------------------------------------------------------------------
// 输入绑定
// ---------------------------------------------------------------------------

function bindInput(canvas: HTMLCanvasElement): void {
	// 键盘绑定 window（canvas 无 tabindex 无法获焦，绑定 canvas 则 keydown/keyup 永不触发）
	keyboard.bind(window);

	// +use：F 键（按住不重复触发）。与 WASD 同口径，只在 Pointer Lock 锁定时生效；
	// 选靶由渲染器按相机视线完成，按钮/门走地图既有实体 I/O（不再单独加掩码位）。
	window.addEventListener('keydown', (event) => {
		if (event.code !== 'KeyF' || event.repeat || !pointerLock.isLocked()) return;
		const target = event.target as Element | null;
		if (target && typeof target.closest === 'function' && target.closest('input, textarea, select')) return;
		rendererMain?.usePressed();
	});

	// G 键：打开/关闭准星所指可交互实体的关联浮层（连锁信息不随 F 弹出）。
	window.addEventListener('keydown', (event) => {
		if (event.code !== 'KeyG' || event.repeat || !pointerLock.isLocked()) return;
		const target = event.target as Element | null;
		if (target && typeof target.closest === 'function' && target.closest('input, textarea, select')) return;
		rendererMain?.chainPressed();
	});

	// ESC：解锁态下先关关联抽屉、再关关联浮层（锁定时 ESC 由 Pointer Lock 自己处理）。
	// 关联浮层在指针锁定时不能点按钮，所以「解锁 → ESC 同时收起 UI」是主要键盘出口。
	window.addEventListener('keydown', (event) => {
		if (event.code !== 'Escape' || event.repeat || pointerLock.isLocked()) return;
		const target = event.target as Element | null;
		if (target && typeof target.closest === 'function' && target.closest('input, textarea, select')) return;
		if (rendererMain?.dismissInteractUi()) event.preventDefault();
	});

	// 鼠标移动：主线程渲染物理输入（灵敏度在此乘入；渲染 tick 同写 SAB 权威端）
	window.addEventListener('mousemove', (e) => {
		if (!pointerLock.isLocked()) return;
		// 回放中：设备输入被回放流覆盖——不喂鼠标，避免实时甩动污染复现
		if (inputReplaying) return;
		const r = mouseBuffer.process(e.movementX, e.movementY);
		if (!r) return;
		const mask = keyboard.getMask();
		// 灵敏度输入层应用：物理两端 sensitivity 固定 1，这里乘入角度增量后统一分发
		// （改灵敏度只改这个系数，双端物理用同一份已缩放输入 → 角度永不因灵敏度分叉）
		const { dx, dy } = layerMouseDelta(r.dx, r.dy, config.input.sensitivity);
		rendererMain?.feedInput(dx, dy, mask);
	});

	// Pointer Lock：点击 3D 区域请求锁定（**监听 document**，不是 canvas）。
	//
	// 2026-09-21 修：旧实现绑在 canvas 上 ⇒ 只要有浮层（缺失纹理弹窗、面板）盖住落点，点击事件就不冒泡到
	// canvas ⇒ **永远拿不到 pointer lock**，用户症状就是"debug 进去后转不动视角"（弹窗盖满画布时尤其明显）。
	// 现在只要点击目标不在 UI 内（面板 / 弹窗 / 按钮）就请求锁定；UI 内点击不抢锁定。
	//
	// 2026-10-16 修：命中表按「元素」列（`button, select, ...`）漏了两类落点——
	// ① 手风琴标题 `<summary>`（不是 button / label）→ 展开/收起的同时被判定为「点在画布上」；
	// ② 侧边栏里的空白与纯文本（`<p>` 提示段、行间留白、`#status` 等）→ 同样穿透。
	// 症状就是「点面板会穿透触发锁定画布」。容器级判据（`#sidebar` / `#topbar`）一次覆盖整块
	// 区域内的所有落点，元素级判据只作兜底（弹窗与未来新增的游离控件）。
	const UI_HIT_SELECTOR =
		'#sidebar, #topbar, #panel, #panelClose, .mt-modal, .mt-modal-box, .mt-actions, .mt-ok, ' +
		'button, select, input, textarea, label, summary, details, a, [data-ui-block-lock]';
	document.addEventListener('click', (e) => {
		if (!sceneReady || pointerLock.isLocked()) return;
		const target = e.target as Element | null;
		if (target && typeof target.closest === 'function' && target.closest(UI_HIT_SELECTOR)) return;
		// 结构性兜底：点击根本不在预览区（即落在页面其它 chrome 上）时也不抢锁定。
		const inPreview = target && typeof target.closest === 'function' && target.closest('#previewArea');
		if (!inPreview) return;
		void pointerLock.requestLock(canvas);
	});

	// Pointer Lock 状态变化
	pointerLock.onLockChange((locked) => {
		mouseBuffer.onLockChange(locked);
		keyboard.reset();
		wheelJumpPending = false;
		// 清主线程渲染物理残留输入（防 ESC 前最后输入/按住键残留）
		rendererMain?.clearPendingInput();
		// 准星 F/G 提示只在锁定时显示（未锁定状态下 F/G 也不响应）；
		// 关联浮层在解锁后保留，并允许鼠标操作列表（浮层底部有状态提示）。
		rendererMain?.setInteractHintsEnabled(locked);
		if (locked) {
			setStatus('Pointer Lock 已锁定。WASD 移动，鼠标视角，F 使用，G 关联，ESC 退出。', '');
		} else {
			setStatus('Pointer Lock 已解锁。关联浮层可用鼠标操作，ESC 逐层收起；点击画布重新锁定。', '');
		}
	});

	// 滚轮连跳（chasemod 风格 bhop）：Pointer Lock 锁定时滚轮触发 +jump 脉冲
	window.addEventListener('wheel', () => {
		if (!pointerLock.isLocked()) return;
		wheelJumpPending = true;
	}, { passive: true });

	// 窗口尺寸变化 → 主线程渲染器 resize
	window.addEventListener('resize', () => {
		rendererMain?.resize(canvas.clientWidth, canvas.clientHeight);
	});

	// 失焦：rAF 后台停摆会冻结 SAB 输入槽（I_KEYS 停在失焦前键位，Worker 权威
	// 模拟按旧键位继续移动）——立即显式写 keysMask=0 清权威键位（SAB 路径
	// Atomics.store(I_KEYS,0)；MsgState 回退 post input{keys:0}，共享层 addInput
	// 双通道同接口，与 game blur 修复同款）。退锁路径由下一帧输入循环写 0 兜底，
	// 此处针对的是后台标签页 rAF 暂停场景。
	window.addEventListener('blur', () => {
		keyboard.reset();
		sharedState?.addInput(0, 0, 0);
		rendererMain?.clearPendingInput();
	});
}

// ---------------------------------------------------------------------------
// UI 控件绑定
// ---------------------------------------------------------------------------

/** 面板偏好持久化键（input/hud/debug/lod/player 子集；物理参数由 Settings 另管）。 */
const UI_PREFS_KEY = 'vbsp:uiPrefs';

/**
 * UI 偏好结构版本：默认值变更时递增，加载时旧版本 ≠ 当前 → 丢弃旧持久化
 * （新默认覆盖旧设置），避免旧配置长期残留。
 */
const UI_PREFS_VERSION = 2;
/** 一次性无损迁移序号：把旧存档的 `predictiveBudget` 设为默认 true，不破坏用户其余偏好。 */
const OPTIMIZE_DEFAULT_MIG = 1;

/** 收集面板可调偏好（config 子集，序列化用）。 */
function collectUiPrefs(): Record<string, unknown> {
	return {
		__version: UI_PREFS_VERSION,
		optimizeDefaultMig: OPTIMIZE_DEFAULT_MIG,
		input: { ...config.input },
		hud: { ...config.hud, crosshair: { ...config.hud.crosshair } },
		debug: { ...config.debug },
		lod: { ...config.lod },
		player: { ...config.player },
		// 「优化处理」三个开关随 UI 偏好落盘（默认全关；刷新后保持，见 applyOptimizeFlags/loadUiPrefs）
		optimize: { ...config.optimize },
		texture: { ...config.texture },
	};
}

/** 保存面板偏好到 localStorage。 */
function saveUiPrefs(): void {
	try {
		localStorage.setItem(UI_PREFS_KEY, JSON.stringify(collectUiPrefs())); writeRenderPrefs({ textureQuality: config.texture.quality });
	} catch (err) {
		console.warn('[app] UI 偏好保存失败:', err);
	}
}

/** 加载面板偏好 → 合并到 config + 控件同步 + 双端发送。
 * 版本不匹配时：丢弃旧持久化（新默认值生效）并立即以新默认写回。 */
function loadUiPrefs(): void {
	try {
		const raw = localStorage.getItem(UI_PREFS_KEY);
		if (!raw) { config.texture.quality = readRenderPrefs().textureQuality; return; }
		const prefs = JSON.parse(raw) as Record<string, unknown>;
		if (prefs.__version !== UI_PREFS_VERSION) {
			console.warn(
				`[app] UI 偏好版本 ${String(prefs.__version)} → ${UI_PREFS_VERSION}，` +
					'丢弃旧设置，采用新默认值。',
			);
			saveUiPrefs();
			return;
		}
		const merge = (section: keyof RuntimeConfig, patch: unknown): void => {
			if (!patch || typeof patch !== 'object') return;
			applyConfigPatch(config, section, patch as Record<string, unknown>);
		};
		merge('input', prefs.input);
		merge('hud', prefs.hud);
		merge('debug', prefs.debug);
		merge('lod', prefs.lod);
		merge('player', prefs.player);
		merge('optimize', prefs.optimize);
		merge('texture', prefs.texture); config.texture.quality = readRenderPrefs().textureQuality;
		if (prefs.optimizeDefaultMig !== OPTIMIZE_DEFAULT_MIG) {
			config.optimize.predictiveBudget = true;
			saveUiPrefs();
		}
	} catch (err) {
		console.warn('[app] UI 偏好加载失败:', err);
	}
}

/**
 * 把 `config.optimize` 整段写进共享运行时开关（`src/renderer-shared/config/optimize-flags.ts`）。
 * 面板勾选、启动回填两处都走这里；`water.ts` / `post-fx.ts` 每帧读 `optimizeFlag()` 即时生效。
 *
 * 不经过 `configSync`：debug 的段清单是静态契约（`src/scripts/check-config-sync-contract.mjs`
 * 锁定启动 5 段 / 载图 7 段），且这些开关只作用主线程渲染，不需要下发给物理 Worker。
 */
function applyOptimizeFlags(): void {
	setOptimizeFlags(config.optimize);
}

// ── 共享渲染面板（T-686）────────────────────────────────────────────────────────
// 控件清单在 src/renderer-shared/config/render-panel-spec.ts（三端共用）；这里只管「落到哪 + 怎么施加」。
// 本端已手写的同项（光照模式 / 纹理画质 / 视距上限 / 近平面 / 环境光强度）不在面板里重复。

/** 装配共享渲染面板：读值 / 写值 / 复位 / 写后施加。 */
/** 共享面板句柄（载图后调 sync() 刷新顶部「未载图」状态行）。 */
let renderPanelHandle: { sync: () => void } | null = null;

function setupRenderPanel(): void {
	const host = document.getElementById('renderPanel');
	if (!host) return;
	const debugHost = document.getElementById('renderDebugPanel');
	const baseApi: Omit<RenderPanelApi, 'groups' | 'hasMap' | 'hideItemNotes'> = {
		app: 'debug',
		read(item) {
			if (item.global) {
				return Boolean((globalThis as Record<string, unknown>)[item.global]);
			}
			return item.pref ? readPrefsField(readRenderPrefs(), item.pref) : 0;
		},
		write(item, value) {
			if (item.global) {
				(globalThis as Record<string, unknown>)[item.global] = value;
				return;
			}
			if (!item.pref) return;
			const next = writeRenderPrefs(prefsPathPatch(item.pref, value));
			// 施加：光照/模式/extras 走共享施加口；排查开关单独装回；剔除距离与 FOV 有各自的活动口
			applyRenderPrefs(next);
			applyRenderDebugSwitches(next.debug);
			if (item.pref === 'culling.distance') rendererMain?.setCullDistance(Number(value));
			if (item.pref === 'camera.fov') rendererMain?.setFov(Number(value));
		},
		reset(item) {
			if (item.global) {
				(globalThis as Record<string, unknown>)[item.global] = false;
				return;
			}
			if (!item.pref) return;
			const def = readPrefsField(defaultRenderPrefs(), item.pref);
			const next = writeRenderPrefs(prefsPathPatch(item.pref, def));
			applyRenderPrefs(next);
			applyRenderDebugSwitches(next.debug);
			if (item.pref === 'culling.distance') rendererMain?.setCullDistance(Number(def));
			if (item.pref === 'camera.fov') rendererMain?.setFov(Number(def));
		},
		afterWrite(item) {
			if (item.apply !== 'live') {
				console.info('[render-panel] ' + item.label + '：' + (item.apply === 'reload' ? '刷新页面后生效' : '重新加载地图后生效'));
			}
			// **重载类改完自动重建地图**（owner 清单 P2-①）：不再需要用户自己去刷一次。
			// apply === 'reload' 的那些**不自动做** —— 那是整页刷新，会把当前载入的地图、回放与面板状态
			// 全丢掉，代价远大于收益，仍按小字提示走人工。
			if (item.apply === 'rebuild') scheduleMapReload();
		},
	};
	const mainHandle = buildRenderPanel(host, {
		...baseApi,
		hasMap: () => teleportMapName !== '',
		groups: ['光照', '材质与法线', '剔除与相机', '雾'],
	});
	const debugHandle = debugHost
		? buildRenderPanel(debugHost, {
				...baseApi,
				groups: ['排查·光照', '排查·材质'],
				hideItemNotes: true,
			})
		: null;
	renderPanelHandle = {
		sync: () => {
			mainHandle.sync();
			debugHandle?.sync();
		},
	};
}

/** 应用准星风格到 DOM（CSS 变量 + 可见性 + 描边/中心点）。 */
function applyCrosshairStyle(): void {
	const el = dom.crosshairEl;
	if (!el) return;
	const c = config.hud.crosshair;
	const s = el.style;
	s.setProperty('--ch-color', c.color);
	s.setProperty('--ch-size', `${c.size}px`);
	s.setProperty('--ch-thickness', `${c.thickness}px`);
	s.setProperty('--ch-gap', `${c.gap}px`);
	el.classList.toggle('hidden', !config.hud.showCrosshair);
	el.querySelectorAll('.ch-line').forEach((line) => {
		line.classList.toggle('outline', c.outline);
	});
	const dot = el.querySelector('.ch-dot') as HTMLElement | null;
	if (dot) dot.style.display = c.dot ? 'block' : 'none';
}

/** 同步 debug 性能预设按钮高亮。 */
function syncDebugOptimizePresets(): void {
	const host = document.getElementById('debugOptPresets');
	if (!host) return;
	const matched = matchOptimizePreset(config.optimize);
	host.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
		btn.classList.toggle('active', btn.dataset.preset === matched);
	});
}

/** 同步面板控件值（config → 控件；启动/偏好加载后调用）。 */
function syncPrefsControls(): void {
	const setNum = (id: string, val: number): void => {
		const el = document.getElementById(id) as HTMLInputElement | null;
		// 正在输入的框不回写：否则会把用户的光标顶回开头（owner 2026-10-16：输入小数时变成 |66）
		if (el && document.activeElement !== el) el.value = String(val);
	};
	const setChk = (id: string, val: boolean): void => {
		const el = document.getElementById(id) as HTMLInputElement | null;
		if (el) el.checked = val;
	};
	setNum('mouseSens', config.input.sensitivity);
	setNum('yawBindSpeed', config.input.yawBindSpeed);
	setNum('pitchLimit', config.input.pitchLimit);
	setNum('cullDistance', config.lod.cullDistance);
	setChk('showSolids', config.debug.showSolids);
	setChk('showTriggers', config.debug.showTriggers);
	setChk('showPlaneInfo', config.debug.showPlaneInfo);
	// 「优化处理」：config（默认/落盘恢复值）→ 复选框
	setChk('optWaterRtReuse', config.optimize.waterRtReuse);
	setChk('optBloomDirect', config.optimize.bloomDirect);
	setChk('optMirrorLowRes', config.optimize.mirrorLowRes);
	setChk('optSkipWaterRt', config.optimize.skipWaterRt);
	setChk('optSkipBloom', config.optimize.skipBloom);
	setChk('optSkip3dSkybox', config.optimize.skip3dSkybox);
	setChk('optSkipDecorEffects', config.optimize.skipDecorEffects);
	setChk('optPredictiveBudget', config.optimize.predictiveBudget);
	syncDebugOptimizePresets();
	if (dom.hudVisibleChk) dom.hudVisibleChk.checked = config.hud.visible;
	if (dom.showCrosshairChk) dom.showCrosshairChk.checked = config.hud.showCrosshair;
	if (dom.chColor) dom.chColor.value = config.hud.crosshair.color;
	setNum('chSize', config.hud.crosshair.size);
	setNum('chThickness', config.hud.crosshair.thickness);
	setNum('chGap', config.hud.crosshair.gap);
	if (dom.chOutlineChk) dom.chOutlineChk.checked = config.hud.crosshair.outline;
	if (dom.chDotChk) dom.chDotChk.checked = config.hud.crosshair.dot;
	if (dom.hudEl) dom.hudEl.style.display = config.hud.visible ? '' : 'none';
	if (dom.planeInfoEl) dom.planeInfoEl.classList.toggle('hidden', !config.debug.showPlaneInfo);
}

/** 全部 UI 控件绑定（文件选择/面板/传送点/准星/显示设置）。 */
function bindUI(): void {
	initPhysicsPanel();
	// 持久化恢复放在面板建好之后：逐项下发后面板会收到 snapshot 并显示「手动」来源。
	restorePhysicsParamPrefs();
	// task-95：计算帧率上限默认值（固定 1000Hz；历史手动值优先，见 applyDefaultComputeCap）
	applyDefaultComputeCap();
	// 文件选择器路径不能先 requestFullscreen：全屏请求会消耗本次手势的激活，
	// input.click() 就打不开 picker；而 picker 一开又会退全屏。载入成功后给一个
	// 「进入全屏」按钮（click 是新的可信手势）。拖放路径在 drop 里直接全屏。
	dom.fileInput?.addEventListener('change', async (e) => {
		const input = e.target as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		await handleBspFile(file);
		input.value = '';
		if (sceneReady) offerFullscreenAfterLoad();
	});

	window.addEventListener('dragover', (e) => {
		if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
	});
	window.addEventListener('drop', (e) => {
		const file = e.dataTransfer?.files?.[0];
		if (!file) return;
		e.preventDefault();
		if (!/\.bsp$/i.test(file.name)) return;
		requestAppFullscreen();
		void handleBspFile(file).then(() => {
			if (sceneReady) offerFullscreenAfterLoad();
		});
	});

	// 物理模式：physics/noclip（立即生效双端）
	dom.physicsModeSelect?.addEventListener('change', (e) => {
		const mode = (e.target as HTMLSelectElement).value as 'noclip' | 'physics';
		applyConfigPatch(config, 'physics', { mode });
		inputBridge?.sendConfig('physics', { mode });
		rendererMain?.setPredictionNoclip(mode === 'noclip');
	});

	// 碰撞来源（加载地图时生效；切换后需重新加载）
	dom.colliderSourceSelect?.addEventListener('change', (e) => {
		const v = (e.target as HTMLSelectElement).value as 'auto' | 'visual' | 'phy';
		applyConfigPatch(config, 'physics', { colliderSource: v });
		inputBridge?.sendConfig('physics', { colliderSource: v });
		setStatus('碰撞来源已切换，重新加载地图后生效。', '');
	});

	// PVS 区域着色：当前 cluster 红、可见 cluster 各一色、不可见暗灰（开启期间不按 PVS 剔除）
	dom.pvsRegionsChk?.addEventListener('change', () => {
		const on = dom.pvsRegionsChk?.checked === true;
		const applied = rendererMain?.setPvsRegionOverlay(on) ?? false;
		if (on && !applied) setStatus('PVS 区域着色：地图尚未加载或无 PVS 数据。', 'error');
	});

	// 物理 tick 率只在「力学参数」面板行（PARAM_DEFS 的 tickRate）维护，避免两套控件互不同步。

	// 鼠标灵敏度（cs-movement 乘数：有效灵敏度 = sensitivity * m_yaw 0.022 deg/px）
	dom.mouseSensRange?.addEventListener('input', (e) => {
		const val = parseFloat((e.target as HTMLInputElement).value);
		if (dom.mouseSensNum && Number.isFinite(val)) dom.mouseSensNum.value = String(val);
		config.input.sensitivity = val;
		inputBridge?.sendConfig('input', { sensitivity: val });
		saveUiPrefs();
	});
	dom.mouseSensNum?.addEventListener('input', () => softValidateNum(dom.mouseSensNum));
	dom.mouseSensNum?.addEventListener('change', (e) => {
		const raw = parseFloat((e.target as HTMLInputElement).value);
		if (!Number.isFinite(raw)) return;
		const val = Math.min(5, Math.max(0.1, raw)); // 夹取只在提交时做，且用夹取后的值（原先滑块夹、config 存原值，两边不一致）
		if (dom.mouseSensRange) dom.mouseSensRange.value = String(val);
		if (dom.mouseSensNum) dom.mouseSensNum.value = String(val);
		config.input.sensitivity = val;
		inputBridge?.sendConfig('input', { sensitivity: val });
		saveUiPrefs();
	});

	// Q/E 键 yaw 旋转速度（度/秒）
	dom.yawBindSpeedRange?.addEventListener('input', (e) => {
		const val = parseFloat((e.target as HTMLInputElement).value);
		if (dom.yawBindSpeedNum && Number.isFinite(val)) dom.yawBindSpeedNum.value = String(val);
		applyConfigPatch(config, 'input', { yawBindSpeed: val });
		inputBridge?.sendConfig('input', { yawBindSpeed: val });
		saveUiPrefs();
	});
	dom.yawBindSpeedNum?.addEventListener('input', () => softValidateNum(dom.yawBindSpeedNum));
	dom.yawBindSpeedNum?.addEventListener('change', (e) => {
		const raw = parseFloat((e.target as HTMLInputElement).value);
		if (!Number.isFinite(raw)) return;
		const val = Math.min(720, Math.max(0, raw));
		if (dom.yawBindSpeedRange) dom.yawBindSpeedRange.value = String(val);
		if (dom.yawBindSpeedNum) dom.yawBindSpeedNum.value = String(val);
		applyConfigPatch(config, 'input', { yawBindSpeed: val });
		inputBridge?.sendConfig('input', { yawBindSpeed: val });
		saveUiPrefs();
	});

	// 俯仰角限制（相机 pitch clamp，度；渲染端即时生效 + Worker 协议同步）
	bindSlider(dom.pitchLimitRange, dom.pitchLimitNum, (v) => {
		applyConfigPatch(config, 'input', { pitchLimit: v });
		rendererMain?.applyConfigPatch('input', { pitchLimit: v });
		inputBridge?.sendConfig('input', { pitchLimit: v });
		saveUiPrefs();
	}, (v) => v);

	// 视距剔除距离（渲染器实时生效 + Worker 协议兼容保留）
	// **必须同时写渲染偏好**：载图（含回放换图、重生）时 `RenderSession` 是按
	// `readRenderPrefs().culling.distance` 重新设剔除距离的；只写 UI 偏好的话，
	// 下一次载图会退回自动档（PVS 开 = 18000），用户设的 2000 就丢了。
	// 2026-11-16 实测：同一段 47s 飞行，末尾 12 等分段 p50 从 6.2ms（18000）回到 3.13ms（2000）。
	const persistCullDistance = (val: number): void => {
		writeRenderPrefs(prefsPathPatch('culling.distance', val));
	};
	dom.cullDistRange?.addEventListener('input', (e) => {
		const val = parseFloat((e.target as HTMLInputElement).value);
		if (dom.cullDistNum && Number.isFinite(val)) dom.cullDistNum.value = String(val);
		applyConfigPatch(config, 'lod', { cullDistance: val });
		rendererMain?.setCullDistance(val);
		inputBridge?.sendSetCullDistance(val);
		if (Number.isFinite(val)) persistCullDistance(val);
		saveUiPrefs();
	});
	dom.cullDistNum?.addEventListener('input', () => softValidateNum(dom.cullDistNum));
	dom.cullDistNum?.addEventListener('change', (e) => {
		const raw = parseFloat((e.target as HTMLInputElement).value);
		if (!Number.isFinite(raw)) return;
		const max = parseFloat(dom.cullDistRange?.max ?? '100000');
		// 0 = 全加载（不按距离藏块）；正值才按块表面距离剔除
		const val = Math.min(max, Math.max(0, raw));
		if (dom.cullDistRange) dom.cullDistRange.value = String(val);
		if (dom.cullDistNum) dom.cullDistNum.value = String(val);
		applyConfigPatch(config, 'lod', { cullDistance: val });
		rendererMain?.setCullDistance(val);
		inputBridge?.sendSetCullDistance(val);
		persistCullDistance(val);
		saveUiPrefs();
	});

	// 重生：检查点回退优先（无检查点 = 纯 Rust 重生到初始出生点）
	dom.respawnBtn?.addEventListener('click', () => {
		const cp = game.getRespawnPos();
		if (cp) {
			const pos: [number, number, number] = [cp.pos.x, cp.pos.y, cp.pos.z];
			const yawDeg = (cp.yaw * 180) / Math.PI;
			rendererMain?.teleportToPos(pos, yawDeg);
			inputBridge?.sendTeleportToPos(pos, yawDeg);
			rendererMain?.resetTo(pos, yawDeg);
			setStatus('已退回到最后检查点。', 'success');
			return;
		}
		rendererMain?.respawn();
		inputBridge?.sendRespawn();
		// 纯 Rust 重生后双端归零（防权威帧把重生位置拉回）
		const st = rendererMain?.getCurrentState();
		if (st) rendererMain?.resetTo([st.pos.x, st.pos.y, st.pos.z], st.yaw, st.pitch);
	});

	// Spawn 选择（input + change 双监听：重选当前值/部分浏览器只触发 input 时
	// 也能响应；去重防重复传送——同步自主项目修复）。
	// 注意：必须双端同步（主线程预测物理 + Worker 权威物理）+ resetTo——
	// 只传主线程时权威帧 >200 兜底会把传送点拉回（"传送初始点出现问题"根因）。
	const onSpawnPick = (idx: number): void => {
		if (idx === lastTeleportIdx || Number.isNaN(idx)) return;
		lastTeleportIdx = idx;
		inputBridge?.sendTeleport(idx);
		rendererMain?.teleportToSpawn(idx);
		const st = rendererMain?.getCurrentState();
		if (st) rendererMain?.resetTo([st.pos.x, st.pos.y, st.pos.z], st.yaw, st.pitch);
	};
	dom.spawnSelect?.addEventListener('change', (e) => {
		onSpawnPick(parseInt((e.target as HTMLSelectElement).value, 10));
	});
	dom.spawnSelect?.addEventListener('input', (e) => {
		onSpawnPick(parseInt((e.target as HTMLSelectElement).value, 10));
	});

	// 捕获当前位置为自定义传送点（主线程本地 state()）
	dom.capturePosBtn?.addEventListener('click', () => {
		if (!sceneReady) {
			setStatus('场景尚未就绪，请先加载地图。', 'error');
			return;
		}
		if (!teleportMapName) {
			setStatus('未识别当前地图名称，无法保存传送点。', 'error');
			return;
		}
		const st = rendererMain?.getCurrentState();
		if (!st) {
			setStatus('物理未就绪，无法获取位置。', 'error');
			return;
		}
		const list = addCustomTeleport(teleportMapName, {
			name: `位置 ${st.pos.x.toFixed(0)},${st.pos.y.toFixed(0)},${st.pos.z.toFixed(0)}`,
			pos: [st.pos.x, st.pos.y, st.pos.z],
			yaw: st.yaw,
		});
		renderCustomTeleports(list);
		setStatus(
			`已保存当前位置 (${st.pos.x.toFixed(0)},${st.pos.y.toFixed(0)},${st.pos.z.toFixed(0)}) 为传送点。`,
			'success',
		);
	});

	// 手动添加传送点表单
	dom.addTeleportBtn?.addEventListener('click', () => {
		if (!sceneReady || !inputBridge) {
			setStatus('场景尚未就绪，请先加载地图。', 'error');
			return;
		}
		if (!teleportMapName) {
			setStatus('未识别当前地图名称，无法添加传送点。', 'error');
			return;
		}
		const form = dom.addTeleportForm;
		if (!form) return;
		const showing = form.style.display !== 'none';
		form.style.display = showing ? 'none' : 'flex';
		if (!showing) dom.tpX?.focus();
	});
	dom.addTeleportForm?.addEventListener('submit', (e) => {
		e.preventDefault();
		if (!teleportMapName) return;
		if (!sceneReady) {
			setStatus('场景尚未就绪，请先加载地图。', 'error');
			return;
		}
		const x = dom.tpX ? Number(dom.tpX.value) : NaN;
		const y = dom.tpY ? Number(dom.tpY.value) : NaN;
		const z = dom.tpZ ? Number(dom.tpZ.value) : NaN;
		if (![x, y, z].every((n) => Number.isFinite(n))) {
			setStatus('X / Y / Z 三个框都必须填有效数字。', 'error');
			return;
		}
		const rawYaw = dom.tpYaw?.value?.trim() ?? '';
		let yaw: number | null = null;
		if (rawYaw !== '') {
			const yv = Number(rawYaw);
			if (!Number.isFinite(yv)) {
				setStatus('yaw 必须是数字。', 'error');
				return;
			}
			yaw = ((yv % 360) + 360) % 360;
		}
		const name = (dom.tpName?.value ?? '').trim() || fmtPos([x, y, z]);
		const list = addCustomTeleport(teleportMapName, { name, pos: [x, y, z], yaw });
		renderCustomTeleports(list);
		if (dom.tpX) dom.tpX.value = '';
		if (dom.tpY) dom.tpY.value = '';
		if (dom.tpZ) dom.tpZ.value = '';
		if (dom.tpName) dom.tpName.value = '';
		if (dom.tpYaw) dom.tpYaw.value = '';
		if (dom.addTeleportForm) dom.addTeleportForm.style.display = 'none';
		setStatus(`已添加传送点 (${x.toFixed(0)},${y.toFixed(0)},${z.toFixed(0)})。`, 'success');
	});
	dom.tpCancel?.addEventListener('click', () => {
		if (dom.tpX) dom.tpX.value = '';
		if (dom.tpY) dom.tpY.value = '';
		if (dom.tpZ) dom.tpZ.value = '';
		if (dom.tpName) dom.tpName.value = '';
		if (dom.tpYaw) dom.tpYaw.value = '';
		if (dom.addTeleportForm) dom.addTeleportForm.style.display = 'none';
	});

	// 自定义传送点列表操作（go = 双端传送 + resetTo；delete = 移除）
	dom.customTeleportList?.addEventListener('click', (e) => {
		const target = (e.target as HTMLElement).closest('button');
		if (!target) return;
		const id = target.dataset.tpId;
		if (!id || !teleportMapName) return;
		const action = target.dataset.action;
		if (action === 'go') {
			const list = loadCustomTeleports(teleportMapName);
			const tp = list.find((t) => t.id === id);
			if (tp) {
				inputBridge?.sendTeleportToPos(tp.pos, tp.yaw ?? undefined);
				rendererMain?.teleportToPos(tp.pos, tp.yaw ?? undefined);
				const st = rendererMain?.getCurrentState();
				if (st) rendererMain?.resetTo([st.pos.x, st.pos.y, st.pos.z], st.yaw, st.pitch);
				setStatus(`传送到「${tp.name}」(${fmtPos(tp.pos)})。`, 'success');
			}
		} else if (action === 'delete') {
			const list = removeCustomTeleport(teleportMapName, id);
			renderCustomTeleports(list);
		}
	});

	// HUD 可见性
	dom.hudVisibleChk?.addEventListener('change', (e) => {
		const visible = (e.target as HTMLInputElement).checked;
		if (dom.hudEl) dom.hudEl.style.display = visible ? '' : 'none';
		applyConfigPatch(config, 'hud', { visible });
		inputBridge?.sendConfig('hud', { visible });
		saveUiPrefs();
	});

	// 准星可见性
	dom.showCrosshairChk?.addEventListener('change', (e) => {
		const visible = (e.target as HTMLInputElement).checked;
		if (dom.crosshairEl) {
			dom.crosshairEl.classList.toggle('hidden', !visible);
		}
		applyConfigPatch(config, 'hud', { showCrosshair: visible });
		inputBridge?.sendConfig('hud', { showCrosshair: visible });
		saveUiPrefs();
	});

	// 准星风格化（颜色/尺寸/粗细/间隙/描边/中心点）
	const bindCh = (
		range: HTMLInputElement | null,
		num: HTMLInputElement | null,
		apply: (v: number) => void,
	): void => {
		const onRange = (): void => {
			if (!range) return;
			const v = parseFloat(range.value);
			if (num) num.value = String(v);
			apply(v);
		};
		const onNum = (): void => {
			if (!num) return;
			const v = parseFloat(num.value);
			if (Number.isNaN(v)) return;
			if (range) range.value = String(v);
			apply(v);
		};
		range?.addEventListener('input', onRange);
		num?.addEventListener('change', onNum);
	};
	const applyCh = (): void => {
		applyCrosshairStyle();
		saveUiPrefs();
	};
	dom.chColor?.addEventListener('input', () => {
		applyConfigPatch(config, 'hud', { crosshair: { ...config.hud.crosshair, color: dom.chColor!.value } });
		applyCh();
	});
	bindCh(dom.chSizeRange, dom.chSizeNum, (v) => {
		applyConfigPatch(config, 'hud', { crosshair: { ...config.hud.crosshair, size: v } });
		applyCh();
	});
	bindCh(dom.chThicknessRange, dom.chThicknessNum, (v) => {
		applyConfigPatch(config, 'hud', { crosshair: { ...config.hud.crosshair, thickness: v } });
		applyCh();
	});
	bindCh(dom.chGapRange, dom.chGapNum, (v) => {
		applyConfigPatch(config, 'hud', { crosshair: { ...config.hud.crosshair, gap: v } });
		applyCh();
	});
	dom.chOutlineChk?.addEventListener('change', (e) => {
		applyConfigPatch(config, 'hud', { crosshair: { ...config.hud.crosshair, outline: (e.target as HTMLInputElement).checked } });
		applyCh();
	});
	dom.chDotChk?.addEventListener('change', (e) => {
		applyConfigPatch(config, 'hud', { crosshair: { ...config.hud.crosshair, dot: (e.target as HTMLInputElement).checked } });
		applyCh();
	});

	// 纹理画质（mosaic 切换：渲染器实时替换贴图）
	dom.textureQualityRadios.forEach((radio) => {
		radio.addEventListener('change', () => {
			if (!radio.checked) return;
			const quality = radio.value as 'original' | 'mini';
			applyConfigPatch(config, 'texture', { quality });
			rendererMain?.applyConfigPatch('texture', { quality });
			saveUiPrefs();
		});
	});

	// 光照模式（预烘焙 / 纯纹理）：**运行期 uniform 切换**，立即生效、不重建场景、不打断视角与操作。
	// 语义是"移动时的渲染速度"旋钮（见面板小字），不是进图速度开关。
	dom.lightingModeRadios.forEach((radio) => {
		radio.addEventListener('change', () => {
			if (!radio.checked) return;
			const mode = radio.value as 'baked' | 'texture';
			applyConfigPatch(config, 'lighting', { mode });
			rendererMain?.setLightingMode(mode);
			saveUiPrefs();
		});
	});

	// vhv 线性（去伽马）：只改共享 uniform，下一次绘制即生效；默认关，不改既有观感。
	// 语义见 `src/renderer-shared/shader/lightmap-shader.ts` 的 `vhvLinearUniform`。
	dom.vhvLinearChk?.addEventListener('change', () => {
		rendererMain?.setVhvLinear(dom.vhvLinearChk?.checked === true);
	});

	// 缺失纹理确认弹窗关闭（两个入口：确认按钮 / 点击背板）。
	//
	// 2026-09-21 修：弹窗是**全屏浮层**（`position: fixed; inset: 0`）⇒ 盖住整个画布，
	// 只有点「知道了，继续」才能回到 3D 视图；用户不知道这一层时症状就是"进 debug 后转不动视角"。
	// 现在点弹窗外的任何位置也关闭（点背板 = 取消），且背板点击不触发锁定（见上面的 UI 命中表），
	// 关掉后再点画面即可锁定。
	dom.missingTexturesOk?.addEventListener('click', () => {
		dom.missingTexturesModal?.classList.add('hidden');
	});
	dom.missingTexturesModal?.addEventListener('click', (e) => {
		if (e.target === dom.missingTexturesModal) dom.missingTexturesModal?.classList.add('hidden');
	});

	// 显示设置：碰撞箱/传送触发器/准星信息
	dom.showSolidsChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyConfigPatch(config, 'debug', { showSolids: enabled });
		rendererMain?.applyConfigPatch('debug', { showSolids: enabled });
		inputBridge?.sendConfig('debug', { showSolids: enabled });
		saveUiPrefs();
	});
	bindSlider(dom.brushViewDistanceRange, dom.brushViewDistanceNum, (v) => {
		applyConfigPatch(config, 'debug', { brushViewDistance: v });
		rendererMain?.applyConfigPatch('debug', { brushViewDistance: v });
		inputBridge?.sendConfig('debug', { brushViewDistance: v });
		saveUiPrefs();
	}, (v) => Math.round(v / 64) * 64);
	dom.showTriggersChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyConfigPatch(config, 'debug', { showTriggers: enabled });
		rendererMain?.applyConfigPatch('debug', { showTriggers: enabled });
		inputBridge?.sendConfig('debug', { showTriggers: enabled });
		saveUiPrefs();
	});
	// 触发区线框按语义拆成三类：传送触发器（共享 config）/ 加速板 / 其它实体 trigger
	// （后两类是会话内开关，由 renderer 自己持久化）。改任一实体类开关时把两类一起下发，
	// 因为 renderer 的接口是成对的。
	const applyEntityTriggerVisibility = (): void => {
		rendererMain?.setEntityTriggerVisibility(
			dom.showPushTriggersChk?.checked ?? true,
			dom.showOtherTriggersChk?.checked ?? true,
		);
	};
	dom.showPushTriggersChk?.addEventListener('change', applyEntityTriggerVisibility);
	dom.showOtherTriggersChk?.addEventListener('change', applyEntityTriggerVisibility);
	bindSlider(dom.triggerViewDistanceRange, dom.triggerViewDistanceNum, (v) => {
		applyConfigPatch(config, 'debug', { triggerViewDistance: v });
		rendererMain?.applyConfigPatch('debug', { triggerViewDistance: v });
		inputBridge?.sendConfig('debug', { triggerViewDistance: v });
		saveUiPrefs();
	}, (v) => Math.round(v / 64) * 64);
	dom.showPlaneInfoChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyConfigPatch(config, 'debug', { showPlaneInfo: enabled });
		rendererMain?.applyConfigPatch('debug', { showPlaneInfo: enabled });
		inputBridge?.sendConfig('debug', { showPlaneInfo: enabled });
		if (dom.planeInfoEl) dom.planeInfoEl.classList.toggle('hidden', !enabled);
		saveUiPrefs();
	});

	// 显示设置：模型三角形线框（.phy 橙 / 可视网格紫）独立开关 + 可视距离滑块
	const applyTriDebug = (patch: Record<string, unknown>): void => {
		applyConfigPatch(config, 'debug', patch);
		rendererMain?.applyConfigPatch('debug', patch);
		inputBridge?.sendConfig('debug', patch);
		saveUiPrefs();
	};
	dom.showBevelChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyTriDebug({ showBevel: enabled });
	});
	dom.showPhyBevelChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyTriDebug({ showPhyBevel: enabled });
	});
	dom.showPhyChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyTriDebug({ showPhy: enabled });
	});
	dom.showVisChk?.addEventListener('change', (e) => {
		const enabled = (e.target as HTMLInputElement).checked;
		applyTriDebug({ showVis: enabled });
	});
	bindSlider(dom.phyViewDistanceRange, dom.phyViewDistanceNum, (v) => {
		applyTriDebug({ phyViewDistance: v });
	}, (v) => Math.round(v / 64) * 64);
	bindSlider(dom.visViewDistanceRange, dom.visViewDistanceNum, (v) => {
		applyTriDebug({ visViewDistance: v });
	}, (v) => Math.round(v / 64) * 64);

	// 侧栏手风琴一键展开 / 收起
	document.getElementById('expandAllAccBtn')?.addEventListener('click', () => {
		document.querySelectorAll<HTMLDetailsElement>('#sidebar > details').forEach((d) => { d.open = true; });
	});
	document.getElementById('collapseAllAccBtn')?.addEventListener('click', () => {
		document.querySelectorAll<HTMLDetailsElement>('#sidebar > details').forEach((d) => { d.open = false; });
	});

	// 「优化处理」：8 项开关与 3 档预设双向联动（勾选 → config.optimize → 共享运行时开关 + 落盘）。
	// 唯一施加口是 setOptimizeFlags：water.ts / post-fx.ts 每帧读 optimizeFlag() 即时生效，
	// 不重建场景/材质，也不下发 Worker（纯主线程渲染开关）。
	const applyOptimizePatch = (patch: Record<string, boolean>): void => {
		applyConfigPatch(config, 'optimize', patch);
		applyOptimizeFlags();
		syncDebugOptimizePresets();
		saveUiPrefs();
	};
	document.getElementById('debugOptPresets')?.addEventListener('click', (e) => {
		const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-preset]');
		const id = btn?.dataset.preset;
		const preset = OPTIMIZE_PRESETS.find((p) => p.id === id);
		if (!preset) return;
		applyConfigPatch(config, 'optimize', { ...preset.flags });
		applyOptimizeFlags();
		syncPrefsControls();
		saveUiPrefs();
	});
	dom.optWaterRtReuseChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ waterRtReuse: (e.target as HTMLInputElement).checked });
	});
	dom.optBloomDirectChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ bloomDirect: (e.target as HTMLInputElement).checked });
	});
	dom.optMirrorLowResChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ mirrorLowRes: (e.target as HTMLInputElement).checked });
	});
	dom.optSkipWaterRtChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ skipWaterRt: (e.target as HTMLInputElement).checked });
	});
	dom.optSkipBloomChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ skipBloom: (e.target as HTMLInputElement).checked });
	});
	dom.optSkip3dSkyboxChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ skip3dSkybox: (e.target as HTMLInputElement).checked });
	});
	dom.optSkipDecorEffectsChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ skipDecorEffects: (e.target as HTMLInputElement).checked });
	});
	dom.optPredictiveBudgetChk?.addEventListener('change', (e) => {
		applyOptimizePatch({ predictiveBudget: (e.target as HTMLInputElement).checked });
	});

	// 「增强插件（实验）」：默认全关；勾选 → EnhanceHost.setEnabled（落盘 + 动态 import + 订阅实体事件）。
	// 与「优化处理」不同，这里没有每帧读的共享 flag：关闭时插件根本没加载，事件 sink 为 null。
	if (dom.enhRuntimeTeleportChk) {
		dom.enhRuntimeTeleportChk.checked = enhanceHost?.isEnabled('runtime-teleport') ?? false;
		dom.enhRuntimeTeleportChk.addEventListener('change', (e) => {
			enhanceHost?.setEnabled('runtime-teleport', (e.target as HTMLInputElement).checked);
			refreshEnhanceStatusLines();
		});
	}
	if (dom.enhBrushVisibilityChk) {
		dom.enhBrushVisibilityChk.checked = enhanceHost?.isEnabled('brush-visibility') ?? false;
		dom.enhBrushVisibilityChk.addEventListener('change', (e) => {
			enhanceHost?.setEnabled('brush-visibility', (e.target as HTMLInputElement).checked);
			refreshEnhanceStatusLines();
		});
	}
	if (dom.enhPropAppearanceChk) {
		dom.enhPropAppearanceChk.checked = enhanceHost?.isEnabled('prop-appearance') ?? false;
		dom.enhPropAppearanceChk.addEventListener('change', (e) => {
			enhanceHost?.setEnabled('prop-appearance', (e.target as HTMLInputElement).checked);
			refreshEnhanceStatusLines();
		});
	}
	if (dom.enhDamageHealthChk) {
		dom.enhDamageHealthChk.checked = enhanceHost?.isEnabled('damage-health') ?? false;
		dom.enhDamageHealthChk.addEventListener('change', (e) => {
			enhanceHost?.setEnabled('damage-health', (e.target as HTMLInputElement).checked);
			refreshEnhanceStatusLines();
		});
	}
	if (dom.enhFadeScreenChk) {
		dom.enhFadeScreenChk.checked = enhanceHost?.isEnabled('fade-screen') ?? false;
		dom.enhFadeScreenChk.addEventListener('change', (e) => {
			enhanceHost?.setEnabled('fade-screen', (e.target as HTMLInputElement).checked);
			refreshEnhanceStatusLines();
		});
	}
	refreshEnhanceStatusLines();

	// 近平面自适应参数（滑块 ↔ 输入框双向同步 + 渲染器实时生效）
	bindNearParamControls();
}

/**
 * 滑块 ↔ 数字输入框双向同步绑定（round 统一取整；apply 实时回调）。
 */
/**
 * 数字框「输入中只软校验」：越界 / 非数字时打 `rp-invalid`，**不改值、不夹取、不回写文本**。
 * 提交语义由各自的 `change` 处理（owner 2026-10-16：输入 "6" 想打 64 时不许当场被夹成下限）。
 */
function softValidateNum(el: HTMLInputElement | null | undefined): void {
	if (!el) return;
	const raw = el.value.trim();
	const v = Number(raw);
	const min = el.min === '' ? -Infinity : Number(el.min);
	const max = el.max === '' ? Infinity : Number(el.max);
	el.classList.toggle('rp-invalid', raw === '' || !Number.isFinite(v) || v < min || v > max);
}

function bindSlider(
	range: HTMLInputElement | null,
	num: HTMLInputElement | null,
	apply: (v: number) => void,
	round: (v: number) => number,
): void {
	if (!range && !num) return;
	const onRange = (): void => {
		if (!range) return;
		const val = round(parseFloat(range.value));
		if (num) num.value = String(val);
		apply(val);
	};
	const onNum = (): void => {
		if (!num) return;
		const raw = parseFloat(num.value);
		if (Number.isNaN(raw)) return;
		const val = round(raw);
		if (range) range.value = String(val);
		apply(val);
	};
	range?.addEventListener('input', onRange);
	num?.addEventListener('change', onNum);
}

/** 近平面探测距离/收缩系数控件绑定。 */
function bindNearParamControls(): void {
	bindSlider(dom.nearProbeDistRange, dom.nearProbeDistNum, (v) => {
		rendererMain?.setNearParams(v, undefined);
	}, (v) => v);
	bindSlider(dom.nearRatioRange, dom.nearRatioNum, (v) => {
		rendererMain?.setNearParams(undefined, v);
	}, (v) => Math.round(v * 100) / 100);
}

// ---------------------------------------------------------------------------
// 文件处理（阶段 1：主线程解析 BSP + 构建物理 + 渲染，Worker 过渡保留并行物理）
// ---------------------------------------------------------------------------

/**
 * 构造 Rust `set_params` 兼容的全量参数对象（主线程渲染物理实例）。
 *
 * 实现（config → PhysicsParamsLike → snake_case）已抽到
 * `debug/src/physics/prediction-params.ts`：输入回放的起点快照
 * （`RendererMain.captureReplayState`）要用**同一份**实现取参数，否则「录制时记的
 * 参数」与「实际喂给物理的参数」不同源，回放会在起点分叉。
 */
function buildPredictionParams(config: RuntimeConfig): Record<string, unknown> {
	return buildDebugPredictionParams(config);
}

/** 文件入口：读字节 → 主线程解析（BspProcessor → 渲染 + 物理世界）。 */
/** 面板「重载类」项改完后的重建计时器（250 ms 内多次写入只重建一次）。 */
let mapReloadTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * **重载类面板项改完后自动重建地图**（owner 清单 P2-①）。
 *
 * 为什么要防抖：apply === 'rebuild' 的项有 7 个，而「全部恢复默认」会一次写很多项 ——
 * 不合并就会连着重建好几次世界。250 ms 足够把同一批写入并成一次。
 * 没载入过地图时**如实说明**（提示「载入后生效」），不假装重建过。
 */
function scheduleMapReload(): void {
	if (mapReloadTimer !== null) clearTimeout(mapReloadTimer);
	mapReloadTimer = setTimeout(() => {
		mapReloadTimer = null;
		const file = lastBspFile;
		if (!file) {
			setStatus('面板已改；当前未载入地图，载入后生效。', '');
			return;
		}
		void handleBspFile(file).then(() => setStatus('已按新设置重新加载地图。', 'success'));
	}, 250);
}

async function handleBspFile(file: File): Promise<void> {
	lastBspFile = file; // 供 __wsInput.reloadForTest 重建世界（诊断用）
	// 主线程 wasm 就绪（BspProcessor/decompress_mtz 依赖；失败则继续由下方 try 报错）
	await mainWasmReady.catch(() => undefined);
	if (!inputBridge) {
		setError('Worker 未就绪');
		return;
	}
	// 内存重置：先卸载旧地图的全部渲染资源（GPU geometry/material/纹理 +
	// LOD/PVS/碰撞可视化 + 主线程物理实例），防止多次加载地图累积泄漏
	rendererMain?.disposeScene();
	sceneReady = false;
	teleportMapName = file.name;
	renderPanelHandle?.sync(); // 顶部「未载入地图」状态行随之收起
	// 换地图重置出生点传送去重（新地图选相同索引也应生效）
	lastTeleportIdx = -1;
	if (dom.spawnSelect) dom.spawnSelect.innerHTML = '';
	setError(''); setStatus(`正在加载 ${file.name}（主线程解析 BSP）...`, '');
	// 让 UI 先更新（解析耗时较长）
	await new Promise((r) => setTimeout(r, 0));
	try {
		await handleLoadBsp(file.name, await file.arrayBuffer());
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		setError(`BSP 解析失败: ${msg}`);
		loadingOverlay.fail(msg);
		rendererMain?.disposeScene();
	}
}

/**
 * 主线程解析 BSP（参照 game handleLoadBsp 顺序）：
 * BspProcessor → metadata → 借用导出（brush/tri/spawn/teleport/pvs）→ mosaicManifest
 * → 默认纹理包（内嵌 base64 / fetch textures.mtz）→ export_glb* → 渲染场景 →
 * buildPredictionWorld → Worker 过渡（同一字节仍发 Worker 并行物理，渲染不用其输出）。
 * 公共化：导出管线收敛到 ts-shared buildWorldBundle（colliderSource 三档 +
 * 缺失纹理 + 阶段进度回调全部共享）。
 */
const loadingOverlay = createLoadingOverlay(() => ({
	overlay: document.getElementById('loadingOverlay'),
	sub: document.getElementById('loadingSub'),
	fill: document.getElementById('loadingFill'),
	stage: document.getElementById('loadingStage'),
	pct: document.getElementById('loadingPct'),
	dismissBtn: document.getElementById('loadingDismiss'),
}));

async function handleLoadBsp(fileName: string, bytes: ArrayBuffer): Promise<void> {
	if (!rendererMain || !inputBridge) return;
	// 换图清空上一张图的聊天提示（倒计时/关卡台词不应跨图残留）。
	chatOverlay?.clear();
	loadingOverlay.show(fileName);
	await new Promise((r) => setTimeout(r, 0));
	const workerRes = await loadBspInWorker({
		worker: { inlineJs: readEmbedded('__VBSP_WORKER_JS__'), url: './worker.js' },
		wasm: {
			inlineB64: readEmbedded('__VBSP_WASM_B64__'),
			mtzB64: readEmbedded('__VBSP_TEXTURES_MTZ_B64__'),
			url: mainWasmUrl(),
		},
		bspBytes: bytes,
		colliderSource: config.physics.colliderSource ?? 'auto',
		colliderEncoding: 'both',
		collectMissingTextures: true,
		onProgress: (s) => {
			setStatus(s, '');
			loadingOverlay.advance(s);
		},
	});
	let skyboxFaces: ReturnType<typeof collectSkyboxFaces>;
	let entitiesJson: string;
	let bundle: Awaited<ReturnType<typeof buildWorldBundle>>;
	if (workerRes) {
		console.info(`[load-bsp] Worker 解析完成 (${workerRes.elapsedMs.toFixed(0)}ms)`);
		skyboxFaces = workerRes.skyboxFaces;
		entitiesJson = workerRes.entitiesJson;
		bundle = workerRes.bundle;
	} else {
		const proc = new BspProcessor(new Uint8Array(bytes)) as BspProcessor & SkyboxProcessorLike;
		skyboxFaces = collectSkyboxFaces(proc, (v) => decode_vtf_to_png(v));
		entitiesJson = proc.parse_entities();
		bundle = await buildWorldBundle(proc, {
			colliderSource: config.physics.colliderSource ?? 'auto',
			// T-D135：物理走 WSBW 二进制；线框 overlay 仍读 JSON 的 is_real_face/is_bevel。
			colliderEncoding: 'both',
			collectMissingTextures: true,
			decompressMtz: decompress_mtz,
			onProgress: (s) => {
				setStatus(s, '');
				loadingOverlay.advance(s);
			},
		});
	}
	const fogParams = fogParamsFromEntities(entitiesJson);
	const skyCamera = skyCameraFromEntities(entitiesJson);
	renderMetadata(bundle.metadata, fileName);
	const topbarMapEl = document.getElementById('topbarMapName');
	if (topbarMapEl) {
		const mapLabel = bundle.metadata.mapName || fileName;
		topbarMapEl.textContent = mapLabel;
		topbarMapEl.title = mapLabel;
	}
	const skyboxTexture = await buildSkyboxCubeTexture(skyboxFaces); console.info('[skybox] faces=' + (skyboxFaces ? skyboxFaces.length : 0) + ' tex=' + !!skyboxTexture);

	const sceneData: SceneDataMessage = {
		type: 'scene-data',
		glb: bundle.glbBytes,
		brushJson: bundle.brushJson,
		triJson: bundle.triJson,
		phyBevelsJson: bundle.phyBevelsJson,
		mosaicManifest: bundle.mosaicManifest,
		missingTextures: bundle.missingTextures, skyboxTexture, fogParams, skyCamera,
		spawnJson: bundle.spawnJson,
		pvsJson: bundle.pvsJson,
		teleportJson: bundle.teleportJson,
		entityIoJson: bundle.entityIoJson,
		metadata: {
			mapName: bundle.metadata.mapName,
			numFaces: bundle.metadata.numFaces,
			numVertices: bundle.metadata.numVertices,
			numBrushes: bundle.metadata.numBrushes,
			numModels: bundle.metadata.numModels,
		},
		spawn: bundle.spawn,
		// 场景对角线/剔除范围由主线程 GLTFLoader 后计算并校准
		diagonal: 0,
		maxCull: 100000,
		defaultCull: config.lod.cullDistance,
		glbSizeKb: Math.round(bundle.glbBytes.byteLength / 1024),
		numSpawnPoints: bundle.spawnList.length,
		hasPvs: bundle.pvsJson.length > 2,
		deathThresholdY: 0,
	};

	// 渲染场景（GLB + PVS + spawn；主线程直读本地数据，不再经 Worker scene-data）
	loadingOverlay.advance('构建渲染场景 (GLB)');
	const diag = (await rendererMain.loadScene(sceneData)) ?? null;
	// 主线程物理世界（唯一物理渲染线）
	loadingOverlay.advance('构建物理世界');
	rendererMain.buildPredictionWorld({
		brushBin: bundle.brushBin,
		triBin: bundle.triBin,
		brushJson: bundle.brushJson,
		triJson: bundle.triJson,
		teleportJson: bundle.teleportJson,
		spawn: bundle.spawn,
	});
	// 出生点列表（spawn 下拉切换用）：主线程渲染物理 + Worker 权威物理**双端**
	// 都要设置——否则权威侧 teleport_to_spawn 索引为空静默忽略，权威帧
	// 兜底会把传送点拉回（"一瞬间传送过去又被拉回"根因）
	const spawnList = bundle.spawnList;
	rendererMain.setSpawnPoints(spawnList);
	// 初始物理参数/体型/模式同步主线程实例（面板参数经 physics-snapshot 镜像双端）
	rendererMain.setPredictionParams(buildPredictionParams(config));
	rendererMain.setPredictionHull(
		config.player.radius,
		config.player.standHeight,
		config.player.duckHeight,
	);
	rendererMain.setPredictionNoclip(config.physics.mode === 'noclip');

	// 权威 Worker：构建权威 PhysWorld（阶段 2：不再发 load-bsp，Worker 不解析 BSP）
	// → 出生点列表 → 双端参数 config。T-D135 起优先 `world-bin`（WSBW 二进制 + transfer）；
	// 二进制块必须**先**在主线程 buildPredictionWorld 用过（见上方），之后所有权全归 Worker。
	if (bundle.brushBin && bundle.triBin) {
		inputBridge.sendWorldBin({
			brushBuf: bundle.brushBin,
			triBuf: bundle.triBin,
			teleportJson: bundle.teleportJson,
			spawn: bundle.spawn,
		});
	} else {
		// 老 wasm / 二进制导出失败：退回 JSON（builder 已保证 JSON 字段完整）。
		inputBridge.sendWorldJson({
			brushJson: bundle.brushJson,
			triJson: bundle.triJson,
			teleportJson: bundle.teleportJson,
			spawn: bundle.spawn,
		});
	}
	inputBridge.sendSetSpawnPoints(spawnList);
	syncFullConfig();
	// 死亡阈值重发：loadScene 时的消息早于 world-json 被 Worker 丢弃
	if (sceneDeathY !== null) {
		inputBridge.sendSetDeathThreshold(sceneDeathY);
	}

	// 计时挑战状态机重置（初始出生点；死亡阈值由 onSceneLoaded 双端设置）
	game.reset();
	game.setInitialSpawn(
		{ x: bundle.spawn.x, y: bundle.spawn.y, z: bundle.spawn.z },
		(bundle.spawn.yawDeg * Math.PI) / 180,
	);

	sceneReady = true;
	// 飞行轨迹导出时把地图名写进 meta（换图后能看出轨迹属于哪张图）
	rendererMain.setFlightMapName(fileName);
	// 出生点下拉（与 Worker spawn-options 幂等）
	if (dom.spawnSelect) {
		const spawnPoints = (JSON.parse(bundle.spawnJson) as { spawn_points?: Array<{ classname: string; origin: number[] }> })
			.spawn_points ?? [];
		dom.spawnSelect.innerHTML = spawnPoints
			.map(
				(sp, i) =>
					`<option value="${i}">${i}: ${sp.classname} (${sp.origin[0].toFixed(0)},` +
					`${sp.origin[1].toFixed(0)},${sp.origin[2].toFixed(0)})</option>`,
			)
			.join('');
	}
	// 增强插件：换图上下文（实体 I/O + 传送表 + 合并后场景根；只在启用时才会被消费，默认无成本）
	// sceneRoot：RendererMain 的 scene 是私有字段，且 renderer-main.ts 不在本次改动范围；此处用结构
	// 类型只读一次引用，插件侧也按结构类型遍历（EnhanceSceneContext.sceneRoot 故意是 unknown）。
	enhanceHost?.onSceneLoaded({
		mapName: fileName,
		entityIoJson: bundle.entityIoJson,
		teleportJson: bundle.teleportJson,
		sceneRoot: rendererMain?.getSceneRoot() ?? null,
		// 死亡/重生类插件用：本图主出生点（与 game.setInitialSpawn 同一份 bundle.spawn）
		spawn: [bundle.spawn.x, bundle.spawn.y, bundle.spawn.z],
		spawnYawDeg: bundle.spawn.yawDeg,
	});
	refreshEnhanceStatusLines();
	// UI 激活（控件/面板同步/缺失纹理弹窗）
	await onSceneReadyUi(diag, sceneData);
	loadingOverlay.finish();
}

/** 场景元数据面板（文件名 + 统计行；公共化：数据来自 ts-shared WorldMetadata）。 */
function renderMetadata(meta: WorldMetadata, filename: string): void {
	if (!dom.metadataEl) return;
	const rows: [string, string | number][] = [
		['文件名', filename],
		['魔术字', meta.magic ?? ''],
		['模型数', meta.numModels],
		['面数', meta.numFaces],
		['顶点数', meta.numVertices],
		['Brush 数', meta.numBrushes],
		['Leaf 数', meta.numLeaves ?? 0],
		['Node 数', meta.numNodes ?? 0],
		['实体数', meta.numEntities ?? 0],
		['静态道具数', meta.numStaticProps ?? 0],
		['Pakfile 文件数', meta.packedFiles ?? 0],
	];
	dom.metadataEl.innerHTML = rows
		.map(([k, v]) => `<div class="kv-row"><span class="k">${k}</span><span class="v">${v}</span></div>`)
		.join('');
}

// ---------------------------------------------------------------------------
// 自定义传送点面板
// ---------------------------------------------------------------------------

/** 格式化坐标（HU，取整）。 */
function fmtPos(pos: readonly number[]): string {
	return pos.map((n) => n.toFixed(0)).join(', ');
}

/** 渲染自定义传送点列表（缺省从 localStorage 读取当前地图）。 */
function renderCustomTeleports(list?: CustomTeleport[]): void {
	if (!dom.customTeleportList) return;
	const items = list ?? (teleportMapName ? loadCustomTeleports(teleportMapName) : []);
	if (items.length === 0) {
		dom.customTeleportList.innerHTML =
			'尚未添加传送点。保存当前位置或手动输入坐标，一键传送。';
		return;
	}
	dom.customTeleportList.innerHTML =
		`<div class="tp-head">` +
		`<span class="tp-count">${items.length} 个传送点</span>` +
		`<button id="clearTeleportsBtn" class="tp-clear">清空全部</button>` +
		`</div>` +
		items
			.map(
				(tp) =>
					`<div class="tp-row">` +
					`<button data-tp-id="${tp.id}" data-action="go" class="tp-go" title="传送到 ${fmtPos(tp.pos)}">` +
					`▶ ${escapeHtml(tp.name)}</button>` +
					`<span class="tp-pos">${fmtPos(tp.pos)}</span>` +
					`<button data-tp-id="${tp.id}" data-action="delete" class="tp-del" title="删除此传送点">✕</button>` +
					`</div>`,
			)
			.join('');
	// 清空全部
	document.getElementById('clearTeleportsBtn')?.addEventListener('click', () => {
		if (!teleportMapName) return;
		if (!confirm('清空当前地图的全部自定义传送点？')) return;
		clearCustomTeleports(teleportMapName);
		renderCustomTeleports([]);
	});
}

/** 简单 HTML 转义（传送点名称来自用户输入）。 */
function escapeHtml(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// 渲染物理事件（Rust take_event → 计时挑战状态机；主线程消费，权威侧不消费）
// ---------------------------------------------------------------------------

/** teleport → 检查点记录 / 终点完成；death → 死亡统计 + 检查点回退。 */
function onRenderPhysEvent(ev: RenderPhysEvent): void {
	if (ev.kind === 'teleport') {
		const yaw = ev.yaw ?? 0;
		game.onTeleport({
			index: -1,
			targetname: String(ev.targetname ?? ''),
			origin: { x: ev.origin?.[0] ?? 0, y: ev.origin?.[1] ?? 0, z: ev.origin?.[2] ?? 0 },
			angles: [0, yaw, 0],
			yaw,
		});
	} else if (ev.kind === 'death') {
		game.onDeath();
		// 死亡回退到最后检查点（双端 teleport-to-pos + resetTo 防权威帧拉回）
		const cp = game.getRespawnPos();
		if (cp && rendererMain) {
			const pos: [number, number, number] = [cp.pos.x, cp.pos.y, cp.pos.z];
			const yawDeg = (cp.yaw * 180) / Math.PI;
			rendererMain.teleportToPos(pos, yawDeg);
			inputBridge?.sendTeleportToPos(pos, yawDeg);
			rendererMain.resetTo(pos, yawDeg);
		}
	}
}

// ---------------------------------------------------------------------------
// 物理控制面板（阶段 4：参数迁主线程，snapshot 镜像双端）
// ---------------------------------------------------------------------------

/** 参数来源标签（默认/手动/地图设置）。色值与页面内联样式的
 * .src-default / .src-manual 及 --warn 同源（index.html 的 <style> 块）。 */
const SOURCE_LABEL: Record<ParamSource, { text: string; color: string }> = {
	'mode-default': { text: '默认', color: 'var(--ok)' },
	manual: { text: '手动', color: 'var(--accent)' },
	map: { text: '地图设置', color: 'var(--warn)' },
};

/** 面板渲染抑制（snapshot 回填时防触发 input 事件回发 Worker，防循环）。 */
let panelSuppress = false;

/** 物理参数持久化的 app 键：debug/game 共用存储布局、按 app 隔离（game 侧将来接同一套）。 */
const PHYSICS_PREFS_APP = 'debug';
/** 保存 debounce：拖滑块时只写最后一次；localStorage 是同步 IO，不要每帧写。 */
const PHYSICS_PREFS_SAVE_DEBOUNCE_MS = 300;

/** 是否已执行过启动恢复：恢复前的快照不回写，避免把「默认值」误存成「手动值」。 */
let physicsPrefsRestored = false;
/** debounce 中的待保存手动参数（只含 source='manual' 的项）。 */
let pendingPhysicsPrefs: PhysicsParamOverrides = {};
/** debounce 计时器；`null` 表示当前没有待写（类型用 ReturnType 兼容 DOM/Node 两套 setTimeout）。 */
let physicsPrefsSaveTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * task-95：计算帧率上限（独立参数 `computeRateCap`，不是 `tickRate`——后者是权威物理步长/难度，
 * 48–128）。默认值固定为 `COMPUTE_CAP_DEFAULT`（1000Hz，owner 2026-11-19 指定；最高 2000Hz）；
 * 只在用户没手动改过/没从存档恢复时下发默认值，默认值本身不落盘。
 */
/** 用户是否在面板手动调过 computeRateCap：手动值优先于默认值，并走既有 param-prefs 持久化。 */
let computeCapUserTouched = false;
/** 启动时是否从持久化偏好恢复了历史手动 computeRateCap（有则不再用默认值覆盖）。 */
let computeCapRestoredFromPrefs = false;

/** 当前快照项是否就是「未改动过的默认 computeRateCap」（UI 显示「默认」且不写偏好）。 */
function isDefaultComputeCap(p: { name: string; value: number | boolean }): boolean {
	return (
		p.name === 'computeRateCap' &&
		!computeCapUserTouched &&
		!computeCapRestoredFromPrefs &&
		typeof p.value === 'number' &&
		p.value === COMPUTE_CAP_DEFAULT
	);
}

/**
 * task-95：下发计算帧率上限默认值（主线程 config + Worker 参数镜像 + 主线程模拟时钟）；
 * 手动值/存档值优先，只把当前 config 值镜像给时钟。权威物理步长 tickRate 不受影响。
 */
function applyDefaultComputeCap(): void {
	if (computeCapUserTouched || computeCapRestoredFromPrefs) {
		rendererMain?.setComputeRateCap(config.physics.computeRateCap);
		return;
	}
	config.physics.computeRateCap = COMPUTE_CAP_DEFAULT;
	inputBridge?.sendSetPhysicsParam('computeRateCap', COMPUTE_CAP_DEFAULT);
	rendererMain?.setComputeRateCap(COMPUTE_CAP_DEFAULT);
}

/**
 * 恢复默认后把 computeRateCap 拉回 `COMPUTE_CAP_DEFAULT`。
 * 无参 `reset-physics-param` 会让 Worker 回落到 `PARAM_DEFS` 的定义默认值；顺序在 reset 之后发，
 * 让快照回填时按「默认值」显示且不写 param-prefs。
 * 注意：tickRate 的「恢复默认」是另一件独立的事（回 64Hz），不走这里。
 */
function restoreDefaultComputeCap(): void {
	computeCapUserTouched = false;
	computeCapRestoredFromPrefs = false;
	config.physics.computeRateCap = COMPUTE_CAP_DEFAULT;
	rendererMain?.setComputeRateCap(COMPUTE_CAP_DEFAULT);
	inputBridge?.sendSetPhysicsParam('computeRateCap', COMPUTE_CAP_DEFAULT);
}

/** 启动恢复：逐项发 set-physics-param，Worker 的 `setParam` 会记为 source='manual'。 */
function restorePhysicsParamPrefs(): void {
	const prefs = loadPhysicsParamPrefs(PHYSICS_PREFS_APP, PARAM_NAMES);
	physicsPrefsRestored = true;
	// task-95：历史手动调过 computeRateCap 的存档优先于启动探测默认值
	if (Object.prototype.hasOwnProperty.call(prefs, 'computeRateCap')) computeCapRestoredFromPrefs = true;
	for (const [name, value] of Object.entries(prefs)) {
		inputBridge?.sendSetPhysicsParam(name, value);
	}
}

/** 保存手动参数（300ms debounce）；空集合由共享层自动清 key（不留 `{"params":{}}` 脏键）。 */
function schedulePhysicsPrefsSave(prefs: PhysicsParamOverrides): void {
	if (!physicsPrefsRestored) return;
	pendingPhysicsPrefs = prefs;
	if (physicsPrefsSaveTimer !== null) clearTimeout(physicsPrefsSaveTimer);
	physicsPrefsSaveTimer = setTimeout(() => {
		physicsPrefsSaveTimer = null;
		savePhysicsParamPrefs(PHYSICS_PREFS_APP, pendingPhysicsPrefs, PARAM_NAMES);
	}, PHYSICS_PREFS_SAVE_DEBOUNCE_MS);
}

/** 立即写出待保存的手动参数（pagehide/beforeunload 时兜底）。 */
function flushPhysicsPrefsSave(): void {
	if (physicsPrefsSaveTimer === null) return;
	clearTimeout(physicsPrefsSaveTimer);
	physicsPrefsSaveTimer = null;
	savePhysicsParamPrefs(PHYSICS_PREFS_APP, pendingPhysicsPrefs, PARAM_NAMES);
}

/** 清空持久化并取消待写（「恢复全部默认」时；随后空快照也会再清一次，幂等）。 */
function clearPhysicsPrefs(): void {
	if (physicsPrefsSaveTimer !== null) {
		clearTimeout(physicsPrefsSaveTimer);
		physicsPrefsSaveTimer = null;
	}
	pendingPhysicsPrefs = {};
	clearPhysicsParamPrefs(PHYSICS_PREFS_APP);
}

/** 物理参数行初始化（静态定义渲染一次，值由 physics-snapshot 更新）。 */
function initPhysicsPanel(): void {
	if (!dom.physicsParamList) return;
	dom.physicsParamList.innerHTML = PARAM_DEFS.map((def) => {
		const unit = def.unit ? ` <span style="color:var(--muted); font-size:10px;">${def.unit}</span>` : '';
		if (def.kind === 'boolean') {
			return (
				`<div class="ctrl-checkbox-row ctrl-full" data-param-row="${def.name}">` +
				`<input type="checkbox" data-param="${def.name}" ${def.default ? 'checked' : ''} />` +
				`<label data-param-label="${def.name}" title="${def.description}" style="cursor:pointer;">${def.label}</label>` +
				`<span data-param-src="${def.name}" style="font-size:10px;"></span></div>`
			);
		}
		return (
			`<label data-param-label="${def.name}" title="${def.description}">${def.label}</label>` +
			`<input type="range" data-param="${def.name}" min="${def.min ?? 0}" max="${def.max ?? 100}" step="${def.step ?? 1}" />` +
			`<div class="val"><input type="number" data-param-input="${def.name}" class="param-num" ` +
			`min="${def.min ?? 0}" max="${def.max ?? 100}" step="any" value="${def.default}" />${unit}` +
			`<span data-param-src="${def.name}" style="font-size:10px; margin-left:2px;"></span></div>`
		);
	}).join('');

	dom.physicsParamList.addEventListener('input', (e) => {
		if (panelSuppress) return;
		const el = e.target as HTMLInputElement;
		const name = el.dataset.param ?? el.dataset.paramInput;
		if (!name) return;
		const value = el.type === 'checkbox' ? el.checked : Number(el.value);
		// task-95：手动改 computeRateCap（= 计算帧率上限）→ 标记手动优先，并立即镜像主线程模拟时钟
		// （Worker 侧照旧走 sendSetPhysicsParam，Worker 的 setParam 会按 def.min/max 钳制）。
		// 注意 tickRate（模拟频率/难度）不在这里处理：它是普通物理参数，只走 Worker 固定步长。
		if (name === 'computeRateCap' && typeof value === 'number' && Number.isFinite(value)) {
			computeCapUserTouched = true;
			config.physics.computeRateCap = value;
			rendererMain?.setComputeRateCap(value);
		}
		// 横向限速（用户设置项）：0 = 关闭（只跟随地图 `sv_maxvelocity`）。生效值由共享
		// `EntityGameplay` 取「地图值与用户值」的较小者后下发渲染物理线 + 权威侧；这里只镜像配置。
		if (name === 'maxHorizontalSpeed' && typeof value === 'number' && Number.isFinite(value)) {
			config.physics.maxHorizontalSpeed = value;
			rendererMain?.setHorizontalSpeedCap(value);
		}
		// 联动（range ↔ number）
		if (el.dataset.param && el.type === 'range') {
			const numEl = document.querySelector(`[data-param-input="${name}"]`) as HTMLInputElement | null;
			if (numEl) numEl.value = String(value);
		} else if (el.dataset.paramInput) {
			const rangeEl = document.querySelector(`[data-param="${name}"]`) as HTMLInputElement | null;
			if (rangeEl && Number.isFinite(value)) rangeEl.value = String(value);
		}
		// 发 Worker（权威 set_params；快照回传后镜像主线程实例）。
		// 注意布尔开关：`Number.isFinite(true/false)` 恒为 false——2026-11-18 前这里只放行数字，
		// 面板上的「自动连跳 / 连跳限速 / 推开仅在嵌入时」三个开关点了不发消息、Worker 收不到。
		if (typeof value === 'boolean' || Number.isFinite(value)) {
			inputBridge?.sendSetPhysicsParam(name, value);
		}
	});

	// 碰撞箱体型（缩放/逐项）
	const syncHullNum = (): void => {
		if (dom.hullHalfWidthNum) dom.hullHalfWidthNum.value = dom.hullHalfWidth?.value ?? '16';
		if (dom.hullStandHeightNum) dom.hullStandHeightNum.value = dom.hullStandHeight?.value ?? '72';
		if (dom.hullDuckHeightNum) dom.hullDuckHeightNum.value = dom.hullDuckHeight?.value ?? '55';
	};
	dom.hullScale?.addEventListener('input', () => {
		if (panelSuppress) return;
		const s = Number(dom.hullScale!.value);
		if (dom.hullScaleNum && Number.isFinite(s)) dom.hullScaleNum.value = String(Math.round(s * 100) / 100);
		inputBridge?.sendSetHull({
			halfWidth: Math.round(16 * s),
			standHeight: Math.round(72 * s),
			duckHeight: Math.round(55 * s),
		});
	});
	dom.hullScaleNum?.addEventListener('input', () => softValidateNum(dom.hullScaleNum));
	dom.hullScaleNum?.addEventListener('change', () => {
		if (panelSuppress) return;
		const raw = Number(dom.hullScaleNum!.value);
		if (!Number.isFinite(raw)) return;
		const s = Math.min(2, Math.max(0.5, raw)); // 夹取后的值同时用于滑块与三围换算
		if (dom.hullScaleNum) dom.hullScaleNum.value = String(s);
		if (dom.hullScale) dom.hullScale.value = String(s);
		inputBridge?.sendSetHull({
			halfWidth: Math.round(16 * s),
			standHeight: Math.round(72 * s),
			duckHeight: Math.round(55 * s),
		});
	});
	dom.hullHalfWidth?.addEventListener('input', () => {
		syncHullNum();
		sendHullFromInputs();
	});
	dom.hullStandHeight?.addEventListener('input', () => {
		syncHullNum();
		sendHullFromInputs();
	});
	dom.hullDuckHeight?.addEventListener('input', () => {
		syncHullNum();
		sendHullFromInputs();
	});
	dom.hullHalfWidthNum?.addEventListener('input', () => softValidateNum(dom.hullHalfWidthNum));
	dom.hullHalfWidthNum?.addEventListener('change', () => {
		if (panelSuppress) return;
		const v = Number(dom.hullHalfWidthNum!.value);
		if (!Number.isFinite(v)) return;
		// range 的 .value 读取即已按 min/max 夹取 ⇒ 把它的值回写给数字框，用户能立刻看到被夹到哪儿
		if (dom.hullHalfWidth) { dom.hullHalfWidth.value = String(v); dom.hullHalfWidthNum!.value = dom.hullHalfWidth.value; }
		sendHullFromInputs();
	});
	dom.hullStandHeightNum?.addEventListener('input', () => softValidateNum(dom.hullStandHeightNum));
	dom.hullStandHeightNum?.addEventListener('change', () => {
		if (panelSuppress) return;
		const v = Number(dom.hullStandHeightNum!.value);
		if (!Number.isFinite(v)) return;
		// range 的 .value 读取即已按 min/max 夹取 ⇒ 把它的值回写给数字框，用户能立刻看到被夹到哪儿
		if (dom.hullStandHeight) { dom.hullStandHeight.value = String(v); dom.hullStandHeightNum!.value = dom.hullStandHeight.value; }
		sendHullFromInputs();
	});
	dom.hullDuckHeightNum?.addEventListener('input', () => softValidateNum(dom.hullDuckHeightNum));
	dom.hullDuckHeightNum?.addEventListener('change', () => {
		if (panelSuppress) return;
		const v = Number(dom.hullDuckHeightNum!.value);
		if (!Number.isFinite(v)) return;
		// range 的 .value 读取即已按 min/max 夹取 ⇒ 把它的值回写给数字框，用户能立刻看到被夹到哪儿
		if (dom.hullDuckHeight) { dom.hullDuckHeight.value = String(v); dom.hullDuckHeightNum!.value = dom.hullDuckHeight.value; }
		sendHullFromInputs();
	});
	dom.resetHullBtn?.addEventListener('click', () => inputBridge?.sendResetHull());
	dom.autoRestoreHullChk?.addEventListener('change', () => {
		inputBridge?.sendSetAutoRestoreHull(dom.autoRestoreHullChk?.checked ?? true);
	});
	dom.resetAllPhysicsBtn?.addEventListener('click', () => {
		if (confirm('恢复全部物理参数与碰撞箱到默认值？')) {
			// 恢复默认 = 清持久化（无参 reset 会清掉全部手动覆盖；随后空快照再清一次，幂等）
			clearPhysicsPrefs();
			inputBridge?.sendResetPhysicsParam();
			inputBridge?.sendResetHull();
			// 默认计算频率 = COMPUTE_CAP_DEFAULT（1000Hz），不是 64Hz：reset 后重新下发。
			restoreDefaultComputeCap();
			// 横向限速恢复默认 5000（用户设置项，0=关闭）
			config.physics.maxHorizontalSpeed = PHYSICS_PARAM_DEFAULTS.maxHorizontalSpeed;
			rendererMain?.setHorizontalSpeedCap(PHYSICS_PARAM_DEFAULTS.maxHorizontalSpeed);
		}
	});
}

/** 从碰撞箱输入框发送 set-hull（面板手动调整）。 */
function sendHullFromInputs(): void {
	if (panelSuppress) return;
	inputBridge?.sendSetHull({
		halfWidth: Number(dom.hullHalfWidth?.value ?? 16),
		standHeight: Number(dom.hullStandHeight?.value ?? 72),
		duckHeight: Number(dom.hullDuckHeight?.value ?? 55),
	});
	if (dom.hullScaleNum) dom.hullScaleNum.value = '1';
}

/** 物理参数快照回填面板（Worker physics-snapshot 消息）。 */
function renderPhysicsSnapshot(msg: PhysicsSnapshotMessage): void {
	panelSuppress = true;
	try {
		for (const p of msg.params) {
			// task-95：未改动过的 computeRateCap 默认值在 UI 显示「默认」（Worker 侧会记为 manual）
			const isDefaultCap = isDefaultComputeCap(p);
			const label = SOURCE_LABEL[isDefaultCap ? 'mode-default' : (p.source as ParamSource)] ?? SOURCE_LABEL['mode-default'];
			const numEl = document.querySelector(`[data-param-input="${p.name}"]`) as HTMLInputElement | null;
			const srcEl = document.querySelector(`[data-param-src="${p.name}"]`) as HTMLElement | null;
			const inputEl = document.querySelector(`[data-param="${p.name}"]`) as HTMLInputElement | null;
			if (numEl) numEl.value = String(p.value);
			if (srcEl) {
				srcEl.textContent = label.text;
				srcEl.style.color = label.color;
			}
			if (inputEl) {
				if (inputEl.type === 'checkbox') inputEl.checked = Boolean(p.value);
				else inputEl.value = String(p.value);
			}
			// task-95：computeRateCap 是主线程计算帧率上限 → 回填时同步主线程模拟时钟
			// （覆盖恢复/用户手动两种来源）。它不影响权威 Worker 固定步长（那是 tickRate）。
			if (p.name === 'computeRateCap' && typeof p.value === 'number') {
				config.physics.computeRateCap = p.value;
				rendererMain?.setComputeRateCap(p.value);
			}
			// 横向限速同理：回填时镜像到共享宿主（生效值 = min(地图, 用户)，0 = 关闭）。
			if (p.name === 'maxHorizontalSpeed' && typeof p.value === 'number') {
				config.physics.maxHorizontalSpeed = p.value;
				rendererMain?.setHorizontalSpeedCap(p.value);
			}
		}
		// 持久化（D4）：只把 source='manual' 的项写回 localStorage。
		// map 来源不持久化——换图/重载时地图 servercommand 会重新下发；mode-default 同理。
		// task-95：未改动过的 computeRateCap 默认值不算手动值，不落盘。
		const manualPrefs: PhysicsParamOverrides = {};
		for (const p of msg.params) {
			if (p.source === 'manual' && !isDefaultComputeCap(p)) manualPrefs[p.name] = p.value;
		}
		schedulePhysicsPrefsSave(manualPrefs);
		// 碰撞箱回填（含比例缩放联动）
		const { halfWidth, standHeight, duckHeight, source, isDefault } = msg.hull;
		if (dom.hullHalfWidth) dom.hullHalfWidth.value = String(halfWidth);
		if (dom.hullHalfWidthNum) dom.hullHalfWidthNum.value = String(halfWidth);
		if (dom.hullStandHeight) dom.hullStandHeight.value = String(standHeight);
		if (dom.hullStandHeightNum) dom.hullStandHeightNum.value = String(standHeight);
		if (dom.hullDuckHeight) dom.hullDuckHeight.value = String(duckHeight);
		if (dom.hullDuckHeightNum) dom.hullDuckHeightNum.value = String(duckHeight);
		if (dom.hullScale && dom.hullScaleNum) {
			const k = standHeight / 72;
			const uniform = Math.abs(halfWidth / 16 - k) < 0.02 && Math.abs(duckHeight / 55 - k) < 0.02;
			if (uniform && !isDefault) {
				dom.hullScale.value = String(Math.round(k * 20) / 20);
				dom.hullScaleNum.value = String(Math.round(k * 100) / 100);
			} else if (isDefault) {
				dom.hullScale.value = '1';
				dom.hullScaleNum.value = '1';
			} else {
				dom.hullScale.value = '1';
				dom.hullScaleNum.value = '1';
			}
		}
		if (dom.autoRestoreHullChk) dom.autoRestoreHullChk.checked = msg.autoRestoreHull;
		if (dom.hullSourceBadge) {
			const label = SOURCE_LABEL[source as ParamSource] ?? SOURCE_LABEL['mode-default'];
			dom.hullSourceBadge.textContent = `来源：${label.text}`;
			dom.hullSourceBadge.style.color = label.color;
		}
		// 面板参数 → 主线程渲染物理实例镜像（双端同参）
		mirrorSnapshotToPrediction(msg);
	} finally {
		panelSuppress = false;
	}
}

/** 物理面板快照 → 主线程渲染物理实例（PARAM_TO_RUST snake_case 映射）。 */
function mirrorSnapshotToPrediction(msg: PhysicsSnapshotMessage): void {
	if (!rendererMain) return;
	const params: Record<string, number | boolean> = {};
	for (const p of msg.params) {
		const rustName = PARAM_TO_RUST[p.name as keyof typeof PARAM_TO_RUST];
		if (rustName) params[rustName] = p.value;
	}
	if (Object.keys(params).length > 0) {
		rendererMain.setPredictionParams(params);
	}
	const { halfWidth, standHeight, duckHeight } = msg.hull;
	rendererMain.setPredictionHull(halfWidth, standHeight, duckHeight);
}

/** 物理事件通知（自动恢复等）。 */
function onPhysicsEvent(msg: PhysicsEventMessage): void {
	if (msg.event === 'hull-auto-restored') {
		setStatus(msg.message, 'success');
	}
}

// ---------------------------------------------------------------------------
// 输入循环（主线程 rAF：每帧推送按键到 Worker + 喂主线程渲染物理按键/Q-E 等效像素）
// ---------------------------------------------------------------------------

/** 主线程 rAF 循环：按键 → 渲染物理（同写 SAB 权威端）+ HUD 本地采样（阶段 2）。 */
function startInputLoop(): void {
	let lastQeMs = 0;
	// HUD 本地采样：FPS 主线程 rAF 计数；stats/game-stats 10Hz
	let lastStatsAt = 0;
	let lastGameStatsAt = 0;
	const tick = (now: number): void => {
		requestAnimationFrame(tick);
		// FPS 计数（每秒一次刷新 localFps，供 HUD 显示）
		fpsFrames++;
		if (now - fpsTime >= 1000) {
			localFps = fpsFrames;
			fpsFrames = 0;
			fpsTime = now;
		}
		if (!inputBridge || !rendererMain || !sceneReady) return;

		// ── 本帧最终输入（唯一权威来源；三条路径互斥）────────────────────────
		// ① 回放中：**覆盖**设备输入（replay wins——绝不同时应用实时键位/鼠标）。
		//    时间戳取"下一个待消费样本 − ε"（确定性回放要求时间即录制时间；
		//    物理 dt 另由 frameDt() 覆盖到渲染主循环，见 renderer-main.replayDtS）。
		// ② 合成输入（__wsInput.pushSynthetic，无头驱动用）：与真实路径同构。
		// ③ 实时：按键位掩码 + 滚轮跳 + Q/E 等效鼠标量（与改动前逐字节一致）。
		let finalDx: number;
		let finalDy: number;
		let finalKeys: number;
		/** 本帧是否真的要把输入交给 feedInput（回放期同一帧只喂一次，见 lastFedReplayIndex）。 */
		let feed = true;
		if (inputReplaying) {
			// **游标由回放自己推进**：确定性（样本时钟）模式下每帧恰推进一步。
			// 这里原先只调 next()，而 next() 的语义是"保持当前帧"（游标只由 step()/
			// stepReplay() 推进）——于是面板回放**永远停在第 0 帧**，只有走
			// __wsInput.tickReplay()（内部 stepReplay）的无头路径才会前进。
			// 握手：仅当上一帧的录制 dt 已被渲染主循环消费（replayDtS 归 null）才推进
			// 下一帧 →"回放帧 ↔ 物理步"严格 1:1。不握手就会丢帧（本帧输入被下一帧
			// 覆盖，dx/dy 是累加语义）或重复喂。
			const canAdvance = !rendererMain || rendererMain.replayDtS === null;
			const stepped =
				inputPlayer.isSampleClock() && !externalReplayClock && canAdvance
					? inputPlayer.stepReplay(1 / 64)
					: null;
			const f = stepped ? stepped.frame : inputPlayer.next(inputPlayer.sampleNow());
			if (f) {
				finalDx = f.dx;
				finalDy = f.dy;
				finalKeys = f.keys;
				rendererMain.replayDtS = stepped ? stepped.dtS : inputPlayer.frameDt(1 / 64);
			} else {
				// 尚未到首帧时间：本帧零输入（保持 pendingKeys 原值不动会沿用设备残留）
				finalDx = 0;
				finalDy = 0;
				finalKeys = 0;
			}
			const idx = inputPlayer.state().index;
			if (idx === lastFedReplayIndex) {
				// 同一回放样本的第二个 rAF 窗口：不重复喂（dx/dy 是累加语义）
				feed = false;
			} else if (replayCaptureArmed) {
				// 回放捕获：每个样本**只记一条**（与录制逐帧一一对应，才能逐帧比对）
				replayCapture.record(now, finalDx, finalDy, finalKeys, stepped ? stepped.dtS : inputPlayer.frameDt(1 / 64));
				replayLoopFrames++;
			}
			if (idx !== lastFedReplayIndex) lastFedReplayIndex = idx;
			// 确定性回放：渲染主循环已消费上一拍推进的那一帧 → 等待计数递减
			if (replayTickWait > 0) replayTickWait--;
		} else {
			const syn = takeSynthetic();
			if (syn) {
				// 合成鼠标量也要吃 Q/E 合并（与真实路径同一处代码），按键位直接给
				const qe = qeEquivalentDx(config.input.yawBindSpeed, 1 / 64);
				const qeDx = (syn.keys & KEY_MASK.yawRight ? qe : 0) - (syn.keys & KEY_MASK.yawLeft ? qe : 0);
				finalDx = syn.dx + qeDx;
				finalDy = syn.dy;
				finalKeys = syn.keys;
			} else {
				// 按键位掩码；每帧喂渲染物理（渲染 tick 同写 SAB 权威输入槽 → Worker
				// 权威帧模拟同输入，双端角度不分叉）。未锁定（面板打开）时强制 0：
				// 双保险防 ESC 前后按键状态残留（与 game startInputLoop 同法）
				const keys = keyboard.getState();
				const mask = pointerLock.isLocked() ? keysToMask(keys) : 0;
				// 滚轮跳：仅锁定时并入本帧输入（消费一次即清）
				const maskWithWheel = pointerLock.isLocked() && wheelJumpPending ? mask | KEY_MASK.wheelJump : mask;
				wheelJumpPending = false;

				// Q/E 键 → 等效鼠标像素（与 game 输入层同法：yaw_bind_speed/M_YAW × dt，
				// 独立增量不受灵敏度影响；实现收敛到 ts-shared qeEquivalentDx），并入本帧输入
				const dtF = lastQeMs === 0 ? 1 / 144 : Math.min((now - lastQeMs) / 1000, 0.1);
				lastQeMs = now;
				const qe = qeEquivalentDx(config.input.yawBindSpeed, dtF);
				const qeDx = (maskWithWheel & KEY_MASK.yawRight ? qe : 0) - (maskWithWheel & KEY_MASK.yawLeft ? qe : 0);
				finalDx = qeDx;
				finalDy = 0;
				finalKeys = maskWithWheel;
			}
			// 录制点已移到**物理步**（rendererMain.onPhysicsStep）：挂在本循环会漏掉
			// 鼠标（鼠标走 mousemove 直连 feedInput，不经过本循环）。
		}
		// feedInput：回放期同一回放样本只喂一次（见 lastFedReplayIndex）
		if (feed) rendererMain.feedInput(finalDx, finalDy, finalKeys);

		// 回放跑完：自动收尾（把输入交还键盘鼠标，避免"卡在最后一帧"）
		if (inputReplaying && inputPlayer.isExhausted()) endPlayback();

		// 计时挑战：玩家移动（physics 模式）→ idle → running
		if (config.physics.mode === 'physics') {
			const v = rendererMain.getCurrentVel();
			if (v.x * v.x + v.y * v.y + v.z * v.z > 1) {
				game.onPlayerMove();
			}
		}

		// HUD 本地采样（10Hz）：stats（FPS/pos/vel/cluster）+ game-stats
		if (now - lastStatsAt >= 100) {
			lastStatsAt = now;
			updateStatsUI();
		}
		if (now - lastGameStatsAt >= 100) {
			lastGameStatsAt = now;
			updateGameStatsUI();
		}
	};
	requestAnimationFrame(tick);
}

// ---------------------------------------------------------------------------
// 配置同步
// ---------------------------------------------------------------------------

function syncFullConfig(): void {
	if (!configSync) return;
	// 时机：loadBsp 在 sendWorldJson/set-spawn-points 之后调用（world 未建时 Worker 会丢弃 config，既有行为）。
	// 段顺序/每段 send+render 副作用由 createConfigSync 适配器保证（P5）。
	configSync.syncConfig();
}

// ---------------------------------------------------------------------------
// UI 辅助
// ---------------------------------------------------------------------------

/** 权威健康消息缓冲（面板「权威健康」控制台；最新在顶，限 30 条）。 */
const healthLogLines: string[] = [];
function pushHealthLog(message: string): void {
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  healthLogLines.unshift(`[${now}] ${message}`);
  if (healthLogLines.length > 30) healthLogLines.length = 30;
  const el = document.getElementById('health-log');
  if (el) el.textContent = healthLogLines.join('\n');
  const cnt = document.getElementById('health-count');
  if (cnt) cnt.textContent = String(healthLogLines.length);
}
const debugBuildRevBtn = document.getElementById('debugBuildRev') as HTMLButtonElement | null;
const debugBuildRevTextEl = document.getElementById('debugBuildRevText');
if (debugBuildRevTextEl) {
	debugBuildRevTextEl.textContent = RENDER_REV;
	debugBuildRevTextEl.title = RENDER_REV;
}
let debugRevCopiedTimer = 0;
debugBuildRevBtn?.addEventListener('click', () => {
	void navigator.clipboard?.writeText(RENDER_REV).catch(() => {});
	debugBuildRevBtn.classList.add('copied');
	window.clearTimeout(debugRevCopiedTimer);
	debugRevCopiedTimer = window.setTimeout(() => {
		debugBuildRevBtn.classList.remove('copied');
	}, 1200);
});

const healthClearBtn = document.getElementById('health-clear');
healthClearBtn?.addEventListener('click', () => {
  healthLogLines.length = 0;
  const el = document.getElementById('health-log');
  if (el) el.textContent = '（无消息）';
  const cnt = document.getElementById('health-count');
  if (cnt) cnt.textContent = '0';
});
function setStatus(msg: string, cls: 'success' | 'error' | ''): void {
	if (dom.statusEl) {
		dom.statusEl.textContent = msg;
		dom.statusEl.className = cls ? `status ${cls}` : 'status';
	}
}

function setError(msg: string): void {
	if (dom.errorEl) {
		dom.errorEl.textContent = msg;
		dom.errorEl.style.display = msg ? 'block' : 'none';
	}
	console.error(`[app] ${msg}`);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

void main();

// ── 关闭确认兜底（Ctrl+W 防误关）─────────────────────────────────────
// 浏览器不允许页面用 keydown preventDefault 拦截 Ctrl+W 这类浏览器快捷键，
// 但 beforeunload 可以：标签页关闭 / 刷新 / 离开前弹**原生确认框**（「离开页面？」，
// 文案由浏览器定、无法自定义；页面需先有过交互才弹——无激活时浏览器直接放行防滥用）。
// BSP 长解析 / 长会话中途误关的页面在这里多一道反悔的机会；但**只在装了地图时拦**（T-056）——
// 空态（什么都没加载）的刷新 / 关闭本来就不丢东西，无条件拦只是噪音。
window.addEventListener('beforeunload', (e) => {
  flushPhysicsPrefsSave(); // 300ms debounce 内的最后一次手动改动别丢
  if (!shouldConfirmClose({ hasMap: teleportMapName !== '' })) return;
  e.preventDefault();
  e.returnValue = ''; // 触发确认框所必需（Chrome/Edge 约定）
});
