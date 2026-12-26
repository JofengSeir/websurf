/** 合并几何上的实体级可见性（renderer-shared 共享模块）。 */

/** 合并来源表挂在几何 userData 上的键（与 `scene-optimizer.ts` 的 `MERGE_SOURCE_TABLE_KEY` 一致，改动需同步）。 */
const MERGE_SOURCE_TABLE_KEY = 'websurfMergeSourceTable';
/** 动态实体组标记（与 dynamic-entities.ts 的 DYNAMIC_ENTITY_GROUP_KEY 同值，改动需同步）。 */
const DYNAMIC_ENTITY_GROUP_KEY = 'vbspDynamicEntityGroup';
/** 来源表里「挂在实体上的区间」名字前缀： */
const ENTITY_MESH_PREFIXES = ['brush_', 'prop_'] as const;

// 结构类型：本模块不 import three，只描述自省所需的最小形状
interface NumericArray {
  readonly length: number;
  [index: number]: number;
}

interface AttributeLike {
  readonly array: NumericArray;
  readonly count: number;
  needsUpdate?: boolean;
  readonly getX?: (index: number) => number;
  readonly getY?: (index: number) => number;
  readonly getZ?: (index: number) => number;
  readonly setXYZ?: (index: number, x: number, y: number, z: number) => void;
}

interface GeometryLike {
  readonly index: AttributeLike | null;
  readonly attributes: { readonly position?: AttributeLike };
  readonly userData?: Record<string, unknown>;
}

interface Vector3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  set(x: number, y: number, z: number): void;
}

interface Object3DLike {
  readonly isMesh?: boolean;
  name?: string;
  visible?: boolean;
  readonly parent?: Object3DLike | null;
  readonly geometry?: GeometryLike;
  userData?: Record<string, unknown>;
  readonly position?: Vector3Like;
  add?(child: Object3DLike): void;
  remove?(child: Object3DLike): void;
  traverse?(callback: (object: Object3DLike) => void): void;
}

interface MeshLike {
  readonly isMesh?: boolean;
  readonly geometry?: GeometryLike;
  readonly userData?: Record<string, unknown>;
  readonly parent?: Object3DLike | null;
}

/** 动态实体组的最小形状：组级显隐 + 位移 + 旋转（three.Group 可直接满足）。 */
interface EulerLike {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): void;
}

interface GroupLike extends Object3DLike {
  readonly position: Vector3Like;
  readonly rotation?: EulerLike;
  clone?(recursive?: boolean): GroupLike;
}

/** PVS 逐三角形过滤挂在 mesh.userData 上的状态（见 `src/renderer-shared/scene/cluster-filter.ts`）。 */
interface ClusterIndexLike {
  readonly origIndex?: NumericArray;
}

interface SceneRootLike {
  traverse(callback: (object: Object3DLike) => void): void;
}

interface SourceRangeLike {
  readonly start?: unknown;
  readonly count?: unknown;
  readonly meshName?: unknown;
}

interface SourceTableLike {
  readonly indexed?: unknown;
  readonly ranges?: unknown;
}

/** 区间槽口径： */
type SlotKind = 'index' | 'position' | 'vertex';

interface Slot {
  readonly attribute: AttributeLike;
  readonly array: NumericArray;
  readonly kind: SlotKind;
  /** index 模式：登记时的几何与其 index 缓冲；用于发现运行期被 PVS 换掉的缓冲。 */
  readonly geometry?: GeometryLike;
  /** index 模式：登记时固化的 index 属性（PVS 运行时开起来会换成新属性）。 */
  readonly captured?: AttributeLike;
  /** 区间起点（索引缓冲元素 / 顶点，取决于 kind；vertex 模式不使用）。 */
  readonly start: number;
  /** 区间长度（元素数；三角形数 = count / 3）。 */
  readonly count: number;
  /** 每单位在 array 里的原始元素数：index=1，position=3。 */
  readonly width: 1 | 3;
  /** 该区间用到的顶点下标（去重；index 模式从 index 缓冲收集，position 模式连续区间）。 */
  readonly vertices?: readonly number[];
  /** 顶点位置属性/缓冲（位移写回用；index 模式下它和 `attribute` 不是同一个）。 */
  readonly positionAttribute?: AttributeLike;
  /** 顶点基准位置（与 `vertices` 同序，每顶点 3 个元素；位移 = base + offset）。 */
  readonly basePositions?: number[];
  /** 隐藏前的原始 index 元素备份（仅 index 模式；null = 当前未隐藏）。 */
  backup: number[] | null;
}

interface EntityBinding {
  readonly entityIndex: number;
  readonly slots: Slot[];
  /** 该实体全部区间的三角形数。 */
  triangles: number;
  /** 其中按 index 写 0 隐藏的区间数。 */
  indexSlots: number;
  /** 其中靠顶点塌缩隐藏的区间数（非索引 / PVS 重排几何，如实暴露口径）。 */
  vertexSlots: number;
  hidden: boolean;
  /** 当前位移（相对 BSP 出生位置，Y-up）；隐藏时仍记录，恢复时按它写回。 */
  offset: [number, number, number];
}

