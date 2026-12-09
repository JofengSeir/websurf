/** 帧预算状态机（P2-2c 从 `render-session.ts` 原样搬出；本卡加低刷保护与零分配诊断行）。 */
import type { RenderFrameContext } from './render-context.js';

// 帧预算控制器常量双槽阈值沿用 320Hz 档的 3.125ms/帧口径：dt>4.8ms（≈1.5 槽）算「漏了一槽」， dt<3.6ms 算「单槽可达」。升档判据（30/60 帧双槽数与占比）保持不变。
const BUDGET_DOUBLE_SLOT_MS = 4.8;
const BUDGET_SINGLE_SLOT_MS = 3.6;
const BUDGET_RECOVER_WINDOW = 120;
const BUDGET_RECOVER_MAX_DOUBLES = 1;
const BUDGET_RECOVER_HOLD_MS = 1000;
const BUDGET_EVALUATE_FIRST_FRAMES = 30;
const BUDGET_EVALUATE_INTERVAL = 10;

/** 采样窗口帧数（最近 60 帧的 rAF 帧间隔）。 */
const BUDGET_DT_WINDOW = 60;

/** 升 L2 判据窗口（最近 30 帧的双槽数）与阈值。 */
const BUDGET_L2_WINDOW = 30;
const BUDGET_L2_UP_DOUBLES = 5;

/** `globalThis.__vbspBudget` 诊断对象形状：预分配后原地更新，避免每帧对象分配。 */
interface BudgetDiag {
  level: number;
  dt: number;
  cpu: number;
  doubles30: number;
  doubles120: number;
  doublePct: number;
  stable: number;
  hold: number;
  cleanMs: number;
  up: number;
  down: number;
  forced: boolean;
}

