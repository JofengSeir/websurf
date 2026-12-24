/** 核心屏幕渐变（env_fade）：解析 payload、生成时间线并在独立覆盖层上绘制。 */
import type { EntityEvent } from '../../ts-shared/entity/types.js';

/** `screenfade.h` 的 FFADE_* 位（与 `src/ts-shared/entity/classes/misc.ts` 一致）。 */
const FFADE_IN = 0x0001;
const FFADE_MODULATE = 0x0004;
const FFADE_STAYOUT = 0x0008;

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface FadePayload {
  color: Rgba;
  duration: number;
  hold: number;
  flags: number;
}

/** 覆盖层 z-index：盖住 canvas，但不拦截鼠标（pointer-events:none）。 */
const OVERLAY_Z_INDEX = '2147483000';

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 解析 `env_fade` 载荷：当前格式为 `{color,duration,hold,flags}`，同时兼容以 `/` 分隔的 `duration/hold/flags` 三元组（颜色按黑色）；本仓发送方只发结构化载荷，确认不再有旧三元组来源后可删兼容分支。 */
export function parseFadeDetail(detail: string | undefined): FadePayload | null {
  if (!detail) return null;
  const text = detail.trim();
  if (text.startsWith('{')) {
    try {
      const raw = JSON.parse(text) as Record<string, unknown>;
      const colorRaw = (raw.color ?? {}) as Record<string, unknown>;
      const color: Rgba = {
        r: Math.round(numberOr(colorRaw.r, 0)),
        g: Math.round(numberOr(colorRaw.g, 0)),
        b: Math.round(numberOr(colorRaw.b, 0)),
        a: Math.round(numberOr(colorRaw.a, 255)),
      };
      return {
        color: {
          r: Math.min(255, Math.max(0, color.r)),
          g: Math.min(255, Math.max(0, color.g)),
          b: Math.min(255, Math.max(0, color.b)),
          a: Math.min(255, Math.max(0, color.a)),
        },
        duration: Math.max(0, numberOr(raw.duration, 0)),
        hold: Math.max(0, numberOr(raw.hold, 0)),
        flags: Math.round(numberOr(raw.flags, 0)),
      };
    } catch {
      return null;
    }
  }
  const parts = text.split('/').map((part) => Number.parseFloat(part));
  if (parts.length < 3 || parts.some((value) => !Number.isFinite(value))) return null;
  return {
    color: { r: 0, g: 0, b: 0, a: 255 },
    duration: Math.max(0, parts[0] ?? 0),
    hold: Math.max(0, parts[1] ?? 0),
    flags: Math.round(parts[2] ?? 0),
  };
}

interface FadeScreen {
  readonly element: HTMLDivElement;
  /** 当前时间轴；第二次 fade 会替换。 */
  timeline: FadeTimeline | null;
}

interface FadeTimeline {
  readonly startedAt: number;
  readonly durationMs: number;
  readonly holdMs: number;
  readonly fromAlpha: number;
  readonly toAlpha: number;
  readonly stay: boolean;
  /** 到达 toAlpha 并保持 hold 后，是否再淡回 0。 */
  readonly fadeBack: boolean;
  readonly colorRgb: string;
}

/** 从「持续时间 + hold + flags」构造时间轴（空 duration 时立即到位）。 */
export function buildTimeline(payload: FadePayload, now: number): FadeTimeline {
  const target = clamp01(payload.color.a / 255);
  const fadeIn = (payload.flags & FFADE_IN) !== 0;
  const stay = (payload.flags & FFADE_STAYOUT) !== 0;
  const durationMs = Math.max(0, payload.duration) * 1000;
  const holdMs = Math.max(0, payload.hold) * 1000;
  return {
    startedAt: now,
    durationMs,
    holdMs,
    fromAlpha: fadeIn ? target : 0,
    toAlpha: fadeIn ? 0 : target,
    stay,
    // FADE_IN 本身是「从颜色淡回游戏」，没有二次淡出；FADE_OUT 在 hold 后淡回透明（除非 STAYOUT）。
    fadeBack: !fadeIn && !stay,
    colorRgb: `${payload.color.r}, ${payload.color.g}, ${payload.color.b}`,
  };
}

/** 求时间轴在 `elapsed` 毫秒时的透明度（0..1）。 */
export function sampleTimeline(timeline: FadeTimeline, elapsed: number): number {
  const { durationMs, holdMs, fromAlpha, toAlpha } = timeline;
  if (durationMs <= 0) {
    if (elapsed < holdMs) return toAlpha;
    return timeline.fadeBack ? 0 : toAlpha;
  }
  if (elapsed < durationMs) {
    const k = elapsed / durationMs;
    return fromAlpha + (toAlpha - fromAlpha) * k;
  }
  if (elapsed < durationMs + holdMs) return toAlpha;
  if (!timeline.fadeBack) return toAlpha;
  const tail = elapsed - durationMs - holdMs;
  if (tail < durationMs) return toAlpha * (1 - tail / durationMs);
  return 0;
}

