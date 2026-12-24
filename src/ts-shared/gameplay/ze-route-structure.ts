/** ZE 路线结构：在有向可达图上裁剪相关子图，按支配/后支配必经点分段并分解分支；不枚举网格路径、不按距离排序。 */

import type { ZeReachableEdge, ZeReachableEdgeKind, ZeReachableNetwork } from './ze-route-reachability.js';

export interface ZeRouteStructureInput {
  readonly network: ZeReachableNetwork;
  readonly target: readonly number[];
  readonly targetNode?: number;
}

export interface ZeRouteStructureEdge extends ZeReachableEdge {
  readonly stage: number;
  readonly branch: number;
}

export interface ZeRouteStructureBranch {
  readonly id: number;
  readonly stageIndex: number;
  readonly kind: 'corridor' | 'parallel';
  readonly entryCount: number;
  readonly exitCount: number;
  readonly nodeCount: number;
  readonly nodes: number[];
  readonly edgeCount: number;
}

export interface ZeRouteStructureStage {
  readonly index: number;
  readonly from: number;
  readonly to: number;
  readonly parallel: boolean;
  readonly branches: ZeRouteStructureBranch[];
}

export interface ZeRouteStructure {
  readonly reachable: boolean;
  readonly startNode: number;
  readonly targetNode: number;
  readonly nodes: number[];
  readonly edges: ZeRouteStructureEdge[];
  /** 各分支的拓扑主干；完整分支仍保留在 `edges`。 */
  readonly backbones: ZeRouteStructureEdge[];
  readonly stages: ZeRouteStructureStage[];
  readonly spine: number[];
}

interface CompactEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: ZeReachableEdgeKind;
  readonly jump?: 'up' | 'gap';
}

interface Dominators {
  readonly idom: Int32Array;
  readonly rpoIndex: Int32Array;
}

interface LocalBranch {
  readonly kind: 'corridor' | 'parallel';
  readonly nodes: number[];
  readonly edgeIndices: number[];
  readonly backboneEdgeIndices?: number[];
  readonly entryCount: number;
  readonly exitCount: number;
}

interface LocalStage {
  readonly branches: LocalBranch[];
  readonly nontrivial: boolean;
}

const TARGET_REACH_RADIUS_HU = 132;
const TARGET_REACH_VERTICAL_HU = 96;

function emptyStructure(startNode = -1, targetNode = -1): ZeRouteStructure {
  return { reachable: false, startNode, targetNode, nodes: [], edges: [], backbones: [], stages: [], spine: [] };
}

/** 在一组有向边内找入口到出口的一条简单主干路径；找不到返回空数组。 */
function simpleBackbonePath(
  entry: number, exit: number, edgeIndices: readonly number[], edges: readonly CompactEdge[],
): number[] {
  const outgoing = new Map<number, number[]>();
  for (const ei of edgeIndices) {
    const e = edges[ei];
    if (!e) continue;
    const list = outgoing.get(e.from) ?? []; list.push(ei); outgoing.set(e.from, list);
  }
  const previous = new Map<number, { node: number; edge: number }>();
  const queue = [entry]; const seen = new Set<number>([entry]);
  for (let head = 0; head < queue.length; head++) {
    const from = queue[head];
    if (from === exit) break;
    for (const ei of outgoing.get(from) ?? []) {
      const to = edges[ei].to;
      if (seen.has(to)) continue;
      seen.add(to); previous.set(to, { node: from, edge: ei }); queue.push(to);
    }
  }
  if (!seen.has(exit)) return [];
  const path: number[] = [];
  let cur = exit;
  while (cur !== entry) {
    const item = previous.get(cur);
    if (!item) return [];
    path.push(item.edge); cur = item.node;
  }
  path.reverse();
  return path;
}

/** 从可达网中的节点里选离原始目标位置最近的可站立格点。 */
export function findZeStructureTargetNode(network: ZeReachableNetwork, target: readonly number[]): number {
  if (!Array.isArray(target) && !(target && target.length >= 3)) return -1;
  if (![target[0], target[1], target[2]].every(v => Number.isFinite(Number(v)))) return -1;
  const tx = Number(target[0]); const ty = Number(target[1]); const tz = Number(target[2]);
  let best = -1; let bestDist = Infinity;
  for (let i = 0; i < network.nodes.length; i++) {
    const node = network.nodes[i];
    const dy = Math.abs(node[1] - ty);
    if (dy > TARGET_REACH_VERTICAL_HU) continue;
    const horiz = Math.hypot(node[0] - tx, node[2] - tz);
    if (horiz > TARGET_REACH_RADIUS_HU) continue;
    const dist = horiz + dy * 0.5;
    if (dist < bestDist) { bestDist = dist; best = i; }
  }
  return best;
}

