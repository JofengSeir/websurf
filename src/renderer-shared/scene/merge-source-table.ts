/** 合并几何的来源区间表（MergeSourceTable）与 brush 实体归属标注。 */

import * as THREE from 'three';

/** 来源区间表在 `geometry.userData` 上的键。 */
export const MERGE_SOURCE_TABLE_KEY = 'websurfMergeSourceTable';

/** 来源 mesh 的 `userData.vbsp` 分类元数据（装载期由各应用写入；共享层只读不改、按引用带过）。 */
export interface MergeSourceMeta {
  isTools?: boolean;
  isNodraw?: boolean;
  hasTexture?: boolean;
  isWater?: boolean;
  isTrans?: boolean;
  isLightEmissive?: boolean;
  textureName?: string;
  materialName?: string;
}

/** 一条来源区间：合并后缓冲里的 `[start, start + count)` 来自哪只原 mesh。 */
export interface MergeSourceRange {
  /** 起点：索引几何为索引缓冲下标，非索引几何为顶点下标（由表的 `indexed` 区分）。 */
  start: number;
  /** 长度：索引几何为索引数，非索引几何为顶点数。 */
  count: number;
  /** 原 mesh 的节点名（GLTFLoader 写入；未命名时为空串）。 */
  meshName: string;
  /** 原 primitive 的 BSP 面序号（GLTF extras `faceIndex`；缺失时 undefined）。 */
  faceIndex?: number;
  /** 原 mesh 的 `userData.vbsp`（同一对象按引用带过，不复制）。 */
  vbsp?: MergeSourceMeta;
}

/** 合并后几何的来源区间表（挂在 `geometry.userData[MERGE_SOURCE_TABLE_KEY]` 上）。 */
export interface MergeSourceTable {
  /** true = `start`/`count` 以索引缓冲计；false = 以顶点计。 */
  indexed: boolean;
  ranges: MergeSourceRange[];
}

/** 一份来源几何的元数据 = 区间表条目去掉 `[start, count)`。 */
export type MergeSourceSeed = Omit<MergeSourceRange, 'start' | 'count'>;

/** brush 实体节点名前缀：GLB 导出器给 brush 实体节点写 `brush_<实体下标>`（见 wasm 侧 convert.rs）。 */
const BRUSH_NODE_PREFIX = 'brush_';

/** brush 实体身份复制到 mesh 自身 `userData` 上的键（节点 extras 同名键；装载期标注，reparent 后仍可查）。 */
const BRUSH_ENTITY_NAME_KEY = 'vbsp_entity_name';
const BRUSH_ENTITY_INDEX_KEY = 'vbsp_entity_index';

/** 从 `brush_<实体下标>` 节点名解析实体下标；不是该前缀或后缀不是整数时返回 -1。 */
function brushEntityIndexFromName(name: string): number {
  if (!name.startsWith(BRUSH_NODE_PREFIX)) return -1;
  const digits = name.slice(BRUSH_NODE_PREFIX.length);
  if (!/^\d+$/.test(digits)) return -1;
  const idx = Number(digits);
  return Number.isSafeInteger(idx) ? idx : -1;
}

/** 沿父链找 mesh 所属的 brush 实体节点。 */
function findBrushEntityNode(mesh: THREE.Object3D): THREE.Object3D | null {
  let node: THREE.Object3D | null = mesh;
  while (node) {
    if (node.name.startsWith(BRUSH_NODE_PREFIX)) return node;
    const idx = (node.userData as { vbsp_entity_index?: unknown } | undefined)?.vbsp_entity_index;
    if (typeof idx === 'number' && Number.isFinite(idx)) return node;
    node = node.parent;
  }
  return null;
}