/** `stats` 的诊断口径（与应用层状态行/日志字段一一对应）。 */
export interface BrushEntityVisibilityStats {
  /** 是否成功接收场景根并建立索引（false = 状态行显示「尚未载图」）。 */
  readonly sceneLoaded: boolean;
  /** 已建索引的实体数（含动态实体组；两者不重复计）。 */
  readonly entities: number;
  /** 其中以独立组接管的动态实体数（组内不建区间槽）。 */
  readonly groupEntities: number;
  /** 当前被组级隐藏的动态实体数。 */
  readonly groupHidden: number;
  /** 区间槽总数（同一实体跨多张几何/多材质会累加）。 */
  readonly slots: number;
  /** 区间覆盖的三角形总数。 */
  readonly triangles: number;
  /** 其中按 index 写 0 隐藏的区间数。 */
  readonly indexSlots: number;
  /** 其中按顶点塌缩隐藏的区间数（非索引 / PVS 重排几何）。 */
  readonly vertexSlots: number;
  readonly hiddenEntities: number;
  readonly hiddenSlots: number;
  readonly hiddenTriangles: number;
  readonly hiddenIndexSlots: number;
  readonly hiddenVertexSlots: number;
  /** 收到 brush 事件但定位不到区间的次数（不会误伤其它几何）。 */
  readonly unresolvedEvents: number;
  /** 当前「应隐藏」实体数（事件 + 载图初态；PVS 重建后按它重放）。 */
  readonly desiredHidden: number;
  /** 当前记有旋转目标角的动态实体组数（PVS 重建后按它重放）。 */
  readonly desiredRotations: number;
  /** 接受索引的来源表几何张数。 */
  readonly tablesAccepted: number;
  /** 因表形态/区间共享冲突被整张跳过的来源表几何张数。 */
  readonly skippedGeometries: number;
  /** PVS 运行期换掉 index 缓冲后自动重建索引的次数。 */
  readonly rebuilds: number;
  /** 建索引时记录的限制文本（只读引用；状态行通常只显示条数）。 */
  readonly limitations: readonly string[];
}

/** `setEntityHidden` 的结果：调用方据此保持原有日志文案与顺序。 */
export type BrushEntityHideResult =
  | { readonly status: 'changed'; readonly rebuilt: boolean; readonly triangles: number; readonly slots: number }
  | { readonly status: 'unchanged'; readonly rebuilt: boolean }
  | { readonly status: 'unresolved'; readonly rebuilt: boolean };

/** `setEntityOffset` 的结果：位移与隐藏一样，定位不到时只计数、不误伤几何。 */
export type BrushEntityOffsetResult =
  | { readonly status: 'changed'; readonly rebuilt: boolean; readonly triangles: number; readonly slots: number }
  | { readonly status: 'unchanged'; readonly rebuilt: boolean }
  | { readonly status: 'unresolved'; readonly rebuilt: boolean };

/** `setEntityRotation` 的结果。旋转只对动态实体组生效（逐区间写顶点无法在不重建几何的前提下绕自身 origin 旋转）；找不到组时返回 `unresolved` 且不写任何缓冲。 */
export type BrushEntityRotationResult = BrushEntityOffsetResult;

// 纯函数 helper

/** 从区间名解析实体下标；非实体区间 / 名字不合法返回 null。 */
function entityIndexFromRangeName(meshName: string): number | null {
  for (const prefix of ENTITY_MESH_PREFIXES) {
    if (!meshName.startsWith(prefix)) continue;
    const suffix = meshName.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) return null;
    const index = Number.parseInt(suffix, 10);
    return Number.isSafeInteger(index) ? index : null;
  }
  return null;
}

/** 读并浅校验来源表；没有表/空表返回 null（视作普通几何，不碰）。 */
function sourceTableOf(geometry: GeometryLike): SourceTableLike | null {
  const raw = geometry.userData?.[MERGE_SOURCE_TABLE_KEY];
  if (!raw || typeof raw !== 'object') return null;
  const table = raw as SourceTableLike;
  if (!Array.isArray(table.ranges) || table.ranges.length === 0) return null;
  return table;
}

/** 表形态校验：整数、%3 对齐、首尾相接、覆盖整个 buffer。表按升序连续覆盖整张 buffer；不满足说明口径不一致（宁可跳过也不猜单位）。 */
function validateRanges(
  rawRanges: readonly unknown[],
  bufferLength: number,
): { ranges: { start: number; count: number; meshName: string }[] } | null {
  const ranges: { start: number; count: number; meshName: string }[] = [];
  let cursor = 0;
  for (const raw of rawRanges) {
    if (!raw || typeof raw !== 'object') return null;
    const { start, count, meshName } = raw as SourceRangeLike;
    if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) return null;
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) return null;
    if (typeof meshName !== 'string') return null;
    if (start !== cursor || start % 3 !== 0 || count % 3 !== 0) return null;
    cursor += count;
    ranges.push({ start, count, meshName });
  }
  return cursor === bufferLength ? { ranges } : null;
}

/** 区间内 index 全写 0（退化三角形：三个索引指向同一顶点）。 */
function degenerateIndexes(slot: Slot): void {
  const { array, start, count } = slot;
  for (let i = 0; i < count; i += 1) array[start + i] = 0;
}

/**
 * 读取一个顶点的位置。合并几何的 position 可能是 InterleavedBufferAttribute：
 * 此时 `.array` 是含其它属性的 stride 缓冲，不能按 `vertex * 3` 直接索引。
 */
function readPosition(attribute: AttributeLike, vertex: number): [number, number, number] {
  if (
    typeof attribute.getX === 'function'
    && typeof attribute.getY === 'function'
    && typeof attribute.getZ === 'function'
  ) {
    return [attribute.getX(vertex), attribute.getY(vertex), attribute.getZ(vertex)];
  }
  const offset = vertex * 3;
  return [attribute.array[offset], attribute.array[offset + 1], attribute.array[offset + 2]];
}

