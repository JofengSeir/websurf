/**
 * 两条回放轨迹的逐帧比对纯计算层（无 DOM / Three.js 依赖）。
 *
 * 所有指标严格基于两条记录的真实帧数据（时间戳、3D 位置、朝向 yaw/pitch、速度与重力），
 * 不假设或编造地图地形名称；位置偏差按基准轨 A 当前帧的水平朝向分解为前后 / 左右 / 高低分量。
 */
import type { Clip, Track } from '../types.js';
import { indexInClip, sampleClip } from '../sampling.js';
import {
  formatDeltaEnergyPct,
  formatFixed,
  formatValuePair,
  roundTo,
} from './format.js';

/** 默认 Source / Surf 重力加速度（HU/s²），按单位质量 m = 1 计算比势能与比机械能。 */
export const DEFAULT_COMPARE_GRAVITY = 800;

export type CompareAlignMode = 'spatial' | 'time' | 'progress';

/**
 * 两条轨迹的地图可信度三态（按 trim + 小写后的头部地图名比较）。
 * same 只表示记录头 map 字段相同，不保证同一风格/轨道/阶段（meta.style/track/stage 可能不同）。
 */
export type ReplayMapStatus = 'same' | 'different' | 'unknown';

/** 两条轨道的地图判定结果：A/B 地图名（trim 后保留原始大小写，未记录为空串）与三态。 */
export interface ReplayMapInfo {
  mapA: string;
  mapB: string;
  mapStatus: ReplayMapStatus;
}

/** 读取记录头地图名：缺失记空串，仅去首尾空白，比较时再转小写。 */
function readMapName(track: Track): string {
  return (track.clip.meta?.map ?? '').trim();
}

/**
 * 判定两条轨道的地图可信度：两侧非空且忽略大小写相等 → same；两侧非空不等 → different；
 * 其余（含 .rec 与 V2 的空图）→ unknown。same 仅代表记录头地图字段一致，不代表同风格/轨道/阶段。
 */
export function resolveReplayMapInfo(trackA: Track, trackB: Track): ReplayMapInfo {
  const mapA = readMapName(trackA);
  const mapB = readMapName(trackB);
  let mapStatus: ReplayMapStatus = 'unknown';
  if (mapA !== '' && mapB !== '') {
    mapStatus = mapA.toLowerCase() === mapB.toLowerCase() ? 'same' : 'different';
  }
  return { mapA, mapB, mapStatus };
}

export type PaceState = 'faster' | 'even' | 'slower';

/** 某一比对帧上的玩家姿态（供比对页同时绘制 A/B 两个状态模型，与回放幽灵同一口径）。 */
export interface ComparePose {
  pos: [number, number, number];
  yawDeg: number;
  pitchDeg: number;
  hullHeight: number;
  eyeHeight: number;
  standTopExt: number;
  standBottomExt: number;
}

/** 实时读数与关键点共用的视角差显示值：偏航/俯仰先各自取整到 0 位，再合成二维模并取整。 */
export function displayAngleDeltaDeg(deltaYawDeg: number, deltaPitchDeg: number): number {
  const yawShown = roundTo(deltaYawDeg, 0);
  const pitchShown = roundTo(deltaPitchDeg, 0);
  return roundTo(Math.hypot(yawShown, pitchShown), 0);
}

export interface CompareFrame {
  /** 基准轨 A 正式跑内的相对时间（秒）。 */
  relTimeA: number;
  /** 基准轨 A 在主时钟下的时间（秒，用于跳转播放头）。 */
  clockTimeA: number;
  /** 归一化进度 [0, 1]（用于底部比对带横轴映射）。 */
  ratio: number;
  /** 对应基准轨 A 的原始帧下标。 */
  indexA: number;
  /** 对应对比轨 B 的原始帧下标。 */
  indexB: number;
  /** 基准轨 A 3D 位置（viewer 坐标系：Y 为高度）。 */
  posA: [number, number, number];
  /** 对比轨 B 3D 位置。 */
  posB: [number, number, number];
  /** 基准轨 A 在该帧的姿态与碰撞体尺寸（由 sampleClip 取得）。 */
  poseA: ComparePose;
  /** 对比轨 B 在该帧的姿态与碰撞体尺寸。 */
  poseB: ComparePose;
  /**
   * 相对时间差（秒）= relTimeB − relTimeA。仅当对齐模式为 spatial（匹配到同一位置）
   * 或 progress（匹配到同一进度）时，正/负可解读为 B 到达该处更慢/更快（落后/领先）；
   * alignMode='time' 时两帧只是同一相对时刻的最近匹配，此值仅是时间戳采样残差，不表示先后。
   */
  deltaTime: number;
  /** B 相对 A 的局部前向差（HU，沿 A 当前帧水平朝向，正 = B 在前）。 */
  deltaForward: number;
  /** B 相对 A 的局部横向差（HU，沿 A 当前帧右侧，正 = 偏右，负 = 偏左）。 */
  deltaRight: number;
  /** B 相对 A 的高度差（HU，正 = 偏高，负 = 偏低）。 */
  deltaUp: number;
  /** 3D 欧氏距离偏差（HU）。 */
  dist3d: number;
  /** 水平偏航角差（度，[-180, 180]，正 = 偏左/逆时针，负 = 偏右）。 */
  deltaYawDeg: number;
  /** 俯仰角差（度，B − A；正 = B 更上仰，负 = B 更下俯）。 */
  deltaPitchDeg: number;
  /**
   * 视角朝向差的合成值（度）= Math.hypot(deltaYawDeg, deltaPitchDeg)，
   * 是偏航/俯仰两分量差值的二维矢量模，不是三维球面夹角。显示值统一走 displayAngleDeltaDeg：
   * 先把两分量各自取整到 0 位再合成并取整，实时读数和关键点共用同一口径。
   */
  angleDeltaDeg: number;
  /** 3D 合速度（HU/s）。 */
  speedA: number;
  speedB: number;
  /** 水平速度（HU/s）。 */
  horizSpeedA: number;
  horizSpeedB: number;
  /** 原始速度差（speedB − speedA），仅供阈值/评分；成对显示用 formatValuePair(speedA, speedB) 同舍入值推导。 */
  deltaSpeed: number;
  /** 比动能 0.5 * v²（HU²/s²）。 */
  keA: number;
  keB: number;
  /** 比重力势能 g * (y − yRef)（HU²/s²）。 */
  peA: number;
  peB: number;
  /** 比机械能 E = Ek + Ep（HU²/s²）。 */
  meA: number;
  meB: number;
  /** 原始相对机械能差百分比 = (meB − meA) / max(|meA|, 1e4) × 100；显示用 formatDeltaEnergyPct 一次舍入。 */
  deltaMePct: number;
  /** 本采样步长内 B 的机械能净损耗（≥ 0）。 */
  energyLossStepB: number;
  /** 当前帧的快慢分级（基于速度差）。 */
  pace: PaceState;
}

