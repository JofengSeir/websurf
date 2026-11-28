/**
 * 同帧开画前预算预估与高速/甩弯运动态控制器（PB-2）。
 *
 * ## 为什么
 * 旧链路要等 `FrameBudgetController` 攒够 >= 2 个掉槽帧才降档，且水面 RT 每 12 帧强跑一次
 * 1.3ms 的整场景 pass：前者必然「先掉帧再降级」，后者在重载区定时制造尖峰。这里在**开画前**
 * 用「本帧已花时间 + 主通道/天空通道 EMA × 前瞻负载比 + 候选通道 EMA」实时算账，同时用
 * 相机位姿差分推出的速度/角速度做运动态门控，让水面/泛光在超预算或高速甩弯窗口内提前让路。
 *
 * ## 数据面
 * - `beginFrame`：每帧一次。位姿差分 → EMA 速度/角速度；有负载表时沿速度方向查前瞻负载
 *   （`sampleLookaheadLoad`）；维护高速滞回窗口。
 * - `evaluateBeforeWater` / `evaluateBeforeBloom`：开画前各判一次，返回本帧是否让路。
 *   水体让路带 300ms 最小驻留（滞回），避免 `spentMs` 在槽边界逐帧抖动导致调度器反复切档。
 * - `recordFrame`：帧末回填四个通道的实测耗时（EMA），并把只读快照镜像到
 *   `globalThis.__vbspPredBudget` 供 CDP/外部调参脚本读取。
 *
 * ## 约定
 * - 不依赖 three：位姿/朝向用最小结构形状 `{ x, y, z }`（`Vector3` 结构性满足）。
 * - 时间由调用方传入 `nowMs`（单调时钟，通常是 `performance.now()`），本类不读 `Date.now`，
 *   便于单测用假时钟精确推进。
 * - 热路径零分配：位姿/朝向/速度/前瞻样本/诊断快照全是成员对象，`beginFrame` 只做标量写回
 *   （`sampleLookaheadLoad` 自身每帧返回一个瞬时样本，这里按字段拷进成员，不保留其引用）。
 *   两个 `evaluate*` 的返回值是每帧新对象——调用方通常立刻解构，复用对象反而会让
 *   「上一帧决策」被下一帧改写，收益（两个两字段对象）不值得这个别名风险。
 * - 本文件相对导入 `./cluster-load-table.js`，因此 `test-ts-shared.mjs` 必须用
 *   `loadTsBundle` 加载（单文件 `loadTs` 会留下无法解析的说明符）。
 */

import {
  sampleLookaheadLoad,
  type ClusterLoadPvsQuery,
  type ClusterLoadTable,
  type LookaheadSample,
} from './cluster-load-table.js';

/** 320Hz 单槽 3.125ms 扣除合成/GPU 提交余量后的目标槽时长（ms）。 */
export const DEFAULT_TARGET_SLOT_MS = 2.45;

/** 单帧位移超过它视为传送/重生：清零瞬时速度与角速度，避免瞬移被误判成高速。 */
export const TELEPORT_DIST_HU = 256;

/** 高速/甩头退出滞回（ms）：弯中不反复闪切水面/泛光。 */
export const HIGH_MOTION_HOLD_MS = 280;

/** 预测让路的最低速度（HU/s）：低于它且不在高速滞回内时保持满画质，首帧除外。 */
export const PREDICT_MIN_SPEED = 150;

/** 运动态 EMA 新值权重（速度三分量 + 角速度）。 */
const MOTION_EMA_ALPHA = 0.35;
/** 阶段耗时 EMA 新值权重（旧值权重 0.85）。 */
const PASS_EMA_ALPHA = 0.15;

/** 高速门控：速度阈值（HU/s）。 */
const HIGH_SPEED_MIN = 1200;
/** 高速门控：角速度阈值（deg/s）——只在高速度下参与，静止转身不触发。 */
const HIGH_ANGLE_MIN = 75;
/** 无条件高速阈值：再高就不看角度/压力，直接进高速窗口。 */
const HIGH_SPEED_ALWAYS = 2400;
/** 高速 + 负载压力联动阈值：速度过线后，进重载区也算「高速运动态」。 */
const HIGH_MOTION_PRESSURE = 0.55;

