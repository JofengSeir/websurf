/**
 * 两条回放轨迹的逐帧比对纯计算层（无 DOM / Three.js 依赖）。
 *
 * 所有指标严格基于两条记录的真实帧数据（时间戳、3D 位置、朝向 yaw/pitch、速度与按键），
 * 不假设或编造地图地形、重力或物理因果；位置偏差按基准轨 A 当前帧的水平朝向分解为前后 / 左右 / 高低分量。
 */
import type { Clip, Track } from '../types.js';
import { indexInClip, sampleClip } from '../sampling.js';
import {
  formatFixed,
  formatValuePair,
  roundTo,
} from './format.js';

export type CompareAlignMode = 'spatial' | 'time';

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
   * 相对时间差（秒）= relTimeB − relTimeA。仅当对齐模式为 spatial（同处对照）时，
   * 正/负可解读为 B 到达该处更慢/更快（落后/领先）；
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
  /** 沿行进方向的带符号身位差（HU，正 = B 领先在 A 前方，负 = B 落后在 A 后方；互换 A↔B 严格反号）。 */
  leadDist: number;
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
  /** 原始水平速度差（horizSpeedB − horizSpeedA），仅供阈值/评分；成对显示用 formatValuePair(horizSpeedA, horizSpeedB) 同舍入值推导。 */
  deltaSpeed: number;
  /** 基准轨 A 当前帧按键位掩码（Source IN_*）；无按键数据时为 null。 */
  buttonsA: number | null;
  /** 对比轨 B 当前帧按键位掩码（Source IN_*）；无按键数据时为 null。 */
  buttonsB: number | null;
  /** 当前帧的快慢分级（基于速度差）。 */
  pace: PaceState;
}

export interface PaceBand {
  startRatio: number;
  endRatio: number;
  state: PaceState;
}

export interface LineDeviationBand {
  startRatio: number;
  endRatio: number;
  clockTimeA: number;
  /** 该区段内 A 与 B 的最大 3D 距离（HU）。 */
  maxDist3d: number;
  /** 该区段内 A 与 B 的平均 3D 距离（HU）。 */
  avgDist3d: number;
  severity: 'warn' | 'err';
}

export interface CompareMoment {
  /** height 为空间位置偏离（主轴可为前/后、右/左或高/低）；文案方向均指 B 相对 A。 */
  kind: 'speed' | 'height' | 'angle';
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
  peakHorizSpeed: number;
  /** 拉升时间占比（0..100%，vy > 30 HU/s）。 */
  climbPct: number;
  /** 俯冲时间占比（0..100%，vy < -30 HU/s）。 */
  divePct: number;
  /** 是否包含原始按键位（.replay/.rec 含按钮时为 true）。 */
  hasInputData: boolean;
}

/**
 * 两条轨迹的完整比对结果。
 *
 * spatialAllowed=false（地图不同或未确认同图）时：spatial 对齐回退为 time；lineBands 为空、
 * keyMoments 只保留 speed 类；以下空间字段仍按原公式计算但调用方必须隐藏、不得展示：
 * avgDist3d/maxDist3d、avgAngleDeltaDeg/maxAngleDeltaDeg、avgAbsUp/avgAbsRight，以及 frames 上的
 * deltaUp/deltaRight/deltaYawDeg/deltaPitchDeg/angleDeltaDeg/dist3d。
 * 时间字段（duration、relTime、deltaTime）与速度大小（speed）不依赖同图，可在地图不可信时展示。
 */
export interface ReplayComparison {
  alignMode: CompareAlignMode;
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
  /** B 相对 A 的带符号平均高度差（正 = B 偏高线，负 = B 偏压低）；仅同图可信时展示。 */
  avgSignedUp: number;
  avgAbsRight: number;
  /** 统计、色带与关键点用的抽样帧（由 A 正式跑段等间隔抽样并保留首末帧，约 600 点上限，不是全量帧）；游标实时读数用 compareFrameAtClockTime 逐帧求值。 */
  frames: readonly CompareFrame[];
  paceBands: readonly PaceBand[];
  lineBands: readonly LineDeviationBand[];
  keyMoments: readonly CompareMoment[];
}

interface PreparedRun {
  startIdx: number;
  endIdx: number;
  count: number;
  t0: number;
  duration: number;
  relT: Float64Array;
  teleport: Uint8Array;
  vx: Float32Array;
  vy: Float32Array;
  vz: Float32Array;
  speed3d: Float32Array;
  speedHoriz: Float32Array;
}

/** 逐帧游标求值所需的数据源；不挂到结果对象上，随 ReplayComparison 被弱引用回收。 */
interface CompareSource {
  clipA: Clip;
  clipB: Clip;
  runA: PreparedRun;
  runB: PreparedRun;
  offsetA: number;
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
  const teleport = new Uint8Array(count);
  const vx = new Float32Array(count);
  const vy = new Float32Array(count);
  const vz = new Float32Array(count);
  const speed3d = new Float32Array(count);
  const speedHoriz = new Float32Array(count);
  const t0 = clip.t[startIdx] ?? 0;