export class FrameBudgetController {
  /** 当前档位：0=不降级，1=bloom 光晕降频，2=再叠加水面镜面降频。 */
  level = 0;
  private up = 0;
  private down = 0;
  private lastCpuMs = 0;
  /** 上一帧 `frame` 的进入时刻，用于算 rAF 帧间隔（控制器主信号）。 */
  lastStart = 0;
  /** 最近 60 帧的槽位分类环（0=正常, 1=单槽, 2=双槽）：入队与退队同源分类，避免 Float32 截断导致计数漂移。 */
  private readonly dtSlotKind = new Uint8Array(BUDGET_DT_WINDOW);
  private dtAt = 0;
  private dtCount = 0;
  /** 最近 60 帧里的双槽/单槽帧数：采样时增量维护，诊断行不再每帧扫描 60 槽。 */
  private doubleSlots60 = 0;
  private singleSlots60 = 0;
  /** 最近 30 帧「是否双槽」位环 + 增量双槽数（升 L2 判据用）。 */
  private readonly dt30 = new Uint8Array(BUDGET_L2_WINDOW);
  private dt30At = 0;
  private dt30Count = 0;
  private doubleSlots30 = 0;
  /** 距下一次评估还有多少帧。 */
  private evaluateIn = BUDGET_EVALUATE_FIRST_FRAMES;
  /** 升档后的最短保持帧数（期间不降档，避免「降级→恢复→再掉」的振荡）。 */
  private hold = 0;
  /** 连续「非双槽帧」的帧数：仅诊断（`__vbspBudget.stable`）；恢复判据已改为比例窗口。 */
  private stableFrames = 0;
  /** 最近 `BUDGET_RECOVER_WINDOW` 帧「是否双槽」的位环（FIFO 计数，恢复判据用）。 */
  private readonly recoverRing = new Uint8Array(BUDGET_RECOVER_WINDOW);
  private recoverAt = 0;
  private recoverFilled = 0;
  private recoverDoubles = 0;
  /** 满足恢复窗口条件的累计时长（ms）：窗口条件破即清零，满 `BUDGET_RECOVER_HOLD_MS` 才允许降档。 */
  private recoverMs = 0;
  /** 页面隐藏/切回后的首帧 dt 跨了整个不可见期，丢弃一次采样。 */
  private skipSampleOnce = false;
  /** 预分配的 `__vbspBudget` 诊断对象：每帧原地回填，避免 12 字段对象分配。 */
  private readonly diag: BudgetDiag = {
    level: 0,
    dt: 0,
    cpu: 0,
    doubles30: 0,
    doubles120: 0,
    doublePct: 0,
    stable: 0,
    hold: 0,
    cleanMs: 0,
    up: 0,
    down: 0,
    forced: false,
  };

/** 帧预算状态机。主信号是 rAF 帧间隔，而不是渲染段 CPU：实测（pcf-semantics）终点机位渲染段 CPU 只有 1.5~2.8ms，却仍有 3.1/6.2ms 交替 —— 说明超时的那一帧卡在 GPU/合成等待上，用 CPU 时长做阈值永远不触发。 */
update(cpuMs: number, dtMs: number, frameCtx: RenderFrameContext, lowRefresh = false): void {
  this.lastCpuMs = cpuMs;
  const g = globalThis as {
    __vbspBudgetOn?: boolean;
    __vbspBudgetForce?: number;
    __vbspBudgetLevel?: number;
    __vbspBudget?: BudgetDiag;
  };
  // ① 逃生舱/预热：不采样、不清窗口（窗口由 loadScene/prewarm 入口的硬重置负责）。
  if (g.__vbspBudgetOn === false) {
    this.level = 0;
    this.writeDiag(dtMs, frameCtx, g);
    return;
  }
  // ② 隐藏期间不采样，也不消费 skip 标记；切回后的首帧间隔跨了整个隐藏期，丢弃一次。
  if (typeof document !== 'undefined' && document.hidden) {
    this.writeDiag(dtMs, frameCtx, g);
    return;
  }
  if (this.skipSampleOnce) {
    this.skipSampleOnce = false;
    this.writeDiag(dtMs, frameCtx, g);
    return;
  }
  // ③ 滚动窗口采样 rAF 帧间隔 + 恢复窗口（双槽/单槽计数与 30 帧位环增量维护）。
  if (dtMs > 0) this.sampleDt(dtMs);
  const forced = typeof g.__vbspBudgetForce === 'number';
  // ④ 低刷屏（≈60Hz）：dt 恒 > 双槽阈值，双槽占比判据在低刷屏上无意义 —— 立即回 L0 且本帧
  // 不评估升档，避免 60Hz 屏被误判成掉槽机而永久锁在 L1/L2（水体/泛光 10Hz）。
  if ((lowRefresh || frameCtx.lowRefresh) && !forced) {
    if (this.level > 0) {
      this.level = 0;
      this.down++;
    }
    this.hold = 0;
    this.recoverMs = 0;
    this.writeDiag(dtMs, frameCtx, g);
    return;
  }
  if (forced) {
    this.level = Math.max(0, Math.min(2, Math.floor(g.__vbspBudgetForce as number)));
    this.writeDiag(dtMs, frameCtx, g);
    return;
  }
  // 每 `BUDGET_EVALUATE_INTERVAL` 帧评估一次；窗口未填满前不动作。
  this.evaluateIn--;
  if (this.hold > 0) this.hold--;
  if (this.evaluateIn > 0 || this.dtCount < BUDGET_EVALUATE_FIRST_FRAMES) {
    this.writeDiag(dtMs, frameCtx, g);
    return;
  }
  this.evaluateIn = BUDGET_EVALUATE_INTERVAL;
  const doubles30 = this.doubleSlots30;
  const doubles60 = this.doubleSlots60;
  const ratio60 = doubles60 / Math.max(1, this.dtCount);
  if (this.level === 0) {
    if ((doubles30 >= 2 || ratio60 >= 0.08) && this.hasSingleSlot()) {
      this.level = 1;
      this.up++;
      this.hold = 180;
    }
  } else if (this.level === 1) {
    // L1→L2 增加单槽守卫（本卡）：升 L1 时窗口里有单槽证据，但 30 帧后它可能滚出窗口；
    // 此时再按双槽数升 L2 会把「高刷屏偶发长帧」当成慢机，故要求当前窗口仍有单槽帧。
    if ((doubles30 >= BUDGET_L2_UP_DOUBLES || ratio60 >= 0.15) && this.hasSingleSlot()) {
      this.level = 2;
      this.up++;
      this.hold = 180;
    } else if (this.hold === 0 && this.recoverReady()) {
      this.level = 0;
      this.down++;
      this.recoverMs = 0;
    }
  } else if (this.hold === 0 && this.recoverReady()) {
    this.level = 1;
    this.down++;
    this.recoverMs = 0;
  }
  this.writeDiag(dtMs, frameCtx, g);
}

/** 采样一帧帧间隔：60 帧原始 dt 环 + 双槽/单槽增量计数 + 30 帧双槽位环 + 恢复窗口。 */
private sampleDt(dtMs: number): void {
  const kind = dtMs > BUDGET_DOUBLE_SLOT_MS ? 2 : dtMs < BUDGET_SINGLE_SLOT_MS ? 1 : 0;
  const isDouble = kind === 2;
  if (this.dtCount >= BUDGET_DT_WINDOW) {
    const oldKind = this.dtSlotKind[this.dtAt];
    if (oldKind === 2) this.doubleSlots60--;
    else if (oldKind === 1) this.singleSlots60--;
  }
  this.dtSlotKind[this.dtAt] = kind;
  this.dtAt = (this.dtAt + 1) % BUDGET_DT_WINDOW;
  if (this.dtCount < BUDGET_DT_WINDOW) this.dtCount++;
  if (kind === 2) this.doubleSlots60++;
  else if (kind === 1) this.singleSlots60++;
  if (this.dt30Count >= BUDGET_L2_WINDOW) this.doubleSlots30 -= this.dt30[this.dt30At];
  this.dt30[this.dt30At] = isDouble ? 1 : 0;
  this.dt30At = (this.dt30At + 1) % BUDGET_L2_WINDOW;
  if (this.dt30Count < BUDGET_L2_WINDOW) this.dt30Count++;
  if (isDouble) this.doubleSlots30++;
  this.stableFrames = isDouble ? 0 : this.stableFrames + 1;
  this.sampleRecoverWindow(dtMs);
}

/** 回填帧上下文档位 + 原地更新 `__vbspBudget` 诊断对象（预分配，零分配；不读回任何全局键）。 */
private writeDiag(
  dtMs: number,
  frameCtx: RenderFrameContext,
  g: { __vbspBudgetForce?: number; __vbspBudget?: BudgetDiag },
): void {
  // 等级写进上下文（唯一生产读点来源）；旧的 `__vbspBudgetLevel` 由帧末
  // `mirrorFrameContext` 统一镜像，这里不再各写一份。
  frameCtx.budgetLevel = this.level;
  const d = this.diag;
  d.level = this.level;
  d.dt = +dtMs.toFixed(3);
  d.cpu = +this.lastCpuMs.toFixed(3);
  d.doubles30 = this.doubleSlots30;
  d.doubles120 = this.recoverDoubles;
  d.doublePct = this.doublePct();
  d.stable = this.stableFrames;
  d.hold = this.hold;
  d.cleanMs = Math.round(this.recoverMs);
  d.up = this.up;
  d.down = this.down;
  d.forced = typeof g.__vbspBudgetForce === 'number';
  g.__vbspBudget = d;
}

/** 恢复窗口采样：最近 `BUDGET_RECOVER_WINDOW` 帧里双槽帧数 ≤ `BUDGET_RECOVER_MAX_DOUBLES` （≈0.8%，低于正常偶发抖动）才累计「干净时长」；条件一破即清零。 */
private sampleRecoverWindow(dtMs: number): void {
  const isDouble = dtMs > BUDGET_DOUBLE_SLOT_MS ? 1 : 0;
  if (this.recoverFilled >= BUDGET_RECOVER_WINDOW) {
    this.recoverDoubles -= this.recoverRing[this.recoverAt];
  } else {
    this.recoverFilled++;
  }
  this.recoverRing[this.recoverAt] = isDouble;
  this.recoverDoubles += isDouble;
  this.recoverAt = (this.recoverAt + 1) % BUDGET_RECOVER_WINDOW;
  if (this.recoverFilled >= BUDGET_RECOVER_WINDOW
    && this.recoverDoubles <= BUDGET_RECOVER_MAX_DOUBLES) {
    this.recoverMs += dtMs;
  } else {
    this.recoverMs = 0;
  }
}

/** 降档判据：窗口已填满且双槽数达标，并且该状态累计持续了 `BUDGET_RECOVER_HOLD_MS`。 */
private recoverReady(): boolean {
  return this.recoverFilled >= BUDGET_RECOVER_WINDOW
    && this.recoverDoubles <= BUDGET_RECOVER_MAX_DOUBLES
    && this.recoverMs >= BUDGET_RECOVER_HOLD_MS;
}

/** 清空预算采样与恢复窗口；档位/粘滞等「决策状态」由调用方决定是否保留。 */
private clearSamples(): void {
  this.dtSlotKind.fill(0);
  this.dtAt = 0;
  this.dtCount = 0;
  this.doubleSlots60 = 0;
  this.singleSlots60 = 0;
  this.dt30.fill(0);
  this.dt30At = 0;
  this.dt30Count = 0;
  this.doubleSlots30 = 0;
  this.stableFrames = 0;
  this.recoverRing.fill(0);
  this.recoverAt = 0;
  this.recoverFilled = 0;
  this.recoverDoubles = 0;
  this.recoverMs = 0;
  this.evaluateIn = BUDGET_EVALUATE_FIRST_FRAMES;
}

/** 换图/预热的硬重置（审查 P1-3）：窗口、稳定计数、粘滞、档位全归零，下一帧 dt 记为 0。不把 `lastStart` 清零的话，新图第一帧的 dt 会跨整个载图段（数百 ms），直接算一次双槽。 */
reset(): void {
  this.clearSamples();
  this.hold = 0;
  this.level = 0;
  this.lastStart = 0;
  this.skipSampleOnce = false;
  (globalThis as { __vbspBudgetLevel?: number }).__vbspBudgetLevel = 0;
}

/** 可见性切换的软重置（审查 P1-4）：只清采样窗口，保留档位与粘滞（后台时间不是性能证据）。 */
softResetWindow(): void {
  this.clearSamples();
  this.skipSampleOnce = true;
}

/** 最近 60 帧里是否出现过单槽帧（dt<BUDGET_SINGLE_SLOT_MS）——证明这台机器的 320Hz 档确实可达。 */
private hasSingleSlot(): boolean {
  return this.singleSlots60 > 0;
}

/** 滚动窗口里「双槽帧」占比（dt>BUDGET_DOUBLE_SLOT_MS）；窗口未填满按已有样本算。 */
private doublePct(): number {
  const n = this.dtCount;
  if (n === 0) return 0;
  return +(this.doubleSlots60 / n).toFixed(3);
}
}
