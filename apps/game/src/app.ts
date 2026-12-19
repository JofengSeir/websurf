/** WebSurf-game — 主线程入口（`main` 装配全流程，文件末 `void main` 触发）。 */

import { createConfig, LOCKED_TICK_RATE, applyConfigPatch } from './config.js'; import { optDom } from './dom-optional.js';
import type { RuntimeConfig } from './config.js';
import { BspProcessor, decode_vtf_to_png, decompress_mtz } from '../pkg/websurf_wasm.js';
import { InputBridge } from './input/input-bridge.js';
import { KeyboardInput } from '../../../src/ts-shared/input/keyboard.js';
import { ACTION_LABELS, codeLabel, loadKeymap, type BindableAction } from '../../../src/ts-shared/input/keymap.js';
import type { KeyState } from '../../../src/ts-shared/input/key-mask.js';
import { installCloseGuard } from '../../../src/ts-shared/dom/close-guard.js';
import { createMapReloadScheduler } from '../../../src/ts-shared/app/map-reload.js';
import { bindBuildRevCopy, readEmbeddedGlobal, setStatusBadge } from '../../../src/ts-shared/app/dom-helpers.js';
import { createLoadingOverlay } from '../../../src/ts-shared/dom/loading-overlay.js';
import { ChatOverlay } from '../../../src/ts-shared/dom/chat-overlay.js';
import { roundEndNotice, type RoundPhase } from '../../../src/ts-shared/gameplay/round-controller.js';
import { createDprWatcher } from '../../../src/ts-shared/dom/dpr-watcher.js';
import { MouseBuffer } from '../../../src/ts-shared/input/mouse-buffer.js';
import { PointerLockController } from '../../../src/ts-shared/input/pointer-lock.js';
import { keysToMask, KEY_MASK } from '../../../src/ts-shared/input/key-mask.js';
import { bindAdaptiveMouseDelta, layerMouseDelta, qeEquivalentDx } from '../../../src/ts-shared/input/input-layer.js';
import { buildWorldBundle } from '../../../src/ts-shared/phys/world-builder.js'; import { loadBspInWorker } from '../../../src/ts-shared/app/bsp-worker-client.js'; import { buildSkyboxCubeTexture, collectSkyboxFaces, type SkyboxProcessorLike } from '../../../src/renderer-shared/environment/skybox.js'; import { fogParamsFromEntities } from '../../../src/renderer-shared/environment/fog-controller.js'; import { skyCameraFromEntities, type SkyCameraParams } from '../../../src/renderer-shared/environment/miniature-sky.js';
import { RendererMain } from './renderer/renderer-main.js';
import { PanelController } from './panel/panel-controller.js';
import { bindPractice, speedReadout } from '../../../src/ts-shared/gameplay/practice.js';
import { readRenderPrefs } from '../../../src/renderer-shared/config/render-prefs.js';
import { buildRenderPanel, createRenderPanelApi } from '../../../src/renderer-shared/config/render-panel-ui.js';
import { RENDER_REV } from '../../../src/renderer-shared/scene/render-session.js';
import {
  createAppRuntime,
  type AppHooks,
  type AppRuntime,
} from '../../../src/ts-shared/app/app-runtime.js';
import { createConfigSync, type ConfigSync } from '../../../src/ts-shared/app/config-sync.js';
import { installDeployFreshness } from '../../../src/ts-shared/app/deploy-freshness.js';

// 部署新鲜度自检：线上页面检测到新部署时提示并默认强制刷新；本地占位符下自动 no-op。
installDeployFreshness();

export type { BindableAction };
startGame();

