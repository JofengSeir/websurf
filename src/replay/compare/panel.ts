/**
 * 录像比对面板（右侧 `VW-05` 比对页签 + 底部可收起双轨比对带）。
 *
 * 地图可信度门控：仅地图相同（same）或用户手动确认同图的未知图（unknown）才显示位置、朝向、机械能/掉能与
 * 3D 偏差连线；地图不同（different）或未确认时降级为地图无关指标（总耗时、平均速度、速度差、快慢色带）。
 * 所有读数经 format.ts 统一舍入并标明主体（A 基准 / B 对比，差值 B − A）与单位；比对横轴为
 * A 正式跑段秒（0 = 起跑，不含 prerun），与底部含 prerun 的主时钟区分。
 */
import type { Track } from '../types.js';
import {
  compareFrameAtClockTime,
  computeReplayComparison,
  displayAngleDeltaDeg,
  resolveReplayMapInfo,
  type CompareAlignMode,
  type CompareFrame,
  type ReplayComparison,
  type ReplayMapInfo,
  type ReplayMapStatus,
} from './metrics.js';
import {
  formatDeltaEnergyPct,
  formatDurationPair,
  formatFixed,
  formatMapName,
  formatRunSeconds,
  formatValuePair,
  roundTo,
} from './format.js';
import { chooseSpatialConnectorColor, type CompareVisuals } from './visuals.js';

export interface ComparePanelCallbacks {
  onSeek: (clockTimeSec: number) => void;
  onComparisonChanged?: (cmp: ReplayComparison | null) => void;
}

const ALIGN_MODES: readonly { mode: CompareAlignMode; label: string; title: string }[] = [
  { mode: 'spatial', label: '最近点', title: '最近点对齐：取与 A 当前帧 3D 位置最近的 B 帧（需同图可信；不可信时禁用）。' },
  { mode: 'time', label: '时间', title: '时间对齐：匹配同一相对时刻（各自正式跑段 0 = 起跑，不含 prerun；不比较先后）。' },
  { mode: 'progress', label: '进度', title: '进度对齐：按累计路程同比例匹配（各自轨迹的弧长进度百分比）。' },
];

const TIME_BASIS_NOTE = '比对时间口径：A 正式跑段秒（0 = 起跑，不含 prerun）；底部时间轴为主时钟（含 prerun）。';

function toHexColor(color: number): string {
  return '#' + (color & 0xffffff).toString(16).padStart(6, '0');
}

/** 按轨道色亮度挑深/浅墨色，和 3D 徽章的高对比字母保持一致。 */
function inkFor(hexColor: string): string {
  const value = Number.parseInt(hexColor.slice(1), 16);
  if (!Number.isFinite(value)) return '#ffffff';
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#101012' : '#ffffff';
}

interface PairItem {
  key: 'A' | 'B';
  color: string;
  value: string;
  unit?: string;
}

export class ComparePanel {
  private tracks: readonly Track[] = [];
  private trackAId = '';
  private trackBId = '';
  private alignMode: CompareAlignMode = 'spatial';
  private show3d = true;
  private showStrip = true;
  private stripCollapsed = false;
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

  // 底部比对带实时节点引用（每帧只改这几个文本与 1 根播放头 left，零重建 DOM）
  private stripDeltaEl: HTMLElement | null = null;
  private stripSpeedEl: HTMLElement | null = null;
  private stripPosEl: HTMLElement | null = null;
  private stripPhysEl: HTMLElement | null = null;
  private stripHeadEl: HTMLElement | null = null;

  constructor(
    private readonly pane: HTMLElement,
    private readonly stripHost: HTMLElement,
    private readonly visuals: CompareVisuals,
    private readonly callbacks: ComparePanelCallbacks,
  ) {
    this.render();
  }

  get currentComparison(): ReplayComparison | null {
    return this.comparison;
  }