export interface PaceBand {
  startRatio: number;
  endRatio: number;
  state: PaceState;
}

export interface EnergyLossBand {
  startRatio: number;
  endRatio: number;
  clockTimeA: number;
  /** 窗口内累计损耗占基准机械能规模的百分比。 */
  lossPct: number;
  severity: 'warn' | 'err';
}

export interface CompareMoment {
  /** height 为空间位置偏离（主轴可为前/后、右/左或高/低）；文案方向均指 B 相对 A。 */
  kind: 'energy' | 'speed' | 'height' | 'angle';
  clockTimeA: number;
  relTimeA: number;
  ratio: number;
  label: string;
  detail: string;
  severity: 'warn' | 'err';
}

export interface TrackSummary {
  duration: number;
  avgSpeed: number;
  peakSpeed: number;
  avgHorizSpeed: number;
  /** 平均比动能 0.5 * v²（只由速度大小决定）。 */
  avgKe: number;
  /** 相对共享最低点 yRef=min(minY_A, minY_B) 的平均比机械能；仅 spatialAllowed=true（同图可信）时有展示意义。 */
  avgMe: number;
  /** 逐帧比机械能下降量累计（对 yRef 平移不变；掉能量级依赖共同最低点，非同图不得展示）。 */
  energyLoss: number;
  /**
   * 机械能保持率（%）：clamp(100 × (1 − energyLoss / Math.max(firstMe + energyGain, 1)), 0, 100)。
   * energyLoss 为该正式跑段逐帧机械能下降量之和，energyGain 为上升量之和，firstMe 为起跑帧机械能；
   * 三者都按两条轨共享的 yRef=min(minY_A, minY_B) 计算，因此 firstMe/分母与另一条轨的最低点相关。
   * 仅在同图可信（spatialAllowed=true）时展示。
   */
  energyRetentionPct: number;
}

/**
 * 两条轨迹的完整比对结果。
 *
 * spatialAllowed=false（地图不同或未确认同图）时：spatial 对齐回退为 time；energyLossBands 为空、
 * keyMoments 只保留 speed 类；以下空间/能量字段仍按原公式计算但调用方必须隐藏、不得展示：
 * avgDist3d/maxDist3d、avgAngleDeltaDeg/maxAngleDeltaDeg、avgAbsUp/avgAbsRight、
 * summaryA/B 的 avgKe/avgMe/energyLoss/energyRetentionPct，以及 frames 上的
 * deltaUp/deltaRight/deltaYawDeg/deltaPitchDeg/angleDeltaDeg/dist3d、keA/keB/peA/peB/meA/meB/deltaMePct/energyLossStepB。
 * 可信（spatialAllowed=true）时，两条轨迹共用 yRef = min(A.minY, B.minY)，能量读数是相对共同最低点的口径；
 * summaryA/B 的 avgMe 与 energyRetentionPct 均依赖该共享零点，不能脱离另一条轨单独解读。
 * 时间字段（duration、relTime、deltaTime）与速度大小（speed）不依赖 yRef，可在地图不可信时展示。
 */