function startGame(): void {
const config: RuntimeConfig = createConfig();

const dom = {
  canvas: document.getElementById('preview') as HTMLCanvasElement | null,
  fileInput: optDom<HTMLInputElement>('bspFile'),
  statusEl: document.getElementById('status') as HTMLElement | null,
  statsEl: document.getElementById('stats') as HTMLElement | null,
  keys: document.getElementById('keys') as HTMLElement | null,
  weaponHud: document.getElementById('weaponHud') as HTMLElement | null,
  weaponNameEl: document.getElementById('weaponName') as HTMLElement | null,
  weaponAmmoEl: document.getElementById('weaponAmmo') as HTMLElement | null,
  weaponHintEl: document.getElementById('weaponHint') as HTMLElement | null,
  spawnSelect: optDom<HTMLSelectElement>('spawnSelect'),
  respawnBtn: optDom<HTMLButtonElement>('respawnBtn'),
  fpsEl: document.getElementById('fps') as HTMLElement | null,
  // 地图加载进度覆盖层（showLoading / advanceLoading / finishLoading / failLoading 操作这些元素）
  loadingOverlay: document.getElementById('loadingOverlay') as HTMLElement | null,
  loadingSub: document.getElementById('loadingSub') as HTMLElement | null,
  loadingFill: document.getElementById('loadingFill') as HTMLElement | null,
  loadingStage: document.getElementById('loadingStage') as HTMLElement | null,
  loadingPct: document.getElementById('loadingPct') as HTMLElement | null,
  // 面板侧栏页脚：当前地图名 + 构建版本（点击复制）
  panelMapName: document.getElementById('panelMapName') as HTMLElement | null,
  panelBuildRev: document.getElementById('panelBuildRev') as HTMLButtonElement | null,
  panelBuildRevText: document.getElementById('panelBuildRevText') as HTMLElement | null,
} as const;

const keyboard = new KeyboardInput(loadKeymap());
// 键位表变更 → 立即刷新左下角按键簇标签；HUD 与面板读同一份 loadKeymap
keyboard.onKeymapChange(() => syncKeyHudLabels());
const mouseBuffer = new MouseBuffer();
const pointerLock = new PointerLockController();

let bridge: InputBridge | null = null;
let renderer: RendererMain | null = null;
/** 地图聊天框：渲 `point_servercommand` / `point_clientcommand` 的 `say` 提示。 */
let chatOverlay: ChatOverlay | null = null;
/** 上一份回合阶段：只在进入 ended 的那一次输出结束提示。 */
let lastRoundPhase: RoundPhase | null = null;
/** 共享 bootstrap 实例：死亡阈值等「端侧决定时机」的下发必须经它。 */
let appRuntime: AppRuntime<RuntimeConfig, RendererMain, InputBridge> | null = null;
let panel: PanelController | null = null;
let sceneReady = false;
/** 主线程 wasm 初始化 promise：handleLoadBsp 调 buildWorldBundle 前 await 它（decompress_mtz 依赖）。 */
let mainWasmReady: Promise<void> = Promise.resolve();

/** game 段同步清单（4 段：physics/input/player/hud；下发副作用全在 bridge.sendConfig 内）。 */
const CONFIG_SYNC_SECTIONS: ReadonlyArray<keyof RuntimeConfig> = ['physics', 'input', 'player', 'hud'];
/** config 段同步实例：AppRuntime 就绪后构造。 */
let configSync: ConfigSync<RuntimeConfig> | null = null;
/** 速度面板刷新门控时刻（ms）：输入循环间隔 ≥125ms 才调 updateSpeedHud。 */
let speedUpdateAt = 0;
/** 鼠标左键是否按住；只有连发枪械在输入循环里据此持续开火。 */
let attackHeld = false;
/** bindInput 内建立的开火入口（含开火/命中反馈），输入循环用它承接按住连发。 */
let fireHeldAttack: (() => void) | null = null;
/** 滚轮跳待消费标志：wheel 事件置位，输入循环下一帧把它并入键位掩码后清零。 */
let wheelJumpPending = false;
/** 当前地图名（handleLoadBsp 去掉 .bsp 后缀写入；SavePointStore 以它为持久化键）。 */
let currentMapName = '';
let practice: ReturnType<typeof bindPractice>;

/** game 薄入口：通道判定/renderMode/wasm 注入/桥接/渲染器与通用回调骨架/init·start/主线程 wasm 预热全部走共享 createAppRuntime（9 步固定序见 runtime 文件头）。 */
async function main(): Promise<void> {
  if (!dom.canvas) {
    console.error('[app] canvas#preview 未找到');
    return;
  }

  const renderMode = resolveRenderMode();
  console.info(
    renderMode === 'worker'
      ? '[render-mode] OffscreenCanvas 独立渲染 Worker 模式'
      : '[render-mode] 主线程渲染模式',
  );

  // 1-2. 通道骨架 + 主线程 wasm 预热 → 共享 bootstrap
  const runtime = createAppRuntime<RuntimeConfig, RendererMain, InputBridge>(
    {
      id: 'game',
      canvas: dom.canvas,
      config,
    },
    createGameHooks(renderMode),
  );
  appRuntime = runtime;

  // 3. 模块级引用直接指向 runtime 装配结果（面板/输入/载图与错误处理代码不改）
  chatOverlay = new ChatOverlay({ left: 12, bottom: 56 });
  renderer = runtime.renderer;
  if (renderer) renderer.onChatMessage = (text) => chatOverlay?.push(text);
  if (renderer) {
    renderer.onRoundStateChange = (state) => {
      const notice = roundEndNotice(lastRoundPhase, state);
      if (notice) chatOverlay?.push(notice);
      lastRoundPhase = state.phase;
    };
  }
  mainWasmReady = runtime.wasmReady;
  bridge = runtime.bridge;
  if (!bridge) {
    setError('InputBridge 装配未完成（bridgePhase=after-init 应在 init/start 后创建）');
    return;
  }

  renderer.onMapPhysicsParam = (name, value) => bridge?.sendSetMapPhysicsParam(name, value);

  // 3.1 config 段同步实例：构造点=AppRuntime 就绪后；render 缺省（副作用全在 bridge.sendConfig 内）。
  // applyPatch 调端 applyConfigPatch（段缺失或非对象时静默返回）；send 直接走 bridge。
  configSync = createConfigSync<RuntimeConfig, RendererMain | null, InputBridge>({
    config,
    sections: CONFIG_SYNC_SECTIONS,
    applyPatch: (section, patch) => applyConfigPatch(config, section, patch),
    send: (section, patch) => bridge?.sendConfig(section, patch),
  });
  // 启动段：此时世界未建，与物理相关的段由 bridge 暂存，载图后再统一同步。
  syncFullConfig();

  // 面板和共享练习动作在初始偏好加载后接线。
  panel = new PanelController(
    config,
    bridge,
    renderer,
    () => pointerLock.isLocked(),
    () => practice.cancelRecording(),
    () => renderPanelHandle?.resetAll(),
    () => practice.resetKeys(),
    () => practice.syncControls(),
    (msg) => setStatus(msg, 'success'),
  );
  practice = bindPractice({
    config, keyboard, host: renderer, status: setStatus,
    canPlay: () => sceneReady && pointerLock.isLocked(),
    onSpeed: noclipSpeed => bridge?.sendConfig('input', { noclipSpeed }),
    onChange: () => panel?.save(),
  });
  initPanelMeta();
  renderer.syncRenderPrefs(readRenderPrefs());
  renderer.setOptimizeFlags(config.optimize);

  // 5. 输入绑定（按键簇标签先就位，避免首帧显示 HTML 里的默认键名）
  initKeyHud();
  bindInput();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      renderer?.setHidden(document.hidden);
    });
  }
  startInputLoop();
}

