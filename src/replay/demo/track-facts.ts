/** 录像轨迹的运动与生命体征统计、区间合并与展示格式化（纯数据，无 DOM 依赖）。 */

import type { PlayerSample, PlayerTrack } from './demo.js';

/** 一个数值夹在区间内。 */
export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 文件大小的可读写法：小于 1 MB 用 KB，否则 MB（一位小数）。 */
export function fmtSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** 把同一身份的多次在场并成互不重叠的区间列表（按起始升序）。 */
export function mergeSpans(
  list: Array<{ from: number; to: number; entity: number }>,
): Array<{ from: number; to: number; entity: number }> {
  const sorted = [...list].sort((a, b) => a.from - b.from);
  const out: Array<{ from: number; to: number; entity: number }> = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    // 相邻（上一段结束 = 下一段开始）也算连续，不画零宽断口
    if (last && s.from <= last.to) {
      last.to = Math.max(last.to, s.to);
      continue;
    }
    out.push({ from: s.from, to: s.to, entity: s.entity });
  }
  return out;
}

/** 一条采样是不是观察/未分配状态（team 0 = 未选阵营、1 = 观察者）。 */
export function isObserveSample(p: PlayerSample): boolean {
  return p.team === 0 || p.team === 1;
}

/** Source 队伍号 → 显示标签（0 未分配、1 观察者、2 T、3 CT）。 */
export function teamLabel(team: number | null | undefined): string {
  switch (team) {
    case 1:
      return '观察者';
    case 2:
      return 'T';
    case 3:
      return 'CT';
    case 0:
      return '未分配';
    default:
      return '—';
  }
}

/** 一条轨迹的运动 + 生命体征汇总：全部取自采样里已有的字段，不做推算。 */
export interface TrackFacts {
  frames: number;
  distance: number;
  yawRange: number;
  /** 本人走位跨度（世界包围盒对角线，HU）：只取非观察采样的包围盒。 */
  extent: number;
  teams: number[];
  hp: { min: number; max: number } | null;
  deaths: number[];
  deadFrames: number;
  /** 死亡后的自由视角时长（秒，时间加权，口径同 `observeSeconds`）。 */
  deadSeconds: number;
  /** 观察/未分配的采样条数（`team === 0` 未选阵营 / `1` 观察者）。 */
  observeFrames: number;
  /** 这些采样点覆盖的总时长（秒）与其中观察/未分配的时长 —— 占比一律用这两个数算。 */
  seconds: number;
  observeSeconds: number;
}

/** 从一条轨迹的采样里切出落在 `ranges`（升序、互不重叠）内的采样段，追加到 `out`。 */
export function collectSegments(
  samples: ReadonlyArray<PlayerSample>,
  ranges: ReadonlyArray<{ from: number; to: number }>,
  out: PlayerSample[][],
): void {
  let k = 0;
  for (const r of ranges) {
    const seg: PlayerSample[] = [];
    while (k < samples.length && samples[k].tick < r.from) k++;
    while (k < samples.length && samples[k].tick <= r.to) {
      seg.push(samples[k]);
      k++;
    }
    if (seg.length > 0) out.push(seg);
  }
}