export interface ReplayComparison {
  alignMode: CompareAlignMode;
  gravity: number;
  trackAId: string;
  trackBId: string;
  trackAName: string;
  trackBName: string;
  /** A 侧记录头地图名（trim 后保留原始大小写；未记录为空串）。 */
  mapA: string;
  /** B 侧记录头地图名（trim 后保留原始大小写；未记录为空串）。 */
  mapB: string;
  /**
   * 地图三态；仅 same 或 unknown 且调用方确认同图时，空间/能量对比才可信。
   * same 只代表两侧记录头 map 字段一致，不代表同一风格/轨道/阶段。
   */
  mapStatus: ReplayMapStatus;
  /** A 正式跑段（meta.preFrames/frameCount 切出的有效帧）的未抽样帧数。 */
  runFrameCountA: number;
  /** B 正式跑段的未抽样帧数。 */
  runFrameCountB: number;
  /** 基准轨 A 正式跑在主时钟中的起止秒数（用于游标映射与跳帧）。 */
  clockStartA: number;
  clockEndA: number;
  summaryA: TrackSummary;
  summaryB: TrackSummary;
  /** 原始总耗时差（summaryB.duration − summaryA.duration；正 = B 慢，负 = B 快）；显示判词用 formatDurationPair 从显示用时推导。 */
  totalTimeDelta: number;
  /** 位置偏差等空间/能量汇总仅在同图可信（spatialAllowed=true）时展示；每帧偏差为 B 相对 A。 */
  avgDist3d: number;
  maxDist3d: number;
  /** 视角朝向差（hypot(yaw 差, pitch 差)，非球面夹角）的逐帧平均/峰值；仅同图可信时展示。 */
  avgAngleDeltaDeg: number;
  maxAngleDeltaDeg: number;
  avgAbsUp: number;
  avgAbsRight: number;
  /** 统计、色带与关键点用的抽样帧（由 A 正式跑段等间隔抽样并保留首末帧，约 600 点上限，不是全量帧）；游标实时读数用 compareFrameAtClockTime 逐帧求值。 */
  frames: readonly CompareFrame[];
  paceBands: readonly PaceBand[];
  energyLossBands: readonly EnergyLossBand[];
  keyMoments: readonly CompareMoment[];
}

interface PreparedRun {
  startIdx: number;
  endIdx: number;
  count: number;
  t0: number;
  duration: number;
  relT: Float64Array;
  arcLen: Float64Array;
  totalArc: number;
  vx: Float32Array;
  vy: Float32Array;
  vz: Float32Array;
  speed3d: Float32Array;
  speedHoriz: Float32Array;
  minY: number;
}

/** 逐帧游标求值所需的数据源；不挂到结果对象上，随 ReplayComparison 被弱引用回收。 */
interface CompareSource {
  clipA: Clip;
  clipB: Clip;
  runA: PreparedRun;
  runB: PreparedRun;
  offsetA: number;
  gravity: number;
  yRef: number;
}

const comparisonSources = new WeakMap<ReplayComparison, CompareSource>();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle180(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function runSliceBounds(clip: Clip): [number, number] {
  const n = clip.count;
  if (n <= 1) return [0, Math.max(0, n - 1)];
  const meta = clip.meta;
  if (meta && meta.frameCount > 1) {
    const start = clamp(meta.preFrames, 0, n - 2);
    const end = clamp(start + meta.frameCount - 1, start + 1, n - 1);
    return [start, end];
  }
  return [0, n - 1];
}

function prepareRun(clip: Clip): PreparedRun {
  const [startIdx, endIdx] = runSliceBounds(clip);
  const count = endIdx - startIdx + 1;
  const relT = new Float64Array(count);
  const arcLen = new Float64Array(count);
  const vx = new Float32Array(count);
  const vy = new Float32Array(count);
  const vz = new Float32Array(count);
  const speed3d = new Float32Array(count);
  const speedHoriz = new Float32Array(count);
  const t0 = clip.t[startIdx] ?? 0;
  let minY = Infinity;
  let totalArc = 0;

  for (let k = 0; k < count; k++) {
    const i = startIdx + k;
    relT[k] = clip.t[i] - t0;
    const p = i * 3;
    const x = clip.pos[p];
    const y = clip.pos[p + 1];
    const z = clip.pos[p + 2];
    if (y < minY) minY = y;
    if (k > 0) {
      const prev = (i - 1) * 3;
      totalArc += Math.hypot(x - clip.pos[prev], y - clip.pos[prev + 1], z - clip.pos[prev + 2]);
    }
    arcLen[k] = totalArc;

    let cvx = 0;
    let cvy = 0;
    let cvz = 0;
    if (clip.vel) {
      cvx = clip.vel[p];
      cvy = clip.vel[p + 1];
      cvz = clip.vel[p + 2];
    } else if (count >= 2) {
      const i0 = startIdx + Math.max(0, k - 1);
      const i1 = startIdx + Math.min(count - 1, k + 1);
      const dt = clip.t[i1] - clip.t[i0];
      if (dt > 1e-6) {
        const p0 = i0 * 3;
        const p1 = i1 * 3;
        cvx = (clip.pos[p1] - clip.pos[p0]) / dt;
        cvy = (clip.pos[p1 + 1] - clip.pos[p0 + 1]) / dt;
        cvz = (clip.pos[p1 + 2] - clip.pos[p0 + 2]) / dt;
      }
    }
    vx[k] = cvx;
    vy[k] = cvy;
    vz[k] = cvz;
    speed3d[k] = Math.hypot(cvx, cvy, cvz);
    speedHoriz[k] = Math.hypot(cvx, cvz);
  }

  return {
    startIdx,
    endIdx,
    count,
    t0,
    duration: count > 1 ? relT[count - 1] : 0,
    relT,
    arcLen,
    totalArc,
    vx,
    vy,
    vz,
    speed3d,
    speedHoriz,
    minY: Number.isFinite(minY) ? minY : 0,
  };
}

function summarizeRun(clip: Clip, run: PreparedRun, yRef: number, gravity: number): TrackSummary {
  if (run.count === 0) {
    return {
      duration: 0,
      avgSpeed: 0,
      peakSpeed: 0,
      avgHorizSpeed: 0,
      avgKe: 0,
      avgMe: 0,
      energyLoss: 0,
      energyRetentionPct: 100,
    };
  }
  let sumSpd = 0;
  let sumHoriz = 0;
  let peakSpd = 0;
  let sumKe = 0;
  let sumMe = 0;
  let energyLoss = 0;
  let energyGain = 0;
  let prevMe = 0;
  let firstMe = 0;

  for (let k = 0; k < run.count; k++) {
    const spd = run.speed3d[k];
    const hspd = run.speedHoriz[k];
    const y = clip.pos[(run.startIdx + k) * 3 + 1];
    const ke = 0.5 * spd * spd;
    const pe = gravity * (y - yRef);
    const me = ke + pe;
    sumSpd += spd;
    sumHoriz += hspd;
    if (spd > peakSpd) peakSpd = spd;
    sumKe += ke;
    sumMe += me;
    if (k === 0) {
      firstMe = me;
    } else {
      const diff = me - prevMe;
      if (diff < 0) energyLoss += -diff;
      else energyGain += diff;
    }
    prevMe = me;
  }

  const denom = Math.max(firstMe + energyGain, 1);
  const retention = clamp(100 * (1 - energyLoss / denom), 0, 100);
  return {
    duration: run.duration,
    avgSpeed: sumSpd / run.count,
    peakSpeed: peakSpd,
    avgHorizSpeed: sumHoriz / run.count,
    avgKe: sumKe / run.count,
    avgMe: sumMe / run.count,
    energyLoss,
    energyRetentionPct: retention,
  };
}

function lowerBound(arr: Float64Array, target: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(arr[lo - 1] - target) <= Math.abs(arr[lo] - target)) return lo - 1;
  return lo;
}

