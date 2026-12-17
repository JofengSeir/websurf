/**
 * 录像比对面板（右侧 `VW-05` 比对页签 + 底部可收起双轨比对带）。
 *
 * 视觉严格遵循「导演工作台」规范：零圆角、1px 发丝线、中性灰阶主体 + 时间码黄 / 灰绿 / REC 红，
 * 字号与既有侧栏 / 底部信息条保持一致（11px–14px），不编造地图坡面名称，全部数据来自真实帧位置/朝向/速度/能量。
 */
import type { Track } from '../types.js';
import {
  computeReplayComparison,
  compareFrameAtClockTime,
  type CompareAlignMode,
  type CompareFrame,
  type ReplayComparison,
} from './metrics.js';
import type { CompareVisuals } from './visuals.js';

export interface ComparePanelCallbacks {
  onSeek: (clockTimeSec: number) => void;
  onComparisonChanged?: (cmp: ReplayComparison | null) => void;
}

const ALIGN_LABELS: readonly [CompareAlignMode, string][] = [
  ['spatial', '最近点'],
  ['time', '时间'],
  ['progress', '进度'],
];

function fmtSignedSec(v: number): string {
  const abs = Math.abs(v).toFixed(2);
  if (Math.abs(v) < 0.005) return '0.00 s';
  return v > 0 ? `+${abs} s` : `-${abs} s`;
}

function fmtSignedInt(v: number): string {
  const r = Math.round(v);
  if (r === 0) return '0';
  return r > 0 ? `+${r}` : String(r);
}

