/** PVS cluster 负载预算表（装载期一次性预计算）与运行期速度前瞻采样。 */

/** 装载期只需这四个成员的 PVS 查询面（`PvsManager` 结构性满足）。 */
export interface ClusterLoadPvsQuery {
  /** 是否持有可用 PVS 数据（`PvsManager.enabled`）。false 时无法建表。 */
  enabled: boolean;
  /** cluster 总数（`PvsManager.totalClusterCount`），也是位图位索引上界。 */
  totalClusterCount: number;
  /** 世界坐标 → cluster（`PvsManager.getClusterAt`）。 */
  getClusterAt(p: { x: number; y: number; z: number }): number;
  /** 遍历某个 cluster 的可见集（`PvsManager.forEachVisibleCluster`）。返回 false = 入参无效/无 PVS；true = 至少回调了自身。 */
  forEachVisibleCluster(cluster: number, fn: (c: number) => void): boolean;
}

/** 装载期 `VisibilityController.items` 的最小形状：只要三角形数与材质。 */
export interface ClusterLoadItemLike {
  mesh: {
    geometry?: {
      /** 索引几何：`index.count / 3` 即三角形数（装水/合并块的常见形态）。 */
      index?: { count: number } | null;
      /** 非索引几何：退回 `position.count / 3`。 */
      attributes?: { position?: { count: number } };
    };
    /** 单个材质或材质数组；只读 `userData.vbsp_water` 与两个注入标志。 */
    material?: unknown;
  };
  /** 该块覆盖的 cluster（装载期一次性算定；空数组 = 整块落在固体/虚空里）。 */
  clusterIds: readonly number[];
}

/** 每 cluster 的静态负载预算（下标 = cluster id）。 */
export interface ClusterLoadTable {
  /** 数组长度（= 建表时的 `pvs.totalClusterCount`）。 */
  clusterCount: number;
  /** 从该 cluster 的 PVS 行能看到的全部块加权三角形数之和（含自身）。 */
  loadScore: Float32Array;
  /** 同一可见集里是否含水/折射材质（1 = 是）。水面 RT 是最贵的一档，单独标记。 */
  hasWater: Uint8Array;
  /** 非零 `loadScore` 的中位数分位；全零负载时为 0。 */
  p50: number;
  /** 非零 `loadScore` 的 85% 分位；全零负载时为 0。 */
  p85: number;
  /** 全表最大 `loadScore`；全零负载时为 0。 */
  maxScore: number;
  /** 建表耗时（ms，装载期一次性；`performance` 不可用时记 0）。 */
  buildMs: number;
}

/** 速度前瞻采样结果（每帧一份，供预算控制器门控）。 */
export interface LookaheadSample {
  /** 当前 cluster（`curClusterHint` 优先，否则由相机位置定位）；-1 = 定位不到。 */
  curCluster: number;
  /** 前方探针命中的最重 cluster（未探针命中时等于 `curCluster`）。 */
  aheadCluster: number;
  /** 当前 cluster 的负载分。 */
  curScore: number;
  /** 前方最重 cluster 的负载分（不与 `curScore` 取大：可能低于当前）。 */
  aheadScore: number;
  /** `max(curScore, aheadScore) / max(curScore, p50)` 钳到 [1, 2.5]。 */
  ratio: number;
  /** 负载压力 [0, 1]：绝对分位与跃升比取大，上层据此判「是否重载区」。 */
  pressure: number;
  /** 前方最重 cluster 的可见集里是否含水。 */
  aheadHasWater: boolean;
}

