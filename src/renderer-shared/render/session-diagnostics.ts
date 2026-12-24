/** 渲染会话诊断探针与尖峰记录器：集中管理控制台只读诊断口与长帧环形缓冲，不混入核心渲染管线。 */
import * as THREE from 'three';
import type { BloomParams } from '../environment/post-fx.js';
import type { TextureScrollEntry } from '../shader/texture-scroll.js';
import type { RotButtonPivot } from '../scene/rot-buttons.js';
import type { VisibilityController, VisibilityUpdateResult } from '../scene/visibility-controller.js';
import type { ClusterIndexStats } from '../scene/cluster-filter.js';
import type { PvsManager } from '../../ts-shared/world/pvs-manager.js';

import type { AppRenderer } from './create-renderer.js';

export interface SpikeRecord {
  at: number;
  dt: number;
  cpu: number;
  mat: number;
  vis: number;
  near: number;
  sort: number;
  water: number;
  sky: number;
  calls: number;
  tris: number;
  lowRefresh: boolean;
}

/** 自动尖峰环形缓冲（32 槽预分配，热路径零分配）：专抓突发掉帧现场。 */
export class SessionSpikeRecorder {
  private readonly ring: SpikeRecord[] = Array.from({ length: 32 }, () => ({
    at: 0,
    dt: 0,
    cpu: 0,
    mat: 0,
    vis: 0,
    near: 0,
    sort: 0,
    water: 0,
    sky: 0,
    calls: 0,
    tris: 0,
    lowRefresh: false,
  }));
  private head = 0;
  private count = 0;

  installGlobals(): void {
    const gSpikes = globalThis as { __vbspSpikes?: () => unknown[]; __vbspSpikesReset?: () => void };
    gSpikes.__vbspSpikes = () => this.snapshot();
    gSpikes.__vbspSpikesReset = () => this.reset();
  }

  snapshot(): SpikeRecord[] {
    const out: SpikeRecord[] = [];
    const cap = this.ring.length;
    const start = (this.head - this.count + cap) % cap;
    for (let i = 0; i < this.count; i++) {
      out.push({ ...this.ring[(start + i) % cap] });
    }
    return out;
  }

  reset(): void {
    this.head = 0;
    this.count = 0;
  }

  record(
    tBudget: number,
    budgetDt: number,
    frameCpuMs: number,
    tMatEnd: number,
    tVisEnd: number,
    tNearEnd: number,
    tSortEnd: number,
    tWaterEnd: number,
    tEnd: number,
    calls: number,
    tris: number,
    lowRefresh: boolean,
  ): void {
    const s = this.ring[this.head];
    s.at = Math.round(tBudget);
    s.dt = +budgetDt.toFixed(2);
    s.cpu = +frameCpuMs.toFixed(2);
    s.mat = +(tMatEnd - tBudget).toFixed(2);
    s.vis = +(tVisEnd - tMatEnd).toFixed(2);
    s.near = +(tNearEnd - tVisEnd).toFixed(2);
    s.sort = +(tSortEnd - tNearEnd).toFixed(2);
    s.water = +(tWaterEnd - tSortEnd).toFixed(2);
    s.sky = +(tEnd - tWaterEnd).toFixed(2);
    s.calls = calls;
    s.tris = tris;
    s.lowRefresh = lowRefresh;
    this.head = (this.head + 1) % this.ring.length;
    if (this.count < this.ring.length) this.count++;
  }
}

/** 帧末调试耗时镜像（仅在 `__vbspDrawDebug.on` 开启时写入 `__vbspDraws` 与 `__vbspFrameLog`）。 */
export function recordFrameDebugTimings(
  renderer: AppRenderer,
  tFrame: number,
  times: Record<string, number>,
): void {
  times.frame = +(performance.now() - tFrame).toFixed(2);
  const infoRender = renderer.info.render as { drawCalls?: number; calls?: number; triangles: number };
  (globalThis as { __vbspDraws?: unknown }).__vbspDraws = {
    total: infoRender.drawCalls ?? infoRender.calls ?? 0,
    tris: infoRender.triangles,
    programs: (renderer.info as { programs?: unknown[] }).programs?.length ?? 0,
    textures: renderer.info.memory.textures,
    geometries: renderer.info.memory.geometries,
    times,
  };
  // 逐帧环形日志（最多保留最近 1200 帧）：抓偶发长帧，每次淘汰 600 条避免每帧 splice。
  const g = globalThis as { __vbspFrameLog?: Array<Record<string, number>> };
  const log = g.__vbspFrameLog ?? (g.__vbspFrameLog = []);
  log.push(times);
  if (log.length >= 1200) log.splice(0, 600);
}