  for (let k = 0; k < count; k++) {
    const i = startIdx + k;
    relT[k] = clip.t[i] - t0;
    const p = i * 3;
    const x = clip.pos[p];
    const y = clip.pos[p + 1];
    const z = clip.pos[p + 2];
    if (k > 0) {
      const prev = (i - 1) * 3;
      const dt = Math.max(relT[k] - relT[k - 1], 1e-4);
      const stepDist = Math.hypot(x - clip.pos[prev], y - clip.pos[prev + 1], z - clip.pos[prev + 2]);
      if (stepDist > Math.max(256, 8000 * dt)) teleport[k] = 1;
    }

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

  // 传送瞬移帧前后的有限差分速度会混入跨传送门位移，沿用邻近有效帧速度。
  const hasNativeVel = clip.meta?.format === 'gokz2' || clip.meta?.format === 'gokz3';
  if (!hasNativeVel && count >= 3) {
    for (let k = 1; k < count; k++) {
      if (teleport[k] !== 1) continue;
      if (k >= 2 && teleport[k - 1] === 0) {
        vx[k - 1] = vx[k - 2];
        vy[k - 1] = vy[k - 2];
        vz[k - 1] = vz[k - 2];
        speed3d[k - 1] = speed3d[k - 2];
        speedHoriz[k - 1] = speedHoriz[k - 2];
      }
      if (k + 1 < count && teleport[k + 1] === 0) {
        vx[k] = vx[k + 1];
        vy[k] = vy[k + 1];
        vz[k] = vz[k + 1];
        speed3d[k] = speed3d[k + 1];
        speedHoriz[k] = speedHoriz[k + 1];
      }
    }
  }

  return {
    startIdx,
    endIdx,
    count,
    t0,
    duration: count > 1 ? relT[count - 1] : 0,
    relT,
    teleport,
    vx,
    vy,
    vz,
    speed3d,
    speedHoriz,
  };
}

function summarizeRun(clip: Clip, run: PreparedRun): TrackSummary {
  const hasInputData = clip.buttons !== null;
  if (run.count === 0) {
    return {
      duration: 0,
      avgSpeed: 0,
      peakSpeed: 0,
      avgHorizSpeed: 0,
      peakHorizSpeed: 0,
      climbPct: 0,
      divePct: 0,
      hasInputData,
    };
  }
  let sumSpd = 0;
  let sumHoriz = 0;
  let peakSpd = 0;
  let peakHoriz = 0;
  let totalDt = 0;
  let climbDt = 0;
  let diveDt = 0;
  let climbFrames = 0;
  let diveFrames = 0;

  for (let k = 0; k < run.count; k++) {
    const spd = run.speed3d[k];
    const hspd = run.speedHoriz[k];
    const vy = run.vy[k];
    sumSpd += spd;
    sumHoriz += hspd;
    if (spd > peakSpd) peakSpd = spd;
    if (hspd > peakHoriz) peakHoriz = hspd;
    if (vy > 30) climbFrames++;
    else if (vy < -30) diveFrames++;
    if (k > 0 && run.teleport[k] !== 1) {
      const dt = Math.max(run.relT[k] - run.relT[k - 1], 0);
      totalDt += dt;
      if (vy > 30) climbDt += dt;
      else if (vy < -30) diveDt += dt;
    }
  }

  return {
    duration: run.duration,
    avgSpeed: sumSpd / run.count,
    peakSpeed: peakSpd,
    avgHorizSpeed: sumHoriz / run.count,
    peakHorizSpeed: peakHoriz,
    climbPct: totalDt > 0 ? (climbDt / totalDt) * 100 : (climbFrames / run.count) * 100,
    divePct: totalDt > 0 ? (diveDt / totalDt) * 100 : (diveFrames / run.count) * 100,
    hasInputData,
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

  // 'spatial'：单调滑动窗口最近点匹配，加入温和步长连续性正则，抑制接坡分叉处的卡顿跳帧。
  let cursorB = 0;
  const windowMax = Math.max(64, Math.ceil(runB.count * 0.18));
  const expectedStepB = (runB.count - 1) / Math.max(1, m - 1);
  const stepLimit = Math.max(12, Math.ceil(expectedStepB * 6));
  for (let s = 0; s < m; s++) {
    const kA = sampleIndicesA[s];
    const pA = (runA.startIdx + kA) * 3;
    const ax = clipA.pos[pA];
    const ay = clipA.pos[pA + 1];
    const az = clipA.pos[pA + 2];
    const fracA = runA.count > 1 ? kA / (runA.count - 1) : 0;
    const expectedB = Math.round(fracA * (runB.count - 1));
    let hasTeleport = false;
    if (s > 0) {
      const prevKA = sampleIndicesA[s - 1];
      for (let k = prevKA + 1; k <= kA; k++) {
        if (runA.teleport[k] === 1) { hasTeleport = true; break; }
      }
      if (!hasTeleport) {
        const bEnd = Math.min(runB.count - 1, cursorB + stepLimit);
        for (let k = cursorB + 1; k <= bEnd; k++) {
          if (runB.teleport[k] === 1) { hasTeleport = true; break; }
        }
      }
    }
    const lo = Math.max(cursorB, expectedB - windowMax);
    const hi = s === 0
      ? Math.min(runB.count - 1, Math.max(16, Math.ceil(runB.count * 0.05)))
      : hasTeleport
        ? Math.min(runB.count - 1, Math.max(cursorB + windowMax, expectedB + windowMax))
        : Math.min(runB.count - 1, Math.max(cursorB + stepLimit, expectedB + Math.min(windowMax, stepLimit * 2)));
    let bestK = cursorB;
    let bestScore = Infinity;
    for (let kB = lo; kB <= hi; kB++) {
      const pB = (runB.startIdx + kB) * 3;
      const dx = clipB.pos[pB] - ax;
      const dy = clipB.pos[pB + 1] - ay;
      const dz = clipB.pos[pB + 2] - az;
      const d2 = dx * dx + dy * dy + dz * dz;
      const stepDev = s > 0 && !hasTeleport ? kB - (cursorB + expectedStepB) : 0;
      const score = d2 + stepDev * stepDev * 16;
      if (score < bestScore) {
        bestScore = score;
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

/** 用一对原始帧下标现算一帧完整比对指标；抽样帧与逐帧游标共用，保证口径一致。 */
function buildCompareFrame(
  clipA: Clip,
  runA: PreparedRun,
  clipB: Clip,
  runB: PreparedRun,
  idxA: number,
  idxB: number,
  trackAOffset: number,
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
  const deltaSpeed = horizSpeedB - horizSpeedA;
  let ux = speedA > 1e-3 ? runA.vx[kA] / speedA : 0;
  let uy = speedA > 1e-3 ? runA.vy[kA] / speedA : 0;
  let uz = speedA > 1e-3 ? runA.vz[kA] / speedA : 0;
  if (speedB > 1e-3) {
    ux += runB.vx[kB] / speedB;
    uy += runB.vy[kB] / speedB;
    uz += runB.vz[kB] / speedB;
  }
  const uLen = Math.hypot(ux, uy, uz);
  const leadDist = uLen > 0.2
    ? (dx * ux + dy * uy + dz * uz) / uLen
    : deltaForward;
  const buttonsA = clipA.buttons ? (clipA.buttons[idxA] ?? null) : null;
  const buttonsB = clipB.buttons ? (clipB.buttons[idxB] ?? null) : null;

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
    leadDist,
    deltaYawDeg,
    deltaPitchDeg,
    angleDeltaDeg,
    speedA,
    speedB,
    horizSpeedA,
    horizSpeedB,
    deltaSpeed,
    buttonsA,
    buttonsB,
    pace,
  };
}

/**
 * 计算两条轨道从起点到终点的全量比对结果。
 * spatialAllowed=false 且 alignMode='spatial' 时有效对齐回退为 'time' 并记入结果；
 * 地图与空间可信度见 ReplayMapInfo 与 ReplayComparison 注释。
 */
export function computeReplayComparison(
  trackA: Track,
  trackB: Track,
  alignMode: CompareAlignMode = 'time',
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

  const summaryA = summarizeRun(clipA, runA);
  const summaryB = summarizeRun(clipB, runB);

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
  let sumSignedUp = 0;
  let sumAbsRight = 0;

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
    );
    sumDist += frame.dist3d;
    if (frame.dist3d > maxDist) maxDist = frame.dist3d;
    sumAng += frame.angleDeltaDeg;
    if (frame.angleDeltaDeg > maxAng) maxAng = frame.angleDeltaDeg;
    sumAbsUp += Math.abs(frame.deltaUp);
    sumSignedUp += frame.deltaUp;
    sumAbsRight += Math.abs(frame.deltaRight);
    frames.push(frame);
  }

  const paceBands = buildPaceBands(frames);
  const lineBands: LineDeviationBand[] = spatialAllowed
    ? buildLineDeviationBands(frames, effectiveAlignMode)
    : [];
  const keyMoments = extractKeyMoments(frames, spatialAllowed);

  const comparison: ReplayComparison = {
    alignMode: effectiveAlignMode,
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
    avgSignedUp: sumSignedUp / frames.length,
    avgAbsRight: sumAbsRight / frames.length,
    frames,
    paceBands,
    lineBands,
    keyMoments,
  };
  comparisonSources.set(comparison, {
    clipA,
    clipB,
    runA,
    runB,
    offsetA: trackA.offset,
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

function buildLineDeviationBands(
  frames: readonly CompareFrame[],
  alignMode: CompareAlignMode,
): LineDeviationBand[] {
  if (frames.length < 2) return [];
  const warnThresh = alignMode === 'spatial' ? 48 : 128;
  const errThresh = alignMode === 'spatial' ? 128 : 320;
  const levelOf = (dist3d: number): 'warn' | 'err' | null => (
    dist3d >= errThresh ? 'err' : dist3d >= warnThresh ? 'warn' : null
  );

  const bands: LineDeviationBand[] = [];
  const minBandWidth = 0.012;
  let i = 0;
  while (i < frames.length) {
    const sev = levelOf(frames[i].dist3d);
    if (!sev) {
      i++;
      continue;
    }
    const startIdx = i;
    let sumDist = 0;
    let count = 0;
    let peakDist = -1;
    let peakClockTimeA = frames[i].clockTimeA;
    while (i < frames.length && levelOf(frames[i].dist3d) === sev) {
      const d = frames[i].dist3d;
      sumDist += d;
      count++;
      if (d > peakDist) {
        peakDist = d;
        peakClockTimeA = frames[i].clockTimeA;
      }
      i++;
    }
    const endIdx = Math.min(i, frames.length - 1);
    const rawStart = clamp(frames[startIdx].ratio, 0, 1);
    const rawEnd = clamp(frames[endIdx].ratio, 0, 1);
    const endRatio = Math.min(1, Math.max(rawEnd, rawStart + minBandWidth));
    const startRatio = Math.max(0, Math.min(rawStart, endRatio - minBandWidth));
    bands.push({
      startRatio,
      endRatio,
      clockTimeA: peakClockTimeA,
      maxDist3d: peakDist,
      avgDist3d: count > 0 ? sumDist / count : peakDist,
      severity: sev,
    });
  }
  return bands;
}

function extractKeyMoments(
  frames: readonly CompareFrame[],
  spatialAllowed: boolean,
): CompareMoment[] {
  if (frames.length === 0) return [];
  const candidates: (CompareMoment & { score: number })[] = [];

  // 1. 最大掉速点（只依赖地图无关的速度，untrusted 时唯一保留的关键点）
  let worstSpeed = frames[0];
  for (const f of frames) {
    if (f.deltaSpeed < worstSpeed.deltaSpeed) worstSpeed = f;
  }
  if (worstSpeed.deltaSpeed < -40) {
    const speedPair = formatValuePair(worstSpeed.horizSpeedA, worstSpeed.horizSpeedB, 0);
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
  const { clipA, clipB, runA, runB, offsetA } = src;
  if (runA.count < 2 || runB.count < 2) return null;

  const idxA = clamp(indexInClip(clipA, clockTime - offsetA + CURSOR_EPS), runA.startIdx, runA.endIdx);
  const sampled = findSampledFrameAtIndexA(comparison.frames, idxA);
  if (sampled) return sampled;

  const kA = idxA - runA.startIdx;
  let kB: number;
  if (comparison.alignMode === 'time') {
    kB = lowerBound(runB.relT, runA.relT[kA]);
  } else {
    kB = matchSpatialFrameB(comparison.frames, clipA, runA, clipB, runB, kA);
  }
  kB = clamp(kB, 0, runB.count - 1);
  const idxB = runB.startIdx + kB;
  return buildCompareFrame(
    clipA,
    runA,
    clipB,
    runB,
    idxA,
    idxB,
    offsetA,
  );
}

export interface CompareRenderPoses {
  poseA: ComparePose;
  poseB: ComparePose;
  dist3d: number;
}

function sampleRunContinuous(clip: Clip, run: PreparedRun, targetT: number): ComparePose {
  const tStart = clip.t[run.startIdx] ?? 0;
  const tEnd = clip.t[run.endIdx] ?? tStart;
  const t = clamp(targetT, tStart, tEnd);
  const i = clamp(indexInClip(clip, t), run.startIdx, run.endIdx);
  const nextTeleport = i + 1 <= run.endIdx && run.teleport[i + 1 - run.startIdx] === 1;
  const sampleT = nextTeleport ? (clip.t[i] ?? t) : t;
  const sample = sampleClip(clip, sampleT);
  if (sample) return poseFromSample(sample);
  const p = i * 3;
  return fallbackPose(
    clip.pos[p] ?? 0,
    clip.pos[p + 1] ?? 0,
    clip.pos[p + 2] ?? 0,
    clip.ang[p] ?? 0,
    clip.ang[p + 1] ?? 0,
  );
}

/**
 * 按主时钟秒数采样连续（亚 tick 插值）的 A/B 3D 渲染位姿，用于模型、徽章与导播跟随，
 * 消除高刷屏播放时的 66.7 Hz 离散跳帧重影；跨传送门区间自动硬切不插值。
 */
export function comparePosesAtClockTime(
  comparison: ReplayComparison,
  clockTime: number,
): CompareRenderPoses | null {
  const src = comparisonSources.get(comparison);
  if (!src || !Number.isFinite(clockTime)) return null;
  const { clipA, clipB, runA, runB, offsetA } = src;
  if (runA.count < 2 || runB.count < 2) return null;

  const tStartA = clipA.t[runA.startIdx] ?? 0;
  const tEndA = clipA.t[runA.endIdx] ?? tStartA;
  const tA = clamp(clockTime - offsetA, tStartA, tEndA);
  const poseA = sampleRunContinuous(clipA, runA, tA);

  let poseB: ComparePose;
  if (comparison.alignMode === 'time') {
    const tB = runB.t0 + (tA - runA.t0);
    poseB = sampleRunContinuous(clipB, runB, tB);
  } else {
    const idxA0 = clamp(indexInClip(clipA, tA), runA.startIdx, runA.endIdx);
    const idxA1 = Math.min(idxA0 + 1, runA.endIdx);
    const kA0 = idxA0 - runA.startIdx;
    const kA1 = idxA1 - runA.startIdx;
    const kB0 = clamp(matchSpatialFrameB(comparison.frames, clipA, runA, clipB, runB, kA0), 0, runB.count - 1);
    const kB1 = idxA1 > idxA0
      ? clamp(matchSpatialFrameB(comparison.frames, clipA, runA, clipB, runB, kA1), 0, runB.count - 1)
      : kB0;
    const tA0 = clipA.t[idxA0] ?? tA;
    const tA1 = clipA.t[idxA1] ?? tA0;
    const spanA = tA1 - tA0;
    const alpha = spanA > 1e-9 && idxA1 > idxA0 && runA.teleport[kA1] !== 1
      ? clamp((tA - tA0) / spanA, 0, 1)
      : 0;
    let hasTeleportB = false;
    if (alpha > 0 && Math.abs(kB1 - kB0) <= 8) {
      const lo = Math.min(kB0, kB1) + 1;
      const hi = Math.max(kB0, kB1);
      for (let k = lo; k <= hi; k++) {
        if (runB.teleport[k] === 1) {
          hasTeleportB = true;
          break;
        }
      }
    } else if (Math.abs(kB1 - kB0) > 8) {
      hasTeleportB = true;
    }
    const tB0 = clipB.t[runB.startIdx + kB0] ?? runB.t0;
    const tB1 = clipB.t[runB.startIdx + kB1] ?? tB0;
    const tB = !hasTeleportB && alpha > 0 ? tB0 + (tB1 - tB0) * alpha : tB0;
    poseB = sampleRunContinuous(clipB, runB, tB);
  }

  const dist3d = Math.hypot(
    poseB.pos[0] - poseA.pos[0],
    poseB.pos[1] - poseA.pos[1],
    poseB.pos[2] - poseA.pos[2],
  );
  return { poseA, poseB, dist3d };
}

export interface TrendHeatCell {
  startRatio: number;
  endRatio: number;
  /** 'worse' = 丢时间/间距拉开（红）；'better' = 追时间/间距收窄（绿）。 */
  dir: 'worse' | 'better';
  /** 归一化强度 (0, 1]，变化越陡越亮。 */
  intensity: number;
}

export interface DeviationProfilePoint {
  ratio: number;
  dist3d: number;
  /** 相对 scaleMax 的归一化高度 [0, 1]。 */
  norm: number;
  clockTimeA: number;
}

export interface DeviationProfile {
  scaleMax: number;
  maxDist3d: number;
  peakRatio: number;
  peakClockTimeA: number;
  points: readonly DeviationProfilePoint[];
  heatCells: readonly TrendHeatCell[];
}

function frameIndexAtRatio(frames: readonly CompareFrame[], ratio: number): number {
  const n = frames.length;
  const r = clamp(ratio, 0, 1);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].ratio < r) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(frames[lo - 1].ratio - r) <= Math.abs(frames[lo].ratio - r)) {
    return lo - 1;
  }
  return lo;
}

function smoothedValueAt(frames: readonly CompareFrame[], idx: number, getValue: (f: CompareFrame) => number): number {
  const n = frames.length;
  const lo = Math.max(0, idx - 1);
  const hi = Math.min(n - 1, idx + 1);
  let sum = 0;
  let cnt = 0;
  for (let i = lo; i <= hi; i++) {
    sum += getValue(frames[i]);
    cnt++;
  }
  return cnt > 0 ? sum / cnt : getValue(frames[idx]);
}

function buildTrendHeatCells(
  frames: readonly CompareFrame[],
  getValue: (f: CompareFrame) => number,
  deadzoneRate: number,
  minScaleRate: number,
  bins = 84,
): TrendHeatCell[] {
  const n = frames.length;
  if (n < 2) return [];
  const totalDur = Math.max(frames[n - 1].relTimeA - frames[0].relTimeA, 0.2);
  const halfWin = clamp(0.4 / totalDur, 0.008, 0.03);
  const rawRates = new Float64Array(bins);
  const absRates = new Float64Array(bins);

  for (let b = 0; b < bins; b++) {
    const rMid = (b + 0.5) / bins;
    const i0 = frameIndexAtRatio(frames, Math.max(0, rMid - halfWin));
    const i1 = frameIndexAtRatio(frames, Math.min(1, rMid + halfWin));
    const dt = Math.max(frames[i1].relTimeA - frames[i0].relTimeA, 0.05);
    const v0 = smoothedValueAt(frames, i0, getValue);
    const v1 = smoothedValueAt(frames, i1, getValue);
    const rate = (v1 - v0) / dt;
    rawRates[b] = rate;
    absRates[b] = Math.abs(rate);
  }

  const sortedAbs = Float64Array.from(absRates).sort();
  const p90 = sortedAbs[Math.min(bins - 1, Math.floor(bins * 0.9))];
  const rateScale = Math.max(p90, minScaleRate);

  const cells: TrendHeatCell[] = [];
  for (let b = 0; b < bins; b++) {
    const abs = absRates[b];
    if (abs < deadzoneRate) continue;
    cells.push({
      startRatio: b / bins,
      endRatio: (b + 1) / bins,
      dir: rawRates[b] > 0 ? 'worse' : 'better',
      intensity: clamp((abs - deadzoneRate) / Math.max(rateScale - deadzoneRate, deadzoneRate), 0.18, 1),
    });
  }
  return cells;
}

/**
 * 为底部偏差泳道生成连续高度波形：小偏差保持低矮平静，大偏差自适应展开，
 * 长跑段按桶做最大值池化以保留窄峰，便于一眼看出何处扩大、何处收窄。
 */
export function buildDeviationProfile(
  frames: readonly CompareFrame[],
  alignMode: CompareAlignMode,
  maxPoints = 220,
): DeviationProfile | null {
  const n = frames.length;
  if (n < 2) return null;

  const sortedDist = new Float64Array(n);
  let maxDist3d = 0;
  let peakRatio = frames[0].ratio;
  let peakClockTimeA = frames[0].clockTimeA;
  for (let i = 0; i < n; i++) {
    const d = frames[i].dist3d;
    sortedDist[i] = d;
    if (d > maxDist3d) {
      maxDist3d = d;
      peakRatio = frames[i].ratio;
      peakClockTimeA = frames[i].clockTimeA;
    }
  }
  sortedDist.sort();
  const p95 = sortedDist[Math.min(n - 1, Math.floor(n * 0.95))];

  const floorScale = alignMode === 'spatial' ? 96 : 256;
  const scaleMax = Math.max(Math.min(maxDist3d * 1.08, Math.max(p95 * 1.35, floorScale)), floorScale);

  const points: DeviationProfilePoint[] = [];
  if (n <= maxPoints) {
    for (let i = 0; i < n; i++) {
      const f = frames[i];
      points.push({
        ratio: clamp(f.ratio, 0, 1),
        dist3d: f.dist3d,
        norm: clamp(f.dist3d / scaleMax, 0, 1),
        clockTimeA: f.clockTimeA,
      });
    }
  } else {
    const bucketCount = Math.max(2, maxPoints);
    for (let b = 0; b < bucketCount; b++) {
      if (b === 0) {
        const f = frames[0];
        points.push({
          ratio: clamp(f.ratio, 0, 1),
          dist3d: f.dist3d,
          norm: clamp(f.dist3d / scaleMax, 0, 1),
          clockTimeA: f.clockTimeA,
        });
        continue;
      }
      if (b === bucketCount - 1) {
        const f = frames[n - 1];
        points.push({
          ratio: clamp(f.ratio, 0, 1),
          dist3d: f.dist3d,
          norm: clamp(f.dist3d / scaleMax, 0, 1),
          clockTimeA: f.clockTimeA,
        });
        continue;
      }
      const lo = Math.floor((b * n) / bucketCount);
      const hi = Math.max(lo + 1, Math.floor(((b + 1) * n) / bucketCount));
      let best = frames[lo];
      for (let i = lo + 1; i < hi && i < n; i++) {
        if (frames[i].dist3d > best.dist3d) best = frames[i];
      }
      points.push({
        ratio: clamp(best.ratio, 0, 1),
        dist3d: best.dist3d,
        norm: clamp(best.dist3d / scaleMax, 0, 1),
        clockTimeA: best.clockTimeA,
      });
    }
  }

  const heatCells = buildTrendHeatCells(frames, (f) => f.dist3d, 18, 90);

  return {
    scaleMax,
    maxDist3d,
    peakRatio: clamp(peakRatio, 0, 1),
    peakClockTimeA,
    points,
    heatCells,
  };
}

/** 按归一化进度 ratio 定位最近比对帧，并给出局部偏差变化趋势。 */
export function deviationTrendAtRatio(
  frames: readonly CompareFrame[],
  ratio: number,
): { frame: CompareFrame; trend: 'rising' | 'falling' | 'flat' } | null {
  const n = frames.length;
  if (n === 0 || !Number.isFinite(ratio)) return null;
  const r = clamp(ratio, 0, 1);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].ratio < r) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo > 0 && Math.abs(frames[lo - 1].ratio - r) <= Math.abs(frames[lo].ratio - r)
    ? lo - 1
    : lo;
  const win = Math.max(1, Math.round(n * 0.015));
  const i0 = Math.max(0, idx - win);
  const i1 = Math.min(n - 1, idx + win);
  const delta = frames[i1].dist3d - frames[i0].dist3d;
  const trend: 'rising' | 'falling' | 'flat' = delta > 6 ? 'rising' : delta < -6 ? 'falling' : 'flat';
  return { frame: frames[idx], trend };
}

export interface TimeDeltaProfilePoint {
  ratio: number;
  /** B − A（秒）：负 = B 领先，正 = B 落后。 */
  deltaTime: number;
  /** 归一化有符号高度 [-1, 1]：正 = 向上（B 领先），负 = 向下（B 落后）。 */
  signedNorm: number;
  /** 自适应满高映射后的 SVG 纵坐标（4..96）。 */
  y: number;
  dist3d: number;
  clockTimeA: number;
}

export interface TimeDeltaProfile {
  scaleMaxSec: number;
  maxAbsDeltaSec: number;
  peakRatio: number;
  peakClockTimeA: number;
  peakDeltaSec: number;
  /** SVG 0..100 坐标中的 0s 基准线纵坐标。 */
  zeroY: number;
  points: readonly TimeDeltaProfilePoint[];
  heatCells: readonly TrendHeatCell[];
}

/**
 * 同处对照模式下的双极时差曲线：中线 0.00 s，向上（+）= B 更早到达该处，向下（−）= B 更晚到达。
 * 使用 P95 抗单帧尖峰缩放，防止终点异常值压扁全程累计时差波动。
 */
export function buildTimeDeltaProfile(
  frames: readonly CompareFrame[],
  maxPoints = 220,
): TimeDeltaProfile | null {
  const n = frames.length;
  if (n < 2) return null;

  const sortedAbs = new Float64Array(n);
  let maxAbsDeltaSec = 0;
  let peakRatio = frames[0].ratio;
  let peakClockTimeA = frames[0].clockTimeA;
  let peakDeltaSec = frames[0].deltaTime;
  let minSigned = 0;
  let maxSigned = 0;
  for (let i = 0; i < n; i++) {
    const dt = frames[i].deltaTime;
    const abs = Math.abs(dt);
    sortedAbs[i] = abs;
    const signed = -dt;
    if (signed < minSigned) minSigned = signed;
    if (signed > maxSigned) maxSigned = signed;
    if (abs > maxAbsDeltaSec) {
      maxAbsDeltaSec = abs;
      peakRatio = frames[i].ratio;
      peakClockTimeA = frames[i].clockTimeA;
      peakDeltaSec = dt;
    }
  }
  sortedAbs.sort();
  const p95 = sortedAbs[Math.min(n - 1, Math.floor(n * 0.95))];
  const scaleMaxSec = Math.max(Math.min(maxAbsDeltaSec * 1.08, Math.max(p95 * 1.35, 0.12)), 0.12);

  // 自适应满高纵轴：按实际 [botBound, topBound] 摆放 0s 线，避免单侧全程落后时浪费半条高度
  const topBound = Math.max(0.02, Math.min(maxSigned * 1.08, scaleMaxSec));
  const botBound = Math.min(-0.02, Math.max(minSigned * 1.08, -scaleMaxSec));
  const spanSigned = Math.max(topBound - botBound, 0.08);
  const toY = (signedVal: number): number => {
    const norm = clamp((topBound - signedVal) / spanSigned, 0, 1);
    return 6 + norm * 88;
  };
  const zeroY = toY(0);

  const pushPoint = (out: TimeDeltaProfilePoint[], f: CompareFrame): void => {
    const signed = -f.deltaTime;
    out.push({
      ratio: clamp(f.ratio, 0, 1),
      deltaTime: f.deltaTime,
      signedNorm: clamp(signed / scaleMaxSec, -1, 1),
      y: toY(signed),
      dist3d: f.dist3d,
      clockTimeA: f.clockTimeA,
    });
  };

  const points: TimeDeltaProfilePoint[] = [];
  if (n <= maxPoints) {
    for (let i = 0; i < n; i++) pushPoint(points, frames[i]);
  } else {
    const bucketCount = Math.max(2, maxPoints);
    for (let b = 0; b < bucketCount; b++) {
      if (b === 0) {
        pushPoint(points, frames[0]);
        continue;
      }
      if (b === bucketCount - 1) {
        pushPoint(points, frames[n - 1]);
        continue;
      }
      const lo = Math.floor((b * n) / bucketCount);
      const hi = Math.max(lo + 1, Math.floor(((b + 1) * n) / bucketCount));
      let best = frames[lo];
      let bestAbs = Math.abs(best.deltaTime);
      for (let i = lo + 1; i < hi && i < n; i++) {
        const a = Math.abs(frames[i].deltaTime);
        if (a > bestAbs) {
          bestAbs = a;
          best = frames[i];
        }
      }
      pushPoint(points, best);
    }
  }

  const heatCells = buildTrendHeatCells(frames, (f) => f.deltaTime, 0.012, 0.06);

  return {
    scaleMaxSec,
    maxAbsDeltaSec,
    peakRatio: clamp(peakRatio, 0, 1),
    peakClockTimeA,
    peakDeltaSec,
    zeroY,
    points,
    heatCells,
  };
}

/** 同处对照模式下按 ratio 判定局部时差趋势（B 正在追近 / 落后扩大 / 持平）。 */
export function timeDeltaTrendAtRatio(
  frames: readonly CompareFrame[],
  ratio: number,
): { frame: CompareFrame; trend: 'gaining' | 'losing' | 'even' } | null {
  const n = frames.length;
  if (n === 0 || !Number.isFinite(ratio)) return null;
  const r = clamp(ratio, 0, 1);
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].ratio < r) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo > 0 && Math.abs(frames[lo - 1].ratio - r) <= Math.abs(frames[lo].ratio - r)
    ? lo - 1
    : lo;
  const win = Math.max(1, Math.round(n * 0.015));
  const i0 = Math.max(0, idx - win);
  const i1 = Math.min(n - 1, idx + win);
  const delta = frames[i1].deltaTime - frames[i0].deltaTime;
  const trend: 'gaining' | 'losing' | 'even' = delta > 0.008 ? 'losing' : delta < -0.008 ? 'gaining' : 'even';
  return { frame: frames[idx], trend };
}

