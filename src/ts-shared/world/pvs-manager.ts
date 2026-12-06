/**
 * PVS 可见性管理器：把 `parse_pvs_data` 的 JSON 变成运行时可查询的可见集。
 *
 * ## 定位
 * 上游：`src/ts-shared/phys/world-builder.ts` 的 `buildWorldBundle` 调 `proc.parse_pvs_data()`
 * 取出 `pvsJson`（坐标已由 Rust 侧旋转为 Y-up）。
 * 构造点：`apps/debug/src/renderer/renderer-main.ts` 与
 * `apps/game/src/renderer/renderer-main.ts` 各持一个实例。
 *
 * ## 成员的实际消费面（实测调用点）
 * - `getClusterAt`：`visibility-controller.ts` 的 `assignClusters`（三端共用的块→cluster
 *   7 点采样映射）、`render-session.ts` 的 `meshInCluster` 命中检测，以及装配时按天空
 *   相机 origin 定位 cluster（`assemble-scene.ts`）
 * - `update` / `isVisible` / `enabled`：**只有 game** 调用（`ENABLE_PVS` 为真时每帧刷新，
 *   再按「任一 cluster 可见即整块可见」剔除）
 * - `currentClusterId` / `getStats`：debug 的 HUD 读数
 * - **零调用点**：`getFaceCluster`、`visibleClusterCount`
 *
 * ## 关键不变量
 * - `update(pos)` 只在「新 cluster 有效且与当前不同」时返回 `true`，其余分支一律 `false`
 * - 落在固体 leaf（`cluster < 0`）时**保留上次可见集**，不清空——避免穿墙瞬间闪变
 * - 可见集恒含自身 cluster（`decodePvsRow` 先加自身）
 * - debug 侧不调 `update`，故那边 `currentClusterId` 恒为 -1、`getStats().visibleCount` 恒为 0
 *
 * ## 边界与容错
 * - `findLeaf` 有深度上限，遇环 / 坏索引 / 空节点表一律返回 -1
 * - `decodePvsRow` 行越界时退化为「只可见自身」
 * - `isVisible` 在无 PVS 或 `clusterId < 0` 时一律返回 `true`（取保守方向）
 * - 本文件无测试文件
 */

import type { WasmPvsData, WasmPvsNode, WasmPvsLeaf } from './types.js';
import { base64ToBytes } from '../wasm/loader.js';

/**
 * 相机位置入参。只要求结构等价 `{x;y;z}`，故不引入共享向量类型——各工程传自己的
 * `Vec3`（`apps/debug/src/physics/math/vec3.ts`）/ `Vec3Like`（`apps/game/src/world/types.ts`）。
 */
interface PvsVec3 {
  x: number;
  y: number;
  z: number;
}

/**
 * `getClusterNear` 的探测方向（按半径缩放前的单位向量）。顺序与历史实现逐字一致
 * （先 6 轴、再 6 个对角），因为调用方依赖「命中即返回最近的那个非固体 cluster」。
 */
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

// ---------------------------------------------------------------------------
// PvsManager
// ---------------------------------------------------------------------------

/** `getStats()` 的返回形状（纯数据快照，不含方法）。 */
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

/**
 * PVS 可见性管理器。典型用法分两步：
 * 1. 装载后把每个 mesh 的包围盒采样点交给 `getClusterAt`，得到 `clusterIds` 集合；
 * 2. 每帧用相机位置调 `update(pos)`，再以 `isVisible(clusterId)` 判定某个 cluster 是否可见
 *    （`clusterIds` 中任一命中即整块可见）。
 */
export class PvsManager {
  /** BSP 树内部节点（来自 JSON，构造后只读）。 */
  private readonly nodes: WasmPvsNode[];
  /** 叶子列表（原始 BSP 顺序；`findLeaf` 的返回值直接作下标）。 */
  private readonly leaves: WasmPvsLeaf[];
  /** face → cluster 映射（只被 `getFaceCluster` 读；该方法是零调用点成员）。 */
  private readonly faceClusters: number[];
  /** 解码后的 PVS 位图；`hasPvs` 为 false 时是长度 0 的空数组（此时不会被读）。 */
  private readonly pvsBits: Uint8Array;
  /** 每 leaf 25B（valid + 6×RGBExp32）的紧凑环境光表；缺省或长度不符时为 null。 */
  private readonly leafAmbient: Uint8Array | null;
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
  /** `visibleRow()` 的复用缓冲（见该方法注释：逐三角形 PVS 过滤要按下标读）。 */
  private rowCache: Uint8Array | null = null;
  /** `rowCache` 版本号与脏标记：仅在可见集或 `__vbspPvsCullAll` 变化时递增/重建。 */
  private rowVersionNum = 0;
  private rowDirty = true;
  private rowBuiltCullAll = false;
  /** 最近一次 `update` 的入参副本（无论该次更新是否生效）。 */
  private lastCheckPos: PvsVec3 = { x: 0, y: 0, z: 0 };
  /** `getClusterNear` 的复用探测点：每帧只调一次，复用它避免每次探测分配 12×7 个对象。 */
  private readonly nearProbe: PvsVec3 = { x: 0, y: 0, z: 0 };

