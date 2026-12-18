/**
 * 双轨比对专属底部控制栏（`#compareDock`）：单层整合播放控制、统一基准轴、快慢/偏差色带与 3D 显隐开关。
 *
 * 与记录页的 `#replayMeta` / `#timeline` 完全隔离：只服务于 `CompareSession`，
 * 所有时间读数、色带刻度与播放头共用基准轨 A 正式跑段的同一坐标系。
 */

import { formatDurationPair, formatFixed, NOT_AVAILABLE_TEXT } from './format.js';
import type { CompareSession } from './session.js';

const SPEEDS = [0.1, 0.25, 0.5, 1, 2, 4, 8, 16];

function toHexColor(color: number): string {
  return '#' + (color & 0xffffff).toString(16).padStart(6, '0');
}

function isTypingTarget(target: EventTarget | null): boolean {
  const node = target as HTMLElement | null;
  if (!node || typeof node.tagName !== 'string') return false;
  const tag = node.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable === true;
}

export class CompareDock {
  private lanesCollapsed = false;
  private playBtn: HTMLButtonElement | null = null;
  private timeEl: HTMLElement | null = null;
  private playheadEl: HTMLElement | null = null;
  private slimSlider: HTMLInputElement | null = null;
  private draggingSlider = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly session: CompareSession,
  ) {
    this.session.subscribe(() => this.rebuild());
    this.rebuild();

    window.addEventListener('keydown', (e) => {
      if (!this.session.isActive || !this.session.ready) return;
      if (isTypingTarget(e.target)) return;
      if (e.code === 'KeyK') {
        e.preventDefault();
        this.session.player.toggle();
        this.refresh();
      } else if (e.code === 'Comma') {
        e.preventDefault();
        this.session.stepFrames(-1);
        this.refresh();
      } else if (e.code === 'Period') {
        e.preventDefault();
        this.session.stepFrames(1);
        this.refresh();
      } else if (e.code === 'Digit1') {
        e.preventDefault();
        this.session.toggleFollowSide('A');
      } else if (e.code === 'Digit2') {
        e.preventDefault();
        this.session.toggleFollowSide('B');
      } else if (e.code === 'Digit0') {
        e.preventDefault();
        this.session.setFollowSide(null);
      }
    });
  }

  rebuild(): void {
    this.root.replaceChildren();
    this.playBtn = null;
    this.timeEl = null;
    this.playheadEl = null;
    this.slimSlider = null;

    const cmp = this.session.currentComparison;
    if (!cmp) {
      this.root.classList.add('hidden');
      return;
    }
    this.root.classList.remove('hidden');

    const slotA = this.session.getSlot('A');
    const slotB = this.session.getSlot('B');
    const colorA = toHexColor(slotA?.color ?? 0xe6c35c);
    const colorB = toHexColor(slotB?.color ?? 0x4fb3c4);
    const trusted = this.session.isSpatialTrusted;
    const pair = formatDurationPair(cmp.summaryA.duration, cmp.summaryB.duration, 2);

    // 1. 顶行：A vs B 摘要 + 总差判词 + 色带折叠开关
    const head = document.createElement('div');
    head.className = 'cmp-dock-head';

    const vsWrap = document.createElement('div');
    vsWrap.className = 'cmp-dock-vs';
    vsWrap.append(
      this.makeTag('A', colorA, cmp.trackAName, pair.aText + ' s'),
      this.makeSep('vs'),
      this.makeTag('B', colorB, cmp.trackBName, pair.bText + ' s'),
    );

    const headRight = document.createElement('div');
    headRight.className = 'cmp-dock-head-right';

    const verdict = document.createElement('span');
    verdict.className = 'cmp-dock-verdict' + (pair.verdict === 'slower' ? ' is-err' : pair.verdict === 'faster' ? ' is-ok' : '');
    verdict.textContent = pair.verdictText;
    headRight.appendChild(verdict);

    if (!trusted) {
      const gate = document.createElement('span');
      gate.className = 'cmp-dock-gate';
      gate.textContent = cmp.mapStatus === 'different' ? '异图' : '未确认同图';
      gate.title = '当前仅展示时间与速度对比；偏差连线与偏差色带已隐藏。';
      headRight.appendChild(gate);
    }

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'btn small cmp-strip-toggle';
    collapseBtn.textContent = this.lanesCollapsed ? '展开色带' : '收起色带';
    collapseBtn.onclick = () => {
      this.lanesCollapsed = !this.lanesCollapsed;
      this.rebuild();
    };
    headRight.appendChild(collapseBtn);
    head.append(vsWrap, headRight);
    this.root.appendChild(head);

    // 2. 中段：统一基准轴（展开时显示色带 + 刻度 + 拖拽游标；收起时显示精简滑杆）
    if (this.lanesCollapsed) {
      const slimRow = document.createElement('div');
      slimRow.className = 'cmp-dock-slim';
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'tl-slider';
      slider.min = '0';
      slider.max = '1000';
      slider.value = '0';
      slider.addEventListener('pointerdown', () => { this.draggingSlider = true; });
      slider.addEventListener('pointerup', () => { this.draggingSlider = false; });
      slider.addEventListener('input', () => {
        this.session.seekRatio(Number(slider.value) / 1000);
        this.refresh();
      });
      this.slimSlider = slider;
      slimRow.appendChild(slider);
      this.root.appendChild(slimRow);
    } else {
      const lanes = document.createElement('div');
      lanes.className = 'cmp-dock-lanes';

      const ruler = document.createElement('div');
      ruler.className = 'cmp-ruler';
      const span = cmp.clockEndA - cmp.clockStartA;
      for (let i = 0; i <= 4; i++) {
        const sp = document.createElement('span');
        const sec = cmp.clockStartA + (span * i) / 4;
        sp.textContent = formatClockSeconds(sec);
        ruler.appendChild(sp);
      }
      lanes.appendChild(ruler);

      const stack = document.createElement('div');
      stack.className = 'cmp-lanes-stack';

      const paceRow = document.createElement('div');
      paceRow.className = 'cmp-lane-row';
      const paceLabel = document.createElement('span');
      paceLabel.className = 'cmp-lane-label';
      paceLabel.textContent = '快慢';
      const paceTrack = document.createElement('div');
      paceTrack.className = 'cmp-lane-track';
      for (const band of cmp.paceBands) {
        const seg = document.createElement('span');
        seg.className = 'cmp-seg is-' + band.state;
        seg.style.left = (band.startRatio * 100).toFixed(3) + '%';
        seg.style.width = Math.max(0.3, (band.endRatio - band.startRatio) * 100).toFixed(3) + '%';
        seg.title = band.state === 'faster'
          ? 'B 相对 A 水平速度更快（> +25 u/s）'
          : band.state === 'slower'
            ? 'B 相对 A 水平速度更慢（< −25 u/s）'
            : '水平速度持平（±25 u/s 内）';
        paceTrack.appendChild(seg);
      }
      const pins = trusted ? cmp.keyMoments : cmp.keyMoments.filter((m) => m.kind === 'speed');
      for (const m of pins) {
        const pin = document.createElement('span');
        pin.className = 'cmp-pin';
        pin.style.left = 'clamp(4px, ' + (m.ratio * 100).toFixed(3) + '%, calc(100% - 4px))';
        pin.title = `${formatClockSeconds(m.clockTimeA)} · ${m.label}（${m.detail}）· 点击跳到此帧`;
        pin.addEventListener('click', (e) => {
          e.stopPropagation();
          this.session.seek(m.clockTimeA);
          this.refresh();
        });
        paceTrack.appendChild(pin);
      }
      paceRow.append(paceLabel, paceTrack);
      stack.appendChild(paceRow);

      if (trusted) {
        const devRow = document.createElement('div');
        devRow.className = 'cmp-lane-row';
        const devLabel = document.createElement('span');
        devLabel.className = 'cmp-lane-label';
        devLabel.textContent = '偏差';
        const devTrack = document.createElement('div');
        devTrack.className = 'cmp-lane-track';
        for (const band of cmp.lineBands) {
          const seg = document.createElement('span');
          seg.className = 'cmp-seg is-dev-' + band.severity;
          seg.style.left = (band.startRatio * 100).toFixed(3) + '%';
          seg.style.width = Math.max(0.6, (band.endRatio - band.startRatio) * 100).toFixed(3) + '%';
          const prefix = cmp.alignMode === 'spatial' ? '走线偏离' : 'A/B 间距';
          seg.title = `${prefix}最大 ${formatFixed(band.maxDist3d, 0)} u（均 ${formatFixed(band.avgDist3d, 0)} u）`;
          devTrack.appendChild(seg);
        }
        devRow.append(devLabel, devTrack);
        stack.appendChild(devRow);
      }

      const headLine = document.createElement('div');
      headLine.className = 'cmp-playhead';
      this.playheadEl = headLine;
      stack.appendChild(headLine);

      // 支持点击与拖拽平滑定位
      let scrubbing = false;
      const seekAtClientX = (clientX: number): void => {
        const rect = paceTrack.getBoundingClientRect();
        if (rect.width <= 0) return;
        this.session.seekRatio((clientX - rect.left) / rect.width);
        this.refresh();
      };
      stack.addEventListener('pointerdown', (e) => {
        if ((e.target as HTMLElement | null)?.classList.contains('cmp-pin')) return;
        scrubbing = true;
        stack.setPointerCapture(e.pointerId);
        seekAtClientX(e.clientX);
      });
      stack.addEventListener('pointermove', (e) => {
        if (scrubbing) seekAtClientX(e.clientX);
      });
      stack.addEventListener('pointerup', (e) => {
        if (!scrubbing) return;
        scrubbing = false;
        stack.releasePointerCapture(e.pointerId);
      });
      stack.addEventListener('pointercancel', () => { scrubbing = false; });

      lanes.appendChild(stack);
      this.root.appendChild(lanes);
    }

    // 3. 底行：播放控制 + 4 个真实生效的 3D 显隐开关
    const ctrlRow = document.createElement('div');
    ctrlRow.className = 'cmp-dock-controls';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn playbtn';
    playBtn.title = '播放 / 暂停（K）';
    playBtn.onclick = () => {
      this.session.player.toggle();
      this.refresh();
    };
    this.playBtn = playBtn;

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'btn';
    stopBtn.textContent = '停止';
    stopBtn.title = '回到起跑帧并暂停';
    stopBtn.onclick = () => {
      this.session.player.pause();
      this.session.seek(cmp.clockStartA);
      this.refresh();
    };

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'btn small';
    prevBtn.textContent = '◀ 帧';
    prevBtn.title = '上一帧（,）';
    prevBtn.onclick = () => {
      this.session.stepFrames(-1);
      this.refresh();
    };

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'btn small';
    nextBtn.textContent = '帧 ▶';
    nextBtn.title = '下一帧（.）';
    nextBtn.onclick = () => {
      this.session.stepFrames(1);
      this.refresh();
    };

    const timeEl = document.createElement('span');
    timeEl.className = 'tl-time';
    timeEl.title = '当前 / 正式跑段时长（主时钟秒，0 = 起跑帧）';
    this.timeEl = timeEl;

    const speedSel = document.createElement('select');
    speedSel.className = 'tl-select tl-speed-select';
    speedSel.title = '播放倍速';
    for (const s of SPEEDS) {
      const opt = document.createElement('option');
      opt.value = String(s);
      opt.textContent = `${s}×`;
      speedSel.appendChild(opt);
    }
    speedSel.value = String(this.session.player.speed);
    speedSel.onchange = () => { this.session.player.speed = Number(speedSel.value); };

    const loopChk = this.makeToggle('循环', this.session.player.loop, true, (on) => {
      this.session.player.loop = on;
    });

    const camSeg = document.createElement('div');
    camSeg.className = 'cmp-cam-seg';
    camSeg.title = '第三人称导播跟随（滚轮缩放，锁鼠标或拖动环绕视角；快捷键 1 / 2 / 0）';
    const camModes: Array<{ side: 'A' | 'B' | null; label: string; color?: string }> = [
      { side: null, label: '自由' },
      { side: 'A', label: '跟 A', color: colorA },
      { side: 'B', label: '跟 B', color: colorB },
    ];
    for (const cm of camModes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small cmp-cam-btn' + (this.session.followSide === cm.side ? ' active' : '');
      if (cm.color) {
        const sw = document.createElement('i');
        sw.className = 'cmp-swatch';
        sw.style.background = cm.color;
        btn.appendChild(sw);
      }
      btn.appendChild(document.createTextNode(cm.label));
      btn.onclick = () => this.session.setFollowSide(cm.side);
      camSeg.appendChild(btn);
    }

    const toggles = document.createElement('div');
    toggles.className = 'cmp-dock-toggles';
    toggles.append(
      this.makeToggle('轨迹线', this.session.showTrail, true, (on) => this.session.setTrailVisible(on)),
      this.makeToggle('tick 点', this.session.showTickNodes, true, (on) => this.session.setTickNodesVisible(on)),
      this.makeToggle('A/B 模型', this.session.showModels, true, (on) => this.session.setModelsVisible(on)),
      this.makeToggle(
        '偏差虚线',
        trusted ? this.session.showConnector : false,
        trusted,
        (on) => this.session.setConnectorVisible(on),
        trusted ? '当前帧 A ↔ B 空间偏差虚线' : '地图不可信时偏差虚线已禁用',
      ),
    );

    ctrlRow.append(playBtn, stopBtn, prevBtn, nextBtn, timeEl, speedSel, loopChk, camSeg, toggles);
    this.root.appendChild(ctrlRow);
    this.refresh();
  }

  refresh(): void {
    const cmp = this.session.currentComparison;
    if (!cmp) return;
    const p = this.session.player;
    if (this.playBtn) {
      this.playBtn.textContent = p.playing ? '暂停' : '播放';
      this.playBtn.classList.toggle('active', p.playing);
    }
    const span = cmp.clockEndA - cmp.clockStartA;
    const ratio = span > 1e-6 ? Math.max(0, Math.min(1, (p.time - cmp.clockStartA) / span)) : 0;
    if (this.timeEl) {
      this.timeEl.textContent = `${p.time.toFixed(2)} / ${cmp.clockEndA.toFixed(2)} s`;
      this.timeEl.classList.toggle('rec', p.playing);
    }
    if (this.playheadEl) {
      this.playheadEl.style.setProperty('--cmp-ratio', ratio.toFixed(4));
    }
    if (this.slimSlider && !this.draggingSlider) {
      this.slimSlider.value = String(Math.round(ratio * 1000));
    }
  }

  private makeTag(side: 'A' | 'B', color: string, name: string, dur: string): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cmp-dock-tag';
    const sw = document.createElement('i');
    sw.className = 'cmp-swatch';
    sw.style.background = color;
    const k = document.createElement('strong');
    k.textContent = side;
    const n = document.createElement('span');
    n.className = 'cmp-dock-name';
    n.textContent = name;
    n.title = name;
    const d = document.createElement('span');
    d.className = 'cmp-dock-dur';
    d.textContent = dur;
    wrap.append(sw, k, n, d);
    return wrap;
  }

  private makeSep(text: string): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cmp-dock-sep';
    el.textContent = text;
    return el;
  }

  private makeToggle(
    label: string,
    checked: boolean,
    enabled: boolean,
    onChange: (on: boolean) => void,
    title?: string,
  ): HTMLElement {
    const lbl = document.createElement('label');
    lbl.className = 'tl-opt' + (enabled ? '' : ' is-disabled');
    if (title) lbl.title = title;
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = checked;
    inp.disabled = !enabled;
    inp.onchange = () => onChange(inp.checked);
    const sp = document.createElement('span');
    sp.textContent = label;
    lbl.append(inp, sp);
    return lbl;
  }
}

function formatClockSeconds(seconds: number): string {
  const text = formatFixed(seconds, 2);
  return text === NOT_AVAILABLE_TEXT ? text : text + ' s';
}
