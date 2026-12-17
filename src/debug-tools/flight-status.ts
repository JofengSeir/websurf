/** 飞行轨迹状态文案（debug 准星旁状态条与轨迹旁 3D 标签共用，不进入 game / viewer 产物）。 */

/** 复播状态快照：字段与 `FlightPathRecorder` / debug 渲染器同口径。 */
export interface FlightPlaybackSnapshot {
  tMs: number;
  durationMs: number;
  speed: number;
  loop: boolean;
  paused: boolean;
}

/** 预览滑块状态：`ratio` 为 0..1，`tMs` 为当前预览时刻。 */
export interface FlightPreviewSnapshot {
  ratio: number;
  tMs: number;
  durationMs: number;
}

/** 轨迹状态输入：录制状态 + 复播状态 + 预览状态（渲染器/面板共用一份快照）。 */
export interface FlightStatusSnapshot {
  recording: boolean;
  count: number;
  durationMs: number;
  playback: FlightPlaybackSnapshot | null;
  preview: FlightPreviewSnapshot;
}

/** 状态色调：与 debug 主题（`apps/debug/web/index.html`）的 --err / --accent / --warn 及轨迹紫色对应。 */
export type FlightStatusTone = 'recording' | 'playing' | 'paused' | 'ready' | 'none';

/** 准星旁状态条模型：`visible=false` 时调用方不渲染。 */
export interface FlightChipModel {
  visible: boolean;
  tone: FlightStatusTone;
  text: string;
  title: string;
}

/** 3D 轨迹旁信息标签模型：两行文本 + 左侧色条色调。 */
export interface FlightTrailLabelModel {
  visible: boolean;
  tone: FlightStatusTone;
  line1: string;
  line2: string;
}

/** 色调色值（WebGL 画布用；与 debug 主题 CSS 变量同步维护）。 */
export const FLIGHT_STATUS_TONE_COLORS: Readonly<Record<FlightStatusTone, string>> = {
  recording: '#e0857b',
  playing: '#d9973f',
  paused: '#d4b26a',
  ready: '#c084fc',
  none: '#a39c91',
};

const secs = (ms: number): string => `${(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000).toFixed(1)}s`;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** 归一输入：非法数值按 0 处理，计数取整；预览时刻夹到轨迹时长内。 */
function normalize(input: FlightStatusSnapshot): {
  recording: boolean;
  count: number;
  durationMs: number;
  playback: FlightPlaybackSnapshot | null;
  previewTMs: number;
  previewDurationMs: number;
} {
  const recording = input.recording === true;
  const count = Math.max(0, Math.floor(Number.isFinite(input.count) ? input.count : 0));
  const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0);
  const rawPb = input.playback;
  const playback =
    rawPb && typeof rawPb === 'object'
      ? {
          tMs: Math.max(0, Number.isFinite(rawPb.tMs) ? rawPb.tMs : 0),
          durationMs: Math.max(0, Number.isFinite(rawPb.durationMs) ? rawPb.durationMs : durationMs),
          speed: Number.isFinite(rawPb.speed) && rawPb.speed > 0 ? rawPb.speed : 1,
          loop: rawPb.loop === true,
          paused: rawPb.paused === true,
        }
      : null;
  const preview = input.preview;
  const previewDurationMs = Math.max(
    0,
    preview && Number.isFinite(preview.durationMs) ? preview.durationMs : durationMs,
  );
  const previewTMs = clamp(
    preview && Number.isFinite(preview.tMs) ? preview.tMs : previewDurationMs,
    0,
    previewDurationMs,
  );
  return { recording, count, durationMs, playback, previewTMs, previewDurationMs };
}

/** 决定当前状态色调与录制/复播/空闲分支：录制优先于复播，`count=0` 且未录制视为无轨迹。 */
function toneOf(n: ReturnType<typeof normalize>): FlightStatusTone {
  if (n.recording) return 'recording';
  if (n.playback) return n.playback.paused ? 'paused' : 'playing';
  if (n.count > 0) return 'ready';
  return 'none';
}

/** 准星旁状态条：录制/复播/暂停/空闲四态，无轨迹时隐藏。 */
export function formatFlightChip(input: FlightStatusSnapshot): FlightChipModel {
  const n = normalize(input);
  const tone = toneOf(n);
  if (tone === 'none' || (!n.recording && n.count === 0)) {
    return { visible: false, tone: 'none', text: '', title: '' };
  }
  if (tone === 'recording') {
    return {
      visible: true,
      tone,
      text: `● 录制中 ${secs(n.durationMs)} · ${n.count} 点`,
      title: `正在录制相机飞行轨迹：${n.count} 点，已录 ${secs(n.durationMs)}；3D 轨迹与标签在录制期间隐藏`,
    };
  }
  const pb = n.playback;
  if (pb) {
    const t = clamp(pb.tMs, 0, pb.durationMs);
    const label = pb.paused ? '⏸ 暂停' : '▶ 复播';
    const loop = pb.loop ? ' · 循环' : '';
    return {
      visible: true,
      tone,
      text: `${label} ${secs(t)} / ${secs(pb.durationMs)}`,
      title: `${pb.paused ? '已暂停复播' : '正在复播'}飞行轨迹：${secs(t)} / ${secs(pb.durationMs)} · ${pb.speed}×${loop}，共 ${n.count} 点`,
    };
  }
  return {
    visible: true,
    tone,
    text: `轨迹 ${n.count} 点 · ${secs(n.durationMs)}`,
    title: `已有飞行轨迹：${n.count} 点，时长 ${secs(n.durationMs)}；可拖动「预览」滑块查看轨迹上的时刻`,
  };
}

/** 轨迹旁 3D 信息标签：首行点数/时长，次行录制/复播/预览时刻；无轨迹时隐藏。 */
export function formatFlightTrailLabel(input: FlightStatusSnapshot): FlightTrailLabelModel {
  const n = normalize(input);
  const tone = toneOf(n);
  if (tone === 'none' || (!n.recording && n.count === 0)) {
    return { visible: false, tone: 'none', line1: '', line2: '' };
  }
  const line1 = `飞行轨迹 · ${n.count} 点 · ${secs(n.durationMs)}`;
  if (tone === 'recording') {
    return { visible: true, tone, line1, line2: `● 录制中 ${secs(n.durationMs)} · ${n.count} 点` };
  }
  const pb = n.playback;
  if (pb) {
    const t = clamp(pb.tMs, 0, pb.durationMs);
    const mode = pb.paused ? '⏸ 复播暂停' : '▶ 复播';
    return {
      visible: true,
      tone,
      line1,
      line2: `${mode} ${secs(t)} / ${secs(pb.durationMs)} · ${pb.speed}×${pb.loop ? ' · 循环' : ''}`,
    };
  }
  return { visible: true, tone, line1, line2: `预览 ${secs(n.previewTMs)} / ${secs(n.previewDurationMs)}` };
}
