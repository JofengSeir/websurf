/** ZE 可达性：从 T 起点沿真实碰撞可通行边（步行/下落/跳跃）洪泛，并把可达的 T 传送出口并入同一张可达网络。 */

import { ZePathSearch, zeGoalReachableFromNode } from './ze-route-nav.js';
import type { ZeBoxVolume, ZeNavNetwork, ZeNavNetworkEdgeKind, ZePathSearchOptions, ZeTraceRuntime, ZeVec3, ZeWorldPortal, ZeWorldSnapshot } from './ze-route-types.js';

export interface ZeReachablePortalLink {
  readonly triggerIndex: number;
  readonly triggerName: string;
  readonly destinationName: string;
  readonly entry: ZeVec3;
  readonly exit: ZeVec3;
  readonly entryNode: number;
  readonly exitNode: number;
}

export type ZeReachableEdgeKind = ZeNavNetworkEdgeKind | 'portal';

export interface ZeReachableEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: ZeReachableEdgeKind;
  readonly jump?: 'up' | 'gap';
}

export interface ZeReachableNetwork {
  readonly nodes: ZeVec3[];
  readonly edges: ZeReachableEdge[];
  readonly portals: ZeReachablePortalLink[];
  readonly startNode: number;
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
const PORTAL_VERTICAL_SLACK_HU = 4;
const TARGET_REACH_RADIUS_HU = 132;
const EMPTY_NETWORK: ZeReachableNetwork = { nodes: [], edges: [], portals: [], startNode: -1, origins: 0, targetReachable: false, complete: false };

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

/** 返回最接近目标的真实连通节点；无 trace 时回退到网格邻近（兼容离线调用）。 */
export function findZeReachableGoalNode(
  network: ZeReachableNetwork, goal: readonly number[], trace?: ZeTraceRuntime, options?: ZePathSearchOptions,
): number {
  if (!finiteVec(goal)) return -1;
  const candidates: Array<{ index: number; dist: number }> = [];
  for (let index = 0; index < network.nodes.length; index++) {
    const node = network.nodes[index];
    const dy = Math.abs(node[1] - goal[1]);
    if (dy > 96) continue;
    const horiz = Math.hypot(node[0] - goal[0], node[2] - goal[2]);
    if (horiz > TARGET_REACH_RADIUS_HU) continue;
    candidates.push({ index, dist: horiz + dy * 0.5 });
  }
  candidates.sort((a, b) => a.dist - b.dist);
  if (!trace) return candidates[0]?.index ?? -1;
  for (const candidate of candidates) {
    if (zeGoalReachableFromNode(network.nodes[candidate.index], goal, trace, options)) return candidate.index;
  }
  return -1;
}

/** 目标是否落在当前可达网内；提供 trace 时还会校验节点到目标的实际碰撞/落脚连通。 */
export function isZeTargetReachable(
  network: ZeReachableNetwork, goal: readonly number[], trace?: ZeTraceRuntime, options?: ZePathSearchOptions,
): boolean {
  return findZeReachableGoalNode(network, goal, trace, options) >= 0;
}

/** 节点到传送盒最近接触点的直线路径无碰撞；三高度覆盖玩家躯干。 */
function portalContactClear(trace: ZeTraceRuntime | undefined, node: ZeVec3, box: ZeBoxVolume): boolean {
  if (!trace) return true;
  const targetX = Math.max(box.mins[0], Math.min(node[0], box.maxs[0]));
  const targetZ = Math.max(box.mins[2], Math.min(node[2], box.maxs[2]));
  if (targetX === node[0] && targetZ === node[2]) return true;
  for (const h of [12, 36, 60]) {
    try {
      const res = trace.line(node[0], node[1] + h, node[2], targetX, node[1] + h, targetZ);
      if (!res || res.length < 1 || Number(res[0]) < 1 - 1e-3) return false;
    } catch { return false; }
  }
  return true;
}

/** 传送触发盒里若有可达落脚格点（或距离格点不超过一个步行步长且接触路径无墙），返回该格点索引。 */
function findPortalEntry(portal: ZeWorldPortal, nodes: readonly ZeVec3[], trace?: ZeTraceRuntime): number {
  const candidates: Array<{ index: number; box: ZeBoxVolume; dist: number }> = [];
  for (const box of portal.entryBoxes) {
    if (!finiteVec(box.mins) || !finiteVec(box.maxs)) continue;
    const minX = box.mins[0] - PORTAL_SLACK_HU; const maxX = box.maxs[0] + PORTAL_SLACK_HU;
    const minZ = box.mins[2] - PORTAL_SLACK_HU; const maxZ = box.maxs[2] + PORTAL_SLACK_HU;
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index];
      // 玩家箱高 72：只有身体实际与触发盒竖直相交（含少量容差）才可能触碰。
      if (node[0] < minX || node[0] > maxX || node[2] < minZ || node[2] > maxZ) continue;
      if (node[1] + 72 < box.mins[1] - PORTAL_VERTICAL_SLACK_HU || node[1] > box.maxs[1] + PORTAL_VERTICAL_SLACK_HU) continue;
      const dx = Math.max(box.mins[0] - node[0], 0, node[0] - box.maxs[0]);
      const dz = Math.max(box.mins[2] - node[2], 0, node[2] - box.maxs[2]);
      candidates.push({ index, box, dist: Math.hypot(dx, dz) });
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);
  for (const candidate of candidates) {
    if (portalContactClear(trace, nodes[candidate.index], candidate.box)) return candidate.index;
  }
  return -1;
}

interface PortalRecord extends ZeReachablePortalLink {
  exitNode: number;
}

interface OriginRequest {
  readonly pos: ZeVec3;
  readonly key: string;
}