function computeDominators(nodes: number, adj: readonly number[][], pred: readonly number[][], root: number): Dominators {
  const visited = new Uint8Array(nodes);
  const post: number[] = [];
  const stack: Array<{ v: number; next: number }> = [{ v: root, next: 0 }];
  visited[root] = 1;
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    const list = adj[top.v];
    if (top.next < list.length) {
      const to = list[top.next++];
      if (!visited[to]) { visited[to] = 1; stack.push({ v: to, next: 0 }); }
    } else {
      post.push(top.v);
      stack.pop();
    }
  }
  const order = post.reverse();
  const rpoIndex = new Int32Array(nodes).fill(-1);
  for (let i = 0; i < order.length; i++) rpoIndex[order[i]] = i;
  const idom = new Int32Array(nodes).fill(-1);
  idom[root] = root;
  const intersect = (a: number, b: number): number => {
    let x = a; let y = b;
    while (x !== y) {
      while (rpoIndex[x] > rpoIndex[y]) x = idom[x];
      while (rpoIndex[y] > rpoIndex[x]) y = idom[y];
    }
    return x;
  };
  let changed = true;
  let iterations = 0;
  while (changed && iterations <= nodes + 4) {
    changed = false; iterations++;
    for (let i = 1; i < order.length; i++) {
      const v = order[i];
      let next: number = -1;
      for (const p of pred[v]) {
        if (idom[p] === -1) continue;
        if (next === -1) next = p; else next = intersect(p, next);
      }
      if (next !== -1 && idom[v] !== next) { idom[v] = next; changed = true; }
    }
  }
  return { idom, rpoIndex };
}


