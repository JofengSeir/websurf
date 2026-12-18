/**
 * 录像比对的 3D 徽章悬停卡：鼠标（指针锁定时为画面中心）靠近 A / B 模型头顶徽章时，
 * 按最近徽章显示该轨当前速度与相对另一轨的逐帧差值。
 *
 * 格式化逻辑保持纯函数，便于单测；DOM 部分只负责把同样的读数摆在徽章上方，
 * 卡片 pointer-events: none 不拦截 3D 画布的指针事件。
 */
import type { CompareAlignMode, CompareFrame } from './metrics.js';
import { formatFixed, formatValuePair, NOT_AVAILABLE_TEXT, roundTo } from './format.js';

export type CompareHoverSide = 'A' | 'B';
export type CompareHoverTone = 'ok' | 'err' | 'muted' | 'neutral';

export interface CompareKeyDef {
  readonly mask: number;
  readonly label: string;
  readonly wide?: boolean;
}

/** 8 键位定义（与回放遥测 `.tm-keys` 同一 Source `IN_*` 位掩码）。 */
export const COMPARE_KEY_DEFS: readonly CompareKeyDef[] = [
  { mask: 1 << 25, label: 'Q' },
  { mask: 1 << 3, label: 'W' },
  { mask: 1 << 26, label: 'E' },
  { mask: 1 << 9, label: 'A' },
  { mask: 1 << 4, label: 'S' },
  { mask: 1 << 10, label: 'D' },
  { mask: 1 << 2, label: '蹲' },
  { mask: 1 << 1, label: '跳', wide: true },
];

export function formatButtonsText(buttons: number | null): string {
  if (buttons === null) return NOT_AVAILABLE_TEXT;
  const pressed: string[] = [];
  for (const k of COMPARE_KEY_DEFS) {
    if ((buttons & k.mask) !== 0) pressed.push(k.label);
  }
  return pressed.length > 0 ? pressed.join(' · ') : '无按键';
}

export interface CompareHoverRow {
  key: 'speed' | 'time' | 'height' | 'keys';
  label: string;
  value: string;
  tone: CompareHoverTone;
}

export interface CompareHoverModel {
  side: CompareHoverSide;
  other: CompareHoverSide;
  alignLabel: string;
  /** 当前悬停轨自己的水平速度（XY）读数，作为主读数。 */
  currentHorizSpeed: string;
  /** 当前悬停轨自己的 3D 综合速度读数。 */
  currentSpeed: string;
  buttons: number | null;
  rows: CompareHoverRow[];
  note: string | null;
}

const ALIGN_LABELS: Record<CompareAlignMode, string> = {
  spatial: '同处对照',
  time: '同时起跑',
};

/** 按轨道色亮度挑深/浅墨色，和 3D 徽章的高对比字母保持一致。 */
export function inkFor(hexColor: string): string {
  const value = Number.parseInt(hexColor.slice(1), 16);
  if (!Number.isFinite(value)) return '#ffffff';
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#101012' : '#ffffff';
}

/**
 * 计算悬停徽章侧相对另一轨的逐帧差值。CompareFrame 的带符号字段均为 B − A，
 * 悬停 A 时逐项取反，保证“快 / 慢”“多 / 少”的主语始终是当前悬停模型。
 */