export interface SessionDiagnosticsHost {
  rev: string;
  camera: THREE.PerspectiveCamera;
  visibility: VisibilityController;
  getPvs: () => PvsManager | null;
  getSkyGroup: () => THREE.Group | null;
  getTextureScrolls: () => readonly TextureScrollEntry[];
  getRotButtons: () => readonly RotButtonPivot[];
  getBloom: () => BloomParams | null;
  setBloom: (params: Partial<BloomParams> | null) => BloomParams | null;
  getMaxDim: () => number;
  getClusterIndex: () => ClusterIndexStats | null;
  getLastVisibility: () => VisibilityUpdateResult | null;
  getPvsOverride: () => boolean | null;
  setPvsOverride: (on: boolean) => void;
  setCullDistance: (v: number) => number;
  worldBox: () => THREE.Box3 | null;
  drawnChunkStats: () => unknown;
  chunkAudit: (limit?: number) => unknown;
  chunkLeak: (limit?: number) => unknown;
  probeChunk: (name: string) => unknown;
  rayCheck: (idx: number) => unknown;
  frustumAudit: (sx?: number, sy?: number) => unknown;
  pvsInfo: (limit?: number) => unknown;
  pickAt: (x?: number, y?: number) => unknown;
  chunkClusterDetail: (idx: number, near?: number) => unknown;
}