/** 对单连通环区提取边不相交的拓扑主干，再用无向距离把区内节点/边归属到各枝；不排序、不丢弃任何可达边。 */
function splitCyclicComponent(
  compactEdges: readonly CompactEdge[], nodes: number[], internalEdges: number[], entryEdges: number[], exitEdges: number[],
): LocalBranch[] | null {
  if (nodes.length === 0) return null;
  const localOf = new Map<number, number>();
  for (let i = 0; i < nodes.length; i++) localOf.set(nodes[i], i);
  const n = nodes.length;
  const source = n; const sink = n + 1;
  interface Arc { to: number; rev: number; cap: number; orig?: { ei: number; kind: 'internal' | 'entry' | 'exit' }; }
  const graph: Arc[][] = Array.from({ length: n + 2 }, () => []);
  const addArc = (from: number, to: number, orig?: Arc['orig']): void => {
    const a: Arc = { to, rev: graph[to].length, cap: 1, ...(orig ? { orig } : {}) };
    const b: Arc = { to: from, rev: graph[from].length, cap: 0 };
    graph[from].push(a); graph[to].push(b);
  };
  for (const ei of internalEdges) {
    const e = compactEdges[ei];
    const from = localOf.get(e.from); const to = localOf.get(e.to);
    if (from !== undefined && to !== undefined) addArc(from, to, { ei, kind: 'internal' });
  }
  for (const ei of entryEdges) {
    const to = localOf.get(compactEdges[ei].to);
    if (to !== undefined) addArc(source, to, { ei, kind: 'entry' });
  }
  for (const ei of exitEdges) {
    const from = localOf.get(compactEdges[ei].from);
    if (from !== undefined) addArc(from, sink, { ei, kind: 'exit' });
  }
  let flow = 0;
  for (;;) {
    const prevNode = new Int32Array(n + 2).fill(-1);
    const prevArc = new Int32Array(n + 2).fill(-1);
    prevNode[source] = source;
    const queue = [source];
    for (let head = 0; head < queue.length && prevNode[sink] < 0; head++) {
      const v = queue[head];
      for (let ai = 0; ai < graph[v].length; ai++) {
        const arc = graph[v][ai];
        if (arc.cap <= 0 || prevNode[arc.to] >= 0) continue;
        prevNode[arc.to] = v; prevArc[arc.to] = ai; queue.push(arc.to);
        if (arc.to === sink) break;
      }
    }
    if (prevNode[sink] < 0) break;
    let cur = sink;
    while (cur !== source) {
      const p = prevNode[cur]; const ai = prevArc[cur];
      const arc = graph[p][ai];
      arc.cap -= 1; graph[cur][arc.rev].cap += 1;
      cur = p;
    }
    flow++;
  }
  if (flow < 2) return null;
  const backboneOwner = new Map<number, number>();
  const paths: Array<{ nodes: number[]; edges: number[] }> = [];
  const usedFlowArcs = new Set<Arc>();
  for (let unit = 0; unit < flow; unit++) {
    const seen = new Set<number>([source]);
    const stack: Array<{ node: number; nextIndex: number; via: Arc | null; path: Arc[] }> = [
      { node: source, nextIndex: 0, via: null, path: [] },
    ];
    let found: Arc[] | null = null;
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.node === sink) { found = top.path; break; }
      const arcs = graph[top.node];
      let pushed = false;
      while (top.nextIndex < arcs.length) {
        const arc = arcs[top.nextIndex++];
        if (!arc.orig || arc.cap !== 0 || usedFlowArcs.has(arc) || seen.has(arc.to)) continue;
        seen.add(arc.to);
        stack.push({ node: arc.to, nextIndex: 0, via: arc, path: [...top.path, arc] });
        pushed = true;
        break;
      }
      if (!pushed && top.node !== sink) stack.pop();
    }
    if (!found) break;
    for (const arc of found) usedFlowArcs.add(arc);
    const pathNodes: number[] = []; const pathEdges: number[] = [];
    for (const arc of found) {
      pathEdges.push(arc.orig?.ei as number);
      if (arc.orig?.kind !== 'exit') pathNodes.push(arc.to);
    }
    const branchIndex = paths.length;
    // 共享节点按先到枝归属；主干边归属显式记录。
    for (const node of pathNodes) if (!backboneOwner.has(node)) backboneOwner.set(node, branchIndex);
    for (const ei of pathEdges) if (!backboneOwner.has(-ei - 1)) backboneOwner.set(-ei - 1, branchIndex);
    paths.push({ nodes: pathNodes, edges: pathEdges });
  }
  if (paths.length < 2) return null;
  const nodeCount = nodes.length;
  const owner = new Int32Array(nodeCount).fill(-1);
  const queue: number[] = [];
  for (const [nodeLocal, branchIndex] of backboneOwner) {
    if (nodeLocal < 0) continue;
    if (owner[nodeLocal] < 0) { owner[nodeLocal] = branchIndex; queue.push(nodeLocal); }
  }
  const undirected: number[][] = Array.from({ length: nodeCount }, () => []);
  for (const ei of internalEdges) {
    const e = compactEdges[ei];
    const a = localOf.get(e.from); const b = localOf.get(e.to);
    if (a !== undefined && b !== undefined) { undirected[a].push(b); undirected[b].push(a); }
  }
  for (let head = 0; head < queue.length; head++) {
    const v = queue[head];
    for (const to of undirected[v]) if (owner[to] < 0) { owner[to] = owner[v]; queue.push(to); }
  }
  const branchNodes: number[][] = paths.map(() => []);
  for (let li = 0; li < nodeCount; li++) {
    if (owner[li] >= 0) branchNodes[owner[li]].push(nodes[li]);
  }
  const edgeSets: Array<Set<number>> = paths.map(() => new Set<number>());
  for (const ei of internalEdges) {
    const e = compactEdges[ei];
    const explicit = backboneOwner.get(-ei - 1);
    let branchIndex = explicit;
    if (branchIndex === undefined) {
      const from = localOf.get(e.from); const to = localOf.get(e.to);
      branchIndex = owner[from ?? -1] >= 0 ? owner[from as number] : owner[to ?? -1];
    }
    if (branchIndex !== undefined && branchIndex >= 0) edgeSets[branchIndex].add(ei);
  }
  const entryByBranch = paths.map(() => 0); const exitByBranch = paths.map(() => 0);
  for (const ei of entryEdges) {
    const explicit = backboneOwner.get(-ei - 1);
    const to = localOf.get(compactEdges[ei].to);
    const branchIndex = explicit !== undefined ? explicit : to === undefined ? -1 : owner[to];
    if (branchIndex >= 0) { edgeSets[branchIndex].add(ei); entryByBranch[branchIndex]++; }
  }
  for (const ei of exitEdges) {
    const explicit = backboneOwner.get(-ei - 1);
    const from = localOf.get(compactEdges[ei].from);
    const branchIndex = explicit !== undefined ? explicit : from === undefined ? -1 : owner[from];
    if (branchIndex >= 0) { edgeSets[branchIndex].add(ei); exitByBranch[branchIndex]++; }
  }
  const branches: LocalBranch[] = [];
  for (let b = 0; b < paths.length; b++) {
    if (branchNodes[b].length === 0 || edgeSets[b].size === 0) continue;
    branches.push({
      kind: 'parallel', nodes: branchNodes[b], edgeIndices: Array.from(edgeSets[b]),
      backboneEdgeIndices: paths[b].edges.slice(),
      entryCount: entryByBranch[b], exitCount: exitByBranch[b],
    });
  }
  return branches.length >= 2 ? branches : null;
}

