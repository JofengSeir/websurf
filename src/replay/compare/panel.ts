/**
 * 双轨记录比对面板（右侧 `VW-03` 比对页签）：顶部固定 A/B 槽位与对齐方式，下方滚动展示分析读数。
 *
 * 槽位完全独立于「记录」页：支持直接导入 `.replay` / `.rec`、从「记录」页已载入轨道拷贝、
 * 互换 A↔B、单独显隐/改色/清空，以及一键将相机飞到当前帧附近。
 */
import type { Pose } from '../support/pose.js';
import type { Track } from '../types.js';
import {
  type CompareAlignMode,
  type ReplayMapInfo,
} from './metrics.js';
import {
  formatDurationPair,
  formatFixed,
  formatMapName,
  formatSignedFixed,
  formatValuePair,
  NOT_AVAILABLE_TEXT,
  roundTo,
} from './format.js';
import {
  COMPARE_KEY_DEFS,
  CompareHoverCard,
  formatCompareHover,
  inkFor,
  type CompareHoverBounds,
  type CompareHoverSide,
} from './hover.js';
import {
  chooseSpatialConnectorColor,
  pickCompareTarget,
} from './visuals.js';
import {
  DEFAULT_COMPARE_COLOR_A,
  DEFAULT_COMPARE_COLOR_B,
  type CompareSession,
  type CompareSide,
} from './session.js';

export interface ComparePanelCallbacks {
  onImportSlotFile: (side: CompareSide, file: File) => Promise<void>;
  getReplayTracks: () => readonly Track[];
  onFocusCamera: (pose: Pose) => void;
}

const ALIGN_MODES: readonly { mode: CompareAlignMode; label: string; title: string }[] = [
  { mode: 'time', label: '同时起跑', title: '按各自起跑后的相同秒数配对（Ghost 竞速视角，不比较同点先后）。' },
  { mode: 'spatial', label: '同处对照', title: '以 A 当前位置为基准，在 B 的路线里按顺序找 3D 距离最近的一帧配对（需同图）。' },
];

const TIME_BASIS_NOTE = '比对时间统一用主时钟秒（0 = 起跑帧，prerun 为负）。';

function toHexColor(color: number): string {
  return '#' + (color & 0xffffff).toString(16).padStart(6, '0');
}

interface PairItem {
  key: 'A' | 'B';
  color: string;
  value: string;
  unit?: string;
}

interface NowReadoutRefs {
  horizSpeed: Record<CompareHoverSide, HTMLElement>;
  totalSpeed: Record<CompareHoverSide, HTMLElement>;
  rows: Record<'speed' | 'time' | 'height', {
    row: HTMLElement;
    values: Record<CompareHoverSide, HTMLElement>;
  }>;
  keysRow: HTMLElement;
  keysGrid: Record<CompareHoverSide, HTMLElement>;
  keys: Record<CompareHoverSide, Array<{ mask: number; el: HTMLElement }>>;
}

export class ComparePanel {
  private hoverCanvas: HTMLCanvasElement | null = null;
  private hoverCard: CompareHoverCard | null = null;
  private hoverX = 0;
  private hoverY = 0;
  private hoverPointerOn = false;
  private pointerLocked = false;
  private pinnedLabel: CompareHoverSide | null = null;
  private nowReadoutEl: NowReadoutRefs | null = null;
  private copySelects: HTMLSelectElement[] = [];
  private alignFoldOpen = false;

  constructor(
    private readonly pane: HTMLElement,
    private readonly session: CompareSession,
    private readonly callbacks: ComparePanelCallbacks,
    hoverCanvas?: HTMLCanvasElement,
  ) {
    this.session.subscribe(() => {
      if (!this.session.isActive) {
        this.pinnedLabel = null;
        this.hideHover();
      }
      this.render();
    });
    this.render();
    if (hoverCanvas) this.attachHover(hoverCanvas);
  }

  private attachHover(canvas: HTMLCanvasElement): void {
    this.hoverCanvas = canvas;
    this.hoverCard = new CompareHoverCard();
    canvas.addEventListener('pointermove', (e) => {
      if (e.buttons !== 0) {
        this.hoverPointerOn = false;
        return;
      }
      this.hoverX = e.clientX;
      this.hoverY = e.clientY;
      this.hoverPointerOn = true;
    });
    canvas.addEventListener('pointerleave', () => {
      this.hoverPointerOn = false;
      canvas.style.cursor = '';
      if (!this.pinnedLabel) this.hideHover();
    });
  }

  /**
   * 尝试处理画布点击：命中 A/B 徽章时固定或取消固定数据卡并返回 true（拦截锁定）；
   * 点空白处时清除已固定卡片并返回 false（交还 FlyCam 锁定鼠标）。
   */
  tryHandleCanvasClick(clientX: number, clientY: number): boolean {
    const canvas = this.hoverCanvas;
    if (!canvas) return false;
    this.hoverX = clientX;
    this.hoverY = clientY;
    this.hoverPointerOn = true;
    const cmp = this.session.currentComparison;
    const f = this.session.currentFrame;
    if (!this.session.isActive || !cmp || !f) return false;

    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const bounds = this.safeHoverBounds(rect);
    const anchors = this.session.visuals.targetAnchors(canvas, rect).filter((a) => (
      a.x >= bounds.left && a.x <= bounds.right && a.y >= bounds.top && a.y <= bounds.bottom
    ));
    const hit = pickCompareTarget(anchors, clientX, clientY);
    if (hit) {
      this.pinnedLabel = this.pinnedLabel === hit.label ? null : hit.label;
      if (this.pinnedLabel === null) this.hideHover();
      else this.refreshHover();
      return true;
    }
    if (this.pinnedLabel !== null) {
      this.pinnedLabel = null;
      this.hideHover();
    }
    return false;
  }

