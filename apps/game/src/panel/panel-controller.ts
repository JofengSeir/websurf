import { DEFAULT_CONFIG, type RuntimeConfig } from '../config.js';
import type { RendererMain } from '../renderer/renderer-main.js';
import type { InputBridge } from '../input/input-bridge.js';
import {
  COMPUTE_CAP_DEFAULT,
  COMPUTE_CAP_MAX,
  COMPUTE_CAP_MIN,
  formatComputeHudText,
} from '../../../../src/ts-shared/app/compute-cap.js';
import { SPEED_MODES } from '../../../../src/ts-shared/gameplay/practice.js';
import { readRenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { bindTwoStepReset } from '../../../../src/renderer-shared/config/render-panel-ui.js';
import {
  matchOptimizePreset,
  mergeOptimizeFlags,
  OPTIMIZE_KEYS,
  OPTIMIZE_PRESETS,
  productOptimize,
} from '../../../../src/renderer-shared/config/optimize-flags.js';

const PREFS = 'vbsp:gameControls:v1';
const HUD_KEYS = ['showCrosshair', 'showSpeed', 'showKeys', 'showFps'] as const;

/** 还原面板偏好（hud、input、physics.computeRateCap、optimize）。也用于旧面板偏好档（`vbsp:panelPrefs`，仅 `__version === 2`）：只恢复仍开放的个人偏好，物理与体型参数由引擎和地图提供。 */
export function restoreControls(config: RuntimeConfig, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as Partial<RuntimeConfig>;
  for (const key of HUD_KEYS) {
    const value = data.hud?.[key];
    if (typeof value === 'boolean') config.hud[key] = value;
  }
  const speedMode = data.hud?.speedMode;
  if (speedMode && Object.hasOwn(SPEED_MODES, speedMode)) config.hud.speedMode = speedMode;
  const ch = data.hud?.crosshair;
  if (ch && typeof ch === 'object') {
    if (typeof ch.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(ch.color)) config.hud.crosshair.color = ch.color;
    for (const [key, min, max] of [['size', 1, 20], ['thickness', 1, 8], ['gap', 0, 16]] as const) {
      const value = ch[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        config.hud.crosshair[key] = Math.round(Math.max(min, Math.min(max, value)));
      }
    }
    if (typeof ch.outline === 'boolean') config.hud.crosshair.outline = ch.outline;
    if (typeof ch.dot === 'boolean') config.hud.crosshair.dot = ch.dot;
  }
  for (const [key, min, max] of [['sensitivity', 0.1, 5], ['yawBindSpeed', 0, 720], ['noclipSpeed', 200, 3000]] as const) {
    const value = data.input?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) config.input[key] = Math.max(min, Math.min(max, value));
  }
  const cap = data.physics?.computeRateCap;
  if (typeof cap === 'number' && Number.isFinite(cap)) {
    config.physics.computeRateCap = Math.round(Math.max(COMPUTE_CAP_MIN, Math.min(COMPUTE_CAP_MAX, cap)));
  }
  config.optimize = mergeOptimizeFlags(productOptimize('game'), data.optimize);
}

export class PanelController {
  private readonly root = document.getElementById('panel')!;
  private readonly compute = document.getElementById('computeStats');
  private frames = 0;
  private lastAt = performance.now();
  private sceneReady = false;

  constructor(
    private readonly config: RuntimeConfig,
    private readonly bridge: InputBridge,
    private readonly renderer: RendererMain,
    private readonly locked: () => boolean,
    private readonly cancelRecording: () => void,
    private readonly onResetRender?: () => void,
    private readonly onResetKeys?: () => void,
    private readonly onSyncPractice?: () => void,
    private readonly onStatus?: (msg: string) => void,
  ) {
    try {
      const controls = localStorage.getItem(PREFS);
      const raw = JSON.parse(controls ?? localStorage.getItem('vbsp:panelPrefs') ?? 'null');
      if (controls || raw?.__version === 2) restoreControls(config, raw);
    } catch (err) { console.warn('[game] 读取设置失败', err); }
    const rp = readRenderPrefs();
    config.texture.quality = rp.textureQuality;
    renderer.setFov(rp.camera.fov);
    renderer.setHorizontalSpeedCap(config.physics.maxHorizontalSpeed);
    renderer.setComputeRateCap(config.physics.computeRateCap);
    this.bridge.sendConfig('input', { ...config.input });
    this.bindNav();
    this.bindInput('sensitivity');
    this.bindInput('yawBindSpeed');
    this.bindCrosshair();
    this.bindOptimize();
    this.bindResets();
    this.sync();
  }

