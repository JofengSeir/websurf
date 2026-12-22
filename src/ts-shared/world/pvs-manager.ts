/** PVS 可见性管理器：把 `parse_pvs_data` 的 JSON 变成运行时可查询的可见集。 */

import type { WasmPvsData, WasmPvsNode, WasmPvsLeaf, WasmPvsWorldLight } from './types.js';
import { base64ToBytes } from '../wasm/loader.js';

/** 相机位置入参。只要求结构等价 `{x;y;z}`，故不引入共享向量类型——各工程传自己的 `Vec3`（`apps/debug/src/physics/math/vec3.ts`）/ `Vec3Like`（`apps/debug/src/world/types.ts`）。 */
interface PvsVec3 {
  x: number;
  y: number;
  z: number;
}

/** `getClusterNear` 的探测方向（按半径缩放前的单位向量）：先 6 轴、再 6 个对角；调用方依赖「命中即返回最近的那个非固体 cluster」，改顺序会改变命中结果。 */
const NEAR_DIRECTIONS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
  [1, 1, 0],
  [-1, 1, 0],
  [0, 1, 1],
  [0, 1, -1],
  [1, 0, 1],
  [-1, 0, -1],
];

/** `radius` 的放大序列（由近到远）；每次探测半径 = radius × scale。 */
const NEAR_RADIUS_SCALES: readonly number[] = [1, 3, 6, 10, 16, 24, 32];

// 世界光补光参数：必须与 `src/wasm-core/vbsp/mod.rs` 的 `apply_world_lights` 保持同口径。
const WORLD_LIGHT_POINT = 1;
const WORLD_LIGHT_SPOTLIGHT = 2;
const WORLD_LIGHT_SKYLIGHT = 3;
const LEAF_SKY_FLAGS = 0x01 | 0x04;
const SKYLIGHT_SCALE = 1.0;
const WORLD_LIGHT_MIN_CONTRIBUTION = 0.0002;
const LIGHT_MIN_LIGHT_VALUE = 0.03;
const CONSTANT_ATTN_FALLBACK_RADIUS = 2000;
const MAX_WORLD_LIGHTS = 4;
const WORLD_LIGHT_FACE_NORMALS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

function worldLightAngleWeight(cosAngle: number): number {
  return cosAngle > 0 ? cosAngle : 0;
}

/** 按 Source `engine/gl_drawlights.cpp` 的 `ComputeLightRadius` 计算世界光有效半径。 */
export function computeWorldLightRadius(
  light: Pick<WasmPvsWorldLight, 'intensity' | 'radius' | 'constantAttn' | 'linearAttn' | 'quadraticAttn'>,
  isHdr = false,
): number {
  if (light.radius >= 1) {
    return light.radius;
  }
  const minLight = isHdr ? LIGHT_MIN_LIGHT_VALUE * 0.5 : LIGHT_MIN_LIGHT_VALUE;
  const intensity = Math.hypot(light.intensity[0], light.intensity[1], light.intensity[2]);
  if (light.quadraticAttn === 0) {
    if (light.linearAttn === 0) {
      return CONSTANT_ATTN_FALLBACK_RADIUS;
    }
    return Math.max(0, (intensity / minLight - light.constantAttn) / light.linearAttn);
  }
  const a = light.quadraticAttn;
  const b = light.linearAttn;
  const c = light.constantAttn - intensity / minLight;
  const discrim = b * b - 4 * a * c;
  if (discrim < 0) {
    return CONSTANT_ATTN_FALLBACK_RADIUS;
  }
  return Math.max(0, (-b + Math.sqrt(discrim)) / (2 * a));
}

// PvsManager

/** `getStats` 的返回形状（纯数据快照，不含方法）。 */
export interface PvsStats {
  /** 当前 cluster id；-1 表示尚未成功更新过，或相机落在固体 leaf。 */
  currentCluster: number;
  /** 当前可见集的元素个数（含自身 cluster）。 */
  visibleCount: number;
  /** 地图的 cluster 总数（取自 JSON 的 `clusterCount`）。 */
  totalClusters: number;
  /** 是否持有可用 PVS 位图；为 false 时 `update` / `getClusterAt` 直接短路。 */
  hasPvs: boolean;
  /** 最近一次 `update` 入参的副本（每次进入 `update` 都刷新，含未生效的分支）。 */
  lastCheckPos: PvsVec3;
}