/** 水体降载态最小驻留（ms）：避免单帧耗时在槽边界抖动时逐帧切档。 */
export const WATER_THROTTLE_HOLD_MS = 300;
/** 高速 + 压力联动的水面让路阈值。 */
const SKIP_WATER_PRESSURE = 0.5;
/** 高速 + 压力联动的泛光让路阈值。 */
const SKIP_BLOOM_PRESSURE = 0.6;

/** 阶段 EMA 初值（ms）：320Hz 实测中位：主通道 0.9 / 天空 0.2 / 水面 RT 1.1 / 泛光 0.45。 */
const EMA_MAIN_INIT_MS = 0.9;
const EMA_SKY_INIT_MS = 0.2;
const EMA_WATER_INIT_MS = 1.1;
const EMA_BLOOM_INIT_MS = 0.45;

/** 最小三维向量形状（世界坐标，Y-up；`Vector3` 结构性满足）。 */
export interface PredictiveVec3 {
  x: number;
  y: number;
  z: number;
}

/** `evaluateBeforeWater` 的本帧决策。 */
export interface WaterPassDecision {
  /** 本帧进入水体降载态（超预算 或 高速弯中让路）；由 water.ts 解释为「镜面暂停 + 折射低频保鲜」。 */
  skipWaterRt: boolean;
  /** 保留字段：预测降载不再无限期压死强制补跑，恒为 false。 */
  suppressForce: boolean;
}

/** `evaluateBeforeBloom` 的本帧决策。 */
export interface BloomPassDecision {
  /** 本帧跳过泛光重画窗口。 */
  skipBloom: boolean;
}

/** `globalThis.__vbspPredBudget` 的只读诊断快照。 */
export interface PredictiveBudgetSnapshot {
  highMotion: boolean;
  speed: number;
  angSpeed: number;
  ratio: number;
  pressure: number;
  emaMainMs: number;
  emaSkyMs: number;
  emaWaterMs: number;
  emaBloomMs: number;
  waterSkipped: number;
  bloomSkipped: number;
  /** 当前是否处于水体降载滞回窗口内（诊断用）。 */
  waterThrottled: boolean;
  /** 水体降载滞回剩余时长（ms，诊断用）。 */
  waterThrottleHoldMs: number;
}

/** 本类会读写的全局诊断/调参键（只在这里收口，避免散落的 `as any`）。 */
interface PredictiveBudgetGlobals {
  __vbspPredTargetMs?: unknown;
  __vbspPredBudget?: PredictiveBudgetSnapshot;
}

/** 耗时样本是否可用：有限的严格正数（0/NaN/Infinity 视为「本帧没跑该通道」）。 */
function isPassSample(value: number): boolean {
  return value > 0 && Number.isFinite(value);
}

/**
 * 同帧预算预估 + 高速运动态门控。每帧顺序：`beginFrame` → 各通道 `evaluateBefore*` → `recordFrame`。
 *
 * 无负载表/无 PVS 时（`beginFrame` 的 `table` 或 `pvs` 为 null）退化为纯时间账本：
 * `ratio = 1`、`pressure = 0`，仍能按实测 EMA 判断超预算。
 */
export class PredictiveBudgetController {
  /** 上一帧相机位置（世界坐标）。 */
  private readonly prevPos: PredictiveVec3 = { x: 0, y: 0, z: 0 };
  /** 上一帧朝向（单位向量）。 */
  private readonly prevDir: PredictiveVec3 = { x: 0, y: 0, z: 0 };
  /** 平滑速度矢量（HU/s），复用对象供前瞻采样读取。 */
  private readonly vel: PredictiveVec3 = { x: 0, y: 0, z: 0 };
  /** 上一帧时间戳（ms）；配合 `hasPrev` 判定首帧（nowMs 允许从 0 开始）。 */
  private prevNowMs = 0;
  private hasPrev = false;
  /** 已开始的帧数；首帧不套静止门，保留首帧超槽立即让路的语义。 */
  private framesStarted = 0;