/** 根据基准轨 A 的当前帧下标，按指定对齐模式匹配对比轨 B 的帧下标。 */
function matchTrackBIndices(
  clipA: Clip,
  runA: PreparedRun,
  clipB: Clip,
  runB: PreparedRun,
  sampleIndicesA: number[],
  alignMode: CompareAlignMode,
): number[] {
  const m = sampleIndicesA.length;
  const out = new Array<number>(m);
  if (runB.count <= 1) {
    out.fill(0);
    return out;
  }

  if (alignMode === 'time') {
    for (let s = 0; s < m; s++) {
      const kA = sampleIndicesA[s];
      out[s] = lowerBound(runB.relT, runA.relT[kA]);
    }
    return out;
  }

  if (alignMode === 'progress') {
    const useArc = runA.totalArc > 1e-3 && runB.totalArc > 1e-3;
    for (let s = 0; s < m; s++) {
      const kA = sampleIndicesA[s];
      const frac = useArc
        ? runA.arcLen[kA] / runA.totalArc
        : runA.count > 1 ? kA / (runA.count - 1) : 0;
      out[s] = useArc
        ? lowerBound(runB.arcLen, frac * runB.totalArc)
        : clamp(Math.round(frac * (runB.count - 1)), 0, runB.count - 1);
    }
    return out;
  }

  // 'spatial'：单调滑动窗口最近点匹配，兼顾 O(N) 性能与路线顺序一致性。
  let cursorB = 0;
  const windowMax = Math.max(64, Math.ceil(runB.count * 0.18));
  for (let s = 0; s < m; s++) {
    const kA = sampleIndicesA[s];
    const pA = (runA.startIdx + kA) * 3;
    const ax = clipA.pos[pA];
    const ay = clipA.pos[pA + 1];
    const az = clipA.pos[pA + 2];
    const fracA = runA.count > 1 ? kA / (runA.count - 1) : 0;
    const expectedB = Math.round(fracA * (runB.count - 1));
    const lo = Math.max(cursorB, expectedB - windowMax);
    const hi = Math.min(runB.count - 1, Math.max(cursorB + windowMax, expectedB + windowMax));
    let bestK = cursorB;
    let bestDistSq = Infinity;
    for (let kB = lo; kB <= hi; kB++) {
      const pB = (runB.startIdx + kB) * 3;
      const dx = clipB.pos[pB] - ax;
      const dy = clipB.pos[pB + 1] - ay;
      const dz = clipB.pos[pB + 2] - az;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestK = kB;
      }
    }
    cursorB = bestK;
    out[s] = bestK;
  }
  return out;
}

function poseFromSample(sample: NonNullable<ReturnType<typeof sampleClip>>): ComparePose {
  return {
    pos: [sample.pos[0], sample.pos[1], sample.pos[2]],
    yawDeg: sample.ang[0],
    pitchDeg: sample.ang[1],
    hullHeight: sample.hullHeight,
    eyeHeight: sample.eyeHeight,
    standTopExt: sample.standTopExt,
    standBottomExt: sample.standBottomExt,
  };
}

function fallbackPose(x: number, y: number, z: number, yawDeg: number, pitchDeg: number): ComparePose {
  return { pos: [x, y, z], yawDeg, pitchDeg, hullHeight: 0, eyeHeight: 0, standTopExt: 0, standBottomExt: 0 };
}

function mechanicalEnergyAt(
  clip: Clip,
  run: PreparedRun,
  idx: number,
  gravity: number,
  yRef: number,
): number {
  const k = idx - run.startIdx;
  const speed = run.speed3d[k] ?? 0;
  const y = clip.pos[idx * 3 + 1] ?? 0;
  return 0.5 * speed * speed + gravity * (y - yRef);
}

