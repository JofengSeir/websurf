/** ZE 可达路径图层（仅 debug 按需挂载）：从 T 起点沿真实可通行边洪泛并显示全部可达网络。 */

import * as THREE from 'three';
import { ZeAnchorTracker, collectZeHumanTargets, scanZeWorld } from '../../ts-shared/gameplay/ze-route/ze-route.js';
import { startZeReachability, findZeReachableGoalNode } from '../../ts-shared/gameplay/ze-route/ze-route-reachability.js';
import type { ZeReachableNetwork, ZeReachabilityJob, ZeReachabilityProgress } from '../../ts-shared/gameplay/ze-route/ze-route-reachability.js';
import { buildZeRouteStructure } from '../../ts-shared/gameplay/ze-route/ze-route-structure.js';
import type { ZeRouteStructure } from '../../ts-shared/gameplay/ze-route/ze-route-structure.js';
import type {
  ZePathSearchOptions, ZeRouteAnchor, ZeRouteEntity, ZeRoutePlayer, ZeTraceRuntime,
} from '../../ts-shared/gameplay/ze-route/ze-route-types.js';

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

export interface ZeRouteOverlayHost {
  getGameplay(): ZeRouteGameplayView | null;
  getPhys(): ZeRoutePhysView | null;
  getSceneRoot(): THREE.Object3D | null;
  getMapName(): string;
  getPlayerState(): { posX?: number; posY?: number; posZ?: number } | null;
  getPlayerEntityIndex?(): number | null;
  /** 当前运行时跳跃物理（跳高 apex/重力/地速上限）；省略时用 Source 默认值。 */
  getJumpPhysics?(): { apexHu: number; gravity: number; maxHorizontalSpeed: number } | null;
}

export interface ZeRouteOverlayHandle {
  dispose(): void;
}

const SCAN_INTERVAL_MS = 500;
const TARGET_BUCKET_HU = 32;
const TARGET_SEPARATION_HU = 180;
const COLLISION_STABLE_MS = 350;
const COLLISION_MAX_STALE_MS = 1500;
const REACH_FRAME_BUDGET_MS = 4;
const COLLAPSE_KEY = 'vbsp:zeRouteGuide:collapsed';
const PORTAL_LINK_COLOR = 0xb58cff;
const BRANCH_PALETTE = [0xff8a1c, 0x57c7ff, 0xff6ad5, 0x70e36b, 0xffd166, 0x9c8cff] as const;
const START_COLOR = 0xff8a1c;
const TARGET_COLOR = 0x3fe5ff;
const DEFAULT_JUMP_PHYSICS = { apexHu: 52.5625, gravity: 800, maxHorizontalSpeed: 250 };
const LARGE_DROP_HU = 4096;

function branchColor(index: number): number {
  if (index >= 0 && index < BRANCH_PALETTE.length) return BRANCH_PALETTE[index];
  const color = new THREE.Color();
  color.setHSL(((index * 0.61803398875) % 1), 0.78, 0.58);
  return color.getHex();
}

const HUD_CSS = [
  '.ze-route-hud{position:fixed;top:60px;right:16px;z-index:9;width:272px;font:12px/1.45 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;color:#eef4fa;pointer-events:none;user-select:none}',
  '.ze-route-hud[hidden]{display:none}',
  '.ze-route-hud.ze-route-hud-debug{top:272px}',
  '.ze-route-hud .zrh-card{pointer-events:auto;background:linear-gradient(155deg,rgba(16,22,30,.94),rgba(10,15,22,.86));border:1px solid rgba(255,150,54,.45);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.06);overflow:hidden;backdrop-filter:blur(8px)}',
  '.ze-route-hud .zrh-head{display:flex;align-items:center;gap:7px;padding:8px 10px 7px 11px;background:linear-gradient(90deg,rgba(255,137,28,.16),rgba(255,137,28,0) 64%)}',
  '.ze-route-hud .zrh-dot{width:7px;height:7px;border-radius:50%;background:#35e0c2;box-shadow:0 0 10px #35e0c2;flex:none}',
  '.ze-route-hud .zrh-title{font-weight:700;letter-spacing:.03em;font-size:12.5px;white-space:nowrap}',
  '.ze-route-hud .zrh-toggle{margin-left:auto;appearance:none;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#dbe6f2;border-radius:6px;padding:2px 8px;font:inherit;font-size:11px;cursor:pointer;pointer-events:auto}',
  '.ze-route-hud .zrh-detail{padding:2px 11px 9px}',
  '.ze-route-hud.collapsed .zrh-detail{display:none}',
  '.ze-route-hud .zrh-row{display:flex;align-items:baseline;gap:8px;margin-top:4px;min-width:0}',
  '.ze-route-hud .zrh-k{flex:none;color:#8fa1b5;font-size:11px;letter-spacing:.04em}',
  '.ze-route-hud .zrh-v{flex:1;min-width:0;text-align:right;font-weight:600;color:#fff3e2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.ze-route-hud .zrh-status{margin-top:8px;padding:5px 8px;border-radius:7px;background:rgba(53,224,194,.07);color:#a9f6d9;font-size:11px;line-height:1.4;overflow-wrap:anywhere;white-space:pre-line}',
  '.ze-route-hud .zrh-status[data-tone="error"]{color:#ffc2a6;background:rgba(255,112,74,.12)}',
  '.ze-route-hud .zrh-status[data-tone="none"]{color:#9fb0c2;background:rgba(255,255,255,.055)}',
  '@media (max-width:720px){.ze-route-hud{right:8px;top:52px;width:236px}}',
].join('');