  /** 平滑速度模长（HU/s）。 */
  private speed = 0;
  /** 平滑角速度（deg/s）。 */
  private angSpeedDegPerSec = 0;

  /** 主通道 EMA（ms）。 */
  private emaMainMs = EMA_MAIN_INIT_MS;
  /** 天空通道 EMA（ms）。 */
  private emaSkyMs = EMA_SKY_INIT_MS;
  /** 水面 RT pass EMA（ms）。 */
  private emaWaterMs = EMA_WATER_INIT_MS;
  /** 泛光 pass EMA（ms）。 */
  private emaBloomMs = EMA_BLOOM_INIT_MS;

  /** 高速窗口剩余滞回（ms）；> 0 即 highMotion。 */
  private highMotionHoldMs = 0;

  /** 水体降载最小驻留的墙钟截止时间（ms）；now < 该值即向 water.ts 报 skipWaterRt。 */
  private waterThrottleUntilMs = 0;

  /** 当帧前瞻样本（成员对象，热路径不新建）。 */
  private readonly lookahead: LookaheadSample = {
    curCluster: -1,
    aheadCluster: -1,
    curScore: 0,
    aheadScore: 0,
    ratio: 1,
    pressure: 0,
    aheadHasWater: false,
  };

  /** 被跳过的水面 RT / 泛光窗口计数（诊断用）。 */
  private waterSkipped = 0;
  private bloomSkipped = 0;

  /** `globalThis.__vbspPredBudget` 的稳定快照对象（每帧就地更新字段）。 */
  private readonly snapshot: PredictiveBudgetSnapshot = {
    highMotion: false,
    speed: 0,
    angSpeed: 0,
    ratio: 1,
    pressure: 0,
    emaMainMs: EMA_MAIN_INIT_MS,
    emaSkyMs: EMA_SKY_INIT_MS,
    emaWaterMs: EMA_WATER_INIT_MS,
    emaBloomMs: EMA_BLOOM_INIT_MS,
    waterSkipped: 0,
    bloomSkipped: 0,
    waterThrottled: false,
    waterThrottleHoldMs: 0,
  };

  /** 本帧是否处于高速/甩弯窗口（滞回内）。 */
  get highMotion(): boolean {
    return this.highMotionHoldMs > 0;
  }

  /** 当前平滑速度（HU/s），诊断/单测用。 */
  get currentSpeed(): number {
    return this.speed;
  }

  /** 当前平滑角速度（deg/s），诊断/单测用。 */
  get currentAngSpeedDegPerSec(): number {
    return this.angSpeedDegPerSec;
  }

  /** 当帧前瞻负载比 [1, 2.5]。 */
  get loadRatio(): number {
    return this.lookahead.ratio;
  }

  /** 当帧前瞻负载压力 [0, 1]。 */
  get loadPressure(): number {
    return this.lookahead.pressure;
  }

  /** 累计被跳过水面 RT 的帧数。 */
  get skippedWaterFrames(): number {
    return this.waterSkipped;
  }

  /** 累计被跳过泛光窗口的帧数。 */
  get skippedBloomFrames(): number {
    return this.bloomSkipped;
  }

  /** 当前是否处于水体降载滞回窗口内。 */
  get waterThrottled(): boolean {
    return this.waterThrottleUntilMs > performance.now();
  }

  /** 当前目标槽时长（ms）：`globalThis.__vbspPredTargetMs` 为有限正数时覆盖默认值。 */
  targetSlotMs(): number {
    const override = (globalThis as PredictiveBudgetGlobals).__vbspPredTargetMs;
    return typeof override === 'number' && Number.isFinite(override) && override > 0
      ? override
      : DEFAULT_TARGET_SLOT_MS;
  }

