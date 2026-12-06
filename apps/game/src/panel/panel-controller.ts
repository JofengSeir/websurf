/**
 * ESC 控制面板控制器（`#panel`）：左栏 `.nav` 的 `data-mod` 切换右栏 `.mod-pane` 的
 * `data-pane`。分栏内容静态声明在 `apps/game/web/index.html`，依次为 general（通用）、
 * physics（物理）、hull（体型）、keys（按键）、look（操作）、display（显示）、
 * optimize（优化处理）、view（视角）、health（权威健康）；本类负责控件绑定、config 写回、
 * 偏好持久化与两端下发。
 *
 * 可见性：`updateVisibility` 取 `visible = !getLocked() || !sceneReady`——指针未锁定、
 * 或场景尚未就绪时显示面板。`apps/game/src/app.ts` 在 pointerlockchange 与 BSP 加载完成
 * 两处调用它；开始加载地图时调用 `hide`，把界面让给加载进度覆盖层。
 * `#panelClose` 只加 `hidden` 类，不请求 Pointer Lock（锁定由画布点击触发）；
 * M 键切换 `hidden` 类（不校验锁定状态）；ESC 在未锁定时移除 `hidden` 类。
 *
 * 按键模块：`renderKeyList` 渲染 `#keyList`，录制结果写入本类持有的 keymap，
 * 经 `apps/game/src/input/keymap.ts` 的 `saveKeymap` 落 localStorage，并经
 * `globalThis.__keyboardInput`（`apps/game/src/app.ts` 挂载的 KeyboardInput 实例）
 * 调 `setKeymap` 即时生效。
 *
 * 偏好持久化：localStorage 键 `vbsp:panelPrefs`（带 `PREFS_VERSION` 版本号）；
 * 参数下发走 `apps/game/src/input/input-bridge.ts` 的 `sendConfig`（主线程预测实例
 * + 权威 Worker 的 `config` 消息）。
 */

