/** ZE 可达路径图层（仅 debug 按需挂载）：从 T 起点沿真实可通行边洪泛并显示全部可达网络。 */

import * as THREE from 'three';
import { ZeAnchorTracker, collectZeHumanTargets, scanZeWorld } from '../../ts-shared/gameplay/ze-route.js';
import { startZeReachability, isZeTargetReachable } from '../../ts-shared/gameplay/ze-route-reachability.js';
import type { ZeReachableNetwork, ZeReachabilityJob, ZeReachabilityProgress } from '../../ts-shared/gameplay/ze-route-reachability.js';
import type {
  ZePathSearchOptions, ZeRouteAnchor, ZeRouteEntity, ZeRoutePlayer, ZeTraceRuntime,
} from '../../ts-shared/gameplay/ze-route-types.js';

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
const REACH_FRAME_BUDGET_MS = 4;
const COLLAPSE_KEY = 'vbsp:zeRouteGuide:collapsed';
const NETWORK_COLOR = 0x35e0c2;
const PORTAL_LINK_COLOR = 0xb58cff;
const START_COLOR = 0xff8a1c;
const TARGET_COLOR = 0x3fe5ff;
const DEFAULT_JUMP_PHYSICS = { apexHu: 52.5625, gravity: 800, maxHorizontalSpeed: 250 };
const LARGE_DROP_HU = 4096;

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
  return { line };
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
  let builtKey = '';
  let builtRevision = '';
  let activeKey = '';
  let activeRevision = '';
  let reachJob: ZeReachabilityJob | null = null;
  let buildProgress: ZeReachabilityProgress | null = null;
  let reachNetwork: ZeReachableNetwork | null = null;
  let networkLines: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | null = null;
  let networkPoints: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;
  let portalLines: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | null = null;
  let computeError = false;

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
    toggleEl.addEventListener('click', (event) => {
      event.preventDefault(); event.stopPropagation();
      collapsed = !collapsed; saveCollapsed(collapsed); syncCollapsed(); updateHud();
    });
    head.append(dot, title, toggleEl);
    const detail = document.createElement('div'); detail.className = 'zrh-detail';
    const startRow = document.createElement('div'); startRow.className = 'zrh-row';
    const startK = document.createElement('span'); startK.className = 'zrh-k'; startK.textContent = 'T 起点';
    startEl = document.createElement('span'); startEl.id = 'zeRouteStart'; startEl.className = 'zrh-v'; startEl.textContent = '—';
    startRow.append(startK, startEl);
    const goalRow = document.createElement('div'); goalRow.className = 'zrh-row';
    const goalK = document.createElement('span'); goalK.className = 'zrh-k'; goalK.textContent = '目标';
    goalEl = document.createElement('span'); goalEl.id = 'zeRouteGoal'; goalEl.className = 'zrh-v'; goalEl.textContent = '—';
    goalRow.append(goalK, goalEl);
    statusEl = document.createElement('div'); statusEl.id = 'zeRouteStatus'; statusEl.className = 'zrh-status'; statusEl.dataset.tone = 'none'; statusEl.textContent = '等待地图数据…';
    detail.append(startRow, goalRow, statusEl);
    card.append(head, detail); hud.append(card); document.body.appendChild(hud);
    if (document.getElementById('topbar')) hud.classList.add('ze-route-hud-debug');
    syncCollapsed();
  };

  const syncCollapsed = (): void => {
    if (!hud || !toggleEl) return;
    hud.classList.toggle('collapsed', collapsed);
    toggleEl.textContent = collapsed ? '展开' : '收起';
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
    for (const object of [networkLines, networkPoints, portalLines] as Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null>) {
      if (!object) continue;
      object.removeFromParent();
      object.geometry.dispose();
      object.material.dispose();
    }
    networkLines = null; networkPoints = null; portalLines = null;
  };

  const cancelReachJob = (): void => {
    if (reachJob) { reachJob.cancel(); reachJob = null; }
    activeKey = ''; activeRevision = ''; buildProgress = null;
  };

  const renderNetwork = (): void => {
    clearNetworkObjects();
    if (!group || !visible || !reachNetwork || reachNetwork.nodes.length === 0) return;
    const positions: number[] = [];
    for (const [from, to] of reachNetwork.edges) {
      const a = reachNetwork.nodes[from]; const b = reachNetwork.nodes[to];
      if (!a || !b) continue;
      positions.push(a[0], a[1] + 3, a[2], b[0], b[1] + 3, b[2]);
    }
    if (positions.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const mat = new THREE.LineBasicMaterial({ color: NETWORK_COLOR, transparent: true, opacity: 0.42, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
      networkLines = new THREE.LineSegments(geo, mat);
      networkLines.renderOrder = 2097; networkLines.frustumCulled = false; group.add(networkLines);
    }
    const pointData: number[] = [];
    for (const node of reachNetwork.nodes) pointData.push(node[0], node[1] + 3.1, node[2]);
    if (pointData.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pointData, 3));
      const mat = new THREE.PointsMaterial({ color: 0x69f0dc, size: 2.2, sizeAttenuation: true, transparent: true, opacity: 0.36, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
      networkPoints = new THREE.Points(geo, mat);
      networkPoints.renderOrder = 2096; networkPoints.frustumCulled = false; group.add(networkPoints);
    }
    const portalPositions: number[] = [];
    for (const portal of reachNetwork.portals) {
      portalPositions.push(portal.entry[0], portal.entry[1] + 4, portal.entry[2], portal.exit[0], portal.exit[1] + 4, portal.exit[2]);
    }
    if (portalPositions.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(portalPositions, 3));
      const mat = new THREE.LineBasicMaterial({ color: PORTAL_LINK_COLOR, transparent: true, opacity: 0.45, depthTest: true, depthWrite: false, toneMapped: false, fog: false });
      portalLines = new THREE.LineSegments(geo, mat);
      portalLines.renderOrder = 2098; portalLines.frustumCulled = false; group.add(portalLines);
    }
  };

  const updateHud = (): void => {
    if (!hud || !startEl || !goalEl || !statusEl) return;
    hud.hidden = !visible;
    if (!visible || !tAnchor) { lastHudKey = ''; return; }
    const goalLabel = primaryGoal?.label ?? '等待目标出现';
    const targetReachable = !!(primaryGoal && reachNetwork && isZeTargetReachable(reachNetwork, primaryGoal.pos));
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
      statusText = `可达路径 · ${reachNetwork.nodes.length} 格 / ${reachNetwork.edges.length} 边\n${targetReachable ? '目标可达' : '目标尚未连通'}`;
      state = targetReachable ? 'reachable' : 'partial';
    } else {
      statusText = '正在计算可达路径…';
      state = 'searching';
    }
    const netNodes = reachNetwork?.nodes.length ?? buildProgress?.nodes ?? 0;
    const netEdges = reachNetwork?.edges.length ?? buildProgress?.edges ?? 0;
    const netPortals = reachNetwork?.portals.length ?? buildProgress?.portals ?? 0;
    const netOrigins = reachNetwork?.origins ?? buildProgress?.origins ?? 0;
    const key = `${tAnchor.label}|${tAnchor.pos.join(',')}|${goalLabel}|${primaryGoal?.pos.join(',') ?? ''}|${statusText}|${state}|${collapsed}|${currentWorld?.revision ?? ''}|${netNodes}:${netEdges}:${netPortals}:${netOrigins}`;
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
    hud.dataset.worldRevision = currentWorld?.revision ?? '';
  };

  const hideAll = (): void => {
    visible = false; tAnchor = null; goals = []; primaryGoal = null; currentWorld = null;
    lastRevisionSeen = ''; revisionChangedAt = 0; builtKey = ''; builtRevision = ''; computeError = false;
    cancelReachJob();
    reachNetwork = null; clearNetworkObjects();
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
    const trace = readTrace(host);
    if (!primaryGoal || !trace) {
      cancelReachJob(); reachNetwork = null; builtKey = ''; builtRevision = ''; clearNetworkObjects(); updateHud(); return;
    }
    const navOptions = readNavOptions(host);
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
    if (key === builtKey && reachNetwork && !updated && now - revisionChangedAt < COLLISION_STABLE_MS) {
      // 动态碰撞物仍在动时保留上一份可达网，不取消/不重建；等碰撞稳定 350ms 后再刷新。
      updateHud(); return;
    }
    const refresh = key === builtKey && !!reachNetwork;
    cancelReachJob();
    if (!refresh) { reachNetwork = null; clearNetworkObjects(); }
    builtKey = ''; builtRevision = '';
    computeError = false;
    reachJob = startZeReachability({ start: tAnchor.pos, goal: primaryGoal.pos, trace, world, navOptions, radius });
    activeKey = key; activeRevision = world.revision;
    reachJob.step(2);
    buildProgress = reachJob.progress;
    if (reachJob.done) {
      const result = reachJob.result();
      reachJob = null; buildProgress = null;
      if (result) { reachNetwork = result; builtKey = activeKey; builtRevision = activeRevision; renderNetwork(); }
      else computeError = true;
      activeKey = '';
      activeRevision = '';
    }
    updateHud();
  };

  const animate = (now: number): void => {
    if (disposed || !visible) return;
    if (reachJob) {
      const finished = reachJob.step(REACH_FRAME_BUDGET_MS);
      buildProgress = reachJob.progress;
      if (finished) {
        const result = reachJob.result();
        const doneKey = activeKey;
        const doneRevision = activeRevision;
        reachJob = null; buildProgress = null; activeKey = ''; activeRevision = '';
        if (result) { reachNetwork = result; builtKey = doneKey; builtRevision = doneRevision; renderNetwork(); }
        else { reachNetwork = null; builtKey = ''; builtRevision = ''; computeError = true; }
        updateHud();
      } else {
        updateHud();
      }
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
    if (networkLines) networkLines.material.opacity = 0.36 + pulse * 0.1;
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
      clearNetworkObjects();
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