class ZeReachabilityJobImpl implements ZeReachabilityJob {
  private readonly goal: ZeVec3;
  private readonly trace: ZeTraceRuntime;
  private readonly world: ZeWorldSnapshot;
  private readonly navOptions: ZePathSearchOptions;
  private readonly radius: number;
  private readonly nodes: ZeVec3[] = [];
  private readonly nodeIndex = new Map<string, number>();
  private readonly edges: ZeReachableEdge[] = [];
  private readonly edgeSeen = new Set<string>();
  private readonly portalLinks: PortalRecord[] = [];
  private readonly pendingPortalExits = new Map<string, number[]>();
  private readonly originStartNode = new Map<string, number>();
  private readonly processedOrigins = new Set<string>();
  private readonly processedPortals = new Set<number>();
  private readonly originQueue: OriginRequest[] = [];
  private readonly queuedOriginKeys = new Set<string>();
  private startOriginKey = '';
  private localSteps: Generator<void, ZeNavNetwork, void> | null = null;
  private currentOriginKey = '';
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
    const startPos: ZeVec3 = [Number(input.start[0]), Number(input.start[1]), Number(input.start[2])];
    this.startOriginKey = pointKey(startPos);
    this.originQueue.push({ pos: startPos, key: this.startOriginKey });
    this.queuedOriginKeys.add(this.startOriginKey);
  }

  get done(): boolean { return this.finished || this.cancelled || this.failed; }

  get progress(): ZeReachabilityProgress {
    return {
      nodes: this.nodes.length, edges: this.edges.length, portals: this.portalLinks.filter(link => link.exitNode >= 0).length,
      origins: this.origins, targetReachable: this.targetReachable, complete: this.complete && !this.failed && !this.cancelled,
    };
  }

  result(): ZeReachableNetwork | null {
    if (!this.finished || this.cancelled || this.failed) return null;
    const edges = this.edges.slice();
    const portals: ZeReachablePortalLink[] = [];
    const resultEdgeSeen = new Set(this.edgeSeen);
    for (const link of this.portalLinks) {
      if (link.exitNode < 0) continue;
      portals.push({
        triggerIndex: link.triggerIndex, triggerName: link.triggerName, destinationName: link.destinationName,
        entry: link.entry, exit: link.exit, entryNode: link.entryNode, exitNode: link.exitNode,
      });
      const key = `${link.entryNode}>${link.exitNode}:portal`;
      if (resultEdgeSeen.has(key) || link.entryNode === link.exitNode) continue;
      resultEdgeSeen.add(key);
      edges.push({ from: link.entryNode, to: link.exitNode, kind: 'portal' });
    }
    return {
      nodes: this.nodes, edges, portals, startNode: this.originStartNode.get(this.startOriginKey) ?? -1,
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
        let request: OriginRequest | undefined;
        while (this.originQueue.length > 0) {
          const candidate = this.originQueue.shift() as OriginRequest;
          if (this.processedOrigins.has(candidate.key)) continue;
          this.processedOrigins.add(candidate.key);
          this.currentOriginKey = candidate.key;
          request = candidate;
          break;
        }
        if (!request) { this.finished = true; break; }
        try {
          const origin = request.pos;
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
      const originKey = this.currentOriginKey;
      this.mergeLocal(local, originKey);
    }
    return this.done;
  }

  private mergeLocal(local: ZeNavNetwork, originKey: string): void {
    if (!local.start || local.nodes.length === 0) { this.complete = false; return; }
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
    if (originKey && localToGlobal.length > 0) {
      if (!this.originStartNode.has(originKey)) this.originStartNode.set(originKey, localToGlobal[0]);
      const startIndex = this.originStartNode.get(originKey) as number;
      const pending = this.pendingPortalExits.get(originKey);
      if (pending) {
        for (const linkIndex of pending) this.portalLinks[linkIndex].exitNode = startIndex;
        this.pendingPortalExits.delete(originKey);
      }
    }
    for (const edge of local.edges) {
      const a = localToGlobal[edge.from]; const b = localToGlobal[edge.to];
      if (a === undefined || b === undefined || a === b) continue;
      const key = `${a}>${b}:${edge.kind}`;
      if (this.edgeSeen.has(key)) continue;
      this.edgeSeen.add(key);
      if (edge.kind === 'jump') this.edges.push({ from: a, to: b, kind: 'jump', ...(edge.jump ? { jump: edge.jump } : {}) });
      else this.edges.push({ from: a, to: b, kind: edge.kind });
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
      const entryIndex = findPortalEntry(portal, this.nodes, this.trace);
      if (entryIndex < 0) continue;
      this.processedPortals.add(portal.triggerIndex);
      const entryPoint = this.nodes[entryIndex];
      const dest = portal.destinationPos as ZeVec3;
      const exit: ZeVec3 = [dest[0], dest[1], dest[2]];
      const exitKey = pointKey(exit);
      if (!this.processedOrigins.has(exitKey) && !this.queuedOriginKeys.has(exitKey) && !this.originStartNode.has(exitKey)) {
        this.queuedOriginKeys.add(exitKey);
        this.originQueue.push({ pos: exit, key: exitKey });
      }
      const record: PortalRecord = {
        triggerIndex: portal.triggerIndex, triggerName: portal.triggerName,
        destinationName: portal.destinationName, entry: [entryPoint[0], entryPoint[1], entryPoint[2]], exit: [exit[0], exit[1], exit[2]],
        entryNode: entryIndex, exitNode: this.originStartNode.get(exitKey) ?? -1,
      };
      const linkIndex = this.portalLinks.length;
      this.portalLinks.push(record);
      if (record.exitNode < 0) {
        const list = this.pendingPortalExits.get(exitKey) ?? [];
        list.push(linkIndex);
        this.pendingPortalExits.set(exitKey, list);
      }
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
