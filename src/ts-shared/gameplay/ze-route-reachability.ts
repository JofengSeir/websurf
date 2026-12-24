/** ZE 可达性：从 T 起点沿真实碰撞可通行边（步行/下落/跳跃）洪泛，并把可达的 T 传送出口并入同一张可达网络。 */

import { ZePathSearch } from './ze-route-nav.js';
import type { ZeNavNetwork, ZePathSearchOptions, ZeTraceRuntime, ZeVec3, ZeWorldPortal, ZeWorldSnapshot } from './ze-route-types.js';

export interface ZeReachablePortalLink {
  readonly triggerIndex: number;
  readonly triggerName: string;
  readonly destinationName: string;
  readonly entry: ZeVec3;
  readonly exit: ZeVec3;
}

export interface ZeReachableNetwork {
  readonly nodes: ZeVec3[];
  readonly edges: ReadonlyArray<readonly [number, number]>;
  readonly portals: ZeReachablePortalLink[];
  readonly origins: number;
  readonly targetReachable: boolean;
  readonly complete: boolean;
}

export interface ZeReachabilityProgress {
  readonly nodes: number;
  readonly edges: number;
  readonly portals: number;
  readonly origins: number;
  readonly targetReachable: boolean;
  readonly complete: boolean;
}

export interface ZeReachabilityJob {
  readonly done: boolean;
  readonly progress: ZeReachabilityProgress;
  /** 按时间预算推进；每处理一个格点就检查预算，单次调用不会长时间占住主线程。 */
  step(maxMs?: number): boolean;
  result(): ZeReachableNetwork | null;
  cancel(): void;
}

export interface ZeReachabilityInput {
  readonly start: readonly number[];
  readonly goal: readonly number[];
  readonly trace: ZeTraceRuntime;
  readonly world: ZeWorldSnapshot;
  readonly navOptions: ZePathSearchOptions;
  /** 各起点局部网的固定半径（HU）；省略时沿用按起点/目标距离推导的旧 scope。 */
  readonly radius?: number;
}

const PORTAL_SLACK_HU = 36;
const PORTAL_VERTICAL_SLACK_HU = 96;
const TARGET_REACH_RADIUS_HU = 132;
const EMPTY_NETWORK: ZeReachableNetwork = { nodes: [], edges: [], portals: [], origins: 0, targetReachable: false, complete: false };

function finiteVec(v: readonly number[] | null | undefined): v is readonly number[] {
  return !!v && v.length >= 3 && Number.isFinite(Number(v[0])) && Number.isFinite(Number(v[1])) && Number.isFinite(Number(v[2]));
}

function portalCandidate(portal: ZeWorldPortal): boolean {
  return portal.enabled && portal.allowT && !portal.special && finiteVec(portal.destinationPos) && portal.entryBoxes.length > 0;
}