/** 写一个顶点的位置；优先走属性自带的 setter，以兼容交错缓冲的 stride/offset。 */
function writePosition(attribute: AttributeLike, vertex: number, x: number, y: number, z: number): void {
  if (typeof attribute.setXYZ === 'function') {
    attribute.setXYZ(vertex, x, y, z);
    return;
  }
  const offset = vertex * 3;
  attribute.array[offset] = x;
  attribute.array[offset + 1] = y;
  attribute.array[offset + 2] = z;
}

/** 非索引几何：区间内每个顶点位置塌到区间首顶点（退化三角形），不改 buffer 结构。 */
function collapsePositions(slot: Slot): void {
  const attribute = slot.positionAttribute ?? slot.attribute;
  const [anchorX, anchorY, anchorZ] = readPosition(attribute, slot.start);
  for (let vertex = 0; vertex < slot.count; vertex += 1) {
    writePosition(attribute, slot.start + vertex, anchorX, anchorY, anchorZ);
  }
}

/** 备份一组顶点的 position 三元组。 */
function copyVertices(attribute: AttributeLike, vertices: readonly number[]): number[] {
  const backup = new Array<number>(vertices.length * 3);
  for (let i = 0; i < vertices.length; i += 1) {
    const [x, y, z] = readPosition(attribute, vertices[i]);
    backup[i * 3] = x;
    backup[i * 3 + 1] = y;
    backup[i * 3 + 2] = z;
  }
  return backup;
}

/** 把一组顶点位置写成 `base + offset`（移动 brush 的逐帧位移）。 */
function writeVertexPositions(
  attribute: AttributeLike,
  vertices: readonly number[],
  base: readonly number[],
  offset: readonly [number, number, number],
): void {
  for (let i = 0; i < vertices.length; i += 1) {
    writePosition(
      attribute,
      vertices[i],
      base[i * 3] + offset[0],
      base[i * 3 + 1] + offset[1],
      base[i * 3 + 2] + offset[2],
    );
  }
}

/** 连续区间顶点下标（非索引几何：一个区间就是一串顶点）。 */
function continuousVertices(start: number, count: number): number[] {
  const vertices = new Array<number>(count);
  for (let i = 0; i < count; i += 1) vertices[i] = start + i;
  return vertices;
}

/** 把一组顶点位置塌到首顶点（退化三角形）；PVS 只重排 index，position 稳定。 */
function collapseVertices(attribute: AttributeLike, vertices: readonly number[]): void {
  if (vertices.length === 0) return;
  const [anchorX, anchorY, anchorZ] = readPosition(attribute, vertices[0]);
  for (const vertex of vertices) {
    writePosition(attribute, vertex, anchorX, anchorY, anchorZ);
  }
}

/** 从 origin 数组收集区间内三角形用到的顶点（去重，保持出现顺序）。 */
function collectRangeVertices(origIndex: NumericArray, start: number, count: number): number[] {
  const seen = new Set<number>();
  const vertices: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const vertex = origIndex[start + i];
    if (!seen.has(vertex)) {
      seen.add(vertex);
      vertices.push(vertex);
    }
  }
  return vertices;
}

/** 复制 array 的一段原始元素（隐藏前备份）。 */
function copyRange(array: NumericArray, offset: number, length: number): number[] {
  const backup = new Array<number>(length);
  for (let i = 0; i < length; i += 1) backup[i] = array[offset + i];
  return backup;
}