export function formatCompareHover(
  side: CompareHoverSide,
  frame: CompareFrame,
  alignMode: CompareAlignMode,
  spatialTrusted: boolean,
): CompareHoverModel {
  const sign = side === 'B' ? 1 : -1;
  const rows: CompareHoverRow[] = [];
  const horiz = side === 'A' ? frame.horizSpeedA : frame.horizSpeedB;
  const currentHorizSpeed = Number.isFinite(horiz) ? formatFixed(horiz, 0) + ' u/s' : NOT_AVAILABLE_TEXT;
  const current = side === 'A' ? frame.speedA : frame.speedB;
  const currentSpeed = Number.isFinite(current) ? formatFixed(current, 0) + ' u/s' : NOT_AVAILABLE_TEXT;

  const speed = formatValuePair(frame.horizSpeedA, frame.horizSpeedB, 0);
  if (!speed.available) {
    rows.push({ key: 'speed', label: '速度差', value: '—', tone: 'muted' });
  } else {
    const delta = sign * speed.deltaValue;
    if (delta > 0) rows.push({ key: 'speed', label: '速度差', value: '快 ' + formatFixed(delta, 0) + ' u/s', tone: 'ok' });
    else if (delta < 0) rows.push({ key: 'speed', label: '速度差', value: '慢 ' + formatFixed(-delta, 0) + ' u/s', tone: 'err' });
    else rows.push({ key: 'speed', label: '速度差', value: '持平', tone: 'neutral' });
  }

  if (alignMode === 'time') {
    // 时间对齐取的是同一相对时刻，两侧时间差只是采样残差，不能写成谁快谁慢。
    rows.push({ key: 'time', label: '用时差', value: '同时起跑', tone: 'neutral' });
  } else {
    const time = formatValuePair(frame.relTimeA, frame.relTimeA + frame.deltaTime, 2);
    if (!time.available) {
      rows.push({ key: 'time', label: '用时差', value: '—', tone: 'muted' });
    } else {
      const delta = sign * time.deltaValue;
      if (delta > 0) rows.push({ key: 'time', label: '用时差', value: '慢 ' + formatFixed(delta, 2) + ' s', tone: 'err' });
      else if (delta < 0) rows.push({ key: 'time', label: '用时差', value: '快 ' + formatFixed(-delta, 2) + ' s', tone: 'ok' });
      else rows.push({ key: 'time', label: '用时差', value: '同时', tone: 'neutral' });
    }
  }

  if (spatialTrusted) {
    if (Number.isFinite(frame.deltaUp)) {
      const delta = roundTo(sign * frame.deltaUp, 0);
      if (delta > 0) rows.push({ key: 'height', label: '高度差', value: '高 ' + formatFixed(delta, 0) + ' u', tone: 'neutral' });
      else if (delta < 0) rows.push({ key: 'height', label: '高度差', value: '低 ' + formatFixed(-delta, 0) + ' u', tone: 'neutral' });
      else rows.push({ key: 'height', label: '高度差', value: '同高', tone: 'neutral' });
    } else {
      rows.push({ key: 'height', label: '高度差', value: NOT_AVAILABLE_TEXT, tone: 'muted' });
    }
  }

  const buttons = side === 'A' ? frame.buttonsA : frame.buttonsB;
  if (frame.buttonsA !== null || frame.buttonsB !== null) {
    rows.push({
      key: 'keys',
      label: '按键',
      value: formatButtonsText(buttons),
      tone: buttons !== null && buttons !== 0 ? 'neutral' : 'muted',
    });
  }

  const notes: string[] = [];
  if (alignMode === 'time') notes.push('按同时起跑对齐 · 不比较同点先后');
  if (!spatialTrusted) notes.push('地图不可信 · 仅显示速度与用时差');

  return {
    side,
    other: side === 'A' ? 'B' : 'A',
    alignLabel: ALIGN_LABELS[alignMode],
    currentHorizSpeed,
    currentSpeed,
    buttons,
    rows,
    note: notes.length > 0 ? notes.join(' · ') : null,
  };
}

export interface CompareHoverAnchor {
  label: CompareHoverSide;
  x: number;
  y: number;
  radius: number;
}

export interface CompareHoverBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 悬浮卡 DOM。固定宽度、pointer-events: none，挂在 body 上覆盖于 3D 画布之上；
 * 显示位置在徽章圆顶正上方，越过画布上缘时翻到徽章下方。
 */
export class CompareHoverCard {
  private root: HTMLElement | null = null;
  private badgeEl: HTMLElement | null = null;
  private relativeEl: HTMLElement | null = null;
  private alignEl: HTMLElement | null = null;
  private currentSpeedEl: HTMLElement | null = null;
  private totalSpeedEl: HTMLElement | null = null;
  private readonly rowEls = new Map<CompareHoverRow['key'], { label: HTMLElement; value: HTMLElement }>();
  private noteEl: HTMLElement | null = null;
  private key = '';
  private width = 0;
  private height = 0;

  constructor(private readonly doc: Document = document) {}