function pointKey(p: readonly number[]): string {
  return `${Math.round(p[0] / 4)},${Math.round(p[1] / 12)},${Math.round(p[2] / 4)}`;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/** 目标是否落在当前可达网内（不重建网络即可随目标移动重新判定）。 */
export function isZeTargetReachable(network: ZeReachableNetwork, goal: readonly number[]): boolean {
  if (!finiteVec(goal)) return false;
  for (const node of network.nodes) {
    if (Math.abs(node[1] - goal[1]) <= 96 && Math.hypot(node[0] - goal[0], node[2] - goal[2]) <= TARGET_REACH_RADIUS_HU) return true;
  }
  return false;
}

/** 传送触发盒里若有可达落脚格点（或距离格点不超过一个步行步长），判定该传送门从当前可达网可达。 */
function findPortalEntry(portal: ZeWorldPortal, nodes: readonly ZeVec3[]): ZeVec3 | null {
  let best: ZeVec3 | null = null;
  let bestDist = Infinity;
  for (const box of portal.entryBoxes) {
    if (!finiteVec(box.mins) || !finiteVec(box.maxs)) continue;
    const minX = box.mins[0] - PORTAL_SLACK_HU; const maxX = box.maxs[0] + PORTAL_SLACK_HU;
    const minY = box.mins[1] - PORTAL_VERTICAL_SLACK_HU; const maxY = box.maxs[1] + PORTAL_VERTICAL_SLACK_HU;
    const minZ = box.mins[2] - PORTAL_SLACK_HU; const maxZ = box.maxs[2] + PORTAL_SLACK_HU;
    for (const node of nodes) {
      if (node[0] < minX || node[0] > maxX || node[1] < minY || node[1] > maxY || node[2] < minZ || node[2] > maxZ) continue;
      const dx = Math.max(box.mins[0] - node[0], 0, node[0] - box.maxs[0]);
      const dz = Math.max(box.mins[2] - node[2], 0, node[2] - box.maxs[2]);
      const dy = Math.max(box.mins[1] - node[1], 0, node[1] - box.maxs[1]);
      const dist = Math.hypot(dx, dz) + dy * 0.01;
      if (dist < bestDist) { bestDist = dist; best = [node[0], node[1], node[2]]; }
    }
  }
  return best;
}

class ZeReachabilityJobImpl implements ZeReachabilityJob {
  private readonly goal: ZeVec3;
  private readonly trace: ZeTraceRuntime;
  private readonly world: ZeWorldSnapshot;
  private readonly navOptions: ZePathSearchOptions;
  private readonly radius: number;
  private readonly nodes: ZeVec3[] = [];
  private readonly nodeIndex = new Map<string, number>();
  private readonly edges: Array<readonly [number, number]> = [];
  private readonly edgeSeen = new Set<string>();
  private readonly portalLinks: ZeReachablePortalLink[] = [];
  private readonly processedOrigins = new Set<string>();
  private readonly processedPortals = new Set<number>();
  private readonly originQueue: ZeVec3[] = [];
  private localSteps: Generator<void, ZeNavNetwork, void> | null = null;
  private complete = true;
  private origins = 0;
  private targetReachable = false;
  private finished = false;
  private cancelled = false;
  private failed = false;

  constructor(input: ZeReachabilityInput) {
    this.trace = input.trace;
    this.world = input.world;
    this.navOptions = input.navOptions;
    this.radius = input.radius !== undefined && Number.isFinite(input.radius) && input.radius > 0 ? input.radius : 0;
    this.goal = finiteVec(input.goal) ? [Number(input.goal[0]), Number(input.goal[1]), Number(input.goal[2])] : [NaN, NaN, NaN];
    if (!input.trace || !finiteVec(input.start) || !finiteVec(input.goal)) { this.failed = true; return; }
    this.originQueue.push([Number(input.start[0]), Number(input.start[1]), Number(input.start[2])]);
  }

  get done(): boolean { return this.finished || this.cancelled || this.failed; }

  get progress(): ZeReachabilityProgress {
    return {
      nodes: this.nodes.length, edges: this.edges.length, portals: this.portalLinks.length,
      origins: this.origins, targetReachable: this.targetReachable, complete: this.complete && !this.failed && !this.cancelled,
    };
  }

  result(): ZeReachableNetwork | null {
    if (!this.finished || this.cancelled || this.failed) return null;
    return {
      nodes: this.nodes, edges: this.edges, portals: this.portalLinks,
      origins: this.origins, targetReachable: this.targetReachable, complete: this.complete,
    };
  }

  cancel(): void {
    this.cancelled = true;
    this.localSteps = null;
    this.originQueue.length = 0;
  }

  step(maxMs = 4): boolean {
    if (this.done) return true;
    const budget = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : Infinity;
    const deadline = nowMs() + budget;
    let didWork = false;
    while (!this.done) {
      if (didWork && nowMs() >= deadline) break;
      if (!this.localSteps) {
        let origin: ZeVec3 | undefined;
        while (this.originQueue.length > 0) {
          const candidate = this.originQueue.shift() as ZeVec3;
          const key = pointKey(candidate);
          if (this.processedOrigins.has(key)) continue;
          this.processedOrigins.add(key);
          origin = candidate;
          break;
        }
        if (!origin) { this.finished = true; break; }
        try {
          const localGoal: ZeVec3 = this.radius > 0 ? [origin[0], origin[1], origin[2]] : this.goal;
          const search = new ZePathSearch(origin, localGoal, this.trace, {
            ...this.navOptions, maxExpanded: Infinity, ...(this.radius > 0 ? { margin: this.radius } : {}),
          });
          this.localSteps = search.reachableNetworkSteps({ includeJumps: true });
        } catch {
          this.complete = false;
          this.localSteps = null;
          continue;
        }
      }
      let next: IteratorResult<void, ZeNavNetwork>;
      try {
        next = this.localSteps.next();
      } catch {
        this.complete = false;
        this.localSteps = null;
        continue;
      }
      didWork = true;
      if (!next.done) continue;
      const local = next.value;
      this.localSteps = null;
      this.mergeLocal(local);
    }
    return this.done;
  }

  private mergeLocal(local: ZeNavNetwork): void {
    if (!local.start || local.nodes.length === 0) return;
    this.origins++;
    if (!local.complete) this.complete = false;
    const localToGlobal: number[] = [];
    for (const node of local.nodes) {
      const point: ZeVec3 = [node[0], node[1], node[2]];
      const key = pointKey(point);
      let idx = this.nodeIndex.get(key);
      if (idx === undefined) {
        idx = this.nodes.length;
        this.nodes.push(point);
        this.nodeIndex.set(key, idx);
      }
      localToGlobal.push(idx);
    }
    for (const edge of local.edges) {
      const a = localToGlobal[edge.from]; const b = localToGlobal[edge.to];
      if (a === undefined || b === undefined || a === b) continue;
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (this.edgeSeen.has(key)) continue;
      this.edgeSeen.add(key);
      this.edges.push([a, b]);
    }
    if (!this.targetReachable) {
      for (const node of this.nodes) {
        if (Math.abs(node[1] - this.goal[1]) <= 96 && Math.hypot(node[0] - this.goal[0], node[2] - this.goal[2]) <= TARGET_REACH_RADIUS_HU) {
          this.targetReachable = true;
          break;
        }
      }
    }
    for (const portal of this.world.portals) {
      if (!portalCandidate(portal) || this.processedPortals.has(portal.triggerIndex)) continue;
      const entry = findPortalEntry(portal, this.nodes);
      if (!entry) continue;
      this.processedPortals.add(portal.triggerIndex);
      const dest = portal.destinationPos as ZeVec3;
      const exit: ZeVec3 = [dest[0], dest[1], dest[2]];
      const exitKey = pointKey(exit);
      if (!this.processedOrigins.has(exitKey)) this.originQueue.push(exit);
      this.portalLinks.push({
        triggerIndex: portal.triggerIndex, triggerName: portal.triggerName,
        destinationName: portal.destinationName, entry: [entry[0], entry[1], entry[2]], exit: [exit[0], exit[1], exit[2]],
      });
    }
  }
}

/** 创建可分片推进的可达性任务；每帧只调用 step(4ms) 即可避免主线程长阻塞。 */
export function startZeReachability(input: ZeReachabilityInput): ZeReachabilityJob {
  return new ZeReachabilityJobImpl(input);
}

/** 同步便利入口（单测/离线）；UI 主线程请用 startZeReachability + step 分帧。 */
export function buildZeReachableNetwork(input: ZeReachabilityInput): ZeReachableNetwork {
  const job = startZeReachability(input);
  job.step(Infinity);
  return job.result() ?? EMPTY_NETWORK;
}