/** 三角形数归一化除数：2500 个三角形约等于 1 个「标准块」的权重。 */
const TRIS_PER_UNIT = 2500;
/** 含水/折射材质的额外权重：水面 RT + 折射要多渲一遍全场景，实测最贵。 */
const WATER_WEIGHT_BONUS = 2.5;
/** 前瞻最小速度（HU/s）：低于它不做速度探针，静止/慢速时零开销且不误报。 */
const LOOKAHEAD_MIN_SPEED = 150;
/** 近探针距离：速度 × 0.06（约 5~6 帧的位移），上限 350 HU。 */
const PROBE_NEAR_PER_SPEED = 0.06;
const PROBE_NEAR_MAX = 350;
/** 远探针距离：速度 × 0.14（约 12~15 帧），上限 700 HU。 */
const PROBE_FAR_PER_SPEED = 0.14;
const PROBE_FAR_MAX = 700;
/** `ratio` 钳制区间：1 = 无跃升，2.5 = 极端跃升（再大对预算没有区分度）。 */
const RATIO_MIN = 1;
const RATIO_MAX = 2.5;
/** 跃升压力：ratio 从 1.15 起算，1.5 到顶。 */
const JUMP_RATIO_ONSET = 1.15;
const JUMP_RATIO_SPAN = 0.35;
/** 分母下限：全图零负载时避免 0/0 与 Infinity。 */
const SCORE_EPSILON = 1e-3;

/** 探针坐标复用对象：`sampleLookaheadLoad` 每帧最多写两次，不新建向量。 */
const _probePos = { x: 0, y: 0, z: 0 };

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 最近秩分位（`sorted` 升序、`q` ∈ [0, 1]）；空数组（全零负载）返回 0。 */
function percentile(sorted: readonly number[], q: number): number {
  const n = sorted.length;
  if (n === 0) {
    return 0;
  }
  return sorted[Math.min(n - 1, Math.floor((n - 1) * q))];
}

/** 块的三角形数：优先索引几何，其次非索引 position；都没有按 0 计。 */
function meshTriangleCount(mesh: ClusterLoadItemLike['mesh']): number {
  const geometry = mesh.geometry;
  if (!geometry) {
    return 0;
  }
  const index = geometry.index;
  if (index && Number.isFinite(index.count) && index.count > 0) {
    return index.count / 3;
  }
  const position = geometry.attributes?.position;
  if (position && Number.isFinite(position.count) && position.count > 0) {
    return position.count / 3;
  }
  return 0;
}

/** 单个材质是否打了水面/折射标记（glTF `extras.vbsp_water` + `water.ts` 的两个注入标志）。 */
function materialIsWater(material: unknown): boolean {
  if (!material || typeof material !== 'object') {
    return false;
  }
  const m = material as {
    userData?: { vbsp_water?: unknown } | undefined;
    __vbspWaterInject?: boolean;
    __vbspRefractInject?: boolean;
  };
  if (m.userData && m.userData.vbsp_water != null) {
    return true;
  }
  return m.__vbspWaterInject === true || m.__vbspRefractInject === true;
}

/** 材质槽（单个或数组）里只要有水面/折射材质就算含水。 */
function meshHasWaterMaterial(material: unknown): boolean {
  if (Array.isArray(material)) {
    for (const m of material) {
      if (materialIsWater(m)) {
        return true;
      }
    }
    return false;
  }
  return materialIsWater(material);
}

