/**
 * 声明式共享功能面板注册表与槽位自动注入器（debug / game 共用）。
 *
 * 各端 HTML 只保留空容器槽位（`data-feature-slot="<id>"`），控件 DOM、皮肤类名、
 * 事件绑定与状态回写全部由本模块统一生成，避免多端手写两套 HTML 与控件 ID 分叉。
 */
import {
  COMPUTE_CAP_MAX,
  COMPUTE_CAP_MIN,
} from './compute-cap.js';
import { applyCrosshairDom } from './dom-helpers.js';
import type { CrosshairConfig } from './runtime-config.js';
import {
  matchOptimizePreset,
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

const CROSSHAIR_RANGES = [
  ['size', 'sizeRange', 'sizeNum', 1, 20],
  ['thickness', 'thicknessRange', 'thicknessNum', 1, 8],
  ['gap', 'gapRange', 'gapNum', 0, 16],
] as const;

function bindCrosshairControls(
  dom: {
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
  },
  callbacks: {
    onShowChange: (visible: boolean) => void;
    onStylePatch: (patch: CrosshairStylePatch) => void;
    onInvalidInput?: () => void;
  },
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

function bindOptimizeControls(
  dom: {
    presetsHost: HTMLElement | null;
    checkboxes: Readonly<Record<OptimizeFlagKey, HTMLInputElement | null>>;
  },
  callbacks: {
    onApplyPreset: (flags: OptimizeFlags) => void;
    onToggleFlag: (key: OptimizeFlagKey, enabled: boolean) => void;
  },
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

function bindComputeCapControls(
  dom: { range: HTMLInputElement | null; num: HTMLInputElement | null },
  callbacks: { onChange: (value: number) => void; onInvalidInput?: () => void },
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

export type PanelSkin = 'debug' | 'game';
export type FeaturePanelId =
  | 'look'
  | 'noclip'
  | 'savepoint'
  | 'practiceHud'
  | 'keybinds'
  | 'crosshair'
  | 'optimize';

export interface LookPanelContext {
  getState: () => { sensitivity: number; yawBindSpeed: number };
  onSensitivityChange: (value: number) => void;
  onYawBindSpeedChange: (value: number) => void;
  onNumInput?: (input: HTMLInputElement) => void;
}

export interface PracticeHudPanelContext {
  getState: () => { speedMode: string; showSpeed: boolean; showKeys: boolean; showFps: boolean };
}

export interface CrosshairPanelContext {
  getState: () => { showCrosshair: boolean; crosshair: CrosshairConfig };
  onShowChange: (visible: boolean) => void;
  onStylePatch: (patch: CrosshairStylePatch) => void;
  onInvalidInput?: () => void;
  /** 屏幕中心准星元素（#crosshair），同步时与预览舞台一并刷新。 */
  screenCrosshair?: () => HTMLElement | null;
}

export interface OptimizePanelContext {
  getState: () => { optimize: OptimizeFlags; computeRateCap: number };
  onApplyPreset: (flags: OptimizeFlags) => void;
  onToggleFlag: (key: OptimizeFlagKey, enabled: boolean) => void;
  onComputeCapChange: (value: number) => void;
  onInvalidInput?: () => void;
}

export interface FeaturePanelContextMap {
  look?: LookPanelContext;
  noclip?: Record<string, never>;
  savepoint?: Record<string, never>;
  practiceHud?: PracticeHudPanelContext;
  keybinds?: Record<string, never>;
  crosshair?: CrosshairPanelContext;
  optimize?: OptimizePanelContext;
}

export interface FeaturePanelHandle {
  sync(): void;
  dispose?(): void;
}

export interface FeaturePanelSpec<K extends FeaturePanelId = FeaturePanelId> {
  readonly id: K;
  readonly title: string;
  mount(host: HTMLElement, skin: PanelSkin, ctx: NonNullable<FeaturePanelContextMap[K]>): FeaturePanelHandle;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

const OPTIMIZE_ITEMS: readonly {
  key: OptimizeFlagKey;
  group: 'predictive' | 'competitive';
  label: string;
  desc: string;
  title: string;
}[] = [
  {
    key: 'predictiveBudget',
    group: 'predictive',
    label: 'PVS 前瞻与高速急转自动保帧',
    desc: '静止满画质，进重载区/高速甩弯前主动让路',
    title: '静止满画质，进重载区/高速甩弯前主动让路',
  },
  {
    key: 'skipWaterRt',
    group: 'competitive',
    label: '简化水体（关闭实时折射/镜像）',
    desc: '关闭水下折射与 512² 平面镜像 RT',
    title: '关闭实时水下折射与 512² 平面镜像 RT，仅保留基础水体着色',
  },
  {
    key: 'skipBloom',
    group: 'competitive',
    label: '关闭泛光后处理',
    desc: '去掉光效软晕，省深度预渲与模糊 pass',
    title: '主动跳过整条泛光后处理链（深度预渲 + 光效缓冲 + 模糊叠加）',
  },
  {
    key: 'skip3dSkybox',
    group: 'competitive',
    label: '关闭 3D 天空盒',
    desc: '仅保留 2D 天空背景，省远景山体绘制',
    title: '跳过 3D 微缩天空盒 pass，仅保留 2D 天空背景',
  },
  {
    key: 'skipDecorEffects',
    group: 'competitive',
    label: '关闭装饰粒子与光束',
    desc: '隐藏粒子/激光/聚光束/标牌，不涉玩法实体',
    title: '隐藏并暂停更新粒子/激光/聚光束/资产标牌，不影响玩法实体',
  },
];

const CROSSHAIR_SLIDERS = [
  { key: 'size', id: 'chSize', label: '线长', title: '准星线长（px）', min: 1, max: 20, value: 6 },
  { key: 'thickness', id: 'chThickness', label: '粗细', title: '准星粗细（px）', min: 1, max: 8, value: 2 },
  { key: 'gap', id: 'chGap', label: '中心间隙', title: '准星中心间隙（px）', min: 0, max: 16, value: 4 },
] as const;

function buildCrosshairPreviewStage(skin: PanelSkin): { stage: HTMLElement; preview: HTMLElement } {
  const stage = el('div', {
    class: skin === 'debug' ? 'ch-stage ctrl-full' : 'ch-stage',
    id: 'crosshairStage',
    'aria-hidden': 'true',
  });
  const preview = el('div', { id: 'crosshairPreview' });
  for (const cls of ['ch-line ch-t', 'ch-line ch-b', 'ch-line ch-l', 'ch-line ch-r', 'ch-dot']) {
    preview.appendChild(el('div', { class: cls }));
  }
  stage.appendChild(preview);
  return { stage, preview };
}

function mountCrosshairPanel(
  host: HTMLElement,
  skin: PanelSkin,
  ctx: CrosshairPanelContext,
): FeaturePanelHandle {
  host.innerHTML = '';
  if (skin === 'debug') {
    host.appendChild(el('div', { class: 'ctrl-full acc-section-title' }, '准星'));
  }
  const { stage, preview } = buildCrosshairPreviewStage(skin);
  host.appendChild(stage);

  const addCheck = (id: string, labelText: string, checked: boolean, title?: string): HTMLInputElement => {
    const input = el('input', { type: 'checkbox', id });
    input.checked = checked;
    if (skin === 'debug') {
      const row = el('div', { class: 'ctrl-checkbox-row ctrl-full' });
      const label = el('label', { for: id, ...(title ? { title } : {}) }, labelText);
      row.append(input, label);
      host.appendChild(row);
    } else {
      const row = el('div', { class: 'row' });
      const label = el('label', title ? { title } : undefined, labelText);
      row.append(label, input);
      host.appendChild(row);
    }
    return input;
  };

  const showCrosshair = addCheck('showCrosshair', '显示准星', true);

  const color = el('input', { type: 'color', id: 'chColor', value: '#4ade80' });
  if (skin === 'debug') {
    host.append(el('label', { title: '准星颜色' }, '颜色'), color);
  } else {
    const row = el('div', { class: 'row' });
    row.append(el('label', undefined, '颜色'), color);
    host.appendChild(row);
  }

  const ranges: Record<'size' | 'thickness' | 'gap', { range: HTMLInputElement; num: HTMLInputElement }> = {} as never;
  for (const spec of CROSSHAIR_SLIDERS) {
    const range = el('input', {
      type: 'range',
      id: spec.id,
      min: String(spec.min),
      max: String(spec.max),
      step: '1',
      value: String(spec.value),
    });
    const num = el('input', {
      type: 'number',
      id: `${spec.id}Num`,
      ...(skin === 'debug' ? { class: 'param-num', step: 'any' } : {}),
      min: String(spec.min),
      max: String(spec.max),
      value: String(spec.value),
    });
    const valWrap = el('div', { class: 'val' });
    valWrap.appendChild(num);
    if (skin === 'game') valWrap.appendChild(el('span', { class: 'unit' }, 'px'));
    if (skin === 'debug') {
      host.append(el('label', { title: spec.title }, spec.label), range, valWrap);
    } else {
      const row = el('div', { class: 'row' });
      row.append(el('label', undefined, spec.label), range, valWrap);
      host.appendChild(row);
    }
    ranges[spec.key] = { range, num };
  }

  const outline = addCheck('chOutline', '描边', true, '黑色描边，深色背景下更清晰');
  const dot = addCheck('chDot', '中心点', false, '中心圆点');

  bindCrosshairControls(
    {
      showCrosshair,
      color,
      sizeRange: ranges.size.range,
      sizeNum: ranges.size.num,
      thicknessRange: ranges.thickness.range,
      thicknessNum: ranges.thickness.num,
      gapRange: ranges.gap.range,
      gapNum: ranges.gap.num,
      outline,
      dot,
    },
    {
      onShowChange: ctx.onShowChange,
      onStylePatch: ctx.onStylePatch,
      onInvalidInput: ctx.onInvalidInput,
    },
  );

  const sync = (): void => {
    const { showCrosshair: visible, crosshair: style } = ctx.getState();
    const active = document.activeElement;
    showCrosshair.checked = visible;
    color.value = style.color;
    for (const key of ['size', 'thickness', 'gap'] as const) {
      ranges[key].range.value = String(style[key]);
      if (ranges[key].num !== active) ranges[key].num.value = String(style[key]);
    }
    outline.checked = style.outline;
    dot.checked = style.dot;
    stage.classList.toggle('disabled-preview', !visible);
    preview.classList.toggle('no-dot', !style.dot);
    applyCrosshairDom(preview, style);
    const previewDot = preview.querySelector('.ch-dot') as HTMLElement | null;
    if (previewDot) previewDot.style.display = style.dot ? 'block' : 'none';
    const screen = ctx.screenCrosshair?.() ?? null;
    if (screen) {
      screen.classList.toggle('hidden', !visible);
      screen.classList.toggle('no-dot', !style.dot);
      applyCrosshairDom(screen, style);
      const screenDot = screen.querySelector('.ch-dot') as HTMLElement | null;
      if (screenDot) screenDot.style.display = style.dot ? 'block' : 'none';
    }
  };

  return { sync };
}

function mountOptimizePanel(
  host: HTMLElement,
  skin: PanelSkin,
  ctx: OptimizePanelContext,
): FeaturePanelHandle {
  host.innerHTML = '';
  const checkboxes: Record<OptimizeFlagKey, HTMLInputElement> = {} as never;
  const presetsHost = el('div', {
    class: skin === 'debug' ? 'opt-preset-strip ctrl-full' : 'opt-presets',
    id: 'optimizePresets',
  });

  if (skin === 'debug') {
    host.appendChild(el('div', { class: 'ctrl-full acc-section-title' }, '性能与画质开关（即时生效）'));
  }

  for (const preset of OPTIMIZE_PRESETS) {
    const btn = el('button', {
      type: 'button',
      'data-preset': preset.id,
      ...(skin === 'debug' ? { title: preset.desc } : { class: 'opt-preset-btn' }),
    });
    if (skin === 'debug') {
      btn.textContent = preset.id === 'balanced' ? '默认' : preset.id === 'competitive' ? '竞速' : '满血';
    } else {
      btn.append(
        el('span', { class: 'opt-preset-name' }, preset.label),
        el('span', { class: 'opt-preset-desc' }, preset.desc),
      );
    }
    presetsHost.appendChild(btn);
  }
  host.appendChild(presetsHost);

  const renderGroup = (heading: string, group: 'predictive' | 'competitive', topMargin: string): void => {
    const items = OPTIMIZE_ITEMS.filter((item) => item.group === group);
    if (skin === 'debug') {
      const titleEl = el('div', { class: 'ctrl-full acc-section-title' }, heading);
      titleEl.style.marginTop = topMargin;
      host.appendChild(titleEl);
      for (const item of items) {
        const row = el('div', { class: 'ctrl-checkbox-row ctrl-full' });
        const input = el('input', { type: 'checkbox', id: item.key });
        if (item.key === 'predictiveBudget') input.checked = true;
        row.append(input, el('label', { for: item.key, title: item.title }, item.label));
        host.appendChild(row);
        checkboxes[item.key] = input;
      }
    } else {
      host.appendChild(el('h4', undefined, heading));
      const card = el('div', { class: 'card-group' });
      for (const item of items) {
        const row = el('div', { class: 'row row-wide' });
        const label = el('label', { title: item.title }, item.label);
        label.appendChild(el('small', undefined, item.desc));
        const input = el('input', { type: 'checkbox', id: item.key });
        if (item.key === 'predictiveBudget') input.checked = true;
        row.append(label, input);
        card.appendChild(row);
        checkboxes[item.key] = input;
      }
      host.appendChild(card);
    }
  };

  renderGroup('智能前瞻（默认开启 · 动静自适应）', 'predictive', '4px');
  renderGroup('竞速精简（主动关闭 · 稳帧优先）', 'competitive', '6px');

  const capRange = el('input', {
    type: 'range',
    id: 'computeRateCap',
    min: String(COMPUTE_CAP_MIN),
    max: String(COMPUTE_CAP_MAX),
    step: '1',
    value: '1000',
  });
  const capNum = el('input', {
    type: 'number',
    id: 'computeRateCapNum',
    ...(skin === 'debug' ? { class: 'param-num', step: '1' } : {}),
    min: String(COMPUTE_CAP_MIN),
    max: String(COMPUTE_CAP_MAX),
    value: '1000',
  });
  const capValWrap = el('div', { class: 'val' });
  capValWrap.appendChild(capNum);
  if (skin === 'game') capValWrap.appendChild(el('span', { class: 'unit' }, 'Hz'));

  if (skin === 'debug') {
    const capHeading = el('div', { class: 'ctrl-full acc-section-title' }, '计算帧率');
    capHeading.style.marginTop = '6px';
    host.append(
      capHeading,
      el('label', { title: '模拟时钟泵频（Hz）；物理仍按固定 tickRate 步进' }, '计算频率上限'),
      capRange,
      capValWrap,
    );
  } else {
    host.appendChild(el('h4', undefined, '计算帧率'));
    const card = el('div', { class: 'card-group' });
    const row = el('div', { class: 'row', id: 'computeRateCapRow' });
    row.append(
      el('label', { title: '模拟时钟泵频；物理仍按固定 66Hz 步进' }, '计算频率上限'),
      capRange,
      capValWrap,
    );
    card.appendChild(row);
    host.appendChild(card);
  }

  bindOptimizeControls(
    { presetsHost, checkboxes },
    {
      onApplyPreset: ctx.onApplyPreset,
      onToggleFlag: ctx.onToggleFlag,
    },
  );
  bindComputeCapControls(
    { range: capRange, num: capNum },
    {
      onChange: ctx.onComputeCapChange,
      onInvalidInput: ctx.onInvalidInput,
    },
  );

  const sync = (): void => {
    const { optimize, computeRateCap } = ctx.getState();
    const matched = matchOptimizePreset(optimize);
    presetsHost.querySelectorAll<HTMLElement>('[data-preset]').forEach((btn) => {
      const active = btn.dataset.preset === matched;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    for (const key of OPTIMIZE_KEYS) {
      checkboxes[key].checked = optimize[key];
    }
    capRange.value = String(computeRateCap);
    if (document.activeElement !== capNum) capNum.value = String(computeRateCap);
  };

  return { sync };
}


function mountLookPanel(
  host: HTMLElement,
  skin: PanelSkin,
  ctx: LookPanelContext,
): FeaturePanelHandle {
  host.innerHTML = '';
  const sensRange = el('input', { type: 'range', id: 'sensitivity', min: '0.1', max: '5', step: '0.05', value: '1' });
  const sensNum = el('input', {
    type: 'number',
    id: 'sensitivityNum',
    min: '0.1',
    max: '5',
    step: skin === 'debug' ? 'any' : '0.05',
    value: '1',
    ...(skin === 'debug' ? { class: 'param-num' } : {}),
  });
  const yawRange = el('input', { type: 'range', id: 'yawBindSpeed', min: '0', max: '720', step: '5', value: '180' });
  const yawNum = el('input', {
    type: 'number',
    id: 'yawBindSpeedNum',
    min: '0',
    max: '720',
    step: skin === 'debug' ? 'any' : '5',
    value: '180',
    ...(skin === 'debug' ? { class: 'param-num' } : {}),
  });

  const sensVal = el('div', { class: 'val' });
  sensVal.appendChild(sensNum);
  const yawVal = el('div', { class: 'val' });
  yawVal.appendChild(yawNum);
  if (skin === 'game') yawVal.appendChild(el('span', { class: 'unit' }, '°/s'));

  if (skin === 'debug') {
    host.append(
      el('label', { title: '鼠标灵敏度乘数（默认 1.0，等效 CS 灵敏度 1.0 × m_yaw 0.022°/px）' }, '鼠标灵敏度'),
      sensRange,
      sensVal,
      el('label', { title: '按 Q/E 左右转向的速度（度/秒），0 为关闭' }, '转向速度'),
      yawRange,
      yawVal,
    );
  } else {
    const card = el('div', { class: 'card-group' });
    const row1 = el('div', { class: 'row' });
    row1.append(el('label', { for: 'sensitivity' }, '鼠标灵敏度'), sensRange, sensVal);
    const row2 = el('div', { class: 'row' });
    row2.append(el('label', { for: 'yawBindSpeed' }, '转向速度'), yawRange, yawVal);
    card.append(row1, row2);
    host.appendChild(card);
  }

  const sync = (): void => {
    const { sensitivity, yawBindSpeed } = ctx.getState();
    const active = document.activeElement;
    sensRange.value = String(sensitivity);
    if (sensNum !== active) sensNum.value = String(sensitivity);
    yawRange.value = String(yawBindSpeed);
    if (yawNum !== active) yawNum.value = String(yawBindSpeed);
  };

  sensRange.addEventListener('input', () => {
    const val = sensRange.valueAsNumber;
    if (!Number.isFinite(val)) return;
    sensNum.value = String(val);
    ctx.onSensitivityChange(val);
  });
  sensNum.addEventListener('input', () => ctx.onNumInput?.(sensNum));
  sensNum.addEventListener('change', () => {
    const raw = sensNum.valueAsNumber;
    if (!Number.isFinite(raw)) { sync(); return; }
    const val = Math.min(5, Math.max(0.1, raw));
    sensRange.value = sensNum.value = String(val);
    ctx.onSensitivityChange(val);
  });

  yawRange.addEventListener('input', () => {
    const val = yawRange.valueAsNumber;
    if (!Number.isFinite(val)) return;
    yawNum.value = String(val);
    ctx.onYawBindSpeedChange(val);
  });
  yawNum.addEventListener('input', () => ctx.onNumInput?.(yawNum));
  yawNum.addEventListener('change', () => {
    const raw = yawNum.valueAsNumber;
    if (!Number.isFinite(raw)) { sync(); return; }
    const val = Math.min(720, Math.max(0, raw));
    yawRange.value = yawNum.value = String(val);
    ctx.onYawBindSpeedChange(val);
  });

  return { sync };
}

function mountNoclipPanel(host: HTMLElement, skin: PanelSkin): FeaturePanelHandle {
  host.innerHTML = '';
  const keySpan = el('span', { id: 'noclipKey' }, 'V');
  const toggleBtn = el('button', { type: 'button', id: 'noclipToggle', 'aria-pressed': 'false' });
  const speedRange = el('input', { type: 'range', id: 'noclipSpeed', min: '200', max: '3000', step: '50', value: '900' });
  const speedNum = el('input', {
    type: 'number',
    id: 'noclipSpeedNum',
    min: '200',
    max: '3000',
    step: '50',
    value: '900',
    ...(skin === 'debug' ? { class: 'param-num' } : {}),
  });
  const valWrap = el('div', { class: 'val' });
  valWrap.appendChild(speedNum);
  if (skin === 'game') valWrap.appendChild(el('span', { class: 'unit' }, 'u/s'));

  if (skin === 'debug') {
    toggleBtn.append('穿墙飞行 (', keySpan, ')');
    host.appendChild(el('div', { class: 'acc-section-title' }, '穿墙飞行'));
    const grid = el('div', { class: 'ctrl-grid' });
    const btnRow = el('div', { class: 'btn-row ctrl-full' });
    btnRow.appendChild(toggleBtn);
    grid.append(
      btnRow,
      el('label', { title: '穿墙飞行移动速度（u/s）' }, '飞行速度'),
      speedRange,
      valWrap,
    );
    host.appendChild(grid);
  } else {
    toggleBtn.textContent = '切换';
    host.appendChild(el('h4', undefined, '穿墙飞行'));
    const card = el('div', { class: 'card-group' });
    const row1 = el('div', { class: 'row row-wide' });
    const label1 = el('label', undefined, '穿墙飞行');
    const sub1 = el('small');
    sub1.append('快捷键 ', keySpan);
    label1.appendChild(sub1);
    row1.append(label1, toggleBtn);
    const row2 = el('div', { class: 'row' });
    row2.append(el('label', { for: 'noclipSpeed' }, '飞行速度'), speedRange, valWrap);
    card.append(row1, row2);
    host.appendChild(card);
  }

  return { sync: () => {} };
}

function mountSavepointPanel(host: HTMLElement, skin: PanelSkin): FeaturePanelHandle {
  host.innerHTML = '';
  const clearBtn = el('button', { type: 'button', id: 'savepointClearBtn', class: 'danger', disabled: '' });
  const list = el('div', { id: 'savepointList', class: 'savepoint-list' });

  if (skin === 'debug') {
    clearBtn.textContent = '清空本图存点';
    host.appendChild(el('div', { class: 'acc-section-title' }, '练习存点（X 存 / Z 读 / 按住 C 定身）'));
    const btnRow = el('div', { class: 'btn-row' });
    btnRow.appendChild(clearBtn);
    host.append(btnRow, list);
  } else {
    clearBtn.textContent = '清空';
    host.appendChild(el('h4', undefined, '练习存点'));
    const card = el('div', { class: 'card-group' });
    const row = el('div', { class: 'row row-wide' });
    const label = el('label', undefined, '快捷操作');
    label.appendChild(el('small', undefined, 'X 存点 · Z 读点 · 按住 C 定身'));
    row.append(label, clearBtn);
    card.append(row, list);
    host.appendChild(card);
  }

  return { sync: () => {} };
}

function mountPracticeHudPanel(
  host: HTMLElement,
  skin: PanelSkin,
  ctx: PracticeHudPanelContext,
): FeaturePanelHandle {
  host.innerHTML = '';
  const speedMode = el('select', { id: 'speedMode' });
  const checks = [
    { id: 'showSpeed', label: '显示速度 HUD' },
    { id: 'showKeys', label: '显示按键面板' },
    { id: 'showFps', label: '显示 FPS' },
  ] as const;
  const inputs: Record<'showSpeed' | 'showKeys' | 'showFps', HTMLInputElement> = {} as never;

  if (skin === 'debug') {
    host.appendChild(el('div', { class: 'acc-section-title' }, 'HUD 与按键显示'));
    const grid = el('div', { class: 'ctrl-grid' });
    grid.append(el('label', { for: 'speedMode' }, '速度模式'), speedMode);
    for (const item of checks) {
      const input = el('input', { type: 'checkbox', id: item.id });
      input.checked = true;
      const row = el('div', { class: 'ctrl-checkbox-row ctrl-full' });
      row.append(input, el('label', { for: item.id }, item.label));
      grid.appendChild(row);
      inputs[item.id] = input;
    }
    host.appendChild(grid);
  } else {
    host.appendChild(el('h4', undefined, 'HUD 与按键显示'));
    const card = el('div', { class: 'card-group' });
    const modeRow = el('div', { class: 'row' });
    modeRow.append(el('label', { for: 'speedMode' }, '速度模式'), speedMode);
    card.appendChild(modeRow);
    for (const item of checks) {
      const input = el('input', { type: 'checkbox', id: item.id });
      input.checked = true;
      const row = el('div', { class: 'row' });
      row.append(el('label', { for: item.id }, item.label), input);
      card.appendChild(row);
      inputs[item.id] = input;
    }
    host.appendChild(card);
  }

  const sync = (): void => {
    const state = ctx.getState();
    speedMode.value = state.speedMode;
    inputs.showSpeed.checked = state.showSpeed;
    inputs.showKeys.checked = state.showKeys;
    inputs.showFps.checked = state.showFps;
  };

  return { sync };
}

function mountKeybindsPanel(host: HTMLElement, skin: PanelSkin): FeaturePanelHandle {
  host.innerHTML = '';
  const hint = el('div', { id: 'keyRecHint', class: 'key-rec-hint' });
  const list = el('div', { id: 'keyList', class: 'key-list' });
  const resetBtn = el('button', { type: 'button', id: 'keyReset' });

  if (skin === 'debug') {
    resetBtn.textContent = '恢复默认键位';
    host.appendChild(el('div', { class: 'acc-section-title' }, '键位绑定'));
    const btnRow = el('div', { class: 'btn-row' });
    btnRow.appendChild(resetBtn);
    host.append(hint, list, btnRow);
  } else {
    resetBtn.textContent = '恢复默认';
    host.appendChild(el('h4', undefined, '键位绑定'));
    const card = el('div', { class: 'card-group' });
    const row = el('div', { class: 'row' });
    row.append(el('label', undefined, '键位重置'), resetBtn);
    card.append(hint, list, row);
    host.appendChild(card);
  }

  return { sync: () => {} };
}

/** 共享面板组件注册表：新增功能模块在此登记后，两端通过槽位自动注入。 */
export const FEATURE_PANEL_REGISTRY: { [K in FeaturePanelId]: FeaturePanelSpec<K> } = {
  look: { id: 'look', title: '鼠标与转向', mount: mountLookPanel },
  noclip: { id: 'noclip', title: '穿墙飞行', mount: mountNoclipPanel },
  savepoint: { id: 'savepoint', title: '练习存点', mount: mountSavepointPanel },
  practiceHud: { id: 'practiceHud', title: 'HUD 与按键显示', mount: mountPracticeHudPanel },
  keybinds: { id: 'keybinds', title: '键位绑定', mount: mountKeybindsPanel },
  crosshair: { id: 'crosshair', title: '准星', mount: mountCrosshairPanel },
  optimize: { id: 'optimize', title: '性能优化', mount: mountOptimizePanel },
};

const PANEL_ORDER: readonly FeaturePanelId[] = [
  'look',
  'noclip',
  'savepoint',
  'practiceHud',
  'keybinds',
  'crosshair',
  'optimize',
];

export interface MountFeaturePanelsOptions {
  app: PanelSkin;
  /** 槽位扫描根节点，默认 document。 */
  root?: ParentNode;
  contexts: FeaturePanelContextMap;
  /** 仅挂载指定子集；缺省按槽位与 context 自动匹配。 */
  ids?: readonly FeaturePanelId[];
}

export interface MountedFeaturePanels {
  readonly mountedIds: readonly FeaturePanelId[];
  sync(): void;
  dispose(): void;
}

/** 按 `[data-feature-slot="<id>"]` 自动发现槽位并注入已注册的共享功能面板。 */
export function mountFeaturePanels(options: MountFeaturePanelsOptions): MountedFeaturePanels {
  const root = options.root ?? document;
  const targets = options.ids ?? PANEL_ORDER;
  const handles: FeaturePanelHandle[] = [];
  const mountedIds: FeaturePanelId[] = [];

  for (const id of targets) {
    const slot = root.querySelector<HTMLElement>(`[data-feature-slot="${id}"]`);
    const ctx = options.contexts[id];
    if (!slot || !ctx) continue;
    const spec = FEATURE_PANEL_REGISTRY[id] as FeaturePanelSpec;
    handles.push(spec.mount(slot, options.app, ctx as never));
    mountedIds.push(id);
  }

  return {
    mountedIds,
    sync(): void {
      for (const h of handles) h.sync();
    },
    dispose(): void {
      for (const h of handles) h.dispose?.();
    },
  };
}
