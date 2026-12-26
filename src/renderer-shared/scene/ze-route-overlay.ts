/** ZE 可达路径图层（仅 debug 按需挂载）：从 T 起点沿真实可通行边洪泛并显示全部可达网络。 */

import * as THREE from 'three';
import type { ZeRouteSnapshot } from '../../ts-shared/gameplay/ze-route/ze-route-session.js';
import type { ZeRouteStructure } from '../../ts-shared/gameplay/ze-route/ze-route-structure.js';

export interface ZeRouteOverlayHost {
  getSceneRoot(): THREE.Object3D | null;
}

export interface ZeRouteOverlayHandle {
  update(view: ZeRouteSnapshot, now: number): void;
  dispose(): void;
}

const COLLAPSE_KEY = 'vbsp:zeRouteGuide:collapsed';
const PORTAL_LINK_COLOR = 0xb58cff;
const BRANCH_PALETTE = [0xff8a1c, 0x57c7ff, 0xff6ad5, 0x70e36b, 0xffd166, 0x9c8cff] as const;
const START_COLOR = 0xff8a1c;
const TARGET_COLOR = 0x3fe5ff;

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
  let lastHudKey = '';
  let view: ZeRouteSnapshot | null = null;
  let routeStructure: ZeRouteStructure | null = null;
  let pendingRender = false;
  let lastStructureRenderMs = 0;
  const zoneLines: Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>> = [];
  const backboneLines: Array<THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>> = [];
  let networkPoints: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial> | null = null;
  const checkpointMeshes: Array<THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>> = [];
  const backboneArrows: Array<THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>> = [];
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
    const reachNetwork = view?.reachNetwork;
    clearNetworkObjects();
    if (!group || !view?.visible || !reachNetwork || !routeStructure?.reachable) { lastStructureRenderMs = performance.now() - renderStart; return; }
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

  const updateHud = (): void => {
    if (!hud || !startEl || !goalEl || !statusEl) return;
    if (!view) { hud.hidden = true; return; }
    const { visible, tAnchor, primaryGoal, goalReachable, reachNetwork, buildProgress,
      searching, hasTrace, computeError, lastStructureBuildMs, revision } = view;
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
    const targetReachable = !!(primaryGoal && reachNetwork && goalReachable);
    const parallelStages = routeStructure?.stages.filter(stage => stage.parallel).length ?? 0;
    const branchCount = routeStructure?.stages.reduce((sum, stage) => sum + stage.branches.length, 0) ?? 0;
    const junctionCount = structureJunctions().length;
    let statusText = '';
    let tone = 'none';
    let state = 'none';
    if (!primaryGoal) {
      statusText = '等待进攻目标出现';
    } else if (!hasTrace) {
      statusText = '缺少碰撞探针，无法计算可达路径'; tone = 'error'; state = 'error';
    } else if (computeError) {
      statusText = '可达路径计算中断'; tone = 'error'; state = 'error';
    } else if (searching) {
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
    const key = `${tAnchor.label}|${tAnchor.pos.join(',')}|${goalLabel}|${primaryGoal?.pos.join(',') ?? ''}|${statusText}|${state}|${collapsed}|${revision}|${netNodes}:${netEdges}:${netPortals}:${netOrigins}:${reachNetwork?.complete ? 1 : 0}|${structureKey}`;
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
    hud.dataset.worldRevision = revision;
  };

  const animate = (now: number): void => {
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

  return {
    update(next, now) {
      if (disposed) return;
      if (!hud) ensureHud();
      ensureGroup();
      if (pendingRender && next.routeStructure === routeStructure) {
        renderStructure();
        pendingRender = false;
        updateHud();
      }
      if (view !== next) {
        view = next;
        placeMarker(startMarker, next.tAnchor?.pos ?? null);
        placeMarker(targetMarker, next.primaryGoal?.pos ?? null);
        if (routeStructure !== next.routeStructure) {
          clearNetworkObjects();
          routeStructure = next.routeStructure;
          pendingRender = !!routeStructure;
          lastStructureRenderMs = 0;
        }
        updateHud();
      }
      if (next.visible) animate(now);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearNetworkObjects();
      if (startMarker) { disposeMarker(startMarker); startMarker = null; }
      if (targetMarker) { disposeMarker(targetMarker); targetMarker = null; }
      if (group) { group.removeFromParent(); group = null; }
      sceneRoot = null;
      hud?.remove(); hud = null; styleEl?.remove(); styleEl = null;
      toggleEl = null; startEl = null; goalEl = null; statusEl = null;
      view = null; routeStructure = null;
    },
  };
}