/** 默认主线程渲染，WebGL 上下文参数由共享呈递设置控制。 */
function resolveRenderMode(): 'main' | 'worker' {
  const g = globalThis as { __vbspRenderWorkerOn?: boolean };
  if (g.__vbspRenderWorkerOn !== true) return 'main';
  const isolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
  const capable =
    isolated &&
    typeof SharedArrayBuffer !== 'undefined' &&
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function' &&
    !readEmbedded('__VBSP_WORKER_JS__');
  return capable ? 'worker' : 'main';
}

/** 读取构建注入的全局（内嵌 worker/wasm base64；dev 模式为 undefined）。 */
const readEmbedded = readEmbeddedGlobal;

/** game 端特有 hook：createAppRuntime 只负责通用 9 步骨架，端差异全部在这里声明。 */
function createGameHooks(
  renderMode: 'main' | 'worker',
): AppHooks<RuntimeConfig, RendererMain, InputBridge> {
  return {
    // 主线程 wasm 懒初始化（BspProcessor + PhysWorld 同模块；dist 内嵌 base64）
    ensureMainWasm: (ctx) =>
      ctx.renderer!.initPrediction('./websurf_wasm_bg.wasm', readEmbedded('__VBSP_WASM_B64__')),
    deathThresholdPolicy: 'after-scene',
    // createAppRuntime 负责通用装配骨架；BSP→SceneData 流程在 handleLoadBsp（onSceneBundle 留空占位）。
    onSceneBundle: (_bundle, _message) => {},
    createRenderer: () => new RendererMain(renderMode),
    createInputBridge: (ctx) => new InputBridge(ctx.renderer!, ctx.config),
    afterRendererStart: (ctx) => {
      // 出帧探针（自动化验证仪器；只往 globalThis 挂对象，不改变渲染/物理行为）
      ctx.renderer?.installFrameProbe();
    },
    status: (message, kind) => setStatus(message, kind ?? ''),
    error: (message) => setError(message),
    // 只记录；下发仍由 handleLoadBsp 在 buildPredictionWorld 之后经 bridge 发一次
    onSceneLoaded: (deathY) => {
      pendingDeathY = deathY;
    },
  };
}