function fmtEnergyK(v: number): string {
  return `${(v / 1000).toFixed(0)}k`;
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
  private lastClockTime = 0;
  /** 时钟未跨越下一帧且比对结果/激活状态未变时跳过重复求值与 DOM 写入。 */
  private lastAppliedTime = Number.NaN;
  private cursorDirty = true;

  // 底部比对带实时节点引用（每帧只改这几个文本与 1 根播放头 left，零重建 DOM）
  private stripDeltaEl: HTMLElement | null = null;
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
    this.recompute();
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
    this.comparison = a && b && a.id !== b.id
      ? computeReplayComparison(a, b, this.alignMode)
      : null;
    this.visuals.setComparison(this.comparison, a?.color ?? 0xe6c35c, b?.color ?? 0xe8e8e4);
    this.visuals.setEnabled(this.show3d);
    this.visuals.setActive(this.active);
    this.callbacks.onComparisonChanged?.(this.comparison);
    this.render();
    this.cursorDirty = true;
    this.lastAppliedTime = Number.NaN;
    if (this.comparison) this.updateCursor(this.lastClockTime);
  }

  private syncStripVisibility(): void {
    const visible = this.active && this.showStrip && this.comparison !== null;
    this.stripHost.classList.toggle('hidden', !visible);
  }

  private paintLiveReadout(f: CompareFrame): void {
    if (this.stripDeltaEl) {
      const absT = Math.abs(f.deltaTime);
      if (absT < 0.005) {
        this.setText(this.stripDeltaEl, '持平 0.00s');
        this.setClass(this.stripDeltaEl, 'cmp-live-main');
      } else if (f.deltaTime > 0) {
        this.setText(this.stripDeltaEl, `落后 ${absT.toFixed(2)}s`);
        this.setClass(this.stripDeltaEl, 'cmp-live-main is-err');
      } else {
        this.setText(this.stripDeltaEl, `领先 ${absT.toFixed(2)}s`);
        this.setClass(this.stripDeltaEl, 'cmp-live-main is-ok');
      }
    }
    if (this.stripPosEl) {
      const ud = Math.abs(f.deltaUp) < 1 ? '同高' : `${f.deltaUp > 0 ? '偏高' : '偏低'} ${Math.round(Math.abs(f.deltaUp))}u`;
      const lr = Math.abs(f.deltaRight) < 1 ? '居中' : `${f.deltaRight > 0 ? '偏右' : '偏左'} ${Math.round(Math.abs(f.deltaRight))}u`;
      this.setText(this.stripPosEl, `${ud} · ${lr} · 视角 ${f.angleDeltaDeg.toFixed(0)}°`);
    }
    if (this.stripPhysEl) {
      const meSign = f.deltaMePct >= 0 ? '+' : '';
      this.setText(this.stripPhysEl, `速度 ${fmtSignedInt(f.deltaSpeed)} · 机械能 ${meSign}${f.deltaMePct.toFixed(1)}%`);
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
      const note = document.createElement('div');
      note.className = 'note note-info';
      note.textContent = '请在「记录」页导入至少 2 条 .replay / .rec 记录。加载后可按真实帧位置、朝向、速度与机械能逐帧对比。';
      sec.body.appendChild(note);
      this.pane.appendChild(sec.root);
      return;
    }

    // 1. 轨道与对齐选择
    const pickSec = this.makeSec('轨道与对齐');
    const colorOf = (id: string): string => {
      const track = this.tracks.find((t) => t.id === id);
      return track ? `#${(track.color & 0xffffff).toString(16).padStart(6, '0')}` : '#e6c35c';
    };
    pickSec.body.appendChild(this.makeTrackSelect('基准 A', colorOf(this.trackAId), this.trackAId, (id) => {
      this.trackAId = id;
      if (this.trackBId === id) this.trackBId = this.tracks.find((t) => t.id !== id)?.id ?? '';
      this.recompute();
    }));
    pickSec.body.appendChild(this.makeTrackSelect('对比 B', colorOf(this.trackBId), this.trackBId, (id) => {
      this.trackBId = id;
      if (this.trackAId === id) this.trackAId = this.tracks.find((t) => t.id !== id)?.id ?? '';
      this.recompute();
    }));

    const alignRow = document.createElement('div');
    alignRow.className = 'cmp-seg-row';
    for (const [mode, label] of ALIGN_LABELS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `btn small cmp-seg-btn${this.alignMode === mode ? ' active' : ''}`;
      btn.textContent = label;
      btn.onclick = () => {
        if (this.alignMode === mode) return;
        this.alignMode = mode;
        this.recompute();
      };
      alignRow.appendChild(btn);
    }
    pickSec.body.appendChild(alignRow);
    this.pane.appendChild(pickSec.root);

    const cmp = this.comparison;
    if (!cmp) return;

    // 2. 总评与核心对比条
    const sumSec = this.makeSec('全程对比');
    const verdict = document.createElement('div');
    const dt = cmp.totalTimeDelta;
    const verdictTone = Math.abs(dt) < 0.005 ? '' : dt > 0 ? ' is-err' : ' is-ok';
    verdict.className = `cmp-verdict${verdictTone}`;
    const verdictText = Math.abs(dt) < 0.005
      ? 'B 与 A 总耗时持平'
      : dt > 0
        ? `B 比 A 慢 ${dt.toFixed(2)} s`
        : `B 比 A 快 ${Math.abs(dt).toFixed(2)} s`;
    const vMain = document.createElement('span');
    vMain.className = 'cmp-verdict-main';
    vMain.textContent = verdictText;
    const vSub = document.createElement('span');
    vSub.className = 'cmp-verdict-sub';
    vSub.textContent = `${cmp.summaryA.duration.toFixed(2)}s vs ${cmp.summaryB.duration.toFixed(2)}s`;
    verdict.append(vMain, vSub);
    sumSec.body.appendChild(verdict);

    const maxAvgSpd = Math.max(cmp.summaryA.avgSpeed, cmp.summaryB.avgSpeed, 1);
    sumSec.body.appendChild(this.makeDualBar(
      '平均速度',
      `${Math.round(cmp.summaryA.avgSpeed)} / ${Math.round(cmp.summaryB.avgSpeed)} u/s`,
      cmp.summaryA.avgSpeed / maxAvgSpd,
      cmp.summaryB.avgSpeed / maxAvgSpd,
    ));
    sumSec.body.appendChild(this.makeDualBar(
      '机械能保持',
      `${cmp.summaryA.energyRetentionPct.toFixed(1)}% / ${cmp.summaryB.energyRetentionPct.toFixed(1)}%`,
      cmp.summaryA.energyRetentionPct / 100,
      cmp.summaryB.energyRetentionPct / 100,
    ));
    sumSec.body.appendChild(this.makeKv('位置均偏 / 峰值', `${cmp.avgDist3d.toFixed(0)}u / ${cmp.maxDist3d.toFixed(0)}u`));
    sumSec.body.appendChild(this.makeKv('朝向均差 / 峰值', `${cmp.avgAngleDeltaDeg.toFixed(1)}° / ${cmp.maxAngleDeltaDeg.toFixed(0)}°`));
    this.pane.appendChild(sumSec.root);

    // 3. 物理细项折叠（动能/机械能/局部高低左右均偏）
    const fold = document.createElement('details');
    fold.className = 'fold';
    const sum = document.createElement('summary');
    sum.className = 'fold-title';
    sum.textContent = '动能与机械能细项';
    const fBody = document.createElement('div');
    fBody.className = 'fold-body';
    fBody.append(
      this.makeKv('峰值速度 (A/B)', `${Math.round(cmp.summaryA.peakSpeed)} / ${Math.round(cmp.summaryB.peakSpeed)} u/s`),
      this.makeKv('平均水平速度', `${Math.round(cmp.summaryA.avgHorizSpeed)} / ${Math.round(cmp.summaryB.avgHorizSpeed)} u/s`),
      this.makeKv('平均比动能 Ek', `${fmtEnergyK(cmp.summaryA.avgKe)} / ${fmtEnergyK(cmp.summaryB.avgKe)}`),
      this.makeKv('平均比机械能 E', `${fmtEnergyK(cmp.summaryA.avgMe)} / ${fmtEnergyK(cmp.summaryB.avgMe)}`),
      this.makeKv('累计掉能 (A/B)', `${fmtEnergyK(cmp.summaryA.energyLoss)} / ${fmtEnergyK(cmp.summaryB.energyLoss)}`),
      this.makeKv('均高低 / 均左右偏', `${cmp.avgAbsUp.toFixed(0)}u / ${cmp.avgAbsRight.toFixed(0)}u`),
    );
    fold.append(sum, fBody);
    this.pane.appendChild(fold);

    // 4. 关键差异时刻（点击直接跳帧）
    const momSec = this.makeSec('关键差异时刻');
    if (cmp.keyMoments.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'note note-info';
      empty.textContent = '两条轨迹全程高度接近，未检测到显著差异点。';
      momSec.body.appendChild(empty);
    } else {
      for (const m of cmp.keyMoments) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cmp-moment-btn is-${m.severity}`;
        const tSpan = document.createElement('span');
        tSpan.className = 'cmp-moment-t';
        tSpan.textContent = `${m.relTimeA.toFixed(2)}s`;
        const lSpan = document.createElement('span');
        lSpan.className = 'cmp-moment-label';
        lSpan.textContent = m.label;
        const dSpan = document.createElement('span');
        dSpan.className = 'cmp-moment-detail';
        dSpan.textContent = m.detail;
        btn.append(tSpan, lSpan, dSpan);
        btn.onclick = () => this.callbacks.onSeek(m.clockTimeA);
        momSec.body.appendChild(btn);
      }
    }
    this.pane.appendChild(momSec.root);

    // 5. 显示开关
    const optSec = this.makeSec('呈现开关');
    optSec.body.appendChild(this.makeCheck('3D 当前帧偏差连线', this.show3d, (on) => {
      this.show3d = on;
      this.visuals.setEnabled(on);
    }));
    optSec.body.appendChild(this.makeCheck('底部逐帧比对带', this.showStrip, (on) => {
      this.showStrip = on;
      this.syncStripVisibility();
    }));
    this.pane.appendChild(optSec.root);
  }

  private renderStrip(): void {
    this.stripHost.replaceChildren();
    this.stripDeltaEl = null;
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
      title.textContent = `比对：${cmp.trackAName} vs ${cmp.trackBName}（总差 ${fmtSignedSec(cmp.totalTimeDelta)}）`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small cmp-strip-toggle';
      btn.textContent = '展开比对带';
      btn.onclick = () => {
        this.stripCollapsed = false;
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
    this.stripDeltaEl.textContent = '持平 0.00s';
    this.stripPosEl = document.createElement('div');
    this.stripPosEl.className = 'cmp-live-sub';
    this.stripPosEl.textContent = '同高 · 居中 · 视角 0°';
    this.stripPhysEl = document.createElement('div');
    this.stripPhysEl.className = 'cmp-live-sub';
    this.stripPhysEl.textContent = '速度 0 · 机械能 0.0%';
    left.append(this.stripDeltaEl, this.stripPosEl, this.stripPhysEl);

    const right = document.createElement('div');
    right.className = 'cmp-lanes';

    const topRow = document.createElement('div');
    topRow.className = 'cmp-lanes-head';
    const ruler = document.createElement('div');
    ruler.className = 'cmp-ruler';
    const dur = cmp.summaryA.duration;
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const sp = document.createElement('span');
      sp.textContent = `${((dur * i) / ticks).toFixed(dur >= 20 ? 0 : 1)}s`;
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

    // 轨 1：快慢平铺色带
    const paceRow = document.createElement('div');
    paceRow.className = 'cmp-lane-row';
    const paceLabel = document.createElement('span');
    paceLabel.className = 'cmp-lane-label';
    paceLabel.textContent = '快慢';
    const paceTrack = document.createElement('div');
    paceTrack.className = 'cmp-lane-track';
    for (const band of cmp.paceBands) {
      const seg = document.createElement('span');
      seg.className = `cmp-seg is-${band.state}`;
      seg.style.left = `${(band.startRatio * 100).toFixed(3)}%`;
      seg.style.width = `${Math.max(0.3, (band.endRatio - band.startRatio) * 100).toFixed(3)}%`;
      paceTrack.appendChild(seg);
    }
    paceRow.append(paceLabel, paceTrack);

    // 轨 2：掉能色带 + 关键差异黄钉
    const engRow = document.createElement('div');
    engRow.className = 'cmp-lane-row';
    const engLabel = document.createElement('span');
    engLabel.className = 'cmp-lane-label';
    engLabel.textContent = '掉能';
    const engTrack = document.createElement('div');
    engTrack.className = 'cmp-lane-track';
    for (const band of cmp.energyLossBands) {
      const seg = document.createElement('span');
      seg.className = `cmp-seg is-loss-${band.severity}`;
      seg.style.left = `${(band.startRatio * 100).toFixed(3)}%`;
      seg.style.width = `${Math.max(0.8, (band.endRatio - band.startRatio) * 100).toFixed(3)}%`;
      seg.title = `机械能损耗 -${band.lossPct.toFixed(1)}%`;
      engTrack.appendChild(seg);
    }
    for (const m of cmp.keyMoments) {
      const pin = document.createElement('span');
      pin.className = 'cmp-pin';
      pin.style.left = `${(m.ratio * 100).toFixed(3)}%`;
      pin.title = `${m.relTimeA.toFixed(2)}s · ${m.label}（${m.detail}）`;
      engTrack.appendChild(pin);
    }
    engRow.append(engLabel, engTrack);

    const head = document.createElement('div');
    head.className = 'cmp-playhead';
    this.stripHeadEl = head;

    const lanesWrap = document.createElement('div');
    lanesWrap.className = 'cmp-lanes-stack';
    lanesWrap.append(paceRow, engRow, head);
    lanesWrap.addEventListener('click', (e) => {
      const rect = paceTrack.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const targetTime = cmp.clockStartA + ratio * (cmp.clockEndA - cmp.clockStartA);
      this.callbacks.onSeek(targetTime);
    });

    trackArea.appendChild(lanesWrap);
    right.append(topRow, trackArea);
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

  private makeDualBar(label: string, valText: string, ratioA: number, ratioB: number): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cmp-bar-item';
    const head = document.createElement('div');
    head.className = 'kv';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = label;
    const v = document.createElement('span');
    v.className = 'v mono';
    v.textContent = valText;
    head.append(k, v);

    const trackA = document.createElement('div');
    trackA.className = 'cmp-bar-track';
    const fillA = document.createElement('div');
    fillA.className = 'cmp-bar-fill is-a';
    fillA.style.width = `${Math.max(2, Math.min(100, ratioA * 100)).toFixed(1)}%`;
    trackA.appendChild(fillA);

    const trackB = document.createElement('div');
    trackB.className = 'cmp-bar-track';
    const fillB = document.createElement('div');
    fillB.className = 'cmp-bar-fill is-b';
    fillB.style.width = `${Math.max(2, Math.min(100, ratioB * 100)).toFixed(1)}%`;
    trackB.appendChild(fillB);

    wrap.append(head, trackA, trackB);
    return wrap;
  }

  private makeKv(key: string, val: string): HTMLElement {
    const row = document.createElement('div');
    row.className = 'kv';
    const k = document.createElement('span');
    k.className = 'k';
    k.textContent = key;
    const v = document.createElement('span');
    v.className = 'v mono';
    v.textContent = val;
    row.append(k, v);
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