/** 装载期建表：`loadScore[c]` = 从 `c` 的 PVS 行看得到的全部块的加权三角形数之和。 */
export function buildClusterLoadTable(
  pvs: ClusterLoadPvsQuery | null,
  items: readonly ClusterLoadItemLike[],
): ClusterLoadTable | null {
  if (!pvs || !pvs.enabled || pvs.totalClusterCount <= 0 || items.length === 0) {
    return null;
  }
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const clusterCount = pvs.totalClusterCount;

  // ① 每块自身的直接负载（不含 PVS 放大）
  const directScore = new Float32Array(clusterCount);
  const directWater = new Uint8Array(clusterCount);
  const unique: number[] = [];
  for (const item of items) {
    const tris = meshTriangleCount(item.mesh);
    const water = meshHasWaterMaterial(item.mesh.material);
    unique.length = 0;
    for (const c of item.clusterIds) {
      if (c >= 0 && c < clusterCount && unique.indexOf(c) < 0) {
        unique.push(c);
      }
    }
    if (unique.length === 0) {
      continue; // 整块落在固体/虚空里，不参与负载
    }
    const w =
      (1 + tris / TRIS_PER_UNIT + (water ? WATER_WEIGHT_BONUS : 0)) / Math.sqrt(unique.length);
    for (const c of unique) {
      directScore[c] += w;
      if (water) {
        directWater[c] = 1;
      }
    }
  }

  // ② 沿 PVS 行把直接负载摊到「站在该 cluster 能看到什么」
  const loadScore = new Float32Array(clusterCount);
  const hasWater = new Uint8Array(clusterCount);
  // 单个闭包 + 外部可变累加器：避免逐 cluster 新建闭包（几千个 cluster 就是几千次分配）。
  let sum = 0;
  let water = 0;
  const accumulate = (vis: number): void => {
    sum += directScore[vis];
    if (directWater[vis] === 1) {
      water = 1;
    }
  };
  for (let c = 0; c < clusterCount; c++) {
    sum = 0;
    water = 0;
    if (pvs.forEachVisibleCluster(c, accumulate)) {
      loadScore[c] = sum;
      hasWater[c] = water;
    } else {
      // 该行数据缺失/入参无效：退回仅自身，不把整张图判成零负载
      loadScore[c] = directScore[c];
      hasWater[c] = directWater[c];
    }
  }

  // ③ 非零负载的分位（全零时均为 0）
  const nonZero: number[] = [];
  let maxScore = 0;
  for (let c = 0; c < clusterCount; c++) {
    const s = loadScore[c];
    if (s > 0) {
      nonZero.push(s);
    }
    if (s > maxScore) {
      maxScore = s;
    }
  }
  nonZero.sort((a, b) => a - b);
  const p50 = percentile(nonZero, 0.5);
  const p85 = percentile(nonZero, 0.85);
  const buildMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;

  return { clusterCount, loadScore, hasWater, p50, p85, maxScore, buildMs };
}

/** 运行期速度前瞻：沿速度方向取近/远两个探针，返回「当前 vs 前方」的负载压力。 */
export function sampleLookaheadLoad(
  table: ClusterLoadTable,
  pvs: ClusterLoadPvsQuery,
  pos: { x: number; y: number; z: number },
  vel: { x: number; y: number; z: number },
  curClusterHint = -1,
): LookaheadSample {
  const clusterCount = table.clusterCount;
  const curCluster = curClusterHint >= 0 ? curClusterHint : pvs.getClusterAt(pos);
  const curValid = curCluster >= 0 && curCluster < clusterCount;
  const curScore = curValid ? table.loadScore[curCluster] : 0;
  let aheadCluster = curCluster;
  let aheadScore = curScore;
  let aheadHasWater = curValid && table.hasWater[curCluster] === 1;

  const speed = Math.hypot(vel.x, vel.y, vel.z);
  if (speed >= LOOKAHEAD_MIN_SPEED) {
    const inv = 1 / speed;
    const nx = vel.x * inv;
    const ny = vel.y * inv;
    const nz = vel.z * inv;
    const nearDist = Math.min(PROBE_NEAR_MAX, speed * PROBE_NEAR_PER_SPEED);
    const farDist = Math.min(PROBE_FAR_MAX, speed * PROBE_FAR_PER_SPEED);
    for (let i = 0; i < 2; i++) {
      const dist = i === 0 ? nearDist : farDist;
      _probePos.x = pos.x + nx * dist;
      _probePos.y = pos.y + ny * dist;
      _probePos.z = pos.z + nz * dist;
      const probe = pvs.getClusterAt(_probePos);
      if (probe < 0 || probe >= clusterCount) {
        continue;
      }
      const probeScore = table.loadScore[probe];
      if (probeScore > aheadScore) {
        aheadScore = probeScore;
        aheadCluster = probe;
        aheadHasWater = table.hasWater[probe] === 1;
      }
    }
  }

  const peak = Math.max(curScore, aheadScore);
  const denom = Math.max(curScore, table.p50, SCORE_EPSILON);
  const ratio = clamp(peak / denom, RATIO_MIN, RATIO_MAX);
  const span = Math.max(table.p85 - table.p50, SCORE_EPSILON);
  const absP = clamp((peak - table.p50) / span, 0, 1);
  const jumpP = clamp((ratio - JUMP_RATIO_ONSET) / JUMP_RATIO_SPAN, 0, 1);
  const pressure = Math.max(absP, jumpP);

  return { curCluster, aheadCluster, curScore, aheadScore, ratio, pressure, aheadHasWater };
}
