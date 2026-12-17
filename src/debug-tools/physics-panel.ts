/** debug 端物理控制面板控制器：参数列表渲染、碰撞箱联动、快照回填与手动覆盖持久化。 */

import { COMPUTE_CAP_DEFAULT } from '../ts-shared/app/compute-cap.js';
import { PHYSICS_PARAM_DEFAULTS } from '../ts-shared/phys/param-defaults.js';
import {
  clearPhysicsParamPrefs,
  loadPhysicsParamPrefs,
  savePhysicsParamPrefs,
  type PhysicsParamOverrides,
} from '../ts-shared/phys/param-prefs.js';

export type PhysicsParamSource = 'mode-default' | 'manual' | 'map';

export interface PhysicsParamDefLike {
  name: string;
  label: string;
  description: string;
  kind?: 'number' | 'boolean';
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  default: number | boolean;
}

export interface PhysicsSnapshotLike {
  params: ReadonlyArray<{ name: string; value: number | boolean; source: string }>;
  hull: { halfWidth: number; standHeight: number; duckHeight: number; source: string; isDefault: boolean };
  autoRestoreHull: boolean;
}

export interface PhysicsPanelDom {
  physicsParamList: HTMLElement | null;
  hullScale: HTMLInputElement | null;
  hullScaleNum: HTMLInputElement | null;
  hullHalfWidth: HTMLInputElement | null;
  hullHalfWidthNum: HTMLInputElement | null;
  hullStandHeight: HTMLInputElement | null;
  hullStandHeightNum: HTMLInputElement | null;
  hullDuckHeight: HTMLInputElement | null;
  hullDuckHeightNum: HTMLInputElement | null;
  resetHullBtn: HTMLButtonElement | null;
  autoRestoreHullChk: HTMLInputElement | null;
  resetAllPhysicsBtn: HTMLButtonElement | null;
  hullSourceBadge: HTMLElement | null;
  computeRateCapRange: HTMLInputElement | null;
  computeRateCapNum: HTMLInputElement | null;
}

export interface PhysicsPanelContext {
  dom: PhysicsPanelDom;
  paramDefs: readonly PhysicsParamDefLike[];
  paramNames: readonly string[];
  configPhysics: { computeRateCap: number; maxHorizontalSpeed: number };
  getBridge: () => {
    sendSetPhysicsParam(name: string, value: number | boolean): void;
    sendResetPhysicsParam(): void;
    sendSetHull(hull: { halfWidth: number; standHeight: number; duckHeight: number }): void;
    sendResetHull(): void;
    sendSetAutoRestoreHull(on: boolean): void;
  } | null;
  getRenderer: () => {
    setComputeRateCap(v: number): void;
    setHorizontalSpeedCap(v: number): void;
  } | null;
  softValidateNum: (el: HTMLInputElement | null | undefined) => void;
}

export interface PhysicsPanelController {
  init(): void;
  restorePrefs(): void;
  applyDefaultComputeCap(): void;
  restoreDefaultComputeCap(): void;
  markComputeCapUserTouched(): void;
  flushPrefsSave(): void;
  clearPrefs(): void;
  renderSnapshot(msg: PhysicsSnapshotLike): void;
}

const SOURCE_LABEL: Record<PhysicsParamSource, { text: string; color: string }> = {
  'mode-default': { text: '默认', color: 'var(--ok)' },
  manual: { text: '手动', color: 'var(--accent)' },
  map: { text: '地图设置', color: 'var(--warn)' },
};

const PHYSICS_PREFS_APP = 'debug';
const PHYSICS_PREFS_SAVE_DEBOUNCE_MS = 300;