/** 扁平化的 BSP 树数组：供单线程快速遍历与 Worker 零拷贝/只读共享。 */
export interface FlatBspTree {
  nodePlanes: Float32Array;
  nodeChildren: Int32Array;
  leafClusters: Int32Array;
}

/** PVS 可见性管理器：`update(pos)` 推进当前 cluster 与可见集，再用 `isVisible` / `visibleRow` 查询。 */
export class PvsManager {
  /** BSP 树内部节点（来自 JSON，构造后只读）。 */
  private readonly nodes: WasmPvsNode[];
  /** 叶子列表（原始 BSP 顺序；`findLeaf` 的返回值直接作下标）。 */
  private readonly leaves: WasmPvsLeaf[];
  /** face → cluster 映射（首非固体簇）。 */
  private readonly faceClusters: number[];
  /** 完整 LUMP_LEAFFACES 的 face → 多 cluster CSR 表（缺失时回退单簇 `faceClusters`）。 */
  private readonly faceClusterOffsets: Uint32Array | null;
  private readonly faceClusterIds: Int32Array | null;
  /** 解码后的 PVS 位图；`hasPvs` 为 false 时是长度 0 的空数组（此时不会被读）。 */
  private readonly pvsBits: Uint8Array;
  /** 每 leaf 25B（valid + 6×RGBExp32）的紧凑环境光表；缺省或长度不符时为 null。 */
  private readonly leafAmbient: Uint8Array | null;
  /** 世界光（Source 坐标）；缺省时为空数组，运行期只使用 leaf ambient。 */
  private readonly worldLights: WasmPvsWorldLight[];
  /** 天空遮挡 brush 的 CSR 偏移（每 brush 一段 side 下标）；缺失时 skylight 一律不叠加（fail-closed）。 */
  private readonly skyOccluderOffsets: Uint32Array | null;
  /** 天空遮挡侧平面：每侧 5 个 f32 `[nx,ny,nz,dist,isSky]`（Source 坐标，外法线）。 */
  private readonly skyOccluderSides: Float32Array | null;
  /** cluster 总数，同时是位图位索引的上界。 */
  private readonly clusterCount: number;
  /** 每行字节数，用于把 cluster 映射到 `pvsBits` 的行首。 */
  private readonly bytesPerRow: number;
  /** `clusterCount > 0` 且 base64 串非空；两者缺一即视为无 PVS。 */
  private readonly hasPvs: boolean;
  /** 扁平化 BSP 树数组（与 `nodes` / `leaves` 逐位一致）。 */
  private readonly nodePlanes: Float32Array;
  private readonly nodeChildren: Int32Array;
  private readonly leafClusters: Int32Array;

  /** 当前 cluster；只在 `update` 走到「有效且变化」分支时改写。 */
  private currentCluster = -1;
  /** 当前可见集；`update` 的失败分支不会清空它（见 `update` 的固体 leaf 分支）。 */
  private visibleSet: Set<number> = new Set();
  /** `visibleRow` 的复用缓冲（见该方法注释：逐三角形 PVS 过滤要按下标读）。 */
  private rowCache: Uint8Array | null = null;
  /** `rowCache` 版本号与脏标记：仅在可见集或 `__vbspPvsCullAll` 变化时递增/重建。 */
  private rowVersionNum = 0;
  private rowDirty = true;
  private rowBuiltCullAll = false;
  /** 最近一次 `update` 的入参副本（无论该次更新是否生效）。 */
  private lastCheckPos: PvsVec3 = { x: 0, y: 0, z: 0 };
  /** `getClusterNear` 的复用探测点：每帧只调一次，复用它避免每次探测分配 12×7 个对象。 */
  private readonly nearProbe: PvsVec3 = { x: 0, y: 0, z: 0 };

