/** 核心屏幕文字（`game_text`）：解析载荷、按独立通道渲染并驱动淡入/停留/淡出生命周期。 */
import type { EntityEvent } from '../../ts-shared/entity/types.js';

export interface GameTextPayload {
  message: string;
  channel: number;
  x: number;
  y: number;
  color: string;
  holdtime: number;
  fadein: number;
  fadeout: number;
}

const OVERLAY_Z_INDEX = '2147482900';

function numberOr(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseFloat(value) : Number.NaN;
  return Number.isFinite(n) ? n : fallback;
}

function parseSourceRgb(raw: unknown): string {
  if (typeof raw !== 'string') return 'rgb(255, 255, 255)';
  const parts = raw.trim().split(/\s+/).map(Number);
  if (parts.length < 3 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1]) || !Number.isFinite(parts[2])) {
    return 'rgb(255, 255, 255)';
  }
  const r = Math.min(255, Math.max(0, Math.round(parts[0])));
  const g = Math.min(255, Math.max(0, Math.round(parts[1])));
  const b = Math.min(255, Math.max(0, Math.round(parts[2])));
  return `rgb(${r}, ${g}, ${b})`;
}

/** 解析 `game_text` 事件载荷：支持结构化 JSON 与旧纯文本回退。 */
export function parseGameTextDetail(detail: string | undefined): GameTextPayload | null {
  if (!detail) return null;
  const trimmed = detail.trim();
  if (trimmed.startsWith('{')) {
    try {
      const raw = JSON.parse(trimmed) as Record<string, unknown>;
      const message = typeof raw.message === 'string' ? raw.message : '';
      if (!message) return null;
      const ch = Math.max(0, Math.min(5, Math.round(numberOr(raw.channel, 0))));
      return {
        message,
        channel: ch,
        x: numberOr(raw.x, -1),
        y: numberOr(raw.y, -1),
        color: parseSourceRgb(raw.color),
        holdtime: Math.max(0, numberOr(raw.holdtime, 1.5)),
        fadein: Math.max(0, numberOr(raw.fadein, 0)),
        fadeout: Math.max(0, numberOr(raw.fadeout, 0)),
      };
    } catch {
      return null;
    }
  }
  return {
    message: detail,
    channel: 0,
    x: -1,
    y: -1,
    color: 'rgb(255, 255, 255)',
    holdtime: 2.0,
    fadein: 0,
    fadeout: 0.3,
  };
}

interface ChannelEntry {
  element: HTMLDivElement;
  startedAt: number;
  fadeinMs: number;
  holdMs: number;
  fadeoutMs: number;
}

export interface CoreGameTextOverlay {
  onMapLoad(): void;
  onEvent(event: EntityEvent): void;
  dispose(): void;
}

function sampleOpacity(entry: ChannelEntry, elapsedMs: number): number {
  const { fadeinMs, holdMs, fadeoutMs } = entry;
  if (fadeinMs > 0 && elapsedMs < fadeinMs) {
    return Math.min(1, Math.max(0, elapsedMs / fadeinMs));
  }
  const holdEnd = fadeinMs + holdMs;
  if (elapsedMs < holdEnd) return 1;
  if (fadeoutMs <= 0) return 0;
  const tail = elapsedMs - holdEnd;
  if (tail < fadeoutMs) return Math.min(1, Math.max(0, 1 - tail / fadeoutMs));
  return 0;
}

export function createGameTextOverlay(): CoreGameTextOverlay {
  let root: HTMLDivElement | null = null;
  const channels = new Map<number, ChannelEntry>();
  let rafId = 0;

  const ensureRoot = (): HTMLDivElement | null => {
    if (typeof document === 'undefined' || !document.body) return null;
    if (root) return root;
    const el = document.createElement('div');
    el.id = 'game-text-overlay';
    el.style.position = 'fixed';
    el.style.inset = '0';
    el.style.pointerEvents = 'none';
    el.style.zIndex = OVERLAY_Z_INDEX;
    el.style.overflow = 'hidden';
    document.body.appendChild(el);
    root = el;
    return root;
  };

  const stopRaf = (): void => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const clearAll = (): void => {
    stopRaf();
    channels.clear();
    if (root) {
      root.remove();
      root = null;
    }
  };

  const tick = (): void => {
    rafId = 0;
    if (channels.size === 0) return;
    const now = performance.now();
    for (const [ch, entry] of [...channels]) {
      const elapsed = now - entry.startedAt;
      const total = entry.fadeinMs + entry.holdMs + entry.fadeoutMs;
      if (elapsed >= total) {
        entry.element.remove();
        channels.delete(ch);
        continue;
      }
      entry.element.style.opacity = String(sampleOpacity(entry, elapsed));
    }
    if (channels.size > 0) rafId = requestAnimationFrame(tick);
  };

  const show = (payload: GameTextPayload): void => {
    const container = ensureRoot();
    if (!container) return;
    const existing = channels.get(payload.channel);
    const el = existing?.element ?? document.createElement('div');
    el.dataset.channel = String(payload.channel);
    el.textContent = payload.message;
    el.style.position = 'fixed';
    el.style.whiteSpace = 'pre';
    el.style.fontFamily = 'system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    el.style.fontSize = 'clamp(16px, 2.2vw, 26px)';
    el.style.fontWeight = '600';
    el.style.lineHeight = '1.25';
    el.style.color = payload.color;
    el.style.textShadow = '0 1px 4px rgba(0, 0, 0, 0.85)';
    if (payload.x < 0) {
      el.style.left = '50%';
      el.style.transform = 'translateX(-50%)';
      el.style.textAlign = 'center';
    } else {
      const xPct = Math.min(100, Math.max(0, payload.x * 100));
      el.style.left = `${xPct}%`;
      el.style.transform = 'none';
      el.style.textAlign = 'left';
    }
    if (payload.y < 0) {
      el.style.top = '50%';
    } else {
      const yPct = Math.min(100, Math.max(0, payload.y * 100));
      el.style.top = `${yPct}%`;
    }
    const entry: ChannelEntry = {
      element: el,
      startedAt: performance.now(),
      fadeinMs: payload.fadein * 1000,
      holdMs: payload.holdtime * 1000,
      fadeoutMs: payload.fadeout * 1000,
    };
    el.style.opacity = String(sampleOpacity(entry, 0));
    if (!existing) container.appendChild(el);
    channels.set(payload.channel, entry);
    if (!rafId) rafId = requestAnimationFrame(tick);
  };

  return {
    onMapLoad(): void {
      clearAll();
    },
    onEvent(event: EntityEvent): void {
      if (event.kind !== 'game_text') return;
      const payload = parseGameTextDetail(event.detail);
      if (!payload) return;
      show(payload);
    },
    dispose(): void {
      clearAll();
    },
  };
}
