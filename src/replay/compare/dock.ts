/**
 * 双轨比对专属底部控制栏（`#compareDock`）：单层整合播放控制、统一基准轴、快慢/偏差色带与 3D 显隐开关。
 *
 * 与记录页的 `#replayMeta` / `#timeline` 完全隔离：只服务于 `CompareSession`，
 * 所有时间读数、色带刻度与播放头共用基准轨 A 正式跑段的同一坐标系。
 */

import { formatDurationPair, formatFixed, NOT_AVAILABLE_TEXT } from './format.js';
import { inkFor } from './hover.js';
import {
  buildLeadDistProfile,
  buildTimeDeltaProfile,
  leadDistTrendAtRatio,
  timeDeltaTrendAtRatio,
} from './metrics.js';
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
    const shortVerdict = pair.verdict === 'slower'
      ? `慢 ${formatFixed(pair.deltaSec, 2)} s`
      : pair.verdict === 'faster'
        ? `快 ${formatFixed(-pair.deltaSec, 2)} s`
        : pair.verdict === 'even'
          ? '总耗时持平'
          : pair.verdictText;
    if (pair.verdict === 'slower' || pair.verdict === 'faster') {
      verdict.append(this.makeBadge('B', colorB), document.createTextNode(shortVerdict));
    } else {
      verdict.textContent = shortVerdict;
    }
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

      const legendRow = document.createElement('div');
      legendRow.className = 'cmp-dock-legend';
      const subj = document.createElement('span');
      subj.className = 'cmp-dock-legend-grp';
      subj.append(this.makeBadge('B', colorB), document.createTextNode(' 相对 '), this.makeBadge('A', colorA));

      const paceKey = document.createElement('span');
      paceKey.className = 'cmp-dock-legend-grp';
      paceKey.append(
        this.makeKeyDot('is-ok'),
        document.createTextNode('更快 '),
        this.makeKeyDot('is-err'),
        document.createTextNode('更慢'),
      );
      legendRow.append(subj, paceKey);

      if (trusted) {
        const waveKey = document.createElement('span');
        waveKey.className = 'cmp-dock-legend-grp';
        if (cmp.alignMode === 'spatial') {
          waveKey.append(
            this.makeKeyDot('is-ok'),
            document.createTextNode('追时间 '),
            this.makeKeyDot('is-err'),
            document.createTextNode('丢时间 '),
            this.makeKeyLine(),
            document.createTextNode('累计时差(上快下慢)'),
          );
        } else {
          waveKey.append(
            this.makeKeyDot('is-ok'),
            document.createTextNode('甩开/追近 '),
            this.makeKeyDot('is-err'),
            document.createTextNode('落后/被追 '),
            this.makeKeyLine(),
            document.createTextNode('身位(上前下后)'),
          );
        }
        legendRow.appendChild(waveKey);
      }
      lanes.appendChild(legendRow);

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
      paceLabel.append(this.makeBadge('B', colorB), document.createTextNode('速度'));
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
        const isSpatial = cmp.alignMode === 'spatial';
        devLabel.append(this.makeBadge('B', colorB), document.createTextNode(isSpatial ? '时差' : '身位'));
        const devTrack = document.createElement('div');
        devTrack.className = 'cmp-lane-track is-wave is-bipolar';
        const svgNs = 'http://www.w3.org/2000/svg';

        const renderHeatAndLine = (
          heatCells: ReadonlyArray<{ startRatio: number; endRatio: number; dir: 'worse' | 'better'; intensity: number }>,
          pts: string[],
          baseY: number,
          drawZeroLine: boolean,
        ): void => {
          const svg = document.createElementNS(svgNs, 'svg');
          svg.setAttribute('class', 'cmp-wave-svg');
          svg.setAttribute('viewBox', '0 0 1000 100');
          svg.setAttribute('preserveAspectRatio', 'none');

          for (const cell of heatCells) {
            const rect = document.createElementNS(svgNs, 'rect');
            const x = cell.startRatio * 1000;
            const w = Math.max(2, (cell.endRatio - cell.startRatio) * 1000);
            rect.setAttribute('x', x.toFixed(2));
            rect.setAttribute('y', '0');
            rect.setAttribute('width', w.toFixed(2));
            rect.setAttribute('height', '100');
            const alpha = cell.dir === 'worse'
              ? 0.14 + cell.intensity * 0.54
              : 0.14 + cell.intensity * 0.50;
            rect.setAttribute(
              'fill',
              cell.dir === 'worse'
                ? `rgba(224, 85, 72, ${alpha.toFixed(3)})`
                : `rgba(140, 201, 143, ${alpha.toFixed(3)})`,
            );
            svg.appendChild(rect);
          }

          if (drawZeroLine) {
            const zero = document.createElementNS(svgNs, 'line');
            zero.setAttribute('x1', '0');
            zero.setAttribute('y1', baseY.toFixed(2));
            zero.setAttribute('x2', '1000');
            zero.setAttribute('y2', baseY.toFixed(2));
            zero.setAttribute('stroke', 'rgba(232, 232, 228, 0.38)');
            zero.setAttribute('stroke-width', '1');
            zero.setAttribute('stroke-dasharray', '3 3');
            zero.setAttribute('vector-effect', 'non-scaling-stroke');
            svg.appendChild(zero);
          }

          const firstX = pts[0].split(',')[0];
          const lastX = pts[pts.length - 1].split(',')[0];
          const baseStr = baseY.toFixed(2);
          const area = document.createElementNS(svgNs, 'polygon');
          area.setAttribute('fill', 'rgba(242, 239, 230, 0.11)');
          area.setAttribute('points', `${firstX},${baseStr} ${pts.join(' ')} ${lastX},${baseStr}`);

          const line = document.createElementNS(svgNs, 'polyline');
          line.setAttribute('fill', 'none');
          line.setAttribute('stroke', '#f2efe6');
          line.setAttribute('stroke-width', '1.75');
          line.setAttribute('vector-effect', 'non-scaling-stroke');
          line.setAttribute('points', pts.join(' '));

          svg.append(area, line);
          devTrack.appendChild(svg);
        };

        if (isSpatial) {
          const td = buildTimeDeltaProfile(cmp.frames);
          if (td && td.points.length >= 2) {
            const pts = td.points.map((pt) => `${(pt.ratio * 1000).toFixed(2)},${pt.y.toFixed(2)}`);
            renderHeatAndLine(td.heatCells, pts, td.zeroY, true);

            if (td.zeroY > 22) {
              const upAxis = document.createElement('span');
              upAxis.className = 'cmp-wave-axis is-lead';
              upAxis.textContent = '快 ↑';
              devTrack.appendChild(upAxis);
            }
            if (td.zeroY < 78) {
              const downAxis = document.createElement('span');
              downAxis.className = 'cmp-wave-axis is-lag';
              downAxis.textContent = '慢 ↓';
              devTrack.appendChild(downAxis);
            }

            if (td.maxAbsDeltaSec >= 0.02) {
              const isLead = td.peakDeltaSec < 0;
              const peakLine = document.createElement('span');
              peakLine.className = 'cmp-wave-peak' + (isLead ? ' is-lead' : '');
              peakLine.style.left = `clamp(1px, ${(td.peakRatio * 100).toFixed(3)}%, calc(100% - 1px))`;
              devTrack.appendChild(peakLine);

              const scaleTag = document.createElement('span');
              scaleTag.className = 'cmp-wave-scale';
              scaleTag.textContent = `峰 ${isLead ? '快' : '慢'}${formatFixed(td.maxAbsDeltaSec, 2)}s`;
              devTrack.appendChild(scaleTag);
            }

            const peakVerb = td.peakDeltaSec < 0 ? '领先' : '落后';
            devTrack.title = `同处最大时差：B ${peakVerb} ${formatFixed(td.maxAbsDeltaSec, 2)} s（${formatClockSeconds(td.peakClockTimeA)}）`;
            devTrack.addEventListener('pointermove', (e) => {
              const rect = devTrack.getBoundingClientRect();
              if (rect.width <= 0) return;
              const r = (e.clientX - rect.left) / rect.width;
              const hit = timeDeltaTrendAtRatio(cmp.frames, r);
              if (!hit) return;
              const dt = hit.frame.deltaTime;
              const absText = formatFixed(Math.abs(dt), 2);
              const stateText = dt < -0.005 ? `快 ${absText} s` : dt > 0.005 ? `慢 ${absText} s` : '同时';
              const trendText = hit.trend === 'gaining'
                ? (dt > 0 ? '↗ 正在追近' : '↗ 领先扩大')
                : hit.trend === 'losing'
                  ? (dt >= 0 ? '↘ 落后扩大' : '↘ 优势收窄')
                  : '→ 持平';
              devTrack.title = `${formatClockSeconds(hit.frame.clockTimeA)} · 同处用时 ${stateText}（${trendText}）· 走线偏离 ${formatFixed(hit.frame.dist3d, 0)} u`;
            });
          }
        } else {
          const ld = buildLeadDistProfile(cmp.frames);
          if (ld && ld.points.length >= 2) {
            const pts = ld.points.map((pt) => `${(pt.ratio * 1000).toFixed(2)},${pt.y.toFixed(2)}`);
            renderHeatAndLine(ld.heatCells, pts, ld.zeroY, true);

            if (ld.zeroY > 22) {
              const upAxis = document.createElement('span');
              upAxis.className = 'cmp-wave-axis is-lead';
              upAxis.textContent = '在前 ↑';
              devTrack.appendChild(upAxis);
            }
            if (ld.zeroY < 78) {
              const downAxis = document.createElement('span');
              downAxis.className = 'cmp-wave-axis is-lag';
              downAxis.textContent = '在后 ↓';
              devTrack.appendChild(downAxis);
            }

            if (ld.maxAbsLead >= 16) {
              const isLead = ld.peakLeadDist > 0;
              const peakLine = document.createElement('span');
              peakLine.className = 'cmp-wave-peak' + (isLead ? ' is-lead' : '');
              peakLine.style.left = `clamp(1px, ${(ld.peakRatio * 100).toFixed(3)}%, calc(100% - 1px))`;
              devTrack.appendChild(peakLine);

              const scaleTag = document.createElement('span');
              scaleTag.className = 'cmp-wave-scale';
              scaleTag.textContent = `峰 ${isLead ? '前' : '后'}${formatFixed(ld.maxAbsLead, 0)}u`;
              devTrack.appendChild(scaleTag);
            }

            const peakVerb = ld.peakLeadDist > 0 ? '在前' : '在后';
            devTrack.title = `最大身位差：B ${peakVerb} ${formatFixed(ld.maxAbsLead, 0)} u（${formatClockSeconds(ld.peakClockTimeA)}）`;
            devTrack.addEventListener('pointermove', (e) => {
              const rect = devTrack.getBoundingClientRect();
              if (rect.width <= 0) return;
              const r = (e.clientX - rect.left) / rect.width;
              const hit = leadDistTrendAtRatio(cmp.frames, r);
              if (!hit) return;
              const v = hit.frame.leadDist;
              const absText = formatFixed(Math.abs(v), 0);
              const posText = v > 6 ? `在前 ${absText} u` : v < -6 ? `在后 ${absText} u` : '并排';
              const trendText = hit.trend === 'gaining'
                ? (v >= 0 ? '↗ 甩开' : '↗ 追近')
                : hit.trend === 'losing'
                  ? (v > 0 ? '↘ 被追近' : '↘ 被甩开')
                  : '→ 持平';
              devTrack.title = `${formatClockSeconds(hit.frame.clockTimeA)} · B 相对 A ${posText}（${trendText}）· 3D 间距 ${formatFixed(hit.frame.dist3d, 0)} u`;
            });
          }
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

  private makeBadge(side: 'A' | 'B', color: string): HTMLElement {
    const badge = document.createElement('span');
    badge.className = 'cmp-side-badge';
    badge.textContent = side;
    badge.style.background = color;
    badge.style.color = inkFor(color);
    return badge;
  }

  private makeTag(side: 'A' | 'B', color: string, name: string, dur: string): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cmp-dock-tag';
    const role = document.createElement('span');
    role.className = 'cmp-dock-role';
    role.textContent = side === 'A' ? '基准' : '对比';
    const n = document.createElement('span');
    n.className = 'cmp-dock-name';
    n.textContent = name;
    n.title = name;
    const d = document.createElement('span');
    d.className = 'cmp-dock-dur';
    d.textContent = dur;
    wrap.append(this.makeBadge(side, color), role, n, d);
    return wrap;
  }

  private makeKeyDot(cls: 'is-ok' | 'is-err'): HTMLElement {
    const dot = document.createElement('i');
    dot.className = 'cmp-key-dot ' + cls;
    return dot;
  }

  private makeKeyLine(): HTMLElement {
    const line = document.createElement('i');
    line.className = 'cmp-key-line';
    return line;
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
