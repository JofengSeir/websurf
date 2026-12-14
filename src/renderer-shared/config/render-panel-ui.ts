/** 渲染面板的通用 DOM 构建器：把 `render-panel-spec.ts` 的规格表渲染成各端自己的面板结构。 */
import {
  RENDER_PANEL_GROUPS,
  panelItemsFor,
  renderItemsFor,
  PRODUCT_RENDER,
  type RenderId,
  type RenderPanelApp,
  type RenderPanelGroup,
  type RenderPanelItem,
} from './render-panel-spec.js';
import {
  applyRenderDebugSwitches,
  applyRenderPrefs,
  defaultRenderPrefs,
  prefsPathPatch,
  readPrefsPath,
  readRenderPrefs,
  writeRenderPrefs,
  type RenderPrefs,
} from './render-prefs.js';

/** 单项当前值（slider/number = 数值；toggle = 布尔；select/text = 字符串）。 */
export type RenderPanelValue = number | boolean | string;

export interface RenderPanelApi {
  app: RenderPanelApp;
  /** 观察宿主没有手写项，debug 在这里可操作完整规格。 */
  inspectViewer?: boolean;
  simulate?: 'game' | 'viewer';
  /** 读当前值（未落档项从 globalThis / 运行时读取）。 */
  read(item: RenderPanelItem): RenderPanelValue;
  /** 写值：调用方负责落档或写 globalThis。 */
  write(item: RenderPanelItem, value: RenderPanelValue): void;
  /** 恢复该项默认值。 */
  reset(item: RenderPanelItem): void;
  /** 写完之后要不要提示「需重新加载地图 / 刷新页面」（由调用方按 apply 决定）。 */
  afterWrite?(item: RenderPanelItem): void;
  /** 点击「全部恢复默认」后的额外回调（如同步端点手写控件）。 */
  onResetAll?(limited?: 'game' | 'viewer'): void;
  ids?: readonly RenderId[];
  hideResetAll?: boolean;
  hideGroupTitles?: boolean;
  /** 当前是否已载入地图（三端各自的「当前地图名非空」）。给了就在面板顶部渲染一行状态：没载图时明说「以下改动会在下次加载地图后生效」，而不是让用户改了没反应还以为坏了（面板通路要交代清楚）。 */
  hasMap?(): boolean;
  /** 可选：只渲染指定的分组（如 debug 端拆成日常画面与 A/B 排查两个宿主）。 */
  groups?: readonly RenderPanelGroup[];
  /** 可选：隐藏逐项的生效提示小字（用于分组顶部已有统一提示时）。 */
  hideItemNotes?: boolean;
}

/** `grid` = 行元素直接挂进宿主栅格（debug）；`row` = 每行一个容器（game / viewer）。 */
interface RenderPanelSkin {
  variant: 'grid' | 'row';
  /** row 变体的行容器类名。 */
  rowClass: string;
  /** checkbox 行的类名（debug 的 `.ctrl-checkbox-row` / viewer 的 `.field.field-check`）。 */
  checkRowClass: string;
  /** checkbox 行用 `<label>` 还是 `<div>` 作容器（viewer 是 label，点哪都能勾）。 */
  checkRowTag: 'div' | 'label';
  /** checkbox 行里控件是否在标注之前。 */
  checkInputFirst: boolean;
  /** 标注元素标签（viewer 用 `span.field-label`；debug/game 用裸 `<label>`）。 */
  labelTag: 'label' | 'span';
  labelClass: string;
  /** true = 生成 `.rp-label` 标注格（含复位按钮）；false = 裸标注，复位按钮挂行尾（viewer）。 */
  wrapLabel: boolean;
  resetClass: string;
  resetText: string;
  /** 读数单元：外层类名（debug/game 的 `.val`）与数字输入类名。 */
  valueCellClass: string;
  numberClass: string;
  rangeClass: string;
  selectClass: string;
  textClass: string;
  unitClass: string;
  /** grid 变体的「跨整行」类名。 */
  fullClass: string;
  groupTag: 'div' | 'h4';
  groupClass: string;
  /** row 变体给分组包一层（viewer 的 `.sec` > `.sec-body`）。 */
  groupWrapClass: string;
  groupBodyClass: string;
  noteClass: string;
  /** 提示条是否放在行容器内部（game 的 `.row` 是栅格，放行内跨整行才对齐；viewer 的 `.field` 是 flex，放外面）。 */
  noteInRow: boolean;
}