/** 挂载全局只读/A-B 控制台诊断句柄（`__vbsp*`）。 */
export function installSessionDiagnostics(host: SessionDiagnosticsHost): void {
  const g = globalThis as Record<string, unknown>;
  g.__vbspSceneStats = () => host.drawnChunkStats();
  g.__vbspTextureScroll = () =>
    host.getTextureScrolls().map((entry) => ({
      uuid: entry.map.uuid,
      rate: entry.rate,
      offset: [+entry.map.offset.x.toFixed(4), +entry.map.offset.y.toFixed(4)],
      wrap: entry.map.wrapS,
    }));
  g.__vbspBloom = (p?: Partial<BloomParams> | null) =>
    p === undefined ? host.getBloom() : host.setBloom(p);
  g.__vbspRotButtons = () =>
    host.getRotButtons().map((entry) => ({
      id: entry.meta.id,
      speed: entry.meta.speed,
      distance: entry.meta.distance,
      angleDeg: +(entry.angle * (180 / Math.PI)).toFixed(2),
      origin: entry.meta.origin.map((v) => +v.toFixed(1)),
      pivot: entry.pivot.position.toArray().map((v) => +v.toFixed(1)),
    }));
  g.__vbspChunkAudit = (limit?: number) => host.chunkAudit(limit);
  g.__vbspChunkLeak = (limit?: number) => host.chunkLeak(limit);
  g.__vbspProbeChunk = (name: string) => host.probeChunk(name);
  g.__vbspRayCheck = (idx: number) => host.rayCheck(idx);
  g.__vbspFrustumAudit = (sx?: number, sy?: number) => host.frustumAudit(sx, sy);
  g.__vbspPvsInfo = (limit?: number) => host.pvsInfo(limit);
  g.__vbspPickAt = (x?: number, y?: number) => host.pickAt(x, y);
  g.__vbspChunkDetail = (idx: number, near?: number) => host.chunkClusterDetail(idx, near);
  g.__vbspClusterAt = (x: number, y: number, z: number) => {
    const pvs = host.getPvs();
    return pvs ? pvs.getClusterAt({ x, y, z }) : -1;
  };
  g.__vbspCam = () => {
    const p = host.camera.position;
    const d = host.camera.getWorldDirection(new THREE.Vector3());
    return { pos: [p.x, p.y, p.z], dir: [d.x, d.y, d.z] };
  };
  g.__vbspClusterBounds = (c: number) => {
    const pvs = host.getPvs();
    return pvs ? pvs.clusterBounds(c) : null;
  };
  g.__vbspPvsRow = (c: number, target?: number) => {
    const pvs = host.getPvs();
    if (!pvs) return null;
    const ids = pvs.visibleClustersOf(c);
    return {
      cluster: c,
      count: ids.length,
      sample: ids.slice(0, 20),
      hasTarget: target === undefined ? null : ids.includes(target),
    };
  };
  g.__vbspBounds = () => {
    const box = host.worldBox();
    return box ? { min: box.min.toArray(), max: box.max.toArray() } : null;
  };
  g.__vbspCulling = {
    distance: (v: number) => host.setCullDistance(v),
    pvs: (on: boolean) => {
      host.setPvsOverride(on);
      host.visibility.enablePvs = on;
      return host.visibility.enablePvs;
    },
    full: () => {
      host.visibility.setCullDistance(Number.POSITIVE_INFINITY, 0);
      return host.visibility.cullDistance;
    },
    state: () => {
      const lastVis = host.getLastVisibility();
      return {
        cull: host.visibility.cullDistance,
        auto: host.visibility.autoCullDistance,
        pvs: host.visibility.enablePvs,
        pvsOverride: host.getPvsOverride(),
        maxDim: host.getMaxDim(),
        rev: host.rev,
        index: host.getClusterIndex(),
        clusterAtCamera: lastVis?.clusterAtCamera ?? -1,
        clusterValid: lastVis?.pvsClusterValid === true,
        cameraInSolid: lastVis?.cameraInSolid === true,
      };
    },
  };
  g.__vbspPieceAudit = (limit = 12) => {
    const rows = host.visibility.items
      .filter((it) => Array.isArray((it.mesh.userData as { splitClusters?: number[] }).splitClusters))
      .map((it) => {
        const geo = it.mesh.geometry as THREE.BufferGeometry;
        const tris = (geo.index ? geo.index.count : (geo.getAttribute('position') as THREE.BufferAttribute).count) / 3;
        return {
          name: it.mesh.name,
          tris: Math.round(tris),
          clusters: it.clusterIds.length,
          declared: ((it.mesh.userData as { splitClusters?: number[] }).splitClusters ?? []).length,
          visible: it.mesh.visible,
        };
      });
    return { pieces: rows.length, rows: rows.slice(0, limit) };
  };
  g.__vbspSkyDiag = () => {
    const sky = host.getSkyGroup();
    if (!sky) return { hasGroup: false };
    const world = host.worldBox();
    const mainSize = world ? world.getSize(new THREE.Vector3()) : null;
    const items = sky.children
      .filter((c): c is THREE.Mesh => (c as THREE.Mesh).isMesh)
      .map((m) => {
        const b = new THREE.Box3().setFromObject(m);
        const s = b.getSize(new THREE.Vector3());
        const tris = m.geometry.index ? m.geometry.index.count / 3 : m.geometry.attributes.position.count / 3;
        return {
          name: m.name,
          tris,
          size: [+s.x.toFixed(1), +s.y.toFixed(1), +s.z.toFixed(1)],
          diag: +Math.max(s.x, s.y, s.z).toFixed(1),
          min: b.min.toArray().map((v) => +v.toFixed(0)),
          max: b.max.toArray().map((v) => +v.toFixed(0)),
        };
      })
      .sort((a, b) => b.diag - a.diag);
    return {
      hasGroup: true,
      children: sky.children.length,
      mainSize: mainSize ? [+mainSize.x.toFixed(0), +mainSize.y.toFixed(0), +mainSize.z.toFixed(0)] : null,
      largest: items.slice(0, 8),
      totalTris: items.reduce((s, i) => s + i.tris, 0),
    };
  };
}
