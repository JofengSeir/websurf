/** ZE 可达性：从 T 起点沿真实碰撞可通行边（步行/下落/跳跃）洪泛，并把可达的 T 传送出口并入同一张可达网络。 */

import { ZePathSearch } from './ze-route-nav.js';
import type { ZePathSearchOptions, ZeTraceRuntime, ZeVec3, ZeWorldPortal, ZeWorldSnapshot } from './ze-route-types.js';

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

export interface ZeReachabilityInput {
  readonly start: readonly number[];
  readonly goal: readonly number[];
  readonly trace: ZeTraceRuntime;
  readonly world: ZeWorldSnapshot;
  readonly navOptions: ZePathSearchOptions;
}

const PORTAL_SLACK_HU = 36;
const PORTAL_VERTICAL_SLACK_HU = 96;
const TARGET_REACH_RADIUS_HU = 132;

function finiteVec(v: readonly number[] | null | undefined): v is readonly number[] {
  return !!v && v.length >= 3 && Number.isFinite(Number(v[0])) && Number.isFinite(Number(v[1])) && Number.isFinite(Number(v[2]));
}

function portalCandidate(portal: ZeWorldPortal): boolean {
  return portal.enabled && portal.allowT && !portal.special && finiteVec(portal.destinationPos) && portal.entryBoxes.length > 0;
}

function pointKey(p: readonly number[]): string {
  return `${Math.round(p[0] / 4)},${Math.round(p[1] / 12)},${Math.round(p[2] / 4)}`;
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

/** 唯一可达性来源：起点 + 可达传送门出口；每条局部网络由同一套碰撞边验证洪泛，不计算最短路、不按方式分类。 */
export function buildZeReachableNetwork(input: ZeReachabilityInput): ZeReachableNetwork {
  const { trace, world, navOptions } = input;
  if (!trace || !finiteVec(input.start) || !finiteVec(input.goal)) {
    return { nodes: [], edges: [], portals: [], origins: 0, targetReachable: false, complete: false };
  }
  const goal: ZeVec3 = [Number(input.goal[0]), Number(input.goal[1]), Number(input.goal[2])];
  const nodes: ZeVec3[] = [];
  const nodeIndex = new Map<string, number>();
  const edges: Array<readonly [number, number]> = [];
  const edgeSeen = new Set<string>();
  const portalLinks: ZeReachablePortalLink[] = [];
  const processedOrigins = new Set<string>();
  const processedPortals = new Set<number>();
  const originQueue: ZeVec3[] = [[Number(input.start[0]), Number(input.start[1]), Number(input.start[2])]];
  let complete = true;
  let origins = 0;
  let targetReachable = false;
  const addNode = (point: ZeVec3): number => {
    const key = pointKey(point);
    const existing = nodeIndex.get(key);
    if (existing !== undefined) return existing;
    const index = nodes.length;
    nodes.push(point);
    nodeIndex.set(key, index);
    return index;
  };
  const markTarget = (): void => {
    for (const node of nodes) {
      if (Math.abs(node[1] - goal[1]) <= 96 && Math.hypot(node[0] - goal[0], node[2] - goal[2]) <= TARGET_REACH_RADIUS_HU) {
        targetReachable = true;
        return;
      }
    }
  };
  while (originQueue.length > 0) {
    const origin = originQueue.shift() as ZeVec3;
    const originKey = pointKey(origin);
    if (processedOrigins.has(originKey)) continue;
    processedOrigins.add(originKey);
    let local: ReturnType<ZePathSearch['buildReachableNetwork']>;
    try {
      const search = new ZePathSearch(origin, goal, trace, { ...navOptions, maxExpanded: Infinity });
      local = search.buildReachableNetwork({ includeJumps: true });
    } catch {
      complete = false;
      continue;
    }
    if (!local.start || local.nodes.length === 0) continue;
    origins++;
    if (!local.complete) complete = false;
    const localToGlobal: number[] = [];
    for (const node of local.nodes) {
      const idx = addNode([node[0], node[1], node[2]]);
      localToGlobal.push(idx);
    }
    for (const edge of local.edges) {
      const a = localToGlobal[edge.from]; const b = localToGlobal[edge.to];
      if (a === undefined || b === undefined || a === b) continue;
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      edges.push([a, b]);
    }
    markTarget();
    for (const portal of world.portals) {
      if (!portalCandidate(portal) || processedPortals.has(portal.triggerIndex)) continue;
      const entry = findPortalEntry(portal, nodes);
      if (!entry) continue;
      processedPortals.add(portal.triggerIndex);
      const dest = portal.destinationPos as ZeVec3;
      const exit: ZeVec3 = [dest[0], dest[1], dest[2]];
      const exitKey = pointKey(exit);
      if (!processedOrigins.has(exitKey)) originQueue.push(exit);
      portalLinks.push({
        triggerIndex: portal.triggerIndex, triggerName: portal.triggerName,
        destinationName: portal.destinationName, entry: [entry[0], entry[1], entry[2]], exit: [exit[0], exit[1], exit[2]],
      });
    }
  }
  return { nodes, edges, portals: portalLinks, origins, targetReachable, complete };
}
