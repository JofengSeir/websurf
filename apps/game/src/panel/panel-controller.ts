import { DEFAULT_CONFIG, type RuntimeConfig } from '../config/index.js';
import type { RendererMain } from '../renderer/renderer-main.js';
import type { InputBridge } from '../input/input-bridge.js';
import {
  COMPUTE_CAP_DEFAULT,
  formatComputeHudText,
} from '../../../../src/ts-shared/app/compute-cap.js';
import {
  mountFeaturePanels,
  type MountedFeaturePanels,
} from '../../../../src/ts-shared/app/feature-panels.js';
import {
  HUD_KEYS,
  restoreControlPrefs,
} from '../../../../src/ts-shared/app/control-prefs.js';
import { readRenderPrefs } from '../../../../src/renderer-shared/config/render-prefs.js';
import { bindTwoStepReset } from '../../../../src/renderer-shared/config/render-panel-ui.js';
import {
  productOptimize,
} from '../../../../src/renderer-shared/config/optimize-flags.js';

import { offlinePractice } from '../../../../src/ts-shared/app/profile.js';

const PREFS = offlinePractice ? 'vbsp:practiceControls:v1' : 'vbsp:gameControls:v1';

/** 还原面板偏好（委托共享 `restoreControlPrefs`）。 */
export function restoreControls(config: RuntimeConfig, raw: unknown): void {
  restoreControlPrefs(config, raw, 'game');
}

export class PanelController {
  private readonly root = document.getElementById('panel')!;
  private readonly compute = document.getElementById('computeStats');
  private readonly featurePanels: MountedFeaturePanels;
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
      const raw = JSON.parse(controls ?? (offlinePractice ? null : localStorage.getItem('vbsp:panelPrefs')) ?? 'null');
      if (controls || raw?.__version === 2) restoreControls(config, raw);
    } catch (err) { console.warn('[game] 读取设置失败', err); }
    const rp = readRenderPrefs();
    config.texture.quality = rp.textureQuality;
    renderer.setFov(rp.camera.fov);
    renderer.setHorizontalSpeedCap(config.physics.maxHorizontalSpeed);
    renderer.setComputeRateCap(config.physics.computeRateCap);
    this.bridge.sendConfig('input', { ...config.input });
    this.bindNav();
    this.featurePanels = mountFeaturePanels({
      app: 'game',
      root: this.root,
      contexts: {
        look: {
          getState: () => ({
            sensitivity: this.config.input.sensitivity,
            yawBindSpeed: this.config.input.yawBindSpeed,
          }),
          onSensitivityChange: (value) => {
            this.bridge.sendConfig('input', { sensitivity: value });
            this.save();
          },
          onYawBindSpeedChange: (value) => {
            this.bridge.sendConfig('input', { yawBindSpeed: value });
            this.save();
          },
        },
        noclip: {},
        savepoint: {},
        practiceHud: {
          getState: () => ({
            speedMode: this.config.hud.speedMode,
            showSpeed: this.config.hud.showSpeed,
            showKeys: this.config.hud.showKeys,
            showFps: this.config.hud.showFps,
          }),
        },
        keybinds: {},
        crosshair: {
          getState: () => ({ showCrosshair: this.config.hud.showCrosshair, crosshair: this.config.hud.crosshair }),
          onShowChange: (visible) => { this.config.hud.showCrosshair = visible; this.save(); },
          onStylePatch: (patch) => { Object.assign(this.config.hud.crosshair, patch); this.save(); },
          onInvalidInput: () => this.sync(),
          screenCrosshair: () => document.getElementById('crosshair'),
        },
        optimize: {
          getState: () => ({ optimize: this.config.optimize, computeRateCap: this.config.physics.computeRateCap }),
          onApplyPreset: (flags) => {
            this.config.optimize = flags;
            this.renderer.setOptimizeFlags(this.config.optimize);
            this.save();
          },
          onToggleFlag: (key, enabled) => {
            this.config.optimize[key] = enabled;
            this.renderer.setOptimizeFlags(this.config.optimize);
            this.save();
          },
          onComputeCapChange: (val) => {
            this.config.physics.computeRateCap = val;
            this.renderer.setComputeRateCap(val);
            this.save();
          },
          onInvalidInput: () => this.sync(),
        },
      },
    });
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
        this.config.optimize = productOptimize(offlinePractice ? 'practice' : 'game');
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
        this.config.optimize = productOptimize(offlinePractice ? 'practice' : 'game');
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
    const { hud } = this.config;
    for (const [id, show] of Object.entries({ hud: hud.showSpeed, keys: hud.showKeys, fps: hud.showFps })) {
      document.getElementById(id)?.classList.toggle('hidden', !show);
    }
    this.featurePanels.sync();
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
