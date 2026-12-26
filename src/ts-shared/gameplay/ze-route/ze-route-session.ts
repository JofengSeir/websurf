import { ZeAnchorTracker, collectZeHumanTargets, scanZeWorld } from './ze-route.js';
import { startZeReachability, findZeReachableGoalNode } from './ze-route-reachability.js';
import type { ZeReachableNetwork, ZeReachabilityJob, ZeReachabilityProgress } from './ze-route-reachability.js';
import { buildZeRouteStructure } from './ze-route-structure.js';
import type { ZeRouteStructure } from './ze-route-structure.js';
import type {
  ZePathSearchOptions, ZeRouteAnchor, ZeRouteEntity, ZeRoutePlayer, ZeTraceRuntime,
} from './ze-route-types.js';

export interface ZeRouteGameplayView {
  readonly system: {
    readonly entList: { readonly entities: readonly ZeRouteEntity[] };
    getPlayer?: () => { readonly index: number } | null;
  } | null;
  readonly playerTeam: number;
  readonly playerAlive: boolean;
}

export interface ZeRoutePhysView {
  debug_line_trace(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): ArrayLike<number>;
  debug_trace?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): ArrayLike<number>;
  debug_position_probe?(x: number, y: number, z: number): ArrayLike<number>;
}

export interface ZeRouteSessionHost {
  getGameplay(): ZeRouteGameplayView | null;
  getPhys(): ZeRoutePhysView | null;
  getMapName(): string;
  getPlayerState(): { posX?: number; posY?: number; posZ?: number } | null;
  getPlayerEntityIndex?(): number | null;
  /** 当前运行时跳跃物理（跳高 apex/重力/地速上限）；省略时用 Source 默认值。 */
  getJumpPhysics?(): { apexHu: number; gravity: number; maxHorizontalSpeed: number } | null;
}

const SCAN_INTERVAL_MS = 500;
const TARGET_BUCKET_HU = 32;
const TARGET_SEPARATION_HU = 180;
const COLLISION_STABLE_MS = 350;
const COLLISION_MAX_STALE_MS = 1500;
const REACH_FRAME_BUDGET_MS = 4;
const DEFAULT_JUMP_PHYSICS = { apexHu: 52.5625, gravity: 800, maxHorizontalSpeed: 250 };
const LARGE_DROP_HU = 4096;
function quantize(pos: readonly number[], step: number): string {
  return `${Math.round(pos[0] / step)},${Math.round(pos[1] / 8)},${Math.round(pos[2] / step)}`;
}

function meaningfulSeparation(start: ZeRouteAnchor, target: ZeRouteAnchor): boolean {
  const dx = start.pos[0] - target.pos[0];
  const dz = start.pos[2] - target.pos[2];
  const dy = start.pos[1] - target.pos[1];
  return Math.hypot(dx, dz) > TARGET_SEPARATION_HU || Math.abs(dy) > 160;
}

function readLocalPlayer(gameplay: ZeRouteGameplayView, host: ZeRouteSessionHost): ZeRoutePlayer | null {
  let st: { posX?: number; posY?: number; posZ?: number } | null;
  try { st = host.getPlayerState(); } catch { return null; }
  const x = Number(st?.posX); const y = Number(st?.posY); const z = Number(st?.posZ);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  let entityIndex: number | undefined;
  try {
    const index = host.getPlayerEntityIndex?.();
    if (index !== undefined && index !== null && Number.isFinite(index)) entityIndex = index;
    else {
      const player = gameplay.system?.getPlayer?.();
      if (player && Number.isFinite(player.index)) entityIndex = player.index;
    }
  } catch { /* 测试替身可以没有 getPlayer */ }
  return { pos: [x, y, z], team: gameplay.playerTeam, alive: gameplay.playerAlive, entityIndex };
}