/** 用一对原始帧下标现算一帧完整比对指标；抽样帧与逐帧游标共用，保证口径一致。 */
function buildCompareFrame(
  clipA: Clip,
  runA: PreparedRun,
  clipB: Clip,
  runB: PreparedRun,
  idxA: number,
  idxB: number,
  trackAOffset: number,
  gravity: number,
  yRef: number,
  prevMeB: number,
  hasPrevMeB: boolean,
): CompareFrame {
  const kA = idxA - runA.startIdx;
  const kB = idxB - runB.startIdx;
  const pA = idxA * 3;
  const pB = idxB * 3;

  const ax = clipA.pos[pA];
  const ay = clipA.pos[pA + 1];
  const az = clipA.pos[pA + 2];
  const bx = clipB.pos[pB];
  const by = clipB.pos[pB + 1];
  const bz = clipB.pos[pB + 2];

  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const dist3d = Math.hypot(dx, dy, dz);

  // viewer 坐标系约定：yaw = 0 面朝 -Z，逆时针为正（见 types.ts）。
  const yawA = clipA.ang[pA];
  const pitchA = clipA.ang[pA + 1];
  const yawB = clipB.ang[pB];
  const pitchB = clipB.ang[pB + 1];
  const radA = (yawA * Math.PI) / 180;
  const fwdX = -Math.sin(radA);
  const fwdZ = -Math.cos(radA);
  const rightX = Math.cos(radA);
  const rightZ = -Math.sin(radA);

  const deltaForward = dx * fwdX + dz * fwdZ;
  const deltaRight = dx * rightX + dz * rightZ;
  const deltaUp = dy;

  const deltaYawDeg = wrapAngle180(yawB - yawA);
  const deltaPitchDeg = pitchB - pitchA;
  const angleDeltaDeg = Math.hypot(deltaYawDeg, deltaPitchDeg);

  const speedA = runA.speed3d[kA];
  const speedB = runB.speed3d[kB];
  const horizSpeedA = runA.speedHoriz[kA];
  const horizSpeedB = runB.speedHoriz[kB];
  const deltaSpeed = speedB - speedA;

  const keA = 0.5 * speedA * speedA;
  const keB = 0.5 * speedB * speedB;
  const peA = gravity * (ay - yRef);
  const peB = gravity * (by - yRef);
  const meA = keA + peA;
  const meB = keB + peB;
  const deltaMePct = ((meB - meA) / Math.max(Math.abs(meA), 1e4)) * 100;
  const energyLossStepB = hasPrevMeB ? Math.max(0, prevMeB - meB) : 0;

  const relTimeA = runA.relT[kA];
  const relTimeB = runB.relT[kB];
  const deltaTime = relTimeB - relTimeA;
  const clockTimeA = trackAOffset + clipA.t[idxA];
  const ratio = runA.duration > 1e-6
    ? clamp(relTimeA / runA.duration, 0, 1)
    : runA.count > 1 ? kA / (runA.count - 1) : 0;

  const pace: PaceState = deltaSpeed > 25 ? 'faster' : deltaSpeed < -25 ? 'slower' : 'even';
  const sampleA = sampleClip(clipA, clipA.t[idxA]);
  const sampleB = sampleClip(clipB, clipB.t[idxB]);

  return {
    relTimeA,
    clockTimeA,
    ratio,
    indexA: idxA,
    indexB: idxB,
    posA: [ax, ay, az],
    posB: [bx, by, bz],
    poseA: sampleA ? poseFromSample(sampleA) : fallbackPose(ax, ay, az, yawA, pitchA),
    poseB: sampleB ? poseFromSample(sampleB) : fallbackPose(bx, by, bz, yawB, pitchB),
    deltaTime,
    deltaForward,
    deltaRight,
    deltaUp,
    dist3d,
    deltaYawDeg,
    deltaPitchDeg,
    angleDeltaDeg,
    speedA,
    speedB,
    horizSpeedA,
    horizSpeedB,
    deltaSpeed,
    keA,
    keB,
    peA,
    peB,
    meA,
    meB,
    deltaMePct,
    energyLossStepB,
    pace,
  };
}

/**
 * 计算两条轨道从起点到终点的全量比对结果。
 * spatialAllowed=false 且 alignMode='spatial' 时有效对齐回退为 'time' 并记入结果；
 * time / progress 不受影响。地图与空间/能量可信度见 ReplayMapInfo 与 ReplayComparison 注释。
 */