interface MarkerSet {
  group: THREE.Group;
  ring: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  gem: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  stem: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
}

function readCollapsed(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
}

function saveCollapsed(collapsed: boolean): void {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
}

function cleanNumber(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function quantize(pos: readonly number[], step: number): string {
  return `${Math.round(pos[0] / step)},${Math.round(pos[1] / 8)},${Math.round(pos[2] / step)}`;
}

function meaningfulSeparation(start: ZeRouteAnchor, target: ZeRouteAnchor): boolean {
  const dx = start.pos[0] - target.pos[0];
  const dz = start.pos[2] - target.pos[2];
  const dy = start.pos[1] - target.pos[1];
  return Math.hypot(dx, dz) > TARGET_SEPARATION_HU || Math.abs(dy) > 160;
}

function readLocalPlayer(gameplay: ZeRouteGameplayView, host: ZeRouteOverlayHost): ZeRoutePlayer | null {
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

function readTrace(host: ZeRouteOverlayHost): ZeTraceRuntime | null {
  const phys = host.getPhys();
  if (!phys || typeof phys.debug_line_trace !== 'function') return null;
  const line = (sx: number, sy: number, sz: number, ex: number, ey: number, ez: number): ArrayLike<number> =>
    phys.debug_line_trace(sx, sy, sz, ex, ey, ez);
  const probe = typeof phys.debug_position_probe === 'function'
    ? (x: number, y: number, z: number): ArrayLike<number> => phys.debug_position_probe!(x, y, z)
    : undefined;
  return { line, ...(probe ? { probe } : {}) };
}

function readNavOptions(host: ZeRouteOverlayHost): ZePathSearchOptions {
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

function buildMarker(color: number, ringRadius: number): MarkerSet {
  const group = new THREE.Group();
  group.visible = false;
  const ringGeo = new THREE.TorusGeometry(ringRadius, 3, 8, 40);
  ringGeo.rotateX(Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest: true, depthWrite: false, toneMapped: false, fog: false, side: THREE.DoubleSide });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.renderOrder = 2101;
  const gemGeo = new THREE.OctahedronGeometry(9, 0);
  const gemMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
  const gem = new THREE.Mesh(gemGeo, gemMat);
  gem.renderOrder = 2103;
  const stemGeo = new THREE.BufferGeometry();
  stemGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 62, 0]), 3));
  const stemMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.55, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
  const stem = new THREE.Line(stemGeo, stemMat);
  stem.renderOrder = 2102;
  group.add(ring, stem, gem);
  return { group, ring, gem, stem };
}

function disposeMarker(marker: MarkerSet): void {
  marker.ring.geometry.dispose(); marker.ring.material.dispose();
  marker.gem.geometry.dispose(); marker.gem.material.dispose();
  marker.stem.geometry.dispose(); marker.stem.material.dispose();
  marker.group.removeFromParent();
}