  /** 全量复位：位姿/时间戳、速度与角速度、四个 EMA 初值、滞回与统计，并清掉全局快照。 */
  reset(): void {
    this.prevPos.x = 0;
    this.prevPos.y = 0;
    this.prevPos.z = 0;
    this.prevDir.x = 0;
    this.prevDir.y = 0;
    this.prevDir.z = 0;
    this.vel.x = 0;
    this.vel.y = 0;
    this.vel.z = 0;
    this.prevNowMs = 0;
    this.hasPrev = false;
    this.framesStarted = 0;
    this.speed = 0;
    this.angSpeedDegPerSec = 0;
    this.emaMainMs = EMA_MAIN_INIT_MS;
    this.emaSkyMs = EMA_SKY_INIT_MS;
    this.emaWaterMs = EMA_WATER_INIT_MS;
    this.emaBloomMs = EMA_BLOOM_INIT_MS;
    this.highMotionHoldMs = 0;
    this.waterThrottleUntilMs = 0;
    this.lookahead.curCluster = -1;
    this.lookahead.aheadCluster = -1;
    this.lookahead.curScore = 0;
    this.lookahead.aheadScore = 0;
    this.lookahead.ratio = 1;
    this.lookahead.pressure = 0;
    this.lookahead.aheadHasWater = false;
    this.waterSkipped = 0;
    this.bloomSkipped = 0;

    const s = this.snapshot;
    s.highMotion = false;
    s.speed = 0;
    s.angSpeed = 0;
    s.ratio = 1;
    s.pressure = 0;
    s.emaMainMs = EMA_MAIN_INIT_MS;
    s.emaSkyMs = EMA_SKY_INIT_MS;
    s.emaWaterMs = EMA_WATER_INIT_MS;
    s.emaBloomMs = EMA_BLOOM_INIT_MS;
    s.waterSkipped = 0;
    s.bloomSkipped = 0;
    s.waterThrottled = false;
    s.waterThrottleHoldMs = 0;
    delete (globalThis as PredictiveBudgetGlobals).__vbspPredBudget;
  }