/** 一份采样集合的运动 + 生命体征汇总（花名册行与详情共用）。 */
export function factsFromSegments(segs: ReadonlyArray<PlayerSample[]>, tickInterval: number): TrackFacts | null {
  if (segs.length === 0) return null;
  const ordered = [...segs].sort((a, b) => a[0].tick - b[0].tick);
  const bmin = [Infinity, Infinity, Infinity];
  const bmax = [-Infinity, -Infinity, -Infinity];
  let ylo = Infinity;
  let yhi = -Infinity;
  let ownFrames = 0;
  const teams = new Set<number>();
  let hpMin: number | null = null;
  let hpMax: number | null = null;
  let deadFrames = 0;
  let deadSeconds = 0;
  let observeFrames = 0;
  let totalSeconds = 0;
  let observeSeconds = 0;
  let frames = 0;
  const deaths: number[] = [];
  const deathTicks = new Set<number>();
  for (const s of ordered) {
    frames += s.length;
    for (let i = 0; i < s.length; i++) {
      const p = s[i];
      if (!isObserveSample(p)) {
        ownFrames++;
        for (let k = 0; k < 3; k++) {
          const v = p.pos[k];
          if (v < bmin[k]) bmin[k] = v;
          if (v > bmax[k]) bmax[k] = v;
        }
        if (p.yaw < ylo) ylo = p.yaw;
        if (p.yaw > yhi) yhi = p.yaw;
      }
      if (p.team !== null) teams.add(p.team);
      const dur = (i + 1 < s.length ? s[i + 1].tick - p.tick : i > 0 ? p.tick - s[i - 1].tick : 0) * tickInterval;
      if (dur > 0) totalSeconds += dur;
      if (isObserveSample(p)) {
        observeFrames++;
        if (dur > 0) observeSeconds += dur;
      }
      if (p.health !== null) {
        hpMin = hpMin === null ? p.health : Math.min(hpMin, p.health);
        hpMax = hpMax === null ? p.health : Math.max(hpMax, p.health);
        if (p.health <= 0 || p.lifeState === 2) {
          deadFrames++;
          if (dur > 0) deadSeconds += dur;
        }
      }
      if (i > 0) {
        const prev = s[i - 1];
        const byLife = prev.lifeState !== 2 && p.lifeState !== null && p.lifeState === 2;
        const byHp = (prev.health === null || prev.health > 0) && p.health !== null && p.health <= 0;
        if ((byLife || byHp) && !deathTicks.has(p.tick)) {
          deathTicks.add(p.tick);
          deaths.push(p.tick * tickInterval);
        }
      }
    }
  }
  let distance = 0;
  for (const s of ordered) {
    for (let i = 1; i < s.length; i++) {
      if (isObserveSample(s[i - 1]) || isObserveSample(s[i])) continue;
      const a = s[i - 1].pos;
      const b = s[i].pos;
      distance += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
  }
  return {
    frames,
    distance,
    yawRange: ownFrames > 0 ? yhi - ylo : 0,
    extent:
      ownFrames > 0 ? Math.round(Math.hypot(bmax[0] - bmin[0], bmax[1] - bmin[1], bmax[2] - bmin[2])) : 0,
    teams: [...teams].sort((a, b) => a - b),
    hp: hpMin === null || hpMax === null ? null : { min: hpMin, max: hpMax },
    deaths,
    deadFrames,
    deadSeconds,
    observeFrames,
    seconds: totalSeconds,
    observeSeconds,
  };
}

/** 一整条轨迹的汇总。 */
export function trackFacts(track: PlayerTrack, tickInterval: number): TrackFacts | null {
  if (track.samples.length === 0) return null;
  return factsFromSegments([track.samples], tickInterval);
}

/** 一个身份自己的读数 —— 按它自己的在场区间逐段裁切，并跨轨迹合并。 */
export function trackFactsAcross(
  tracks: ReadonlyMap<number, PlayerTrack>,
  spans: ReadonlyArray<{ from: number; to: number; entity: number }>,
  tickInterval: number,
): TrackFacts | null {
  const rangesByEntity = new Map<number, Array<{ from: number; to: number }>>();
  for (const s of spans) {
    const list = rangesByEntity.get(s.entity);
    if (list) list.push({ from: s.from, to: s.to });
    else rangesByEntity.set(s.entity, [{ from: s.from, to: s.to }]);
  }
  const segs: PlayerSample[][] = [];
  for (const [entity, ranges] of rangesByEntity) {
    const track = tracks.get(entity);
    if (!track || track.samples.length === 0) continue;
    collectSegments(track.samples, ranges, segs);
  }
  return factsFromSegments(segs, tickInterval);
}