/** 在相关有向图上做支配/后支配分段与分支分解。 */
export function buildZeRouteStructure(input: ZeRouteStructureInput): ZeRouteStructure {
  const network = input.network;
  const totalNodes = network.nodes.length;
  const startOld = network.startNode;
  const targetOld = input.targetNode !== undefined && Number.isInteger(input.targetNode) && input.targetNode >= 0 && input.targetNode < totalNodes
    ? input.targetNode : findZeStructureTargetNode(network, input.target);
  if (startOld < 0 || startOld >= totalNodes || targetOld < 0) return emptyStructure(startOld, targetOld);
  if (startOld === targetOld) {
    return { reachable: true, startNode: startOld, targetNode: targetOld, nodes: [startOld], edges: [], backbones: [], stages: [], spine: [startOld] };
  }
  const totalEdges = network.edges.length;
  const forwardAdjFull: number[][] = Array.from({ length: totalNodes }, () => []);
  const reverseAdjFull: number[][] = Array.from({ length: totalNodes }, () => []);
  for (const edge of network.edges) {
    if (edge.from < 0 || edge.to < 0 || edge.from >= totalNodes || edge.to >= totalNodes) continue;
    forwardAdjFull[edge.from].push(edge.to);
    reverseAdjFull[edge.to].push(edge.from);
  }
  const flood = (root: number, adj: readonly number[][]): Uint8Array => {
    const seen = new Uint8Array(totalNodes);
    const queue = [root]; seen[root] = 1;
    for (let head = 0; head < queue.length; head++) {
      for (const to of adj[queue[head]]) if (!seen[to]) { seen[to] = 1; queue.push(to); }
    }
    return seen;
  };
  const fromStart = flood(startOld, forwardAdjFull);
  const toTarget = flood(targetOld, reverseAdjFull);
  const oldToComp = new Int32Array(totalNodes).fill(-1);
  const compToOld: number[] = [];
  for (let old = 0; old < totalNodes; old++) {
    if (fromStart[old] && toTarget[old]) { oldToComp[old] = compToOld.length; compToOld.push(old); }
  }
  const n = compToOld.length;
  const startComp = oldToComp[startOld];
  const targetComp = oldToComp[targetOld];
  if (startComp < 0 || targetComp < 0) return emptyStructure(startOld, targetOld);
  const compactEdges: CompactEdge[] = [];
  const edgeOldIndex: number[] = [];
  for (let ei = 0; ei < totalEdges; ei++) {
    const edge = network.edges[ei];
    if (edge.from < 0 || edge.to < 0 || edge.from >= totalNodes || edge.to >= totalNodes) continue;
    const from = oldToComp[edge.from]; const to = oldToComp[edge.to];
    if (from < 0 || to < 0 || from === to) continue;
    if (edge.kind === 'jump') compactEdges.push({ from, to, kind: edge.kind, ...(edge.jump ? { jump: edge.jump } : {}) });
    else compactEdges.push({ from, to, kind: edge.kind });
    edgeOldIndex.push(ei);
  }
  const adj: number[][] = Array.from({ length: n }, () => []);
  const pred: number[][] = Array.from({ length: n }, () => []);
  for (const edge of compactEdges) { adj[edge.from].push(edge.to); pred[edge.to].push(edge.from); }
  const forwardDom = computeDominators(n, adj, pred, startComp);
  const reverseDom = computeDominators(n, pred, adj, targetComp);
  if (forwardDom.rpoIndex[startComp] < 0 || reverseDom.rpoIndex[targetComp] < 0) return emptyStructure(startOld, targetOld);
  const spineComp: number[] = [];
  let cursor = targetComp;
  const guard = new Set<number>();
  while (!guard.has(cursor)) {
    guard.add(cursor);
    spineComp.push(cursor);
    if (cursor === startComp) break;
    const parent = forwardDom.idom[cursor];
    if (parent < 0 || parent === cursor) break;
    cursor = parent;
  }
  spineComp.reverse();
  if (spineComp[0] !== startComp || spineComp[spineComp.length - 1] !== targetComp) return emptyStructure(startOld, targetOld);
  // 双向校验：后支配链应与支配链给出同一组全路径必经点。
  const postSpine: number[] = [];
  cursor = startComp; guard.clear();
  while (!guard.has(cursor)) {
    guard.add(cursor); postSpine.push(cursor);
    if (cursor === targetComp) break;
    const parent = reverseDom.idom[cursor];
    if (parent < 0 || parent === cursor) break;
    cursor = parent;
  }
  if (postSpine.length !== spineComp.length || postSpine.some((v, i) => v !== spineComp[i])) {
    // 两条链理论上一致；若某端因异常缺失则仍以支配链为界，显式保留后支配结果供调试。
    if (postSpine[postSpine.length - 1] !== targetComp) return emptyStructure(startOld, targetOld);
  }
  const spineIndex = new Int32Array(n).fill(-1);
  for (let i = 0; i < spineComp.length; i++) spineIndex[spineComp[i]] = i;
  const deepest = new Int32Array(n).fill(-1);
  for (let i = 0; i < spineComp.length; i++) deepest[spineComp[i]] = i;
  const deepestOf = (v: number): number => {
    if (deepest[v] >= 0) return deepest[v];
    const path: number[] = [];
    let x = v;
    let value = -1;
    for (let step = 0; step <= n; step++) {
      if (deepest[x] >= 0) { value = deepest[x]; break; }
      path.push(x);
      const parent = forwardDom.idom[x];
      if (parent < 0 || parent === x) break;
      x = parent;
    }
    if (value < 0) value = 0;
    for (const node of path) deepest[node] = value;
    return value;
  };
  for (let v = 0; v < n; v++) deepestOf(v);
  const analyzeRange = (i0: number, i1: number): LocalStage => {
    const entry = spineComp[i0]; const exit = spineComp[i1];
    const internal: number[] = [];
    const internalSet = new Uint8Array(n);
    for (let v = 0; v < n; v++) {
      if (v === entry || v === exit) continue;
      if (deepest[v] >= i0 && deepest[v] < i1) { internalSet[v] = 1; internal.push(v); }
    }
    const internalEdges: number[] = [];
    const entryEdges: number[] = [];
    const exitEdges: number[] = [];
    const directEdges: number[] = [];
    for (let ei = 0; ei < compactEdges.length; ei++) {
      const e = compactEdges[ei];
      const fromIn = internalSet[e.from] === 1; const toIn = internalSet[e.to] === 1;
      if (fromIn && toIn) internalEdges.push(ei);
      else if (e.from === entry && toIn) entryEdges.push(ei);
      else if (fromIn && e.to === exit) exitEdges.push(ei);
      else if (e.from === entry && e.to === exit) directEdges.push(ei);
    }
    if (internal.length === 0) {
      const branches: LocalBranch[] = directEdges.map(ei => ({
        kind: directEdges.length > 1 ? 'parallel' : 'corridor', nodes: [entry, exit], edgeIndices: [ei], backboneEdgeIndices: [ei], entryCount: 1, exitCount: 1,
      }));
      return { branches, nontrivial: branches.length > 1 };
    }
    // 保留能从本段入口进入且能从内部抵达本段出口的节点；入口往返的环/旁路不计作有效分支。
    const outgoingInternal = new Map<number, number[]>();
    const incomingInternal = new Map<number, number[]>();
    for (const ei of internalEdges) {
      const e = compactEdges[ei];
      const out = outgoingInternal.get(e.from) ?? []; out.push(e.to); outgoingInternal.set(e.from, out);
      const inc = incomingInternal.get(e.to) ?? []; inc.push(e.from); incomingInternal.set(e.to, inc);
    }
    const insideFromEntry = new Set<number>();
    const forwardQueue: number[] = [];
    for (const ei of entryEdges) {
      const to = compactEdges[ei].to;
      if (!insideFromEntry.has(to)) { insideFromEntry.add(to); forwardQueue.push(to); }
    }
    for (let head = 0; head < forwardQueue.length; head++) {
      for (const to of outgoingInternal.get(forwardQueue[head]) ?? []) {
        if (!insideFromEntry.has(to)) { insideFromEntry.add(to); forwardQueue.push(to); }
      }
    }
    const insideToExit = new Set<number>();
    const backwardQueue: number[] = [];
    for (const ei of exitEdges) {
      const from = compactEdges[ei].from;
      if (!insideToExit.has(from)) { insideToExit.add(from); backwardQueue.push(from); }
    }
    for (let head = 0; head < backwardQueue.length; head++) {
      for (const from of incomingInternal.get(backwardQueue[head]) ?? []) {
        if (!insideToExit.has(from)) { insideToExit.add(from); backwardQueue.push(from); }
      }
    }
    for (const list of [internal, internalEdges, entryEdges, exitEdges]) {
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];
        if (typeof item === 'number' && list === internal) {
          if (!insideFromEntry.has(item) || !insideToExit.has(item)) { list[i] = list[list.length - 1]; list.pop(); }
        } else {
          const e = compactEdges[item as number];
          const ok = list === internalEdges
            ? insideFromEntry.has(e.from) && insideToExit.has(e.to)
            : list === entryEdges ? insideFromEntry.has(e.to) : insideToExit.has(e.from);
          if (!ok) { list[i] = list[list.length - 1]; list.pop(); }
        }
      }
    }
    if (internal.length === 0) {
      const branches: LocalBranch[] = directEdges.map(ei => ({
        kind: directEdges.length > 1 ? 'parallel' : 'corridor', nodes: [entry, exit], edgeIndices: [ei], backboneEdgeIndices: [ei], entryCount: 1, exitCount: 1,
      }));
      return { branches, nontrivial: branches.length > 1 };
    }
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r) as number;
      let cur = x;
      while (parent.get(cur) !== r) { const next = parent.get(cur) as number; parent.set(cur, r); cur = next; }
      return r;
    };
    for (const v of internal) parent.set(v, v);
    for (const ei of internalEdges) {
      const e = compactEdges[ei];
      const a = find(e.from); const b = find(e.to);
      if (a !== b) parent.set(b, a);
    }
    const groups = new Map<number, { nodes: number[]; edges: number[] }>();
    for (const v of internal) {
      const root = find(v);
      const group = groups.get(root) ?? { nodes: [], edges: [] };
      group.nodes.push(v); groups.set(root, group);
    }
    for (const ei of internalEdges) {
      const e = compactEdges[ei];
      const group = groups.get(find(e.from));
      if (group) group.edges.push(ei);
    }
    const branchEntries = new Map<number, number[]>();
    const branchExits = new Map<number, number[]>();
    for (const ei of entryEdges) {
      const to = compactEdges[ei].to; const root = find(to);
      const list = branchEntries.get(root) ?? []; list.push(ei); branchEntries.set(root, list);
    }
    for (const ei of exitEdges) {
      const from = compactEdges[ei].from; const root = find(from);
      const list = branchExits.get(root) ?? []; list.push(ei); branchExits.set(root, list);
    }
    let branches: LocalBranch[] = [];
    if (groups.size === 1) {
      const group = groups.values().next().value as { nodes: number[]; edges: number[] };
      const cyclic = group.edges.length >= group.nodes.length;
      if (cyclic || entryEdges.length > 1 || exitEdges.length > 1) {
        const split = splitCyclicComponent(compactEdges, group.nodes, group.edges, entryEdges, exitEdges);
        if (split) branches = split;
      }
    }
    if (branches.length === 0) {
      for (const [root, group] of groups) {
        const inEdges = branchEntries.get(root) ?? [];
        const outEdges = branchExits.get(root) ?? [];
        const edgeIndices = [...group.edges, ...inEdges, ...outEdges];
        const parallel = groups.size > 1;
        branches.push({
          kind: parallel ? 'parallel' : 'corridor', nodes: group.nodes, edgeIndices,
          backboneEdgeIndices: simpleBackbonePath(entry, exit, edgeIndices, compactEdges),
          entryCount: inEdges.length, exitCount: outEdges.length,
        });
      }
    }
    // 环区归属允许交叉边端点落在邻枝；分支节点集补齐为其内部边端点的闭包，计数与过滤才自洽。
    branches = branches.map((branch) => {
      const isDirect = branch.nodes.length === 2 && branch.nodes[0] === entry && branch.nodes[1] === exit;
      if (isDirect) return branch;
      const nodes = new Set<number>(branch.nodes);
      for (const ei of branch.edgeIndices) {
        const e = compactEdges[ei];
        if (e.from !== entry && e.from !== exit) nodes.add(e.from);
        if (e.to !== entry && e.to !== exit) nodes.add(e.to);
      }
      return nodes.size === branch.nodes.length ? branch : { ...branch, nodes: Array.from(nodes) };
    });
    for (const ei of directEdges) {
      branches.push({
        kind: groups.size > 0 || directEdges.length > 1 ? 'parallel' : 'corridor',
        nodes: [entry, exit], edgeIndices: [ei], backboneEdgeIndices: [ei], entryCount: 1, exitCount: 1,
      });
    }
    const nontrivial = branches.length > 1 || branches.some(b => b.kind === 'parallel' || b.entryCount > 1 || b.exitCount > 1);
    return { branches, nontrivial };
  };
  const boundaries = new Set<number>([0, spineComp.length - 1]);
  for (let i = 0; i + 1 < spineComp.length; i++) {
    const info = analyzeRange(i, i + 1);
    if (info.nontrivial) { boundaries.add(i); boundaries.add(i + 1); }
  }
  const sortedBounds = Array.from(boundaries).sort((a, b) => a - b);
  const edgeStage = new Int32Array(compactEdges.length).fill(-1);
  const edgeBranch = new Int32Array(compactEdges.length).fill(-1);
  const edgeBackbone = new Uint8Array(compactEdges.length);
  const stages: ZeRouteStructureStage[] = [];
  let nextBranchId = 0;
  for (let si = 0; si + 1 < sortedBounds.length; si++) {
    const i0 = sortedBounds[si]; const i1 = sortedBounds[si + 1];
    const info = analyzeRange(i0, i1);
    const stageBranches: ZeRouteStructureBranch[] = [];
    for (const local of info.branches) {
      const branchId = nextBranchId++;
      for (const ei of local.edgeIndices) { edgeStage[ei] = stages.length; edgeBranch[ei] = branchId; }
      for (const ei of local.backboneEdgeIndices ?? []) {
        if (edgeBranch[ei] === branchId) edgeBackbone[ei] = 1;
      }
      stageBranches.push({
        id: branchId, stageIndex: stages.length, kind: local.kind,
        entryCount: local.entryCount, exitCount: local.exitCount,
        nodeCount: local.nodes.length, nodes: local.nodes.map(v => compToOld[v]), edgeCount: local.edgeIndices.length,
      });
    }
    stages.push({
      index: stages.length, from: compToOld[spineComp[i0]], to: compToOld[spineComp[i1]],
      parallel: stageBranches.length > 1,
      branches: stageBranches,
    });
  }
  const structureEdges: ZeRouteStructureEdge[] = compactEdges.map((edge, ei) => {
    const base: ZeReachableEdge = edge.kind === 'jump'
      ? { from: compToOld[edge.from], to: compToOld[edge.to], kind: edge.kind, ...(edge.jump ? { jump: edge.jump } : {}) }
      : { from: compToOld[edge.from], to: compToOld[edge.to], kind: edge.kind };
    return { ...base, stage: edgeStage[ei], branch: edgeBranch[ei] };
  });
  const backbones: ZeRouteStructureEdge[] = [];
  for (let ei = 0; ei < structureEdges.length; ei++) {
    if (edgeBackbone[ei] && structureEdges[ei].stage >= 0) backbones.push(structureEdges[ei]);
  }
  return {
    reachable: true, startNode: startOld, targetNode: targetOld,
    nodes: compToOld.slice(), edges: structureEdges, backbones, stages,
    spine: spineComp.map(v => compToOld[v]),
  };
}
