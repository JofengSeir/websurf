/**
 * 录像比对面板（右侧 `VW-05` 比对页签 + 底部可收起双轨比对带）。
 *
 * 地图可信度门控：仅地图相同（same）或用户手动确认同图的未知图（unknown）才显示位置、朝向、机械能/掉能与
 * 3D 偏差连线；地图不同（different）或未确认时降级为地图无关指标（总耗时、平均速度、速度差、快慢色带）。
 * 所有读数经 format.ts 统一舍入并标明主体（A 基准 / B 对比，差值 B − A）与单位；比对带、关键差异与
 * 底部时间轴统一使用主时钟秒（0 = 起跑帧，prerun 为负）。
 */
import type { Track } from '../types.js';
import {
  compareFrameAtClockTime,
  computeReplayComparison,
  resolveReplayMapInfo,
  type CompareAlignMode,
  type CompareFrame,
  type CompareMoment,
  type ReplayComparison,
  type ReplayMapInfo,
  type ReplayMapStatus,
} from './metrics.js';
import {
  formatDurationPair,
  formatFixed,
  formatMapName,
  formatValuePair,
  NOT_AVAILABLE_TEXT,
} from './format.js';
import {
  CompareHoverCard,
  formatCompareHover,
  inkFor,
  type CompareHoverBounds,
  type CompareHoverSide,
} from './hover.js';
import {
  chooseSpatialConnectorColor,
  type CompareBadgeAnchor,
  type CompareVisuals,
} from './visuals.js';

export interface ComparePanelCallbacks {
  onSeek: (clockTimeSec: number) => void;
  onComparisonChanged?: (cmp: ReplayComparison | null) => void;
  /** 无记录或不足两条时跳到「记录」页导入；未提供时不显示跳转按钮。 */
  onOpenReplay?: () => void;
  /** 显示选项里的「锁定鼠标视角 / 解除鼠标锁定」；未提供时按钮无效。 */
  onToggleLock?: () => void;
}

const ALIGN_MODES: readonly { mode: CompareAlignMode; label: string; title: string }[] = [
  { mode: 'spatial', label: '同一位置', title: '同一位置：在 B 的路线窗口内找离 A 当前帧最近的一帧（需要地图可信）。' },
  { mode: 'time', label: '同一时刻', title: '同一时刻：按各自起跑后的相对时刻对照（只对齐时间，不比较谁先到）。' },
  { mode: 'progress', label: '同一进度', title: '同一进度：按各自已跑路程的百分比对照。' },
];

const TIME_BASIS_NOTE = '比对时间统一用主时钟秒（0 = 起跑帧，prerun 为负）；比对带、关键差异与底部时间轴同一口径。';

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
  speed: Record<CompareHoverSide, HTMLElement>;
  rows: Record<'speed' | 'time' | 'energy', {
    row: HTMLElement;
    values: Record<CompareHoverSide, HTMLElement>;
  }>;
}

export class ComparePanel {
  private tracks: readonly Track[] = [];
  private trackAId = '';
  private trackBId = '';
  private alignMode: CompareAlignMode = 'spatial';
  private show3d = true;
  private showStrip = true;
  private stripCollapsed = true;
  private active = true;
  private comparison: ReplayComparison | null = null;
  /** unknown 地图由用户手动确认同图；只对当前 A/B 组合有效，切轨或轨道列表变化即重置。 */
  private mapConfirmSame = false;
  /** 当前 A/B 是否视为同一地图可信（same 或 unknown + 手动确认）；different 永远为 false。 */
  private spatialTrusted = false;
  /** 上一次 setTracks 观察到的轨道结构快照：replaceClip 会原地改写 Track.clip，必须比 clip 引用才能发现同 id 换片。 */
  private seenTrackKey = '';
  private seenTrackAId = '';
  private seenTrackBId = '';
  private seenClipA: Track['clip'] | null = null;
  private seenClipB: Track['clip'] | null = null;
  private lastClockTime = 0;
  /** 时钟未跨越下一帧且比对结果/激活状态未变时跳过重复求值与 DOM 写入。 */
  private lastAppliedTime = Number.NaN;
  private cursorDirty = true;

  /** 当前游标帧，供徽章悬停卡按同一帧数据格式化。 */
  private lastFrame: CompareFrame | null = null;
  private stripHeadEl: HTMLElement | null = null;
  private hoverCanvas: HTMLCanvasElement | null = null;
  private hoverCard: CompareHoverCard | null = null;
  private hoverX = 0;
  private hoverY = 0;
  private hoverPointerOn = false;
  /** 指针锁定期间忽略鼠标悬停，以画布中心为命中点。 */
  private pointerLocked = false;
  /** 点击徽章后固定的读数卡；再点同一徽章或点空白取消。 */
  private pinnedLabel: CompareHoverSide | null = null;
  /** renderPane 重建的「当前帧」常驻读数节点；updateCursor 只改文本不重建。 */
  private nowReadoutEl: NowReadoutRefs | null = null;
  private lockBtnEl: HTMLButtonElement | null = null;
  private lockHintEl: HTMLElement | null = null;