export function createPhysicsPanelController(ctx: PhysicsPanelContext): PhysicsPanelController {
  const { dom, paramDefs, paramNames, configPhysics, getBridge, getRenderer, softValidateNum } = ctx;
  let panelSuppress = false;
  let physicsPrefsRestored = false;
  let pendingPhysicsPrefs: PhysicsParamOverrides = {};
  let physicsPrefsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let computeCapUserTouched = false;
  let computeCapRestoredFromPrefs = false;

  const isDefaultComputeCap = (p: { name: string; value: number | boolean }): boolean =>
    p.name === 'computeRateCap' &&
    !computeCapUserTouched &&
    !computeCapRestoredFromPrefs &&
    typeof p.value === 'number' &&
    p.value === COMPUTE_CAP_DEFAULT;

  const schedulePrefsSave = (prefs: PhysicsParamOverrides): void => {
    if (!physicsPrefsRestored) return;
    pendingPhysicsPrefs = prefs;
    if (physicsPrefsSaveTimer !== null) clearTimeout(physicsPrefsSaveTimer);
    physicsPrefsSaveTimer = setTimeout(() => {
      physicsPrefsSaveTimer = null;
      savePhysicsParamPrefs(PHYSICS_PREFS_APP, pendingPhysicsPrefs, paramNames);
    }, PHYSICS_PREFS_SAVE_DEBOUNCE_MS);
  };

  const flushPrefsSave = (): void => {
    if (physicsPrefsSaveTimer === null) return;
    clearTimeout(physicsPrefsSaveTimer);
    physicsPrefsSaveTimer = null;
    savePhysicsParamPrefs(PHYSICS_PREFS_APP, pendingPhysicsPrefs, paramNames);
  };

  const clearPrefs = (): void => {
    if (physicsPrefsSaveTimer !== null) {
      clearTimeout(physicsPrefsSaveTimer);
      physicsPrefsSaveTimer = null;
    }
    pendingPhysicsPrefs = {};
    clearPhysicsParamPrefs(PHYSICS_PREFS_APP);
  };

  const applyDefaultComputeCap = (): void => {
    if (computeCapUserTouched || computeCapRestoredFromPrefs) {
      getRenderer()?.setComputeRateCap(configPhysics.computeRateCap);
      return;
    }
    configPhysics.computeRateCap = COMPUTE_CAP_DEFAULT;
    getBridge()?.sendSetPhysicsParam('computeRateCap', COMPUTE_CAP_DEFAULT);
    getRenderer()?.setComputeRateCap(COMPUTE_CAP_DEFAULT);
  };

  const restoreDefaultComputeCap = (): void => {
    computeCapUserTouched = false;
    computeCapRestoredFromPrefs = false;
    configPhysics.computeRateCap = COMPUTE_CAP_DEFAULT;
    getRenderer()?.setComputeRateCap(COMPUTE_CAP_DEFAULT);
    getBridge()?.sendSetPhysicsParam('computeRateCap', COMPUTE_CAP_DEFAULT);
  };

  const restorePrefs = (): void => {
    const prefs = loadPhysicsParamPrefs(PHYSICS_PREFS_APP, paramNames);
    physicsPrefsRestored = true;
    if (Object.prototype.hasOwnProperty.call(prefs, 'computeRateCap')) computeCapRestoredFromPrefs = true;
    const bridge = getBridge();
    for (const [name, value] of Object.entries(prefs)) bridge?.sendSetPhysicsParam(name, value);
  };

  const sendHullFromInputs = (): void => {
    if (panelSuppress) return;
    getBridge()?.sendSetHull({
      halfWidth: Number(dom.hullHalfWidth?.value ?? 16),
      standHeight: Number(dom.hullStandHeight?.value ?? 72),
      duckHeight: Number(dom.hullDuckHeight?.value ?? 55),
    });
    if (dom.hullScaleNum) dom.hullScaleNum.value = '1';
  };

  const init = (): void => {
    if (!dom.physicsParamList) return;
    dom.physicsParamList.innerHTML = paramDefs
      .map((def) => {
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
      })
      .join('');

    dom.physicsParamList.addEventListener('input', (e) => {
      if (panelSuppress) return;
      const el = e.target as HTMLInputElement;
      const name = el.dataset.param ?? el.dataset.paramInput;
      if (!name) return;
      const value = el.type === 'checkbox' ? el.checked : Number(el.value);
      if (name === 'computeRateCap' && typeof value === 'number' && Number.isFinite(value)) {
        computeCapUserTouched = true;
        configPhysics.computeRateCap = value;
        getRenderer()?.setComputeRateCap(value);
      }
      if (name === 'maxHorizontalSpeed' && typeof value === 'number' && Number.isFinite(value)) {
        configPhysics.maxHorizontalSpeed = value;
        getRenderer()?.setHorizontalSpeedCap(value);
      }
      if (el.dataset.param && el.type === 'range') {
        const numEl = document.querySelector(`[data-param-input="${name}"]`) as HTMLInputElement | null;
        if (numEl) numEl.value = String(value);
      } else if (el.dataset.paramInput) {
        const rangeEl = document.querySelector(`[data-param="${name}"]`) as HTMLInputElement | null;
        if (rangeEl && Number.isFinite(value)) rangeEl.value = String(value);
      }
      if (typeof value === 'boolean' || Number.isFinite(value)) {
        getBridge()?.sendSetPhysicsParam(name, value);
      }
    });

    const syncHullNum = (): void => {
      if (dom.hullHalfWidthNum) dom.hullHalfWidthNum.value = dom.hullHalfWidth?.value ?? '16';
      if (dom.hullStandHeightNum) dom.hullStandHeightNum.value = dom.hullStandHeight?.value ?? '72';
      if (dom.hullDuckHeightNum) dom.hullDuckHeightNum.value = dom.hullDuckHeight?.value ?? '55';
    };
    const sendScaledHull = (s: number): void => {
      getBridge()?.sendSetHull({
        halfWidth: Math.round(16 * s),
        standHeight: Math.round(72 * s),
        duckHeight: Math.round(55 * s),
      });
    };
    dom.hullScale?.addEventListener('input', () => {
      if (panelSuppress) return;
      const s = Number(dom.hullScale!.value);
      if (dom.hullScaleNum && Number.isFinite(s)) dom.hullScaleNum.value = String(Math.round(s * 100) / 100);
      sendScaledHull(s);
    });
    dom.hullScaleNum?.addEventListener('input', () => softValidateNum(dom.hullScaleNum));
    dom.hullScaleNum?.addEventListener('change', () => {
      if (panelSuppress) return;
      const raw = Number(dom.hullScaleNum!.value);
      if (!Number.isFinite(raw)) return;
      const s = Math.min(2, Math.max(0.5, raw));
      dom.hullScaleNum!.value = String(s);
      if (dom.hullScale) dom.hullScale.value = String(s);
      sendScaledHull(s);
    });

    const hullPairs: Array<[HTMLInputElement | null, HTMLInputElement | null]> = [
      [dom.hullHalfWidth, dom.hullHalfWidthNum],
      [dom.hullStandHeight, dom.hullStandHeightNum],
      [dom.hullDuckHeight, dom.hullDuckHeightNum],
    ];
    for (const [rangeEl, numEl] of hullPairs) {
      rangeEl?.addEventListener('input', () => {
        syncHullNum();
        sendHullFromInputs();
      });
      numEl?.addEventListener('input', () => softValidateNum(numEl));
      numEl?.addEventListener('change', () => {
        if (panelSuppress) return;
        const v = Number(numEl.value);
        if (!Number.isFinite(v)) return;
        if (rangeEl) {
          rangeEl.value = String(v);
          numEl.value = rangeEl.value;
        }
        sendHullFromInputs();
      });
    }

    dom.resetHullBtn?.addEventListener('click', () => getBridge()?.sendResetHull());
    dom.autoRestoreHullChk?.addEventListener('change', () => {
      getBridge()?.sendSetAutoRestoreHull(dom.autoRestoreHullChk?.checked ?? true);
    });
    dom.resetAllPhysicsBtn?.addEventListener('click', () => {
      if (!confirm('恢复全部物理参数与碰撞箱到默认值？')) return;
      clearPrefs();
      getBridge()?.sendResetPhysicsParam();
      getBridge()?.sendResetHull();
      restoreDefaultComputeCap();
      configPhysics.maxHorizontalSpeed = PHYSICS_PARAM_DEFAULTS.maxHorizontalSpeed;
      getRenderer()?.setHorizontalSpeedCap(PHYSICS_PARAM_DEFAULTS.maxHorizontalSpeed);
    });
  };

  const renderSnapshot = (msg: PhysicsSnapshotLike): void => {
    panelSuppress = true;
    try {
      for (const p of msg.params) {
        const isDefaultCap = isDefaultComputeCap(p);
        const label = SOURCE_LABEL[isDefaultCap ? 'mode-default' : (p.source as PhysicsParamSource)] ?? SOURCE_LABEL['mode-default'];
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
        if (p.name === 'computeRateCap' && typeof p.value === 'number') {
          configPhysics.computeRateCap = p.value;
          getRenderer()?.setComputeRateCap(p.value);
          if (dom.computeRateCapRange) dom.computeRateCapRange.value = String(p.value);
          if (dom.computeRateCapNum && document.activeElement !== dom.computeRateCapNum) dom.computeRateCapNum.value = String(p.value);
        }
        if (p.name === 'maxHorizontalSpeed' && typeof p.value === 'number') {
          configPhysics.maxHorizontalSpeed = p.value;
          getRenderer()?.setHorizontalSpeedCap(p.value);
        }
      }
      const manualPrefs: PhysicsParamOverrides = {};
      for (const p of msg.params) {
        if (p.source === 'manual' && !isDefaultComputeCap(p)) manualPrefs[p.name] = p.value;
      }
      schedulePrefsSave(manualPrefs);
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
        } else {
          dom.hullScale.value = '1';
          dom.hullScaleNum.value = '1';
        }
      }
      if (dom.autoRestoreHullChk) dom.autoRestoreHullChk.checked = msg.autoRestoreHull;
      if (dom.hullSourceBadge) {
        const label = SOURCE_LABEL[source as PhysicsParamSource] ?? SOURCE_LABEL['mode-default'];
        dom.hullSourceBadge.textContent = `来源：${label.text}`;
        dom.hullSourceBadge.style.color = label.color;
      }
    } finally {
      panelSuppress = false;
    }
  };

  return {
    init,
    restorePrefs,
    applyDefaultComputeCap,
    restoreDefaultComputeCap,
    markComputeCapUserTouched: () => { computeCapUserTouched = true; },
    flushPrefsSave,
    clearPrefs,
    renderSnapshot,
  };
}