  /** 解析 JSON 并预解码位图。只做一次 `base64ToBytes`；`hasPvs` 为 false 时跳过解码并留空数组，后续查询走短路分支。 */
  constructor(wasmJson: string) {
    const data: WasmPvsData = JSON.parse(wasmJson);

    this.nodes = data.nodes;
    this.leaves = data.leaves;
    this.faceClusters = data.faceClusters;
    if (
      Array.isArray(data.faceClusterOffsets) &&
      Array.isArray(data.faceClusterIds) &&
      data.faceClusterOffsets.length >= this.faceClusters.length + 1
    ) {
      this.faceClusterOffsets = Uint32Array.from(data.faceClusterOffsets);
      this.faceClusterIds = Int32Array.from(data.faceClusterIds);
    } else {
      this.faceClusterOffsets = null;
      this.faceClusterIds = null;
    }
    this.clusterCount = data.clusterCount;
    this.bytesPerRow = data.bytesPerRow;
    this.worldLights = Array.isArray(data.worldLights) ? data.worldLights : [];
    this.hasPvs = data.clusterCount > 0 && data.pvsBitsBase64.length > 0;
    // 天空遮挡几何：与 Rust `Bsp::sky_visible_from` 共用同一份侧平面（little-endian f32，Source 坐标）。
    let skyOffsets: Uint32Array | null = null;
    let skySides: Float32Array | null = null;
    if (
      Array.isArray(data.skyOccluderOffsets) &&
      data.skyOccluderOffsets.length >= 2 &&
      typeof data.skyOccluderSidesB64 === 'string' &&
      data.skyOccluderSidesB64.length > 0
    ) {
      const bytes = base64ToBytes(data.skyOccluderSidesB64);
      if (bytes.byteLength > 0 && bytes.byteLength % 20 === 0) {
        const sideCount = bytes.byteLength / 20;
        const count = sideCount * 5;
        const floats = new Float32Array(count);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < count; i++) floats[i] = view.getFloat32(i * 4, true);
        const offsets = Uint32Array.from(data.skyOccluderOffsets);
        let valid = offsets[offsets.length - 1] <= sideCount;
        for (let i = 1; valid && i < offsets.length; i++) valid = offsets[i] >= offsets[i - 1];
        if (valid) {
          skyOffsets = offsets;
          skySides = floats;
        }
      }
    }
    this.skyOccluderOffsets = skyOffsets;
    this.skyOccluderSides = skySides;

    // Base64 解码 → Uint8Array（共享单点：src/ts-shared/wasm/loader.ts 的 base64ToBytes）
    this.pvsBits = this.hasPvs
      ? base64ToBytes(data.pvsBitsBase64)
      : new Uint8Array(0);
    if (typeof data.leafAmbientB64 === 'string' && data.leafAmbientB64.length > 0) {
      const decoded = base64ToBytes(data.leafAmbientB64);
      this.leafAmbient = decoded.length === this.leaves.length * 25 ? decoded : null;
    } else {
      this.leafAmbient = null;
    }