const SKINS: Record<RenderPanelApp, RenderPanelSkin> = {
  // debug：扁平栅格（宿主 div 自带 .ctrl-grid），标注格 + 复位按钮占第 1 列
  debug: {
    variant: 'grid',
    rowClass: '',
    checkRowClass: 'ctrl-checkbox-row ctrl-full',
    checkRowTag: 'div',
    checkInputFirst: true,
    labelTag: 'label',
    labelClass: '',
    wrapLabel: true,
    resetClass: 'rp-reset',
    resetText: '默认',
    valueCellClass: 'val',
    numberClass: 'param-num',
    rangeClass: '',
    selectClass: '',
    textClass: 'rp-text',
    unitClass: 'rp-unit',
    fullClass: 'ctrl-full',
    groupTag: 'div',
    groupClass: 'acc-section-title ctrl-full',
    groupWrapClass: '',
    groupBodyClass: '',
    noteClass: 'rp-note ctrl-full',
    noteInRow: false,
  },
  // game：每行一个 .row（168/1fr/88），标注格 + 复位按钮占第 1 列
  game: {
    variant: 'row',
    rowClass: 'row rp-row',
    checkRowClass: 'row rp-row',
    checkRowTag: 'div',
    checkInputFirst: false,
    labelTag: 'label',
    labelClass: '',
    wrapLabel: true,
    resetClass: 'rp-reset',
    resetText: '默认',
    valueCellClass: 'val',
    numberClass: '',
    rangeClass: '',
    selectClass: '',
    textClass: 'rp-text',
    unitClass: 'unit',
    fullClass: '',
    groupTag: 'h4',
    groupClass: '',
    groupWrapClass: '',
    groupBodyClass: '',
    noteClass: 'rp-note',
    noteInRow: true,
  },
  // viewer：.sec > .sec-title + .sec-body，行是 .field（flex），复位按钮用本页 .btn.small 停在行尾
  viewer: {
    variant: 'row',
    rowClass: 'field rp-field',
    checkRowClass: 'field field-check rp-field',
    checkRowTag: 'label',
    checkInputFirst: true,
    labelTag: 'span',
    labelClass: 'field-label',
    wrapLabel: false,
    resetClass: 'btn small rp-reset',
    resetText: '默认',
    valueCellClass: '',
    numberClass: 'field-input field-num',
    rangeClass: 'field-range',
    selectClass: 'field-select',
    textClass: 'field-input',
    unitClass: 'rp-unit',
    fullClass: '',
    groupTag: 'div',
    groupClass: 'sec-title',
    groupWrapClass: 'sec',
    groupBodyClass: 'sec-body',
    noteClass: 'note note-info',
    noteInRow: false,
  },
};

/** 行内控件的 id（`rp-<item.id>`；数字输入是 `rp-<item.id>-num`）。 */
export const renderPanelControlId = (item: RenderPanelItem): string => 'rp-' + item.id;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** 垂直 FOV（度）按画布宽高比换算为水平 FOV（度）。 */
export function vFovToHFov(vFovDeg: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  const clampedV = Math.min(179, Math.max(1, Number.isFinite(vFovDeg) ? vFovDeg : 73.74));
  return 2 * Math.atan(Math.tan((clampedV * DEG_TO_RAD) / 2) * safeAspect) * RAD_TO_DEG;
}

/** 水平 FOV（度）按画布宽高比换算为垂直 FOV（度）。 */
export function hFovToVFov(hFovDeg: number, aspect: number): number {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  const clampedH = Math.min(179, Math.max(1, Number.isFinite(hFovDeg) ? hFovDeg : 90));
  return 2 * Math.atan(Math.tan((clampedH * DEG_TO_RAD) / 2) / safeAspect) * RAD_TO_DEG;
}

/** 将宽高比格式化为简洁标签（常见比例直接显示 16:9 / 4:3 / 21:9 等）。 */
export function formatAspectRatio(aspect: number): string {
  if (!Number.isFinite(aspect) || aspect <= 0) return '16:9';
  const common: ReadonlyArray<readonly [number, string]> = [
    [16 / 9, '16:9'],
    [16 / 10, '16:10'],
    [4 / 3, '4:3'],
    [21 / 9, '21:9'],
    [32 / 9, '32:9'],
    [3 / 2, '3:2'],
    [5 / 4, '5:4'],
    [1, '1:1'],
  ];
  for (const [ratio, label] of common) {
    if (Math.abs(aspect - ratio) < 0.02) return label;
  }
  return `${aspect.toFixed(2)}:1`;
}