/** 组节点上的实体下标；非动态实体组返回 null。 */
function dynamicGroupIndexOf(object: Object3DLike): number | null {
  const raw = object.userData?.[DYNAMIC_ENTITY_GROUP_KEY];
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

/** 该对象是否位于某个动态实体组下（组内网格由组级显隐/位移接管，不再逐区间写 buffer）。 */
function isInsideDynamicGroup(object: Object3DLike): boolean {
  for (let node = object.parent ?? null; node; node = node.parent ?? null) {
    if (dynamicGroupIndexOf(node) !== null) return true;
  }
  return false;
}

// 主体

/** 「实体下标 → 合并几何区间槽」索引 + 隐藏/恢复操作。 */
export class BrushEntityVisibility {
  /** 本图「实体 → 区间」索引；换图/卸载时清空。 */
  private readonly bindings = new Map<number, EntityBinding>();
  /** 动态实体组：组级显隐/位移优先于逐区间写 buffer。 */
  private readonly entityGroups = new Map<number, GroupLike>();
  /** 运行期克隆出来的动态实体组（只含克隆体，不含原生母版）。 */
  private readonly clonedGroups = new Map<number, GroupLike>();
  /** 期望的克隆体映射（dstEntity -> { src, offset }），用于 refresh() 重放。 */
  private readonly desiredClones = new Map<number, { src: number; offset: [number, number, number]; rotation?: [number, number, number] }>();
  /** 克隆体创建/重放后的宿主回调（同步注册到 RenderSession.dynGroups）。 */
  private onGroupCloned: ((entityIndex: number, group: GroupLike) => void) | null = null;
  /** 每组的出生位置（组位移 = 出生位置 + 绝对偏移；restoreAll 归位用）。 */
  private readonly groupBasePositions = new Map<number, [number, number, number]>();
  /** 当前被组级隐藏的实体下标。 */
  private readonly hiddenGroups = new Set<number>();
  /** 本图建立索引时遇到的口径/形态限制（状态行只显示条数，细节由调用方记日志）。 */
  private readonly limitations: string[] = [];
  private sceneLoaded = false;
  /** 当前场景根（换图时替换；PVS 运行时换 index 缓冲后按它重建索引）。 */
  private root: SceneRootLike | null = null;
  /** 事件与载图初态共同驱动的「应隐藏」集合；重建索引后按它重放。 */
  private readonly desiredHidden = new Set<number>();
  /** 移动 brush 的位移镜像（事件驱动的绝对偏移；重建索引后按它重放）。 */
  private readonly desiredOffsets = new Map<number, [number, number, number]>();
  /** 旋转 brush 的目标角镜像（three Euler，弧度；只对动态实体组生效）。 */
  private readonly desiredRotations = new Map<number, [number, number, number]>();
  private tablesAccepted = 0;
  private tablesRejected = 0;
  private bindingSlots = 0;
  private bindingTriangles = 0;
  private indexSlots = 0;
  private vertexSlots = 0;
  private hiddenEntities = 0;
  private hiddenSlots = 0;
  private hiddenTriangles = 0;
  private hiddenIndexSlots = 0;
  private hiddenVertexSlots = 0;
  private unresolvedEvents = 0;
  private rebuilds = 0;

  /** 用宿主注入的场景根重建索引：先恢复上一次的隐藏状态，再遍历场景登记所有来源表几何的 brush 区间。 */
  build(sceneRoot: unknown): void {
    // 同一场景重入（重复 build）时先把上一次的隐藏状态恢复，再重建索引。
    this.restoreAll();
    this.reset();
    this.desiredHidden.clear();
    this.desiredOffsets.clear();
    this.desiredRotations.clear();
    this.desiredClones.clear();
    const root = sceneRoot as SceneRootLike | null | undefined;
    if (!root || typeof root.traverse !== 'function') {
      this.limitations.push('宿主未注入 sceneRoot：拿不到合并后的几何（面板状态行会显示未载图）');
      return;
    }
    this.root = root;
    this.sceneLoaded = true;
    this.collectGroups(root);
    root.traverse((object) => {
      if (!object || object.isMesh === false) return;
      // 动态实体组的网格由组级 visible/position 接管，不再逐区间写 buffer。
      if (isInsideDynamicGroup(object)) return;
      const geometry = object.geometry;
      if (!geometry) return;
      this.indexGeometry(geometry, object);
    });
  }

  /** 隐藏/恢复某实体的全部区间。 */
  setEntityHidden(entityIndex: number, hidden: boolean): BrushEntityHideResult {
    if (hidden) this.desiredHidden.add(entityIndex);
    else this.desiredHidden.delete(entityIndex);
    // 装载期 PVS 关闭、运行期才补建 clusterIndex 时，cluster-filter 会换掉 geometry.index，
    // 仍按旧 slot 写会静默写进已换掉的索引缓冲；检测到就重建索引再重放（代价只在发生切换的第一帧）。
    let rebuilt = false;
    if (this.hasStaleIndexBuffer()) {
      this.refresh();
      rebuilt = true;
    }
    // 动态实体组优先：只切组级 visible，不写任何几何缓冲（组内网格的区间未建槽）。
    const group = this.entityGroups.get(entityIndex);
    if (group) {
      if (this.hiddenGroups.has(entityIndex) === hidden) return { status: 'unchanged', rebuilt };
      this.setGroupHidden(entityIndex, group, hidden);
      return { status: 'changed', rebuilt, triangles: 0, slots: 0 };
    }
    const binding = this.bindings.get(entityIndex);
    if (!binding) {
      this.unresolvedEvents += 1;
      return { status: 'unresolved', rebuilt };
    }
    if (binding.hidden === hidden) return { status: 'unchanged', rebuilt };
    this.setBindingHidden(binding, hidden);
    return { status: 'changed', rebuilt, triangles: binding.triangles, slots: binding.slots.length };
  }

  /** 载图初态隐藏：实体层 spawn 时 `brushSetEnabled(..., applyHost=false)` 刻意不发事件，调用方需从实体文本（`entityIoJson.entities_text`）解析出初态集合再交给这里。 */
  applyInitialHidden(entityIndices: Iterable<number>): number {
    let hidden = 0;
    for (const entityIndex of entityIndices) {
      this.desiredHidden.add(entityIndex);
      const group = this.entityGroups.get(entityIndex);
      if (group) {
        if (!this.hiddenGroups.has(entityIndex)) {
          this.setGroupHidden(entityIndex, group, true);
          hidden += 1;
        }
        continue;
      }
      const binding = this.bindings.get(entityIndex);
      if (binding && !binding.hidden) {
        this.setBindingHidden(binding, true);
        hidden += 1;
      }
    }
    return hidden;
  }

  /** 恢复所有被隐藏的区间（换图/卸载前调用，避免把退化数据留在旧 buffer 上）。 */
  restoreAll(): void {
    for (const binding of this.bindings.values()) {
      if (binding.hidden) this.setBindingHidden(binding, false);
    }
    // 位移也还原到基准：换图后重建索引时会把当前 position 当成新基准，
    // 若不先归零，位移会被「烘」进基准并在下一轮叠加。
    for (const binding of this.bindings.values()) {
      const offset = binding.offset;
      if (offset[0] === 0 && offset[1] === 0 && offset[2] === 0) continue;
      binding.offset = [0, 0, 0];
      for (const slot of binding.slots) this.writeSlotOffset(slot, [0, 0, 0]);
    }
    // 先摘除所有运行期克隆组（不 dispose 共享几何/材质，不碰原生母版）。
    for (const [entityIndex, group] of this.clonedGroups) {
      group.parent?.remove?.(group);
      this.entityGroups.delete(entityIndex);
      this.groupBasePositions.delete(entityIndex);
      if (this.hiddenGroups.delete(entityIndex)) {
        this.hiddenEntities -= 1;
      }
    }
    this.clonedGroups.clear();
    // 动态组同样要回到出生状态：显隐恢复、位移归零；计数与隐藏集合同步扣减。
    for (const entityIndex of this.hiddenGroups) {
      const group = this.entityGroups.get(entityIndex);
      if (group) group.visible = true;
    }
    this.hiddenEntities -= this.hiddenGroups.size;
    this.hiddenGroups.clear();
    for (const [entityIndex, group] of this.entityGroups) {
      const base = this.groupBasePositions.get(entityIndex);
      if (base) group.position.set(base[0], base[1], base[2]);
      // 旋转同样必须回零：否则换图重建索引时会把当前角度当成新基准持续叠加。
      group.rotation?.set(0, 0, 0);
    }
  }

  /** 设置移动 brush 的绝对位移（相对 BSP 出生位置，Y-up，单位 HU）。 */
  setEntityOffset(
    entityIndex: number,
    offset: [number, number, number],
  ): BrushEntityOffsetResult {
    const previous = this.desiredOffsets.get(entityIndex);
    this.desiredOffsets.set(entityIndex, offset);
    let rebuilt = false;
    if (!this.entityGroups.has(entityIndex) && this.bindings.has(entityIndex) && this.hasStaleIndexBuffer()) {
      this.refresh();
      rebuilt = true;
    }
    // 动态实体组优先：平移只写组级 position（组内几何已世界烘焙），不碰顶点缓冲。
    const group = this.entityGroups.get(entityIndex);
    if (group) {
      if (
        previous
        && previous[0] === offset[0]
        && previous[1] === offset[1]
        && previous[2] === offset[2]
      ) {
        return { status: 'unchanged', rebuilt };
      }
      this.writeGroupOffset(entityIndex, group, offset);
      return { status: 'changed', rebuilt, triangles: 0, slots: 0 };
    }
    const binding = this.bindings.get(entityIndex);
    if (!binding) return { status: 'unresolved', rebuilt };
    if (
      previous
      && previous[0] === offset[0]
      && previous[1] === offset[1]
      && previous[2] === offset[2]
    ) {
      return { status: 'unchanged', rebuilt };
    }
    binding.offset = [offset[0], offset[1], offset[2]];
    if (!binding.hidden) {
      for (const slot of binding.slots) this.writeSlotOffset(slot, binding.offset);
    }
    return { status: 'changed', rebuilt, triangles: binding.triangles, slots: binding.slots.length };
  }

  /** 设置动态实体组的旋转（three Euler，弧度，Y-up；绕组枢轴旋转）。 */
  setEntityRotation(
    entityIndex: number,
    angles: [number, number, number],
  ): BrushEntityRotationResult {
    const previous = this.desiredRotations.get(entityIndex);
    this.desiredRotations.set(entityIndex, angles);
    let rebuilt = false;
    if (!this.entityGroups.has(entityIndex) && this.bindings.has(entityIndex) && this.hasStaleIndexBuffer()) {
      this.refresh();
      rebuilt = true;
    }
    const group = this.entityGroups.get(entityIndex);
    if (group) {
      if (
        previous
        && previous[0] === angles[0]
        && previous[1] === angles[1]
        && previous[2] === angles[2]
      ) {
        return { status: 'unchanged', rebuilt };
      }
      this.writeGroupRotation(group, angles);
      return { status: 'changed', rebuilt, triangles: 0, slots: 0 };
    }
    // 逐区间路径没有枢轴，强转会绕世界原点公转，只计数不写几何。
    this.unresolvedEvents += 1;
    return { status: 'unresolved', rebuilt };
  }

  /** 诊断快照：实体/区间/隐藏计数与限制文本（字段口径与应用层状态行一致）。 */
  stats(): BrushEntityVisibilityStats {
    let entities = this.bindings.size;
    for (const entityIndex of this.entityGroups.keys()) {
      if (!this.bindings.has(entityIndex)) entities += 1;
    }
    return {
      sceneLoaded: this.sceneLoaded,
      entities,
      groupEntities: this.entityGroups.size,
      groupHidden: this.hiddenGroups.size,
      slots: this.bindingSlots,
      triangles: this.bindingTriangles,
      indexSlots: this.indexSlots,
      vertexSlots: this.vertexSlots,
      hiddenEntities: this.hiddenEntities,
      hiddenSlots: this.hiddenSlots,
      hiddenTriangles: this.hiddenTriangles,
      hiddenIndexSlots: this.hiddenIndexSlots,
      hiddenVertexSlots: this.hiddenVertexSlots,
      unresolvedEvents: this.unresolvedEvents,
      desiredHidden: this.desiredHidden.size,
      desiredRotations: this.desiredRotations.size,
      tablesAccepted: this.tablesAccepted,
      skippedGeometries: this.tablesRejected,
      rebuilds: this.rebuilds,
      limitations: this.limitations,
    };
  }

  /** 恢复隐藏、清空索引与计数：dispose 后不保留场景根/几何/缓冲引用。 */
  dispose(): void {
    this.restoreAll();
    this.reset();
    this.desiredHidden.clear();
    this.desiredOffsets.clear();
    this.desiredRotations.clear();
    this.desiredClones.clear();
  }

  /** 注册克隆组同步回调（首次克隆与 refresh() 重放均触发）。 */
  setCloneObserver(observer: ((entityIndex: number, group: GroupLike) => void) | null): void {
    this.onGroupCloned = observer;
  }

  /** 运行期克隆动态实体组到 `dstEntityIndex` 并平移 `offset`；`rotation`（three 欧拉 XYZ 弧度）绕副本枢轴旋转。 */
  cloneEntityGroup(
    srcEntityIndex: number,
    dstEntityIndex: number,
    offset: [number, number, number],
    rotation?: [number, number, number],
  ): GroupLike | null {
    this.desiredClones.set(dstEntityIndex, {
      src: srcEntityIndex,
      offset: [offset[0], offset[1], offset[2]],
      rotation: rotation ? [rotation[0], rotation[1], rotation[2]] : undefined,
    });
    if (this.clonedGroups.has(dstEntityIndex)) {
      this.removeClonedGroupOnly(dstEntityIndex);
    }
    const srcGroup = this.entityGroups.get(srcEntityIndex);
    if (!srcGroup || typeof srcGroup.clone !== 'function') return null;
    const cloned = srcGroup.clone(true);
    cloned.name = `vbsp_dyn_ent_${dstEntityIndex}`;
    cloned.userData = { ...(cloned.userData ?? {}), [DYNAMIC_ENTITY_GROUP_KEY]: dstEntityIndex };
    cloned.traverse?.((obj) => {
      obj.visible = true;
      if (obj.userData && typeof obj.userData['vbspDynamicEntity'] === 'number') {
        obj.userData = { ...obj.userData, vbspDynamicEntity: dstEntityIndex };
      }
    });
    const srcBase = this.groupBasePositions.get(srcEntityIndex) ?? [
      srcGroup.position.x,
      srcGroup.position.y,
      srcGroup.position.z,
    ];
    const base: [number, number, number] = [
      srcBase[0] + offset[0],
      srcBase[1] + offset[1],
      srcBase[2] + offset[2],
    ];
    cloned.position.set(base[0], base[1], base[2]);
    cloned.rotation?.set(rotation ? rotation[0] : 0, rotation ? rotation[1] : 0, rotation ? rotation[2] : 0);
    cloned.visible = true;
    const parent = srcGroup.parent ?? (this.root as Object3DLike | null);
    parent?.add?.(cloned);
    this.entityGroups.set(dstEntityIndex, cloned);
    this.groupBasePositions.set(dstEntityIndex, base);
    this.clonedGroups.set(dstEntityIndex, cloned);
    this.onGroupCloned?.(dstEntityIndex, cloned);
    return cloned;
  }

  /** 运行期移除克隆出的动态实体组（绝不移除原生母版组）。 */
  removeEntityGroup(entityIndex: number): boolean {
    this.desiredClones.delete(entityIndex);
    this.desiredHidden.delete(entityIndex);
    this.desiredOffsets.delete(entityIndex);
    this.desiredRotations.delete(entityIndex);
    return this.removeClonedGroupOnly(entityIndex);
  }

  private removeClonedGroupOnly(entityIndex: number): boolean {
    const group = this.clonedGroups.get(entityIndex);
    if (!group) return false;
    group.parent?.remove?.(group);
    this.clonedGroups.delete(entityIndex);
    this.entityGroups.delete(entityIndex);
    this.groupBasePositions.delete(entityIndex);
    if (this.hiddenGroups.delete(entityIndex)) {
      this.hiddenEntities -= 1;
    }
    return true;
  }

  // 内部实现

  private reset(): void {
    this.bindings.clear();
    this.entityGroups.clear();
    this.groupBasePositions.clear();
    this.hiddenGroups.clear();
    this.limitations.length = 0;
    this.sceneLoaded = false;
    this.root = null;
    this.tablesAccepted = 0;
    this.tablesRejected = 0;
    this.bindingSlots = 0;
    this.bindingTriangles = 0;
    this.indexSlots = 0;
    this.vertexSlots = 0;
    this.hiddenEntities = 0;
    this.hiddenSlots = 0;
    this.hiddenTriangles = 0;
    this.hiddenIndexSlots = 0;
    this.hiddenVertexSlots = 0;
    this.unresolvedEvents = 0;
    this.rebuilds = 0;
  }

  /** 按当前场景根重建索引并重放「应隐藏」集合（PVS 运行期换缓冲后调用）。 */
  private refresh(): void {
    const root = this.root;
    this.restoreAll();
    this.reset();
    this.root = root;
    this.sceneLoaded = root !== null;
    if (root) this.collectGroups(root);
    for (const [dst, spec] of this.desiredClones) {
      this.cloneEntityGroup(spec.src, dst, spec.offset, spec.rotation);
    }
    root?.traverse((object) => {
      if (!object || object.isMesh === false) return;
      // 动态实体组在 refresh 后会被重新收集；其网格同样跳过区间索引。
      if (isInsideDynamicGroup(object)) return;
      const geometry = object.geometry;
      if (!geometry) return;
      this.indexGeometry(geometry, object);
    });
    this.applyDesiredHidden();
    this.applyDesiredOffsets();
    this.applyDesiredRotations();
    this.rebuilds += 1;
  }

  /** 处理一张带来源表的合并几何：校验表并登记 brush 区间。 */
  private indexGeometry(geometry: GeometryLike, mesh: MeshLike): void {
    const table = sourceTableOf(geometry);
    if (!table) return;
    const indexAttribute = geometry.index && geometry.index.count > 0 ? geometry.index : null;
    const positionAttribute = geometry.attributes.position;
    if (!positionAttribute || positionAttribute.count <= 0) {
      this.tablesRejected += 1;
      this.limitations.push('缺 position 属性的来源表几何');
      return;
    }
    const bufferLength = indexAttribute ? indexAttribute.count : positionAttribute.count;
    const rawRanges = Array.isArray(table.ranges) ? table.ranges : [];
    const validated = validateRanges(rawRanges, bufferLength);
    if (!validated) {
      this.tablesRejected += 1;
      this.limitations.push(`来源表形态与几何不一致（bufferLength=${bufferLength}，区间=${rawRanges.length}）`);
      return;
    }
    // 单位口径以实际 index 缓冲为准（`table.indexed` 有 46/324 张与实际不一致，不可信）。
    const attribute = indexAttribute ?? positionAttribute;
    const array = attribute?.array;
    if (!array || typeof array.length !== 'number') {
      this.tablesRejected += 1;
      this.limitations.push('来源表几何缺可写缓冲');
      return;
    }
    const width: 1 | 3 = indexAttribute ? 1 : 3;
    if (array.length < bufferLength * width) {
      this.tablesRejected += 1;
      this.limitations.push(`来源表几何缓冲长度不足（${array.length} < ${bufferLength * width}）`);
      return;
    }
    const cluster = mesh.userData?.['clusterIndex'] as ClusterIndexLike | undefined;
    const origIndex = indexAttribute && cluster?.origIndex && cluster.origIndex.length >= bufferLength
      ? cluster.origIndex
      : null;
    // PVS 重排几何：确认实体顶点不与其它区间的三角形共享（合并是逐源拼接，正常不会共享；
    // 一旦共享，塌缩会波及别的实体，宁可整张几何跳过并如实记限制）。
    if (origIndex) {
      const owners = new Map<number, number>();
      let conflict: string | null = null;
      for (const range of validated.ranges) {
        const owner = entityIndexFromRangeName(range.meshName) ?? -1;
        for (let i = range.start; i < range.start + range.count; i += 1) {
          const vertex = origIndex[i];
          const previous = owners.get(vertex);
          if (previous === undefined) owners.set(vertex, owner);
          else if (previous !== owner && conflict === null) {
            conflict = `PVS 重排几何顶点 ${vertex} 同时被实体 ${previous} 与 ${owner} 的三角形使用，跳过整张几何`;
          }
        }
      }
      if (conflict) {
        this.tablesRejected += 1;
        this.limitations.push(conflict);
        return;
      }
    }
    const mode: SlotKind = origIndex ? 'vertex' : indexAttribute ? 'index' : 'position';
    for (const range of validated.ranges) {
      const entityIndex = entityIndexFromRangeName(range.meshName);
      if (entityIndex === null) continue; // 非 brush 区间：保持原样，绝不动
      // 动态组实体由组级路径接管；不再建区间槽（避免同一实体被两套路径同时写）。
      if (this.entityGroups.has(entityIndex)) continue;
      const triangleCount = range.count / 3;
      let binding = this.bindings.get(entityIndex);
      if (!binding) {
        binding = {
          entityIndex,
          slots: [],
          triangles: 0,
          indexSlots: 0,
          vertexSlots: 0,
          hidden: false,
          offset: [0, 0, 0],
        };
        this.bindings.set(entityIndex, binding);
      }
      if (mode === 'vertex' && origIndex) {
        const vertices = collectRangeVertices(origIndex, range.start, range.count);
        binding.slots.push({
          attribute: positionAttribute,
          array: positionAttribute.array,
          kind: 'vertex',
          start: 0,
          count: 0,
          width: 3,
          vertices,
          positionAttribute,
          // 登记时 position 处于基准位置（build/refresh 前都先 restoreAll 归零位移）。
          basePositions: copyVertices(positionAttribute, vertices),
          backup: null,
        });
        binding.vertexSlots += 1;
        this.vertexSlots += 1;
      } else {
        const vertices = mode === 'index'
          ? collectRangeVertices(array, range.start, range.count)
          : continuousVertices(range.start, range.count);
        binding.slots.push({
          attribute,
          array,
          kind: mode,
          geometry: mode === 'index' ? geometry : undefined,
          captured: mode === 'index' ? attribute : undefined,
          start: range.start,
          count: range.count,
          width,
          vertices,
          positionAttribute,
          basePositions: copyVertices(positionAttribute, vertices),
          backup: null,
        });
        if (mode === 'index') {
          binding.indexSlots += 1;
          this.indexSlots += 1;
        } else {
          binding.vertexSlots += 1;
          this.vertexSlots += 1;
        }
      }
      binding.triangles += triangleCount;
      this.bindingSlots += 1;
      this.bindingTriangles += triangleCount;
    }
    this.tablesAccepted += 1;
  }

  /** 隐藏/恢复单个实体的全部区间；写回备份或退化，并置 needsUpdate。 */
  private setBindingHidden(binding: EntityBinding, hide: boolean): void {
    for (const slot of binding.slots) {
      if (hide) {
        if (slot.backup) continue;
        if (slot.kind === 'index') {
          slot.backup = copyRange(slot.array, slot.start * slot.width, slot.count * slot.width);
          degenerateIndexes(slot);
        } else if (slot.kind === 'vertex') {
          collapseVertices(slot.positionAttribute ?? slot.attribute, slot.vertices ?? []);
        } else {
          collapsePositions(slot);
        }
      } else {
        if (slot.kind === 'index') {
          const backup = slot.backup;
          if (backup) {
            const rawStart = slot.start * slot.width;
            for (let i = 0; i < backup.length; i += 1) slot.array[rawStart + i] = backup[i];
          }
          this.writeSlotOffset(slot, binding.offset);
        } else {
          this.writeSlotOffset(slot, binding.offset);
        }
        slot.backup = null;
      }
      slot.attribute.needsUpdate = true;
      if (slot.positionAttribute) slot.positionAttribute.needsUpdate = true;
    }
    if (binding.hidden === hide) return;
    binding.hidden = hide;
    const sign = hide ? 1 : -1;
    this.hiddenEntities += sign;
    this.hiddenSlots += sign * binding.slots.length;
    this.hiddenTriangles += sign * binding.triangles;
    this.hiddenIndexSlots += sign * binding.indexSlots;
    this.hiddenVertexSlots += sign * binding.vertexSlots;
  }

  /** 收集场景根下的动态实体组，并记录每组的出生位置。 */
  private collectGroups(root: SceneRootLike): void {
    root.traverse((object) => {
      const entityIndex = dynamicGroupIndexOf(object);
      if (entityIndex === null || object.isMesh) return;
      const position = object.position;
      if (!position || typeof position.set !== 'function') return;
      if (this.entityGroups.has(entityIndex)) return;
      this.entityGroups.set(entityIndex, object as GroupLike);
      this.groupBasePositions.set(entityIndex, [position.x, position.y, position.z]);
    });
  }

  /** 组级显隐：整组一次切换，不动组内几何缓冲。 */
  private setGroupHidden(entityIndex: number, group: GroupLike, hide: boolean): void {
    if (this.hiddenGroups.has(entityIndex) === hide) return;
    group.visible = !hide;
    if (hide) {
      this.hiddenGroups.add(entityIndex);
      this.hiddenEntities += 1;
    } else {
      this.hiddenGroups.delete(entityIndex);
      this.hiddenEntities -= 1;
    }
  }

  /** 组级位移：出生位置 + 绝对偏移（组内几何已是世界坐标，局部变换单位阵）。 */
  private writeGroupOffset(entityIndex: number, group: GroupLike, offset: [number, number, number]): void {
    const base = this.groupBasePositions.get(entityIndex) ?? [0, 0, 0];
    group.position.set(base[0] + offset[0], base[1] + offset[1], base[2] + offset[2]);
  }

  /** 组级旋转：直接写组欧拉角（组原点已对齐实体 origin，故旋转绕自身枢轴）。 */
  private writeGroupRotation(group: GroupLike, angles: [number, number, number]): void {
    group.rotation?.set(angles[0], angles[1], angles[2]);
  }

  /** 把一个区间的顶点写成 `基准 + offset`；隐藏中的位移不写点（恢复时补写）。 */
  private writeSlotOffset(slot: Slot, offset: [number, number, number]): void {
    const vertices = slot.vertices;
    const base = slot.basePositions;
    const positionAttribute = slot.positionAttribute;
    if (!vertices || !base || !positionAttribute) return;
    writeVertexPositions(positionAttribute, vertices, base, offset);
    if (slot.positionAttribute) slot.positionAttribute.needsUpdate = true;
  }

  /** 把位移镜像应用到已建好的实体区间（PVS 重建索引后重放）。 */
  private applyDesiredOffsets(): void {
    for (const [entityIndex, offset] of this.desiredOffsets) {
      const group = this.entityGroups.get(entityIndex);
      if (group) {
        this.writeGroupOffset(entityIndex, group, offset);
        continue;
      }
      const binding = this.bindings.get(entityIndex);
      if (!binding) continue;
      binding.offset = [offset[0], offset[1], offset[2]];
      if (binding.hidden) continue;
      for (const slot of binding.slots) this.writeSlotOffset(slot, binding.offset);
    }
  }

  /** 把旋转镜像应用到已建好的动态实体组（PVS 重建索引后重放）。 */
  private applyDesiredRotations(): void {
    for (const [entityIndex, angles] of this.desiredRotations) {
      const group = this.entityGroups.get(entityIndex);
      if (group) this.writeGroupRotation(group, angles);
    }
  }

  /** 把「应隐藏」集合应用到已建好的实体区间（已隐藏的跳过）。 */
  private applyDesiredHidden(): void {
    for (const entityIndex of this.desiredHidden) {
      const group = this.entityGroups.get(entityIndex);
      if (group) {
        this.setGroupHidden(entityIndex, group, true);
        continue;
      }
      const binding = this.bindings.get(entityIndex);
      if (binding && !binding.hidden) this.setBindingHidden(binding, true);
    }
  }

  /** 运行期 PVS 打开后 `cluster-filter` 会换 `geometry.index`；仍按旧 slot 写会写进已换掉的索引缓冲。 */
  private hasStaleIndexBuffer(): boolean {
    for (const binding of this.bindings.values()) {
      for (const slot of binding.slots) {
        if (
          slot.kind === 'index'
          && slot.geometry
          && slot.captured
          && slot.geometry.index !== slot.captured
        ) {
          return true;
        }
      }
    }
    return false;
  }
}