export function computeReplayComparison(
  trackA: Track,
  trackB: Track,
  alignMode: CompareAlignMode = 'spatial',
  gravity = DEFAULT_COMPARE_GRAVITY,
  spatialAllowed = true,
): ReplayComparison | null {
  const clipA = trackA.clip;
  const clipB = trackB.clip;
  if (clipA.count < 2 || clipB.count < 2) return null;

  const effectiveAlignMode: CompareAlignMode =
    !spatialAllowed && alignMode === 'spatial' ? 'time' : alignMode;
  const mapInfo = resolveReplayMapInfo(trackA, trackB);
  const runA = prepareRun(clipA);
  const runB = prepareRun(clipB);
  if (runA.count < 2 || runB.count < 2) return null;

  const yRef = Math.min(runA.minY, runB.minY);
  const summaryA = summarizeRun(clipA, runA, yRef, gravity);
  const summaryB = summarizeRun(clipB, runB, yRef, gravity);

  // 控制 UI 采样密度在 ≤ 600 点，保证拖动与重绘零卡顿同时保留首末帧。
  const maxSamples = 600;
  const stride = Math.max(1, Math.ceil((runA.count - 1) / (maxSamples - 1)));
  const sampleIndicesA: number[] = [];
  for (let k = 0; k < runA.count; k += stride) sampleIndicesA.push(k);
  if (sampleIndicesA[sampleIndicesA.length - 1] !== runA.count - 1) {
    sampleIndicesA.push(runA.count - 1);
  }

  const matchedB = matchTrackBIndices(clipA, runA, clipB, runB, sampleIndicesA, effectiveAlignMode);
  const frames: CompareFrame[] = [];
  let sumDist = 0;
  let maxDist = 0;
  let sumAng = 0;
  let maxAng = 0;
  let sumAbsUp = 0;
  let sumAbsRight = 0;
  let prevMeB = 0;

  for (let s = 0; s < sampleIndicesA.length; s++) {
    const kA = sampleIndicesA[s];
    const kB = matchedB[s];
    const idxA = runA.startIdx + kA;
    const idxB = runB.startIdx + kB;
    const frame = buildCompareFrame(
      clipA,
      runA,
      clipB,
      runB,
      idxA,
      idxB,
      trackA.offset,
      gravity,
      yRef,
      prevMeB,
      s > 0,
    );
    prevMeB = frame.meB;
    sumDist += frame.dist3d;
    if (frame.dist3d > maxDist) maxDist = frame.dist3d;
    sumAng += frame.angleDeltaDeg;
    if (frame.angleDeltaDeg > maxAng) maxAng = frame.angleDeltaDeg;
    sumAbsUp += Math.abs(frame.deltaUp);
    sumAbsRight += Math.abs(frame.deltaRight);
    frames.push(frame);
  }

  const paceBands = buildPaceBands(frames);
  const energyLossBands: EnergyLossBand[] = spatialAllowed
    ? buildEnergyLossBands(frames, Math.max(summaryA.avgMe, summaryB.avgMe, 1e5))
    : [];
  const keyMoments = extractKeyMoments(frames, energyLossBands, spatialAllowed);

  const comparison: ReplayComparison = {
    alignMode: effectiveAlignMode,
    gravity,
    trackAId: trackA.id,
    trackBId: trackB.id,
    trackAName: trackA.name,
    trackBName: trackB.name,
    mapA: mapInfo.mapA,
    mapB: mapInfo.mapB,
    mapStatus: mapInfo.mapStatus,
    runFrameCountA: runA.count,
    runFrameCountB: runB.count,
    clockStartA: trackA.offset + clipA.t[runA.startIdx],
    clockEndA: trackA.offset + clipA.t[runA.endIdx],
    summaryA,
    summaryB,
    totalTimeDelta: summaryB.duration - summaryA.duration,
    avgDist3d: sumDist / frames.length,
    maxDist3d: maxDist,
    avgAngleDeltaDeg: sumAng / frames.length,
    maxAngleDeltaDeg: maxAng,
    avgAbsUp: sumAbsUp / frames.length,
    avgAbsRight: sumAbsRight / frames.length,
    frames,
    paceBands,
    energyLossBands,
    keyMoments,
  };
  comparisonSources.set(comparison, {
    clipA,
    clipB,
    runA,
    runB,
    offsetA: trackA.offset,
    gravity,
    yRef,
  });
  return comparison;
}

function buildPaceBands(frames: readonly CompareFrame[]): PaceBand[] {
  if (frames.length < 2) return [];
  const raw: PaceBand[] = [];
  let start = 0;
  for (let i = 1; i <= frames.length; i++) {
    const endOfRun = i === frames.length || frames[i].pace !== frames[start].pace;
    if (!endOfRun) continue;
    const startRatio = frames[start].ratio;
    const endRatio = i < frames.length ? frames[i].ratio : 1;
    if (endRatio > startRatio) {
      raw.push({ startRatio, endRatio, state: frames[start].pace });
    }
    start = i;
  }
  return raw;
}

function buildEnergyLossBands(frames: readonly CompareFrame[], meScale: number): EnergyLossBand[] {
  if (frames.length < 3) return [];
  // 单步损耗超过平均机械能的 1.2% 即视为明显掉能帧，相邻帧合并为一个掉能区间。
  const stepThresh = meScale * 0.012;
  const bands: EnergyLossBand[] = [];
  let i = 0;
  while (i < frames.length) {
    if (frames[i].energyLossStepB < stepThresh) {
      i++;
      continue;
    }
    const start = i;
    let totalLoss = 0;
    while (i < frames.length && frames[i].energyLossStepB >= stepThresh * 0.45) {
      totalLoss += frames[i].energyLossStepB;
      i++;
    }
    const end = Math.min(i, frames.length - 1);
    const lossPct = (totalLoss / meScale) * 100;
    if (lossPct >= 1.5) {
      // 色带至少保留 0.015 的可见宽度：末帧 ratio=1 的单帧掉能向前展开，不能越过 1 或在末端裁成零宽。
      const minBandWidth = 0.015;
      const rawStart = clamp(frames[start].ratio, 0, 1);
      const rawEnd = clamp(frames[end].ratio, 0, 1);
      const endRatio = Math.min(1, Math.max(rawEnd, rawStart + minBandWidth));
      const startRatio = Math.max(0, Math.min(rawStart, endRatio - minBandWidth));
      bands.push({
        startRatio,
        endRatio,
        clockTimeA: frames[start].clockTimeA,
        lossPct,
        severity: lossPct >= 5 ? 'err' : 'warn',
      });
    }
  }
  return bands;
}