/** 创建跟随 debug 地图生命周期的 ZE 可达路径图层；取消勾选/换图时执行 dispose。 */
export function createZeRouteOverlay(host: ZeRouteOverlayHost): ZeRouteOverlayHandle {
  const tracker = new ZeAnchorTracker();
  let disposed = false;
  let sceneRoot: THREE.Object3D | null = null;
  let group: THREE.Group | null = null;
  let startMarker: MarkerSet | null = null;
  let targetMarker: MarkerSet | null = null;
  let hud: HTMLDivElement | null = null;
  let startEl: HTMLElement | null = null;
  let goalEl: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  let toggleEl: HTMLButtonElement | null = null;
  let styleEl: HTMLStyleElement | null = null;
  let collapsed = readCollapsed();
  let visible = false;
  let lastHudKey = '';
  let timer = 0;
  let raf = 0;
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
  let pendingStructureRender = false;
  let lastStructureBuildMs = 0;
  let lastStructureRenderMs = 0;
  const zoneLines: Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>> = [];
  const backboneLines: Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>> = [];
  let networkPoints: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;
  const checkpointMeshes: Array<THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>> = [];
  const backboneArrows: Array<THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>> = [];
  let computeError = false;
  let lastTrace: ZeTraceRuntime | null = null;
  let lastNavOptions: ZePathSearchOptions | null = null;
  let goalCheckNetwork: ZeReachableNetwork | null = null;
  let goalCheckPosKey = '';
  let goalNode = -1;
  let goalReachable = false;

  const ensureHud = (): void => {
    if (hud || typeof document === 'undefined') return;
    styleEl = document.createElement('style');
    styleEl.id = 'zeRouteHudStyle';
    styleEl.textContent = HUD_CSS;
    document.head.appendChild(styleEl);
    hud = document.createElement('div');
    hud.id = 'zeRouteHud';
    hud.className = 'ze-route-hud';
    hud.hidden = true;
    const card = document.createElement('div'); card.className = 'zrh-card';
    const head = document.createElement('div'); head.className = 'zrh-head';
    const dot = document.createElement('span'); dot.className = 'zrh-dot';
    const title = document.createElement('span'); title.className = 'zrh-title'; title.textContent = 'ZE 可达路径';
    toggleEl = document.createElement('button');
    toggleEl.id = 'zeRouteToggle'; toggleEl.className = 'zrh-toggle'; toggleEl.type = 'button';
    toggleEl.setAttribute('aria-controls', 'zeRouteDetail');
    toggleEl.addEventListener('click', (event) => {
      event.preventDefault(); event.stopPropagation();
      collapsed = !collapsed; saveCollapsed(collapsed); syncCollapsed(); updateHud();
    });
    head.append(dot, title, toggleEl);
    const detail = document.createElement('div'); detail.id = 'zeRouteDetail'; detail.className = 'zrh-detail';
    const startRow = document.createElement('div'); startRow.className = 'zrh-row';
    const startK = document.createElement('span'); startK.className = 'zrh-k'; startK.textContent = 'T 起点';
    startEl = document.createElement('span'); startEl.id = 'zeRouteStart'; startEl.className = 'zrh-v'; startEl.textContent = '—';
    startRow.append(startK, startEl);
    const goalRow = document.createElement('div'); goalRow.className = 'zrh-row';
    const goalK = document.createElement('span'); goalK.className = 'zrh-k'; goalK.textContent = '目标';
    goalEl = document.createElement('span'); goalEl.id = 'zeRouteGoal'; goalEl.className = 'zrh-v'; goalEl.textContent = '—';
    goalRow.append(goalK, goalEl);
    statusEl = document.createElement('div'); statusEl.id = 'zeRouteStatus'; statusEl.className = 'zrh-status'; statusEl.dataset.tone = 'none'; statusEl.textContent = '等待地图数据…';
    statusEl.setAttribute('role', 'status'); statusEl.setAttribute('aria-live', 'polite'); statusEl.setAttribute('aria-atomic', 'true');
    detail.append(startRow, goalRow, statusEl);
    card.append(head, detail); hud.append(card); document.body.appendChild(hud);
    if (document.getElementById('topbar')) hud.classList.add('ze-route-hud-debug');
    syncCollapsed();
  };

  const syncCollapsed = (): void => {
    if (!hud || !toggleEl) return;
    hud.classList.toggle('collapsed', collapsed);
    toggleEl.textContent = collapsed ? '展开' : '收起';
    toggleEl.setAttribute('aria-label', collapsed ? '展开路线详情' : '收起路线详情');
    toggleEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  };

  const ensureGroup = (): void => {
    const root = host.getSceneRoot();
    if (root === sceneRoot) return;
    if (group?.parent) group.parent.remove(group);
    sceneRoot = root;
    if (!sceneRoot) return;
    if (!group) group = new THREE.Group();
    group.name = 'ze-route-reachability';
    group.renderOrder = 2000;
    sceneRoot.add(group);
    if (!startMarker) startMarker = buildMarker(START_COLOR, 27);
    if (!targetMarker) targetMarker = buildMarker(TARGET_COLOR, 33);
    if (startMarker && !startMarker.group.parent) group.add(startMarker.group);
    if (targetMarker && !targetMarker.group.parent) group.add(targetMarker.group);
  };

  const placeMarker = (marker: MarkerSet | null, pos: readonly number[] | null): void => {
    if (!marker) return;
    if (!pos || !pos.every(v => Number.isFinite(Number(v)))) { marker.group.visible = false; return; }
    marker.group.visible = true;
    marker.group.position.set(cleanNumber(Number(pos[0])), cleanNumber(Number(pos[1])) + 8, cleanNumber(Number(pos[2])));
  };

  const clearNetworkObjects = (): void => {
    for (const object of [...zoneLines, ...backboneLines, networkPoints] as Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null>) {
      if (!object) continue;
      object.removeFromParent();
      object.geometry.dispose();
      object.material.dispose();
    }
    zoneLines.length = 0; backboneLines.length = 0; networkPoints = null;
    for (const mesh of checkpointMeshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    checkpointMeshes.length = 0;
    for (const mesh of backboneArrows) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    backboneArrows.length = 0;
  };

  const cancelReachJob = (): void => {
    if (reachJob) { reachJob.cancel(); reachJob = null; }
    activeKey = ''; activeRevision = ''; buildProgress = null;
  };

  const structureJunctions = (): number[] => {
    if (!routeStructure?.reachable) return [];
    const ids = new Set<number>();
    for (const stage of routeStructure.stages) {
      if (!stage.parallel) continue;
      if (stage.from !== routeStructure.startNode && stage.from !== routeStructure.targetNode) ids.add(stage.from);
      if (stage.to !== routeStructure.startNode && stage.to !== routeStructure.targetNode) ids.add(stage.to);
    }
    return Array.from(ids).sort((a, b) => a - b);
  };

  const renderStructure = (): void => {
    const renderStart = performance.now();
    clearNetworkObjects();
    if (!group || !visible || !reachNetwork || !routeStructure?.reachable) { lastStructureRenderMs = performance.now() - renderStart; return; }
    const sourceNodes = reachNetwork.nodes;
    const buildGrouped = (
      edges: ZeRouteStructure['edges'], opacity: number, renderOrder: number,
      target: Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>>,
    ): void => {
      const buckets = new Map<number, number[]>();
      for (const edge of edges) {
        if (edge.stage < 0) continue;
        const a = sourceNodes[edge.from]; const b = sourceNodes[edge.to];
        if (!a || !b) continue;
        const key = edge.kind === 'portal' ? -1 : edge.branch;
        const positions = buckets.get(key) ?? [];
        positions.push(a[0], a[1] + 4, a[2], b[0], b[1] + 4, b[2]);
        buckets.set(key, positions);
      }
      for (const [key, positions] of buckets) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        const mat = new THREE.LineBasicMaterial({ color: key < 0 ? PORTAL_LINK_COLOR : branchColor(key), transparent: true, opacity, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
        const lines = new THREE.LineSegments(geo, mat);
        lines.renderOrder = renderOrder; lines.frustumCulled = false; group?.add(lines);
        target.push(lines);
      }
    };
    buildGrouped(routeStructure.edges, 0.08, 2097, zoneLines);
    buildGrouped(routeStructure.backbones, 0.98, 2099, backboneLines);
    const up = new THREE.Vector3(0, 1, 0);
    const direction = new THREE.Vector3();
    const arrowGroups = new Map<number, Array<{ position: THREE.Vector3; quaternion: THREE.Quaternion }>>();
    for (const edge of routeStructure.backbones) {
      if (edge.kind === 'portal') continue;
      const a = sourceNodes[edge.from]; const b = sourceNodes[edge.to];
      if (!a || !b) continue;
      direction.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      const length = direction.length();
      if (length < 24) continue;
      direction.divideScalar(length);
      const items = arrowGroups.get(edge.branch) ?? [];
      items.push({
        position: new THREE.Vector3((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 10, (a[2] + b[2]) / 2),
        quaternion: new THREE.Quaternion().setFromUnitVectors(up, direction),
      });
      arrowGroups.set(edge.branch, items);
    }
    const arrowScale = new THREE.Vector3(1, 1, 1);
    for (const [branchId, items] of arrowGroups) {
      const geo = new THREE.ConeGeometry(6.5, 15, 3);
      const mat = new THREE.MeshBasicMaterial({ color: branchColor(branchId), transparent: true, opacity: 0.9, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
      const arrows = new THREE.InstancedMesh(geo, mat, items.length);
      const matrix = new THREE.Matrix4();
      for (let i = 0; i < items.length; i++) {
        matrix.compose(items[i].position, items[i].quaternion, arrowScale);
        arrows.setMatrixAt(i, matrix);
      }
      arrows.instanceMatrix.needsUpdate = true;
      arrows.renderOrder = 2100; arrows.frustumCulled = false; group.add(arrows);
      backboneArrows.push(arrows);
    }
    const pointData: number[] = [];
    for (const id of routeStructure.nodes) {
      const node = sourceNodes[id];
      if (node) pointData.push(node[0], node[1] + 3.1, node[2]);
    }
    if (pointData.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pointData, 3));
      const mat = new THREE.PointsMaterial({ color: 0x69f0dc, size: 2.0, sizeAttenuation: true, transparent: true, opacity: 0.18, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
      networkPoints = new THREE.Points(geo, mat);
      networkPoints.renderOrder = 2096; networkPoints.frustumCulled = false; group.add(networkPoints);
    }
    for (const id of structureJunctions()) {
      const node = sourceNodes[id];
      if (!node) continue;
      const geo = new THREE.OctahedronGeometry(12, 0);
      const mat = new THREE.MeshBasicMaterial({ color: 0xffb347, transparent: true, opacity: 0.92, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(node[0], node[1] + 30, node[2]);
      mesh.renderOrder = 2102; mesh.frustumCulled = false; group.add(mesh);
      checkpointMeshes.push(mesh);
    }
    lastStructureRenderMs = performance.now() - renderStart;
  };

  const buildRouteStructureNow = (): boolean => {
    const buildStart = performance.now();
    refreshGoalState();
    if (!reachNetwork || !primaryGoal || goalNode < 0) {
      const hadObjects = !!(routeStructure || zoneLines.length > 0 || backboneLines.length > 0 || networkPoints || checkpointMeshes.length > 0);
      routeStructure = null; structureNetwork = reachNetwork; structureTargetNode = -1;
      if (hadObjects) clearNetworkObjects();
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
    pendingStructureBuild = false; pendingStructureRender = false;
    clearNetworkObjects();
  };

  const commitReachResult = (result: ZeReachableNetwork, doneKey: string, doneRevision: string): void => {
    if (structureNetwork && structureNetwork !== result) {
      routeStructure = null; structureNetwork = null; structureTargetNode = -1;
      pendingStructureBuild = false; pendingStructureRender = false;
      clearNetworkObjects();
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

  const updateHud = (): void => {
    if (!hud || !startEl || !goalEl || !statusEl) return;
    hud.hidden = !visible;
    if (!visible || !tAnchor) {
      lastHudKey = '';
      hud.dataset.state = 'hidden';
      for (const key of ['startKind', 'targetKind', 'reachable', 'navNetNodes', 'navNetEdges', 'navNetPortals', 'navNetOrigins', 'navNetComplete', 'routeStructureNodes', 'routeStructureEdges', 'routeStages', 'routeBranches', 'routeParallelStages', 'routeJunctions', 'routeSpine', 'routeBuildMs', 'routeRenderMs', 'worldRevision']) {
        delete hud.dataset[key];
      }
      return;
    }
    const goalLabel = primaryGoal?.label ?? '等待目标出现';
    refreshGoalState();
    const targetReachable = !!(primaryGoal && reachNetwork && goalReachable);
    const parallelStages = routeStructure?.stages.filter(stage => stage.parallel).length ?? 0;
    const branchCount = routeStructure?.stages.reduce((sum, stage) => sum + stage.branches.length, 0) ?? 0;
    const junctionCount = structureJunctions().length;
    let statusText = '';
    let tone = 'none';
    let state = 'none';
    if (!primaryGoal) {
      statusText = '等待进攻目标出现';
    } else if (!readTrace(host)) {
      statusText = '缺少碰撞探针，无法计算可达路径'; tone = 'error'; state = 'error';
    } else if (computeError) {
      statusText = '可达路径计算中断'; tone = 'error'; state = 'error';
    } else if (reachJob) {
      statusText = buildProgress
        ? `正在计算可达路径…\n${buildProgress.nodes} 格 / ${buildProgress.edges} 边`
        : '正在计算可达路径…';
      state = 'searching';
    } else if (reachNetwork) {
      if (routeStructure?.reachable) {
        const junctionText = junctionCount > 0 ? ` · ${junctionCount} 必经点` : '';
        statusText = `路线结构 · ${routeStructure.nodes.length} 格 / ${routeStructure.edges.length} 边\n${routeStructure.stages.length} 段 · ${branchCount} 分支 · ${parallelStages} 并行区${junctionText}\n${targetReachable ? '目标可达' : '目标尚未连通'}`;
      } else {
        statusText = `可达路径 · ${reachNetwork.nodes.length} 格 / ${reachNetwork.edges.length} 边\n${targetReachable ? '目标可达' : '目标尚未连通'}`;
      }
      state = targetReachable ? 'reachable' : 'partial';
    } else {
      statusText = '正在计算可达路径…';
      state = 'searching';
    }
    const netNodes = reachNetwork?.nodes.length ?? buildProgress?.nodes ?? 0;
    const netEdges = reachNetwork?.edges.length ?? buildProgress?.edges ?? 0;
    const netPortals = reachNetwork?.portals.length ?? buildProgress?.portals ?? 0;
    const netOrigins = reachNetwork?.origins ?? buildProgress?.origins ?? 0;
    const buildMsText = String(Math.round(lastStructureBuildMs * 10) / 10);
    const renderMsText = String(Math.round(lastStructureRenderMs * 10) / 10);
    const structureKey = `${routeStructure?.reachable ? 1 : 0}:${routeStructure?.stages.length ?? 0}:${routeStructure?.spine.length ?? 0}:${branchCount}:${junctionCount}:${buildMsText}:${renderMsText}`;
    const key = `${tAnchor.label}|${tAnchor.pos.join(',')}|${goalLabel}|${primaryGoal?.pos.join(',') ?? ''}|${statusText}|${state}|${collapsed}|${currentWorld?.revision ?? ''}|${netNodes}:${netEdges}:${netPortals}:${netOrigins}:${reachNetwork?.complete ? 1 : 0}|${structureKey}`;
    if (key === lastHudKey) return;
    lastHudKey = key;
    startEl.textContent = tAnchor.label; startEl.title = tAnchor.label;
    goalEl.textContent = goalLabel; goalEl.title = goalLabel;
    statusEl.textContent = statusText; statusEl.dataset.tone = tone;
    hud.dataset.state = state;
    hud.dataset.startKind = tAnchor.kind;
    if (primaryGoal) hud.dataset.targetKind = primaryGoal.kind; else delete hud.dataset.targetKind;
    hud.dataset.reachable = reachNetwork ? (targetReachable ? '1' : '0') : '';
    hud.dataset.navNetNodes = String(netNodes);
    hud.dataset.navNetEdges = String(netEdges);
    hud.dataset.navNetPortals = String(netPortals);
    hud.dataset.navNetOrigins = String(netOrigins);
    hud.dataset.navNetComplete = reachNetwork ? (reachNetwork.complete ? '1' : '0') : '';
    hud.dataset.routeStructureNodes = String(routeStructure?.nodes.length ?? 0);
    hud.dataset.routeStructureEdges = String(routeStructure?.edges.length ?? 0);
    hud.dataset.routeStages = String(routeStructure?.stages.length ?? 0);
    hud.dataset.routeBranches = String(branchCount);
    hud.dataset.routeParallelStages = String(parallelStages);
    hud.dataset.routeJunctions = String(junctionCount);
    hud.dataset.routeSpine = String(routeStructure?.spine.length ?? 0);
    hud.dataset.routeBuildMs = buildMsText;
    hud.dataset.routeRenderMs = renderMsText;
    hud.dataset.worldRevision = currentWorld?.revision ?? '';
  };

  const hideAll = (): void => {
    visible = false; tAnchor = null; goals = []; primaryGoal = null; currentWorld = null;
    lastRevisionSeen = ''; revisionChangedAt = 0; staleSince = 0; builtKey = ''; builtRevision = ''; computeError = false;
    cancelReachJob();
    reachNetwork = null; resetRouteStructure();
    placeMarker(startMarker, null); placeMarker(targetMarker, null);
    updateHud();
  };

  const scan = (): void => {
    if (disposed) return;
    ensureGroup();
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
    placeMarker(startMarker, tAnchor.pos);
    placeMarker(targetMarker, primaryGoal ? primaryGoal.pos : null);
    const now = Date.now();
    if (world.revision !== lastRevisionSeen) { lastRevisionSeen = world.revision; revisionChangedAt = now; }
    if (builtRevision && world.revision === builtRevision) staleSince = 0;
    else if (builtRevision && staleSince === 0) staleSince = now;
    const trace = readTrace(host);
    lastTrace = trace;
    if (!primaryGoal || !trace) {
      cancelReachJob(); reachNetwork = null; builtKey = ''; builtRevision = ''; resetRouteStructure(); updateHud(); return;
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
    if (key === builtKey && reachNetwork && updated) { updateHud(); return; }
    if (key === activeKey && reachJob) { updateHud(); return; }
    if (key === builtKey && reachNetwork && !updated && now - revisionChangedAt < COLLISION_STABLE_MS
        && (staleSince === 0 || now - staleSince < COLLISION_MAX_STALE_MS)) {
      // 动态碰撞物仍在动时保留上一份可达网，不取消/不重建；等碰撞稳定 350ms 后再刷新。
      updateHud(); return;
    }
    const refresh = key === builtKey && !!reachNetwork;
    cancelReachJob();
    if (!refresh) { reachNetwork = null; staleSince = 0; resetRouteStructure(); }
    builtKey = ''; builtRevision = '';
    computeError = false;
    reachJob = startZeReachability({ start: tAnchor.pos, goal: primaryGoal.pos, trace, world, navOptions, radius });
    activeKey = key; activeRevision = world.revision;
    reachJob.step(2);
    buildProgress = reachJob.progress;
    if (reachJob.done) {
      const result = reachJob.result();
      reachJob = null; buildProgress = null;
      const doneKey = activeKey; const doneRevision = activeRevision;
      activeKey = '';
      activeRevision = '';
      if (result) commitReachResult(result, doneKey, doneRevision);
      else computeError = true;
    }
    updateHud();
  };

  const animate = (now: number): void => {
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
        updateHud();
      } else {
        updateHud();
      }
    }
    if (!finishedJobThisFrame && !reachJob && pendingStructureBuild) {
      pendingStructureBuild = false;
      buildRouteStructureNow();
      pendingStructureRender = true;
    } else if (!finishedJobThisFrame && !reachJob && pendingStructureRender) {
      pendingStructureRender = false;
      renderStructure();
      updateHud();
    }
    const pulse = 0.5 + 0.5 * Math.sin(now * 0.0045);
    if (startMarker) {
      const s = 0.9 + pulse * 0.14;
      startMarker.gem.scale.setScalar(s); startMarker.gem.position.y = 62 + pulse * 5;
      startMarker.ring.material.opacity = 0.68 + pulse * 0.26;
    }
    if (targetMarker) {
      const s = 0.9 + (1 - pulse) * 0.14;
      targetMarker.gem.scale.setScalar(s); targetMarker.gem.position.y = 62 + (1 - pulse) * 5;
      targetMarker.ring.material.opacity = 0.68 + (1 - pulse) * 0.26;
    }
    for (const line of zoneLines) line.material.opacity = 0.055 + pulse * 0.02;
    for (const line of backboneLines) line.material.opacity = 0.9 + pulse * 0.1;
  };

  ensureHud(); ensureGroup(); scan();
  timer = window.setInterval(scan, SCAN_INTERVAL_MS);
  const loop = (now: number): void => {
    if (disposed) return;
    raf = requestAnimationFrame(loop);
    animate(now);
  };
  raf = requestAnimationFrame(loop);

  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer !== 0) window.clearInterval(timer);
      if (raf !== 0) cancelAnimationFrame(raf);
      resetRouteStructure();
      cancelReachJob();
      if (startMarker) { disposeMarker(startMarker); startMarker = null; }
      if (targetMarker) { disposeMarker(targetMarker); targetMarker = null; }
      if (group) { group.removeFromParent(); group = null; }
      sceneRoot = null; tracker.reset();
      hud?.remove(); hud = null; styleEl?.remove(); styleEl = null;
      toggleEl = null; startEl = null; goalEl = null; statusEl = null;
      reachNetwork = null; currentWorld = null;
    },
  };
}