  private safeHoverBounds(rect: DOMRect): CompareHoverBounds {
    let left = rect.left;
    let top = rect.top;
    let right = rect.right;
    let bottom = rect.bottom;
    const sidebar = document.getElementById('sidebar');
    if (sidebar && !sidebar.classList.contains('hidden')) {
      const r = sidebar.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) right = Math.min(right, r.left);
    }
    const dock = document.getElementById('dock');
    if (dock) {
      const r = dock.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) bottom = Math.min(bottom, r.top);
    }
    const topbar = document.getElementById('topbar');
    if (topbar) {
      const r = topbar.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) top = Math.max(top, r.bottom);
    }
    const margin = 6;
    left += margin;
    top += margin;
    right -= margin;
    bottom -= margin;
    if (right - left < 120) {
      right = rect.right - margin;
      left = rect.left + margin;
    }
    if (bottom - top < 120) {
      bottom = rect.bottom - margin;
      top = rect.top + margin;
    }
    return { left, top, right, bottom };
  }

  private hideHover(): void {
    this.hoverCard?.hide();
  }

  setPointerLocked(on: boolean): void {
    this.pointerLocked = on;
    if (this.hoverCanvas && on) this.hoverCanvas.style.cursor = '';
    if (!on && this.pinnedLabel === null) this.hideHover();
  }

  /** 记录页轨道列表变化时刷新「从记录选」下拉项，不改动当前比对槽位。 */
  refreshReplaySources(): void {
    const tracks = this.callbacks.getReplayTracks();
    for (const sel of this.copySelects) {
      const side = sel.dataset.side as CompareSide | undefined;
      if (!side) continue;
      this.populateCopySelect(sel, tracks);
    }
  }

  refreshHover(): void {
    const card = this.hoverCard;
    const canvas = this.hoverCanvas;
    if (!card || !canvas) return;
    const cmp = this.session.currentComparison;
    const f = this.session.currentFrame;
    const locked = this.pointerLocked || document.pointerLockElement === canvas;
    const crosshair = document.getElementById('compareCrosshair');
    if (!this.session.isActive || !cmp || !f || !canvas.isConnected) {
      canvas.style.cursor = '';
      crosshair?.classList.remove('show', 'hit');
      card.hide();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      canvas.style.cursor = '';
      crosshair?.classList.remove('show', 'hit');
      card.hide();
      return;
    }
    const bounds = this.safeHoverBounds(rect);
    const anchors = this.session.visuals.targetAnchors(canvas, rect).filter((a) => (
      a.x >= bounds.left && a.x <= bounds.right && a.y >= bounds.top && a.y <= bounds.bottom
    ));

    let hoveredAnchor = null;
    if (locked || this.hoverPointerOn) {
      const px = locked ? rect.left + rect.width / 2 : this.hoverX;
      const py = locked ? rect.top + rect.height / 2 : this.hoverY;
      hoveredAnchor = pickCompareTarget(anchors, px, py);
    }
    canvas.style.cursor = !locked && hoveredAnchor ? 'pointer' : '';

    const picked = !locked && this.pinnedLabel
      ? (anchors.find((a) => a.label === this.pinnedLabel) ?? null)
      : hoveredAnchor;

    if (crosshair) {
      crosshair.classList.toggle('show', locked);
      crosshair.classList.toggle('hit', locked && picked !== null);
    }

    if (!picked) {
      card.hide();
      return;
    }
    const slot = this.session.getSlot(picked.label);
    const color = toHexColor(slot?.color ?? (picked.label === 'A' ? DEFAULT_COMPARE_COLOR_A : DEFAULT_COMPARE_COLOR_B));
    const model = formatCompareHover(picked.label, f, cmp.alignMode, this.session.isSpatialTrusted);
    card.show(model, picked, bounds, color);
  }

  private render(): void {
    this.pane.replaceChildren();
    this.nowReadoutEl = null;
    this.copySelects = [];

    const sticky = document.createElement('div');
    sticky.className = 'cmp-sticky-head';
    const scroll = document.createElement('div');
    scroll.className = 'cmp-scroll-body';

    const slotA = this.session.getSlot('A');
    const slotB = this.session.getSlot('B');
    const colorA = toHexColor(slotA?.color ?? DEFAULT_COMPARE_COLOR_A);
    const colorB = toHexColor(slotB?.color ?? DEFAULT_COMPARE_COLOR_B);
    const mapInfo = this.session.mapInfo;
    const trusted = this.session.isSpatialTrusted;

    // 1. 顶部固定区：A/B 独立槽位 + 互换/飞往按钮 + 对齐方式 + 地图可信度门控
    const mapBanner = mapInfo ? this.buildMapBanner(mapInfo, trusted) : null;
    const pickSec = this.makeSec('比较设置', mapBanner?.chip);

    const slotsWrap = document.createElement('div');
    slotsWrap.className = 'cmp-slots';
    slotsWrap.append(
      this.buildSlotRow('A', slotA, colorA),
      this.buildSlotRow('B', slotB, colorB),
    );
    pickSec.body.appendChild(slotsWrap);

    const actionRow = document.createElement('div');
    actionRow.className = 'cmp-action-row';
    const swapBtn = document.createElement('button');
    swapBtn.type = 'button';
    swapBtn.className = 'btn small cmp-swap-btn';
    swapBtn.append(
      document.createTextNode('互换 '),
      this.makeMiniBadge('A', colorA),
      document.createTextNode('↔'),
      this.makeMiniBadge('B', colorB),
    );
    swapBtn.disabled = !slotA && !slotB;
    swapBtn.title = '对调基准轨 A 与对比轨 B';
    swapBtn.onclick = () => this.session.swapSlots();

    const focusBtn = document.createElement('button');
    focusBtn.type = 'button';
    focusBtn.className = 'btn small';
    focusBtn.textContent = '飞到当前帧';
    focusBtn.disabled = !this.session.currentFrame;
    focusBtn.title = '将自由观察相机定位到当前帧 A/B 模型附近';
    focusBtn.onclick = () => {
      const pose = this.session.focusPose();
      if (pose) this.callbacks.onFocusCamera(pose);
    };
    actionRow.append(swapBtn, focusBtn);
    pickSec.body.appendChild(actionRow);

    const cmp = this.session.currentComparison;
    const effectiveMode: CompareAlignMode = cmp?.alignMode
      ?? (this.session.currentAlignMode === 'spatial' && !trusted ? 'time' : this.session.currentAlignMode);
    if (mapBanner?.extra) pickSec.body.appendChild(mapBanner.extra);

    sticky.appendChild(pickSec.root);

    // 2. 下方滚动区：空态引导或比对指标
    if (!slotA || !slotB) {
      const sec = this.makeSec('双轨比对');
      sec.body.appendChild(this.makeNote(
        'note-info',
        '请为上方 A / B 槽位导入 .replay / .rec 记录（点击「选文件」、从「记录」页已有轨道拷贝，或直接把文件拖进窗口）。',
      ));
      scroll.appendChild(sec.root);
      this.pane.append(sticky, scroll);
      return;
    }

    if (!cmp) {
      const sec = this.makeSec('逐帧比对');
      sec.body.appendChild(this.makeNote('note-warn', '至少一条记录的有效帧不足，无法计算逐帧比对。'));
      scroll.appendChild(sec.root);
      this.pane.append(sticky, scroll);
      return;
    }

    // 2.1 全程对比
    const sumSec = this.makeSec('全程对比');
    const pair = formatDurationPair(cmp.summaryA.duration, cmp.summaryB.duration, 2);
    const verdict = document.createElement('div');
    const verdictTone = pair.verdict === 'slower' ? ' is-err' : pair.verdict === 'faster' ? ' is-ok' : '';
    verdict.className = 'cmp-verdict' + verdictTone;
    const vMain = document.createElement('span');
    vMain.className = 'cmp-verdict-main';
    const shortVerdict = pair.verdict === 'slower'
      ? `慢 ${formatFixed(pair.deltaSec, 2)} s`
      : pair.verdict === 'faster'
        ? `快 ${formatFixed(-pair.deltaSec, 2)} s`
        : pair.verdict === 'even'
          ? '总耗时持平'
          : pair.verdictText;
    if (pair.verdict === 'slower' || pair.verdict === 'faster') {
      vMain.append(this.makeMiniBadge('B', colorB), document.createTextNode(shortVerdict));
    } else {
      vMain.textContent = shortVerdict;
    }
    const vSub = document.createElement('span');
    vSub.className = 'cmp-verdict-sub';
    vSub.appendChild(this.makePair([
      { key: 'A', color: colorA, value: pair.aText, unit: 's' },
      { key: 'B', color: colorB, value: pair.bText, unit: 's' },
    ], '·'));
    verdict.append(vMain, vSub);
    sumSec.body.appendChild(verdict);

    const avgSpd = formatValuePair(cmp.summaryA.avgHorizSpeed, cmp.summaryB.avgHorizSpeed, 0);
    const avgSpdPair = this.makePair([
      { key: 'A', color: colorA, value: avgSpd.aText, unit: 'u/s' },
      { key: 'B', color: colorB, value: avgSpd.bText, unit: 'u/s' },
    ], '/', true);
    let speedDelta: string | HTMLElement = NOT_AVAILABLE_TEXT;
    let speedTone = '';
    if (avgSpd.available) {
      if (avgSpd.deltaValue > 0) {
        speedDelta = this.makeBadgeText('B', colorB, '快 ' + avgSpd.deltaAbsText + ' u/s');
        speedTone = 'is-ok';
      } else if (avgSpd.deltaValue < 0) {
        speedDelta = this.makeBadgeText('B', colorB, '慢 ' + avgSpd.deltaAbsText + ' u/s');
        speedTone = 'is-err';
      } else {
        speedDelta = '持平';
      }
    }
    const metrics = document.createElement('div');
    metrics.className = 'cmp-metrics';
    metrics.appendChild(this.makeMetric(
      '平均水平速度',
      avgSpdPair,
      speedDelta,
      speedTone,
      '正式跑段水平速度（XY）均值；脚注差值为 B − A。',
    ));
    if (trusted) {
      metrics.appendChild(this.makeMetric(
        '路线偏差',
        '平均 ' + formatFixed(cmp.avgDist3d, 0) + ' u',
        '峰值 ' + formatFixed(cmp.maxDist3d, 0) + ' u',
        '',
        '按当前对齐方式测得的 A/B 3D 间距均值与峰值。',
      ));

      const biasRounded = roundTo(cmp.avgSignedUp, 0);
      const biasMain = biasRounded > 8
        ? this.makeBadgeText('B', colorB, '偏高 +' + formatFixed(biasRounded, 0) + ' u')
        : biasRounded < -8
          ? this.makeBadgeText('B', colorB, '偏低 ' + formatFixed(Math.abs(biasRounded), 0) + ' u')
          : '同高';
      const biasFoot = biasRounded > 8 ? '高线倾向' : biasRounded < -8 ? '压低倾向' : '高低接近';
      metrics.appendChild(this.makeMetric(
        '平均高度偏置',
        biasMain,
        biasFoot,
        '',
        '带符号平均高度差（B − A），衡量整体走高线还是压低紧线。',
      ));

      const climbPair = formatValuePair(cmp.summaryA.climbPct, cmp.summaryB.climbPct, 0);
      const divePair = formatValuePair(cmp.summaryA.divePct, cmp.summaryB.divePct, 0);
      const climbVal = document.createElement('span');
      const climbPrefix = document.createElement('span');
      climbPrefix.className = 'cmp-unit';
      climbPrefix.textContent = '拉 ';
      climbVal.append(climbPrefix, this.makePair([
        { key: 'A', color: colorA, value: climbPair.aText, unit: '%' },
        { key: 'B', color: colorB, value: climbPair.bText, unit: '%' },
      ], '/', true));
      const diveFoot = document.createElement('span');
      const divePrefix = document.createElement('span');
      divePrefix.className = 'cmp-unit';
      divePrefix.textContent = '俯 ';
      diveFoot.append(divePrefix, this.makePair([
        { key: 'A', color: colorA, value: divePair.aText, unit: '%' },
        { key: 'B', color: colorB, value: divePair.bText, unit: '%' },
      ], '/', true));
      metrics.appendChild(this.makeMetric(
        '拉升 / 俯冲占比',
        climbVal,
        diveFoot,
        '',
        '垂直速度 vy > +30 u/s 计为拉升，vy < −30 u/s 计为俯冲，其余为平飞/顶点。',
      ));
    } else {
      const peakPair = formatValuePair(cmp.summaryA.peakHorizSpeed, cmp.summaryB.peakHorizSpeed, 0);
      let peakDelta: string | HTMLElement = NOT_AVAILABLE_TEXT;
      let peakTone = '';
      if (peakPair.available) {
        if (peakPair.deltaValue > 0) { peakDelta = this.makeBadgeText('B', colorB, '高 ' + peakPair.deltaAbsText + ' u/s'); peakTone = 'is-ok'; }
        else if (peakPair.deltaValue < 0) { peakDelta = this.makeBadgeText('B', colorB, '低 ' + peakPair.deltaAbsText + ' u/s'); peakTone = 'is-err'; }
        else peakDelta = '持平';
      }
      metrics.appendChild(this.makeMetric(
        '峰值水平速度',
        this.makePair([
          { key: 'A', color: colorA, value: peakPair.aText, unit: 'u/s' },
          { key: 'B', color: colorB, value: peakPair.bText, unit: 'u/s' },
        ], '/', true),
        peakDelta,
        peakTone,
        '正式跑段内的最高水平速度（XY）。',
      ));
    }
    sumSec.body.appendChild(metrics);
    scroll.appendChild(sumSec.root);

    // 2.2 当前帧
    const nowSec = this.makeSec('当前帧');
    const alignLabel = ALIGN_MODES.find((item) => item.mode === cmp.alignMode)?.label ?? '对齐';
    const nowTable = document.createElement('div');
    nowTable.className = 'cmp-now-table';
    nowTable.tabIndex = 0;
    nowTable.setAttribute('role', 'table');
    nowTable.setAttribute('aria-label', '当前帧 A/B 对比读数');
    const headRow = document.createElement('div');
    headRow.className = 'cmp-now-table-row cmp-now-table-head';
    headRow.setAttribute('role', 'row');
    const corner = document.createElement('span');
    corner.className = 'cmp-now-label cmp-now-corner';
    corner.setAttribute('role', 'columnheader');
    corner.textContent = alignLabel;
    headRow.appendChild(corner);
    for (const side of ['A', 'B'] as const) {
      const col = document.createElement('span');
      col.className = 'cmp-now-col';
      col.setAttribute('role', 'columnheader');
      const badge = document.createElement('span');
      badge.className = 'cmp-now-badge';
      badge.textContent = side;
      badge.setAttribute('aria-hidden', 'true');
      const sideColor = side === 'A' ? colorA : colorB;
      badge.style.background = sideColor;
      badge.style.color = inkFor(sideColor);
      col.append(badge, document.createTextNode(side === 'A' ? ' 基准' : ' 对比'));
      headRow.appendChild(col);
    }
    nowTable.appendChild(headRow);

    const makeNowRow = (
      labelText: string,
      rowKey: string,
      cellClass: string,
    ): { row: HTMLElement; values: Record<CompareHoverSide, HTMLElement> } => {
      const row = document.createElement('div');
      row.className = 'cmp-now-table-row';
      row.dataset.row = rowKey;
      row.setAttribute('role', 'row');
      const label = document.createElement('span');
      label.className = 'cmp-now-label';
      label.setAttribute('role', 'rowheader');
      label.textContent = labelText;
      row.appendChild(label);
      const values = {} as Record<CompareHoverSide, HTMLElement>;
      for (const side of ['A', 'B'] as const) {
        const cell = document.createElement('span');
        cell.className = 'cmp-now-cell' + (cellClass ? ' ' + cellClass : '');
        cell.setAttribute('role', 'cell');
        cell.textContent = NOT_AVAILABLE_TEXT;
        row.appendChild(cell);
        values[side] = cell;
      }
      nowTable.appendChild(row);
      return { row, values };
    };

    const horizSpeedValues = makeNowRow('水平速度', 'horiz-speed', 'is-speed').values;
    const totalSpeedValues = makeNowRow('综合速度', 'total-speed', '').values;
    const rows = {} as NowReadoutRefs['rows'];
    const rowLabels: Record<'speed' | 'time' | 'height', string> = {
      speed: '速度差',
      time: '用时差',
      height: '高度差',
    };
    for (const key of ['speed', 'time', 'height'] as const) {
      rows[key] = makeNowRow(rowLabels[key], key, '');
    }
    const keysRowRef = makeNowRow('按键', 'keys', 'is-keys');
    const keysGrid = {} as Record<CompareHoverSide, HTMLElement>;
    const keys = {} as Record<CompareHoverSide, Array<{ mask: number; el: HTMLElement }>>;
    for (const side of ['A', 'B'] as const) {
      const cell = keysRowRef.values[side];
      cell.textContent = '';
      const grid = document.createElement('div');
      grid.className = 'cmp-keys-grid';
      const list: Array<{ mask: number; el: HTMLElement }> = [];
      for (const def of COMPARE_KEY_DEFS) {
        const cap = document.createElement('span');
        cap.className = 'cmp-key' + (def.wide ? ' is-jump' : '');
        cap.textContent = def.label;
        grid.appendChild(cap);
        list.push({ mask: def.mask, el: cap });
      }
      cell.appendChild(grid);
      keysGrid[side] = grid;
      keys[side] = list;
    }
    nowSec.body.appendChild(nowTable);
    this.nowReadoutEl = { horizSpeed: horizSpeedValues, totalSpeed: totalSpeedValues, rows, keysRow: keysRowRef.row, keysGrid, keys };
    scroll.appendChild(nowSec.root);

    // 2.3 关键差异时刻
    const momSec = this.makeSec('关键差异时刻');
    const moments = trusted ? cmp.keyMoments : cmp.keyMoments.filter((m) => m.kind === 'speed');
    momSec.body.appendChild(this.makeHint(
      trusted
        ? '点击跳转对应帧（按主时钟秒）。'
        : '点击跳转对应帧；地图不可信，仅显示速度类关键点。',
    ));
    if (moments.length === 0) {
      momSec.body.appendChild(this.makeNote(
        'note-info',
        trusted
          ? '两条轨迹全程很接近，未检测到显著差异点。'
          : '未检测到显著速度差异点（地图不可信时只显示速度类关键点）。',
      ));
    } else {
      for (const m of moments.slice(0, 2)) momSec.body.appendChild(this.makeMomentButton(m, colorA, colorB));
      if (moments.length > 2) {
        const moreFold = document.createElement('details');
        moreFold.className = 'fold cmp-more-moments';
        const moreSum = document.createElement('summary');
        moreSum.className = 'fold-title';
        const moreName = document.createElement('span');
        moreName.className = 'fold-name';
        moreName.textContent = '其余 ' + (moments.length - 2) + ' 个差异时刻';
        moreSum.appendChild(moreName);
        const moreBody = document.createElement('div');
        moreBody.className = 'fold-body';
        for (const m of moments.slice(2)) moreBody.appendChild(this.makeMomentButton(m, colorA, colorB));
        moreFold.append(moreSum, moreBody);
        momSec.body.appendChild(moreFold);
      }
    }
    scroll.appendChild(momSec.root);

    // 2.4 对齐方式抽屉（默认折叠，标题右侧显示当前生效模式）
    const alignFold = document.createElement('details');
    alignFold.className = 'fold cmp-align-fold';
    alignFold.open = this.alignFoldOpen;
    alignFold.ontoggle = () => { this.alignFoldOpen = alignFold.open; };
    const alignSum = document.createElement('summary');
    alignSum.className = 'fold-title';
    const alignName = document.createElement('span');
    alignName.className = 'fold-name';
    alignName.textContent = '对齐方式';
    const alignBadge = document.createElement('span');
    alignBadge.className = 'cmp-fold-badge';
    alignBadge.textContent = alignLabel;
    alignSum.append(alignName, alignBadge);
    const alignBody = document.createElement('div');
    alignBody.className = 'fold-body';

    const alignRow = document.createElement('div');
    alignRow.className = 'cmp-seg-row';
    for (const item of ALIGN_MODES) {
      const wrap = document.createElement('span');
      wrap.className = 'cmp-seg-wrap';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small cmp-seg-btn' + (effectiveMode === item.mode ? ' active' : '');
      btn.textContent = item.label;
      const disabled = item.mode === 'spatial' && mapInfo !== null && !trusted;
      btn.disabled = disabled;
      wrap.title = disabled
        ? '「同处对照」不可用：' + this.mapGateText(mapInfo) + '。已改用「同时起跑」。'
        : item.title;
      btn.onclick = () => this.session.setAlignMode(item.mode);
      wrap.appendChild(btn);
      alignRow.appendChild(wrap);
    }
    const explain = document.createElement('div');
    explain.className = 'cmp-align-explain';
    const p1 = document.createElement('div');
    const b1 = document.createElement('strong');
    b1.textContent = '同时起跑（默认）';
    p1.append(b1, document.createTextNode('：按起跑后相同秒数配对（A 第 10s 对 B 第 10s）。类似 Ghost 竞速，看同时发枪后谁领跑、何时被拉开身位（不比较同点先后）。'));
    const p2 = document.createElement('div');
    const b2 = document.createElement('strong');
    b2.textContent = '同处对照（同图可用）';
    p2.append(b2, document.createTextNode('：以 A 当前位置为基准，在 B 路线里按顺序找 3D 最近帧配对。用来对比经过同一个坡道/弯道时谁更早到达、进出坡速度与走线偏差（最近点近似匹配）。'));
    explain.append(p1, p2);
    alignBody.append(alignRow, explain);
    alignFold.append(alignSum, alignBody);
    scroll.appendChild(alignFold);

    // 2.5 细项与口径（默认折叠，去掉与「全程对比」重复的平均速度条）
    const detailFold = document.createElement('details');
    detailFold.className = 'fold cmp-detail-fold';
    const detailSum = document.createElement('summary');
    detailSum.className = 'fold-title';
    const detailName = document.createElement('span');
    detailName.className = 'fold-name';
    detailName.textContent = '细项与口径';
    detailSum.appendChild(detailName);
    const detailBody = document.createElement('div');
    detailBody.className = 'fold-body';
    const basisHint = document.createElement('div');
    basisHint.className = 'cmp-hint';
    basisHint.append(
      document.createTextNode('基于 ' + cmp.frames.length + ' 抽样帧 · 差值 = '),
      this.makeMiniBadge('B', colorB),
      document.createTextNode(' − '),
      this.makeMiniBadge('A', colorA),
    );
    detailBody.appendChild(basisHint);
    const peakHorizPair = formatValuePair(cmp.summaryA.peakHorizSpeed, cmp.summaryB.peakHorizSpeed, 0);
    const avg3dPair = formatValuePair(cmp.summaryA.avgSpeed, cmp.summaryB.avgSpeed, 0);
    const peak3dPair = formatValuePair(cmp.summaryA.peakSpeed, cmp.summaryB.peakSpeed, 0);
    const climbPair = formatValuePair(cmp.summaryA.climbPct, cmp.summaryB.climbPct, 0);
    const divePair = formatValuePair(cmp.summaryA.divePct, cmp.summaryB.divePct, 0);
    const cdVal = this.makeColoredTokens(
      `A 拉${climbPair.aText}%·俯${divePair.aText}% / B 拉${climbPair.bText}%·俯${divePair.bText}%`,
      colorA,
      colorB,
    );
    detailBody.append(
      this.makeKv('峰值水平速度', this.makePair([
        { key: 'A', color: colorA, value: peakHorizPair.aText, unit: 'u/s' },
        { key: 'B', color: colorB, value: peakHorizPair.bText, unit: 'u/s' },
      ], '/')),
      this.makeKv('平均综合速度', this.makePair([
        { key: 'A', color: colorA, value: avg3dPair.aText, unit: 'u/s' },
        { key: 'B', color: colorB, value: avg3dPair.bText, unit: 'u/s' },
      ], '/')),
      this.makeKv('峰值综合速度', this.makePair([
        { key: 'A', color: colorA, value: peak3dPair.aText, unit: 'u/s' },
        { key: 'B', color: colorB, value: peak3dPair.bText, unit: 'u/s' },
      ], '/')),
      this.makeKv('拉升 / 俯冲占比', cdVal),
    );
    if (trusted) {
      const biasRounded = roundTo(cmp.avgSignedUp, 0);
      const biasTag = biasRounded > 8 ? '（高线）' : biasRounded < -8 ? '（压低）' : '（同高）';
      detailBody.append(
        this.makeKv(
          '位置偏差',
          '平均 ' + formatFixed(cmp.avgDist3d, 0) + ' u · 峰值 ' + formatFixed(cmp.maxDist3d, 0) + ' u',
        ),
        this.makeKv('平均高度偏置', formatSignedFixed(cmp.avgSignedUp, 0, ' u') + biasTag),
        this.makeKv(
          '视角差',
          '平均 ' + formatFixed(cmp.avgAngleDeltaDeg, 1) + '° · 峰值 ' + formatFixed(cmp.maxAngleDeltaDeg, 0) + '°',
        ),
        this.makeKv('平均 |高度差|', formatFixed(cmp.avgAbsUp, 0) + ' u'),
        this.makeKv('平均 |左右差|', formatFixed(cmp.avgAbsRight, 0) + ' u'),
      );
    }
    detailBody.appendChild(this.makeHint(
      '主速度与快慢色带采用水平速度（XY），综合速度为 3D 合速度；全部指标直接取自记录帧，不做重力或地形物理假设，差值均为 B − A。',
    ));
    detailFold.append(detailSum, detailBody);
    scroll.appendChild(detailFold);

    // 2.5 图例与读法
    scroll.appendChild(this.buildLegend(trusted, colorA, colorB, cmp.alignMode));

    this.pane.append(sticky, scroll);
    this.updateCurrentReadout();
  }

  private buildSlotRow(side: CompareSide, slot: Track | null, color: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'cmp-slot';

    const top = document.createElement('div');
    top.className = 'cmp-slot-top';

    const colorInp = document.createElement('input');
    colorInp.type = 'color';
    colorInp.className = 'track-color';
    colorInp.value = color;
    colorInp.title = `${side} 轨配色`;
    colorInp.disabled = !slot;
    colorInp.onchange = () => {
      const n = Number.parseInt(colorInp.value.replace('#', ''), 16);
      if (Number.isFinite(n)) this.session.setSlotColor(side, n);
    };

    const badge = document.createElement('span');
    badge.className = 'cmp-slot-badge';
    badge.textContent = side;
    badge.style.background = color;
    badge.style.color = inkFor(color);

    const nameEl = document.createElement('span');
    nameEl.className = 'cmp-slot-name' + (slot ? '' : ' is-empty');
    nameEl.textContent = slot ? slot.name : '未载入记录';
    if (slot) nameEl.title = slot.name;

    const metaEl = document.createElement('span');
    metaEl.className = 'cmp-slot-meta';
    if (slot) {
      const mapName = formatMapName(slot.clip.meta?.map ?? '');
      metaEl.textContent = `${slot.clip.duration.toFixed(2)}s` + (mapName ? ` · ${mapName}` : '');
    }

    top.append(colorInp, badge, nameEl, metaEl);

    const ops = document.createElement('div');
    ops.className = 'cmp-slot-ops';

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.replay,.rec';
    fileInput.className = 'hidden';
    fileInput.onchange = () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (f) void this.callbacks.onImportSlotFile(side, f);
    };

    const pickBtn = document.createElement('button');
    pickBtn.type = 'button';
    pickBtn.className = 'btn small';
    pickBtn.textContent = '选文件';
    pickBtn.title = `为 ${side} 槽位导入 .replay / .rec 文件`;
    pickBtn.onclick = () => fileInput.click();

    const copySel = document.createElement('select');
    copySel.className = 'field-select cmp-copy-select';
    copySel.dataset.side = side;
    copySel.title = '从「记录」页已载入轨道拷贝一份到本槽位（独立副本，互不影响）';
    this.populateCopySelect(copySel, this.callbacks.getReplayTracks());
    copySel.onchange = () => {
      const id = copySel.value;
      copySel.value = '';
      if (!id) return;
      const track = this.callbacks.getReplayTracks().find((t) => t.id === id);
      if (track) this.session.copyFromTrack(side, track);
    };
    this.copySelects.push(copySel);

    const visBtn = document.createElement('button');
    visBtn.type = 'button';
    visBtn.className = 'track-btn' + (slot && !slot.visible ? ' off' : '');
    visBtn.textContent = slot && !slot.visible ? '隐' : '显';
    visBtn.disabled = !slot;
    visBtn.title = slot?.visible ? `隐藏 ${side} 轨` : `显示 ${side} 轨`;
    visBtn.onclick = () => {
      if (slot) this.session.setSlotVisible(side, !slot.visible);
    };

    const followBtn = document.createElement('button');
    followBtn.type = 'button';
    const following = this.session.followSide === side;
    followBtn.className = 'track-btn' + (following ? ' active' : '');
    followBtn.textContent = '跟';
    followBtn.disabled = !this.session.ready;
    followBtn.title = following
      ? `取消第三人称导播跟随 ${side}`
      : `第三人称导播跟随 ${side}（滚轮缩放，拖拽/锁鼠标环绕）`;
    followBtn.onclick = () => this.session.toggleFollowSide(side);

    const clrBtn = document.createElement('button');
    clrBtn.type = 'button';
    clrBtn.className = 'track-btn danger';
    clrBtn.textContent = '×';
    clrBtn.disabled = !slot;
    clrBtn.title = `清空 ${side} 槽位`;
    clrBtn.onclick = () => this.session.clearSlot(side);

    ops.append(fileInput, pickBtn, copySel, visBtn, followBtn, clrBtn);
    row.append(top, ops);
    return row;
  }

  private populateCopySelect(sel: HTMLSelectElement, tracks: readonly Track[]): void {
    sel.replaceChildren();
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = tracks.length > 0 ? '从记录选 ▾' : '记录页无轨';
    sel.appendChild(ph);
    sel.disabled = tracks.length === 0;
    for (const t of tracks) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      sel.appendChild(opt);
    }
  }

  private makeMomentButton(
    m: { kind: string; severity: string; clockTimeA: number; label: string; detail: string },
    colorA: string,
    colorB: string,
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cmp-moment-btn is-' + m.severity;
    const tSpan = document.createElement('span');
    tSpan.className = 'cmp-moment-t';
    const timeText = formatClockSeconds(m.clockTimeA);
    tSpan.textContent = timeText;
    const lSpan = document.createElement('span');
    lSpan.className = 'cmp-moment-label';
    if (m.label.startsWith('B 相对 A ')) {
      lSpan.append(this.makeMiniBadge('B', colorB), document.createTextNode(m.label.slice('B 相对 A '.length)));
    } else if (m.label.startsWith('B ')) {
      lSpan.append(this.makeMiniBadge('B', colorB), document.createTextNode(m.label.slice(2)));
    } else {
      lSpan.textContent = m.label;
    }
    const dSpan = document.createElement('span');
    dSpan.className = 'cmp-moment-detail';
    const cleanDetail = m.detail.startsWith('B 相对 A ') ? m.detail.slice('B 相对 A '.length) : m.detail;
    dSpan.appendChild(this.makeColoredTokens(cleanDetail, colorA, colorB));
    btn.title = `主时钟 ${timeText} · ${m.label}（${m.detail}）；点击跳到此帧`;
    btn.append(tSpan, lSpan, dSpan);
    btn.onclick = () => this.session.seek(m.clockTimeA);
    return btn;
  }

  private makeMiniBadge(side: 'A' | 'B', color: string): HTMLElement {
    const badge = document.createElement('span');
    badge.className = 'cmp-side-badge';
    badge.textContent = side;
    badge.style.background = color;
    badge.style.color = inkFor(color);
    return badge;
  }

  private makeBadgeText(side: 'A' | 'B', color: string, text: string): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cmp-badge-text';
    wrap.append(this.makeMiniBadge(side, color), document.createTextNode(text));
    return wrap;
  }

  private makeColoredTokens(text: string, colorA: string, colorB: string): DocumentFragment {
    const frag = document.createDocumentFragment();
    const parts = text.split(/\b([AB])\b/);
    for (const part of parts) {
      if (part === 'A' || part === 'B') {
        const k = document.createElement('span');
        k.className = 'cmp-pair-k';
        k.style.color = part === 'A' ? colorA : colorB;
        k.textContent = part;
        frag.appendChild(k);
      } else if (part) {
        frag.appendChild(document.createTextNode(part));
      }
    }
    return frag;
  }

  updateCurrentReadout(): void {
    const ref = this.nowReadoutEl;
    if (!ref) return;
    const cmp = this.session.currentComparison;
    const f = this.session.currentFrame;
    const keys = ['speed', 'time', 'height'] as const;
    if (!this.session.isActive || !cmp || !f) {
      for (const side of ['A', 'B'] as const) {
        ref.horizSpeed[side].textContent = NOT_AVAILABLE_TEXT;
        ref.horizSpeed[side].className = 'cmp-now-cell is-speed';
        ref.totalSpeed[side].textContent = NOT_AVAILABLE_TEXT;
        ref.totalSpeed[side].className = 'cmp-now-cell';
      }
      for (const key of keys) {
        const rowRef = ref.rows[key];
        rowRef.row.hidden = key === 'height' || (key === 'time' && cmp?.alignMode === 'time');
        for (const side of ['A', 'B'] as const) {
          rowRef.values[side].textContent = NOT_AVAILABLE_TEXT;
          rowRef.values[side].className = 'cmp-now-cell';
        }
      }
      ref.keysRow.hidden = true;
      return;
    }
    const modelA = formatCompareHover('A', f, cmp.alignMode, this.session.isSpatialTrusted);
    const modelB = formatCompareHover('B', f, cmp.alignMode, this.session.isSpatialTrusted);
    ref.horizSpeed.A.textContent = modelA.currentHorizSpeed;
    ref.horizSpeed.B.textContent = modelB.currentHorizSpeed;
    ref.totalSpeed.A.textContent = modelA.currentSpeed;
    ref.totalSpeed.B.textContent = modelB.currentSpeed;
    const rowsBySide = {
      A: new Map(modelA.rows.map((row) => [row.key, row])),
      B: new Map(modelB.rows.map((row) => [row.key, row])),
    };
    for (const key of keys) {
      const rowRef = ref.rows[key];
      if (key === 'time' && cmp.alignMode === 'time') {
        rowRef.row.hidden = true;
        continue;
      }
      const rowA = rowsBySide.A.get(key);
      const rowB = rowsBySide.B.get(key);
      if (!rowA || !rowB) {
        rowRef.row.hidden = true;
        continue;
      }
      rowRef.row.hidden = false;
      for (const [side, row] of [['A', rowA], ['B', rowB]] as const) {
        const cell = rowRef.values[side];
        cell.textContent = row.value;
        cell.className = 'cmp-now-cell' + (row.tone === 'ok' ? ' is-ok' : row.tone === 'err' ? ' is-err' : '');
      }
    }
    const hasButtons = f.buttonsA !== null || f.buttonsB !== null;
    ref.keysRow.hidden = !hasButtons;
    if (hasButtons) {
      for (const [side, btn] of [['A', f.buttonsA], ['B', f.buttonsB]] as const) {
        ref.keysGrid[side].classList.toggle('is-missing', btn === null);
        for (const item of ref.keys[side]) {
          item.el.classList.toggle('on', btn !== null && (btn & item.mask) !== 0);
        }
      }
    }
  }

  private mapGateText(info: ReplayMapInfo | null): string {
    if (info?.mapStatus === 'different') return '两条记录地图不同';
    return '无法确认两条记录来自同一地图（.rec / V2 不记录地图名）';
  }

  private buildMapBanner(
    info: ReplayMapInfo,
    trusted: boolean,
  ): { chip: HTMLElement; extra: HTMLElement | null } {
    const chip = document.createElement('span');
    chip.className = 'cmp-map-chip';
    if (info.mapStatus === 'same') {
      chip.classList.add('is-ok');
      chip.textContent = '同图 · ' + formatMapName(info.mapA);
      chip.title = '同图判定只比较记录头部的 map 字段；位置偏差、视角差与路线偏差可比。';
      return { chip, extra: null };
    }
    if (info.mapStatus === 'different') {
      chip.classList.add('is-warn');
      chip.textContent = '地图不同 · 仅比时间/速度';
      chip.title = `A 地图：${formatMapName(info.mapA)} · B 地图：${formatMapName(info.mapB)}；位置偏差、视角差、路线偏差与 3D 连线已隐藏。`;
      const sub = document.createElement('div');
      sub.className = 'cmp-map-sub';
      sub.textContent = 'A ' + formatMapName(info.mapA) + ' · B ' + formatMapName(info.mapB);
      return { chip, extra: sub };
    }
    chip.classList.add(trusted ? 'is-ok' : 'is-warn');
    chip.textContent = trusted ? '地图未知 · 已确认同图' : '地图未知 · 未确认同图';
    chip.title = `A 地图：${formatMapName(info.mapA)} · B 地图：${formatMapName(info.mapB)}；勾选下方确认同图后启用空间与路线偏差对比。`;
    const check = this.makeCheck('两条记录来自同一地图（手动确认）', this.session.isMapConfirmSame, (on) => {
      this.session.setMapConfirmSame(on);
    });
    return { chip, extra: check };
  }

  private buildLegend(trusted: boolean, colorA: string, colorB: string, alignMode: CompareAlignMode): HTMLElement {
    const fold = document.createElement('details');
    fold.className = 'fold cmp-legend-fold';
    const sum = document.createElement('summary');
    sum.className = 'fold-title';
    const name = document.createElement('span');
    name.className = 'fold-name';
    name.textContent = '图例与读法';
    sum.appendChild(name);
    const body = document.createElement('div');
    body.className = 'fold-body';

    const letters = document.createElement('span');
    letters.className = 'cmp-legend-marks';
    for (const entry of [['A', colorA], ['B', colorB]] as const) {
      const badge = document.createElement('span');
      badge.className = 'cmp-legend-letter';
      badge.textContent = entry[0];
      badge.style.background = entry[1];
      badge.style.color = inkFor(entry[1]);
      letters.appendChild(badge);
    }
    body.appendChild(this.makeLegend(
      letters,
      'A = 基准，B = 对比；悬停/准星瞄准或点击 3D 状态模型与徽章可显示/固定数据卡；底栏「跟 A / 跟 B」开启第三人称导播跟随（滚轮缩放）。',
    ));

    const slotA = this.session.getSlot('A');
    const slotB = this.session.getSlot('B');
    const connectorColor = toHexColor(chooseSpatialConnectorColor(
      slotA?.color ?? DEFAULT_COMPARE_COLOR_A,
      slotB?.color ?? DEFAULT_COMPARE_COLOR_B,
    ));
    const dash = document.createElement('span');
    dash.className = 'cmp-legend-dash' + (trusted ? '' : ' is-muted');
    dash.style.borderTopColor = connectorColor;
    body.appendChild(this.makeLegend(
      dash,
      '虚线 = 当前帧 B 相对 A 的位置偏差（仅同图可信时显示）。',
    ));

    const paceMarks = document.createElement('span');
    paceMarks.className = 'cmp-legend-bands';
    for (const state of ['faster', 'even', 'slower'] as const) {
      const sw = document.createElement('span');
      sw.className = 'cmp-swatch-band is-' + state;
      paceMarks.appendChild(sw);
    }
    body.appendChild(this.makeLegend(
      paceMarks,
      'B 速度色带：绿 = B 水平速度更快（> +25 u/s）；红 = B 更慢（< −25）；灰 = 持平。',
    ));

    if (trusted) {
      if (alignMode === 'spatial') {
        const biMark = document.createElement('span');
        biMark.className = 'cmp-swatch-bipolar';
        body.appendChild(this.makeLegend(
          biMark,
          'B 时差曲线（同处对照）：白线为 B 相对 A 累计时差（虚线 = 0s）；红底 = B 丢时间，绿底 = B 追时间。',
        ));
      } else {
        const waveMark = document.createElement('span');
        waveMark.className = 'cmp-swatch-bipolar';
        body.appendChild(this.makeLegend(
          waveMark,
          'B 身位曲线（同时起跑）：白线为 B 相对 A 前后身位（虚线 = 并排，上前下后）；绿底 = B 甩开或追近，红底 = B 被甩开或被追近。',
        ));
      }
    }

    const pin = document.createElement('span');
    pin.className = 'cmp-legend-pin';
    body.appendChild(this.makeLegend(pin, '黄色标记 = 关键差异时刻；白线 = 当前播放头。'));

    body.appendChild(this.makeHint(TIME_BASIS_NOTE + ' u = Hammer 单位；差值均为 B − A。'));
    fold.append(sum, body);
    return fold;
  }

  private makeSec(title: string, aside?: HTMLElement): { root: HTMLElement; body: HTMLElement } {
    const root = document.createElement('div');
    root.className = 'sec';
    const h = document.createElement('div');
    h.className = 'sec-title';
    h.textContent = title;
    if (aside) {
      h.classList.add('has-aside');
      h.appendChild(aside);
    }
    const body = document.createElement('div');
    body.className = 'sec-body';
    root.append(h, body);
    return { root, body };
  }

  private makePair(items: readonly PairItem[], separator: string, compact = false): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cmp-pair' + (compact ? ' cmp-pair-compact' : '');
    items.forEach((item, index) => {
      if (index > 0) {
        const sep = document.createElement('span');
        sep.className = 'cmp-pair-sep';
        sep.textContent = separator;
        wrap.appendChild(sep);
      }
      const row = document.createElement('span');
      row.className = 'cmp-pair-item';
      if (!compact) {
        const dot = document.createElement('i');
        dot.className = 'cmp-dot';
        dot.style.background = item.color;
        row.appendChild(dot);
      }
      const key = document.createElement('span');
      key.className = 'cmp-pair-k';
      key.style.color = item.color;
      key.textContent = item.key;
      const value = document.createElement('span');
      value.className = 'cmp-pair-v';
      value.textContent = item.value;
      row.append(key, value);
      if (item.unit && !compact) {
        const unit = document.createElement('span');
        unit.className = 'cmp-unit';
        unit.textContent = item.unit;
        row.appendChild(unit);
      }
      wrap.appendChild(row);
    });
    if (compact) {
      const unitText = items.find((item) => item.unit)?.unit;
      if (unitText) {
        const unit = document.createElement('span');
        unit.className = 'cmp-unit';
        unit.textContent = unitText;
        wrap.appendChild(unit);
      }
    }
    return wrap;
  }

  private makeKv(key: string, val: string | HTMLElement | DocumentFragment): HTMLElement {
    const row = document.createElement('div');
    row.className = 'kv';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = key;
    const v = document.createElement('span');
    v.className = 'v mono';
    if (typeof val === 'string') v.textContent = val;
    else v.appendChild(val);
    row.append(k, v);
    return row;
  }

  private makeMetric(
    key: string,
    value: string | HTMLElement,
    detail: string | HTMLElement,
    detailTone: string,
    title: string,
  ): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cmp-metric';
    if (title) wrap.title = title;
    const k = document.createElement('span');
    k.className = 'cmp-metric-k';
    k.textContent = key;
    const v = document.createElement('div');
    v.className = 'cmp-metric-v';
    if (typeof value === 'string') v.textContent = value;
    else v.appendChild(value);
    const d = document.createElement('span');
    d.className = 'cmp-metric-d' + (detailTone ? ' ' + detailTone : '');
    if (typeof detail === 'string') d.textContent = detail;
    else d.appendChild(detail);
    wrap.append(k, v, d);
    return wrap;
  }

  private makeHint(text: string, warn = false): HTMLElement {
    const el = document.createElement('div');
    el.className = 'cmp-hint' + (warn ? ' is-warn' : '');
    el.textContent = text;
    return el;
  }

  private makeNote(kind: 'note-info' | 'note-warn' | 'note-error', text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = 'note ' + kind;
    el.textContent = text;
    return el;
  }

  private makeLegend(mark: HTMLElement, text: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'cmp-legend';
    const textEl = document.createElement('span');
    textEl.className = 'cmp-legend-text';
    textEl.textContent = text;
    row.append(mark, textEl);
    return row;
  }

  private makeCheck(label: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement {
    const row = document.createElement('label');
    row.className = 'field field-check';
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = checked;
    inp.onchange = () => onChange(inp.checked);
    const span = document.createElement('span');
    span.className = 'field-label';
    span.textContent = label;
    row.append(inp, span);
    return row;
  }
}

function formatClockSeconds(seconds: number): string {
  const text = formatFixed(seconds, 2);
  return text === NOT_AVAILABLE_TEXT ? text : text + ' s';
}