  private ensure(): HTMLElement {
    if (this.root) return this.root;
    const root = this.doc.createElement('div');
    root.className = 'cmp-hover-card hidden';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-hidden', 'true');

    const head = this.doc.createElement('div');
    head.className = 'cmp-hover-head';
    this.badgeEl = this.doc.createElement('span');
    this.badgeEl.className = 'cmp-hover-badge';
    this.relativeEl = this.doc.createElement('span');
    this.relativeEl.className = 'cmp-hover-rel';
    this.alignEl = this.doc.createElement('span');
    this.alignEl.className = 'cmp-hover-align';
    head.append(this.badgeEl, this.relativeEl, this.alignEl);
    root.appendChild(head);

    const primary = this.doc.createElement('div');
    primary.className = 'cmp-hover-primary';
    const primaryLabel = this.doc.createElement('span');
    primaryLabel.className = 'cmp-hover-k';
    primaryLabel.textContent = '水平速度';
    this.currentSpeedEl = this.doc.createElement('span');
    this.currentSpeedEl.className = 'cmp-hover-primary-v';
    this.currentSpeedEl.textContent = NOT_AVAILABLE_TEXT;
    primary.append(primaryLabel, this.currentSpeedEl);
    root.appendChild(primary);

    const totalRow = this.doc.createElement('div');
    totalRow.className = 'cmp-hover-row';
    totalRow.dataset.row = 'total-speed';
    const totalK = this.doc.createElement('span');
    totalK.className = 'cmp-hover-k';
    totalK.textContent = '综合速度';
    const totalV = this.doc.createElement('span');
    totalV.className = 'cmp-hover-v';
    totalV.textContent = NOT_AVAILABLE_TEXT;
    totalRow.append(totalK, totalV);
    root.appendChild(totalRow);
    this.totalSpeedEl = totalV;

    for (const key of ['speed', 'time', 'height', 'keys'] as const) {
      const row = this.doc.createElement('div');
      row.className = 'cmp-hover-row';
      row.dataset.row = key;
      const k = this.doc.createElement('span');
      k.className = 'cmp-hover-k';
      const v = this.doc.createElement('span');
      v.className = 'cmp-hover-v';
      v.textContent = '—';
      row.append(k, v);
      root.appendChild(row);
      this.rowEls.set(key, { label: k, value: v });
    }

    this.noteEl = this.doc.createElement('div');
    this.noteEl.className = 'cmp-hover-note hidden';
    root.appendChild(this.noteEl);

    this.doc.body.appendChild(root);
    this.root = root;
    return root;
  }

  private setText(el: HTMLElement | null, text: string): void {
    if (el && el.textContent !== text) el.textContent = text;
  }

  show(model: CompareHoverModel, anchor: CompareHoverAnchor, bounds: CompareHoverBounds, color: string): void {
    const root = this.ensure();
    const key = model.side + '|' + model.alignLabel + '|' + (model.note ?? '') + '|' + model.rows.length;
    const structureChanged = key !== this.key;

    root.classList.remove('hidden');
    root.setAttribute('aria-hidden', 'false');
    if (this.badgeEl) {
      this.setText(this.badgeEl, model.side);
      this.badgeEl.style.background = color;
      this.badgeEl.style.color = inkFor(color);
    }
    this.setText(this.relativeEl, model.side + ' 相对 ' + model.other);
    this.setText(this.alignEl, model.alignLabel);
    this.setText(this.currentSpeedEl, model.currentHorizSpeed);
    this.setText(this.totalSpeedEl, model.currentSpeed);
    root.style.borderLeftColor = color;

    for (const [key, nodes] of this.rowEls) {
      const row = model.rows.find((r) => r.key === key);
      if (!row) {
        nodes.label.parentElement?.classList.add('hidden');
        continue;
      }
      nodes.label.parentElement?.classList.remove('hidden');
      this.setText(nodes.label, row.label);
      this.setText(nodes.value, row.value);
      const className = 'cmp-hover-v' + (row.tone === 'ok' ? ' is-ok' : row.tone === 'err' ? ' is-err' : row.tone === 'muted' ? ' is-muted' : '');
      if (nodes.value.className !== className) nodes.value.className = className;
    }
    if (this.noteEl) {
      if (model.note) {
        this.noteEl.classList.remove('hidden');
        this.setText(this.noteEl, model.note);
      } else {
        this.noteEl.classList.add('hidden');
        this.setText(this.noteEl, '');
      }
    }

    if (structureChanged) {
      const rect = root.getBoundingClientRect();
      this.width = rect.width;
      this.height = rect.height;
      this.key = key;
    }

    const margin = 6;
    const left = Math.max(
      bounds.left + margin,
      Math.min(anchor.x - this.width / 2, bounds.right - margin - this.width),
    );
    let top = anchor.y - anchor.radius - margin - this.height;
    let below = false;
    if (top < bounds.top + margin) {
      below = true;
      top = anchor.y + anchor.radius + margin;
    }
    if (below && top + this.height > bounds.bottom - margin) {
      top = Math.max(bounds.top + margin, bounds.bottom - margin - this.height);
    }
    root.classList.toggle('is-below', below);
    root.style.left = Math.round(left) + 'px';
    root.style.top = Math.round(top) + 'px';
  }

  hide(): void {
    if (!this.root) return;
    this.root.classList.add('hidden');
    this.root.setAttribute('aria-hidden', 'true');
    this.key = '';
  }
}