function currentViewportAspect(): number {
  if (typeof document !== 'undefined') {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas#preview, canvas#game');
    if (canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0) {
      return canvas.clientWidth / canvas.clientHeight;
    }
  }
  if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
    return window.innerWidth / window.innerHeight;
  }
  return 16 / 9;
}

/** 两步确认按钮（免原生 confirm）：首次点击进入 3.5 秒确认态，再次点击执行并短暂反馈。 */
export function bindTwoStepReset(
  btn: HTMLButtonElement | null,
  opts: { idleText: string; confirmText?: string; doneText?: string; onConfirm: () => void },
): void {
  if (!btn) return;
  const confirmText = opts.confirmText ?? '确认重置?';
  const doneText = opts.doneText ?? '已重置 ✓';
  let armed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let doneTimer: ReturnType<typeof setTimeout> | null = null;
  const disarm = () => {
    armed = false;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    btn.classList.remove('confirming');
    if (!btn.classList.contains('done')) btn.textContent = opts.idleText;
  };
  btn.textContent = opts.idleText;
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!armed) {
      if (doneTimer !== null) { clearTimeout(doneTimer); doneTimer = null; }
      btn.classList.remove('done');
      armed = true;
      btn.classList.add('confirming');
      btn.textContent = confirmText;
      timer = setTimeout(disarm, 3500);
      return;
    }
    disarm();
    opts.onConfirm();
    btn.classList.add('done');
    btn.textContent = doneText;
    doneTimer = setTimeout(() => {
      doneTimer = null;
      btn.classList.remove('done');
      btn.textContent = opts.idleText;
    }, 1400);
  });
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (ev) => {
      if (armed && ev.target !== btn && !btn.contains(ev.target as Node)) disarm();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', disarm);
  }
}

const noteTextOf = (item: RenderPanelItem): string =>
  item.note ?? (item.apply === 'reload' ? '需刷新页面生效' : '需重新加载地图生效');

const needsNote = (item: RenderPanelItem): boolean => Boolean(item.note) || item.apply !== 'live';

function makeNote(item: RenderPanelItem, skin: RenderPanelSkin): HTMLElement {
  const note = document.createElement('div');
  note.className = skin.noteClass;
  note.textContent = noteTextOf(item);
  return note;
}

function makeReset(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = skin.resetClass;
  btn.textContent = skin.resetText;
  btn.title = '恢复该项默认值';
  btn.addEventListener('click', (ev) => {
    // 标注格里的按钮可能落在 <label> 的点击范围内（viewer 的 checkbox 行就是 label 容器），别把点击顺带给控件
    ev.preventDefault();
    ev.stopPropagation();
    api.reset(item);
    api.afterWrite?.(item);
    onChange();
  });
  return btn;
}

/** 输入过程中只判合法（不改值、不夹取、不回写文本）——输入 "6" 想打 64 时不许当场被夹成下限。 */
function markValidity(num: HTMLInputElement, item: RenderPanelItem): void {
  const raw = num.value.trim();
  const v = Number(raw);
  const bad = raw === '' || !Number.isFinite(v) || (item.min !== undefined && v < item.min) || (item.max !== undefined && v > item.max);
  num.classList.toggle('rp-invalid', bad);
}

/** 按 `step` 对齐：步进 1 的项提交 66.7 必须落到 67（否则滑块与数字框会不一致）。小数位取 step 的位数，避免 0.1 步进出现 66.70000000000001。 */
export function snapToStep(v: number, step: number | undefined, min: number | undefined): number {
  if (!Number.isFinite(step) || (step ?? 0) <= 0) return v;
  const base = min ?? 0;
  const snapped = Math.round((v - base) / (step as number)) * (step as number) + base;
  const decimals = Math.min(6, (String(step).split('.')[1] ?? '').length);
  return Number(snapped.toFixed(decimals));
}