    const nCount = this.nodes.length;
    const nodePlanes = new Float32Array(nCount * 4);
    const nodeChildren = new Int32Array(nCount * 2);
    for (let i = 0; i < nCount; i++) {
      const n = this.nodes[i];
      if (!n) continue;
      nodePlanes[i * 4] = n.normal[0];
      nodePlanes[i * 4 + 1] = n.normal[1];
      nodePlanes[i * 4 + 2] = n.normal[2];
      nodePlanes[i * 4 + 3] = n.dist;
      nodeChildren[i * 2] = n.children[0];
      nodeChildren[i * 2 + 1] = n.children[1];
    }
    const lCount = this.leaves.length;
    const leafClusters = new Int32Array(lCount);
    for (let i = 0; i < lCount; i++) {
      leafClusters[i] = this.leaves[i]?.cluster ?? -1;
    }
    this.nodePlanes = nodePlanes;
    this.nodeChildren = nodeChildren;
    this.leafClusters = leafClusters;
  }

  /** 返回扁平化 BSP 树供 Worker 并行 PVS 采样；无有效 PVS 时返回 null。 */
  getFlatBspTree(): FlatBspTree | null {
    if (!this.hasPvs || this.nodes.length === 0) return null;
    return {
      nodePlanes: this.nodePlanes,
      nodeChildren: this.nodeChildren,
      leafClusters: this.leafClusters,
    };
  }

  // BSP 树遍历：找到 pos 所在的 leaf

  /** 从索引 0 起沿 BSP 树下行，返回命中 leaf 的下标。 */
  private findLeaf(pos: PvsVec3): number {
    const nodeCount = this.nodes.length;
    if (nodeCount === 0) {
      return -1;
    }

    let nodeIdx = 0;
    // 深度上限：损坏的 BSP 树若自成环，靠它跳出循环
    let maxDepth = 0;
    const MAX_DEPTH = 256;
    const planes = this.nodePlanes;
    const children = this.nodeChildren;
    const px = pos.x;
    const py = pos.y;
    const pz = pos.z;

    while (nodeIdx >= 0 && maxDepth < MAX_DEPTH) {
      maxDepth++;
      if (nodeIdx >= nodeCount || !this.nodes[nodeIdx]) {
        return -1;
      }

      const pBase = nodeIdx * 4;
      const d =
        planes[pBase] * px +
        planes[pBase + 1] * py +
        planes[pBase + 2] * pz -
        planes[pBase + 3];

      // front（d > 0）→ children[0]，back（d <= 0）→ children[1]
      const childIdx = d > 0 ? children[nodeIdx * 2] : children[nodeIdx * 2 + 1];

      if (childIdx < 0) {
        // 负数表示 leaf：~childIdx 取 leaf 索引
        return ~childIdx;
      }
      nodeIdx = childIdx;
    }

    return -1;
  }

  // PVS 位图解码

  /** 解出 `cluster` 这一行的可见集。 */
  private decodePvsRow(cluster: number): Set<number> {
    const visible = new Set<number>();
    if (cluster < 0 || cluster >= this.clusterCount) {
      return visible;
    }

    // 自身总是可见
    visible.add(cluster);

    const rowStart = cluster * this.bytesPerRow;
    if (rowStart + this.bytesPerRow > this.pvsBits.length) {
      return visible; // 边界保护
    }

    // 遍历该行的每个字节
    for (let byteIdx = 0; byteIdx < this.bytesPerRow; byteIdx++) {
      const byte = this.pvsBits[rowStart + byteIdx];
      if (byte === 0) {
        continue;
      }
      // 检查每个位
      for (let bit = 0; bit < 8; bit++) {
        if ((byte & (1 << bit)) !== 0) {
          const targetCluster = byteIdx * 8 + bit;
          if (targetCluster < this.clusterCount) {
            visible.add(targetCluster);
          }
        }
      }
    }

    return visible;
  }

  // 公共 API

  /** 用相机位置推进 PVS 状态。 */
  update(pos: PvsVec3): boolean {
    this.lastCheckPos.x = pos.x;
    this.lastCheckPos.y = pos.y;
    this.lastCheckPos.z = pos.z;

    if (!this.hasPvs) {
      return false;
    }

    const leafIdx = this.findLeaf(pos);
    if (leafIdx < 0 || leafIdx >= this.leaves.length) {
      return false;
    }

    const leaf = this.leaves[leafIdx];
    const newCluster = leaf.cluster;

    if (newCluster === this.currentCluster) {
      return false; // cluster 未变，无需重算
    }

    // 激进模式：落在固体 leaf（cluster < 0）时保持上次有效可见集，避免穿墙瞬间闪变；
    // 仅当从未有过有效 cluster 时维持 -1（此时上层会跳过 PVS）。
    if (newCluster < 0) {
      return false;
    }

    // 全零行 = 该 cluster 的 PVS 数据缺失（部分第三方编译器会留空）；直接采信会把整张图剔黑，
    // 所以当作「本帧无判定」处理：保留上一次的可见集与 currentCluster，退回保守可见。
    const decoded = this.decodePvsRow(newCluster);
    if (decoded.size === 0) {
      return false;
    }

    this.currentCluster = newCluster;
    this.visibleSet = decoded;
    this.rowDirty = true;
    this.rowVersionNum++;
    return true;
  }

  /** 取世界坐标点所在 leaf 的 cluster，不做可见性判定。 */
  getClusterAt(pos: PvsVec3): number {
    if (!this.hasPvs) {
      return -1;
    }
    const leafIdx = this.findLeaf(pos);
    if (leafIdx < 0 || leafIdx >= this.leaves.length) {
      return -1;
    }
    return this.leaves[leafIdx].cluster;
  }

  /** 取世界坐标点附近的 cluster：点落在固体 leaf 时，用 6 方向偏移再找一次。 */
  getClusterNear(pos: PvsVec3, radius = 24): number {
    const direct = this.getClusterAt(pos);
    if (direct >= 0) return direct;
    if (!this.hasPvs) return -1;
    // 由近到远扫：半径只到 72 时，站在窗框/门套/装饰 brush 里的相机（眼睛落在固体 leaf）就找不到房间 ⇒ 调用方只能整帧关掉 PVS，于是 18k 内的其他关卡区域全画出来。
    const probe = this.nearProbe;
    for (const scale of NEAR_RADIUS_SCALES) {
      const r = radius * scale;
      for (const dir of NEAR_DIRECTIONS) {
        probe.x = pos.x + dir[0] * r;
        probe.y = pos.y + dir[1] * r;
        probe.z = pos.z + dir[2] * r;
        const c = this.getClusterAt(probe);
        if (c >= 0) return c;
      }
    }
    return -1;
  }

  /** 直接把可见集切到指定 cluster（世界坐标定位失败时的兜底入口）。 */
  updateToCluster(clusterId: number): boolean {
    if (!this.hasPvs || clusterId < 0 || clusterId >= this.clusterCount) {
      return false;
    }
    if (clusterId === this.currentCluster) {
      return true;
    }
    const decoded = this.decodePvsRow(clusterId);
    if (decoded.size === 0) {
      return false;
    }
    this.currentCluster = clusterId;
    this.visibleSet = decoded;
    this.rowDirty = true;
    this.rowVersionNum++;
    return true;
  }

  /** 查 cluster 是否在当前可见集内。 */
  isVisible(clusterId: number): boolean {
    if (!this.hasPvs || clusterId < 0) {
      return true; // 无 PVS 或无效 cluster → 全部可见
    }
    if ((globalThis as { __vbspPvsCullAll?: boolean }).__vbspPvsCullAll === true) {
      return false;
    }
    return this.visibleSet.has(clusterId);
  }

  /** 当前可见集的稠密位图（下标 = cluster id，1 = 可见），复用同一块缓冲。 */
  /** 当前 `visibleRow` 对应的递增版本号，供消费侧 O(1) 判断可见集是否未变。 */
  get visibleRowVersion(): number {
    return this.rowVersionNum;
  }

  visibleRow(): Uint8Array | null {
    if (!this.hasPvs) {
      return null;
    }
    const cullAll = (globalThis as { __vbspPvsCullAll?: boolean }).__vbspPvsCullAll === true;
    if (!cullAll && this.visibleSet.size === 0) {
      return null;
    }
    if (cullAll !== this.rowBuiltCullAll) {
      this.rowDirty = true;
      this.rowVersionNum++;
    }
    if (!this.rowDirty && this.rowCache && this.rowCache.length === this.clusterCount) {
      return this.rowCache;
    }
    let row = this.rowCache;
    if (!row || row.length !== this.clusterCount) {
      row = new Uint8Array(this.clusterCount);
      this.rowCache = row;
    } else {
      row.fill(0);
    }
    if (!cullAll) {
      for (const c of this.visibleSet) {
        if (c >= 0 && c < row.length) row[c] = 1;
      }
    }
    this.rowDirty = false;
    this.rowBuiltCullAll = cullAll;
    return row;
  }

  /** 查 face 所属的首个 cluster（静态映射，与相机位置无关）。 */
  getFaceCluster(faceIndex: number): number {
    if (faceIndex < 0 || faceIndex >= this.faceClusters.length) {
      return -1;
    }
    return this.faceClusters[faceIndex];
  }

  /** 遍历 `LUMP_LEAFFACES` 中引用该 face 的全部非固体 cluster（零分配；无 CSR 数据时回退单簇）。 */
  forEachFaceCluster(faceIndex: number, fn: (cluster: number) => void): void {
    if (faceIndex < 0) return;
    const offsets = this.faceClusterOffsets;
    const ids = this.faceClusterIds;
    if (offsets && ids && faceIndex + 1 < offsets.length) {
      const start = offsets[faceIndex];
      const end = Math.min(offsets[faceIndex + 1], ids.length);
      for (let i = start; i < end; i++) {
        const c = ids[i];
        if (c >= 0) fn(c);
      }
      return;
    }
    if (faceIndex < this.faceClusters.length) {
      const c = this.faceClusters[faceIndex];
      if (c >= 0) fn(c);
    }
  }

  /** 诊断：某个 cluster 覆盖的空间范围（由同 cluster 的 leaf AABB 合并而来）。 */
  clusterBounds(cluster: number): { count: number; min: [number, number, number]; max: [number, number, number] } | null {
    if (cluster < 0) return null;
    let count = 0;
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const leaf of this.leaves) {
      if (leaf.cluster !== cluster) continue;
      count++;
      for (let i = 0; i < 3; i++) {
        if (leaf.mins[i] < min[i]) min[i] = leaf.mins[i];
        if (leaf.maxs[i] > max[i]) max[i] = leaf.maxs[i];
      }
    }
    return count > 0 ? { count, min, max } : null;
  }

  /** 诊断：解码任意 cluster 的 PVS 行（不改变当前可见集）。 */
  visibleClustersOf(cluster: number): number[] {
    return [...this.decodePvsRow(cluster)];
  }

  /** 遍历 `cluster` 这一行的可见 cluster（装载期一次性预算负载表用；零 `Set` 分配）。 */
  forEachVisibleCluster(cluster: number, fn: (target: number) => void): boolean {
    if (!this.hasPvs || cluster < 0 || cluster >= this.clusterCount) {
      return false;
    }

    // 自身总是可见（同 decodePvsRow 的第一行）
    fn(cluster);

    const rowStart = cluster * this.bytesPerRow;
    if (rowStart + this.bytesPerRow > this.pvsBits.length) {
      return true; // 边界保护：越界行只可见自身
    }

    for (let byteIdx = 0; byteIdx < this.bytesPerRow; byteIdx++) {
      const byte = this.pvsBits[rowStart + byteIdx];
      if (byte === 0) {
        continue;
      }
      for (let bit = 0; bit < 8; bit++) {
        if ((byte & (1 << bit)) === 0) {
          continue;
        }
        const targetCluster = byteIdx * 8 + bit;
        if (targetCluster !== cluster && targetCluster < this.clusterCount) {
          fn(targetCluster);
        }
      }
    }

    return true;
  }

  /** 取状态快照。 */
  getStats(): PvsStats {
    return {
      currentCluster: this.currentCluster,
      visibleCount: this.visibleSet.size,
      totalClusters: this.clusterCount,
      hasPvs: this.hasPvs,
      lastCheckPos: { ...this.lastCheckPos },
    };
  }

  /** 是否持有可用 PVS数据（`clusterCount > 0` 且位图非空）。 */
  get enabled(): boolean {
    return this.hasPvs;
  }

  /** 当前 cluster id。消费点：debug 的 HUD cluster 显示、game 的剔除前置条件。未成功更新过时为 -1。 */
  get currentClusterId(): number {
    return this.currentCluster;
  }

  /** 地图的 cluster 总数（= PVS 位索引上界；无 PVS 数据时为 0）。 */
  get totalClusterCount(): number {
    return this.clusterCount;
  }

  /** 是否带有紧凑 leaf ambient cube 数据，用于动态实体运行期实时环境光重采。 */
  hasLeafAmbient(): boolean {
    return this.leafAmbient !== null && this.nodes.length > 0;
  }

  /** 当前地图是否带 WorldLights（prop cube 已走 lit 路径，与 raw fallback 的 gain 解耦）。 */
  hasWorldLights(): boolean {
    return this.worldLights.length > 0;
  }

  /** 按世界坐标（Y-up）从 BSP 树定位所在 leaf，解码 6 面线性 RGB ambient cube 写入 `out`（长度 >= 18）。 */
  getAmbientCubeAt(pos: PvsVec3, out: Float32Array): boolean {
    if (!this.leafAmbient || this.nodes.length === 0 || out.length < 18) {
      return false;
    }
    const li = this.findLeaf(pos);
    if (li < 0 || li >= this.leaves.length || this.leaves[li].isSolid) {
      return false;
    }
    const off = li * 25;
    if (this.leafAmbient[off] === 0) {
      return false;
    }
    for (let j = 0; j < 6; j++) {
      const foff = off + 1 + j * 4;
      const exp = (this.leafAmbient[foff + 3] << 24) >> 24;
      const scale = Math.pow(2, exp);
      out[j * 3] = this.leafAmbient[foff] * scale;
      out[j * 3 + 1] = this.leafAmbient[foff + 1] * scale;
      out[j * 3 + 2] = this.leafAmbient[foff + 2] * scale;
    }
    return true;
  }

  /**
   * 与 [`getAmbientCubeAt`] 相同的 leaf ambient 结果，再叠加所在 leaf 可见的 WorldLights 点光/天光。
   * 世界光坐标是 Source Z-up；入参 pos 为 Three.js Y-up，换算为 Source [z,x,y] 后参与计算。
   */
  getLitAmbientCubeAt(pos: PvsVec3, out: Float32Array): boolean {
    if (!this.getAmbientCubeAt(pos, out)) {
      return false;
    }
    if (this.worldLights.length === 0) {
      return true;
    }
    const li = this.findLeaf(pos);
    const leaf = li >= 0 ? this.leaves[li] : undefined;
    const targetCluster = leaf?.cluster ?? -1;
    const leafFlags = leaf?.flags ?? 0;
    const px = pos.z;
    const py = pos.x;
    const pz = pos.y;
    const candidates: Array<{
      strength: number;
      index: number;
      dx: number;
      dy: number;
      dz: number;
      r: number;
      g: number;
      b: number;
    }> = [];

    for (let i = 0; i < this.worldLights.length; i++) {
      const light = this.worldLights[i];
      if (light.style !== 0) continue;
      if (light.kind === WORLD_LIGHT_POINT || light.kind === WORLD_LIGHT_SPOTLIGHT) {
        if (!this.pvsAllowsWorldLight(targetCluster, light.cluster)) continue;
        const dx = light.origin[0] - px;
        const dy = light.origin[1] - py;
        const dz = light.origin[2] - pz;
        const distSq = dx * dx + dy * dy + dz * dz;
        const radius = light.radius >= 1 ? light.radius : computeWorldLightRadius(light, false);
        if (distSq > radius * radius) continue;
        const dist = Math.sqrt(distSq);
        if (dist < 1e-4) continue;
        const attenuation =
          light.constantAttn + light.linearAttn * dist + light.quadraticAttn * distSq;
        if (attenuation <= 1e-12) continue;
        let falloff = 1 / attenuation;
        if (light.kind === WORLD_LIGHT_SPOTLIGHT) {
          const { stopdot, stopdot2, exponent, normal } = light;
          if (stopdot === undefined || stopdot2 === undefined || exponent === undefined) continue;
          const cosine = -(dx * normal[0] + dy * normal[1] + dz * normal[2]) / dist;
          if (cosine < stopdot2) continue;
          if (cosine < stopdot) {
            falloff *= Math.pow((cosine - stopdot2) / (stopdot - stopdot2), Math.max(0, exponent));
          }
        }
        const peak = Math.max(light.intensity[0], light.intensity[1], light.intensity[2]);
        const strength = peak * falloff;
        if (strength < WORLD_LIGHT_MIN_CONTRIBUTION) continue;
        if (!this.isSegmentUnoccluded(px, py, pz, light.origin[0], light.origin[1], light.origin[2])) continue;
        candidates.push({
          strength,
          index: i,
          dx: dx / dist,
          dy: dy / dist,
          dz: dz / dist,
          r: light.intensity[0] * falloff,
          g: light.intensity[1] * falloff,
          b: light.intensity[2] * falloff,
        });
      } else if (light.kind === WORLD_LIGHT_SKYLIGHT) {
        if ((leafFlags & LEAF_SKY_FLAGS) === 0) continue;
        const nx = light.normal[0];
        const ny = light.normal[1];
        const nz = light.normal[2];
        const lenSq = nx * nx + ny * ny + nz * nz;
        if (lenSq <= 1e-12) continue;
        const len = Math.sqrt(lenSq);
        const ux = -nx / len;
        const uy = -ny / len;
        const uz = -nz / len;
        // leaf.flags 只做快速淘汰；还要沿 -normal 做真实遮挡射线（命中天空侧才算见到 sky）。
        if (this.skyOccluderSides === null || !this.isSkyVisibleFrom(px, py, pz, ux, uy, uz)) continue;
        const peak = Math.max(light.intensity[0], light.intensity[1], light.intensity[2]);
        const strength = peak * SKYLIGHT_SCALE;
        if (strength < WORLD_LIGHT_MIN_CONTRIBUTION) continue;
        candidates.push({
          strength,
          index: i,
          dx: ux,
          dy: uy,
          dz: uz,
          r: light.intensity[0] * SKYLIGHT_SCALE,
          g: light.intensity[1] * SKYLIGHT_SCALE,
          b: light.intensity[2] * SKYLIGHT_SCALE,
        });
      }
    }
    candidates.sort((a, b) => (b.strength - a.strength) || (a.index - b.index));
    const limit = Math.min(candidates.length, MAX_WORLD_LIGHTS);
    for (let k = 0; k < limit; k++) {
      const c = candidates[k];
      for (let face = 0; face < 6; face++) {
        const n = WORLD_LIGHT_FACE_NORMALS[face];
        const weight = worldLightAngleWeight(n[0] * c.dx + n[1] * c.dy + n[2] * c.dz);
        if (weight <= 0) continue;
        out[face * 3] += weight * c.r;
        out[face * 3 + 1] += weight * c.g;
        out[face * 3 + 2] += weight * c.b;
      }
    }
    return true;
  }

  /** 与 Rust `Bsp::segment_unoccluded` 同算法：检测线段是否穿过任一实心 brush；无遮挡数据时放行。 */
  private isSegmentUnoccluded(
    px: number, py: number, pz: number,
    qx: number, qy: number, qz: number,
  ): boolean {
    const offsets = this.skyOccluderOffsets;
    const sides = this.skyOccluderSides;
    if (!offsets || !sides || offsets.length < 2) return true;
    const dx = qx - px;
    const dy = qy - py;
    const dz = qz - pz;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (!(distSq > 1e-8)) return true;
    const dist = Math.sqrt(distSq);
    const inv = 1 / dist;
    const ux = dx * inv;
    const uy = dy * inv;
    const uz = dz * inv;
    const eps = Math.min(1, dist * 0.01);
    for (let b = 0; b + 1 < offsets.length; b++) {
      const start = offsets[b];
      const end = offsets[b + 1];
      if (end <= start || end * 5 > sides.length) continue;
      let tEnter = -Infinity;
      let tExit = Infinity;
      let overlaps = true;
      for (let s = start; s < end; s++) {
        const base = s * 5;
        const nx = sides[base];
        const ny = sides[base + 1];
        const nz = sides[base + 2];
        const planeDist = sides[base + 3];
        const denom = nx * ux + ny * uy + nz * uz;
        const numer = planeDist - (nx * px + ny * py + nz * pz);
        if (Math.abs(denom) < 1e-20) {
          if (numer < 0) { overlaps = false; break; }
          continue;
        }
        const t = numer / denom;
        if (denom < 0) {
          if (t > tEnter) tEnter = t;
        } else if (t < tExit) {
          tExit = t;
        }
        if (tEnter > tExit) { overlaps = false; break; }
      }
      if (overlaps && tExit > eps && tEnter < dist - eps) return false;
    }
    return true;
  }

  /**
   * 与 Rust `Bsp::sky_visible_from` 同算法：对每个实心 brush 凸体做射线裁剪（内部满足 `n·x <= d`），
   * 取所有 brush 的最近进入点；只有该进入侧是天空才返回 true。起点在实心 brush 内 → false；
   * 没有遮挡数据或射线没命中任何实心 brush → false（fail-closed）。坐标均为 Source Z-up。
   */
  private isSkyVisibleFrom(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
  ): boolean {
    const offsets = this.skyOccluderOffsets;
    const sides = this.skyOccluderSides;
    if (!offsets || !sides || offsets.length < 2) return false;
    const lenSq = dx * dx + dy * dy + dz * dz;
    if (!(lenSq > 1e-12)) return false;
    const inv = 1 / Math.sqrt(lenSq);
    const ux = dx * inv;
    const uy = dy * inv;
    const uz = dz * inv;
    let bestT = Infinity;
    let bestIsSky = false;
    for (let b = 0; b + 1 < offsets.length; b++) {
      const start = offsets[b];
      const end = offsets[b + 1];
      if (end <= start || end * 5 > sides.length) continue;
      let tEnter = -Infinity;
      let tExit = Infinity;
      let enterIsSky = false;
      let overlaps = true;
      for (let s = start; s < end; s++) {
        const base = s * 5;
        const nx = sides[base];
        const ny = sides[base + 1];
        const nz = sides[base + 2];
        const dist = sides[base + 3];
        const denom = nx * ux + ny * uy + nz * uz;
        const numer = dist - (nx * px + ny * py + nz * pz);
        if (Math.abs(denom) < 1e-20) {
          if (numer < 0) { overlaps = false; break; }
          continue;
        }
        const t = numer / denom;
        if (denom < 0) {
          if (t > tEnter) { tEnter = t; enterIsSky = sides[base + 4] > 0.5; }
        } else if (t < tExit) {
          tExit = t;
        }
        if (tEnter > tExit) { overlaps = false; break; }
      }
      if (!overlaps || tExit < 0) continue;
      if (tEnter < 0) return false;
      if (tEnter < bestT) { bestT = tEnter; bestIsSky = enterIsSky; }
    }
    return bestIsSky;
  }

  /** 目标 cluster 的 PVS 明确不可见时返回 false；无 PVS 或簇号无效时按未知放行。 */
  private pvsAllowsWorldLight(targetCluster: number, lightCluster: number): boolean {
    if (
      !this.hasPvs
      || targetCluster < 0
      || targetCluster >= this.clusterCount
      || lightCluster < 0
      || lightCluster >= this.clusterCount
    ) {
      return true;
    }
    const rowStart = targetCluster * this.bytesPerRow;
    if (rowStart + this.bytesPerRow > this.pvsBits.length) {
      return true;
    }
    const byte = this.pvsBits[rowStart + (lightCluster >> 3)];
    return (byte & (1 << (lightCluster & 7))) !== 0;
  }

  /** 当前可见集的元素个数。本仓零调用点（同数据可从 `getStats.visibleCount` 取）。 */
  get visibleClusterCount(): number {
    return this.visibleSet.size;
  }
}