function bindInput(): void {
  if (!dom.canvas) return;
  keyboard.bind(window);
  let shotFeedbackTimer = 0;
  let hitFeedbackTimer = 0;
  /** 左键开火反馈：miss 也闪一下准星，命中才显示中心交叉标记。 */
  const showAttackFeedback = (hit: number): void => {
    const crosshair = document.getElementById('crosshair');
    if (!crosshair) return;
    crosshair.classList.remove('firing');
    void crosshair.offsetWidth;
    crosshair.classList.add('firing');
    window.clearTimeout(shotFeedbackTimer);
    shotFeedbackTimer = window.setTimeout(() => crosshair.classList.remove('firing'), 90);
    if (hit <= 0) return;
    crosshair.classList.remove('hit');
    void crosshair.offsetWidth;
    crosshair.classList.add('hit');
    window.clearTimeout(hitFeedbackTimer);
    hitFeedbackTimer = window.setTimeout(() => crosshair.classList.remove('hit'), 180);
  };
  const fireAttack = (): void => {
    const outcome = renderer?.attackPressed();
    // 冷却/换弹中或玩家死亡时不算一次开火，也不闪枪口反馈。
    if (!outcome || !outcome.fired) return;
    showAttackFeedback(outcome.hit);
  };
  fireHeldAttack = fireAttack;

  // +use：F 键（按住不重复触发）。与 WASD 同口径，只在 Pointer Lock 锁定时生效；
  // 选靶由渲染器按相机视线完成，按钮/门走地图既有实体 I/O。
  window.addEventListener('keydown', (event) => {
    if (event.code !== 'KeyF' || event.repeat || !pointerLock.isLocked()) return;
    const target = event.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select')) return;
    renderer?.usePressed();
  });

  // +attack：左键开火（有枪按枪械弹匣/冷却，徒手仍可打 Boss / 破坏物 / 射击按钮）；右键换弹。
  window.addEventListener('mousedown', (event) => {
    if (!pointerLock.isLocked()) return;
    if (event.button === 2) {
      event.preventDefault();
      renderer?.reloadWeapon();
      return;
    }
    if (event.button !== 0) return;
    attackHeld = true;
    fireAttack();
  });
  window.addEventListener('mouseup', (event) => {
    if (event.button === 0) attackHeld = false;
  });
  window.addEventListener('contextmenu', (event) => {
    if (pointerLock.isLocked()) event.preventDefault();
  });

  const handleMouseDelta = (mx: number, my: number): void => {
    const r = mouseBuffer.process(mx, my);
    if (!r) return;
    const mask = keyboard.getMask();
    // 灵敏度输入层应用：物理侧 sensitivity 固定 1，这里乘入角度增量后统一分发
    // （改灵敏度只改这个系数，物理只吃这一份已缩放输入 → 角度永不因灵敏度分叉）
    const { dx, dy } = layerMouseDelta(r.dx, r.dy, config.input.sensitivity);
    renderer?.feedInput(dx, dy, mask); // 主线程渲染物理输入
  };
  // 鼠标增量：pointerrawupdate 优先 / mousemove 自动回退 + 锁变化复位，共享输入层统一实现。
  const mouseDelta = bindAdaptiveMouseDelta({
    isActive: () => pointerLock.isLocked(),
    onDelta: (mx, my) => handleMouseDelta(mx, my),
  });
  keyboard.onStateChange((mask) => {
    if (pointerLock.isLocked() && sceneReady) renderer?.feedInput(0, 0, mask);
  });

  // 点击锁定视角：监听 document，不是 canvas。
  const UI_HIT_SELECTOR =
    '#panel, #panelClose, .modal, .modal-box, .modal-backdrop, [data-ui-block-lock]';
  document.addEventListener('click', (e) => {
    if (!sceneReady || pointerLock.isLocked()) return;
    const target = e.target as Element | null;
    if (target && typeof target.closest === 'function' && target.closest(UI_HIT_SELECTOR)) return;
    // `requestLock` 返回 `Promise<boolean>`，直接等待锁定结果。
    const p = pointerLock.requestLock(dom.canvas!);
    p.then((ok) => {
      if (!ok) setStatus('锁定失败，请再次点击画布（确保焦点在页面内）', 'error');
    });
  });

  pointerLock.onLockChange((locked) => {
    attackHeld = false;
    mouseDelta.resetRawLatch();
    mouseBuffer.onLockChange(locked);
    // 按键捕获门控：仅锁定时接受按键；退锁（ESC 打开面板）后忽略面板内按键
    keyboard.setEnabled(locked);
    keyboard.reset();
    // 清主线程物理待喂输入（防 ESC 前最后输入/按住键残留）；退锁后输入循环
    // 每帧喂 mask=0，一帧内自愈。
    renderer?.clearPendingInput();
    // 重锁时清滚轮跳 pending（面板期间滚动不产生跳跃）
    wheelJumpPending = false;
    // 面板状态机：锁定 → 隐藏；退锁（ESC）→ 弹出
    panel?.updateVisibility(sceneReady);
    if (locked) setStatus('已锁定。WASD 移动，鼠标视角，F 使用，ESC 打开面板。', '');
  });

  window.addEventListener('resize', () => {
    if (dom.canvas) renderer?.resize(dom.canvas.clientWidth, dom.canvas.clientHeight, window.devicePixelRatio);
  });

  window.addEventListener('blur', () => {
    attackHeld = false;
    keyboard.reset();
    // 页面失焦：rAF 后台停摆会让主线程物理停在失焦前键位继续移动——立即显式
    // clearPendingInput 清待喂键位/视角增量。
    renderer?.clearPendingInput();
  });

  // 滚轮跳：wheel 事件置位，下一帧并入 jump（Rust apply_input 处理 0x100 位）。
  // 仅锁定时置位：面板打开时滚动面板不触发跳跃（否则改参数时角色乱跳）
  window.addEventListener('wheel', () => {
    if (pointerLock.isLocked() && sceneReady) {
      wheelJumpPending = true;
      renderer?.feedInput(0, 0, keyboard.getMask() | KEY_MASK.wheelJump);
    }
  });

  // 加载地图按钮 → 触发隐藏 file input。
  optDom<HTMLButtonElement>('loadMapBtn')?.addEventListener('click', () => {
    dom.fileInput?.click();
  });

  const loadMapFile = async (file: File): Promise<void> => {
    if (!renderer) return;
    // 记住 File 引用（不复制字节、不额外占内存）：面板「重载类」项改完要重建这张图
    lastMapFile = file;
    await handleLoadBsp(file.name, await file.arrayBuffer());
    // 解析失败由 handleLoadBsp 内部置错，sceneReady 保持 false。
  };

  dom.fileInput?.addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !renderer) return;
    input.value = '';
    await loadMapFile(file);
  });

  // 拖放 .bsp 载图。
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    if (!/\.bsp$/i.test(file.name)) return;
    void loadMapFile(file);
  });

  dom.respawnBtn?.addEventListener('click', () => bridge?.sendRespawn());

  // Spawn 选择（input + change 双监听：重选当前值/部分浏览器只触发 input 时也能响应；去重防重复传送）。统一走 bridge.sendTeleport
  let lastTeleportIdx = -1;
  const onSpawnPick = (idx: number): void => {
    if (idx === lastTeleportIdx || Number.isNaN(idx)) return;
    lastTeleportIdx = idx;
    bridge?.sendTeleport(idx);
  };
  dom.spawnSelect?.addEventListener('change', (e) => {
    onSpawnPick(parseInt((e.target as HTMLSelectElement).value, 10));
  });
  dom.spawnSelect?.addEventListener('input', (e) => {
    onSpawnPick(parseInt((e.target as HTMLSelectElement).value, 10));
  });
}