function readTrace(host: ZeRouteSessionHost): ZeTraceRuntime | null {
  const phys = host.getPhys();
  if (!phys || typeof phys.debug_line_trace !== 'function') return null;
  const line = (sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): ArrayLike<number> =>
    phys.debug_line_trace(sx, sy, sz, ex, ey, ez);
  const probe = typeof phys.debug_position_probe === 'function'
    ? (x: number, y: number, z: number): ArrayLike<number> => phys.debug_position_probe!(x, y, z)
    : undefined;
  return { line, ...(probe ? { probe } : {}) };
}

function readNavOptions(host: ZeRouteSessionHost): ZePathSearchOptions {
  let params: { apexHu: number; gravity: number; maxHorizontalSpeed: number } | null = null;
  try { params = host.getJumpPhysics?.() ?? null; } catch { params = null; }
  const apex = params && Number.isFinite(params.apexHu) && params.apexHu > 0 ? params.apexHu : DEFAULT_JUMP_PHYSICS.apexHu;
  const gravity = params && Number.isFinite(params.gravity) && params.gravity > 0 ? params.gravity : DEFAULT_JUMP_PHYSICS.gravity;
  const speed = params && Number.isFinite(params.maxHorizontalSpeed) && params.maxHorizontalSpeed > 0 ? params.maxHorizontalSpeed : DEFAULT_JUMP_PHYSICS.maxHorizontalSpeed;
  const jumpSpeed = Math.sqrt(2 * gravity * apex);
  const maxJumpDistance = speed > 0 ? (speed * 2 * jumpSpeed) / gravity : 0;
  return { jumpUp: Math.max(0, apex - 2), maxJumpDistance, jumpApex: apex, jumpGravity: gravity, maxDrop: LARGE_DROP_HU };
}

function networkRadiusFor(start: readonly number[], goal: readonly number[]): number {
  const distance = Math.hypot(goal[0] - start[0], goal[2] - start[2]);
  return Math.ceil(Math.max(3072, distance + 1200) / 1024) * 1024;
}


