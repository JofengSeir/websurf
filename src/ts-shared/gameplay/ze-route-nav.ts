/** ZE 局部步行规划：可采纳 A* + 落脚面/身体净空/起点终点连续性验证 + 最少拐点压缩。纯逻辑，不依赖 DOM/Three/WASM。 */

import type {
  ZeNavNetwork, ZeNavNetworkEdge, ZePathFailure, ZePathJump, ZePathProgress, ZePathSearchOptions, ZePathStatus,
  ZeTraceRuntime, ZeVec3,
} from './ze-route-types.js';

const DEFAULT_CELL_SIZE = 72;
const DEFAULT_STEP_UP = 18;
const DEFAULT_MAX_DROP = 280;
const DEFAULT_INITIAL_DROP = 640;
const DEFAULT_GOAL_RADIUS = 110;
const DEFAULT_MAX_EXPANDED = 5200;
const DEFAULT_MARGIN_MIN = 2400;
const DEFAULT_MARGIN_MAX = 4800;
const VERTICAL_COST = 0.6;
const SURFACE_TOLERANCE = 18;
const SAMPLE_STEP_HU = 28;
const MAX_SIMPLIFY_WINDOW = 256;
const EPS = 1e-4;
const TRACE_CLEAR_EPS = 1e-3;
/** 默认 Source 跳跃参数（HU、HU/s²）：apex 52.5625，g=800，起跳速度≈290；实际可用抬升受 jumpUp 约束。 */
const JUMP_APEX_HU = 52.5625;
const JUMP_GRAVITY = 800;
/** 四邻域：保证拐点只发生在真实廊道转角，压缩后 L 形走廊稳定为 3 点。 */
const NEIGHBORS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [0, 1], [-1, 0], [0, -1],
];

/** 身体横向采样：32 HU 碰撞箱内的 5 层轴向与角点，覆盖窄柱/薄壁并兼顾线扫成本。 */
const FOOTPRINT: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [4, 0], [-4, 0], [0, 4], [0, -4],
  [8, 0], [-8, 0], [0, 8], [0, -8],
  [12, 0], [-12, 0], [0, 12], [0, -12],
  [16, 0], [-16, 0], [0, 16], [0, -16],
  [11, 11], [11, -11], [-11, 11], [-11, -11],
  [16, 16], [16, -16], [-16, 16], [-16, -16],
];

interface NavNode {
  x: number; y: number; z: number;
  g: number; f: number; seq: number;
  parent: NavNode | null;
  key: string;
  jump?: 'up' | 'gap' | null;
}
type NavPoint = Pick<NavNode, 'x' | 'y' | 'z'>;

interface FloorHit { y: number; ny: number; }

function finiteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clonePoint(p: readonly number[]): ZeVec3 {
  return [Number(p[0]), Number(p[1]), Number(p[2])];
}

function sanitizePositive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeNonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

class MinHeap {
  private readonly items: NavNode[] = [];

  get size(): number { return this.items.length; }