  constructor(
    private readonly pane: HTMLElement,
    private readonly stripHost: HTMLElement,
    private readonly visuals: CompareVisuals,
    private readonly callbacks: ComparePanelCallbacks,
    hoverCanvas?: HTMLCanvasElement,
  ) {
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
      if (!this.pinnedLabel) this.hideHover();
    });
    canvas.addEventListener('click', (e) => {
      if (document.pointerLockElement === canvas || this.pointerLocked) return;
      this.handleCanvasClick(canvas, e.clientX, e.clientY);
    });
  }

  /** 点击徽章切换固定/取消固定；点击空白取消固定。比对页画布空白不再触发指针锁定。 */
  private handleCanvasClick(canvas: HTMLCanvasElement, clientX: number, clientY: number): void {
    this.hoverX = clientX;
    this.hoverY = clientY;
    this.hoverPointerOn = true;
    const cmp = this.comparison;
    const f = this.lastFrame;
    if (!this.active || !cmp || !f) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const bounds = this.safeHoverBounds(rect);
    const anchors = this.visuals.badgeAnchors(canvas, rect).filter((a) => (
      a.x >= bounds.left && a.x <= bounds.right && a.y >= bounds.top && a.y <= bounds.bottom
    ));
    let hit: CompareBadgeAnchor | null = null;
    let best = Number.POSITIVE_INFINITY;
    for (const anchor of anchors) {
      const dist = Math.hypot(clientX - anchor.x, clientY - anchor.y);
      if (dist > Math.max(22, anchor.radius + 12)) continue;
      if (dist < best) {
        best = dist;
        hit = anchor;
      }
    }
    if (hit) this.pinnedLabel = this.pinnedLabel === hit.label ? null : hit.label;
    else if (this.pinnedLabel !== null) this.pinnedLabel = null;
    else return;
    if (this.pinnedLabel === null) {
      this.hoverPointerOn = false;
      this.hideHover();
    } else {
      this.refreshHover();
    }
  }

  /** 徽章悬停 / 固定卡片的可用安全区：避开右侧栏、底部 dock 与右上角按钮。 */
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

  /** 指针锁定状态由 observer app 在 pointerlockchange 时同步；锁定期间显示中心瞄准提示。 */
  setPointerLocked(on: boolean): void {
    this.pointerLocked = on;
    this.syncLockUi();
    if (!on && this.pinnedLabel === null) this.hideHover();
  }

  private syncLockUi(): void {
    if (this.lockBtnEl) {
      this.lockBtnEl.textContent = this.pointerLocked ? '解除鼠标锁定' : '锁定鼠标视角';
      this.lockBtnEl.title = this.pointerLocked
        ? '移动鼠标转动视角，把画面中心对准 A / B 徽章显示数据；按 Esc 或按钮解除。'
        : '比对页点击 3D 徽章只会固定数据卡；需要自由飞行时用这里锁定鼠标。';
      this.lockBtnEl.setAttribute('aria-pressed', this.pointerLocked ? 'true' : 'false');
    }
    if (this.lockHintEl) {
      this.lockHintEl.hidden = !this.pointerLocked;
      this.lockHintEl.textContent = this.pointerLocked
        ? '已锁定鼠标：移动鼠标转动视角，把画面中心对准 A / B 徽章显示数据；按 Esc 或按钮解除。'
        : '';
    }
  }

  get currentComparison(): ReplayComparison | null {
    return this.comparison;
  }

  setActive(on: boolean): void {
    this.active = on;
    this.visuals.setActive(on);
    this.syncStripVisibility();
    if (!on) {
      this.pinnedLabel = null;
      this.hideHover();
    }
    if (on) {
      this.cursorDirty = true;
      this.updateCursor(this.lastClockTime);
    }
  }

  setTracks(tracks: readonly Track[]): void {
    this.tracks = tracks;
    const ids = new Set(tracks.map((t) => t.id));
    if (!ids.has(this.trackAId)) this.trackAId = tracks[0]?.id ?? '';
    if (!ids.has(this.trackBId) || this.trackBId === this.trackAId) {
      this.trackBId = tracks.find((t) => t.id !== this.trackAId)?.id ?? '';
    }
    const nextA = tracks.find((t) => t.id === this.trackAId);
    const nextB = tracks.find((t) => t.id === this.trackBId);
    const changed = this.trackListKey(tracks) !== this.seenTrackKey
      || this.trackAId !== this.seenTrackAId
      || this.trackBId !== this.seenTrackBId
      || (nextA?.clip ?? null) !== this.seenClipA
      || (nextB?.clip ?? null) !== this.seenClipB;
    if (changed) this.mapConfirmSame = false;
    this.rememberTrackState();
    this.recompute();
  }

  /** 记录当前轨道列表 / A-B 选择 / clip 引用，供下一次 setTracks 判断是否需要撤销同图确认。 */
  private rememberTrackState(): void {
    this.seenTrackKey = this.trackListKey(this.tracks);
    this.seenTrackAId = this.trackAId;
    this.seenTrackBId = this.trackBId;
    this.seenClipA = this.tracks.find((t) => t.id === this.trackAId)?.clip ?? null;
    this.seenClipB = this.tracks.find((t) => t.id === this.trackBId)?.clip ?? null;
  }

  updateCursor(clockTime: number): void {
    this.lastClockTime = clockTime;
    const cmp = this.comparison;
    if (!cmp) {
      this.lastFrame = null;
      this.hideHover();
      this.updateCurrentReadout();
      return;
    }
    if (!this.active) {
      this.cursorDirty = true;
      return;
    }
    if (!this.cursorDirty && clockTime === this.lastAppliedTime) return;

    const f = compareFrameAtClockTime(cmp, clockTime);
    this.visuals.updateCursor(clockTime, f);
    this.lastFrame = f;
    this.updateCurrentReadout();
    if (f && this.stripHeadEl) {
      const span = cmp.clockEndA - cmp.clockStartA;
      const ratio = span > 1e-6 ? Math.max(0, Math.min(1, (clockTime - cmp.clockStartA) / span)) : f.ratio;
      this.stripHeadEl.style.setProperty('--cmp-ratio', ratio.toFixed(4));
    }
    if (!f) this.hideHover();
    this.lastAppliedTime = clockTime;
    this.cursorDirty = false;
  }

  /**
   * 每帧渲染后刷新徽章悬停卡：鼠标靠近时按距离取最近的 A / B 徽章（命中范围内）。
   * 指针锁定自由飞行时浏览器隐藏光标且只提供相对位移，改以画布中心为命中点，
   * 仍需命中徽章附近才显示，避免卡片常驻遮挡。卡片跟随模型、游标与镜头实时更新。
   */
  refreshHover(): void {
    const card = this.hoverCard;
    const canvas = this.hoverCanvas;
    if (!card || !canvas) return;
    const cmp = this.comparison;
    const f = this.lastFrame;
    const locked = this.pointerLocked || document.pointerLockElement === canvas;
    if (!this.active || !cmp || !f || !canvas.isConnected) {
      card.hide();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      card.hide();
      return;
    }
    const bounds = this.safeHoverBounds(rect);
    const anchors = this.visuals.badgeAnchors(canvas, rect).filter((a) => (
      a.x >= bounds.left && a.x <= bounds.right && a.y >= bounds.top && a.y <= bounds.bottom
    ));
    let picked: CompareBadgeAnchor | null = null;
    if (!locked && this.pinnedLabel) {
      picked = anchors.find((a) => a.label === this.pinnedLabel) ?? null;
    }
    if (!picked) {
      const usePointer = locked || this.hoverPointerOn;
      if (!usePointer) {
        card.hide();
        return;
      }
      const px = locked ? rect.left + rect.width / 2 : this.hoverX;
      const py = locked ? rect.top + rect.height / 2 : this.hoverY;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const anchor of anchors) {
        const dist = Math.hypot(px - anchor.x, py - anchor.y);
        if (dist > Math.max(22, anchor.radius + 12)) continue;
        if (dist < bestDist) {
          bestDist = dist;
          picked = anchor;
        }
      }
    }
    if (!picked) {
      card.hide();
      return;
    }
    const model = formatCompareHover(picked.label, f, cmp.alignMode, this.spatialTrusted);
    card.show(
      model,
      picked,
      bounds,
      this.colorOf(picked.label === 'A' ? this.trackAId : this.trackBId),
    );
  }

  private recompute(): void {
    const a = this.tracks.find((t) => t.id === this.trackAId) ?? null;
    const b = this.tracks.find((t) => t.id === this.trackBId) ?? null;
    const paired = a !== null && b !== null && a.id !== b.id;
    const info = paired ? resolveReplayMapInfo(a, b) : null;
    this.spatialTrusted = info !== null && this.isMapTrusted(info.mapStatus);
    this.comparison = paired
      ? computeReplayComparison(a, b, this.alignMode, undefined, this.spatialTrusted)
      : null;
    // 先关门再喂数据：不可信地图的连线必须在同一帧就被隐藏，两具模型与 A/B 徽章不受影响。
    this.visuals.setSpatialEnabled(this.spatialTrusted);
    this.visuals.setComparison(this.comparison, a?.color ?? 0xe6c35c, b?.color ?? 0xe8e8e4);
    this.visuals.setEnabled(this.show3d);
    this.visuals.setActive(this.active);
    this.lastFrame = null;
    this.pinnedLabel = null;
    this.hideHover();
    this.callbacks.onComparisonChanged?.(this.comparison);
    this.render();
    this.cursorDirty = true;
    this.lastAppliedTime = Number.NaN;
    if (this.comparison) this.updateCursor(this.lastClockTime);
  }

  private isMapTrusted(status: ReplayMapStatus): boolean {
    return status === 'same' || (status === 'unknown' && this.mapConfirmSame);
  }

  private trackListKey(tracks: readonly Track[]): string {
    return tracks.map((t) => JSON.stringify([t.id, t.clip.meta?.map ?? ''])).join('|');
  }

  private syncStripVisibility(): void {
    const visible = this.active && this.showStrip && this.comparison !== null;
    this.stripHost.classList.toggle('hidden', !visible);
  }

  private colorOf(id: string): string {
    const track = this.tracks.find((t) => t.id === id);
    return track ? toHexColor(track.color) : '#e6c35c';
  }

  private render(): void {
    this.renderPane();
    this.renderStrip();
    this.syncStripVisibility();
  }

  private renderPane(): void {
    this.pane.replaceChildren();
    this.nowReadoutEl = null;
    this.lockBtnEl = null;
    this.lockHintEl = null;
    if (this.tracks.length < 2) {
      const sec = this.makeSec('双轨比对');
      sec.body.appendChild(this.makeNote('note-info', '导入至少 2 条 .replay / .rec 记录后即可比对。'));
      if (this.callbacks.onOpenReplay) {
        const goto = document.createElement('button');
        goto.type = 'button';
        goto.className = 'btn small';
        goto.textContent = '去「记录」页导入';
        goto.onclick = () => this.callbacks.onOpenReplay?.();
        sec.body.appendChild(goto);
      }
      this.pane.appendChild(sec.root);
      return;
    }

    const trackA = this.tracks.find((t) => t.id === this.trackAId) ?? null;
    const trackB = this.tracks.find((t) => t.id === this.trackBId) ?? null;
    const mapInfo = trackA !== null && trackB !== null && trackA.id !== trackB.id
      ? resolveReplayMapInfo(trackA, trackB)
      : null;
    const trusted = mapInfo !== null && this.isMapTrusted(mapInfo.mapStatus);
    const colorA = this.colorOf(this.trackAId);
    const colorB = this.colorOf(this.trackBId);

    // 1. 比较设置：A/B 选择与对齐方式收在一节；地图状态压缩到节标题右侧，只有不可信确认或地图不同才展开附加行
    const mapBanner = mapInfo ? this.buildMapBanner(mapInfo, trusted) : null;
    const pickSec = this.makeSec('比较设置', mapBanner?.chip);
    const pickRow = document.createElement('div');
    pickRow.className = 'cmp-pick-row';
    pickRow.appendChild(this.makeTrackSelect('基准 A', colorA, this.trackAId, (id) => {
      this.trackAId = id;
      if (this.trackBId === id) this.trackBId = this.tracks.find((t) => t.id !== id)?.id ?? '';
      this.mapConfirmSame = false;
      this.rememberTrackState();
      this.recompute();
    }));
    pickRow.appendChild(this.makeTrackSelect('对比 B', colorB, this.trackBId, (id) => {
      this.trackBId = id;
      if (this.trackAId === id) this.trackAId = this.tracks.find((t) => t.id !== id)?.id ?? '';
      this.mapConfirmSame = false;
      this.rememberTrackState();
      this.recompute();
    }));
    pickSec.body.appendChild(pickRow);

    const effectiveMode: CompareAlignMode = this.comparison?.alignMode
      ?? (this.alignMode === 'spatial' && !trusted ? 'time' : this.alignMode);
    const alignRow = document.createElement('div');
    alignRow.className = 'cmp-seg-row';
    for (const item of ALIGN_MODES) {
      const wrap = document.createElement('span');
      wrap.className = 'cmp-seg-wrap';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small cmp-seg-btn' + (effectiveMode === item.mode ? ' active' : '');
      btn.textContent = item.label;
      const disabled = item.mode === 'spatial' && !trusted;
      btn.disabled = disabled;
      wrap.title = disabled
        ? '「同一位置」不可用：' + this.mapGateText(mapInfo) + '。已改用「同一时刻」。'
        : item.title;
      if (disabled) btn.setAttribute('aria-label', item.label + '（不可用）');
      btn.onclick = () => {
        if (this.alignMode === item.mode) return;
        this.alignMode = item.mode;
        this.recompute();
      };
      wrap.appendChild(btn);
      alignRow.appendChild(wrap);
    }
    pickSec.body.appendChild(alignRow);
    pickSec.body.appendChild(this.makeHint(this.alignModeHint(effectiveMode)));
    if (mapBanner?.extra) pickSec.body.appendChild(mapBanner.extra);
    this.pane.appendChild(pickSec.root);
    const cmp = this.comparison;
    if (!cmp) {
      const sec = this.makeSec('逐帧比对');
      sec.body.appendChild(this.makeNote('note-warn', '至少一条轨迹的有效帧不足，无法计算逐帧比对。'));
      this.pane.appendChild(sec.root);
      return;
    }

    // 2. 结论与核心指标：判词最大，最多两张指标卡（其余诊断量收进细项折叠）
    const sumSec = this.makeSec('全程对比');
    const pair = formatDurationPair(cmp.summaryA.duration, cmp.summaryB.duration, 2);
    const verdict = document.createElement('div');
    const verdictTone = pair.verdict === 'slower' ? ' is-err' : pair.verdict === 'faster' ? ' is-ok' : '';
    verdict.className = 'cmp-verdict' + verdictTone;
    const vMain = document.createElement('span');
    vMain.className = 'cmp-verdict-main';
    vMain.textContent = pair.verdictText;
    const vSub = document.createElement('span');
    vSub.className = 'cmp-verdict-sub';
    vSub.appendChild(this.makePair([
      { key: 'A', color: colorA, value: pair.aText, unit: 's' },
      { key: 'B', color: colorB, value: pair.bText, unit: 's' },
    ], '·'));
    verdict.append(vMain, vSub);
    sumSec.body.appendChild(verdict);

    const avgSpd = formatValuePair(cmp.summaryA.avgSpeed, cmp.summaryB.avgSpeed, 0);
    const maxAvgSpd = Math.max(cmp.summaryA.avgSpeed, cmp.summaryB.avgSpeed, 1);
    const avgSpdPair = this.makePair([
      { key: 'A', color: colorA, value: avgSpd.aText, unit: 'u/s' },
      { key: 'B', color: colorB, value: avgSpd.bText, unit: 'u/s' },
    ], '/', true);
    let speedDelta = NOT_AVAILABLE_TEXT;
    let speedTone = '';
    if (avgSpd.available) {
      if (avgSpd.deltaValue > 0) {
        speedDelta = 'B 快 ' + avgSpd.deltaAbsText + ' u/s';
        speedTone = 'is-ok';
      } else if (avgSpd.deltaValue < 0) {
        speedDelta = 'B 慢 ' + avgSpd.deltaAbsText + ' u/s';
        speedTone = 'is-err';
      } else {
        speedDelta = '持平';
      }
    }
    const retPair = trusted
      ? formatValuePair(cmp.summaryA.energyRetentionPct, cmp.summaryB.energyRetentionPct, 1)
      : null;
    const metrics = document.createElement('div');
    metrics.className = 'cmp-metrics';
    metrics.appendChild(this.makeMetric(
      '平均速度',
      avgSpdPair,
      speedDelta,
      speedTone,
      '摘要均值；脚注差值为 B − A。',
    ));
    if (trusted && retPair) {
      let retDelta = NOT_AVAILABLE_TEXT;
      if (retPair.available) {
        if (retPair.deltaValue > 0) retDelta = 'B 高 ' + retPair.deltaAbsText + ' 个百分点';
        else if (retPair.deltaValue < 0) retDelta = 'B 低 ' + retPair.deltaAbsText + ' 个百分点';
        else retDelta = '相同';
      }
      metrics.appendChild(this.makeMetric(
        '机械能保持率',
        this.makePair([
          { key: 'A', color: colorA, value: retPair.aText, unit: '%' },
          { key: 'B', color: colorB, value: retPair.bText, unit: '%' },
        ], '/', true),
        retDelta,
        '',
        '机械能保持率 = 1 − 总掉能 /（起始 ME + 总升能），clamp 0..100；依赖两轨共享的 yRef；脚注差值为 B − A。',
      ));
    }
    sumSec.body.appendChild(metrics);
    const hoverTip = this.makeHint('悬停或点击 3D 徽章看该轨当前速度与逐帧差值。');
    hoverTip.classList.add('cmp-hover-tip');
    sumSec.body.appendChild(hoverTip);
    this.pane.appendChild(sumSec.root);

    // 3. 当前帧：不依赖悬停的常驻 A/B 紧凑读数表；锁定按钮放在节标题，锁定说明仅锁定期间显示
    let lockBtn: HTMLButtonElement | null = null;
    if (this.callbacks.onToggleLock) {
      lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.className = 'btn small cmp-lock-btn';
      lockBtn.onclick = () => this.callbacks.onToggleLock?.();
      this.lockBtnEl = lockBtn;
    }
    const nowSec = this.makeSec('当前帧', lockBtn ?? undefined);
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
    corner.title = this.alignModeHint(cmp.alignMode);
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
      col.append(badge, document.createTextNode(side + (side === 'A' ? ' 基准' : ' 对比')));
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

    const speedValues = makeNowRow('当前速度', 'current-speed', 'is-speed').values;
    const rows = {} as NowReadoutRefs['rows'];
    const rowLabels: Record<'speed' | 'time' | 'energy', string> = {
      speed: '速度差',
      time: '用时差',
      energy: '机械能差',
    };
    for (const key of ['speed', 'time', 'energy'] as const) {
      rows[key] = makeNowRow(rowLabels[key], key, '');
    }
    nowSec.body.appendChild(nowTable);
    this.nowReadoutEl = { speed: speedValues, rows };

    const lockHint = this.makeHint('');
    lockHint.hidden = true;
    this.lockHintEl = lockHint;
    nowSec.body.appendChild(lockHint);
    this.pane.appendChild(nowSec.root);
    // 4. 关键差异时刻：首屏最多两条，其余折叠；点击直接跳到主时钟对应帧
    const momSec = this.makeSec('关键差异时刻');
    const moments = trusted ? cmp.keyMoments : cmp.keyMoments.filter((m) => m.kind === 'speed');
    momSec.body.appendChild(this.makeHint(
      trusted
        ? '点击跳转 · 时间为主时钟秒（0 = 起跑帧，prerun 为负）。'
        : '点击跳转 · 时间为主时钟秒；地图不可信，仅显示速度类关键点。',
    ));
    if (moments.length === 0) {
      momSec.body.appendChild(this.makeNote(
        'note-info',
        trusted
          ? '两条轨迹全程很接近，未检测到显著差异点。'
          : '未检测到显著速度差异点（地图不可信时只显示速度类关键点）。',
      ));
    } else {
      for (const m of moments.slice(0, 2)) momSec.body.appendChild(this.makeMomentButton(m));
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
        for (const m of moments.slice(2)) moreBody.appendChild(this.makeMomentButton(m));
        moreFold.append(moreSum, moreBody);
        momSec.body.appendChild(moreFold);
      }
    }
    this.pane.appendChild(momSec.root);

    // 5. 细项与口径默认收起：原始物理读数仅同图可信时渲染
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
    detailBody.appendChild(this.makeHint(
      '摘要基于 ' + cmp.frames.length + ' 个抽样帧（峰值 / 平均为抽样估算）；逐帧差值见当前帧与悬停卡。',
    ));
    detailBody.appendChild(this.makeDualBar(
      '平均速度',
      avgSpdPair.cloneNode(true) as HTMLElement,
      cmp.summaryA.avgSpeed / maxAvgSpd,
      cmp.summaryB.avgSpeed / maxAvgSpd,
      colorA,
      colorB,
    ));
    if (trusted && retPair) {
      const retentionBar = this.makeDualBar(
        '机械能保持率',
        this.makePair([
          { key: 'A', color: colorA, value: retPair.aText, unit: '%' },
          { key: 'B', color: colorB, value: retPair.bText, unit: '%' },
        ], '/'),
        cmp.summaryA.energyRetentionPct / 100,
        cmp.summaryB.energyRetentionPct / 100,
        colorA,
        colorB,
      );
      retentionBar.title = '机械能保持率 = 1 − 总掉能 /（起始 ME + 总升能），clamp 0..100；依赖两轨共享的 yRef。';
      detailBody.appendChild(retentionBar);
      const peakPair = formatValuePair(cmp.summaryA.peakSpeed, cmp.summaryB.peakSpeed, 0);
      const horizPair = formatValuePair(cmp.summaryA.avgHorizSpeed, cmp.summaryB.avgHorizSpeed, 0);
      const kePair = formatValuePair(cmp.summaryA.avgKe / 1000, cmp.summaryB.avgKe / 1000, 1);
      const mePair = formatValuePair(cmp.summaryA.avgMe / 1000, cmp.summaryB.avgMe / 1000, 1);
      const lossPair = formatValuePair(cmp.summaryA.energyLoss / 1000, cmp.summaryB.energyLoss / 1000, 1);
      detailBody.append(
        this.makeKv('峰值速度', this.makePair([
          { key: 'A', color: colorA, value: peakPair.aText, unit: 'u/s' },
          { key: 'B', color: colorB, value: peakPair.bText, unit: 'u/s' },
        ], '/')),
        this.makeKv('平均水平速度', this.makePair([
          { key: 'A', color: colorA, value: horizPair.aText, unit: 'u/s' },
          { key: 'B', color: colorB, value: horizPair.bText, unit: 'u/s' },
        ], '/')),
        this.makeKv('平均比动能 KE', this.makePair([
          { key: 'A', color: colorA, value: kePair.aText, unit: 'k u²/s²' },
          { key: 'B', color: colorB, value: kePair.bText, unit: 'k u²/s²' },
        ], '/')),
        this.makeKv('平均比机械能 ME', this.makePair([
          { key: 'A', color: colorA, value: mePair.aText, unit: 'k u²/s²' },
          { key: 'B', color: colorB, value: mePair.bText, unit: 'k u²/s²' },
        ], '/')),
        this.makeKv('累计掉能', this.makePair([
          { key: 'A', color: colorA, value: lossPair.aText, unit: 'k u²/s²' },
          { key: 'B', color: colorB, value: lossPair.bText, unit: 'k u²/s²' },
        ], '/')),
        this.makeKv(
          '位置偏差（B 相对 A）',
          '平均 ' + formatFixed(cmp.avgDist3d, 0) + ' u · 峰值 ' + formatFixed(cmp.maxDist3d, 0) + ' u',
        ),
        this.makeKv(
          '视角差（B 相对 A）',
          '平均 ' + formatFixed(cmp.avgAngleDeltaDeg, 1) + '° · 峰值 ' + formatFixed(cmp.maxAngleDeltaDeg, 0) + '°',
        ),
        this.makeKv('平均 |高度差|（B 相对 A）', formatFixed(cmp.avgAbsUp, 0) + ' u'),
        this.makeKv('平均 |左右差|（B 相对 A）', formatFixed(cmp.avgAbsRight, 0) + ' u'),
        this.makeHint(
          '位置偏差为 3D 距离均值/峰值；视角差 = hypot(偏航差, 俯仰差)，是合成的综合角而非 3D 球面夹角（均为抽样估算）。'
            + ' 比动能 KE = ½v²；比机械能 ME = KE + PE，PE = g(y − yRef)（每单位质量）；g = '
            + formatFixed(cmp.gravity, 0) + ' u/s²；yRef 取两轨最低点共享零点；单位 k u²/s² = k·u²/s²（1k = 1000 u²/s²）。',
        ),
      );
    }
    detailBody.appendChild(this.makeHint(
      TIME_BASIS_NOTE + ' 明细中的 A/B 时长与能量差均为 B − A；A = 基准轨，B = 对比轨。u = Hammer / 起源地图单位。',
    ));
    detailFold.append(detailSum, detailBody);
    this.pane.appendChild(detailFold);

    // 6. 显示选项：默认折叠，避免设置项抢占首屏（鼠标锁定入口位于「当前帧」节标题）
    const optFold = document.createElement('details');
    optFold.className = 'fold cmp-options-fold';
    const optSum = document.createElement('summary');
    optSum.className = 'fold-title';
    const optName = document.createElement('span');
    optName.className = 'fold-name';
    optName.textContent = '显示选项';
    optSum.appendChild(optName);
    const optBody = document.createElement('div');
    optBody.className = 'fold-body';
    if (trusted) {
      optBody.appendChild(this.makeCheck('3D 当前帧偏差连线（A↔B 虚线）', this.show3d, (on) => {
        this.show3d = on;
        this.visuals.setEnabled(on);
      }));
    } else {
      const row = this.makeCheck('3D 偏差连线（地图不可信，已隐藏）', false, () => {});
      const inp = row.querySelector('input');
      if (inp) {
        inp.disabled = true;
        inp.checked = false;
      }
      row.classList.add('is-disabled');
      row.title = mapInfo?.mapStatus === 'different'
        ? '两条录像地图不同：3D 偏差连线已隐藏；A/B 两具状态模型仍会显示。'
        : '地图无法确认：3D 偏差连线已隐藏；勾选「两条录像来自同一地图」后可用。A/B 两具状态模型仍会显示。';
      optBody.appendChild(row);
    }
    optBody.appendChild(this.makeCheck('底部逐帧比对带', this.showStrip, (on) => {
      this.showStrip = on;
      this.syncStripVisibility();
    }));
    optFold.append(optSum, optBody);
    this.pane.appendChild(optFold);

    this.syncLockUi();
    this.updateCurrentReadout();
    // 7. 图例与读法
    this.pane.appendChild(this.buildLegend(trusted));
  }

  private makeMomentButton(m: CompareMoment): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cmp-moment-btn is-' + m.severity;
    const tSpan = document.createElement('span');
    tSpan.className = 'cmp-moment-t';
    const timeText = formatClockSeconds(m.clockTimeA);
    tSpan.textContent = timeText;
    const lSpan = document.createElement('span');
    lSpan.className = 'cmp-moment-label';
    lSpan.textContent = m.label;
    const dSpan = document.createElement('span');
    dSpan.className = 'cmp-moment-detail';
    dSpan.textContent = m.detail;
    btn.title = '主时钟 ' + timeText + '（0 = 起跑帧，prerun 为负）· ' + m.label + '（' + m.detail + '）；点击跳到此帧';
    btn.append(tSpan, lSpan, dSpan);
    btn.onclick = () => this.callbacks.onSeek(m.clockTimeA);
    return btn;
  }

  private updateCurrentReadout(): void {
    const ref = this.nowReadoutEl;
    if (!ref) return;
    const cmp = this.comparison;
    const f = this.lastFrame;
    const keys = ['speed', 'time', 'energy'] as const;
    if (!this.active || !cmp || !f) {
      for (const side of ['A', 'B'] as const) {
        ref.speed[side].textContent = NOT_AVAILABLE_TEXT;
        ref.speed[side].className = 'cmp-now-cell is-speed';
      }
      for (const key of keys) {
        const rowRef = ref.rows[key];
        rowRef.row.hidden = key === 'energy';
        for (const side of ['A', 'B'] as const) {
          rowRef.values[side].textContent = NOT_AVAILABLE_TEXT;
          rowRef.values[side].className = 'cmp-now-cell';
        }
      }
      return;
    }
    const modelA = formatCompareHover('A', f, cmp.alignMode, this.spatialTrusted);
    const modelB = formatCompareHover('B', f, cmp.alignMode, this.spatialTrusted);
    ref.speed.A.textContent = modelA.currentSpeed;
    ref.speed.B.textContent = modelB.currentSpeed;
    const rowsBySide = {
      A: new Map(modelA.rows.map((row) => [row.key, row])),
      B: new Map(modelB.rows.map((row) => [row.key, row])),
    };
    for (const key of keys) {
      const rowA = rowsBySide.A.get(key);
      const rowB = rowsBySide.B.get(key);
      const rowRef = ref.rows[key];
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
  }
  private mapGateText(info: ReplayMapInfo | null): string {
    if (info?.mapStatus === 'different') return '两条录像地图不同';
    return '无法确认两条录像来自同一地图（.rec / V2 不记录地图名）';
  }

  private alignModeHint(mode: CompareAlignMode): string {
    if (mode === 'spatial') return '同一位置 · 在 B 的路线中找离 A 当前帧最近的一帧（需同图）。';
    if (mode === 'time') return '同一时刻 · 按各自起跑后的相对时间对照，不比较谁先到。';
    return '同一进度 · 按各自已跑路程的百分比对照。';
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
      chip.title = '同图判定只比较录像头部的 map 字段，未校验风格、轨道或阶段是否一致；位置、视角、机械能可比。';
      return { chip, extra: null };
    }
    if (info.mapStatus === 'different') {
      chip.classList.add('is-warn');
      chip.textContent = '地图不同 · 仅比时间/速度/进度';
      chip.title = 'A 地图：' + formatMapName(info.mapA) + ' · B 地图：' + formatMapName(info.mapB)
        + '；位置偏差、视角差、机械能与 3D 连线已隐藏，「同一位置」不可用。';
      const sub = document.createElement('div');
      sub.className = 'cmp-map-sub';
      sub.textContent = 'A ' + formatMapName(info.mapA) + ' · B ' + formatMapName(info.mapB);
      return { chip, extra: sub };
    }
    if (trusted) {
      chip.classList.add('is-ok');
      chip.textContent = '地图未知 · 已确认同图';
      chip.title = '已手动确认两条录像来自同一地图：启用位置、朝向与机械能对比（非自动识别）。';
      return { chip, extra: null };
    }
    chip.classList.add('is-warn');
    chip.textContent = '地图未知 · 未确认同图';
    chip.title = 'A 地图：' + formatMapName(info.mapA) + ' · B 地图：' + formatMapName(info.mapB)
      + '；未确认同图时位置偏差、视角差、机械能/掉能与 3D 连线已隐藏，「同一位置」不可用。勾选下方确认同图后启用。';
    const check = this.makeCheck('两条录像来自同一地图（手动确认）', this.mapConfirmSame, (on) => {
      this.mapConfirmSame = on;
      this.recompute();
    });
    return { chip, extra: check };
  }
  private buildLegend(trusted: boolean): HTMLElement {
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
    const trackA = this.tracks.find((t) => t.id === this.trackAId);
    const trackB = this.tracks.find((t) => t.id === this.trackBId);
    const colorA = trackA ? toHexColor(trackA.color) : '#e6c35c';
    const colorB = trackB ? toHexColor(trackB.color) : '#e8e8e4';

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
      'A = 基准，B = 对比；徽章始终在 3D 最上层，悬停或点击可看该轨当前速度与相对另一轨的逐帧差值。',
    ));

    const connectorColor = toHexColor(chooseSpatialConnectorColor(
      trackA?.color ?? 0xe6c35c,
      trackB?.color ?? 0xe8e8e4,
    ));
    const dash = document.createElement('span');
    dash.className = 'cmp-legend-dash' + (trusted ? '' : ' is-muted');
    dash.style.borderTopColor = connectorColor;
    body.appendChild(this.makeLegend(
      dash,
      '虚线 = 当前帧 B 相对 A 的位置偏差（自动避开 A/B 配色；仅同图可信时显示）。'
        + (trusted ? '' : '当前已隐藏。'),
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
      '快慢色带：绿 = B 更快（速度差 B − A > +25 u/s）；红 = B 更慢（< −25）；灰 = 持平（±25 u/s 内）。',
    ));

    if (trusted) {
      const lossMarks = document.createElement('span');
      lossMarks.className = 'cmp-legend-bands';
      for (const state of ['loss-warn', 'loss-err'] as const) {
        const sw = document.createElement('span');
        sw.className = 'cmp-swatch-band is-' + state;
        lossMarks.appendChild(sw);
      }
      body.appendChild(this.makeLegend(
        lossMarks,
        'B 掉能：橙 ≥1.5%，红 ≥5%（占共享机械能尺度 max(平均 ME_A, 平均 ME_B, 1e5)，抽样估算，仅同图可信时显示）。',
      ));
    }

    const pin = document.createElement('span');
    pin.className = 'cmp-legend-pin';
    body.appendChild(this.makeLegend(
      pin,
      '黄色标记 = 关键差异时刻（主时钟秒，0 = 起跑帧）；点击列表或色带标记跳帧。',
    ));

    const head = document.createElement('span');
    head.className = 'cmp-legend-playhead';
    body.appendChild(this.makeLegend(
      head,
      '白线 = 当前主时钟帧；点击色带跳到对应主时钟位置。',
    ));

    body.appendChild(this.makeHint(
      TIME_BASIS_NOTE + ' 单位：u = Hammer / 起源地图单位；速度 u/s；比动能与比机械能 k u²/s²（每单位质量）。'
        + 'A = 基准轨，B = 对比轨，带符号差值均为 B − A。',
    ));
    fold.append(sum, body);
    return fold;
  }

  private renderStrip(): void {
    this.stripHost.replaceChildren();
    this.stripHeadEl = null;

    const cmp = this.comparison;
    if (!cmp) return;

    this.stripHost.classList.toggle('collapsed', this.stripCollapsed);
    if (this.stripCollapsed) {
      const bar = document.createElement('div');
      bar.className = 'cmp-strip-mini';
      const title = document.createElement('span');
      title.className = 'cmp-mini-text';
      const pair = formatDurationPair(cmp.summaryA.duration, cmp.summaryB.duration, 2);
      const deltaPart = pair.verdict === 'unknown'
        ? '用时数据不可用'
        : '总差：' + pair.verdictText;
      title.textContent = '比对：A ' + cmp.trackAName + ' vs B ' + cmp.trackBName + '（' + deltaPart + '）'
        + (this.spatialTrusted ? '' : ' · 地图不可信，仅时间/速度');
      title.title = title.textContent;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small cmp-strip-toggle';
      btn.textContent = '展开比对带';
      btn.onclick = () => {
        this.stripCollapsed = false;
        this.cursorDirty = true;
        this.renderStrip();
        this.updateCursor(this.lastClockTime);
      };
      bar.append(title, btn);
      this.stripHost.appendChild(bar);
      return;
    }

    const right = document.createElement('div');
    right.className = 'cmp-lanes';

    const basis = document.createElement('div');
    basis.className = 'cmp-basis';
    basis.textContent = '横轴：主时钟秒（0 = 起跑帧，prerun 为负）';
    basis.title = TIME_BASIS_NOTE;

    const topRow = document.createElement('div');
    topRow.className = 'cmp-lanes-head';
    const ruler = document.createElement('div');
    ruler.className = 'cmp-ruler';
    const clockStart = cmp.clockStartA;
    const clockSpan = cmp.clockEndA - cmp.clockStartA;
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const sp = document.createElement('span');
      const clockSec = clockStart + (clockSpan * i) / ticks;
      sp.textContent = formatClockSeconds(clockSec);
      sp.title = '主时钟 ' + formatClockSeconds(clockSec) + '（0 = 起跑帧，prerun 为负）';
      ruler.appendChild(sp);
    }
    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'btn small cmp-strip-toggle';
    collapseBtn.textContent = '收起';
    collapseBtn.onclick = () => {
      this.stripCollapsed = true;
      this.renderStrip();
    };
    topRow.append(ruler);

    const trackArea = document.createElement('div');
    trackArea.className = 'cmp-track-area';

    // 轨 1：快慢色带（地图无关，始终显示）
    const paceRow = document.createElement('div');
    paceRow.className = 'cmp-lane-row';
    const paceLabel = document.createElement('span');
    paceLabel.className = 'cmp-lane-label';
    paceLabel.textContent = '快慢';
    paceLabel.title = '快慢色带：绿 = B 相对 A 更快（速度差 B − A > +25 u/s）；红 = B 相对 A 更慢（速度差 B − A < −25 u/s）；灰 = 差值 ≤25 u/s 持平（±25 u/s 内）。';
    const paceTrack = document.createElement('div');
    paceTrack.className = 'cmp-lane-track';
    for (const band of cmp.paceBands) {
      const seg = document.createElement('span');
      seg.className = 'cmp-seg is-' + band.state;
      seg.style.left = (band.startRatio * 100).toFixed(3) + '%';
      seg.style.width = Math.max(0.3, (band.endRatio - band.startRatio) * 100).toFixed(3) + '%';
      seg.title = band.state === 'faster'
        ? 'B 相对 A 更快：速度差（B − A） > +25 u/s'
        : band.state === 'slower'
          ? 'B 相对 A 更慢：速度差（B − A） < −25 u/s'
          : '持平：差值 ≤25 u/s（速度差 B − A 在 ±25 u/s 内）';
      paceTrack.appendChild(seg);
    }
    const pinMoments = this.spatialTrusted ? cmp.keyMoments : cmp.keyMoments.filter((m) => m.kind === 'speed');
    for (const m of pinMoments) {
      const pin = document.createElement('span');
      pin.className = 'cmp-pin';
      // 黄钉宽 8px、margin-left:-4px，中心对齐 ratio 位置；末端夹在 4px 内避免被色带 overflow:hidden 裁掉半颗。
      pin.style.left = 'clamp(4px, ' + (m.ratio * 100).toFixed(3) + '%, calc(100% - 4px))';
      pin.title = '主时钟 ' + formatClockSeconds(m.clockTimeA) + ' · '
        + m.label + '（' + m.detail + '）· 点击跳到该帧';
      pin.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onSeek(m.clockTimeA);
      });
      paceTrack.appendChild(pin);
    }
    paceRow.append(paceLabel, paceTrack);

    const lanesWrap = document.createElement('div');
    lanesWrap.className = 'cmp-lanes-stack';
    lanesWrap.append(paceRow);

    // 轨 2：B 掉能色带，仅地图可信时显示
    if (this.spatialTrusted) {
      const engRow = document.createElement('div');
      engRow.className = 'cmp-lane-row';
      const engLabel = document.createElement('span');
      engLabel.className = 'cmp-lane-label';
      engLabel.textContent = 'B 掉能';
      engLabel.title = 'B 掉能色带：B 在窗口内的掉能占共享机械能尺度 max(平均 ME_A, 平均 ME_B, 1e5) 的抽样估算；橙 ≥1.5%，红 ≥5%；仅同图可信时显示。';
      const engTrack = document.createElement('div');
      engTrack.className = 'cmp-lane-track';
      for (const band of cmp.energyLossBands) {
        const seg = document.createElement('span');
        seg.className = 'cmp-seg is-loss-' + band.severity;
        seg.style.left = (band.startRatio * 100).toFixed(3) + '%';
        seg.style.width = Math.max(0.8, (band.endRatio - band.startRatio) * 100).toFixed(3) + '%';
        seg.title = 'B 窗口内掉能 ' + formatFixed(band.lossPct, 1) + '%（占共享机械能尺度 max(平均 ME_A, 平均 ME_B, 1e5)，抽样估算）';
        engTrack.appendChild(seg);
      }
      engRow.append(engLabel, engTrack);
      lanesWrap.appendChild(engRow);
    }

    const head = document.createElement('div');
    head.className = 'cmp-playhead';
    this.stripHeadEl = head;
    lanesWrap.appendChild(head);

    lanesWrap.addEventListener('click', (e) => {
      const rect = paceTrack.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const targetTime = cmp.clockStartA + ratio * (cmp.clockEndA - cmp.clockStartA);
      this.callbacks.onSeek(targetTime);
    });

    trackArea.appendChild(lanesWrap);
    right.append(basis, topRow, trackArea);
    this.stripHost.append(right, collapseBtn);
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
  private makeTrackSelect(
    labelText: string,
    dotColor: string,
    selectedId: string,
    onChange: (id: string) => void,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'field';
    const label = document.createElement('span');
    label.className = 'field-label cmp-pick-label';
    const dot = document.createElement('i');
    dot.className = 'cmp-swatch';
    dot.style.background = dotColor;
    label.append(dot, document.createTextNode(labelText));
    const sel = document.createElement('select');
    sel.className = 'field-select cmp-pick-select';
    for (const t of this.tracks) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      if (t.id === selectedId) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.onchange = () => onChange(sel.value);
    row.append(label, sel);
    return row;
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

  private makeDualBar(
    label: string,
    valNode: HTMLElement,
    ratioA: number,
    ratioB: number,
    colorA: string,
    colorB: string,
  ): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cmp-bar-item';
    const head = document.createElement('div');
    head.className = 'kv';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = label;
    const v = document.createElement('span');
    v.className = 'v mono';
    v.appendChild(valNode);
    head.append(k, v);

    const trackA = document.createElement('div');
    trackA.className = 'cmp-bar-track';
    const fillA = document.createElement('div');
    fillA.className = 'cmp-bar-fill is-a';
    fillA.style.width = Math.max(2, Math.min(100, ratioA * 100)).toFixed(1) + '%';
    fillA.style.background = colorA;
    trackA.appendChild(fillA);

    const trackB = document.createElement('div');
    trackB.className = 'cmp-bar-track';
    const fillB = document.createElement('div');
    fillB.className = 'cmp-bar-fill is-b';
    fillB.style.width = Math.max(2, Math.min(100, ratioB * 100)).toFixed(1) + '%';
    fillB.style.background = colorB;
    trackB.appendChild(fillB);

    wrap.append(head, trackA, trackB);
    return wrap;
  }

  private makeKv(key: string, val: string | HTMLElement): HTMLElement {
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
    detail: string,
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
    d.textContent = detail;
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