import type { OptimizeConfig, RuntimeConfig } from '../config.js';
import { buildPhysicsParams, DEFAULT_CONFIG, LOCKED_TICK_RATE } from '../config.js';
import { readRenderPrefs, writeRenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { OPTIMIZE_PRESETS, matchOptimizePreset } from '../../../../src/renderer-shared/config/optimize-flags.js';
import {
  COMPUTE_CAP_DEFAULT,
  COMPUTE_CAP_MAX,
  COMPUTE_CAP_MIN,
  formatComputeHudText,
  type SimClockStatsLike,
} from '../../../../src/ts-shared/app/compute-cap.js';
import type { InputBridge } from '../input/input-bridge.js';
import type { KeyboardInput } from '../input/keyboard.js';
import {
  ACTION_LABELS,
  codeLabel,
  isBindableCode,
  loadKeymap,
  resetKeymap,
  saveKeymap,
  type BindableAction,
} from '../input/keymap.js';

export class PanelController {
  private readonly root: HTMLElement;
  private keymap: Record<BindableAction, string[]>;
  /** 正在录制的动作；`null` = 当前无录制（此时 `finishRecording` 直接返回，键位不变）。 */
  private recordingAction: BindableAction | null = null; private sceneReady = false; // 场景就绪（updateVisibility 写入）
  /** 录制期间挂在 window 上的 keydown 监听器引用；`stopRecording` 用它配合 `{ capture: true }` 解绑。 */
  private recordingHandler: ((e: KeyboardEvent) => void) | null = null;
  /** task-95：用户是否手动调过 computeRateCap（手动值优先于默认值，并走 panelPrefs 持久化）。 */
  private computeRateTouched = false;
  /** task-95：HUD「呈现 fps」自采样计数（由主 rAF 每帧调 tickComputeHud 累加）。 */
  private hudFpsFrames = 0;
  private hudFpsAt = 0;
  /** HUD「计算/呈现」行的元素：构造时缓存一次，避免每帧 getElementById。 */
  private readonly hudComputeEl: HTMLElement | null;
  /** 上一次写入 HUD 的文本：仅内容变化时触碰 DOM。 */
  private hudLastText = '';

  constructor(
    private readonly config: RuntimeConfig,
    private readonly bridge: InputBridge,
    private readonly getLocked: () => boolean,
    /** 全量物理参数 → 主线程预测实例：`apps/game/src/renderer/renderer-main.ts` 的 `setPredictionParams` 转 `PhysWorld.set_params`。 */
    private readonly onSyncPrediction?: (params: Record<string, unknown>) => void,
    /** 体型三尺寸 → 主线程预测实例：`apps/game/src/renderer/renderer-main.ts` 的 `setPredictionHull` 转 `PhysWorld.set_hull`。 */
    private readonly onSyncHull?: (halfWidth: number, standHeight: number, duckHeight: number) => void,
    /** noclip 开关 → 主线程预测实例：`apps/game/src/renderer/renderer-main.ts` 的 `setPredictionNoclip`（`PhysWorld.set_noclip` + 采样代数自增 + 清未消费输入）。 */
    private readonly onNoclipChange?: (active: boolean) => void,
    /** 纹理画质 → 主线程渲染器 `applyTextureQuality`：按 mosaic manifest 换低清贴图 / 还原缓存原图，无需重载地图。 */
    private readonly onTextureQualityChange?: (quality: 'original' | 'mini') => void,
    /** FOV（度）→ 主线程渲染器 `setFov`：写相机 `fov` 后重建透视矩阵。 */
    private readonly onSyncFov?: (fov: number) => void,
    /** 渲染距离（世界单位）→ 渲染器 `setRenderDistance`：大于 0 用显式距离，否则回落自动值（地图包围盒对角线的一半）。 */
    private readonly onSyncRenderDistance?: (dist: number) => void,
    /** 曝光（显示侧亮度倍率）→ 渲染器 `setExposure`：全场景共享 uniform，改值后下一次绘制生效。 */
    private readonly onSyncExposure?: (exposure: number) => void,
    /** 暗部提升 γ → 渲染器 `setLightGamma`（共享 uniform）；接受窗口 `(0, 8]`（2026-10-08 起），与滑块量程 0.5..6 一致。 */
    private readonly onSyncLightGamma?: (gamma: number) => void,
    /** 模型（prop）烘焙光照亮度 → 渲染器 `setAmbientScale`（共享 uniform，只作用于 ambient cube 路径）。 */
    private readonly onSyncAmbientScale?: (scale: number) => void,
    /**
     * 光照模式（`baked` 预烘焙 / `texture` 纯纹理）→ 渲染器 `setLightingMode`：
     * `src/renderer-shared/shader/lightmap-shader.ts` 用全场景共享的一个 uniform 承载该开关，
     * 改值即全场景生效（不重建场景、不重编译材质）；模式未变化时渲染器 `setLightingMode` 直接返回。
     */
    private readonly onSyncLightingMode?: (mode: 'baked' | 'texture') => void,
    /** 删除存点（索引，无确认）→ `apps/game/src/app.ts` 调 `SavePointStore.delete` 后把返回列表回刷给 `renderSavePoints`。 */
    private readonly onSavePointDelete?: (index: number) => void,
    /** 读取存点（索引）→ `apps/game/src/app.ts` 取 `SavePointStore.all()` 的第 i 项交渲染器 `loadSavepoint`（`set_state` + 权威同步）。 */
    private readonly onSavePointLoad?: (index: number) => void,
    /** task-95：计算帧率上限（`physics.computeRateCap`）→ 主线程模拟时钟 `renderer.setComputeRateCap`。 */
    private readonly onSyncComputeRateCap?: (hz: number) => void,
    /** task-95：主线程模拟时钟统计 `renderer.simClockStats` → HUD「计算 xxxHz」；未接线时显示 `—`。 */
    private readonly getSimClockStats?: () => SimClockStatsLike | null,
    /** 「优化处理」三开关（`config.optimize`）→ 共享渲染层 `setOptimizeFlags`
     *  （`src/renderer-shared/config/optimize-flags.ts`）：启动按偏好恢复一次，之后每次勾选再应用一次；
     *  默认全关。Worker 不渲染，故运行时开关只在主线程应用。 */
    private readonly onSyncOptimize?: (flags: OptimizeConfig) => void,
    /** 横向限速（`physics.maxHorizontalSpeed`，0=关闭）→ 共享宿主
     *  `EntityGameplay.setUserSpeedCap`（生效值 = min(地图 sv_maxvelocity, 用户值)）。 */
    private readonly onSyncHorizontalSpeedCap?: (cap: number) => void,
    /** 清空当前地图全部存点（无确认，点击即清）。 */
    private readonly onSavePointClear?: () => void,
  ) {
    this.root = document.getElementById('panel') as HTMLElement;
    // 键位：与 app.ts 构造 KeyboardInput 时同源——都走 loadKeymap() 读 localStorage，缺省回默认表
    this.keymap = loadKeymap();
    // 偏好：先把 localStorage 存档合并进 config，构造末尾再回写控件并下发两端
    this.loadPanelPrefs();
    this.bindEvents();
    this.bindModuleNav();
    this.renderKeyList(); this.bindPaneResets();
    // 顺序：loadPanelPrefs 改 config → syncControlsFromConfig 回写控件 → sendAllPrefs 下发两端
    // → applyCrosshair / applyHudVisibility。回写放在 bindEvents 之后，控件显示的是加载后的 config 值。
    this.syncControlsFromConfig();
    this.sendAllPrefs();
    this.applyCrosshair();
    this.applyHudVisibility();
    // task-95：启动「计算帧率上限」默认值（固定 1000Hz，存档手动值优先）
    this.applyDefaultComputeCap();
    // HUD 双指标：不再自起第二条 rAF，由 app.ts 主输入循环每帧调 tickComputeHud（500ms 节流在方法内）
    this.hudComputeEl = document.getElementById('computeStats');
    this.hudFpsAt = performance.now();
  }

  /** 按指针锁定与场景就绪刷新可见性：`!getLocked() || !sceneReady` 时移除 `hidden` 类。 */
  updateVisibility(sceneReady: boolean): void {
    const visible = !this.getLocked() || !sceneReady; this.sceneReady = sceneReady;
    this.root.classList.toggle('hidden', !visible);
  }

  /** 加 `hidden` 类强制隐藏；`app.ts` 在开始加载地图时调用（界面交给加载进度覆盖层）。 */
  hide(): void {
    this.root.classList.add('hidden'); this.sceneReady = false; // 加载期：屏蔽 M/ESC
  }

  // ── 模块导航：在 `.nav` 上事件委托，按 `data-mod` 切 `.mod` 与 `.mod-pane` 的 active ──

  private bindModuleNav(): void {
    onActivate(this.root.querySelector('.nav'), (e) => {
      const mod = (e.target as HTMLElement).closest('.mod');
      if (!mod) return;
      const name = (mod as HTMLElement).dataset.mod;
      if (!name) return;
      this.root.querySelectorAll('.nav .mod').forEach((m) => m.classList.remove('active'));
      mod.classList.add('active');
      this.root.querySelectorAll('.mod-pane').forEach((p) => {
        p.classList.toggle('active', (p as HTMLElement).dataset.pane === name);
      });
    });
  }

  // ── 按键模块：渲染 #keyList、录制重绑、删除键位、恢复默认键位 ────────

  private renderKeyList(): void {
    const list = document.getElementById('keyList');
    if (!list) return;
    const actions = Object.keys(ACTION_LABELS) as BindableAction[];
    list.innerHTML = actions
      .map(
        (action) => `
          <div class="key-row" data-action="${action}">
            <span class="kname">${ACTION_LABELS[action]}</span>
            <div class="kkeys">
              ${this.keymap[action].length === 0
                ? '<span class="kempty">（已禁用）</span>'
                : this.keymap[action]
                    .map(
                      (code) =>
                        `<span class="key-chip" tabindex="0" role="button" data-action="${action}" data-code="${code}">
                           ${codeLabel(code)}<span class="x" tabindex="0" role="button" data-del="${code}">✕</span>
                         </span>`,
                    )
                    .join('')}
              <button class="key-add" data-action="${action}">+ 添加</button>
            </div>
          </div>`,
      )
      .join('');
    this.bindKeyEvents();
  }

  private bindKeyEvents(): void {
    const list = document.getElementById('keyList');
    if (!list) return;
    // 点键位 chip：进入录制；录制结果替换该动作的键位（append = false）
    list.querySelectorAll('.key-chip').forEach((chip) => {
      onActivate(chip, (e) => {
        e.stopPropagation();
        const action = (chip as HTMLElement).dataset.action as BindableAction;
        this.startRecording(action);
      });
    });
    // 点 ✕：从该动作的键位数组里剔除该 code（允许删空——空数组即该动作无按键）
    list.querySelectorAll('.key-chip .x').forEach((x) => {
      onActivate(x, (e) => {
        e.stopPropagation();
        const chip = (x as HTMLElement).closest('.key-chip') as HTMLElement;
        const action = chip.dataset.action as BindableAction;
        const code = (x as HTMLElement).dataset.del!;
        this.keymap[action] = this.keymap[action].filter((c) => c !== code);
        this.commitKeymap();
      });
    });
    // 点「+ 添加」：进入录制；录制结果追加到该动作（append = true，保留已有键位）
    list.querySelectorAll('.key-add').forEach((btn) => {
      btn.addEventListener('click', () => {
        const action = (btn as HTMLElement).dataset.action as BindableAction;
        this.startRecording(action, true);
      });
    });
  }

  /**
   * 进入录制：置 `recordingAction`、显示 `#keyRecHint`、给同类 chip 加 `recording` 类，
   * 并在 window 捕获阶段挂 keydown 监听——下一次按键即完成录制。
   *
   * 监听器注册时带了 `{ capture: true }`，`stopRecording` 必须用同一标志解绑：
   * 标志不匹配时 removeEventListener 不生效，监听器会留在捕获阶段，
   * 持续 preventDefault + stopPropagation 吞掉全部 keydown。
   *
   * @param action 目标动作
   * @param append true = 追加键位；false = 替换该动作的键位
   */
  private startRecording(action: BindableAction, append = false): void {
    // 先解掉尚未解绑的监听（正常路径下 stopRecording 已在完成时调用）
    this.stopRecording();
    this.recordingAction = action;
    const hint = document.getElementById('keyRecHint');
    if (hint) {
      hint.classList.add('show');
      hint.textContent = `录制「${ACTION_LABELS[action]}」：按下一个键…（Esc 取消）`;
    }
    // 高亮该动作的全部 chip（recording 类）
    document.querySelectorAll('.key-chip').forEach((c) => {
      if ((c as HTMLElement).dataset.action === action) c.classList.add('recording');
    });

    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault();
      e.stopPropagation();
      this.stopRecording();
      this.finishRecording(e.code, action, append);
    };
    this.recordingHandler = onKey;
    window.addEventListener('keydown', onKey, { capture: true });
  }

  /** 解绑录制监听并把引用置空；capture 标志必须与 `startRecording` 注册时一致。 */
  private stopRecording(): void {
    if (this.recordingHandler) {
      window.removeEventListener('keydown', this.recordingHandler, { capture: true });
      this.recordingHandler = null;
    }
  }

  /** 取消录制（`#panelClose`、window blur 调用）：解绑监听 + 清 `recordingAction`、提示与高亮，不改写键位。 */
  private cancelRecording(): void {
    this.stopRecording();
    if (this.recordingAction === null) return;
    this.recordingAction = null;
    const hint = document.getElementById('keyRecHint');
    if (hint) hint.classList.remove('show');
    document.querySelectorAll('.key-chip').forEach((c) => c.classList.remove('recording'));
  }

  private finishRecording(code: string, action: BindableAction, append: boolean): void {
    // 无 recordingAction 时直接返回：不改写任何键位
    if (this.recordingAction === null) return;
    this.recordingAction = null;
    const hint = document.getElementById('keyRecHint');
    if (hint) hint.classList.remove('show');
    document.querySelectorAll('.key-chip').forEach((c) => c.classList.remove('recording'));
    if (code === 'Escape' || !isBindableCode(code)) return; // Esc = 取消；其余不可绑 code 忽略
    // 先从其余动作里剔除该 code（一个键只属一个动作），再按 append 写入目标动作
    for (const act of Object.keys(this.keymap) as BindableAction[]) {
      this.keymap[act] = this.keymap[act].filter((c) => c !== code);
    }
    if (!append) this.keymap[action] = [code];
    else if (!this.keymap[action].includes(code)) this.keymap[action].push(code);
    this.commitKeymap();
  }

  /** 提交键位：落 localStorage → 经 `globalThis.__keyboardInput` 调 `setKeymap` → 重渲染 `#keyList`。 */
  private commitKeymap(): void {
    saveKeymap(this.keymap);
    // 实例由 app.ts 挂在 globalThis.__keyboardInput；未挂载时为 undefined，跳过
    const kb = (globalThis as unknown as { __keyboardInput?: KeyboardInput }).__keyboardInput;
    kb?.setKeymap(this.keymap);
    this.renderKeyList();
  }

  // ── 通用控件绑定：滑块 + 数值框、复选框、select、按钮 ────────────

  private bindEvents(): void {
    // M 键：切换面板 `hidden` 类（不校验锁定状态；加载期由 sceneReady 屏蔽）
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyM' && this.sceneReady) {
        e.preventDefault();
        this.root.classList.toggle('hidden');
      }
    });

    // ESC：未锁定时移除 `hidden` 类；锁定态的退锁由浏览器 pointerlockchange 触发（见 app.ts）；加载期由 sceneReady 屏蔽
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Escape' && !this.getLocked() && this.sceneReady) {
        this.root.classList.remove('hidden');
      }
    });

    // 物理滑块/复选框 → config.physics 就地写回 → InputBridge.sendConfig('physics', …)：
    // 该桥把 buildPhysicsParams 的全量 snake_case 参数同时交给主线程预测实例与权威 Worker
    // （消息 type = 'config'，section = 'physics'），并额外带上 JS 驱动层的 tickRate。
    // lockTickRate 为 true 时 tickRate 不走滑块：写 LOCKED_TICK_RATE、滑块与数值框都禁用，只下发一次 config。
    const tickRateEl = document.getElementById('tickRate') as HTMLInputElement | null;
    const tickRateNum = document.getElementById('tickRateNum') as HTMLInputElement | null;
    if (this.config.lockTickRate) {
      // 锁定：config 与两个控件都写 64 并禁用
      this.config.physics.tickRate = LOCKED_TICK_RATE;
      if (tickRateEl) {
        tickRateEl.value = String(LOCKED_TICK_RATE);
        tickRateEl.disabled = true;
      }
      if (tickRateNum) {
        tickRateNum.value = String(LOCKED_TICK_RATE);
        tickRateNum.disabled = true;
      }
      this.bridge.sendConfig('physics', { tickRate: LOCKED_TICK_RATE });
      // 计算泵频率与物理步长解耦；main 单权威模式在计算步内按 tickRate 固定步进。
      this.onSyncComputeRateCap?.(this.config.physics.computeRateCap);
    } else {
      this.bindSlider('tickRate', 48, 128, 1, (v) => {
        this.config.physics.tickRate = v;
        this.bridge.sendConfig('physics', { tickRate: v });
        this.pushPhysicsParams();
      });
    }
    // 计算频率上限（独立于物理步长 tickRate）：两种权威模式都改模拟时钟泵频。
    this.bindSlider('computeRateCap', COMPUTE_CAP_MIN, COMPUTE_CAP_MAX, 1, (v) => {
      // 手动改动标记后优先于启动探测默认值
      this.computeRateTouched = true;
      this.config.physics.computeRateCap = v;
      this.bridge.sendConfig('physics', { computeRateCap: v });
      this.onSyncComputeRateCap?.(v);
    });
    // 横向限速（用户设置项，0 = 关闭）：与地图 `sv_maxvelocity` 取小后生效。
    this.bindSlider('maxHorizontalSpeed', 0, 20000, 50, (v) => {
      this.config.physics.maxHorizontalSpeed = v;
      this.bridge.sendConfig('physics', { maxHorizontalSpeed: v });
      this.onSyncHorizontalSpeedCap?.(v);
    });
    this.bindSlider('gravity', 200, 2000, 1, (v) => {
      this.config.physics.gravity = v;
      this.bridge.sendConfig('physics', { gravity: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('accelerate', 1, 30, 1, (v) => {
      this.config.physics.accelerate = v;
      this.bridge.sendConfig('physics', { accelerate: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('airAccel', 1, 200, 1, (v) => {
      this.config.physics.airAccel = v;
      this.bridge.sendConfig('physics', { airAccel: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('friction', 0, 10, 0.1, (v) => {
      this.config.physics.friction = v;
      this.bridge.sendConfig('physics', { friction: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('maxSpeed', 100, 1000, 1, (v) => {
      this.config.physics.maxSpeed = v;
      this.bridge.sendConfig('physics', { maxSpeed: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('walkSpeed', 50, 400, 1, (v) => {
      this.config.physics.walkSpeed = v;
      this.bridge.sendConfig('physics', { walkSpeed: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('crouchSpeed', 30, 300, 1, (v) => {
      this.config.physics.crouchSpeed = v;
      this.bridge.sendConfig('physics', { crouchSpeed: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('stopSpeed', 10, 400, 1, (v) => {
      this.config.physics.stopSpeed = v;
      this.bridge.sendConfig('physics', { stopSpeed: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('jumpSpeed', 100, 600, 1, (v) => {
      this.config.physics.jumpSpeed = v;
      this.bridge.sendConfig('physics', { jumpSpeed: v });
      this.pushPhysicsParams();
    });
    this.bindCheckbox('autobhop', (v) => {
      this.config.physics.autobhop = v;
      this.bridge.sendConfig('physics', { autobhop: v });
      this.pushPhysicsParams();
    });
    this.bindCheckbox('bhopSpeedClamp', (v) => {
      this.config.physics.bhopSpeedClamp = v;
      this.bridge.sendConfig('physics', { bhopSpeedClamp: v });
      this.pushPhysicsParams();
    });
    // B1（D3）：贴面推开两项，与 debug 物理面板对齐（presence 探测在 bindSlider/bindCheckbox 内）
    this.bindSlider('pushOut', 0, 1, 0.01, (v) => {
      this.config.physics.pushOut = v;
      this.bridge.sendConfig('physics', { pushOut: v });
      this.pushPhysicsParams();
    });
    this.bindCheckbox('pushOutOnlyWhenSolid', (v) => {
      this.config.physics.pushOutOnlyWhenSolid = v;
      this.bridge.sendConfig('physics', { pushOutOnlyWhenSolid: v });
      this.pushPhysicsParams();
    });
    // 体型：三个尺寸都经 sendHull() 下发（player 段 → set_hull 通道）
    this.bindSlider('hullHalfWidth', 4, 32, 1, (v) => {
      this.config.player.halfWidth = v;
      this.sendHull();
    });
    this.bindSlider('hullStandHeight', 36, 144, 1, (v) => {
      this.config.player.standHeight = v;
      this.sendHull();
    });
    this.bindSlider('hullDuckHeight', 24, 108, 1, (v) => {
      this.config.player.duckHeight = v;
      this.sendHull();
    });
    // 操作：灵敏度（写 config.input.sensitivity；物理参数里的 sensitivity 恒为 1，
    // 真实灵敏度由输入层乘入角度增量）与 Q/E 旋转速度（映射为 yaw_bind_speed）
    this.bindSlider('sensitivity', 0.1, 5.0, 0.01, (v) => {
      this.config.input.sensitivity = v;
      this.bridge.sendConfig('input', { sensitivity: v });
      this.pushPhysicsParams();
    });
    this.bindSlider('yawBindSpeed', 0, 720, 1, (v) => {
      this.config.input.yawBindSpeed = v;
      this.bridge.sendConfig('input', { yawBindSpeed: v });
      this.pushPhysicsParams();
    });

    // 准星可见性：写 config.hud.showCrosshair，并直接切 #crosshair 的 hidden 类
    this.bindCheckbox('showCrosshair', (v) => {
      this.config.hud.showCrosshair = v;
      const el = document.getElementById('crosshair');
      if (el) el.classList.toggle('hidden', !v);
    });
    this.bindCheckbox('showSpeed', (v) => {
      this.config.hud.showSpeed = v;
      this.applyHudVisibility();
    });
    this.bindCheckbox('showKeys', (v) => {
      this.config.hud.showKeys = v;
      this.applyHudVisibility();
    });
    this.bindCheckbox('showFps', (v) => {
      this.config.hud.showFps = v;
      this.applyHudVisibility();
    });
    document.getElementById('savepointClearBtn')?.addEventListener('click', () => {
      this.onSavePointClear?.();
    });

    // 准星样式：颜色走 input 事件，其余走 bindSlider / bindCheckbox；每次变更即 applyCrosshair + 落盘
    const ch = (): void => {
      this.applyCrosshair();
      this.savePanelPrefs();
    };
    const chColor = document.getElementById('chColor') as HTMLInputElement | null;
    chColor?.addEventListener('input', () => {
      this.config.hud.crosshair.color = chColor.value;
      ch();
    });
    this.bindSlider('chSize', 1, 20, 1, (v) => {
      this.config.hud.crosshair.size = v;
      ch();
    });
    this.bindSlider('chThickness', 1, 8, 1, (v) => {
      this.config.hud.crosshair.thickness = v;
      ch();
    });
    this.bindSlider('chGap', 0, 16, 1, (v) => {
      this.config.hud.crosshair.gap = v;
      ch();
    });
    this.bindCheckbox('chOutline', (v) => {
      this.config.hud.crosshair.outline = v;
      ch();
    });
    this.bindCheckbox('chDot', (v) => {
      this.config.hud.crosshair.dot = v;
      ch();
    });

    // 垂直视野 vFOV（度，73.74° = 起源 fov_desired 90°）→ config.hud.fov + 渲染器 setFov
    this.bindSlider('fov', 20, 150, 0.01, (v) => {
      this.config.hud.fov = v;
      this.onSyncFov?.(v);
    });

    // 渲染距离（0..60000，步进 500）→ config.hud.renderDistance + 渲染器 setRenderDistance；
    // 0 = 自动（地图包围盒对角线的一半），正值按世界单位（≈1 英寸）把超距空间块置 visible=false
    this.bindSlider('renderDistance', 0, 200000, 500, (v) => {
      this.config.hud.renderDistance = v;
      this.onSyncRenderDistance?.(v);
    });

    // 曝光（0.1..8，步进 0.01）→ config.lighting.exposure + 渲染器 setExposure：
    // 显示侧亮度倍率，乘在光照项上，不改变烘焙数据；默认值见 apps/game/src/config.ts 的 DEFAULT_CONFIG。
    this.bindSlider('exposure', 0.02, 40, 0.01, (v) => {
      this.config.lighting.exposure = v;
      this.onSyncExposure?.(v);
    });

    // 暗部提升 γ（0.5..6，步进 0.01）→ config.lighting.lightGamma + 渲染器 setLightGamma：
    // 着色器对光照项做 pow(L, 1/γ)（γ>1 抬暗部、γ<1 压暗部）；
 // 渲染端的 setLightGamma 接受 (0, 8]（2026-10-08 起），滑块取值会写进共享 uniform。
    this.bindSlider('lightGamma', 0.1, 8, 0.01, (v) => {
      this.config.lighting.lightGamma = v;
      this.onSyncLightGamma?.(v);
    });

    // 模型光照（0..3，步进 0.01）→ config.lighting.ambientScale + 渲染器 setAmbientScale：
    // 只作用于 prop 的 ambient cube 路径，不影响 world lightmap。
    this.bindSlider('ambientScale', 0, 10, 0.01, (v) => {
      this.config.lighting.ambientScale = v;
      this.onSyncAmbientScale?.(v);
    });

    // 速度面板模式（lateral / lateral-vertical / total）→ config.hud.speedMode
    // （app.ts 的 updateSpeedHud 按 125ms 门控读取）
    const speedMode = document.getElementById('speedMode') as HTMLSelectElement | null;
    speedMode?.addEventListener('change', () => {
      this.config.hud.speedMode = speedMode.value as 'lateral' | 'lateral-vertical' | 'total';
      this.savePanelPrefs();
    });

    // 光照模式（baked / texture）→ config.lighting.mode + 渲染器 setLightingMode：
    // 渲染端只改一个全场景共享的 uniform，立即生效，不重建场景、不重编译材质；
    // 模式初值由 RendererMain.init 按 config 设定，此处负责运行期切换与持久化。
    const lightingMode = document.getElementById('lightingMode') as HTMLSelectElement | null;
    lightingMode?.addEventListener('change', () => {
      this.config.lighting.mode = lightingMode.value === 'texture' ? 'texture' : 'baked';
      this.onSyncLightingMode?.(this.config.lighting.mode);
      this.savePanelPrefs();
    });

    // 纹理画质（original / mini）→ config.texture.quality + 渲染器 applyTextureQuality
    const textureQuality = document.getElementById('textureQuality') as HTMLSelectElement | null;
    textureQuality?.addEventListener('change', () => {
      this.config.texture.quality = textureQuality.value as 'original' | 'mini';
      this.onTextureQualityChange?.(this.config.texture.quality);
      this.savePanelPrefs();
    });

    // 优化处理（「优化处理」分栏）：三个默认全关的帧预算兜底开关。键名与共享层
    // `src/renderer-shared/config/optimize-flags.ts` 的 OptimizeFlags 一一对应；
    // 勾选写 config.optimize → sendConfig('optimize', …)（本端副本 + Worker 副本）→ onSyncOptimize
    // 把全量开关交给共享层 setOptimizeFlags；偏好落盘由 bindCheckbox 的统一变更包装负责。
    this.bindCheckbox('waterRtReuse', (v) => this.setOptimizeFlag('waterRtReuse', v));
    this.bindCheckbox('bloomDirect', (v) => this.setOptimizeFlag('bloomDirect', v));
    this.bindCheckbox('mirrorLowRes', (v) => this.setOptimizeFlag('mirrorLowRes', v));
    this.bindCheckbox('skipWaterRt', (v) => this.setOptimizeFlag('skipWaterRt', v));
    this.bindCheckbox('skipBloom', (v) => this.setOptimizeFlag('skipBloom', v));
    this.bindCheckbox('skip3dSkybox', (v) => this.setOptimizeFlag('skip3dSkybox', v));
    this.bindCheckbox('skipDecorEffects', (v) => this.setOptimizeFlag('skipDecorEffects', v));
    this.bindCheckbox('predictiveBudget', (v) => this.setOptimizeFlag('predictiveBudget', v));

    // 一键性能预设：点击批量应用 OPTIMIZE_PRESETS，同步双端 + 控件 + 落盘
    document.getElementById('optimizePresets')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-preset]');
      const id = btn?.dataset.preset;
      const preset = OPTIMIZE_PRESETS.find((p) => p.id === id);
      if (!preset) return;
      this.config.optimize = { ...preset.flags };
      this.bridge.sendConfig('optimize', { ...this.config.optimize });
      this.onSyncOptimize?.({ ...this.config.optimize });
      this.syncControlsFromConfig();
      this.savePanelPrefs();
    });

    // noclip 开关按钮：`active` 类即状态；切换后写 physics.mode、发全量物理参数、通知预测实例
    const noclipBtn = document.getElementById('noclipToggle') as HTMLButtonElement | null;
    noclipBtn?.addEventListener('click', () => {
      const active = noclipBtn.classList.toggle('active');
      // 两端通知：sendConfig('physics', { mode }) 让权威 Worker 单发一次 mode，
      // 随后的 pushPhysicsParams() 补全量参数，onNoclipChange 同步主线程预测实例
      this.bridge.sendConfig('physics', { mode: active ? 'noclip' : 'physics' });
      this.pushPhysicsParams();
      this.onNoclipChange?.(active);
    });

    // noclip 移动速度（HU/s，200..3000）→ config.input.noclipSpeed（映射为 noclip_speed）
    this.bindSlider('noclipSpeed', 200, 3000, 1, (v) => {
      this.config.input.noclipSpeed = v;
      this.bridge.sendConfig('input', { noclipSpeed: v });
      this.pushPhysicsParams();
    });

    // 恢复默认键位：resetKeymap 清 localStorage 并返回默认表，随即 commitKeymap 生效
    document.getElementById('keyReset')?.addEventListener('click', () => {
      this.keymap = resetKeymap();
      this.commitKeymap();
    });

    // 关闭入口（两处，同一个 closePanel）：① 窗口右上角的螺丝按钮 #panelClose
    // ② 兜底——点击 #panel 遮罩空白处（点在 .win 内部不算）。只加 `hidden` 类，
    // 不请求 Pointer Lock（锁定由画布点击触发，见 app.ts）。
    document.getElementById('panelClose')?.addEventListener('click', () => this.closePanel());
    this.root.addEventListener('click', (e) => {
      if (e.target === this.root) this.closePanel();
    });

    // 窗口失焦：录制监听等不到下一次按键，直接取消
    window.addEventListener('blur', () => this.cancelRecording());
  }

  /**
   * 关闭面板：先取消进行中的按键录制（否则捕获阶段的监听会继续吞 keydown），
   * 再加 `hidden` 类。由 #panelClose（螺丝按钮）与遮罩空白点击共用。
   */
  private closePanel(): void {
    this.cancelRecording();
    this.root.classList.add('hidden');
  }

  private sendHull(): void {
    const p = this.config.player;
    this.bridge.sendConfig('player', {
      halfWidth: p.halfWidth,
      standHeight: p.standHeight,
      duckHeight: p.duckHeight,
    });
    // 同步主线程预测实例体型（setPredictionHull → set_hull）
    this.onSyncHull?.(p.halfWidth, p.standHeight, p.duckHeight);
  }

  /** 按当前 config 重建全量物理参数（buildPhysicsParams）并交给主线程预测实例。 */
  private pushPhysicsParams(): void {
    this.onSyncPrediction?.(buildPhysicsParams(this.config));
  }

  /** 「优化处理」开关统一写回：config.optimize → `sendConfig('optimize', patch)`（本端副本 + Worker 副本），
   *  再把全量开关交给共享层 `setOptimizeFlags`（`src/renderer-shared/config/optimize-flags.ts`）。
   *  偏好持久化由 `bindCheckbox` 的 change 包装统一落盘（`vbsp:panelPrefs` 的 optimize 段）。 */
  private setOptimizeFlag(name: keyof OptimizeConfig, value: boolean): void {
    this.config.optimize[name] = value;
    this.bridge.sendConfig('optimize', { [name]: value });
    this.onSyncOptimize?.({ ...this.config.optimize });
    this.syncOptimizePresets();
  }

  private syncOptimizePresets(): void {
    const host = document.getElementById('optimizePresets');
    if (!host) return;
    const matched = matchOptimizePreset(this.config.optimize);
    host.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.preset === matched);
    });
  }

  private bindSlider(id: string, min: number, max: number, step: number, onInput: (v: number) => void): void {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) { console.warn(`[panel] 找不到滑块控件 #${id}（页面结构与面板绑定不一致）`); return; }
    const num = document.getElementById(`${id}Num`) as HTMLInputElement | null;
    // 步进以实参写回两个控件（滑块与数值框共用同一个 step）
    el.step = String(step);
    if (num) num.step = String(step);
    const clamp = (v: number): number => Math.min(max, Math.max(min, v));
    // 滑块拖动：实时生效（拖动本来就该跟手），但**不落盘**
    el.addEventListener('input', () => {
      const v = parseFloat(el.value);
      if (num && Number.isFinite(v)) num.value = String(v);
      onInput(v);
    });
    el.addEventListener('change', () => this.savePanelPrefs()); // 松手才落盘一次
    if (num) {
      // 数值框输入中：只做软校验（打标记，不改值、不夹取、不回写文本）
      // owner 2026-10-16：输入 "6"（想打 64）时被当场夹成下限 48，就是这个写法造成的
      num.addEventListener('input', () => {
        const raw = num.value.trim();
        const v = Number(raw);
        num.classList.toggle('rp-invalid', raw === '' || !Number.isFinite(v) || v < min || v > max);
      });
      // 失焦 / 回车才提交：夹取 → 回写两个控件 → 应用 → 落盘
      num.addEventListener('change', () => {
        const raw = parseFloat(num.value);
        if (!Number.isFinite(raw)) { num.value = el.value; num.classList.remove('rp-invalid'); return; }
        const v = clamp(raw);
        el.value = String(v);
        num.value = String(v);
        num.classList.remove('rp-invalid');
        onInput(v);
        this.savePanelPrefs();
      });
    }
  }

  /** 复选框绑定：`change` 时把 `checked` 交给回调，并落盘偏好。 */
  private bindCheckbox(id: string, onChange: (v: boolean) => void): void {
    const el = document.getElementById(id) as HTMLInputElement | null; if (!el) { console.warn(`[panel] 找不到复选框控件 #${id}（页面结构与面板绑定不一致）`); return; }
    el.addEventListener('change', () => {
      onChange(el.checked);
      this.savePanelPrefs();
    });
  }

  // ── 面板偏好持久化（localStorage 键 vbsp:panelPrefs；physics/player/input/hud/texture/lighting）──

  /** localStorage 存储键（`vbsp:panelPrefs`）。 */
  private static readonly PREFS_KEY = 'vbsp:panelPrefs';

  /**
   * 面板偏好结构版本，随偏好一起写入 `__version` 字段。
   * `loadPanelPrefs` 发现存档版本不等于该值时：不合并存档内容，
   * 并以当前 config（默认值）立即写回一个新版本档。
   */
  private static readonly PREFS_VERSION = 2;
  /** 一次性无损迁移序号：把旧存档的 `predictiveBudget` 设为默认 true，不破坏用户其余偏好。 */
  private static readonly OPTIMIZE_DEFAULT_MIG = 1;

  /** 收集待持久化的七段偏好（physics / player / input / hud / texture / lighting / optimize），并写入 `__version`。 */
  private collectPrefs(): Record<string, unknown> {
    const p = this.config;
    return {
      __version: PanelController.PREFS_VERSION,
      optimizeDefaultMig: PanelController.OPTIMIZE_DEFAULT_MIG,
      physics: { ...p.physics },
      player: { ...p.player },
      input: {
        sensitivity: p.input.sensitivity,
        yawBindSpeed: p.input.yawBindSpeed,
        noclipSpeed: p.input.noclipSpeed,
      },
      hud: {
        showCrosshair: p.hud.showCrosshair,
        showSpeed: p.hud.showSpeed,
        showKeys: p.hud.showKeys,
        showFps: p.hud.showFps,
        speedMode: p.hud.speedMode,
        fov: p.hud.fov,
        renderDistance: p.hud.renderDistance,
        crosshair: { ...p.hud.crosshair },
      },
      texture: { ...p.texture },
      lighting: {
        exposure: p.lighting.exposure,
        lightGamma: p.lighting.lightGamma,
        ambientScale: p.lighting.ambientScale,
        // 光照模式也是持久化项：重开页面时由 loadPanelPrefs 合并回 config.lighting.mode
        mode: p.lighting.mode,
      },
      // 优化处理三开关（默认全关；旧版本档没有该段时 loadPanelPrefs 跳过，保持默认）
      optimize: { ...p.optimize },
    };
  }

  /** 落盘偏好（构造期与每次控件变更后调用）；localStorage 抛错时只告警。 */
  private savePanelPrefs(): void {
    try {
      localStorage.setItem(PanelController.PREFS_KEY, JSON.stringify(this.collectPrefs())); writeRenderPrefs({ lighting: { ...this.config.lighting }, textureQuality: this.config.texture.quality, culling: { distance: this.config.hud.renderDistance }, camera: { fov: this.config.hud.fov } });
    } catch (err) {
      console.warn('[panel] 面板偏好保存失败:', err);
    }
  }

  /** 读取 localStorage 存档并按段合并进 config（`Object.assign`：同名覆盖，存档里的新键一并写入）。
   * `__version` 不匹配时：不合并，直接把当前 config 默认值写回为新版本。 */
  private loadPanelPrefs(): void {
    try {
      const raw = localStorage.getItem(PanelController.PREFS_KEY);
      if (!raw) { consumeRenderPrefs(this.config); return; }
      const prefs = JSON.parse(raw) as Record<string, unknown>;
      if (prefs.__version !== PanelController.PREFS_VERSION) {
        console.warn(
          `[panel] 面板偏好版本 ${String(prefs.__version)} → ${PanelController.PREFS_VERSION}，` +
            '丢弃旧设置，采用新默认值。',
        );
        // 不合并存档内容：以当前 config 写回新版本档
        this.savePanelPrefs();
        return;
      }
      const merge = <T>(section: T, patch: unknown): void => {
        if (!patch || typeof patch !== 'object') return;
        Object.assign(section as object, patch);
      };
      merge(this.config.physics, prefs.physics);
      merge(this.config.player, prefs.player);
      merge(this.config.input, prefs.input);
      merge(this.config.hud, prefs.hud);
      merge(this.config.texture, prefs.texture);
      merge(this.config.lighting, prefs.lighting);
      // 旧版本档没有 optimize 段时 merge 直接返回 ⇒ 三个兜底开关保持默认全关（无需升 PREFS_VERSION）；
      // 新档恢复用户上次勾选的开关。
      merge(this.config.optimize, prefs.optimize);
      consumeRenderPrefs(this.config);
      if (prefs.optimizeDefaultMig !== PanelController.OPTIMIZE_DEFAULT_MIG) {
        this.config.optimize.predictiveBudget = true;
        this.savePanelPrefs();
      }
    } catch (err) {
      console.warn('[panel] 面板偏好加载失败:', err);
    }
  }

  /** 把 config 当前值回写到全部控件（滑块、数值框、复选框、select）；构造函数在偏好加载之后调用。 */
  private syncControlsFromConfig(): void {
    const setVal = (id: string, val: string): void => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.value = val;
      // 同时写滑块与 `${id}Num` 数值框（持久化值与 HTML 默认值不一致时同样要覆盖）
      const num = document.getElementById(`${id}Num`) as HTMLInputElement | null;
      if (num) num.value = val;
    };
    const setChecked = (id: string, val: boolean): void => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.checked = val;
    };
    const p = this.config;
    // 物理（config.physics）
    setVal('tickRate', String(p.physics.tickRate));
    setVal('computeRateCap', String(p.physics.computeRateCap));
    setVal('maxHorizontalSpeed', String(p.physics.maxHorizontalSpeed));
    setVal('gravity', String(p.physics.gravity));
    setVal('accelerate', String(p.physics.accelerate));
    setVal('airAccel', String(p.physics.airAccel));
    setVal('friction', String(p.physics.friction));
    setVal('maxSpeed', String(p.physics.maxSpeed));
    setVal('walkSpeed', String(p.physics.walkSpeed));
    setVal('crouchSpeed', String(p.physics.crouchSpeed));
    setVal('stopSpeed', String(p.physics.stopSpeed));
    setVal('jumpSpeed', String(p.physics.jumpSpeed));
    setChecked('autobhop', p.physics.autobhop);
    setChecked('bhopSpeedClamp', p.physics.bhopSpeedClamp);
    setVal('pushOut', String(p.physics.pushOut));
    setChecked('pushOutOnlyWhenSolid', p.physics.pushOutOnlyWhenSolid);
    // 体型（config.player）
    setVal('hullHalfWidth', String(p.player.halfWidth));
    setVal('hullStandHeight', String(p.player.standHeight));
    setVal('hullDuckHeight', String(p.player.duckHeight));
    // 操作（config.input：灵敏度、Q/E 旋转速度）
    setVal('sensitivity', String(p.input.sensitivity));
    setVal('yawBindSpeed', String(p.input.yawBindSpeed));
    // 视角（config.input.noclipSpeed）
    setVal('noclipSpeed', String(p.input.noclipSpeed));
    // 显示（config.hud + texture.quality + lighting.mode）
    setChecked('showCrosshair', p.hud.showCrosshair);
    setChecked('showSpeed', p.hud.showSpeed);
    setChecked('showKeys', p.hud.showKeys);
    setChecked('showFps', p.hud.showFps);
    const speedMode = document.getElementById('speedMode') as HTMLSelectElement | null;
    if (speedMode) speedMode.value = p.hud.speedMode;
    const textureQuality = document.getElementById('textureQuality') as HTMLSelectElement | null;
    if (textureQuality) textureQuality.value = p.texture.quality;
    const lightingModeEl = document.getElementById('lightingMode') as HTMLSelectElement | null;
    if (lightingModeEl) lightingModeEl.value = p.lighting.mode;
    // 光照（config.lighting：曝光 / γ / 模型光照）
    setVal('exposure', String(p.lighting.exposure));
    setVal('lightGamma', String(p.lighting.lightGamma));
    setVal('ambientScale', String(p.lighting.ambientScale));
    // 准星（config.hud.crosshair）
    setVal('chColor', p.hud.crosshair.color);
    setVal('chSize', String(p.hud.crosshair.size));
    setVal('chThickness', String(p.hud.crosshair.thickness));
    setVal('chGap', String(p.hud.crosshair.gap));
    setChecked('chOutline', p.hud.crosshair.outline);
    setChecked('chDot', p.hud.crosshair.dot);
    // 视野（config.hud.fov / renderDistance）
    setVal('fov', String(p.hud.fov));
    setVal('renderDistance', String(p.hud.renderDistance));
    // 优化处理（config.optimize：帧预算兜底 + 竞速精简开关，默认全关）
    setChecked('waterRtReuse', p.optimize.waterRtReuse);
    setChecked('bloomDirect', p.optimize.bloomDirect);
    setChecked('mirrorLowRes', p.optimize.mirrorLowRes);
    setChecked('skipWaterRt', p.optimize.skipWaterRt);
    setChecked('skipBloom', p.optimize.skipBloom);
    setChecked('skip3dSkybox', p.optimize.skip3dSkybox);
    setChecked('skipDecorEffects', p.optimize.skipDecorEffects);
    setChecked('predictiveBudget', p.optimize.predictiveBudget);
    this.syncOptimizePresets();
  }

  /** 把加载后的偏好整体下发：4 条 sendConfig（physics / player / input / optimize）+ 预测参数与体型 + 渲染侧各 setter。 */
  private sendAllPrefs(): void {
    const p = this.config;
    this.bridge.sendConfig('physics', { ...p.physics });
    // task-95：初始计算帧率上限同步给主线程模拟时钟；启动探测稍后（异步）会再次覆盖成
    // 「用户未手动改过时的默认值」。注意与物理步长 tickRate 无关。
    this.onSyncComputeRateCap?.(p.physics.computeRateCap);
    // 用户横向限速初值也要在这里下发：实体宿主构造后要等地图装配才 load()，面板偏好合并后
    // 必须立即把值交给宿主，否则它只在面板滑块回调里才被应用（默认 5000 永远到不了物理线）。
    // 生效值仍由宿主与地图 `sv_maxvelocity` 取小，用户只能收紧。
    this.onSyncHorizontalSpeedCap?.(p.physics.maxHorizontalSpeed);
    this.bridge.sendConfig('player', { ...p.player });
    this.bridge.sendConfig('input', {
      sensitivity: p.input.sensitivity,
      yawBindSpeed: p.input.yawBindSpeed,
      noclipSpeed: p.input.noclipSpeed,
    });
    // 「优化处理」段（默认全关）：启动按偏好恢复一次 —— Worker 副本 + 共享层运行时开关；
    // 面板勾选后的增量更新走 setOptimizeFlag()。
    this.bridge.sendConfig('optimize', { ...p.optimize });
    this.onSyncOptimize?.({ ...p.optimize });
    this.pushPhysicsParams();
    this.sendHull();
    // 渲染侧初值由 RendererMain.init 按 config 当时的值设定，而 init 早于本构造函数执行，
    // 故这里用 loadPanelPrefs 合并后的 config 覆盖一次 FOV / 渲染距离 / 曝光 / γ / 模型光照 / 光照模式。
    this.onSyncFov?.(p.hud.fov);
    this.onSyncRenderDistance?.(p.hud.renderDistance);
    this.onSyncExposure?.(p.lighting.exposure);
    this.onSyncLightGamma?.(p.lighting.lightGamma);
    this.onSyncAmbientScale?.(p.lighting.ambientScale);
    this.onSyncLightingMode?.(p.lighting.mode);
  }

  // ── task-95：计算帧率上限（physics.computeRateCap）默认值 + HUD 双指标 ─────────

  /**
   * 计算时钟启动默认值：`COMPUTE_CAP_DEFAULT`（1000Hz，owner 2026-11-19 指定；
   * 最高 2000Hz）。只在「用户没手动改过、且存档也没给非默认值」时下发（config +
   * 主线程模拟时钟）。与物理步长 `tickRate`（48..128，控制难度）完全独立；
   * main 单权威模式也按它泵计算步，物理在步内按 tickRate 固定步进。
   */
  private applyDefaultComputeCap(): void {
    if (this.computeRateTouched) {
      this.onSyncComputeRateCap?.(this.config.physics.computeRateCap);
      return;
    }
    const stillDefault = this.config.physics.computeRateCap === DEFAULT_CONFIG.physics.computeRateCap;
    if (!stillDefault) {
      // 偏好存档给了非默认值：视为手动选择，只把模拟时钟对齐，不改值
      this.onSyncComputeRateCap?.(this.config.physics.computeRateCap);
      return;
    }
    this.config.physics.computeRateCap = COMPUTE_CAP_DEFAULT;
    const el = document.getElementById('computeRateCap') as HTMLInputElement | null;
    const num = document.getElementById('computeRateCapNum') as HTMLInputElement | null;
    if (el) el.value = String(COMPUTE_CAP_DEFAULT);
    if (num) num.value = String(COMPUTE_CAP_DEFAULT);
    this.bridge.sendConfig('physics', { computeRateCap: COMPUTE_CAP_DEFAULT });
    this.onSyncComputeRateCap?.(COMPUTE_CAP_DEFAULT);
  }

  /**
   * 恢复默认后把 computeRateCap 拉回 `COMPUTE_CAP_DEFAULT`（1000Hz）。
   * 注意：`tickRate`（物理步长/难度）的恢复默认是另一件独立的事，不走这里。
   */
  private restoreComputeRateDefault(): void {
    this.computeRateTouched = false;
    this.config.physics.computeRateCap = COMPUTE_CAP_DEFAULT;
    const el = document.getElementById('computeRateCap') as HTMLInputElement | null;
    const num = document.getElementById('computeRateCapNum') as HTMLInputElement | null;
    if (el) el.value = String(COMPUTE_CAP_DEFAULT);
    if (num) num.value = String(COMPUTE_CAP_DEFAULT);
    this.bridge.sendConfig('physics', { computeRateCap: COMPUTE_CAP_DEFAULT });
    this.onSyncComputeRateCap?.(COMPUTE_CAP_DEFAULT);
  }

  /**
   * HUD 双指标行：由 app.ts 主输入循环（渲染前 rAF）每帧调用，内部每 ~500ms 刷新一次
   * 「计算 xxxHz / 呈现 xxxfps」。
   * 计算侧读 `renderer.simClockStats`（未接线/回放/单步闸门时显示 —）；呈现侧用调用次数自采样。
   * 元素在构造时缓存一次，且仅在文本变化时写 textContent（长会话零 innerHTML/零多余 DOM 写）。
   */
  tickComputeHud(now: number): void {
    const el = this.hudComputeEl;
    if (!el) return; // 页面未提供 HUD 行（测试/裁剪构建）→ 静默跳过
    this.hudFpsFrames += 1;
    const elapsedMs = now - this.hudFpsAt;
    if (elapsedMs < 500) return;
    const fps = (this.hudFpsFrames * 1000) / elapsedMs;
    this.hudFpsFrames = 0;
    this.hudFpsAt = now;
    const text = formatComputeHudText(this.getSimClockStats?.() ?? null, fps);
    if (text !== this.hudLastText) {
      this.hudLastText = text;
      el.textContent = text;
    }
  }

  /** 同步 HUD 显隐（速度读数 / 左下按键簇 / 左上帧率）。 */
  private applyHudVisibility(): void {
    document.getElementById('hud')?.classList.toggle('hidden', !this.config.hud.showSpeed);
    document.getElementById('keys')?.classList.toggle('hidden', !this.config.hud.showKeys);
    document.getElementById('fps')?.classList.toggle('hidden', !this.config.hud.showFps);
  }

  /** 把准星样式写进 `#crosshair` 的行内 CSS 变量（--ch-color / --ch-size / --ch-thickness / --ch-gap），并切 `hidden` / `outline` / `no-dot` 三个类。 */
  private applyCrosshair(): void {
    const el = document.getElementById('crosshair');
    if (!el) return;
    const c = this.config.hud.crosshair;
    const s = (el as HTMLElement).style;
    s.setProperty('--ch-color', c.color);
    s.setProperty('--ch-size', `${c.size}px`);
    s.setProperty('--ch-thickness', `${c.thickness}px`);
    s.setProperty('--ch-gap', `${c.gap}px`);
    el.classList.toggle('hidden', !this.config.hud.showCrosshair);
    // 四条 .ch-line 按 outline 加类；中心点由 no-dot 类控制显隐
    el.querySelectorAll('.ch-line').forEach((line) => {
      line.classList.toggle('outline', c.outline);
    });
    el.classList.toggle('no-dot', !c.dot);
  }

  /** 渲染 `#savepointList`（「通用」分栏）：每行是序号 + 坐标 + 速率，附「读」与「×」两个按钮，
   * 分别回调 `onSavePointLoad` / `onSavePointDelete`；空列表显示一条提示。
   * 形参只取 x/y/z/yaw/vx/vy/vz——`yaw` 不参与本方法渲染。 */
  renderSavePoints(list: Array<{ x: number; y: number; z: number; yaw: number; vx: number; vy: number; vz: number }>): void {
    const clearBtn = document.getElementById('savepointClearBtn') as HTMLButtonElement | null;
    if (clearBtn) clearBtn.disabled = list.length === 0;
    const box = document.getElementById('savepointList');
    if (!box) return;
    box.innerHTML = '';
    if (list.length === 0) return;
    list.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'savepoint-row';
      const speed = Math.hypot(p.vx, p.vy, p.vz).toFixed(0);
      row.innerHTML =
        `<span class="sp-idx">${i + 1}</span>` +
        `<span class="sp-pos">(${p.x.toFixed(0)}, ${p.y.toFixed(0)}, ${p.z.toFixed(0)}) · ${speed}u/s</span>`;
      const loadBtn = document.createElement('button');
      loadBtn.className = 'small';
      loadBtn.textContent = '读';
      loadBtn.title = '恢复该存点';
      loadBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onSavePointLoad?.(i);
      });
      const delBtn = document.createElement('button');
      delBtn.className = 'small danger';
      delBtn.textContent = '×';
      // owner 2026-10-16：删除存点**直接删**，不弹确认框（弹窗打断游玩节奏）。
      // 与 `onSavePointDelete` 的文档口径一致（见本类的回调声明：无确认）。
      delBtn.title = '删除该存点';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onSavePointDelete?.(i);
      });
      row.appendChild(loadBtn);
      row.appendChild(delBtn);
      box.appendChild(row);
    });
  }
  /**
   * 各面板「恢复默认」的目标：段 → 键，值一律取 `DEFAULT_CONFIG`（= 共享层 `lightmap-shader` 的默认值）。
   * 只列该面板真正可调的键：`view` 面板改的是 `physics.mode`，故 `physics` 段在这里只列 `mode`，
   * 不会连带重置 `physics` 面板的滑块。没有可调项的面板不注入按钮：按键有自己的「恢复默认键位」
   * （`resetKeymap`），通用是地图/出生点操作，健康是运行计数。
   */
  private static readonly PANE_RESET: Record<string, ReadonlyArray<{ section: 'physics' | 'input' | 'player' | 'hud' | 'texture' | 'lighting' | 'optimize'; keys: readonly string[] }>> = {
    physics: [{ section: 'physics', keys: ['tickRate', 'computeRateCap', 'maxHorizontalSpeed', 'gravity', 'accelerate', 'airAccel', 'friction', 'maxSpeed', 'walkSpeed', 'crouchSpeed', 'stopSpeed', 'jumpSpeed', 'autobhop', 'bhopSpeedClamp', 'pushOut', 'pushOutOnlyWhenSolid'] }],
    hull: [{ section: 'player', keys: ['halfWidth', 'standHeight', 'duckHeight'] }],
    look: [{ section: 'input', keys: ['sensitivity', 'yawBindSpeed'] }],
    display: [
      { section: 'hud', keys: ['showCrosshair', 'showSpeed', 'showKeys', 'showFps', 'speedMode', 'fov', 'renderDistance', 'crosshair'] },
      { section: 'texture', keys: ['quality'] },
      { section: 'lighting', keys: ['exposure', 'lightGamma', 'ambientScale', 'mode'] },
    ],
    view: [{ section: 'physics', keys: ['mode'] }, { section: 'input', keys: ['noclipSpeed'] }],
    // 「优化处理」的所有开关（默认全关）：恢复默认 = 全部取消勾选
    optimize: [{ section: 'optimize', keys: ['waterRtReuse', 'bloomDirect', 'mirrorLowRes', 'skipWaterRt', 'skipBloom', 'skip3dSkybox', 'skipDecorEffects', 'predictiveBudget'] }],
  };

  /** 给每个有可调项的面板注入一个「恢复默认」按钮（已有 `[data-reset-pane]` 的不重复注入）。 */
  private bindPaneResets(): void {
    this.root.querySelectorAll('.mod-pane').forEach((paneEl) => {
      const pane = paneEl.getAttribute('data-pane') ?? '';
      if (!PanelController.PANE_RESET[pane]) return;
      let btn = paneEl.querySelector<HTMLButtonElement>('[data-reset-pane]');
      if (!btn) {
        btn = document.createElement('button');
        btn.className = 'small pane-reset';
        btn.type = 'button';
        btn.dataset.resetPane = pane;
        btn.title = '把本页设置恢复为默认值';
        btn.textContent = '恢复默认';
        const acts = paneEl.querySelector('.pane-acts');
        if (acts) {
          acts.appendChild(btn);
        } else {
          const row = document.createElement('div');
          row.className = 'row';
          row.innerHTML = '<label></label>';
          row.appendChild(btn);
          paneEl.appendChild(row);
        }
      }
      btn.addEventListener('click', () => this.resetPane(pane));
    });
  }

  /** 把一个面板的可调项写回 `DEFAULT_CONFIG`，然后回写控件、下发两端并持久化。 */
  private resetPane(pane: string): void {
    const groups = PanelController.PANE_RESET[pane];
    if (!groups) return;
    for (const { section, keys } of groups) {
      const target = this.config[section] as unknown as Record<string, unknown>;
      const defaults = DEFAULT_CONFIG[section] as unknown as Record<string, unknown>;
      for (const key of keys) target[key] = structuredClone(defaults[key]);
    }
    // 与构造函数同序：回写控件 → 侧效应（准星 CSS / HUD 显隐 / 纹理画质）→ 下发两端 → 持久化
    this.syncControlsFromConfig();
    this.applyCrosshair();
    this.applyHudVisibility();
    this.onTextureQualityChange?.(this.config.texture.quality);
    this.sendAllPrefs();
    this.savePanelPrefs();
    // 物理分栏的「默认」= 启动探测的计算帧率上限（不是 DEFAULT_CONFIG 的 64Hz 锁定值）。
    if (pane === 'physics') this.restoreComputeRateDefault();
    if (pane === 'view') {
      document.getElementById('noclipToggle')?.classList.remove('active');
      this.onNoclipChange?.(false);
    }
    if (pane === 'display') {
      for (const id of ['nearProbeDist', 'nearRatio']) {
        const el = document.getElementById(id) as HTMLInputElement | null;
        if (el) {
          el.value = el.defaultValue;
          el.dispatchEvent(new Event('input'));
        }
      }
      this.root.querySelector<HTMLButtonElement>('#renderPanel .rp-reset-all')?.click();
    }
    if (pane === 'optimize') {
      this.root.querySelector<HTMLButtonElement>('#presentPanel .rp-reset-all')?.click();
    }
  }
}

/** 绑定「点击 + 键盘激活（Enter / 空格）」：让 `tabindex="0"` 的 div 型控件键盘可达。 */
function onActivate(el: Element | null, fn: (e: Event) => void): void {
  if (!el) return;
  el.addEventListener('click', fn);
  el.addEventListener('keydown', (e) => {
    const k = (e as KeyboardEvent).key;
    if (k === 'Enter' || k === ' ') { e.preventDefault(); fn(e); }
  });
}

/** 把共享呈现档（`vbsp:renderPrefs` 是渲染档的唯一来源）写进 config 的渲染档字段。
 *  面板自己的 localStorage 存档只保留非渲染段（物理/输入/准星等）；旧档里的渲染字段只在迁移时被读一次。 */
function consumeRenderPrefs(config: RuntimeConfig): void {
  const rp = readRenderPrefs();
  config.lighting = { ...config.lighting, ...rp.lighting };
  config.texture.quality = rp.textureQuality;
  config.hud.fov = rp.camera.fov;
  config.hud.renderDistance = rp.culling.distance;
}