  push(node: NavNode): void {
    const a = this.items;
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(a[i], a[p])) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }

  pop(): NavNode | null {
    const a = this.items;
    if (a.length === 0) return null;
    const top = a[0];
    const last = a.pop() as NavNode;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && less(a[l], a[m])) m = l;
        if (r < a.length && less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

function less(a: NavNode, b: NavNode): boolean {
  return a.f !== b.f ? a.f < b.f : a.g !== b.g ? a.g < b.g : a.seq < b.seq;
}

/**
 * 局部步行 A*。
 * - 起点/终点 XZ 不替换；允许按 ground 下落吸附 Y，但吸附后必须身体可站立、能接回实际起终点。
 * - 每条移动边（包括终点直连与压缩后的弦）都经过落脚面连续性 + 多高度/宽度身体扫掠；
 *   线扫不使用可选 hull：按 32 HU 碰撞箱足迹、身体截面竖柱与多高度扫掠近似，限制见文档。
 * - g/h 竖直系数一致，h 可采纳；closed 键包含 12 HU 高度桶以区分楼层。
 */
export class ZePathSearch {
  private readonly rawStart: ZeVec3;
  private readonly rawGoal: ZeVec3;
  private readonly trace: ZeTraceRuntime | null;
  private readonly cellSize!: number;
  private readonly stepUp!: number;
  private readonly maxDrop!: number;
  private readonly initialDrop!: number;
  private readonly goalRadius!: number;
  private readonly maxExpanded!: number;
  private readonly margin!: number;
  private readonly jumpUp!: number;
  private readonly maxJumpDistance!: number;
  private readonly jumpApex!: number;
  private readonly jumpGravity!: number;
  private readonly jumpOffsets!: ReadonlyArray<readonly [number, number]>;
  private readonly heap = new MinHeap();
  private readonly closed = new Set<string>();
  private readonly bestG = new Map<string, number>();
  private startFloor: ZeVec3 | null = null;
  private goalFloor: ZeVec3 | null = null;
  private initialized = false;
  private readonly done = { value: false };
  private currentStatus: ZePathStatus = 'searching';
  private failure: ZePathFailure | undefined;
  private foundPath: ZeVec3[] | null = null;
  private foundJumps: ZePathJump[] = [];
  private expandedCount = 0;
  private traceCount = 0;
  private seq = 0;
  private minX = -Infinity; private maxX = Infinity;
  private minZ = -Infinity; private maxZ = Infinity;

  constructor(
    start: readonly number[],
    goal: readonly number[],
    trace: ZeTraceRuntime,
    options?: ZePathSearchOptions,
  ) {
    const sx = finiteNumber(start?.[0]); const sy = finiteNumber(start?.[1]); const sz = finiteNumber(start?.[2]);
    const gx = finiteNumber(goal?.[0]); const gy = finiteNumber(goal?.[1]); const gz = finiteNumber(goal?.[2]);
    this.rawStart = [sx ?? NaN, sy ?? NaN, sz ?? NaN];
    this.rawGoal = [gx ?? NaN, gy ?? NaN, gz ?? NaN];
    const validTrace = !!trace && typeof trace.line === 'function';
    this.trace = validTrace ? trace : null;
    if (!this.trace) { this.fail('no-trace'); return; }
    if (sx === null || sy === null || sz === null || gx === null || gy === null || gz === null) {
      this.fail('invalid-endpoint'); return;
    }
    this.cellSize = sanitizePositive(options?.cellSize, DEFAULT_CELL_SIZE);
    this.stepUp = sanitizeNonNegative(options?.stepUp, DEFAULT_STEP_UP);
    this.maxDrop = sanitizeNonNegative(options?.maxDrop, DEFAULT_MAX_DROP);
    this.initialDrop = sanitizePositive(options?.initialDrop, DEFAULT_INITIAL_DROP);
    this.goalRadius = sanitizeNonNegative(options?.goalRadius, DEFAULT_GOAL_RADIUS);
    const maxExpanded = options?.maxExpanded;
    this.maxExpanded = maxExpanded === undefined ? DEFAULT_MAX_EXPANDED
      : maxExpanded === Infinity || maxExpanded === 0 ? Infinity
        : Number.isFinite(maxExpanded) && maxExpanded >= 1 ? Math.floor(maxExpanded) : DEFAULT_MAX_EXPANDED;
    const horiz = Math.hypot(gx - sx, gz - sz);
    const defaultMargin = Math.max(DEFAULT_MARGIN_MIN, Math.min(DEFAULT_MARGIN_MAX, horiz * 0.5));
    this.margin = sanitizeNonNegative(options?.margin, defaultMargin);
    const rawJumpUp = sanitizeNonNegative(options?.jumpUp, 0);
    const rawJumpDistance = sanitizeNonNegative(options?.maxJumpDistance, 0);
    this.jumpApex = sanitizePositive(options?.jumpApex, JUMP_APEX_HU);
    this.jumpGravity = sanitizePositive(options?.jumpGravity, JUMP_GRAVITY);
    this.jumpUp = rawJumpUp > 0 && rawJumpDistance > 0 ? Math.min(rawJumpUp, this.jumpApex - 1) : 0;
    this.maxJumpDistance = this.jumpUp > 0 ? rawJumpDistance : 0;
    const offsets: Array<readonly [number, number]> = [];
    if (this.jumpUp > 0) {
      const range = Math.min(6, Math.floor(this.maxJumpDistance / this.cellSize + EPS));
      // 只沿四条轴跳：轴对齐缺口/台沿覆盖绝大多数 ZE 路线，且避免把平地斜走误标成跳跃。
      for (let step = 1; step <= range; step++) {
        offsets.push([step, 0], [-step, 0], [0, step], [0, -step]);
      }
    }
    this.jumpOffsets = offsets;
    this.initialize();
  }

  get status(): ZePathStatus { return this.currentStatus; }

  /** 已定位起点/终点之间是否可直接步行/下坡连通（含净空与探针），用于目标点精确归属。 */
  canReachGoalDirectly(): boolean {
    if (!this.trace || !this.startFloor || !this.goalFloor) return false;
    const dy = this.goalFloor[1] - this.startFloor[1];
    if (dy > this.stepUp + EPS || -dy > this.maxDrop + EPS) return false;
    return this.segmentWalkable(this.startFloor, this.goalFloor);
  }

  /** 已展开节点数（兼容旧观测口径）。 */
  get expanded(): number { return this.expandedCount; }

  get progress(): number {
    if (this.done.value) return 1;
    if (!Number.isFinite(this.maxExpanded)) return Math.min(0.95, this.expandedCount / (this.expandedCount + 400));
    return Math.min(0.95, this.expandedCount / Math.max(1, this.maxExpanded));
  }

  snapshot(): ZePathProgress {
    const out: ZePathProgress = {
      status: this.currentStatus,
      expanded: this.expandedCount,
      path: this.foundPath ? this.foundPath.map(clonePoint) : null,
      start: this.startFloor ? clonePoint(this.startFloor) : null,
      goal: this.goalFloor ? clonePoint(this.goalFloor) : null,
      traceCount: this.traceCount,
    };
    if (this.failure !== undefined) out.failure = this.failure;
    if (this.foundJumps.length > 0) out.jumps = this.foundJumps.map(j => ({ ...j }));
    return out;
  }

  step(limit = 1): ZePathProgress {
    if (this.done.value) return this.snapshot();
    if (!this.initialized) {
      this.initialize();
      if (this.done.value) return this.snapshot();
    }
    const budget = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1;
    for (let n = 0; n < budget; n++) {
      if (this.done.value) break;
      if (this.expandedCount >= this.maxExpanded) { this.truncate(); break; }
      const cur = this.heap.pop();
      if (!cur) { this.fail('exhausted'); break; }
      if (this.closed.has(cur.key)) continue;
      this.closed.add(cur.key);
      this.expandedCount++;
      if (this.goalFloor && this.canFinish(cur, this.goalFloor)) {
        const raw = this.buildRaw(cur, this.goalFloor);
        this.complete(raw.points, raw.edgeJumps);
        break;
      }
      this.expand(cur);
      if (this.done.value) break;
      if (this.expandedCount >= this.maxExpanded) { this.truncate(); break; }
    }
    return this.snapshot();
  }

  runSync(limit?: number): ZeVec3[] | null {
    const bound = limit !== undefined && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit)
      : Number.isFinite(this.maxExpanded) ? this.maxExpanded + 8 : Infinity;
    let guard = 0;
    while (this.currentStatus === 'searching' && guard < bound + 16) {
      this.step(1);
      guard++;
    }
    return this.foundPath ? this.foundPath.map(clonePoint) : null;
  }

  /**
   * 从起点按同一碰撞验证洪泛出全量可达 nav 网络：步行、自然下落、跳跃都是一等边。
   * 不按距离剪枝、不求最短路；探索到边界闭合或节点上限才停。
   */
  buildReachableNetwork(options?: { includeJumps?: boolean; maxNodes?: number }): ZeNavNetwork {
    const steps = this.reachableNetworkSteps(options);
    for (;;) {
      const next = steps.next();
      if (next.done) return next.value;
    }
  }

  /** 与 buildReachableNetwork 同逻辑的可分片版本：每处理一个格点 yield 一次，供 UI/后台按帧预算推进。 */
  *reachableNetworkSteps(options?: { includeJumps?: boolean; maxNodes?: number }): Generator<void, ZeNavNetwork, void> {
    const empty: ZeNavNetwork = { start: null, nodes: [], edges: [], expanded: 0, complete: false };
    if (!this.trace) return empty;
    const startLoc = this.locateGround(this.rawStart);
    if (!startLoc.ok) return empty;
    const maxNodesRaw = options?.maxNodes;
    const maxNodes = maxNodesRaw !== undefined && Number.isFinite(maxNodesRaw) && maxNodesRaw >= 1
      ? Math.floor(maxNodesRaw) : Infinity;
    const includeJumps = options?.includeJumps ?? this.jumpUp > 0;
    const nodes: ZeVec3[] = [clonePoint(startLoc.point)];
    const edges: ZeNavNetworkEdge[] = [];
    const byKey = new Map<string, number>();
    const queue: Array<{ index: number; x: number; y: number; z: number }> = [];
    const rootKey = this.nodeKey(startLoc.point[0], startLoc.point[1], startLoc.point[2]);
    byKey.set(rootKey, 0);
    queue.push({ index: 0, x: startLoc.point[0], y: startLoc.point[1], z: startLoc.point[2] });
    let complete = true;
    let expanded = 0;
    const addNode = (step: { x: number; y: number; z: number; key: string }): number => {
      const found = byKey.get(step.key);
      if (found !== undefined) return found;
      if (nodes.length >= maxNodes) { complete = false; return -1; }
      const index = nodes.length;
      nodes.push([step.x, step.y, step.z]);
      byKey.set(step.key, index);
      queue.push({ index, x: step.x, y: step.y, z: step.z });
      return index;
    };
    const record = (from: number, step: { x: number; y: number; z: number; key: string; kind: 'walk' | 'fall' | 'jump'; jump?: 'up' | 'gap' }): void => {
      const to = addNode(step);
      if (to < 0) return;
      if (step.kind === 'jump') edges.push({ from, to, kind: 'jump', jump: step.jump ?? 'gap' });
      else edges.push({ from, to, kind: step.kind });
    };
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      expanded++;
      const normalDirs = new Set<string>();
      for (const [dx, dz] of NEIGHBORS) {
        const step = this.evaluateStep(cur, dx, dz, false);
        if (!step) continue;
        normalDirs.add(`${dx},${dz}`);
        record(cur.index, step);
      }
      if (includeJumps && this.jumpUp > 0) {
        for (const [dx, dz] of this.jumpOffsets) {
          if (Math.abs(dx) + Math.abs(dz) === 1 && normalDirs.has(`${dx},${dz}`)) continue;
          const step = this.evaluateStep(cur, dx, dz, true);
          if (step) record(cur.index, step);
        }
      }
      yield;
    }
    return {
      start: clonePoint(startLoc.point), nodes, edges, expanded, complete,
    };
  }

  private initialize(): void {
    this.initialized = true;
    if (!this.trace) { this.fail('no-trace'); return; }
    const startLoc = this.locateGround(this.rawStart);
    if (!startLoc.ok) { this.fail(startLoc.failure); return; }
    this.startFloor = startLoc.point;
    const goalLoc = this.locateGround(this.rawGoal);
    if (!goalLoc.ok) { this.fail(goalLoc.failure); return; }
    this.goalFloor = goalLoc.point;
    const sx = this.startFloor[0]; const gx = this.goalFloor[0];
    const sz = this.startFloor[2]; const gz = this.goalFloor[2];
    this.minX = Math.min(sx, gx) - this.margin; this.maxX = Math.max(sx, gx) + this.margin;
    this.minZ = Math.min(sz, gz) - this.margin; this.maxZ = Math.max(sz, gz) + this.margin;
    if (Math.hypot(gx - sx, gz - sz) < 1e-4 && Math.abs(this.goalFloor[1] - this.startFloor[1]) < this.stepUp + EPS) {
      this.complete([clonePoint(this.startFloor)], []);
      return;
    }
    const root: NavNode = {
      x: sx, y: this.startFloor[1], z: sz, g: 0,
      f: this.heuristic(sx, this.startFloor[1], sz),
      seq: this.seq++, parent: null, key: this.nodeKey(sx, this.startFloor[1], sz), jump: null,
    };
    this.bestG.set(root.key, 0);
    this.heap.push(root);
  }

  private locateGround(raw: ZeVec3): { ok: true; point: ZeVec3 } | { ok: false; failure: ZePathFailure } {
    if (!this.trace || !raw.every(Number.isFinite)) return { ok: false, failure: 'invalid-endpoint' };
    const top = raw[1] + this.stepUp;
    const bottom = raw[1] - this.initialDrop;
    const hit = this.rayFloor(raw[0], raw[2], top, bottom);
    if (!hit || hit.y > raw[1] + this.stepUp + EPS || hit.y < raw[1] - this.initialDrop - EPS) {
      return { ok: false, failure: raw === this.rawStart ? 'no-floor-start' : 'no-floor-goal' };
    }
    if (!this.bodyClearAt(raw[0], hit.y, raw[2])) return { ok: false, failure: 'invalid-endpoint' };
    return { ok: true, point: [raw[0], hit.y, raw[2]] };
  }

  private heuristic(x: number, y: number, z: number): number {
    if (!this.goalFloor) return 0;
    const dx = Math.abs(this.goalFloor[0] - x); const dz = Math.abs(this.goalFloor[2] - z);
    return dx + dz + Math.abs(this.goalFloor[1] - y) * VERTICAL_COST;
  }

  private nodeKey(x: number, y: number, z: number): string {
    return `${Math.round(x / this.cellSize)},${Math.round(z / this.cellSize)},${Math.round(y / 12)}`;
  }

  private expand(cur: NavNode): void {
    const normalTargets = new Set<string>();
    for (const [dx, dz] of NEIGHBORS) {
      const reduced = this.tryStep(cur, dx, dz, false);
      if (reduced === 'normal') normalTargets.add(`${dx},${dz}`);
    }
    if (this.jumpUp <= 0) return;
    for (const [dx, dz] of this.jumpOffsets) {
      if (Math.abs(dx) + Math.abs(dz) === 1 && normalTargets.has(`${dx},${dz}`)) continue;
      this.tryStep(cur, dx, dz, true);
    }
  }

  /** 验证一条网格转移边；A*、绕行与全量 nav 网络共用同一套落脚/净空/跳跃判定。 */
  private evaluateStep(cur: NavPoint, dx: number, dz: number, jump: boolean): {
    x: number; y: number; z: number; kind: 'walk' | 'fall' | 'jump'; jump?: 'up' | 'gap'; key: string;
  } | null {
    const nx = cur.x + dx * this.cellSize;
    const nz = cur.z + dz * this.cellSize;
    if (nx < this.minX || nx > this.maxX || nz < this.minZ || nz > this.maxZ) return null;
    const top = cur.y + (jump ? this.jumpUp : this.stepUp);
    const bottom = cur.y - this.maxDrop;
    const hit = this.rayFloor(nx, nz, top, bottom);
    if (!hit) return null;
    const ny = hit.y;
    if (ny > top + EPS || ny < bottom - EPS) return null;
    const next: ZeVec3 = [nx, ny, nz];
    const dy = ny - cur.y;
    // 两格以上却可直接步行到达的候选不是跳跃，避免开放地面被误标成跳跃边。
    if (jump && Math.abs(dx) + Math.abs(dz) > 1 && this.segmentWalkable([cur.x, cur.y, cur.z], next)) return null;
    if (!this.nodeBodyClearAt(nx, ny, nz)) return null;
    let kind: 'walk' | 'fall' | 'jump';
    if (jump) {
      if (dy < -0.5 && this.fallEdgeWalkable(cur, next)) {
        // 向低处越过边沿/缺口按自然下落处理，不消耗跳跃，也不生成跳跃弧线。
        kind = 'fall';
      } else if (this.jumpEdgeWalkable(cur, next)) {
        kind = 'jump';
      } else {
        return null;
      }
    } else if (this.segmentWalkable([cur.x, cur.y, cur.z], next)) {
      kind = 'walk';
    } else if (this.fallEdgeWalkable(cur, next)) {
      kind = 'fall';
    } else {
      return null;
    }
    const out: { x: number; y: number; z: number; kind: 'walk' | 'fall' | 'jump'; jump?: 'up' | 'gap'; key: string } = {
      x: nx, y: ny, z: nz, kind, key: this.nodeKey(nx, ny, nz),
    };
    if (kind === 'jump') out.jump = dy > 1 ? 'up' : 'gap';
    return out;
  }

  /** 尝试从 cur 沿网格偏移扩展一步；jump=false 为步行，true 为跳跃（抬升/跨缺口）。返回 normal 表示普通边已成立。 */
  private tryStep(cur: NavNode, dx: number, dz: number, jump: boolean): 'normal' | 'jump' | null {
    const step = this.evaluateStep(cur, dx, dz, jump);
    if (!step) return null;
    const { x: nx, y: ny, z: nz, key } = step;
    if (this.closed.has(key)) return null;
    const dy = ny - cur.y;
    const isJump = step.kind === 'jump';
    const g = cur.g + Math.hypot(nx - cur.x, nz - cur.z) + Math.abs(dy) * VERTICAL_COST;
    const prev = this.bestG.get(key);
    if (prev !== undefined && prev <= g + EPS) return null;
    this.bestG.set(key, g);
    const h = this.heuristic(nx, ny, nz);
    this.heap.push({
      x: nx, y: ny, z: nz, g, f: g + h, seq: this.seq++, parent: cur, key,
      jump: step.kind === 'jump' ? (step.jump ?? null) : null,
    });
    return isJump ? 'jump' : 'normal';
  }


  private canFinish(cur: NavNode, goal: ZeVec3): boolean {
    const horiz = Math.hypot(goal[0] - cur.x, goal[2] - cur.z);
    if (horiz > this.goalRadius + EPS) return false;
    const dy = goal[1] - cur.y;
    if (dy > this.stepUp + EPS || -dy > this.maxDrop + EPS) return false;
    return this.segmentWalkable([cur.x, cur.y, cur.z], goal);
  }

  private buildRaw(cur: NavNode, goal: ZeVec3): { points: ZeVec3[]; edgeJumps: Array<'up' | 'gap' | null> } {
    const nodes: NavNode[] = [];
    let n: NavNode | null = cur;
    while (n) { nodes.push(n); n = n.parent; }
    nodes.reverse();
    const points: ZeVec3[] = nodes.map(node => [node.x, node.y, node.z]);
    // edgeJumps[i] 对应 points[i] -> points[i+1]；根节点没有入边，后续节点的 jump 标记属于进入它的那条边。
    const edgeJumps: Array<'up' | 'gap' | null> = nodes.slice(1).map(node => node.jump ?? null);
    points.push(clonePoint(goal));
    edgeJumps.push(null);
    return { points, edgeJumps };
  }

  private complete(raw: ZeVec3[], edgeJumps: Array<'up' | 'gap' | null>): void {
    const simplified = this.simplifyRoute(raw, edgeJumps);
    this.foundPath = simplified.path;
    this.foundJumps = simplified.jumps;
    this.failure = undefined;
    this.currentStatus = 'found';
    this.done.value = true;
  }

  private fail(reason: ZePathFailure): void {
    this.failure = reason;
    this.foundPath = null;
    this.currentStatus = 'failed';
    this.done.value = true;
  }

  private truncate(): void {
    this.failure = 'budget';
    this.foundPath = null;
    this.currentStatus = 'truncated';
    this.done.value = true;
  }

  /** 保留跳跃边，只对连续步行段做最少拐点压缩；跳跃边的 from/to 指向压缩后的 path 下标。 */
  private simplifyRoute(raw: ZeVec3[], edgeJumps: Array<'up' | 'gap' | null>): { path: ZeVec3[]; jumps: ZePathJump[] } {
    if (raw.length < 2) return { path: raw.map(clonePoint), jumps: [] };
    const out: ZeVec3[] = [clonePoint(raw[0])];
    const jumps: ZePathJump[] = [];
    let i = 0;
    while (i < edgeJumps.length) {
      const kind = edgeJumps[i];
      if (kind) {
        const from = out.length - 1;
        out.push(clonePoint(raw[i + 1]));
        jumps.push({ from, to: from + 1, kind });
        i++;
        continue;
      }
      let j = i;
      while (j < edgeJumps.length && !edgeJumps[j]) j++;
      const run = raw.slice(i, j + 1);
      const simplifiedRun = this.simplifyWalkRun(run);
      for (let k = 1; k < simplifiedRun.length; k++) out.push(simplifiedRun[k]);
      i = j;
    }
    return { path: out, jumps };
  }

  private simplifyWalkRun(raw: ZeVec3[]): ZeVec3[] {
    if (raw.length <= 2) return raw.map(clonePoint);
    const out: ZeVec3[] = [clonePoint(raw[0])];
    let i = 0;
    while (i < raw.length - 1) {
      let next = i + 1;
      const maxJ = Math.min(raw.length - 1, i + MAX_SIMPLIFY_WINDOW);
      for (let j = maxJ; j > i + 1; j--) {
        if (this.segmentWalkable(raw[i], raw[j])) { next = j; break; }
      }
      out.push(clonePoint(raw[next]));
      i = next;
    }
    return out;
  }

  /** 连续移动边：落脚面连续（允许受控落差）、最高可跨 stepUp、最深 maxDrop、宽/高身体净空。 */
  private segmentWalkable(a: readonly number[], b: readonly number[]): boolean {
    if (!this.trace) return false;
    const ax = a[0], ay = a[1], az = a[2];
    const bx = b[0], by = b[1], bz = b[2];
    if (![ax, ay, az, bx, by, bz].every(Number.isFinite)) return false;
    const horiz = Math.hypot(bx - ax, bz - az);
    if (horiz < 1e-3) return Math.abs(by - ay) <= this.stepUp + EPS;
    const dy = by - ay;
    if (dy > this.stepUp + EPS || -dy > this.maxDrop + EPS) return false;
    const drop = dy < -SURFACE_TOLERANCE;
    const sampleCount = Math.max(1, Math.ceil(horiz / SAMPLE_STEP_HU));
    for (let s = 1; s < sampleCount; s++) {
      const t = s / sampleCount;
      const x = ax + (bx - ax) * t;
      const z = az + (bz - az) * t;
      const expected = ay + (by - ay) * t;
      if (drop) {
        const top = Math.max(ay, by) + this.stepUp;
        const bottom = Math.min(ay, by) - this.maxDrop;
        const hit = this.rayFloor(x, z, top, bottom);
        if (!hit) return false;
        if (hit.y < Math.min(ay, by) - SURFACE_TOLERANCE || hit.y > Math.max(ay, by) + SURFACE_TOLERANCE) return false;
        // 下降段要求中间落脚面随坡度连续过渡；只落在高低端范围内的远低层/平台外高层不算可走下去。
        if (Math.abs(hit.y - expected) > Math.min(this.stepUp, 8) + EPS) return false;
      } else {
        const hit = this.rayFloor(x, z, expected + this.stepUp, expected - Math.max(this.maxDrop, 80));
        if (!hit) return false;
        if (Math.abs(hit.y - expected) > SURFACE_TOLERANCE) return false;
      }
    }
    return this.bodySweepClear(ax, ay, az, bx, by, bz, drop);
  }

  private rayFloor(x: number, z: number, top: number, bottom: number): FloorHit | null {
    if (!this.trace || !(top > bottom)) return null;
    let res: ArrayLike<number>;
    try {
      this.traceCount++;
      res = this.trace.line(x, top, z, x, bottom, z);
    } catch { return null; }
    if (!res || res.length < 3) return null;
    const f = Number(res[0]); const ny = Number(res[2]);
    if (!Number.isFinite(f) || !Number.isFinite(ny)) return null;
    if (f >= 1 - TRACE_CLEAR_EPS || ny < 0.5) return null;
    const y = top + (bottom - top) * Math.max(0, Math.min(1, f));
    if (!Number.isFinite(y)) return null;
    return { y, ny };
  }

  private lineBlocked(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): boolean {
    if (!this.trace) return true;
    let res: ArrayLike<number>;
    try {
      this.traceCount++;
      res = this.trace.line(sx, sy, sz, ex, ey, ez);
    } catch { return true; }
    if (!res) return true;
    const f = Number(res[0]);
    if (!Number.isFinite(f)) return true;
    return f < 1 - TRACE_CLEAR_EPS;
  }

  /** 可选精确玩家箱重叠探测；省略时继续用线扫近似。 */
  private probeClearAt(x: number, y: number, z: number): boolean {
    const probe = this.trace?.probe;
    if (typeof probe !== 'function') return true;
    const offsets: ReadonlyArray<readonly [number, number, number]> = [
      [0, 0, 0], [0.35, 0, 0], [-0.35, 0, 0], [0, 0, 0.35], [0, 0, -0.35], [0, 0.08, 0], [0, -0.08, 0],
    ];
    for (const [ox, oy, oz] of offsets) {
      this.traceCount++;
      try {
        const res = probe(x + ox, y + oy, z + oz);
        if (res && res.length >= 1 && Number(res[0]) >= 0.5) return true;
      } catch { /* 探测异常按不空闲处理 */ }
    }
    return false;
  }

  /** 站立移动探针：脚位不空闲时仅在「抬到步高以上」仍空闲才视为可迈台阶。 */
  private probeStepClearAt(x: number, floorY: number, z: number): boolean {
    if (typeof this.trace?.probe !== 'function') return true;
    if (this.probeClearAt(x, floorY, z)) return true;
    return this.probeClearAt(x, floorY + this.stepUp + 0.05, z);
  }

  private bodyClearAt(x: number, floorY: number, z: number): boolean {
    if (!this.trace) return false;
    // 垂直方向检查站立点的头部/身体净空；中心 + 四个轴向边缘，避免只测单条中心线。
    const checks: Array<{ ox: number; oz: number; low: number }> = [
      { ox: 0, oz: 0, low: 4 },
      { ox: 16, oz: 0, low: this.stepUp + 2 }, { ox: -16, oz: 0, low: this.stepUp + 2 },
      { ox: 0, oz: 16, low: this.stepUp + 2 }, { ox: 0, oz: -16, low: this.stepUp + 2 },
    ];
    for (const { ox, oz, low } of checks) {
      const top = floorY + 71;
      const bottom = Math.min(top - 1, floorY + low);
      let res: ArrayLike<number>;
      try {
        this.traceCount++;
        res = this.trace.line(x + ox, top, z + oz, x + ox, bottom, z + oz);
      } catch { return false; }
      if (!res || res.length < 1) return false;
      const f = Number(res[0]);
      if (!Number.isFinite(f) || f < 1 - TRACE_CLEAR_EPS) return false;
    }
    return true;
  }

  /** A* 中间节点额外检查竖墙穿过身体；起终点保留玩家真实站位，不用网格规则否决目标。 */
  private nodeBodyClearAt(x: number, floorY: number, z: number): boolean {
    if (!this.bodyClearAt(x, floorY, z)) return false;
    const crossLow = Math.min(70, this.stepUp + 2);
    const crossHeights = crossLow < 70 ? [crossLow, 71] : [71];
    for (const h of crossHeights) {
      const y = floorY + h;
      if (this.lineBlocked(x - 15, y, z, x + 15, y, z)) return false;
      if (this.lineBlocked(x, y, z - 15, x, y, z + 15)) return false;
    }
    return true;
  }

  /** 沿线段采样做 32 HU 足迹的竖向身体柱扫描；只检查步高以上空间，避免把可迈台阶当墙。 */
  private bodyColumnClear(x: number, floorY: number, z: number, bottomOffset: number): boolean {
    const top = floorY + 71;
    const bottom = floorY + bottomOffset;
    if (!(top > bottom)) return true;
    for (const [ox, oz] of FOOTPRINT) {
      if (this.lineBlocked(x + ox, top, z + oz, x + ox, bottom, z + oz)) return false;
    }
    return true;
  }

  private bodySweepClear(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    drop: boolean,
  ): boolean {
    if (!this.trace) return false;
    // 先做墙/侧障碍的步高以上水平线扫；再在线段内部按 ≤16 HU 采样竖向身体柱，
    // 覆盖悬空梁、夹层、低吊顶这类只查上/下两条水平线会漏掉的体积障碍。
    const lower = Math.min(70, this.stepUp + 0.5);
    const heights = lower < 70 ? [lower, 71] : [71];
    for (const [ox, oz] of FOOTPRINT) {
      for (const h of heights) {
        const fromY = ay + h;
        const toY = drop ? ay + h : by + h;
        if (this.lineBlocked(ax + ox, fromY, az + oz, bx + ox, toY, bz + oz)) return false;
      }
    }
    const horiz = Math.hypot(bx - ax, bz - az);
    if (horiz < 1e-3) return true;
    const samples = Math.max(1, Math.ceil(horiz / 16));
    for (let s = 0; s <= samples; s++) {
      const t = s / samples;
      const x = ax + (bx - ax) * t; const z = az + (bz - az) * t;
      const y = ay + (by - ay) * t;
      if (!this.probeStepClearAt(x, y, z)) return false;
      if (s > 0 && s < samples && !this.bodyColumnClear(x, y, z, lower)) return false;
    }
    return true;
  }

  /** 走下台沿/自然下落：沿真实支撑边缘走到起跳点，再校验整段下降轨迹的墙体/夹层碰撞与落点物理可达。 */
  private fallEdgeWalkable(from: NavPoint, to: ZeVec3): boolean {
    const dy = to[1] - from.y;
    if (dy >= -0.5 || -dy > this.maxDrop + EPS) return false;
    const dx = to[0] - from.x; const dz = to[2] - from.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 1e-3) return false;
    const levelTime = 2 * Math.sqrt((2 * this.jumpApex) / this.jumpGravity);
    const runSpeed = this.maxJumpDistance > 0 && levelTime > 0 ? this.maxJumpDistance / levelTime : 250;
    const fallReach = runSpeed * Math.sqrt((2 * -dy) / this.jumpGravity);
    if (horiz > Math.max(this.cellSize, fallReach) + 4) return false;
    // 先沿 XZ 采样找到仍能由起始楼层支撑的台沿；只把这一段当作水平接近段。
    const supportSamples = Math.max(1, Math.ceil(horiz / 8));
    let supportedT = 0;
    for (let s = 1; s <= supportSamples; s++) {
      const t = s / supportSamples;
      const x = from.x + dx * t; const z = from.z + dz * t;
      const hit = this.rayFloor(x, z, from.y + this.stepUp, from.y - SURFACE_TOLERANCE - 0.5);
      if (!hit || Math.abs(hit.y - from.y) > SURFACE_TOLERANCE) break;
      supportedT = t;
    }
    // 角色碰撞箱半宽 16 HU：中心离开台沿后还要等后半身越过台沿才真正失重。
    const takeT = Math.min(1, supportedT + 16 / Math.max(horiz, 1e-3));
    const takeX = from.x + dx * takeT; const takeZ = from.z + dz * takeT;
    // 接近段必须整段无墙/无夹层遮挡（覆盖身体宽度，不只测前 32 HU）。
    if (takeT > 0 && !this.bodySweepClear(from.x, from.y, from.z, takeX, from.y, takeZ, false)) return false;
    const remainX = to[0] - takeX; const remainZ = to[2] - takeZ;
    const remainH = Math.hypot(remainX, remainZ);
    const drop = from.y - to[1];
    const airTime = Math.sqrt((2 * drop) / this.jumpGravity);
    if (!Number.isFinite(airTime) || airTime <= 0 || remainH / airTime > runSpeed + 4) return false;
    // 沿抛物线切片扫掠整个玩家脚印/高度；切片按弦高误差 ≤1 HU 与水平位移 ≤12 HU 取值。
    const samples = Math.max(8, Math.ceil(Math.sqrt(drop)), Math.ceil(remainH / 12));
    const points: ZeVec3[] = [[takeX, from.y, takeZ]];
    for (let s = 1; s <= samples; s++) {
      const t = s / samples;
      points.push([takeX + remainX * t, from.y - drop * t * t, takeZ + remainZ * t]);
    }
    return this.pathBodySweepClear(points);
  }

  /** 沿轨迹逐段扫掠完整脚印与脚底/头顶线，并在采样点做竖向身体柱检查；覆盖墙、空气墙、梁、夹层与地面。 */
  private pathBodySweepClear(points: readonly ZeVec3[]): boolean {
    if (!this.trace || points.length < 2) return false;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]; const b = points[i];
      for (const [ox, oz] of FOOTPRINT) {
        for (const h of [2, 71]) {
          if (this.lineBlocked(a[0] + ox, a[1] + h, a[2] + oz, b[0] + ox, b[1] + h, b[2] + oz)) return false;
        }
      }
      if (!this.bodyColumnClear(b[0], b[1], b[2], 2)) return false;
      const dx = b[0] - a[0]; const dy = b[1] - a[1]; const dz = b[2] - a[2];
      const sub = Math.max(1, Math.ceil(Math.abs(dy) / 24), Math.ceil(Math.hypot(dx, dz) / 16));
      for (let k = 0; k < sub; k++) {
        const t = k / sub;
        if (!this.probeClearAt(a[0] + dx * t, a[1] + dy * t, a[2] + dz * t)) return false;
      }
    }
    return true;
  }

  /**
   * 跳跃可达性：默认 Source 跳跃抛物线（apex 52.5625、g=800），按落地高差缩短/延长可用水平距离；
   * 全程按抛物线轨迹扫掠完整身体脚印（脚底/躯干/头顶），落点站立净空由调用方 bodyClearAt 检查。
   */
  private jumpEdgeWalkable(from: NavPoint, to: ZeVec3): boolean {
    if (!this.trace) return false;
    const dy = to[1] - from.y;
    if (dy > this.jumpUp + EPS || -dy > this.maxDrop + EPS) return false;
    if (dy > this.jumpApex - 1) return false;
    const vy = Math.sqrt(2 * this.jumpGravity * this.jumpApex);
    const disc = vy * vy - 2 * this.jumpGravity * dy;
    if (disc < 0) return false;
    const airTime = (vy + Math.sqrt(disc)) / this.jumpGravity;
    const levelTime = (2 * vy) / this.jumpGravity;
    const horiz = Math.hypot(to[0] - from.x, to[2] - from.z);
    if (horiz > this.maxJumpDistance * (airTime / levelTime) + EPS) return false;
    if (dy > 0.5) {
      // 向上跳：允许先原地升到高点上方，再横向落到高台（空中可转向/贴墙起跳），
      // 用「上升 → 高点横移 → 落台」折线逐段扫掠整个身体，避免线柱采样漏掉窄墙/台沿。
      const cruiseY = from.y + this.jumpApex;
      const points: ZeVec3[] = [[from.x, from.y, from.z], [from.x, cruiseY, from.z]];
      const samples = Math.max(6, Math.ceil(horiz / 12));
      for (let s = 1; s <= samples; s++) {
        const t = s / samples;
        points.push([from.x + (to[0] - from.x) * t, cruiseY, from.z + (to[2] - from.z) * t]);
      }
      points.push([to[0], to[1], to[2]]);
      return this.pathBodySweepClear(points);
    }
    const samples = Math.max(8, Math.ceil(airTime * 10), Math.ceil(horiz / 12));
    const points: ZeVec3[] = [[from.x, from.y, from.z]];
    for (let s = 1; s <= samples; s++) {
      const t = s / samples;
      const time = t * airTime;
      const footY = from.y + vy * time - 0.5 * this.jumpGravity * time * time;
      points.push([from.x + (to[0] - from.x) * t, footY, from.z + (to[2] - from.z) * t]);
    }
    return this.pathBodySweepClear(points);
  }

}

/** 从单个可达节点验证到目标的真实落脚/净空连通（使用与寻路相同的碰撞与探针）。 */
export function zeGoalReachableFromNode(
  from: readonly number[], goal: readonly number[], trace: ZeTraceRuntime, options?: ZePathSearchOptions,
): boolean {
  const search = new ZePathSearch(from, goal, trace, options);
  return search.canReachGoalDirectly();
}