  setActive(on: boolean): void {
    this.active = on;
    this.visuals.setActive(on);
    this.syncStripVisibility();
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
    if (!cmp) return;
    if (!this.active) {
      this.cursorDirty = true;
      return;
    }
    if (!this.cursorDirty && clockTime === this.lastAppliedTime) return;

    const f = compareFrameAtClockTime(cmp, clockTime);
    this.visuals.updateCursor(clockTime, f);
    if (!f) return;
    this.paintLiveReadout(f);
    if (this.stripHeadEl) {
      const span = cmp.clockEndA - cmp.clockStartA;
      const ratio = span > 1e-6 ? Math.max(0, Math.min(1, (clockTime - cmp.clockStartA) / span)) : f.ratio;
      this.stripHeadEl.style.setProperty('--cmp-ratio', ratio.toFixed(4));
    }
    this.lastAppliedTime = clockTime;
    this.cursorDirty = false;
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

  private paintLiveReadout(f: CompareFrame): void {
    const mode: CompareAlignMode = this.comparison?.alignMode ?? 'time';
    if (this.stripDeltaEl) {
      if (mode === 'time') {
        // 时间对齐取的是同一相对时刻，两侧时间差只剩最近帧的采样残差，不能写成谁领先/落后。
        this.setText(this.stripDeltaEl, '同一时刻对齐（不比较先后）');
        this.setClass(this.stripDeltaEl, 'cmp-live-main');
      } else {
        const where = mode === 'spatial' ? '同位置' : '同进度';
        // CompareFrame 只存 relTimeA 与 deltaTime（= relTimeB − relTimeA），由此还原 B 的相对秒。
        const tp = formatValuePair(f.relTimeA, f.relTimeA + f.deltaTime, 2);
        const times = 'A ' + tp.aText + 's · B ' + tp.bText + 's';
        if (!tp.available) {
          this.setText(this.stripDeltaEl, '用时数据不可用');
          this.setClass(this.stripDeltaEl, 'cmp-live-main');
        } else if (tp.deltaValue === 0) {
          this.setText(this.stripDeltaEl, where + '到达时间相同（' + times + '）');
          this.setClass(this.stripDeltaEl, 'cmp-live-main');
        } else if (tp.deltaValue > 0) {
          this.setText(this.stripDeltaEl, 'B 落后 A ' + tp.deltaAbsText + ' s（' + where + '）· ' + times);
          this.setClass(this.stripDeltaEl, 'cmp-live-main is-err');
        } else {
          this.setText(this.stripDeltaEl, 'B 领先 A ' + tp.deltaAbsText + ' s（' + where + '）· ' + times);
          this.setClass(this.stripDeltaEl, 'cmp-live-main is-ok');
        }
      }
    }
    if (this.stripSpeedEl) {
      const sp = formatValuePair(f.speedA, f.speedB, 0);
      this.setText(
        this.stripSpeedEl,
        sp.available
          ? '速度差（B − A） ' + sp.deltaText + ' u/s · A ' + sp.aText + ' · B ' + sp.bText + ' u/s'
          : '速度差（B − A） —',
      );
    }
    if (this.stripPosEl) {
      const up = roundTo(f.deltaUp, 0);
      const right = roundTo(f.deltaRight, 0);
      const upText = up > 0 ? '偏高 ' + formatFixed(up, 0) + ' u' : up < 0 ? '偏低 ' + formatFixed(-up, 0) + ' u' : '同高';
      const rightText = right > 0 ? '偏右 ' + formatFixed(right, 0) + ' u' : right < 0 ? '偏左 ' + formatFixed(-right, 0) + ' u' : '居中';
      this.setText(
        this.stripPosEl,
        '位置：B ' + upText + ' · ' + rightText + ' · 视角差 ' + formatFixed(displayAngleDeltaDeg(f.deltaYawDeg, f.deltaPitchDeg), 0) + '°',
      );
    }
    if (this.stripPhysEl) {
      this.setText(this.stripPhysEl, '机械能差（B − A） ' + formatDeltaEnergyPct(f.deltaMePct, 1));
    }
  }

  private setText(el: HTMLElement, text: string): void {
    if (el.textContent !== text) el.textContent = text;
  }

  private setClass(el: HTMLElement, className: string): void {
    if (el.className !== className) el.className = className;
  }

  private render(): void {
    this.renderPane();
    this.renderStrip();
    this.syncStripVisibility();
  }

  private renderPane(): void {
    this.pane.replaceChildren();
    if (this.tracks.length < 2) {
      const sec = this.makeSec('双轨比对');
      sec.body.appendChild(this.makeNote(
        'note-info',
        '请在「记录」页导入至少 2 条 .replay / .rec 记录。加载后可按真实帧位置、朝向、速度与机械能逐帧对比。',
      ));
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

    // 1. 轨道与对齐选择
    const pickSec = this.makeSec('轨道与对齐');
    pickSec.body.appendChild(this.makeTrackSelect('基准 A', colorA, this.trackAId, (id) => {
      this.trackAId = id;
      if (this.trackBId === id) this.trackBId = this.tracks.find((t) => t.id !== id)?.id ?? '';
      this.mapConfirmSame = false;
      this.rememberTrackState();
      this.recompute();
    }));
    pickSec.body.appendChild(this.makeTrackSelect('对比 B', colorB, this.trackBId, (id) => {
      this.trackBId = id;
      if (this.trackAId === id) this.trackAId = this.tracks.find((t) => t.id !== id)?.id ?? '';
      this.mapConfirmSame = false;
      this.rememberTrackState();
      this.recompute();
    }));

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
        ? '最近点对齐不可用：' + this.mapGateText(mapInfo) + '。已回退为时间对齐。'
        : item.title;
      if (disabled) btn.setAttribute('aria-label', item.label + '对齐（不可用）');
      btn.onclick = () => {
        if (this.alignMode === item.mode) return;
        this.alignMode = item.mode;
        this.recompute();
      };
      wrap.appendChild(btn);
      alignRow.appendChild(wrap);
    }
    pickSec.body.appendChild(alignRow);
    pickSec.body.appendChild(this.makeHint(this.alignModeHint(effectiveMode, trusted, mapInfo)));
    pickSec.body.appendChild(this.makeHint(TIME_BASIS_NOTE));
    this.pane.appendChild(pickSec.root);

    if (mapInfo) this.pane.appendChild(this.buildMapSection(mapInfo, trusted));

    const cmp = this.comparison;
    if (!cmp) {
      const sec = this.makeSec('逐帧比对');
      sec.body.appendChild(this.makeNote('note-warn', '至少一条轨迹的有效帧不足，无法计算逐帧比对。'));
      this.pane.appendChild(sec.root);
      return;
    }

    // 2. 总评与核心对比条（判词与 A/B 时长由同一组舍入整数推导）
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
    sumSec.body.appendChild(this.makeHint(
      '摘要基于 ' + cmp.frames.length + ' 个抽样帧（峰值 / 平均为抽样估算）；逐帧实时读数更精细。',
    ));

    const avgSpd = formatValuePair(cmp.summaryA.avgSpeed, cmp.summaryB.avgSpeed, 0);
    const maxAvgSpd = Math.max(cmp.summaryA.avgSpeed, cmp.summaryB.avgSpeed, 1);
    sumSec.body.appendChild(this.makeDualBar(
      '平均速度',
      this.makePair([
        { key: 'A', color: colorA, value: avgSpd.aText, unit: 'u/s' },
        { key: 'B', color: colorB, value: avgSpd.bText, unit: 'u/s' },
      ], '/'),
      cmp.summaryA.avgSpeed / maxAvgSpd,
      cmp.summaryB.avgSpeed / maxAvgSpd,
      colorA,
      colorB,
    ));
    sumSec.body.appendChild(this.makeKv(
      '速度差（B − A）· 摘要均值',
      avgSpd.deltaText + ' u/s',
    ));

    if (trusted) {
      const retPair = formatValuePair(cmp.summaryA.energyRetentionPct, cmp.summaryB.energyRetentionPct, 1);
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
      sumSec.body.appendChild(retentionBar);
      sumSec.body.appendChild(this.makeKv(
        '机械能保持率差（B − A）',
        retPair.deltaText + ' 个百分点',
      ));
      sumSec.body.appendChild(this.makeKv(
        '位置偏差 平均 / 峰值（B 相对 A）',
        '平均 ' + formatFixed(cmp.avgDist3d, 0) + ' u · 峰值 ' + formatFixed(cmp.maxDist3d, 0) + ' u',
      ));
      const angleRow = this.makeKv(
        '视角差 平均 / 峰值（B 相对 A，偏航 / 俯仰合成）',
        '平均 ' + formatFixed(cmp.avgAngleDeltaDeg, 1) + '° · 峰值 ' + formatFixed(cmp.maxAngleDeltaDeg, 0) + '°',
      );
      angleRow.title = '视角差 = hypot(偏航差, 俯仰差)：是偏航 / 俯仰合成的综合角，不是 3D 球面夹角；平均 / 峰值为抽样估算。';
      sumSec.body.appendChild(angleRow);
    }
    sumSec.body.appendChild(this.makeHint(
      'A = 基准轨，B = 对比轨；带符号差值均为 B − A（时间差正 = B 更慢，速度差正 = B 更快，机械能差正 = B 更高）。u = Hammer / 起源地图单位。',
    ));
    this.pane.appendChild(sumSec.root);

    // 3. 物理细项折叠：仅同图可信时渲染（不可信地图连原始能量读数也不得出现）
    if (trusted) {
      const fold = document.createElement('details');
      fold.className = 'fold';
      const sum = document.createElement('summary');
      sum.className = 'fold-title';
      sum.textContent = '动能与机械能细项';
      sum.title = '比动能 KE = ½v²；比机械能 ME = KE + PE，PE = g(y − yRef)；yRef 取两轨最低点共享零点；g = '
        + formatFixed(cmp.gravity, 0) + ' u/s²。';
      const fBody = document.createElement('div');
      fBody.className = 'fold-body';
      const peakPair = formatValuePair(cmp.summaryA.peakSpeed, cmp.summaryB.peakSpeed, 0);
      const horizPair = formatValuePair(cmp.summaryA.avgHorizSpeed, cmp.summaryB.avgHorizSpeed, 0);
      const kePair = formatValuePair(cmp.summaryA.avgKe / 1000, cmp.summaryB.avgKe / 1000, 1);
      const mePair = formatValuePair(cmp.summaryA.avgMe / 1000, cmp.summaryB.avgMe / 1000, 1);
      const lossPair = formatValuePair(cmp.summaryA.energyLoss / 1000, cmp.summaryB.energyLoss / 1000, 1);
      fBody.append(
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
          '平均 |高度差|（B 相对 A）',
          formatFixed(cmp.avgAbsUp, 0) + ' u',
        ),
        this.makeKv(
          '平均 |左右差|（B 相对 A）',
          formatFixed(cmp.avgAbsRight, 0) + ' u',
        ),
        this.makeHint(
          '比动能 KE = ½v²；比机械能 ME = KE + PE，PE = g(y − yRef)（每单位质量）；g = '
            + formatFixed(cmp.gravity, 0) + ' u/s²；yRef 取两轨最低点共享零点（yRef = min(A, B)）；'
            + '单位 k u²/s² = k·u²/s²（每单位质量，1k = 1000 u²/s²）。',
        ),
      );
      fold.append(sum, fBody);
      this.pane.appendChild(fold);
    }

    // 4. 关键差异时刻（点击直接跳到主时钟对应帧）
    const momSec = this.makeSec('关键差异时刻');
    const moments = trusted ? cmp.keyMoments : cmp.keyMoments.filter((m) => m.kind === 'speed');
    momSec.body.appendChild(this.makeHint('时刻 = A 正式跑段秒（0 = 起跑，不含 prerun）；点击跳到主时钟对应帧。'));
    if (!trusted) {
      momSec.body.appendChild(this.makeHint('地图不可信：仅显示速度类关键点，空间、角度与掉能关键点已隐藏。', true));
    }
    if (moments.length === 0) {
      momSec.body.appendChild(this.makeNote(
        'note-info',
        trusted
          ? '两条轨迹全程高度接近，未检测到显著差异点。'
          : '未检测到显著速度差异点（地图不可信时只显示速度类关键点）。',
      ));
    } else {
      for (const m of moments) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cmp-moment-btn is-' + m.severity;
        const tSpan = document.createElement('span');
        tSpan.className = 'cmp-moment-t';
        const timeText = formatRunSeconds(m.relTimeA, 2);
        tSpan.textContent = timeText;
        const lSpan = document.createElement('span');
        lSpan.className = 'cmp-moment-label';
        lSpan.textContent = m.label;
        const dSpan = document.createElement('span');
        dSpan.className = 'cmp-moment-detail';
        dSpan.textContent = m.detail;
        btn.title = 'A 正式跑段 ' + timeText + '（0 = 起跑，不含 prerun）· ' + m.label + '（' + m.detail + '）；点击跳到此帧';
        btn.append(tSpan, lSpan, dSpan);
        btn.onclick = () => this.callbacks.onSeek(m.clockTimeA);
        momSec.body.appendChild(btn);
      }
    }
    this.pane.appendChild(momSec.root);