/** 时间轴是否已彻底结束（可以从 DOM 移除）。 */
export function isTimelineFinished(timeline: FadeTimeline, elapsed: number): boolean {
  if (timeline.durationMs <= 0 && timeline.holdMs <= 0) return true;
  const endMs = timeline.durationMs + timeline.holdMs + (timeline.fadeBack ? timeline.durationMs : 0);
  return elapsed >= endMs;
}

export interface CoreScreenFade {
  onMapLoad(): void;
  onEvent(event: EntityEvent): void;
  statusText(): string;
  dispose(): void;
}

export function createScreenFade(log: (message: string) => void = (message) => console.warn(message)): CoreScreenFade {
  let screen: FadeScreen | null = null;
  let rafId = 0;
  let fadeCount = 0;
  let lastSummary = '—';
  let lastPayload: FadePayload | null = null;

  const ensureScreen = (): FadeScreen | null => {
    if (typeof document === 'undefined' || !document.body) return null;
    if (screen) return screen;
    const element = document.createElement('div');
    element.id = 'screen-fade-overlay';
    element.style.position = 'fixed';
    element.style.inset = '0';
    element.style.pointerEvents = 'none';
    element.style.zIndex = OVERLAY_Z_INDEX;
    element.style.opacity = '0';
    element.style.background = 'rgb(0, 0, 0)';
    element.style.transition = 'none';
    document.body.appendChild(element);
    screen = { element, timeline: null };
    return screen;
  };

  const removeScreen = (): void => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (!screen) return;
    screen.element.remove();
    screen = null;
  };

  const tick = (): void => {
    rafId = 0;
    if (!screen || !screen.timeline) return;
    const timeline = screen.timeline;
    const elapsed = performance.now() - timeline.startedAt;
    screen.element.style.background = `rgb(${timeline.colorRgb})`;
    screen.element.style.opacity = String(clamp01(sampleTimeline(timeline, elapsed)));
    if (isTimelineFinished(timeline, elapsed)) {
      screen.timeline = null;
      // STAYOUT 到达目标颜色后保持不透明；其余时间轴结束后应回到全透明。
      screen.element.style.opacity = String(clamp01(timeline.stay ? timeline.toAlpha : 0));
      return;
    }
    rafId = requestAnimationFrame(tick);
  };

  const applyFade = (payload: FadePayload): void => {
    const target = ensureScreen();
    if (!target) {
      log('env_fade：当前环境没有 document，无法呈现覆盖层');
      return;
    }
    fadeCount += 1;
    lastPayload = payload;
    lastSummary = `rgba(${payload.color.r},${payload.color.g},${payload.color.b},${payload.color.a})` +
      ` ${payload.duration}s/hold ${payload.hold}s/flags ${payload.flags}`;
    const timeline = buildTimeline(payload, 0);
    target.timeline = timeline;
    target.element.style.background = `rgb(${timeline.colorRgb})`;
    target.element.style.mixBlendMode = (payload.flags & FFADE_MODULATE) !== 0 ? 'multiply' : 'normal';
    target.element.style.opacity = String(clamp01(timeline.fromAlpha));
    if (rafId) cancelAnimationFrame(rafId);
    // 同帧生成模板可能阻塞主线程，淡屏时长从首个可绘制帧开始计算。
    rafId = requestAnimationFrame(() => {
      if (target.timeline !== timeline) return;
      target.timeline = { ...timeline, startedAt: performance.now() };
      tick();
    });
  };

  return {
    onMapLoad(): void {
      removeScreen();
      fadeCount = 0;
      lastSummary = '—';
      lastPayload = null;
    },
    onEvent(event: EntityEvent): void {
      if (event.kind !== 'env_fade') return;
      const payload = parseFadeDetail(event.detail);
      if (!payload) {
        log(`env_fade：无法解析载荷（${String(event.detail).slice(0, 80)}）`);
        return;
      }
      applyFade(payload);
    },
    statusText(): string {
      const screenState = screen?.timeline ? '覆盖层播放中' : screen ? '覆盖层就绪' : '无覆盖层';
      const color = lastPayload
        ? `rgba(${lastPayload.color.r},${lastPayload.color.g},${lastPayload.color.b},${lastPayload.color.a})`
        : '—';
      return `渐变 ${fadeCount} 次；最近 ${lastSummary}；${screenState}；最近颜色 ${color}`;
    },
    dispose(): void {
      removeScreen();
      lastPayload = null;
      lastSummary = '—';
    },
  };
}