/** 提交（失焦 / 回车）：夹到 [min,max] → 按 step 对齐 → 回写控件 → 应用。 回写只在本框没有焦点时做（否则会把用户的光标顶回开头，表现为「打了个 . 就变成 |66」）。 */
function commitNumber(num: HTMLInputElement, item: RenderPanelItem, api: RenderPanelApi, onChange: () => void): void {
  const v = Number(num.value);
  if (!Number.isFinite(v)) { onChange(); return; }
  const min = item.min ?? v;
  const max = item.max ?? v;
  const clamped = snapToStep(Math.min(max, Math.max(min, v)), item.step, min);
  if (document.activeElement !== num) num.value = String(clamped);
  num.classList.remove('rp-invalid');
  api.write(item, clamped);
  api.afterWrite?.(item);
  onChange();
}

function makeNumber(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLElement {
  const num = document.createElement('input');
  num.type = 'number';
  num.id = renderPanelControlId(item) + '-num';
  num.className = skin.numberClass;
  num.min = String(item.min ?? 0);
  num.max = String(item.max ?? 1);
  num.step = String(item.step ?? 0.01);
  num.addEventListener('input', () => markValidity(num, item));
  const unit = item.unit;
  if (!skin.valueCellClass && unit) {
    // viewer 没有 .val 包裹层：数字输入直接是 flex 子项，单位跟在它后面
    num.addEventListener('change', () => commitNumber(num, item, api, onChange));
    const wrap = document.createElement('span');
    wrap.className = 'rp-value';
    wrap.append(num);
    const u = document.createElement('span');
    u.className = skin.unitClass;
    u.textContent = unit;
    wrap.append(u);
    return wrap;
  }
  num.addEventListener('change', () => commitNumber(num, item, api, onChange));
  return num;
}

/** 读数单元：debug/game 是 `.val > input`（+ 单位），viewer 是裸的 `.field-input.field-num`（+ 单位）。 */
function makeValueCell(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLElement {
  const num = makeNumber(item, skin, api, onChange);
  if (num.classList.contains('rp-value')) return num;
  const cell = document.createElement('div');
  cell.className = skin.valueCellClass;
  cell.append(num);
  if (item.unit) {
    const u = document.createElement('span');
    u.className = skin.unitClass;
    u.textContent = item.unit;
    cell.append(u);
  }
  return cell;
}

/** 行内主控件（滑块 / 下拉 / 文本框；数值框由 makeValueCell 单独出）。 */
function makeControl(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLElement {
  const id = renderPanelControlId(item);
  if (item.kind === 'select') {
    const select = document.createElement('select');
    select.id = id;
    select.className = skin.selectClass;
    for (const o of item.options ?? []) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      select.append(opt);
    }
    select.addEventListener('change', () => {
      api.write(item, select.value);
      api.afterWrite?.(item);
      onChange();
    });
    return select;
  }
  if (item.kind === 'tags') {
    // 标签式输入：存储口径不变（仍是逗号分隔字符串，面板 prefs 与
    // 实现读的都是它），只是界面从「一个纯文本框」换成「胶囊 + 输入框」—— 回车或逗号成一枚，
    // 点胶囊上的 × 删一枚。多名字时不必在一行里数逗号。
    const wrap = document.createElement('div');
    wrap.className = 'rp-tags';
    const input = document.createElement('input');
    input.type = 'text';
    // id 必须留在 input 上：`syncRenderPanel` 是按 id 找控件回写值的（见该函数）
    input.id = id;
    input.className = skin.textClass;
    input.title = '回车或逗号分隔；点标签上的 × 移除';
    const names = (): string[] => input.value.split(',').map((s) => s.trim()).filter(Boolean);
    const paint = (): void => {
      for (const chip of [...wrap.querySelectorAll('.rp-tag')]) chip.remove();
      for (const nm of names()) {
        const chip = document.createElement('span');
        chip.className = 'rp-tag';
        chip.textContent = nm;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'rp-tag-x';
        x.textContent = '×';
        x.title = '移除 ' + nm;
        x.addEventListener('click', () => {
          input.value = names().filter((other) => other !== nm).join(',');
          commit();
        });
        chip.append(x);
        wrap.append(chip);
      }
      wrap.append(input);
    };
    const commit = (): void => {
      const uniq = [...new Set(names())];
      const joined = uniq.join(',');
      if (joined !== input.value) input.value = joined;
      api.write(item, joined);
      api.afterWrite?.(item);
      paint();
      onChange();
    };
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ',') {
        ev.preventDefault();
        commit();
      }
    });
    // 同步循环回写 input.value 之后要重画胶囊（「全部恢复默认」/ 外部写入都跟上）
    (input as HTMLInputElement & { __rpTags?: () => void }).__rpTags = paint;
    paint();
    return wrap;
  }
  if (item.kind === 'text') {
    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.className = skin.textClass;
    input.addEventListener('change', () => {
      api.write(item, input.value);
      api.afterWrite?.(item);
      onChange();
    });
    return input;
  }
  const range = document.createElement('input');
  range.type = 'range';
  range.id = id;
  range.className = skin.rangeClass;
  range.min = String(item.min ?? 0);
  range.max = String(item.max ?? 1);
  range.step = String(item.step ?? 0.01);
  range.addEventListener('input', () => {
    const v = Number(range.value);
    if (!Number.isFinite(v)) return;
    api.write(item, v);
    api.afterWrite?.(item);
    onChange();
  });
  return range;
}

