import { DEFAULT_CONFIG, type RuntimeConfig } from '../config.js';
import type { RendererMain } from '../renderer/renderer-main.js';
import type { InputBridge } from '../input/input-bridge.js';
import { formatComputeHudText } from '../../../../src/ts-shared/app/compute-cap.js';
import { SPEED_MODES } from '../../../../src/ts-shared/gameplay/practice.js';
import { readRenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { matchOptimizePreset, OPTIMIZE_PRESETS, productOptimize } from '../../../../src/renderer-shared/config/optimize-flags.js';

const PREFS = 'vbsp:gameControls:v1';
const HUD_KEYS = ['showCrosshair', 'showSpeed', 'showKeys', 'showFps'] as const;

/** 旧面板档只读取仍开放的个人偏好。物理及体型参数由引擎与地图提供。 */
export function restoreControls(config: RuntimeConfig, raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as Partial<RuntimeConfig>;
  for (const key of HUD_KEYS) {
    const value = data.hud?.[key];
    if (typeof value === 'boolean') config.hud[key] = value;
  }
  const speedMode = data.hud?.speedMode;
  if (speedMode && Object.hasOwn(SPEED_MODES, speedMode)) config.hud.speedMode = speedMode;
  for (const [key, min, max] of [['sensitivity', 0.1, 5], ['yawBindSpeed', 0, 720], ['noclipSpeed', 200, 3000]] as const) {
    const value = data.input?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) config.input[key] = Math.max(min, Math.min(max, value));
  }
  config.optimize = productOptimize('game', data.optimize);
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
    this.bridge.sendConfig('input', { ...config.input });
    this.bindNav();
    this.bindInput('sensitivity');
    this.bindInput('yawBindSpeed');
    const crosshair = document.getElementById('showCrosshair') as HTMLInputElement;
    crosshair.checked = config.hud.showCrosshair;
    crosshair.onchange = () => { config.hud.showCrosshair = crosshair.checked; this.save(); };
    const presets = document.getElementById('optimizePresets')!;
    presets.onclick = event => {
      const id = (event.target as Element).closest<HTMLElement>('[data-preset]')?.dataset.preset;
      const preset = OPTIMIZE_PRESETS.find(p => p.id === id);
      if (!preset) return;
      config.optimize = { ...preset.flags };
      renderer.setOptimizeFlags(config.optimize);
      this.save();
    };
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

  private sync(): void {
    const { hud, optimize } = this.config;
    const preset = matchOptimizePreset(optimize);
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-preset]')) {
      el.classList.toggle('active', el.dataset.preset === preset);
      el.setAttribute('aria-pressed', String(el.dataset.preset === preset));
    }
    for (const [id, show] of Object.entries({ hud: hud.showSpeed, keys: hud.showKeys, fps: hud.showFps, crosshair: hud.showCrosshair })) {
      document.getElementById(id)?.classList.toggle('hidden', !show);
    }
    const crosshair = document.getElementById('crosshair')!;
    const style = DEFAULT_CONFIG.hud.crosshair;
    crosshair.classList.toggle('no-dot', !style.dot);
    crosshair.querySelectorAll('.ch-line').forEach(el => el.classList.toggle('outline', style.outline));
    for (const key of ['size', 'thickness', 'gap'] as const) crosshair.style.setProperty(`--ch-${key}`, `${style[key]}px`);
    crosshair.style.setProperty('--ch-color', style.color);
  }

  save(): void {
    this.sync();
    const { input, hud, optimize } = this.config;
    const flags = Object.fromEntries(HUD_KEYS.map(key => [key, hud[key]]));
    try {
      localStorage.setItem(PREFS, JSON.stringify({ input, hud: { ...flags, speedMode: hud.speedMode }, optimize }));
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