  /**
   * 解析 JSON 并预解码位图。
   * 只做一次 `base64ToBytes`；`hasPvs` 为 false 时跳过解码并留空数组，后续查询走短路分支。
   * @param wasmJson `parse_pvs_data` 的原始 JSON 字符串。
   */
  constructor(wasmJson: string) {
    const data: WasmPvsData = JSON.parse(wasmJson);

    this.nodes = data.nodes;
    this.leaves = data.leaves;
    this.faceClusters = data.faceClusters;
    this.clusterCount = data.clusterCount;
    this.bytesPerRow = data.bytesPerRow;
    this.hasPvs = data.clusterCount > 0 && data.pvsBitsBase64.length > 0;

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

  // -------------------------------------------------------------------------
  // BSP 树遍历：找到 pos 所在的 leaf
  // -------------------------------------------------------------------------

  /**
   * 从索引 0 起沿 BSP 树下行，返回命中 leaf 的下标。
   *
   * 每步以 `dot(normal, pos) - dist` 定侧：`> 0` 走 `children[0]`（front），`<= 0` 走
   * `children[1]`（back）。子索引为负表示到达 leaf，`~childIdx` 还原出 leaf 下标
   * （`-1 → 0`、`-2 → 1`）。
   *
   * 以下情况返回 -1：节点表为空；当前下标取不到节点（稀疏数组）；循环次数触到
   * `MAX_DEPTH`（防损坏 BSP 形成环时死循环）。
   *
   * @param pos 世界坐标（Y-up）。
   * @returns leaf 下标；-1 表示未能定位。
   */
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

  // -------------------------------------------------------------------------
  // PVS 位图解码
  // -------------------------------------------------------------------------

  /**
   * 解出 `cluster` 这一行的可见集。
   *
   * 先把 `cluster` 自身加入结果（PVS 行不含自身位时也可见）；再做行越界检查——
   * `rowStart + bytesPerRow` 超出位图长度即直接返回「只可见自身」。逐字节跳过 0 值字节，
   * 其余按位取出目标 cluster，并丢弃 `>= clusterCount` 的越界位（行尾填充位）。
   *
   * @param cluster 源 cluster id。
   * @returns 可见 cluster 集合（至少含 `cluster`）；入参越界时返回空集。
   */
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

  // -------------------------------------------------------------------------
  // 公共 API
  // -------------------------------------------------------------------------

  /**
   * 用相机位置推进 PVS 状态。
   *
   * `lastCheckPos` **无条件**刷新（含后面所有失败分支）。只有走到最后两行才会改写
   * `currentCluster` 与 `visibleSet`，此时返回 `true`。返回 `false` 的分支：
   * ① 无 PVS；② leaf 下标无效（-1 或越界）；③ 新 cluster 与当前相同；④ 新 cluster < 0
   * （落在固体 leaf）——该分支**保留**上次可见集与 `currentCluster`，使穿墙瞬间不闪变。
   *
   * 消费方需按返回值决定是否重新应用可见性；仅靠 `isVisible` 查询的调用方也应先调本方法，
   * 否则可见集恒为空（`apps/debug` 即属此情形）。
   *
   * @param pos 相机世界坐标（Y-up）。
   * @returns true 表示 cluster 已变化且可见集已重算。
   */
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

  /**
   * 取世界坐标点所在 leaf 的 cluster，不做可见性判定。
   *
   * 用于把 mesh 的包围盒采样点批量映射成 cluster 集合（`visibility-controller.ts` 的
   * `assignClusters` 7 点采样、`render-session.ts` 的 `meshInCluster` 都是这个用法）。无 PVS、或 leaf 定位失败时返回 -1；命中固体 leaf 时
   * 返回该 leaf 的负值 cluster 原样（调用方按 `>= 0` 过滤）。
   *
   * @param pos 世界坐标（Y-up）。
   * @returns cluster id（-1 = 固体 / 地图外 / 无 PVS）。
   */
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

  /**
   * 取世界坐标点**附近**的 cluster：点落在固体 leaf 时，用 6 方向偏移再找一次。
   *
   * 只给「相机所在 cluster」用（每帧 1 次）。贴墙、站在栏杆/斜坡里、出生点嵌在地板里时，
   * 相机点会落进固体 leaf 得到 -1；上层若退回「上一次有效 cluster」，那个房间可能在地图另一端，
   * 按它的 PVS 行剔块就会把眼前的墙整片剔掉（实测 surf_666 一次丢了 4 个块、画面直接露天空）。
   * 偏移半径取玩家半宽量级，命中即返回最近的那个非固体 cluster。
   *
   * 注意**不要**把它用于批量网格采样（`assignClusters` 的每顶点查询）：那里固体命中很常见，
   * 每次多查 12 个 leaf 会把装载时间拖到秒级。
   *
   * @param pos 世界坐标（Y-up）。
   * @param radius 首个偏移半径（HU），依次尝试 `radius` 与 `radius*3`。
   * @returns cluster id；仍找不到返回 -1。
   */
  getClusterNear(pos: PvsVec3, radius = 24): number {
    const direct = this.getClusterAt(pos);
    if (direct >= 0) return direct;
    if (!this.hasPvs) return -1;
    // 由近到远扫：半径只到 72 时，站在窗框/门套/装饰 brush 里的相机（眼睛落在固体 leaf）
    // 就找不到房间 ⇒ 调用方只能整帧关掉 PVS，于是 18k 内的其他关卡区域全画出来。
    // surf_666 的室内就是这个距离量级（实测最近的有效 cluster 在 +Z 192 HU）。
    // 先试 6 轴，再试 6 个对角方向，取最近命中；仍找不到才放弃。
    // 探测点复用 `nearProbe`（本方法每帧 1 次，方向表是模块常量），不再按探测分配对象。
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

  /**
   * 直接把可见集切到指定 cluster（世界坐标定位失败时的兜底入口）。
   *
   * 为什么需要它：`update(pos)` 在相机点落进固体 leaf 时**保留上一次可见集**
   * （`currentCluster` 也是旧的）。上层若改用 `getClusterNear` 找到的邻近房间，
   * 却仍用 `isVisible` 查旧集合，就会出现「眼前真实可见的块被另一个房间的 PVS 行剔掉」
   * ——2026-11-13 owner 报的 surf_boreas 冰坡消失即属此类（相机贴在/嵌进冰坡里）。
   *
   * 与 `update` 一致的容错：cluster < 0、越界、或该行全零（数据缺失）时**不改状态**并返回
   * false，调用方据此判定「本帧 PVS 无从判定」，退回不剔。
   *
   * @param clusterId 目标 cluster id（调用方已确认 >= 0）。
   * @returns true 表示可见集已切到该 cluster。
   */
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

  /**
   * 查 cluster 是否在**当前**可见集内。
   *
   * 三个返回 `true` 的短路分支（取保守方向，宁可多画不可误剔）：无 PVS；
   * `clusterId < 0`；以及集合命中。注意首次成功 `update` 之前可见集为空，
   * 此时有效 cluster 会得到 `false`。
   *
   * @param clusterId 目标 cluster id。
   * @returns true 表示可见（或无法判定时的保守可见）。
   */
  isVisible(clusterId: number): boolean {
    if (!this.hasPvs || clusterId < 0) {
      return true; // 无 PVS 或无效 cluster → 全部可见
    }
    if ((globalThis as { __vbspPvsCullAll?: boolean }).__vbspPvsCullAll === true) {
      return false;
    }
    return this.visibleSet.has(clusterId);
  }

  /**
   * 当前可见集的**稠密位图**（下标 = cluster id，1 = 可见），复用同一块缓冲。
   *
   * 为什么需要：逐三角形 PVS 过滤一次要判 120 万个三角形 × 3 个来源（`cluster-filter.ts`），
   * 走 `isVisible()` 就是 360 万次 `Set.has` + 虚调用，实测单次重建 15–25 ms，是飞行时
   * 「每 300 ms 卡一下」的主因。这里把可见集摊平成 `Uint8Array`，调用方直接按下标读，
   * 重建耗时降到原来的 1/3 左右（配合 `cluster-filter` 的「块可见签名不变就跳过」）。
   *
   * 无 PVS 或还没成功 `update` 过时返回 null，调用方应退回保守路径（全部可见）。
   */
  /** 当前 `visibleRow()` 对应的递增版本号，供消费侧 O(1) 判断可见集是否未变。 */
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

  /**
   * 查 face 所属的 cluster（静态映射，与相机位置无关）。
   *
   * 越界（`faceIndex < 0` 或超过映射长度）返回 -1；表内值为 -1 表示该 face 属固体或
   * 未被任何非固体 leaf 覆盖。**本仓 `src/**` 与 `apps/**` 内零调用点**：消费方改用品
   * 包围盒空间采样 + `getClusterAt` 分配 cluster。
   *
   * @param faceIndex face 索引。
   * @returns cluster id（-1 = 无 cluster / 固体 / 越界）。
   */
  getFaceCluster(faceIndex: number): number {
    if (faceIndex < 0 || faceIndex >= this.faceClusters.length) {
      return -1;
    }
    return this.faceClusters[faceIndex];
  }

  /**
   * 诊断：某个 cluster 覆盖的空间范围（由同 cluster 的 leaf AABB 合并而来）。
   *
   * 用途：判断「块被分到的 cluster 离它自己有多远」——PVS 误剔的两个候选根因
   * （块↔cluster 映射错位 / PVS 行本身错）就是靠这个和 `visibleClustersOf` 区分的。
   *
   * @param cluster cluster id；负数（固体）或越界返回 null。
   */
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

  /**
   * 诊断：解码任意 cluster 的 PVS 行（不改变当前可见集）。
   *
   * 与 `isVisible` 的区别是它回答「**从** cluster 看到什么」，因此可以做双向校验：
   * `visibleClustersOf(6284).includes(7739)` 为假而同房间两块相距几百 HU，才是真异常。
   */
  visibleClustersOf(cluster: number): number[] {
    return [...this.decodePvsRow(cluster)];
  }

  /**
   * 遍历 `cluster` 这一行的可见 cluster（装载期一次性预算负载表用；**零 `Set` 分配**）。
   *
   * 判据与 `decodePvsRow` 逐项一致（同一张位图、同一套边界处理），差异只有两处：
   * - 不建集合，直接回调消费（一张图几千个 cluster 时省掉几千个 `Set`）；
   * - 自身位不重复回调（`decodePvsRow` 靠 `Set` 去重，这里显式跳过 `targetCluster === cluster`）。
   *
   * 语义要点：自身恒可见且**最先**回调；`rowStart + bytesPerRow` 越过位图长度的行退化为
   * 「仅自身可见」；位序为 `byteIdx * 8 + bit`；`>= clusterCount` 的尾部填充位丢弃。
   *
   * @param cluster 源 cluster id。
   * @param fn 每个可见 cluster 调用一次（自身在最前）。
   * @returns false = 入参无效 / 无 PVS（此时一次也不回调）；true = 至少回调了自身。
   */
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

  /**
   * 取状态快照。
   *
   * `lastCheckPos` 以展开运算符复制，调用方改返回值不会影响内部记录；其余字段为值类型。
   *
   * @returns 供 HUD / 日志读取的纯数据对象。
   */
  getStats(): PvsStats {
    return {
      currentCluster: this.currentCluster,
      visibleCount: this.visibleSet.size,
      totalClusters: this.clusterCount,
      hasPvs: this.hasPvs,
      lastCheckPos: { ...this.lastCheckPos },
    };
  }

  /**
   * 是否持有可用 PVS**数据**（`clusterCount > 0` 且位图非空）。
   *
   * 这也是「这张地图有没有编译 vvis」的唯一判据：`false` = `visibility` lump 为空
   * （没跑 vvis / 第三方编译器直接丢弃），此时 `getClusterAt` 恒 -1、`isVisible` 恒 true。
   * 消费点：`apps/game/src/renderer/renderer-main.ts` 的剔除前置条件（与
   * `currentClusterId >= 0` 一起用）；`renderer-shared/scene/visibility-controller.ts`
   * 的 `assignClusters` 用它区分「地图本来没有 PVS」（静默退回距离档）与「有数据但整图
   * mapped = 0」（真接线故障，保留熔断告警）。
   */
  get enabled(): boolean {
    return this.hasPvs;
  }

  /**
   * 当前 cluster id。
   * 消费点：debug 的 HUD cluster 显示、game 的剔除前置条件。未成功更新过时为 -1。
   */
  get currentClusterId(): number {
    return this.currentCluster;
  }

  /**
   * 地图的 cluster 总数（= PVS 位索引上界；无 PVS 数据时为 0）。
   *
   * 只读用途：装载期按它一次性分配负载表（`renderer-shared/scene/cluster-load-table.ts` 的
   * `loadScore` / `hasWater`），运行期不再变。
   */
  get totalClusterCount(): number {
    return this.clusterCount;
  }

  /** 是否带有紧凑 leaf ambient cube 数据，用于动态实体运行期实时环境光重采。 */
  hasLeafAmbient(): boolean {
    return this.leafAmbient !== null && this.nodes.length > 0;
  }

  /**
   * 按世界坐标（Y-up）从 BSP 树定位所在 leaf，解码 6 面线性 RGB ambient cube 写入 `out`（长度 >= 18）。
   * 命中固体 leaf / 越界 / 无采样数据时返回 false（调用方保持上一次有效样本）。
   */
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

  /** 当前可见集的元素个数。**本仓零调用点**（同数据可从 `getStats().visibleCount` 取）。 */
  get visibleClusterCount(): number {
    return this.visibleSet.size;
  }
}