    // 5. 显示开关：不可信地图时连线强制隐藏并禁用勾选（模型仍显示）
    const optSec = this.makeSec('呈现开关');
    if (trusted) {
      optSec.body.appendChild(this.makeCheck('3D 当前帧偏差连线（A↔B 虚线）', this.show3d, (on) => {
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
      optSec.body.appendChild(row);
    }
    optSec.body.appendChild(this.makeCheck('底部逐帧比对带', this.showStrip, (on) => {
      this.showStrip = on;
      this.syncStripVisibility();
    }));
    this.pane.appendChild(optSec.root);

    // 6. 图例与读法
    this.pane.appendChild(this.buildLegend(trusted));
  }

  private mapGateText(info: ReplayMapInfo | null): string {
    if (info?.mapStatus === 'different') return '两条录像地图不同';
    return '无法确认两条录像来自同一地图（.rec / V2 不记录地图名）';
  }

  private alignModeHint(mode: CompareAlignMode, trusted: boolean, info: ReplayMapInfo | null): string {
    if (mode === 'spatial') {
      return '当前对齐：最近点（在 B 的路线顺序窗口内取与 A 当前帧 3D 位置最近的帧）。';
    }
    const why = info?.mapStatus === 'different' ? '地图不同' : '地图不可信';
    if (mode === 'time') {
      const base = '当前对齐：时间（同一相对时刻匹配，不比较先后；各自正式跑段 0 = 起跑，不含 prerun）';
      if (!trusted) {
        const fellBack = this.alignMode === 'spatial' ? '，已从最近点偏好回退' : '';
        return base + '；' + why + '，最近点已禁用' + fellBack + '。';
      }
      return base + '。';
    }
    return trusted
      ? '当前对齐：进度（按各自轨迹的弧长进度百分比匹配）。'
      : '当前对齐：进度（' + why + '，最近点已禁用；按各自轨迹的弧长进度百分比匹配）。';
  }

  private buildMapSection(info: ReplayMapInfo, trusted: boolean): HTMLElement {
    const sec = this.makeSec('地图与可比性');
    sec.body.appendChild(this.makeKv('A 地图', formatMapName(info.mapA)));
    sec.body.appendChild(this.makeKv('B 地图', formatMapName(info.mapB)));
    if (info.mapStatus === 'same') {
      sec.body.appendChild(this.makeNote(
        'note-info',
        '地图相同（' + formatMapName(info.mapA) + '）：位置偏差、视角差、机械能与掉能对比可信。',
      ));
      sec.body.appendChild(this.makeHint('同图判定只比较录像头部的 map 字段，未校验风格、轨道或阶段是否一致。'));
    } else if (info.mapStatus === 'different') {
      sec.body.appendChild(this.makeNote(
        'note-warn',
        '两条录像地图不同：已隐藏位置偏差、视角差、机械能/掉能与 3D 偏差连线，仅保留时间、速度与进度对比；最近点对齐不可用。',
      ));
    } else {
      if (trusted) {
        sec.body.appendChild(this.makeNote(
          'note-info',
          '已手动确认两条录像来自同一地图：启用位置、朝向与机械能对比（非自动识别）。',
        ));
      } else {
        sec.body.appendChild(this.makeNote(
          'note-warn',
          '无法确认两条录像来自同一地图（.rec 与 V2 .replay 不记录地图名）：当前仅显示时间、速度与进度对比，位置、朝向与机械能对比已隐藏；勾选下方确认同图后启用。',
        ));
      }
      sec.body.appendChild(this.makeCheck('两条录像来自同一地图（手动确认）', this.mapConfirmSame, (on) => {
        this.mapConfirmSame = on;
        this.recompute();
      }));
    }
    return sec.root;
  }

  private buildLegend(trusted: boolean): HTMLElement {
    const sec = this.makeSec('图例与读法');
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
    sec.body.appendChild(this.makeLegend(
      letters,
      '头顶字母徽章：A = 基准模型，B = 对比模型（轨道色圆底）。两具模型始终显示，只有偏差连线受地图可信度门控。',
    ));

    const connectorColor = toHexColor(chooseSpatialConnectorColor(
      trackA?.color ?? 0xe6c35c,
      trackB?.color ?? 0xe8e8e4,
    ));
    const dash = document.createElement('span');
    dash.className = 'cmp-legend-dash' + (trusted ? '' : ' is-muted');
    dash.style.borderTopColor = connectorColor;
    sec.body.appendChild(this.makeLegend(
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
    sec.body.appendChild(this.makeLegend(
      paceMarks,
      '快慢色带：绿 = B 相对 A 更快（速度差 B − A > +25 u/s）；红 = B 相对 A 更慢（速度差 B − A < −25 u/s）；灰 = 差值 ≤25 u/s 持平（±25 u/s 内）。',
    ));

    if (trusted) {
      const lossMarks = document.createElement('span');
      lossMarks.className = 'cmp-legend-bands';
      for (const state of ['loss-warn', 'loss-err'] as const) {
        const sw = document.createElement('span');
        sw.className = 'cmp-swatch-band is-' + state;
        lossMarks.appendChild(sw);
      }
      sec.body.appendChild(this.makeLegend(
        lossMarks,
        'B 掉能色带：橙 = B 在窗口内的掉能占共享机械能尺度 max(平均 ME_A, 平均 ME_B, 1e5) ≥1.5%，红 = ≥5%（基于抽样帧的估算，仅同图可信时显示）。',
      ));

      const pin = document.createElement('span');
      pin.className = 'cmp-legend-pin';
      sec.body.appendChild(this.makeLegend(
        pin,
        '黄钉 = 关键差异时刻（A 正式跑段秒，0 = 起跑，不含 prerun）；点击列表或色带钉跳到该帧。',
      ));
    }

    const head = document.createElement('span');
    head.className = 'cmp-legend-playhead';
    sec.body.appendChild(this.makeLegend(
      head,
      '白线 = 当前主时钟帧（含 prerun）；点击色带按 A 正式跑段秒换算后跳帧。',
    ));

    sec.body.appendChild(this.makeHint(
      '单位：u = Hammer / 起源地图单位；速度 u/s；比动能与比机械能 k u²/s²（每单位质量，1k = 1000 u²/s²）。A = 基准轨，B = 对比轨，带符号差值均为 B − A。',
    ));
    return sec.root;
  }

  private renderStrip(): void {
    this.stripHost.replaceChildren();
    this.stripDeltaEl = null;
    this.stripSpeedEl = null;
    this.stripPosEl = null;
    this.stripPhysEl = null;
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

    const left = document.createElement('div');
    left.className = 'cmp-live';
    this.stripDeltaEl = document.createElement('div');
    this.stripDeltaEl.className = 'cmp-live-main';
    this.stripDeltaEl.textContent = '—';
    this.stripSpeedEl = document.createElement('div');
      this.stripSpeedEl.className = 'cmp-live-sub';
      this.stripSpeedEl.textContent = '速度差（B − A） —';
      this.stripSpeedEl.title = '速度差 = B − A（逐帧，速度取整到 0 位；差值由已显示的 A/B 值相减）。';
      left.append(this.stripDeltaEl, this.stripSpeedEl);
      if (this.spatialTrusted) {
        this.stripPosEl = document.createElement('div');
        this.stripPosEl.className = 'cmp-live-sub';
        this.stripPosEl.textContent = '位置：B —';
        this.stripPosEl.title = '位置：B 相对 A 的偏高 / 偏低、偏右 / 偏左（u）；视角差 = 先对偏航差、俯仰差各取整到 0°，再取 hypot 并取整（综合角，不是 3D 球面夹角）。';
        this.stripPhysEl = document.createElement('div');
        this.stripPhysEl.className = 'cmp-live-sub';
        this.stripPhysEl.textContent = '机械能差（B − A） —';
        this.stripPhysEl.title = '机械能差 =（B 的比机械能 − A 的比机械能）/ max(|A|, 1e4) × 100%，基于两轨共享 yRef 的比机械能。';
        left.append(this.stripPosEl, this.stripPhysEl);
      }

    const right = document.createElement('div');
    right.className = 'cmp-lanes';

    const basis = document.createElement('div');
    basis.className = 'cmp-basis';
    basis.textContent = '横轴：A 正式跑段秒（0 = 起跑）';
    basis.title = '比对带横轴使用 A 正式跑段相对秒（0 = 起跑，不含 prerun）；底部时间轴显示的是含 prerun 的主时钟。';

    const topRow = document.createElement('div');
    topRow.className = 'cmp-lanes-head';
    const ruler = document.createElement('div');
    ruler.className = 'cmp-ruler';
    const dur = cmp.summaryA.duration;
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const sp = document.createElement('span');
      const sec = (dur * i) / ticks;
      sp.textContent = formatRunSeconds(sec, 1);
      sp.title = 'A 正式跑段 ' + formatRunSeconds(sec, 2) + '（0 = 起跑，不含 prerun）';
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
    paceRow.append(paceLabel, paceTrack);

    const lanesWrap = document.createElement('div');
    lanesWrap.className = 'cmp-lanes-stack';
    lanesWrap.append(paceRow);

    // 轨 2：B 掉能色带 + 关键差异黄钉，仅地图可信时显示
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
      for (const m of cmp.keyMoments) {
        const pin = document.createElement('span');
        pin.className = 'cmp-pin';
        // 黄钉宽 8px、margin-left:-4px，中心对齐 ratio 位置；末端夹在 4px 内避免被色带 overflow:hidden 裁掉半颗。
        pin.style.left = 'clamp(4px, ' + (m.ratio * 100).toFixed(3) + '%, calc(100% - 4px))';
        pin.title = 'A 正式跑段 ' + formatRunSeconds(m.relTimeA, 2) + '（0 = 起跑，不含 prerun）· '
          + m.label + '（' + m.detail + '）· 点击跳到该帧';
        pin.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onSeek(m.clockTimeA);
        });
        engTrack.appendChild(pin);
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
    this.stripHost.append(left, right, collapseBtn);
  }

  private makeSec(title: string): { root: HTMLElement; body: HTMLElement } {
    const root = document.createElement('div');
    root.className = 'sec';
    const h = document.createElement('div');
    h.className = 'sec-title';
    h.textContent = title;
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

  private makePair(items: readonly PairItem[], separator: string): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cmp-pair';
    items.forEach((item, index) => {
      if (index > 0) {
        const sep = document.createElement('span');
        sep.className = 'cmp-pair-sep';
        sep.textContent = separator;
        wrap.appendChild(sep);
      }
      const row = document.createElement('span');
      row.className = 'cmp-pair-item';
      const dot = document.createElement('i');
      dot.className = 'cmp-dot';
      dot.style.background = item.color;
      const key = document.createElement('span');
      key.className = 'cmp-pair-k';
      key.style.color = item.color;
      key.textContent = item.key;
      const value = document.createElement('span');
      value.className = 'cmp-pair-v';
      value.textContent = item.value;
      row.append(dot, key, value);
      if (item.unit) {
        const unit = document.createElement('span');
        unit.className = 'cmp-unit';
        unit.textContent = item.unit;
        row.appendChild(unit);
      }
      wrap.appendChild(row);
    });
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