function extractKeyMoments(
  frames: readonly CompareFrame[],
  energyBands: readonly EnergyLossBand[],
  spatialAllowed: boolean,
): CompareMoment[] {
  if (frames.length === 0) return [];
  const candidates: (CompareMoment & { score: number })[] = [];

  // 1. 最大掉能区段（依赖共同最低点口径的机械能，仅同图可信时参与）
  if (spatialAllowed) {
    let worstEnergy: EnergyLossBand | null = null;
    for (const b of energyBands) {
      if (!worstEnergy || b.lossPct > worstEnergy.lossPct) worstEnergy = b;
    }
    if (worstEnergy) {
      const f = frameAtClockTime(frames, worstEnergy.clockTimeA);
      if (f) {
        candidates.push({
          kind: 'energy',
          clockTimeA: f.clockTimeA,
          relTimeA: f.relTimeA,
          ratio: f.ratio,
          label: 'B 机械能变化 ' + formatDeltaEnergyPct(-worstEnergy.lossPct, 1),
          detail: `机械能骤降`,
          severity: worstEnergy.severity,
          score: worstEnergy.lossPct * 20,
        });
      }
    }
  }

  // 2. 最大掉速点（只依赖地图无关的速度，untrusted 时唯一保留的关键点）
  let worstSpeed = frames[0];
  for (const f of frames) {
    if (f.deltaSpeed < worstSpeed.deltaSpeed) worstSpeed = f;
  }
  if (worstSpeed.deltaSpeed < -40) {
    const speedPair = formatValuePair(worstSpeed.speedA, worstSpeed.speedB, 0);
    candidates.push({
      kind: 'speed',
      clockTimeA: worstSpeed.clockTimeA,
      relTimeA: worstSpeed.relTimeA,
      ratio: worstSpeed.ratio,
      label: 'B 速度差 ' + speedPair.deltaText + ' u/s',
      detail: 'A ' + speedPair.aText + ' · B ' + speedPair.bText + ' u/s',
      severity: worstSpeed.deltaSpeed < -120 ? 'err' : 'warn',
      score: Math.abs(worstSpeed.deltaSpeed),
    });
  }

  // 3. 最大空间偏离点（沿 A 朝向分解为前/后、右/左、高/低三轴，取绝对值最大者；依赖同图坐标系）
  let worstDist = frames[0];
  for (const f of frames) {
    if (f.dist3d > worstDist.dist3d) worstDist = f;
  }
  if (spatialAllowed && worstDist.dist3d > 16) {
    const axes = [
      { value: worstDist.deltaUp, positive: '偏高', negative: '偏低' },
      { value: worstDist.deltaRight, positive: '偏右', negative: '偏左' },
      { value: worstDist.deltaForward, positive: '偏前', negative: '偏后' },
    ];
    let dominant = axes[0];
    for (let i = 1; i < axes.length; i++) {
      if (Math.abs(axes[i].value) > Math.abs(dominant.value)) dominant = axes[i];
    }
    const dominantRounded = roundTo(dominant.value, 0);
    if (dominantRounded !== 0) {
      const dir = dominantRounded > 0 ? dominant.positive : dominant.negative;
      candidates.push({
        kind: 'height',
        clockTimeA: worstDist.clockTimeA,
        relTimeA: worstDist.relTimeA,
        ratio: worstDist.ratio,
        label: 'B 相对 A ' + dir + ' ' + formatFixed(Math.abs(dominant.value), 0) + 'u',
        detail: '3D 偏离 ' + formatFixed(worstDist.dist3d, 0) + 'u',
        severity: worstDist.dist3d > 64 ? 'err' : 'warn',
        score: worstDist.dist3d * 1.5,
      });
    }
  }

  // 4. 最大视角朝向差（B 相对 A 的偏航与俯仰分量；显示值由各自舍入后的分量合成，依赖同图朝向定义）
  let worstAng = frames[0];
  for (const f of frames) {
    if (f.angleDeltaDeg > worstAng.angleDeltaDeg) worstAng = f;
  }
  if (spatialAllowed && worstAng.angleDeltaDeg > 8) {
    const yawShown = roundTo(worstAng.deltaYawDeg, 0);
    const pitchShown = roundTo(worstAng.deltaPitchDeg, 0);
    const shownAngleDeg = displayAngleDeltaDeg(worstAng.deltaYawDeg, worstAng.deltaPitchDeg);
    const yawPart = yawShown === 0
      ? '偏航 0°'
      : '偏航' + (yawShown > 0 ? '左' : '右') + ' ' + formatFixed(Math.abs(yawShown), 0) + '°';
    const pitchPart = pitchShown === 0
      ? '俯仰 0°'
      : '俯仰' + (pitchShown > 0 ? '上' : '下') + ' ' + formatFixed(Math.abs(pitchShown), 0) + '°';
    candidates.push({
      kind: 'angle',
      clockTimeA: worstAng.clockTimeA,
      relTimeA: worstAng.relTimeA,
      ratio: worstAng.ratio,
      label: '视角差 ' + formatFixed(shownAngleDeg, 0) + '°',
      detail: 'B 相对 A ' + yawPart + ' · ' + pitchPart,
      severity: worstAng.angleDeltaDeg > 25 ? 'err' : 'warn',
      score: worstAng.angleDeltaDeg * 3,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const picked: CompareMoment[] = [];
  for (const c of candidates) {
    if (picked.some((p) => Math.abs(p.relTimeA - c.relTimeA) < 1.2)) continue;
    picked.push({
      kind: c.kind,
      clockTimeA: c.clockTimeA,
      relTimeA: c.relTimeA,
      ratio: c.ratio,
      label: c.label,
      detail: c.detail,
      severity: c.severity,
    });
    if (picked.length >= 4) break;
  }
  picked.sort((a, b) => a.relTimeA - b.relTimeA);
  return picked;
}

/** 按主时钟秒数在比对帧序列中二分查找最接近的一帧。 */
export function frameAtClockTime(
  frames: readonly CompareFrame[],
  clockTime: number,
): CompareFrame | null {
  if (frames.length === 0) return null;
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].clockTimeA < clockTime) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(frames[lo - 1].clockTimeA - clockTime) <= Math.abs(frames[lo].clockTimeA - clockTime)) {
    return frames[lo - 1];
  }
  return frames[lo];
}