  private bindNav(): void {
    for (const tab of this.root.querySelectorAll<HTMLElement>('[data-mod]')) {
      tab.onclick = () => {
        this.cancelRecording();
        for (const el of this.root.querySelectorAll<HTMLElement>('[data-mod], [data-pane]')) {
          el.classList.toggle('active', (el.dataset.mod ?? el.dataset.pane) === tab.dataset.mod);
        }
      };
      tab.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); tab.click(); }
      };
    }
    document.getElementById('panelClose')!.onclick = () => this.hide();
    this.root.onclick = e => { if (e.target === this.root) this.hide(); };
    window.addEventListener('keydown', e => {
      if (!this.sceneReady || e.repeat || (e.target instanceof Element && e.target.closest('input,select,textarea'))) return;
      if (e.code === 'KeyM') {
        if (this.locked()) document.exitPointerLock();
        else if (this.root.classList.contains('hidden')) this.updateVisibility(true);
        else this.hide();
      } else if (e.code === 'Escape' && !this.locked()) this.updateVisibility(true);
    });
  }

  private bindInput(key: 'sensitivity' | 'yawBindSpeed'): void {
    const slider = document.getElementById(key) as HTMLInputElement;
    const num = document.getElementById(key + 'Num') as HTMLInputElement;
    const sync = () => { slider.value = num.value = String(this.config.input[key]); };
    const commit = (value: number) => {
      if (Number.isFinite(value)) {
        slider.value = String(value);
        this.bridge.sendConfig('input', { [key]: slider.valueAsNumber });
        this.save();
      }
      sync();
    };
    slider.oninput = () => commit(slider.valueAsNumber);
    num.onchange = () => commit(num.valueAsNumber);
    sync();
  }

  private bindCrosshair(): void {
    const crosshair = document.getElementById('showCrosshair') as HTMLInputElement;
    crosshair.onchange = () => { this.config.hud.showCrosshair = crosshair.checked; this.save(); };
    const chColor = document.getElementById('chColor') as HTMLInputElement | null;
    if (chColor) {
      chColor.oninput = () => { this.config.hud.crosshair.color = chColor.value; this.save(); };
    }
    for (const [key, min, max] of [['size', 1, 20], ['thickness', 1, 8], ['gap', 0, 16]] as const) {
      const id = 'ch' + key[0].toUpperCase() + key.slice(1);
      const slider = document.getElementById(id) as HTMLInputElement | null;
      const num = document.getElementById(id + 'Num') as HTMLInputElement | null;
      if (!slider || !num) continue;
      const commit = (raw: number) => {
        if (Number.isFinite(raw)) {
          this.config.hud.crosshair[key] = Math.round(Math.max(min, Math.min(max, raw)));
          this.save();
        } else {
          this.sync();
        }
      };
      slider.oninput = () => commit(slider.valueAsNumber);
      num.onchange = () => commit(num.valueAsNumber);
    }
    for (const [id, key] of [['chOutline', 'outline'], ['chDot', 'dot']] as const) {
      const chk = document.getElementById(id) as HTMLInputElement | null;
      if (chk) chk.onchange = () => { this.config.hud.crosshair[key] = chk.checked; this.save(); };
    }
  }

  private bindOptimize(): void {
    const presets = document.getElementById('optimizePresets')!;
    presets.onclick = event => {
      const id = (event.target as Element).closest<HTMLElement>('[data-preset]')?.dataset.preset;
      const preset = OPTIMIZE_PRESETS.find(p => p.id === id);
      if (!preset) return;
      this.config.optimize = { ...preset.flags };
      this.renderer.setOptimizeFlags(this.config.optimize);
      this.save();
    };
    for (const key of OPTIMIZE_KEYS) {
      const chk = document.getElementById(key) as HTMLInputElement | null;
      if (!chk) continue;
      chk.onchange = () => {
        this.config.optimize[key] = chk.checked;
        this.renderer.setOptimizeFlags(this.config.optimize);
        this.save();
      };
    }
    const capSlider = document.getElementById('computeRateCap') as HTMLInputElement | null;
    const capNum = document.getElementById('computeRateCapNum') as HTMLInputElement | null;
    if (capSlider && capNum) {
      const commit = (raw: number) => {
        if (Number.isFinite(raw)) {
          const val = Math.round(Math.max(COMPUTE_CAP_MIN, Math.min(COMPUTE_CAP_MAX, raw)));
          this.config.physics.computeRateCap = val;
          this.renderer.setComputeRateCap(val);
          this.save();
        } else {
          this.sync();
        }
      };
      capSlider.oninput = () => commit(capSlider.valueAsNumber);
      capNum.onchange = () => commit(capNum.valueAsNumber);
    }
  }

  private bindResets(): void {
    const lookReset = document.getElementById('lookReset');
    if (lookReset) {
      lookReset.onclick = () => {
        this.config.input.sensitivity = DEFAULT_CONFIG.input.sensitivity;
        this.config.input.yawBindSpeed = DEFAULT_CONFIG.input.yawBindSpeed;
        this.bridge.sendConfig('input', {
          sensitivity: this.config.input.sensitivity,
          yawBindSpeed: this.config.input.yawBindSpeed,
        });
        this.save();
      };
    }
    const displayReset = document.getElementById('displayReset');
    if (displayReset) {
      displayReset.onclick = () => {
        this.onResetRender?.();
        const defHud = structuredClone(DEFAULT_CONFIG.hud);
        this.config.hud.showCrosshair = defHud.showCrosshair;
        this.config.hud.showSpeed = defHud.showSpeed;
        this.config.hud.showKeys = defHud.showKeys;
        this.config.hud.showFps = defHud.showFps;
        this.config.hud.speedMode = defHud.speedMode;
        this.config.hud.crosshair = defHud.crosshair;
        this.save();
      };
    }
    const optimizeReset = document.getElementById('optimizeReset');
    if (optimizeReset) {
      optimizeReset.onclick = () => {
        this.config.optimize = productOptimize('game');
        this.config.physics.computeRateCap = COMPUTE_CAP_DEFAULT;
        this.renderer.setOptimizeFlags(this.config.optimize);
        this.renderer.setComputeRateCap(COMPUTE_CAP_DEFAULT);
        this.save();
      };
    }
    bindTwoStepReset(document.getElementById('resetAllSettings') as HTMLButtonElement | null, {
      idleText: '重置全部设置',
      confirmText: '确认重置全部?',
      doneText: '已全部重置 ✓',
      onConfirm: () => {
        this.onResetRender?.();
        this.config.input.sensitivity = DEFAULT_CONFIG.input.sensitivity;
        this.config.input.yawBindSpeed = DEFAULT_CONFIG.input.yawBindSpeed;
        this.config.input.noclipSpeed = DEFAULT_CONFIG.input.noclipSpeed;
        this.bridge.sendConfig('input', { ...this.config.input });
        const defHud = structuredClone(DEFAULT_CONFIG.hud);
        this.config.hud.showCrosshair = defHud.showCrosshair;
        this.config.hud.showSpeed = defHud.showSpeed;
        this.config.hud.showKeys = defHud.showKeys;
        this.config.hud.showFps = defHud.showFps;
        this.config.hud.speedMode = defHud.speedMode;
        this.config.hud.crosshair = defHud.crosshair;
        this.config.optimize = productOptimize('game');
        this.config.physics.computeRateCap = COMPUTE_CAP_DEFAULT;
        this.renderer.setOptimizeFlags(this.config.optimize);
        this.renderer.setComputeRateCap(COMPUTE_CAP_DEFAULT);
        this.onResetKeys?.();
        this.onSyncPractice?.();
        this.save();
        this.onStatus?.('已重置全部设置到默认值');
      },
    });
  }

  private sync(): void {
    const { hud, input, optimize, physics } = this.config;
    const active = document.activeElement;
    for (const key of ['sensitivity', 'yawBindSpeed'] as const) {
      const slider = document.getElementById(key) as HTMLInputElement | null;
      const num = document.getElementById(key + 'Num') as HTMLInputElement | null;
      if (slider) slider.value = String(input[key]);
      if (num && num !== active) num.value = String(input[key]);
    }
    const preset = matchOptimizePreset(optimize);
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-preset]')) {
      el.classList.toggle('active', el.dataset.preset === preset);
      el.setAttribute('aria-pressed', String(el.dataset.preset === preset));
    }
    for (const key of OPTIMIZE_KEYS) {
      const chk = document.getElementById(key) as HTMLInputElement | null;
      if (chk) chk.checked = optimize[key];
    }
    const capSlider = document.getElementById('computeRateCap') as HTMLInputElement | null;
    const capNum = document.getElementById('computeRateCapNum') as HTMLInputElement | null;
    if (capSlider) capSlider.value = String(physics.computeRateCap);
    if (capNum && capNum !== active) capNum.value = String(physics.computeRateCap);

    const speedMode = document.getElementById('speedMode') as HTMLSelectElement | null;
    if (speedMode) speedMode.value = hud.speedMode;
    for (const [id, checked] of Object.entries({
      showCrosshair: hud.showCrosshair,
      showSpeed: hud.showSpeed,
      showKeys: hud.showKeys,
      showFps: hud.showFps,
    })) {
      const chk = document.getElementById(id) as HTMLInputElement | null;
      if (chk) chk.checked = checked;
    }

    for (const [id, show] of Object.entries({ hud: hud.showSpeed, keys: hud.showKeys, fps: hud.showFps, crosshair: hud.showCrosshair })) {
      document.getElementById(id)?.classList.toggle('hidden', !show);
    }
    const style = hud.crosshair;
    const chColor = document.getElementById('chColor') as HTMLInputElement | null;
    if (chColor) chColor.value = style.color;
    for (const key of ['size', 'thickness', 'gap'] as const) {
      const id = 'ch' + key[0].toUpperCase() + key.slice(1);
      const slider = document.getElementById(id) as HTMLInputElement | null;
      const num = document.getElementById(id + 'Num') as HTMLInputElement | null;
      if (slider) slider.value = String(style[key]);
      if (num && num !== active) num.value = String(style[key]);
    }
    const chOutline = document.getElementById('chOutline') as HTMLInputElement | null;
    if (chOutline) chOutline.checked = style.outline;
    const chDot = document.getElementById('chDot') as HTMLInputElement | null;
    if (chDot) chDot.checked = style.dot;

    document.getElementById('crosshairStage')?.classList.toggle('disabled-preview', !hud.showCrosshair);
    for (const id of ['crosshair', 'crosshairPreview']) {
      const ch = document.getElementById(id);
      if (!ch) continue;
      ch.classList.toggle('no-dot', !style.dot);
      ch.querySelectorAll('.ch-line').forEach(el => el.classList.toggle('outline', style.outline));
      for (const key of ['size', 'thickness', 'gap'] as const) ch.style.setProperty(`--ch-${key}`, `${style[key]}px`);
      ch.style.setProperty('--ch-color', style.color);
    }
  }

  save(): void {
    this.sync();
    const { input, hud, optimize, physics } = this.config;
    const flags = Object.fromEntries(HUD_KEYS.map(key => [key, hud[key]]));
    try {
      localStorage.setItem(PREFS, JSON.stringify({
        input,
        hud: { ...flags, speedMode: hud.speedMode, crosshair: { ...hud.crosshair } },
        optimize,
        physics: { computeRateCap: physics.computeRateCap },
      }));
    } catch (err) { console.warn('[game] 保存设置失败', err); }
  }

  updateVisibility(ready: boolean): void {
    this.sceneReady = ready;
    this.root.classList.toggle('hidden', ready && this.locked());
  }

  hide(loading = false): void {
    if (loading) this.sceneReady = false;
    this.cancelRecording();
    this.root.classList.add('hidden');
  }

  tickComputeHud(now: number): void {
    this.frames++;
    if (!this.compute || now - this.lastAt < 500) return;
    const text = formatComputeHudText(this.renderer.simClockStats, this.frames * 1000 / (now - this.lastAt));
    if (this.compute.textContent !== text) this.compute.textContent = text;
    this.frames = 0;
    this.lastAt = now;
  }
}
