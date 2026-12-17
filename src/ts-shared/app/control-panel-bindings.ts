/**
 * 跨端共享控件组绑定（准星、性能优化预设与开关、计算帧率上限）。
 *
 * 采用「共享逻辑在 src/ + 端侧薄壳按 DOM 槽位挂载」范式：
 * debug 与 game 复用同一份校验、限幅与事件绑定逻辑，仅各自注入 DOM 元素与状态回写回调。
 */
import {
  COMPUTE_CAP_MAX,
  COMPUTE_CAP_MIN,
} from './compute-cap.js';
import {
  OPTIMIZE_KEYS,
  OPTIMIZE_PRESETS,
  type OptimizeFlags,
} from '../../renderer-shared/config/optimize-flags.js';

export type OptimizeFlagKey = keyof OptimizeFlags;

export interface CrosshairStylePatch {
  color?: string;
  size?: number;
  thickness?: number;
  gap?: number;
  outline?: boolean;
  dot?: boolean;
}

export interface CrosshairControlsDom {
  showCrosshair: HTMLInputElement | null;
  color: HTMLInputElement | null;
  sizeRange: HTMLInputElement | null;
  sizeNum: HTMLInputElement | null;
  thicknessRange: HTMLInputElement | null;
  thicknessNum: HTMLInputElement | null;
  gapRange: HTMLInputElement | null;
  gapNum: HTMLInputElement | null;
  outline: HTMLInputElement | null;
  dot: HTMLInputElement | null;
}

export interface CrosshairControlsCallbacks {
  onShowChange: (visible: boolean) => void;
  onStylePatch: (patch: CrosshairStylePatch) => void;
  onInvalidInput?: () => void;
}

const CROSSHAIR_RANGES = [
  ['size', 'sizeRange', 'sizeNum', 1, 20],
  ['thickness', 'thicknessRange', 'thicknessNum', 1, 8],
  ['gap', 'gapRange', 'gapNum', 0, 16],
] as const;

export function bindCrosshairControls(
  dom: CrosshairControlsDom,
  callbacks: CrosshairControlsCallbacks,
): void {
  dom.showCrosshair?.addEventListener('change', () => {
    callbacks.onShowChange(dom.showCrosshair!.checked);
  });
  dom.color?.addEventListener('input', () => {
    callbacks.onStylePatch({ color: dom.color!.value });
  });
  for (const [key, rangeKey, numKey, min, max] of CROSSHAIR_RANGES) {
    const range = dom[rangeKey];
    const num = dom[numKey];
    let last = Number.isFinite(range?.valueAsNumber)
      ? range!.valueAsNumber
      : Number.isFinite(num?.valueAsNumber)
        ? num!.valueAsNumber
        : min;
    last = Math.round(Math.max(min, Math.min(max, last)));
    const commit = (raw: number): void => {
      if (!Number.isFinite(raw)) {
        const fallback = range && Number.isFinite(range.valueAsNumber) ? range.valueAsNumber : last;
        const safe = Math.round(Math.max(min, Math.min(max, fallback)));
        if (range) range.value = String(safe);
        if (num) num.value = String(safe);
        callbacks.onInvalidInput?.();
        return;
      }
      const val = Math.round(Math.max(min, Math.min(max, raw)));
      last = val;
      if (range) range.value = String(val);
      if (num) num.value = String(val);
      callbacks.onStylePatch({ [key]: val });
    };
    range?.addEventListener('input', () => commit(range.valueAsNumber));
    num?.addEventListener('change', () => commit(num.valueAsNumber));
    num?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      commit(num.valueAsNumber);
    });
  }
  dom.outline?.addEventListener('change', () => {
    callbacks.onStylePatch({ outline: dom.outline!.checked });
  });
  dom.dot?.addEventListener('change', () => {
    callbacks.onStylePatch({ dot: dom.dot!.checked });
  });
}

export interface OptimizeControlsDom {
  presetsHost: HTMLElement | null;
  checkboxes: Readonly<Record<OptimizeFlagKey, HTMLInputElement | null>>;
}

export interface OptimizeControlsCallbacks {
  onApplyPreset: (flags: OptimizeFlags) => void;
  onToggleFlag: (key: OptimizeFlagKey, enabled: boolean) => void;
}

export function bindOptimizeControls(
  dom: OptimizeControlsDom,
  callbacks: OptimizeControlsCallbacks,
): void {
  dom.presetsHost?.addEventListener('click', (event) => {
    const id = (event.target as Element | null)?.closest<HTMLElement>('[data-preset]')?.dataset.preset;
    const preset = OPTIMIZE_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    callbacks.onApplyPreset({ ...preset.flags });
  });
  for (const key of OPTIMIZE_KEYS) {
    const chk = dom.checkboxes[key];
    chk?.addEventListener('change', () => {
      callbacks.onToggleFlag(key, chk.checked);
    });
  }
}

export interface ComputeCapControlsDom {
  range: HTMLInputElement | null;
  num: HTMLInputElement | null;
}

export interface ComputeCapControlsCallbacks {
  onChange: (value: number) => void;
  onInvalidInput?: () => void;
}

export function bindComputeCapControls(
  dom: ComputeCapControlsDom,
  callbacks: ComputeCapControlsCallbacks,
): void {
  let last = Number.isFinite(dom.range?.valueAsNumber)
    ? dom.range!.valueAsNumber
    : Number.isFinite(dom.num?.valueAsNumber)
      ? dom.num!.valueAsNumber
      : COMPUTE_CAP_MIN;
  last = Math.round(Math.max(COMPUTE_CAP_MIN, Math.min(COMPUTE_CAP_MAX, last)));
  const commit = (raw: number): void => {
    if (!Number.isFinite(raw)) {
      const fallback = dom.range && Number.isFinite(dom.range.valueAsNumber) ? dom.range.valueAsNumber : last;
      const safe = Math.round(Math.max(COMPUTE_CAP_MIN, Math.min(COMPUTE_CAP_MAX, fallback)));
      if (dom.range) dom.range.value = String(safe);
      if (dom.num) dom.num.value = String(safe);
      callbacks.onInvalidInput?.();
      return;
    }
    const val = Math.round(Math.max(COMPUTE_CAP_MIN, Math.min(COMPUTE_CAP_MAX, raw)));
    last = val;
    if (dom.range) dom.range.value = String(val);
    if (dom.num) dom.num.value = String(val);
    callbacks.onChange(val);
  };
  dom.range?.addEventListener('input', () => commit(dom.range!.valueAsNumber));
  dom.num?.addEventListener('change', () => commit(dom.num!.valueAsNumber));
  dom.num?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    commit(dom.num!.valueAsNumber);
  });
}