/** 低帧自检：把「为什么这台机器只有 N FPS」一次性打出来（GPU/焦点/视口），避免用户只能报「帧率不行」而无定位信息。仅在低帧时打印，正常机器零噪音。 */
let lowFpsWarnedAt = 0;
let lowFpsStreak = 0;
/** 最近 120 帧帧间隔环形缓冲：热路径只写槽位，不再 push/shift（长会话零数组搬移）。 */
const frameDeltas = new Float64Array(120);
let frameDeltaAt = 0;
let frameDeltaCount = 0;
/** 低帧自检排序缓冲：复用模块级数组，避免每次告警都新分配 + GC（只在低频告警路径写）。 */
const sortedFrameDeltas = new Float64Array(frameDeltas.length);
function reportLowFps(fps: number, now: number): void {
  if (!sceneReady) return; // 加载/合并期本来就会掉帧，不算问题
  lowFpsStreak++;
  if (lowFpsStreak < 3 || now - lowFpsWarnedAt < 8000) return;
  lowFpsWarnedAt = now;
  lowFpsStreak = 0;
  // 仅在低频自检（≥8s 一次）时按有效样本排序；复用模块级 scratch（零分配），
  // 环形缓冲未回绕时 tail 槽是初始 0，只取前 `count` 个有效样本。
  const count = frameDeltaCount;
  const sorted = sortedFrameDeltas.subarray(0, count);
  sorted.set(frameDeltas.subarray(0, count));
  sorted.sort();
  const median = count ? sorted[Math.floor(count / 2)] : 0;
  let gpu = '?';
  try {
    const canvas = document.querySelector('canvas');
    const gl = canvas?.getContext('webgl2') as WebGL2RenderingContext | null;
    const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
    gpu = dbg ? String(gl!.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : 'unmasked-unavailable';
  } catch {
    /* 取不到就不写 */
  }
  const canvas = document.querySelector('canvas');
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  const info = {
    fps,
    frameMs: +median.toFixed(2),
    gpu,
    canvas: canvas ? `${canvas.width}x${canvas.height}` : 'none',
    cssSize: `${innerWidth}x${innerHeight}`,
    dpr: devicePixelRatio,
    visible: document.visibilityState,
    focused: document.hasFocus(),
    heapMB: mem ? +(mem.usedJSHeapSize / 1048576).toFixed(0) : undefined,
  };
  console.warn('[perf] 低帧自检', info);
  if (dom.fpsEl) {
    const hint = /swiftshader|software|basic render/i.test(info.gpu)
      ? '软件渲染（浏览器没启用 GPU：设置 → 系统和性能 → 使用硬件加速 → 重启浏览器）'
      : /intel/i.test(info.gpu)
        ? '核显渲染'
        : info.visible !== 'visible'
          ? '页面在后台被限帧'
          : !info.focused
            ? '窗口未聚焦（浏览器可能限帧）'
            : `GPU: ${info.gpu}`;
    dom.fpsEl.title = `${JSON.stringify(info, null, 2)}\n${hint}`;
    dom.fpsEl.textContent = `${fps} FPS ⚠`;
  }
}

/** 主线程渲染前采样：按键/滚轮 → 主线程物理输入（与渲染同帧同拍，消除独立 rAF 顺序错位带来的 1 帧延迟）。 */
function startInputLoop(): void {
  let fpsFrames = 0;
  let fpsTime = 0;
  let lastQeMs = 0;
  let lastFrameAt = 0;
  let lastWorkerFrames = renderer?.getRenderedFrameCount() ?? null;
  // 跨屏 DPR 变化（浏览器不派发 resize）：共享轮询器每 30 帧读一次，变了按新 dpr 重设尺寸。
  const dprWatcher = createDprWatcher((dpr) => {
    if (dom.canvas) renderer?.resize(dom.canvas.clientWidth, dom.canvas.clientHeight, dpr);
  });
  const sampleFrame = (now: number): void => {
    dprWatcher.poll();
    // HUD 双指标（计算 Hz / 呈现 fps）：并入本 rAF，500ms 节流与 DOM 去重在 tickComputeHud 内
    panel?.tickComputeHud(now);
    // FPS 显示（左上角，每秒刷新；不依赖场景就绪）
    fpsFrames++;
    if (lastFrameAt !== 0) {
      frameDeltas[frameDeltaAt] = now - lastFrameAt;
      frameDeltaAt = (frameDeltaAt + 1) % frameDeltas.length;
      if (frameDeltaCount < frameDeltas.length) frameDeltaCount++;
    }
    lastFrameAt = now;
    if (now - fpsTime >= 1000) {
      const workerFrames = renderer?.getRenderedFrameCount() ?? null;
      let displayFps = fpsFrames;
      if (workerFrames !== null && lastWorkerFrames !== null) {
        const delta = workerFrames - lastWorkerFrames;
        if (delta > 0) displayFps = delta;
      }
      lastWorkerFrames = workerFrames;
      if (dom.fpsEl) dom.fpsEl.textContent = displayFps < 50 ? `${displayFps} FPS ⚠` : `${displayFps} FPS`;
      if (displayFps < 50) reportLowFps(displayFps, now);
      else lowFpsStreak = 0;
      fpsFrames = 0;
      fpsTime = now;
    }
    updateWeaponHud();
    if (!bridge || !sceneReady) return;
    // 未锁定（面板打开）时强制输入为 0：面板内按键不进入物理（keyboard 已禁用，
    // 这里双保险防 ESC 前后按键状态残留）
    const keyState = keyboard.getStateRef();
    const mask = pointerLock.isLocked() ? keysToMask(keyState) : 0;
    if (attackHeld && pointerLock.isLocked() && renderer?.getWeaponHud()?.automatic) fireHeldAttack?.();
    updateKeyHud(keyState); // 左下角按键簇高亮（仅状态变化时写 DOM）
    // 滚轮跳：仅锁定时并入本帧输入（消费一次即清；renderer.feedInput 内对 wheelJump 做锁存，防被高刷覆盖）
    const maskWithWheel = pointerLock.isLocked() && wheelJumpPending ? mask | KEY_MASK.wheelJump : mask;
    wheelJumpPending = false;
    // Q/E 转向 → 等效鼠标增量：按住时折算到鼠标的量上，但作为独立增量；与真实鼠标同一输入通道（feedInput 入队、计算步消费同源输入 → 角度天然一致）。
    const dtF = lastQeMs === 0 ? 1 / 144 : Math.min((now - lastQeMs) / 1000, 0.1);
    lastQeMs = now;
    const qe = qeEquivalentDx(config.input.yawBindSpeed, dtF);
    const qeDx = (maskWithWheel & KEY_MASK.yawRight ? qe : 0) - (maskWithWheel & KEY_MASK.yawLeft ? qe : 0);
    renderer?.feedInput(qeDx, 0, maskWithWheel); // 主线程物理按键 + Q/E 等效鼠标量
    // 速度面板 8Hz（0.125s）
    if (now - speedUpdateAt >= 125) {
      speedUpdateAt = now;
      updateSpeedHud();
    }
  };
  if (renderer) {
    renderer.onBeforeRender = sampleFrame;
  } else {
    const tick = (now: number): void => {
      requestAnimationFrame(tick);
      sampleFrame(now);
    };
    requestAnimationFrame(tick);
  }
}

/** 速度面板的持久子节点：数字用 Text、分隔符/单位用 span，首版建好后只改 nodeValue/display。 */
interface SpeedHudNodes {
  main: Text;
  sep: HTMLSpanElement;
  second: Text;
  unit: HTMLSpanElement;
}
let speedHudNodes: SpeedHudNodes | null = null;
/** 上一次渲染内容键（mode|主数字|次数字）：未变化时零 DOM 写。 */
let lastSpeedKey = '';

/** 上一次武器 HUD 内容键；未装备/切图后清空并再隐藏。 */
let lastWeaponHudKey = '';

/** 武器 HUD 只在弹药/换弹/换枪变化时写 DOM（每帧 `sampleFrame` 调用，无变化零写入）。 */
function updateWeaponHud(): void {
  if (!dom.weaponHud) return;
  const hud = sceneReady ? renderer?.getWeaponHud() ?? null : null;
  if (!hud) {
    if (lastWeaponHudKey !== '') {
      lastWeaponHudKey = '';
      dom.weaponHud.hidden = true;
    }
    return;
  }
  const key = `${hud.className}|${hud.magazine}|${hud.magazineSize}|${hud.reserve}|${hud.reloading}`;
  if (key === lastWeaponHudKey) return;
  lastWeaponHudKey = key;
  dom.weaponHud.hidden = false;
  if (dom.weaponNameEl) dom.weaponNameEl.textContent = hud.displayName;
  if (dom.weaponAmmoEl) dom.weaponAmmoEl.textContent = `${hud.magazine} / ${hud.magazineSize}  ·  ${hud.reserve}`;
  if (dom.weaponHintEl) dom.weaponHintEl.textContent = hud.reloading ? '换弹中…' : '右键换弹';
}

/** 首次创建持久子节点（后续只更新文本节点）。 */
function ensureSpeedHudNodes(el: HTMLElement): SpeedHudNodes {
  if (speedHudNodes) return speedHudNodes;
  el.textContent = '';
  const main = document.createTextNode('');
  const sep = document.createElement('span');
  sep.className = 'vsep';
  sep.textContent = '｜';
  sep.style.display = 'none';
  const second = document.createTextNode('');
  const unit = document.createElement('span');
  unit.className = 'unit';
  unit.textContent = ' u/s';
  el.append(main, sep, second, unit);
  speedHudNodes = { main, sep, second, unit };
  return speedHudNodes;
}

/** 速度面板：从主线程唯一物理线采样，8Hz 低频。纯数字无文字；文本未变时不触碰 DOM。 */
function updateSpeedHud(): void {
  if (!renderer || !dom.statsEl) return;
  const v = renderer.getCurrentVel();
  const mode = config.hud.speedMode;
  const { main: mainText, second: secondText } = speedReadout(v, mode);
  const key = `${mode}|${mainText}|${secondText}`;
  if (key === lastSpeedKey) return;
  lastSpeedKey = key;
  const nodes = ensureSpeedHudNodes(dom.statsEl);
  nodes.main.nodeValue = mainText;
  nodes.second.nodeValue = secondText;
  nodes.sep.style.display = secondText === '' ? 'none' : '';
}

// 左下角按键簇（#keys）：标签取自当前键位、高亮取实时输入
/** 键簇覆盖的动作（与 index.html 的 data-action 一一对应）。 */
const KEY_HUD_ACTIONS: readonly BindableAction[] = [
  'yawLeft', 'forward', 'yawRight', 'left', 'backward', 'right', 'duck', 'jump',
];
const keyHudEls = new Map<BindableAction, HTMLElement>();

/** 初始化：按 data-action 收集 8 个键位元素并写入首版标签。 */
function initKeyHud(): void {
  if (!dom.keys) return;
  for (const el of Array.from(dom.keys.querySelectorAll<HTMLElement>('[data-action]'))) {
    const action = el.dataset.action as BindableAction | undefined;
    if (action && KEY_HUD_ACTIONS.includes(action)) keyHudEls.set(action, el);
  }
  syncKeyHudLabels();
}

/** 写入标签：取该动作第一个绑定键的显示名（与面板「按键」模块同源：`loadKeymap` + `codeLabel`），随面板改键更新。 */
function syncKeyHudLabels(): void {
  if (keyHudEls.size === 0) return;
  const keymap = loadKeymap();
  for (const [action, el] of keyHudEls) {
    const codes = keymap[action] ?? [];
    if (codes.length === 0) {
      el.textContent = '—';
      el.classList.add('off');
      el.title = `${ACTION_LABELS[action]}：未绑定（已禁用）`;
    } else {
      el.textContent = codeLabel(codes[0]);
      el.classList.remove('off');
      el.title = `${ACTION_LABELS[action]}（${codes.map(codeLabel).join(' / ')}）`;
    }
  }
}

/** 高亮：逐帧调用，但仅在状态变化时写 DOM（静止时零开销）。 */
let keyHudMask = -1;
function updateKeyHud(state: KeyState): void {
  if (keyHudEls.size === 0 || !dom.keys) return;
  const mask = keysToMask(state);
  if (mask === keyHudMask) return;
  keyHudMask = mask;
  for (const [action, el] of keyHudEls) el.classList.toggle('on', action !== 'noclip' && state[action] === true);
}

/** 最近一次载入的地图文件引用（面板重载类项改完要重建它；File 引用不占内存）。 */
let lastMapFile: File | null = null;
/** loadScene 回调先记下场景包围盒最小 Y（death_y）；buildPredictionWorld 之后再下发——回调到达时 predPhys 还是 null，当场 setDeathY 是空跑。 */
let pendingDeathY: number | null = null;
/** 面板重载类项改完后自动重建已载入地图（250 ms 内多次写入只重建一次；未载图时提示载入后生效）。 */
const mapReloader = createMapReloadScheduler({
  getFile: () => lastMapFile,
  onNoMap: () => setStatus('面板已改；当前未载入地图，载入后生效。', ''),
  onReload: async (file) => handleLoadBsp(file.name, await file.arrayBuffer()),
});
function scheduleMapReload(): void {
  mapReloader.schedule();
}

/** 主线程加载 BSP（物理与渲染均在主线程；BSP 解析优先短生命周期 Loader Worker，不可用回退主线程）。 */
async function handleLoadBsp(fileName: string, bytes: ArrayBuffer): Promise<void> {
  if (!renderer) {
    setError('渲染器未就绪');
    return;
  }
  // 换图清空上一张图的聊天提示。
  chatOverlay?.clear();
  lastRoundPhase = null;
  // 存点按地图持久化：记录地图名并加载该地图存点列表（换地图清空/载入）
  currentMapName = fileName.replace(/\.bsp$/i, '');
  if (dom.panelMapName) {
    dom.panelMapName.textContent = currentMapName || '未载入';
    dom.panelMapName.title = currentMapName;
  }
  renderPanelHandle?.sync(); // 顶部「未载入地图」状态行随之收起
  sceneReady = false;
  practice.loadMap(currentMapName);
  panel?.hide(true);
  // 主线程 wasm 就绪（BspProcessor / decompress_mtz 都来自该模块；失败即无法解析，报错并中止）
  await mainWasmReady.catch((e) => { console.error('[app] 主线程 wasm 初始化失败，无法解析地图：', e); setStatus('主线程 wasm 初始化失败，无法加载地图（详见控制台）', 'error'); throw e; });
  renderer.disposeScene();
  setStatus(`正在加载 ${fileName}（解析 BSP）...`, '');
  showLoading(fileName);
  await new Promise((r) => setTimeout(r, 0)); // 让 UI 先更新（解析耗时较长）
  try {
    const workerRes = await loadBspInWorker({
      worker: { inlineJs: readEmbedded('__VBSP_WORKER_JS__'), url: './worker.js' },
      wasm: {
        inlineB64: readEmbedded('__VBSP_WASM_B64__'),
        mtzB64: readEmbedded('__VBSP_TEXTURES_MTZ_B64__'),
        url: './websurf_wasm_bg.wasm',
      },
      bspBytes: bytes,
      colliderEncoding: 'bin',
      onProgress: (stage) => advanceLoading(stage),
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
      try {
        skyboxFaces = collectSkyboxFaces(proc, (v) => decode_vtf_to_png(v));
        entitiesJson = proc.parse_entities();
        bundle = await buildWorldBundle(proc, {
          // 主线程物理与 BSP Loader Worker 只接收 WSBW 二进制（colliderEncoding: 'bin'），避免序列化两份大 JSON。
          colliderEncoding: 'bin',
          decompressMtz: decompress_mtz,
          onProgress: (stage) => advanceLoading(stage),
        });
      } finally {
        // 借用结束（含异常）后显式释放 wasm 句柄；bundle 里的字节/JSON 都已拷贝出来。
        proc.free();
      }
    }
    const fogParams = fogParamsFromEntities(entitiesJson);
    const skyCamera: SkyCameraParams | null = skyCameraFromEntities(entitiesJson);

    // 渲染场景（GLB + PVS + spawn）
    advanceLoading('构建渲染场景 (GLB)');
    const useWorkerRender = resolveRenderMode() === 'worker';
    const glbBytesLen = bundle.glbBytes.byteLength;
    const skyboxTexture = useWorkerRender ? null : await buildSkyboxCubeTexture(skyboxFaces);
    await renderer.loadScene({
      type: 'scene-data',
      glb: bundle.glbBytes,
      spawnJson: bundle.spawnJson,
      pvsJson: bundle.pvsJson,
      mosaicManifest: bundle.mosaicManifest,
      metadata: bundle.metadata,
      spawn: bundle.spawn,
      glbSizeKb: Math.round(bundle.glbBytes.byteLength / 1024),
      numSpawnPoints: bundle.spawnList.length,
      hasPvs: bundle.pvsJson.length > 2,
      skyboxTexture,
      skyboxFaces: useWorkerRender ? skyboxFaces : null,
      fogParams,
      skyCamera,
      entityIoJson: bundle.entityIoJson,
    });

    // 主线程物理世界（唯一物理世界）
    advanceLoading('构建物理世界');
    // 二进制碰撞块直接交给主线程构建唯一物理世界。
    renderer.buildPredictionWorld({
      brushBin: bundle.brushBin,
      triBin: bundle.triBin,
      brushJson: bundle.brushJson,
      triJson: bundle.triJson,
      teleportJson: bundle.teleportJson,
      spawn: bundle.spawn,
    });
    // 物理世界就绪后补设 death_y（loadScene 回调到达时 predPhys 尚未建立）。
    if (pendingDeathY !== null) {
      appRuntime?.sendDeathThreshold(pendingDeathY);
      pendingDeathY = null;
    }
    // 单权威主线程物理：predPhys 即唯一世界，没有 Worker 权威实例，
    // 也没有 world-bin 的跨线程 transfer / 权威帧同步。
    // 出生点列表（spawn 下拉切换用）
    renderer.setSpawnPoints(bundle.spawnList);
    // 参数同步（主线程物理 + 面板/输入；含灵敏度，防操作分叉）
    syncFullConfig();
    renderer.setPredictionNoclip(config.physics.mode === 'noclip');

    sceneReady = true;
    setStatus(
      `场景已加载（GLB ${Math.round(glbBytesLen / 1024)} KB，${bundle.metadata.numBrushes} brushes，` +
        `${bundle.spawnList.length} 出生点）`,
      'success',
    );
    // 出生点下拉
    if (dom.spawnSelect) {
      const spawnPoints = (JSON.parse(bundle.spawnJson) as {
        spawn_points?: Array<{ classname: string; origin: number[] }>;
      }).spawn_points ?? [];
      const escHtml = (s: string): string =>
        s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      dom.spawnSelect.innerHTML = spawnPoints
        .map(
          (sp, i) =>
            `<option value="${i}">${i}: ${escHtml(sp.classname)} (${sp.origin.map((n) => n.toFixed(0)).join(',')})</option>`,
        )
        .join('');
      dom.spawnSelect.disabled = false;
    }
    if (dom.respawnBtn) dom.respawnBtn.disabled = false;
    // 加载完成：进度冲到 100 后隐藏（面板状态机：场景就绪 → 面板隐藏，等待锁定）
    finishLoading();
    panel?.updateVisibility(true);
  } catch (err) {
    const msg = `BSP 解析失败: ${err instanceof Error ? err.message : String(err)}`;
    setError(msg);
    renderer.disposeScene(); panel?.updateVisibility(sceneReady); // 加载失败：面板状态机复位（否则 M/ESC 一直被屏蔽）
    failLoading(msg);
  }
}

function syncFullConfig(): void {
  if (!bridge || !configSync) return;
  // 锁定模式下强制 tickRate=LOCKED_TICK_RATE（66Hz，防面板/外部消息绕过），必须在 sync 前写入。
  if (config.lockTickRate) {
    config.physics.tickRate = LOCKED_TICK_RATE;
  }
  // 4 段配置由 createConfigSync 按固定顺序下发；bridge.sendConfig 内部合入配置并重建全量物理参数（player 段只同步箱体）。
  configSync.syncConfig();
}

function setStatus(msg: string, cls: 'success' | 'error' | ''): void {
  setStatusBadge(dom.statusEl, msg, cls);
}

// 地图加载进度覆盖层（共享控制器 src/ts-shared/dom/loading-overlay.ts）

const loadingOverlay = createLoadingOverlay(() => ({
  overlay: dom.loadingOverlay,
  sub: dom.loadingSub,
  fill: dom.loadingFill,
  stage: dom.loadingStage,
  pct: dom.loadingPct,
}));

function showLoading(mapName: string): void {
  loadingOverlay.show(mapName);
}

function advanceLoading(stage: string): void {
  loadingOverlay.advance(stage);
}

function finishLoading(): void {
  loadingOverlay.finish();
}

function failLoading(message: string): void {
  loadingOverlay.fail(message);
}

function setError(msg: string): void {
  const el = document.getElementById('error') as HTMLElement | null;
  if (el) {
    el.textContent = msg;
    el.classList.toggle('show', !!msg);
  }
  console.error(`[app] ${msg}`);
}

/** 共享面板句柄（载图后调 sync 刷新顶部「未载图」状态行）。 */
let renderPanelHandle: { sync: () => void; resetAll: () => void } | null = null;

function setupRenderPanel(): void {
  const host = document.getElementById('renderPanel');
  if (!host) return;
  const baseApi = createRenderPanelApi({
    app: 'game',
    onPrefApplied(item, value, prefs) {
      if (item.pref === 'camera.fov') renderer?.setFov(Number(value));
      if (item.pref === 'textureQuality') {
        config.texture.quality = prefs.textureQuality;
        void renderer?.applyTextureQuality(prefs.textureQuality);
      }
      renderer?.syncRenderPrefs(prefs);
    },
    onScheduleRebuild: () => scheduleMapReload(),
  });
  const mainPanel = buildRenderPanel(host, {
    ...baseApi,
    ids: ['fov', 'exposure', 'textureQuality', 'presentAntialias'],
    hasMap: () => currentMapName !== '',
    hideResetAll: true,
    hideGroupTitles: true,
  });
  const advHost = document.getElementById('renderAdvPanel');
  const advPanel = advHost
    ? buildRenderPanel(advHost, {
        ...baseApi,
        ids: ['lightGamma', 'ambientScale'],
        hideResetAll: true,
    hideGroupTitles: true,
      })
    : null;
  renderPanelHandle = {
    sync: () => { mainPanel.sync(); advPanel?.sync(); },
    resetAll: () => { mainPanel.resetAll(); advPanel?.resetAll(); },
  };
}

function initPanelMeta(): void {
  bindBuildRevCopy(dom.panelBuildRev, dom.panelBuildRevText, RENDER_REV);
}

setupRenderPanel();

void main();

// 关闭确认兜底（Ctrl+W 防误关）浏览器不允许页面用 keydown preventDefault 拦截 Ctrl+W 这类浏览器快捷键，但 beforeunload 可以：标签页关闭 / 刷新 / 离开前弹原生确认框
installCloseGuard(() => ({ hasMap: currentMapName !== '' }));
}