/** 帧边界容差（秒）：抵消主时钟 ± track.offset 的浮点舍入，避免刚 seek 到帧边界时退回上一帧。 */
const CURSOR_EPS = 1e-9;

/** 在抽样帧中找 A 原始帧下标恰好相等的一帧；没有返回 null。 */
function findSampledFrameAtIndexA(frames: readonly CompareFrame[], idxA: number): CompareFrame | null {
  let lo = 0;
  let hi = frames.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = frames[mid].indexA;
    if (v === idxA) return frames[mid];
    if (v < idxA) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

/**
 * 就近锚定空间匹配：用前后两个抽样帧的 B 下标线性插值出预期位置，再在有限窗口内找离 A 当前帧最近的一帧。
 * 全量滑动窗口只在抽样帧上做；这里逐帧按需计算，窗口随抽样步长放大，足够覆盖正常路线摆动。
 */
function matchSpatialFrameB(
  frames: readonly CompareFrame[],
  clipA: Clip,
  runA: PreparedRun,
  clipB: Clip,
  runB: PreparedRun,
  kA: number,
): number {
  if (frames.length === 0) return 0;
  const idxA = runA.startIdx + kA;
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].indexA <= idxA) lo = mid + 1;
    else hi = mid;
  }
  const s1 = Math.min(lo, frames.length - 1);
  const s0 = Math.max(0, lo - 1);
  const kA0 = frames[s0].indexA - runA.startIdx;
  const kA1 = frames[s1].indexA - runA.startIdx;
  const kB0 = frames[s0].indexB - runB.startIdx;
  const kB1 = frames[s1].indexB - runB.startIdx;
  if (s0 === s1 || kA1 <= kA0) return clamp(kB0, 0, runB.count - 1);

  const frac = clamp((kA - kA0) / (kA1 - kA0), 0, 1);
  const center = kB0 + frac * (kB1 - kB0);
  const window = Math.max(32, Math.ceil((kA1 - kA0) * 4));
  const loB = Math.max(0, Math.floor(center) - window);
  const hiB = Math.min(runB.count - 1, Math.ceil(center) + window);
  const pA = idxA * 3;
  const ax = clipA.pos[pA];
  const ay = clipA.pos[pA + 1];
  const az = clipA.pos[pA + 2];
  let bestK = clamp(Math.round(center), loB, hiB);
  let bestDistSq = Infinity;
  for (let kB = loB; kB <= hiB; kB++) {
    const pB = (runB.startIdx + kB) * 3;
    const dx = clipB.pos[pB] - ax;
    const dy = clipB.pos[pB + 1] - ay;
    const dz = clipB.pos[pB + 2] - az;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestK = kB;
    }
  }
  return bestK;
}

/**
 * 按主时钟秒数取逐帧精确的比对读数（非抽样帧也现算）：A 当前帧由时钟直接定位，B 按对齐模式匹配。
 * A 夹到正式跑区间，所以 prerun/postrun 期间两具模型停在起止帧。
 */
export function compareFrameAtClockTime(
  comparison: ReplayComparison,
  clockTime: number,
): CompareFrame | null {
  const src = comparisonSources.get(comparison);
  if (!src || !Number.isFinite(clockTime)) return null;
  const { clipA, clipB, runA, runB, offsetA, gravity, yRef } = src;
  if (runA.count < 2 || runB.count < 2) return null;

  const idxA = clamp(indexInClip(clipA, clockTime - offsetA + CURSOR_EPS), runA.startIdx, runA.endIdx);
  const sampled = findSampledFrameAtIndexA(comparison.frames, idxA);
  if (sampled) return sampled;

  const kA = idxA - runA.startIdx;
  let kB: number;
  if (comparison.alignMode === 'time') {
    kB = lowerBound(runB.relT, runA.relT[kA]);
  } else if (comparison.alignMode === 'progress') {
    const useArc = runA.totalArc > 1e-3 && runB.totalArc > 1e-3;
    const frac = useArc
      ? runA.arcLen[kA] / runA.totalArc
      : runA.count > 1 ? kA / (runA.count - 1) : 0;
    kB = useArc
      ? lowerBound(runB.arcLen, frac * runB.totalArc)
      : clamp(Math.round(frac * (runB.count - 1)), 0, runB.count - 1);
  } else {
    kB = matchSpatialFrameB(comparison.frames, clipA, runA, clipB, runB, kA);
  }
  kB = clamp(kB, 0, runB.count - 1);
  const idxB = runB.startIdx + kB;
  const hasPrevMeB = kB > 0;
  const prevMeB = hasPrevMeB ? mechanicalEnergyAt(clipB, runB, idxB - 1, gravity, yRef) : 0;
  return buildCompareFrame(
    clipA,
    runA,
    clipB,
    runB,
    idxA,
    idxB,
    offsetA,
    gravity,
    yRef,
    prevMeB,
    hasPrevMeB,
  );
}