/** 标注格：debug/game 是 `.rp-label`（标注 + 复位按钮同格），viewer 是裸 `span.field-label`（复位挂行尾）。 */
function makeLabel(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLElement {
  const id = renderPanelControlId(item);
  const label = document.createElement(skin.labelTag === 'span' ? 'span' : 'label');
  if (skin.labelClass) label.className = skin.labelClass;
  if (label instanceof HTMLLabelElement) label.htmlFor = id;
  label.textContent = item.label;
  label.title = item.title;
  if (!skin.wrapLabel) return label;
  const cell = document.createElement('div');
  cell.className = 'rp-label';
  cell.append(label, makeReset(item, skin, api, onChange));
  return cell;
}

function buildToggleRow(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLElement {
  const id = renderPanelControlId(item);
  const row = document.createElement(skin.checkRowTag);
  row.className = skin.checkRowClass;
  row.title = item.title;
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.id = id;
  box.addEventListener('change', () => {
    api.write(item, box.checked);
    api.afterWrite?.(item);
    onChange();
  });
  // 两端既有复选框行都是 input 在前：debug `.ctrl-checkbox-row`（html:703）、viewer `.field.field-check`（dom.ts:125）
  const label = document.createElement(skin.labelTag === 'span' ? 'span' : 'label');
  if (skin.labelClass) label.className = skin.labelClass;
  if (label instanceof HTMLLabelElement) label.htmlFor = id;
  label.textContent = item.label;
  // 顺序按各端原生行来（game 必须「标注在前」：它的 checkbox 被钉在第 3 列，input 在前会把标注挤到下一行）
  if (skin.checkInputFirst) {
    row.append(box, label);
  } else if (skin.wrapLabel) {
    const cell = document.createElement('div');
    cell.className = 'rp-label';
    cell.append(label, makeReset(item, skin, api, onChange));
    row.append(cell, box);
    return row;
  } else {
    row.append(label, box);
  }
  // 每个可改项都要有独立复位（默认按钮设置不全）
  if (skin.wrapLabel) {
    const cell = document.createElement('span');
    cell.className = 'rp-toggle-reset';
    cell.append(makeReset(item, skin, api, onChange));
    row.append(cell);
  } else {
    row.append(makeReset(item, skin, api, onChange));
  }
  return row;
}

function groupsFor(api: RenderPanelApi): readonly RenderPanelGroup[] {
  const items = itemsFor(api);
  return RENDER_PANEL_GROUPS.filter((g) => items.some((i) => i.group === g));
}

function itemsFor(api: RenderPanelApi): readonly RenderPanelItem[] {
  let all = api.inspectViewer ? renderItemsFor('debug') : panelItemsFor(api.app);
  if (api.groups) {
    const allow = new Set(api.groups);
    all = all.filter((i) => allow.has(i.group));
  }
  if (api.ids) {
    const allow = new Set<string>(api.ids);
    all = all.filter((i) => allow.has(i.id));
  }
  return all;
}

function buildItem(item: RenderPanelItem, skin: RenderPanelSkin, api: RenderPanelApi, onChange: () => void): HTMLElement[] {
  const showNote = !api.hideItemNotes && needsNote(item);
  if (item.kind === 'toggle') {
    const row = buildToggleRow(item, skin, api, onChange);
    if (!showNote) return [row];
    const note = makeNote(item, skin);
    if (skin.noteInRow) {
      row.append(note);
      return [row];
    }
    return [row, note];
  }

  if (item.id === 'fov') {
    const control = makeControl(item, skin, api, onChange);
    const aspectPill = document.createElement(skin.variant === 'row' && skin.wrapLabel ? 'div' : 'span');
    aspectPill.className = 'rp-fov-aspect';
    aspectPill.id = 'rp-fov-aspect';
    aspectPill.title = '当前画布宽高比（水平与垂直 FOV 按此比例实时联动）';
    aspectPill.textContent = formatAspectRatio(currentViewportAspect());

    const linkRow = document.createElement('div');
    linkRow.className = skin.variant === 'grid' ? 'rp-fov-link ctrl-full' : 'rp-fov-link';

    const makeFovBox = (axisText: string, inputId: string) => {
      const box = document.createElement('label');
      box.className = 'rp-fov-box';
      const axis = document.createElement('span');
      axis.className = 'rp-fov-axis';
      axis.textContent = axisText;
      const input = document.createElement('input');
      input.type = 'number';
      input.id = inputId;
      input.className = skin.numberClass;
      input.step = String(item.step ?? 0.01);
      const unit = document.createElement('span');
      unit.className = skin.unitClass;
      unit.textContent = item.unit ?? '°';
      box.append(axis, input, unit);
      return { box, input };
    };

    const { box: hBox, input: hInput } = makeFovBox('水平', renderPanelControlId(item) + '-hfov');
    hInput.title = '水平视野角 (hFOV)：修改后按当前画布比例联动缩放垂直视野';

    const chain = document.createElement('span');
    chain.className = 'rp-fov-chain';
    chain.title = '水平与垂直视野按当前画布比例联动锁定，修改任一项即可整体缩放且画面不拉伸';
    chain.setAttribute('aria-hidden', 'true');
    chain.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';

    const { box: vBox, input: vInput } = makeFovBox('垂直', renderPanelControlId(item) + '-num');
    vInput.min = String(item.min ?? 20);
    vInput.max = String(item.max ?? 150);
    vInput.title = '垂直视野角 (vFOV)：修改后按当前画布比例联动缩放水平视野';

    vInput.addEventListener('input', () => markValidity(vInput, item));
    vInput.addEventListener('change', () => commitNumber(vInput, item, api, onChange));

    hInput.addEventListener('input', () => {
      const raw = hInput.value.trim();
      const h = Number(raw);
      const aspect = currentViewportAspect();
      const minH = vFovToHFov(item.min ?? 20, aspect);
      const maxH = Math.min(178, vFovToHFov(item.max ?? 150, aspect));
      const bad = raw === '' || !Number.isFinite(h) || h < minH - 0.05 || h > maxH + 0.05;
      hInput.classList.toggle('rp-invalid', bad);
    });
    hInput.addEventListener('change', () => {
      const h = Number(hInput.value);
      if (!Number.isFinite(h)) { onChange(); return; }
      const aspect = currentViewportAspect();
      const vRaw = hFovToVFov(h, aspect);
      const min = item.min ?? 20;
      const max = item.max ?? 150;
      const clamped = snapToStep(Math.min(max, Math.max(min, vRaw)), item.step, min);
      hInput.classList.remove('rp-invalid');
      api.write(item, clamped);
      api.afterWrite?.(item);
      onChange();
    });

    linkRow.append(hBox, chain, vBox);

    if (skin.variant === 'grid') {
      const out: HTMLElement[] = [makeLabel(item, skin, api, onChange), control, aspectPill, linkRow];
      if (showNote) out.push(makeNote(item, skin));
      return out;
    }
    const row = document.createElement('div');
    row.className = skin.rowClass + ' rp-fov-row';
    row.append(makeLabel(item, skin, api, onChange), control, aspectPill);
    if (!skin.wrapLabel) {
      row.append(makeReset(item, skin, api, onChange));
      const out: HTMLElement[] = [row, linkRow];
      if (showNote) out.push(makeNote(item, skin));
      return out;
    }
    row.append(linkRow);
    if (showNote && skin.noteInRow) row.append(makeNote(item, skin));
    return [row];
  }

  const control = makeControl(item, skin, api, onChange);
  const hasValue = item.kind === 'slider';
  if (skin.variant === 'grid') {
    // debug：label 格 / 控件 / 读数 都是宿主 .ctrl-grid 的直接子元素（与既有行完全同构）
    const out = [makeLabel(item, skin, api, onChange), control];
    if (hasValue) out.push(makeValueCell(item, skin, api, onChange));
    if (showNote) out.push(makeNote(item, skin));
    return out;
  }
  const row = document.createElement('div');
  row.className = skin.rowClass;
  row.append(makeLabel(item, skin, api, onChange), control);
  if (hasValue) row.append(makeValueCell(item, skin, api, onChange));
  if (!skin.wrapLabel) row.append(makeReset(item, skin, api, onChange));
  if (showNote && skin.noteInRow) row.append(makeNote(item, skin));
  return showNote && !skin.noteInRow ? [row, makeNote(item, skin)] : [row];
}

/** 用当前值回写所有控件显示（构建后与外部改动后都可调）。 */
export function syncRenderPanel(host: HTMLElement, api: RenderPanelApi): void {
  for (const item of itemsFor(api)) {
    const v = api.read(item);
    const id = CSS.escape(renderPanelControlId(item));
    const el = host.querySelector<HTMLInputElement | HTMLSelectElement>('#' + id);
    const num = host.querySelector<HTMLInputElement>('#' + CSS.escape(renderPanelControlId(item) + '-num'));
    // 正在输入的控件不回写：任何同步都不许动用户的光标（输入小数时光标被顶回开头）
    const focused = document.activeElement;
    if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = v === true;
    else if (el instanceof HTMLSelectElement) { if (el !== focused) el.value = String(v); }
    else if (el instanceof HTMLInputElement) {
      if (el !== focused) el.value = String(v);
      // tags 控件的胶囊跟着重画：否则「全部恢复默认」之后旧胶囊还挂着
      (el as HTMLInputElement & { __rpTags?: () => void }).__rpTags?.();
    }
    if (num && num !== focused) num.value = String(v);
    if (item.id === 'fov') {
      const aspect = currentViewportAspect();
      const aspectEl = host.querySelector<HTMLElement>('#rp-fov-aspect');
      if (aspectEl) aspectEl.textContent = formatAspectRatio(aspect);
      const hfov = host.querySelector<HTMLInputElement>('#' + CSS.escape(renderPanelControlId(item) + '-hfov'));
      if (hfov && hfov !== focused) hfov.value = String(Number(vFovToHFov(Number(v), aspect).toFixed(2)));
    }
  }
}

/** 构建面板：按 `panelGroupsFor(app)` 逐组、按该端 skin 的结构生成 DOM 挂到 `host` 下。每次控件变动都会先写值、再回写显示（数值输入与滑块同步）。 */
export function buildRenderPanel(host: HTMLElement, api: RenderPanelApi): { sync: () => void; resetAll: () => void } {
  host.textContent = '';
  const skin = SKINS[api.app];
  // 顶部状态行（只有调用方给了 hasMap 才渲染；载图后由调用方再调 sync 刷新）
  const state = api.hasMap ? document.createElement('div') : null;
  if (state) {
    state.className = 'rp-mapstate';
    host.append(state);
  }
  const sync = () => {
    syncRenderPanel(host, api);
    if (state) state.textContent = api.hasMap?.() ? '' : '当前未载入地图 —— 以下改动会在下次加载地图后生效';
  };
  for (const group of groupsFor(api)) {
    const items = itemsFor(api).filter((i) => i.group === group);
    if (!items.length) continue;
    const title = document.createElement(skin.groupTag);
    if (skin.groupClass) title.className = skin.groupClass;
    title.textContent = group;
    let body: HTMLElement = host;
    if (skin.groupWrapClass) {
      const sec = document.createElement('div');
      sec.className = skin.groupWrapClass;
      body = document.createElement('div');
      body.className = skin.groupBodyClass;
      sec.append(title, body);
      host.append(sec);
    } else if (!api.hideGroupTitles) {
      host.append(title);
    }
    const visible = (item: RenderPanelItem) => !api.simulate || PRODUCT_RENDER[api.simulate].some(id => id === item.id);
    if (!items.some(visible)) (skin.groupWrapClass ? body.parentElement! : title).classList.add('diagnostic-only');
    for (const item of items) {
      const nodes = buildItem(item, skin, api, sync);
      for (const node of nodes) {
        node.dataset.renderId = item.id;
        if (!visible(item)) node.classList.add('diagnostic-only');
      }
      body.append(...nodes);
    }
  }
  // 面板级复位：本面板所有项一次性回到默认（tab 内也要有一个全局重置）
  const resetAll = () => {
    const limited = api.simulate && document.body.classList.contains('product-view');
    for (const item of itemsFor(api)) {
      if (!limited || PRODUCT_RENDER[api.simulate!].some(id => id === item.id)) api.reset(item);
    }
    api.onResetAll?.(limited ? api.simulate : undefined);
    sync();
  };
  if (!api.hideResetAll) {
    const all = document.createElement('button');
    all.type = 'button';
    all.className = 'rp-reset-all';
    all.textContent = '全部恢复默认';
    all.title = '把本面板所有项恢复为默认值';
    all.addEventListener('click', resetAll);
    host.append(all);
  }
  const prevCleanup = (host as HTMLElement & { __rpResizeCleanup?: () => void }).__rpResizeCleanup;
  prevCleanup?.();
  if (host.querySelector('#rp-fov-hfov') && typeof window !== 'undefined') {
    const onResize = () => sync();
    let ro: ResizeObserver | null = null;
    const canvas = typeof document !== 'undefined' ? document.querySelector<HTMLCanvasElement>('canvas#preview, canvas#game') : null;
    if (canvas && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(canvas);
    }
    window.addEventListener('resize', onResize);
    (host as HTMLElement & { __rpResizeCleanup?: () => void }).__rpResizeCleanup = () => {
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }
  sync();
  return { sync, resetAll };
}

export interface CreateRenderPanelApiOptions {
  app: RenderPanelApp;
  hasMap?: () => boolean;
  groups?: readonly RenderPanelGroup[];
  hideItemNotes?: boolean;
  /** 是否同时支持读写 globalThis 排查开关及 applyRenderDebugSwitches（debug 端开启）。 */
  allowGlobalSwitches?: boolean;
  /** 写入或复位 pref 后的端侧即时同步钩子（如同步 worker / FOV / 剔除距离 / 光照模式 / 画质）。 */
  onPrefApplied?: (item: RenderPanelItem, value: RenderPanelValue, prefs: RenderPrefs) => void;
  /** 当 item.apply === 'rebuild' 时触发的地图重建回调。 */
  onScheduleRebuild?: () => void;
  onResetAll?: (limited?: 'game' | 'viewer') => void;
  ids?: readonly RenderId[];
  hideResetAll?: boolean;
  hideGroupTitles?: boolean;
}

/** 三端统一的 RenderPanelApi 工厂：收敛原本在 debug / game / viewer 各自重复的 read / write / reset / afterWrite（含 applyRenderPrefs 与 rebuild 提示）。 */
export function createRenderPanelApi(opts: CreateRenderPanelApiOptions): RenderPanelApi {
  const allowGlobal = opts.allowGlobalSwitches === true;
  const applyAndSync = (item: RenderPanelItem, value: RenderPanelValue): void => {
    if (!item.pref) return;
    const next = writeRenderPrefs(prefsPathPatch(item.pref, value));
    applyRenderPrefs(next);
    if (allowGlobal) applyRenderDebugSwitches(next.debug);
    opts.onPrefApplied?.(item, value, next);
  };
  return {
    app: opts.app,
    hasMap: opts.hasMap,
    groups: opts.groups,
    hideItemNotes: opts.hideItemNotes,
    onResetAll: opts.onResetAll,
    ids: opts.ids,
    hideResetAll: opts.hideResetAll,
    hideGroupTitles: opts.hideGroupTitles,
    read(item) {
      if (allowGlobal && item.global) {
        return Boolean((globalThis as Record<string, unknown>)[item.global]);
      }
      return item.pref ? readPrefsPath(readRenderPrefs(), item.pref) : 0;
    },
    write(item, value) {
      if (allowGlobal && item.global) {
        (globalThis as Record<string, unknown>)[item.global] = value;
        return;
      }
      applyAndSync(item, value);
    },
    reset(item) {
      if (allowGlobal && item.global) {
        (globalThis as Record<string, unknown>)[item.global] = false;
        return;
      }
      if (!item.pref) return;
      const def = readPrefsPath(defaultRenderPrefs(), item.pref);
      applyAndSync(item, def);
    },
    afterWrite(item) {
      if (item.apply !== 'live') {
        console.info(
          '[render-panel] ' + item.label + '：' + (item.apply === 'reload' ? '刷新页面后生效' : '重新加载地图后生效'),
        );
      }
      if (item.apply === 'rebuild') opts.onScheduleRebuild?.();
    },
  };
}