  /**
   * 每帧开头：位姿差分求平滑速度/角速度 → 前瞻负载采样 → 维护高速滞回窗口。
   *
   * 首帧、`dtSec <= 0`（含时间回拨/NaN）、`dtSec > 0.1`（长卡顿/切标签页）或单帧位移
   * `> TELEPORT_DIST_HU` 时只清速度与角速度（仍更新上一帧位姿/时间戳），避免把传送、
   * 重生或掉帧后的正常移动误判成高速甩弯。
   *
   * @param pos 当帧相机位置（世界坐标，Y-up）。
   * @param dir 当帧朝向单位向量（`lookAt` 方向，不含平移）。
   * @param nowMs 当帧单调时间戳（ms，由调用方传入）。
   * @param pvs PVS 查询面；与 `table` 同时为真才做前瞻采样。
   * @param curCluster 当帧已解析的当前 cluster（-1 = 让采样器自行点定位）。
   * @param table 装载期建好的负载表；null = 无前瞻。
   */
  beginFrame(
    pos: PredictiveVec3,
    dir: PredictiveVec3,
    nowMs: number,
    pvs: ClusterLoadPvsQuery | null,
    curCluster: number,
    table: ClusterLoadTable | null,
  ): void {
    const dtMs = nowMs - this.prevNowMs;
    const dtSec = dtMs / 1000;
    const dx = pos.x - this.prevPos.x;
    const dy = pos.y - this.prevPos.y;
    const dz = pos.z - this.prevPos.z;
    const distSq = dx * dx + dy * dy + dz * dz;
    const teleport = distSq > TELEPORT_DIST_HU * TELEPORT_DIST_HU;
    const badDt = !(dtSec > 0) || dtSec > 0.1;

    if (!this.hasPrev || badDt || teleport) {
      this.vel.x = 0;
      this.vel.y = 0;
      this.vel.z = 0;
      this.speed = 0;
      this.angSpeedDegPerSec = 0;
    } else {
      const invDt = 1 / dtSec;
      this.vel.x += (dx * invDt - this.vel.x) * MOTION_EMA_ALPHA;
      this.vel.y += (dy * invDt - this.vel.y) * MOTION_EMA_ALPHA;
      this.vel.z += (dz * invDt - this.vel.z) * MOTION_EMA_ALPHA;
      this.speed = Math.hypot(this.vel.x, this.vel.y, this.vel.z);
      // 位姿微抖动会让 EMA 留下 1e-309 级次正规数；静止就是静止，归零避免诊断噪音。
      if (this.speed < 1e-6) {
        this.vel.x = 0;
        this.vel.y = 0;
        this.vel.z = 0;
        this.speed = 0;
      }

      const dot = this.prevDir.x * dir.x + this.prevDir.y * dir.y + this.prevDir.z * dir.z;
      const clampedDot = dot < -1 ? -1 : dot > 1 ? 1 : dot;
      const rawAngSpeed = Math.acos(clampedDot) * (180 / Math.PI) / dtSec;
      this.angSpeedDegPerSec += (rawAngSpeed - this.angSpeedDegPerSec) * MOTION_EMA_ALPHA;
    }

    // 前瞻负载：表 + PVS 齐备才采样；否则退化为「无跃升、无压力」。
    if (table && pvs) {
      const sample = sampleLookaheadLoad(table, pvs, pos, this.vel, curCluster);
      this.lookahead.curCluster = sample.curCluster;
      this.lookahead.aheadCluster = sample.aheadCluster;
      this.lookahead.curScore = sample.curScore;
      this.lookahead.aheadScore = sample.aheadScore;
      this.lookahead.ratio = sample.ratio;
      this.lookahead.pressure = sample.pressure;
      this.lookahead.aheadHasWater = sample.aheadHasWater;
    } else {
      this.lookahead.curCluster = -1;
      this.lookahead.aheadCluster = -1;
      this.lookahead.curScore = 0;
      this.lookahead.aheadScore = 0;
      this.lookahead.ratio = 1;
      this.lookahead.pressure = 0;
      this.lookahead.aheadHasWater = false;
    }

    // 高速窗口：过线刷新滞回，否则按本帧 dt 递减（时间回拨不反向累加）。
    const highMotionNow =
      (this.speed > HIGH_SPEED_MIN &&
        (this.angSpeedDegPerSec > HIGH_ANGLE_MIN ||
          this.lookahead.pressure >= HIGH_MOTION_PRESSURE)) ||
      this.speed > HIGH_SPEED_ALWAYS;
    if (highMotionNow) {
      this.highMotionHoldMs = HIGH_MOTION_HOLD_MS;
    } else {
      const decayMs = dtMs > 0 ? dtMs : 0;
      this.highMotionHoldMs = Math.max(0, this.highMotionHoldMs - decayMs);
    }

    this.prevPos.x = pos.x;
    this.prevPos.y = pos.y;
    this.prevPos.z = pos.z;
    this.prevDir.x = dir.x;
    this.prevDir.y = dir.y;
    this.prevDir.z = dir.z;
    this.prevNowMs = nowMs;
    this.hasPrev = true;
    this.framesStarted++;
  }

  /**
   * 首帧之后的静止/慢速门：没有运动时不做预测让路，保证「静止满画质」。
   *
   * 首帧（framesStarted <= 1）不套用：PB-2 要求首帧账本超槽也能立即让路；从第二帧起，
   * 速度低于 PREDICT_MIN_SPEED 且不在高速滞回窗口内时，水面/泛光都交给既有被动降档。
   */
  private lowMotionWithoutPredict(): boolean {
    return this.framesStarted > 1 && this.speed < PREDICT_MIN_SPEED && this.highMotionHoldMs <= 0;
  }