/** 按宿主时钟分片求解。换图或回合切换后不再保留旧世界的查询与任务。 */
export function createZeRouteSession(host: ZeRouteSessionHost, startSearch = startZeReachability) {
  const tracker = new ZeAnchorTracker();
  let disposed = false;
  let visible = false;
  let currentWorld: ReturnType<typeof scanZeWorld> | null = null;
  let tAnchor: ZeRouteAnchor | null = null;
  let goals: ZeRouteAnchor[] = [];
  let primaryGoal: ZeRouteAnchor | null = null;
  let lastRevisionSeen = '';
  let revisionChangedAt = 0;
  let staleSince = 0;
  let builtKey = '';
  let builtRevision = '';
  let activeKey = '';
  let activeRevision = '';
  let reachJob: ZeReachabilityJob | null = null;
  let buildProgress: ZeReachabilityProgress | null = null;
  let reachNetwork: ZeReachableNetwork | null = null;
  let routeStructure: ZeRouteStructure | null = null;
  let structureNetwork: ZeReachableNetwork | null = null;
  let structureTargetNode = -1;
  let pendingStructureBuild = false;
  let lastStructureBuildMs = 0;
  let computeError = false;
  let lastTrace: ZeTraceRuntime | null = null;
  let lastNavOptions: ZePathSearchOptions | null = null;
  let goalCheckNetwork: ZeReachableNetwork | null = null;
  let goalCheckPosKey = '';
  let goalNode = -1;
  let goalReachable = false;

  const cancelReachJob = (): void => {
    if (reachJob) { reachJob.cancel(); reachJob = null; }
    activeKey = ''; activeRevision = ''; buildProgress = null;
  };

  const buildRouteStructureNow = (): boolean => {
    const buildStart = performance.now();
    refreshGoalState();
    if (!reachNetwork || !primaryGoal || goalNode < 0) {
      routeStructure = null; structureNetwork = reachNetwork; structureTargetNode = -1;
      lastStructureBuildMs = performance.now() - buildStart;
      return false;
    }
    const targetNode = goalNode;
    if (routeStructure?.reachable && structureNetwork === reachNetwork && structureTargetNode === targetNode) { lastStructureBuildMs = performance.now() - buildStart; return false; }
    structureNetwork = reachNetwork; structureTargetNode = targetNode;
    try {
      routeStructure = buildZeRouteStructure({ network: reachNetwork, target: primaryGoal.pos, targetNode });
    } catch {
      routeStructure = null;
    }
    lastStructureBuildMs = performance.now() - buildStart;
    return true;
  };

  const resetRouteStructure = (): void => {
    routeStructure = null; structureNetwork = null; structureTargetNode = -1;
    pendingStructureBuild = false;
  };

  const commitReachResult = (result: ZeReachableNetwork, doneKey: string, doneRevision: string): void => {
    if (structureNetwork && structureNetwork !== result) {
      routeStructure = null; structureNetwork = null; structureTargetNode = -1;
      pendingStructureBuild = false;
    }
    reachNetwork = result; builtKey = doneKey; builtRevision = doneRevision;
    staleSince = 0; pendingStructureBuild = true;
  };

  const refreshGoalState = (): void => {
    if (!reachNetwork || !primaryGoal || !lastTrace || !lastNavOptions) {
      goalCheckNetwork = null; goalCheckPosKey = ''; goalNode = -1; goalReachable = false;
      return;
    }
    const posKey = primaryGoal.pos.join(',');
    if (goalCheckNetwork === reachNetwork && goalCheckPosKey === posKey) return;
    goalCheckNetwork = reachNetwork; goalCheckPosKey = posKey;
    goalNode = findZeReachableGoalNode(reachNetwork, primaryGoal.pos, lastTrace, lastNavOptions);
    goalReachable = goalNode >= 0;
  };

  const hideAll = (): void => {
    visible = false; tAnchor = null; goals = []; primaryGoal = null; currentWorld = null;
    lastRevisionSeen = ''; revisionChangedAt = 0; staleSince = 0; builtKey = ''; builtRevision = ''; computeError = false;
    cancelReachJob();
    reachNetwork = null; resetRouteStructure();
    lastTrace = null; lastNavOptions = null; lastStructureBuildMs = 0;
    refreshGoalState();
  };

  const scan = (now: number): void => {
    if (disposed) return;
    const gameplay = host.getGameplay();
    const entities = gameplay?.system?.entList.entities;
    if (!gameplay || !entities || entities.length === 0) { hideAll(); return; }
    const world = scanZeWorld(entities, host.getMapName());
    const local = readLocalPlayer(gameplay, host);
    const scanResult = tracker.update(entities, local, host.getMapName(), world);
    if (!world.isZe || !scanResult.isZe || !scanResult.tAnchor) { hideAll(); return; }
    visible = true; currentWorld = world; tAnchor = scanResult.tAnchor;
    goals = [];
    const seen = new Set<string>();
    const addGoal = (anchor: ZeRouteAnchor): void => {
      if (!meaningfulSeparation(tAnchor as ZeRouteAnchor, anchor)) return;
      const k = `${anchor.kind}|${quantize(anchor.pos, TARGET_BUCKET_HU)}`;
      if (seen.has(k)) return;
      seen.add(k); goals.push(anchor);
    };
    for (const human of collectZeHumanTargets(entities, local)) addGoal(human);
    if (goals.length === 0) for (const ct of scanResult.ctAnchors) addGoal(ct);
    primaryGoal = goals[0] ?? null;
    if (world.revision !== lastRevisionSeen) { lastRevisionSeen = world.revision; revisionChangedAt = now; }
    if (builtRevision && world.revision === builtRevision) staleSince = 0;
    else if (builtRevision && staleSince === 0) staleSince = now;
    const trace = readTrace(host);
    lastTrace = trace;
    if (!primaryGoal || !trace) {
      cancelReachJob(); reachNetwork = null; builtKey = ''; builtRevision = ''; resetRouteStructure(); return;
    }
    const navOptions = readNavOptions(host);
    lastNavOptions = navOptions;
    refreshGoalState();
    if (reachNetwork) {
      if (structureNetwork !== reachNetwork || structureTargetNode !== goalNode || (goalNode >= 0 && !routeStructure?.reachable)) pendingStructureBuild = true;
    }
    const radius = networkRadiusFor(tAnchor.pos, primaryGoal.pos);
    const portalKey = world.portals.map(p => [
      p.triggerIndex, p.enabled ? 1 : 0, p.allowT ? 1 : 0, p.special ? 1 : 0,
      p.destinationPos ? p.destinationPos.join(',') : '-',
      p.entryBoxes.map(b => `${b.mins.join(',')}:${b.maxs.join(',')}`).join('/'),
    ].join(':')).join('|');
    const key = `${world.mapName}|${tAnchor.kind}|${quantize(tAnchor.pos, TARGET_BUCKET_HU)}|${radius}|${portalKey}|${navOptions.jumpApex}:${navOptions.jumpGravity}:${navOptions.jumpUp}:${navOptions.maxJumpDistance}`;
    const updated = world.revision === builtRevision;
    if (key === builtKey && reachNetwork && updated) { return; }
    if (key === activeKey && reachJob) { return; }
    if (key === builtKey && reachNetwork && !updated && now - revisionChangedAt < COLLISION_STABLE_MS
        && (staleSince === 0 || now - staleSince < COLLISION_MAX_STALE_MS)) {
      // 动态碰撞物仍在动时保留上一份可达网，不取消/不重建；等碰撞稳定 350ms 后再刷新。
      return;
    }
    const refresh = key === builtKey && !!reachNetwork;
    cancelReachJob();
    if (!refresh) { reachNetwork = null; staleSince = 0; resetRouteStructure(); }
    builtKey = ''; builtRevision = '';
    computeError = false;
    reachJob = startSearch({ start: tAnchor.pos, goal: primaryGoal.pos, trace, world, navOptions, radius });
    activeKey = key; activeRevision = world.revision;
  };

  const advance = (): void => {
    if (disposed || !visible) return;
    let finishedJobThisFrame = false;
    if (reachJob) {
      const finished = reachJob.step(REACH_FRAME_BUDGET_MS);
      buildProgress = reachJob.progress;
      if (finished) {
        const result = reachJob.result();
        const doneKey = activeKey;
        const doneRevision = activeRevision;
        reachJob = null; buildProgress = null; activeKey = ''; activeRevision = '';
        finishedJobThisFrame = true;
        if (result) commitReachResult(result, doneKey, doneRevision);
        else { reachNetwork = null; builtKey = ''; builtRevision = ''; staleSince = 0; computeError = true; resetRouteStructure(); }
      }
    }
    if (!finishedJobThisFrame && !reachJob && pendingStructureBuild) {
      pendingStructureBuild = false;
      buildRouteStructureNow();
    }
  };

  let nextScan = -Infinity;
  const snapshot = () => ({
    visible, tAnchor, primaryGoal, reachNetwork, routeStructure,
    buildProgress, searching: !!reachJob, computeError, hasTrace: !!lastTrace,
    goalReachable, lastStructureBuildMs, revision: currentWorld?.revision ?? '',
  });
  let view = snapshot();
  const reset = () => {
    tracker.reset();
    hideAll();
    nextScan = -Infinity;
    view = snapshot();
  };
  return {
    step(now: number) {
      if (disposed) return view;
      const due = now >= nextScan;
      if (due) {
        nextScan = now + SCAN_INTERVAL_MS;
        scan(now);
      }
      if (due || reachJob || pendingStructureBuild) {
        advance();
        refreshGoalState();
        view = snapshot();
      }
      return view;
    },
    reset,
    dispose() {
      disposed = true;
      reset();
    },
  };
}

export type ZeRouteSnapshot = Readonly<ReturnType<ReturnType<typeof createZeRouteSession>['step']>>;
