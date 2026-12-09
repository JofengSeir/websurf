/** 回放遥测 HUD：速度读数（`#telemetry`）+ 按键簇（`#timeline` 右列）。 */

import { el } from '../../../../src/replay/support/dom.js';
import type { Sample } from '../../../../src/replay/types.js'; import { horizontalSpeed } from '../../../../src/replay/sampling.js';

/** Source IN_* 按键位（`KEYS` 逐项消费；按位口径与 `Clip.buttons` 一致，值写在行尾）。 */
const IN_JUMP = 1 << 1; // 2
const IN_DUCK = 1 << 2; // 4
const IN_FORWARD = 1 << 3; // 8
const IN_BACK = 1 << 4; // 16
const IN_MOVELEFT = 1 << 9; // 512
const IN_MOVERIGHT = 1 << 10; // 1024
/** 转向位 1<<25 / 1<<26（对应 +left / +right，界面上就是 Q / E 两键）。回放里不带这两位时，这两个键位保持暗态（仍然显示），不影响其余键的高亮。 */
const IN_TURNLEFT = 1 << 25; // 33554432
const IN_TURNRIGHT = 1 << 26; // 67108864

interface KeyDef {
  readonly mask: number;
  readonly label: string;
  readonly cls: string;
  readonly title: string;
}

/** 展示八键：Q / E 转向（占上排左右位）+ W / A / S / D + 蹲（1 格）+ 跳（跨 2 格）。 */
const KEYS: readonly KeyDef[] = [
  { mask: IN_TURNLEFT, label: 'Q', cls: 'tm-key-q', title: 'IN_TURNLEFT（+left / Q）' },
  { mask: IN_FORWARD, label: 'W', cls: 'tm-key-w', title: 'IN_FORWARD' },
  { mask: IN_TURNRIGHT, label: 'E', cls: 'tm-key-e', title: 'IN_TURNRIGHT（+right / E）' },
  { mask: IN_MOVELEFT, label: 'A', cls: 'tm-key-a', title: 'IN_MOVELEFT' },
  { mask: IN_BACK, label: 'S', cls: 'tm-key-s', title: 'IN_BACK' },
  { mask: IN_MOVERIGHT, label: 'D', cls: 'tm-key-d', title: 'IN_MOVERIGHT' },
  { mask: IN_DUCK, label: '蹲', cls: 'tm-key-duck', title: 'IN_DUCK（Ctrl）' },
  { mask: IN_JUMP, label: '跳', cls: 'tm-key-jump', title: 'IN_JUMP（空格）' },
];

export class TelemetryHud {
  private readonly horizEl: HTMLElement;
  private readonly vertEl: HTMLElement;
  private readonly meterSegs: HTMLElement[] = [];
  private readonly keyEls: ReadonlyMap<string, HTMLElement>;

  /** 随时间轴一起显隐。 */
  /** 速度读数与电平表的宿主（#telemetry）；显隐由 setTracks 控制。 */
  private readonly speedRoot: HTMLElement;

  constructor(speedRoot: HTMLElement, keysRoot: HTMLElement) {
    this.speedRoot = speedRoot;
    // 速度：单行两个裸数字，中间夹一个全角竖线分隔符；行下 12 段电平表
    this.horizEl = el('span', 'tm-horiz', '—');
    const sep = el('span', 'vsep', '｜');
    this.vertEl = el('span', 'tm-vert', '—');
    const line = el('span', 'tm-line');
    line.append(this.horizEl, sep, this.vertEl);
    speedRoot.appendChild(line);
    // 电平表：12 段，水平速度 400u/s 满格；末 2 段点亮时转红（高速过载）
    const meter = el('div', 'telemetry-meter');
    for (let i = 0; i < 12; i++) {
      const seg = el('span', 'meter-seg');
      meter.appendChild(seg);
      this.meterSegs.push(seg);
    }
    speedRoot.appendChild(meter);

    // 按键簇：3 列网格（Q/W/E 上排、A/S/D 中排、蹲 1 格 + 跳 2 格下排），挂 timeline 右列
    const keys = el('div', 'tm-keys');
    const map = new Map<string, HTMLElement>();
    for (const k of KEYS) {
      const keyEl = el('span', `tm-key ${k.cls}`, k.label, { title: k.title });
      map.set(k.cls, keyEl);
      keys.appendChild(keyEl);
    }
    this.keyEls = map;
    keysRoot.appendChild(keys);
  }

  /** 会话状态变化后调用（`apps/viewer/src/app.ts` 的 `syncTelemetry`）：本会话没有内容时给速度行加 `hidden` 类（按键簇随记录会话那条 `#timeline` 自身显隐）。 */
  setTracks(hasTracks: boolean): void {
    this.speedRoot.classList.toggle('hidden', !hasTracks);
  }

  /** 每帧刷新：速度双读数 + 按键高亮。 `s` 为 null 或 `s.vel` 为 null 时两格写 `—`；`buttons` 为 null 时全部键位熄灭。高亮只切 `on` 类，不改文本与结构。 */
  update(s: Sample | null, buttons: number | null): void {
    if (s?.vel) {
      const h = horizontalSpeed(s) ?? 0; // 与 sampling / player 同源，本处不再自算
      this.horizEl.textContent = h.toFixed(0);
      this.vertEl.textContent = Math.abs(s.vel[1]).toFixed(0);
      // 电平表：400u/s 满格钳制，末 2 段（11/12）点亮时加 hot 转 REC 红
      const lit = Math.min(12, Math.round((h / 400) * 12));
      this.meterSegs.forEach((seg, i) => {
        seg.classList.toggle('on', i < lit);
        seg.classList.toggle('hot', i < lit && i >= 10);
      });
    } else {
      this.horizEl.textContent = '—';
      this.vertEl.textContent = '—';
      this.meterSegs.forEach((seg) => seg.classList.remove('on', 'hot'));
    }
    for (const [cls, keyEl] of this.keyEls) {
      const def = KEYS.find((k) => k.cls === cls);
      keyEl.classList.toggle('on', def != null && buttons != null && (buttons & def.mask) !== 0);
    }
  }
}