  /**
   * 水面开画前算账（带 300ms 最小驻留）。
   *
   * `predCore = spentMs + emaMain * ratio + emaSky`；`spentMs` 是本帧主画面开画前已花的时间。
   * 命中「预计超槽」或「高速 + 重载」时把墙钟截止时间刷新到 300ms 后；只要仍在驻留窗口内
   * 就返回 `skipWaterRt: true`，让 water.ts 把折射降到低频、暂停镜面，
   * 而不是逐帧在 `refrOn=0/1` 之间翻转。
   *
   * `suppressForce` 恒为 false：降载期水面调度仍保留「按最大年龄强制保鲜」的出口，避免折射 RT
   * 被无限期饿死。首帧之后的静止/慢速不预测让路。
   *
   * @param spentMs 本帧开画到水面 pass 之前已花的时间（ms）。
   */
  evaluateBeforeWater(spentMs: number): WaterPassDecision {
    if (this.lowMotionWithoutPredict()) {
      this.waterThrottleUntilMs = 0;
      return { skipWaterRt: false, suppressForce: false };
    }
    const predCore = spentMs + this.emaMainMs * this.lookahead.ratio + this.emaSkyMs;
    const highMotion = this.highMotionHoldMs > 0;
    const pressure = this.lookahead.pressure;
    const throttleNow =
      predCore + this.emaWaterMs > this.targetSlotMs() ||
      (highMotion && pressure >= SKIP_WATER_PRESSURE);
    const nowMs = performance.now();
    if (throttleNow) {
      this.waterThrottleUntilMs = nowMs + WATER_THROTTLE_HOLD_MS;
    }
    // 墙钟截止：同一帧多次 evaluate、dt=0 或长卡顿都不会把驻留窗口冻结/重复扣减。
    const skipWaterRt = this.waterThrottleUntilMs > nowMs;
    if (skipWaterRt) {
      this.waterSkipped++;
    }
    return { skipWaterRt, suppressForce: false };
  }

  /**
   * 泛光重画窗口前算账。
   *
   * 调用点在主画面/天空/水面 pass 之后，`spentMs` 已经是本帧到泛光窗口前的实际总耗时，
   * 因此只再加泛光自身 EMA。旧公式在这里再乘一次 emaMain/emaSky 会重复计主画面和天空，
   * 静止时把泛光永久压成跳过。首帧之后静止/慢速同样不预测让路。
   *
   * @param spentMs 本帧开画到泛光窗口之前已花的时间（ms）。
   */
  evaluateBeforeBloom(spentMs: number): BloomPassDecision {
    if (this.lowMotionWithoutPredict()) {
      return { skipBloom: false };
    }
    const skipBloom =
      spentMs + this.emaBloomMs > this.targetSlotMs() ||
      (this.highMotionHoldMs > 0 && this.lookahead.pressure >= SKIP_BLOOM_PRESSURE);
    if (skipBloom) {
      this.bloomSkipped++;
    }
    return { skipBloom };
  }

  /**
   * 帧末回填四个通道的实测耗时（ms）：只有有限正数才参与 EMA（0/NaN/Infinity = 本帧没跑）。
   * 同时把最新只读快照镜像到 `globalThis.__vbspPredBudget`（稳定对象，字段就地更新）。
   */
  recordFrame(mainMs: number, skyMs: number, waterMs: number, bloomMs: number): void {
    if (isPassSample(mainMs)) {
      this.emaMainMs += (mainMs - this.emaMainMs) * PASS_EMA_ALPHA;
    }
    if (isPassSample(skyMs)) {
      this.emaSkyMs += (skyMs - this.emaSkyMs) * PASS_EMA_ALPHA;
    }
    if (isPassSample(waterMs)) {
      this.emaWaterMs += (waterMs - this.emaWaterMs) * PASS_EMA_ALPHA;
    }
    if (isPassSample(bloomMs)) {
      this.emaBloomMs += (bloomMs - this.emaBloomMs) * PASS_EMA_ALPHA;
    }

    const s = this.snapshot;
    s.highMotion = this.highMotionHoldMs > 0;
    s.speed = this.speed;
    s.angSpeed = this.angSpeedDegPerSec;
    s.ratio = this.lookahead.ratio;
    s.pressure = this.lookahead.pressure;
    s.emaMainMs = this.emaMainMs;
    s.emaSkyMs = this.emaSkyMs;
    s.emaWaterMs = this.emaWaterMs;
    s.emaBloomMs = this.emaBloomMs;
    s.waterSkipped = this.waterSkipped;
    s.bloomSkipped = this.bloomSkipped;
    const throttleLeftMs = Math.max(0, this.waterThrottleUntilMs - performance.now());
    s.waterThrottled = throttleLeftMs > 0;
    s.waterThrottleHoldMs = throttleLeftMs;
    (globalThis as PredictiveBudgetGlobals).__vbspPredBudget = s;
  }
}