export interface LeadDistProfilePoint {
  ratio: number;
  /** B 相对 A 的前后身位差（HU，正 = B 在前，负 = B 在后）。 */
  leadDist: number;
  /** 归一化有符号高度 [-1, 1]。 */
  signedNorm: number;
  /** 自适应满高映射后的 SVG 纵坐标（6..94）。 */
  y: number;
  dist3d: number;
  clockTimeA: number;
}

export interface LeadDistProfile {
  scaleMax: number;
  maxAbsLead: number;
  peakRatio: number;
  peakClockTimeA: number;
  peakLeadDist: number;
  /** SVG 0..100 坐标中的 0u 并排基准线纵坐标。 */
  zeroY: number;
  points: readonly LeadDistProfilePoint[];
  heatCells: readonly TrendHeatCell[];
}

/**
 * 同时起跑模式下的带符号身位差曲线：向上（+）= B 在 A 前方，向下（−）= B 在 A 后方；
 * 互换 A↔B 后曲线与红/绿热力严格镜像翻转。
 */
export function buildLeadDistProfile(
  frames: readonly CompareFrame[],
  maxPoints = 220,
): LeadDistProfile | null {
  const n = frames.length;
  if (n < 2) return null;

  const sortedAbs = new Float64Array(n);
  let maxAbsLead = 0;
  let peakRatio = frames[0].ratio;
  let peakClockTimeA = frames[0].clockTimeA;
  let peakLeadDist = frames[0].leadDist;
  let minLead = 0;
  let maxLead = 0;
  for (let i = 0; i < n; i++) {
    const ld = frames[i].leadDist;
    const abs = Math.abs(ld);
    sortedAbs[i] = abs;
    if (ld < minLead) minLead = ld;
    if (ld > maxLead) maxLead = ld;
    if (abs > maxAbsLead) {
      maxAbsLead = abs;
      peakRatio = frames[i].ratio;
      peakClockTimeA = frames[i].clockTimeA;
      peakLeadDist = ld;
    }
  }
  sortedAbs.sort();
  const p95 = sortedAbs[Math.min(n - 1, Math.floor(n * 0.95))];
  const scaleMax = Math.max(Math.min(maxAbsLead * 1.08, Math.max(p95 * 1.35, 128)), 128);

  const topBound = Math.max(16, Math.min(maxLead * 1.08, scaleMax));
  const botBound = Math.min(-16, Math.max(minLead * 1.08, -scaleMax));
  const span = Math.max(topBound - botBound, 64);
  const toY = (val: number): number => {
    const norm = clamp((topBound - val) / span, 0, 1);
    return 6 + norm * 88;
  };
  const zeroY = toY(0);

  const pushPoint = (out: LeadDistProfilePoint[], f: CompareFrame): void => {
    out.push({
      ratio: clamp(f.ratio, 0, 1),
      leadDist: f.leadDist,
      signedNorm: clamp(f.leadDist / scaleMax, -1, 1),
      y: toY(f.leadDist),
      dist3d: f.dist3d,
      clockTimeA: f.clockTimeA,
    });
  };

  const points: LeadDistProfilePoint[] = [];
  if (n <= maxPoints) {
    for (let i = 0; i < n; i++) pushPoint(points, frames[i]);
  } else {
    const bucketCount = Math.max(2, maxPoints);
    for (let b = 0; b < bucketCount; b++) {
      if (b === 0) {
        pushPoint(points, frames[0]);
        continue;
      }
      if (b === bucketCount - 1) {
        pushPoint(points, frames[n - 1]);
        continue;
      }
      const lo = Math.floor((b * n) / bucketCount);
      const hi = Math.max(lo + 1, Math.floor(((b + 1) * n) / bucketCount));
      let best = frames[lo];
      let bestAbs = Math.abs(best.leadDist);
      for (let i = lo + 1; i < hi && i < n; i++) {
        const a = Math.abs(frames[i].leadDist);
        if (a > bestAbs) {
          bestAbs = a;
          best = frames[i];
        }
      }
      pushPoint(points, best);
    }
  }

  const heatCells = buildTrendHeatCells(frames, (f) => -f.leadDist, 18, 90);

  return {
    scaleMax,
    maxAbsLead,
    peakRatio: clamp(peakRatio, 0, 1),
    peakClockTimeA,
    peakLeadDist,
    zeroY,
    points,
    heatCells,
  };
}

/** 同时起跑模式下按 ratio 判定 B 相对 A 的身位变化趋势（甩开/追近 vs 被甩开/被追）。 */
export function leadDistTrendAtRatio(
  frames: readonly CompareFrame[],
  ratio: number,
): { frame: CompareFrame; trend: 'gaining' | 'losing' | 'even' } | null {
  const n = frames.length;
  if (n === 0 || !Number.isFinite(ratio)) return null;
  const idx = frameIndexAtRatio(frames, ratio);
  const win = Math.max(1, Math.round(n * 0.015));
  const i0 = Math.max(0, idx - win);
  const i1 = Math.min(n - 1, idx + win);
  const delta = frames[i1].leadDist - frames[i0].leadDist;
  const trend: 'gaining' | 'losing' | 'even' = delta > 8 ? 'gaining' : delta < -8 ? 'losing' : 'even';
  return { frame: frames[idx], trend };
}