/** 装载期一次性把 brush 实体身份盖到其所有后代 mesh 的 `userData` 上（返回新标注的 mesh 数）。 */
export function tagBrushEntityOwners(root: THREE.Object3D): number {
  let tagged = 0;
  const visit = (node: THREE.Object3D, ownerName: string, ownerIndex: number): void => {
    const ud = node.userData as { [key: string]: unknown };
    let name = ownerName;
    let index = ownerIndex;
    const udIndex = ud[BRUSH_ENTITY_INDEX_KEY];
    const nameIndex = brushEntityIndexFromName(node.name ?? '');
    if (typeof udIndex === 'number' && Number.isFinite(udIndex)) {
      const udName = ud[BRUSH_ENTITY_NAME_KEY];
      name = typeof udName === 'string' && udName.length > 0 ? udName : node.name || `${BRUSH_NODE_PREFIX}${udIndex}`;
      index = udIndex;
    } else if (nameIndex >= 0) {
      name = node.name;
      index = nameIndex;
    }
    if (name !== '' && (node as THREE.Mesh).isMesh) {
      if (typeof ud[BRUSH_ENTITY_NAME_KEY] !== 'string' || (ud[BRUSH_ENTITY_NAME_KEY] as string).length === 0) {
        ud[BRUSH_ENTITY_NAME_KEY] = name;
        tagged++;
      }
      if (typeof ud[BRUSH_ENTITY_INDEX_KEY] !== 'number') ud[BRUSH_ENTITY_INDEX_KEY] = index;
    }
    for (const child of node.children) visit(child, name, index);
  };
  visit(root, '', -1);
  return tagged;
}

/** 来源 mesh 名：属于 brush 实体时统一用实体节点名（区间可直接映射回实体），否则用 mesh 自身名。 */
function sourceMeshName(mesh: THREE.Mesh): string {
  const ud = mesh.userData as { [key: string]: unknown } | undefined;
  const taggedName = ud?.[BRUSH_ENTITY_NAME_KEY];
  if (typeof taggedName === 'string' && taggedName.length > 0) return taggedName;
  const taggedIndex = ud?.[BRUSH_ENTITY_INDEX_KEY];
  if (typeof taggedIndex === 'number' && Number.isFinite(taggedIndex)) return `${BRUSH_NODE_PREFIX}${taggedIndex}`;
  const entity = findBrushEntityNode(mesh);
  if (!entity) return mesh.name ?? '';
  if (entity.name) return entity.name;
  const idx = (entity.userData as { vbsp_entity_index?: unknown } | undefined)?.vbsp_entity_index;
  return typeof idx === 'number' && Number.isFinite(idx) ? `${BRUSH_NODE_PREFIX}${idx}` : '';
}

/** 读一只 mesh 的来源元数据（节点名 + `userData.vbsp` 引用）。 */
export function meshSourceSeed(mesh: THREE.Mesh): MergeSourceSeed {
  const raw = (mesh.userData as { faceIndex?: unknown } | undefined)?.faceIndex;
  return {
    meshName: sourceMeshName(mesh),
    faceIndex: typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined,
    vbsp: mesh.userData?.vbsp as MergeSourceMeta | undefined,
  };
}

/** 几何在合并缓冲里的长度：带 index 取索引数，否则取 POSITION 顶点数（无 POSITION 记 0）。 */
export function mergeBufferLength(geometry: THREE.BufferGeometry): number {
  if (geometry.index) return geometry.index.count;
  const pos = geometry.attributes.position as THREE.BufferAttribute | undefined;
  return pos ? pos.count : 0;
}

/** 按合并输入顺序把「每份几何一条来源」摊成区间表。 */
export function buildSourceTable(geometries: THREE.BufferGeometry[], seeds: MergeSourceSeed[]): MergeSourceTable {
  const ranges: MergeSourceRange[] = [];
  let cursor = 0;
  for (let i = 0; i < geometries.length; i++) {
    const count = mergeBufferLength(geometries[i]);
    ranges.push({ start: cursor, count, meshName: seeds[i].meshName, faceIndex: seeds[i].faceIndex, vbsp: seeds[i].vbsp });
    cursor += count;
  }
  return { indexed: geometries.length > 0 && geometries[0].index !== null, ranges };
}

/** 把子几何各自的表按同一顺序拼成一张总表：子区间整体平移到总缓冲的坐标。 */
export function concatSourceTables(
  geometries: THREE.BufferGeometry[],
  tables: (MergeSourceTable | null)[],
): MergeSourceTable | null {
  if (geometries.length === 0 || geometries.length !== tables.length) return null;
  const ranges: MergeSourceRange[] = [];
  let cursor = 0;
  for (let i = 0; i < geometries.length; i++) {
    const table = tables[i];
    if (!table) return null;
    for (const r of table.ranges) {
      ranges.push({ start: r.start + cursor, count: r.count, meshName: r.meshName, faceIndex: r.faceIndex, vbsp: r.vbsp });
    }
    cursor += mergeBufferLength(geometries[i]);
  }
  return { indexed: geometries[0].index !== null, ranges };
}

/** 把表挂到几何的 userData 上（空表不挂，保持未合并几何的 userData 原样）。 */
export function attachSourceTable(geometry: THREE.BufferGeometry, table: MergeSourceTable | null): void {
  if (!table || table.ranges.length === 0) return;
  // why 不能原地写 `geometry.userData[key]`：three 的 `BufferGeometry.clone` 会让克隆体与原体共享同一个 userData 对象（`clone.userData === original.userData`）。
  geometry.userData = { ...geometry.userData, [MERGE_SOURCE_TABLE_KEY]: table };
}

/** 深拷贝一张来源表（嵌套合并复用上层表时用）。 */
export function cloneSourceTable(table: MergeSourceTable): MergeSourceTable {
  return { indexed: table.indexed, ranges: table.ranges.map((r) => ({ ...r })) };
}

/** 一份合并输入应携带的来源表：几何已有表（说明它来自更早一次合并）就深拷贝复用；没有才按 mesh 自身身份新建单区间表。 */
export function sourceTableOfInput(geometry: THREE.BufferGeometry, mesh: THREE.Mesh): MergeSourceTable | null {
  const inherited = geometry.userData?.[MERGE_SOURCE_TABLE_KEY] as MergeSourceTable | undefined;
  if (inherited && Array.isArray(inherited.ranges) && inherited.ranges.length > 0) return cloneSourceTable(inherited);
  const built = buildSourceTable([geometry], [meshSourceSeed(mesh)]);
  return built.ranges.length > 0 ? built : null;
}

/** 按射线命中的面序号反查来源区间。 */
export function lookupMergeSource(
  geometry: THREE.BufferGeometry | null | undefined,
  faceIndex: number | null | undefined,
): MergeSourceRange | null {
  if (!geometry || faceIndex === null || faceIndex === undefined || !(faceIndex >= 0)) return null;
  const table = geometry.userData?.[MERGE_SOURCE_TABLE_KEY] as MergeSourceTable | undefined;
  const ranges = table?.ranges;
  if (!ranges || ranges.length === 0) return null;
  const probe = faceIndex * 3;
  // 区间按 start 升序且首尾相接 ⇒ 二分出最后一个 start <= probe 的区间，再判它是否覆盖 probe
  let lo = 0;
  let hi = ranges.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].start <= probe) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return null;
  const range = ranges[found];
  return probe < range.start + range.count ? range : null;
}

/** 把来源区间表裁到某个 group 区间（`start/count` 与表自己的缓冲口径一致）。 */
export function sliceSourceTable(table: MergeSourceTable, start: number, count: number): MergeSourceTable | null {
  const from = start;
  const to = start + count;
  const ranges: MergeSourceRange[] = [];
  for (const r of table.ranges) {
    const s = Math.max(r.start, from);
    const e = Math.min(r.start + r.count, to);
    if (e <= s) continue;
    ranges.push({ start: s - from, count: e - s, meshName: r.meshName, faceIndex: r.faceIndex, vbsp: r.vbsp });
  }
  return ranges.length > 0 ? { indexed: table.indexed, ranges } : null;
}
