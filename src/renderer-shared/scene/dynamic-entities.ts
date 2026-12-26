/** 动态 brush 实体脱离静态合并。 */

import * as THREE from 'three';
import { resolveEntityBlocks, type EntityBlockRecords } from '../effects/entity-blocks.js';

/** mesh 上的标记：值 = 实体下标（与 `vbsp_entity_index` 同口径）。 */
export const DYNAMIC_ENTITY_MESH_KEY = 'vbspDynamicEntity';

/** 实体组上的标记：值 = 实体下标。静态矩阵冻结按它豁免整棵子树。 */
export const DYNAMIC_ENTITY_GROUP_KEY = 'vbspDynamicEntityGroup';

/** mesh 上的枢轴标记：值 = 实体 BSP origin 的世界坐标（Y-up，three 轴序）。 */
export const DYNAMIC_ENTITY_PIVOT_KEY = 'vbspDynamicEntityPivot';

/** 动态实体组的一次放置：组位置 = 枢轴，组内 mesh 局部偏移 = 原世界位置 − 枢轴。 */
export interface DynamicEntityGroupPlacement {
  /** 组 `position`（世界坐标 = 实体 origin，旋转围绕它进行）。 */
  readonly position: [number, number, number];
  /** 组内 mesh 的局部 `position`（未旋转时加上组位置即世界坐标）。 */
  readonly meshOffset: [number, number, number];
}

function finiteComponent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 计算「组 = 枢轴、mesh = 原世界坐标 − 枢轴」的放置（纯函数，供单测锁住零变化不变量）。 */
export function dynamicEntityGroupPlacement(
  pivot?: readonly number[] | null,
  meshWorldPosition?: readonly number[] | null,
): DynamicEntityGroupPlacement {
  const px = finiteComponent(pivot?.[0]);
  const py = finiteComponent(pivot?.[1]);
  const pz = finiteComponent(pivot?.[2]);
  return {
    position: [px, py, pz],
    meshOffset: [
      finiteComponent(meshWorldPosition?.[0]) - px,
      finiteComponent(meshWorldPosition?.[1]) - py,
      finiteComponent(meshWorldPosition?.[2]) - pz,
    ],
  };
}

/** 运行期可能显隐 / 平移 / 旋转的 brush 实体类。 */
/** 静态主体：即使带 `parentname` 也绝不脱合并（`func_detail` 是几何大头，世界根更不用说）。 */
const NEVER_DYNAMIC_CLASSNAMES: ReadonlySet<string> = new Set(['func_detail', 'worldspawn']);

const DYNAMIC_ENTITY_CLASSNAMES: ReadonlySet<string> = new Set([
  'func_door',
  'func_door_rotating',
  'func_movelinear',
  'func_wall_toggle',
  'func_brush',
  'func_rotating',
  'func_tracktrain',
  'func_water_analog',
  'func_breakable',
]);

/** 从实体 IO 原文筛出需要脱离静态合并的实体下标。 */
export function parseDynamicEntityIndices(
  entityIoJsonOrBlocks?: string | EntityBlockRecords | null,
): Set<number> {
  const indices = new Set<number>();
  const blocks = resolveEntityBlocks(entityIoJsonOrBlocks);
  const templateExact = new Set<string>();
  const templatePrefixes: string[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const record = blocks[index];
    const classname = typeof record.classname === 'string' ? record.classname.trim().toLowerCase() : '';
    if (classname !== 'point_template') continue;
    for (let i = 1; i <= 16; i++) {
      const key = 'template' + String(i).padStart(2, '0');
      const raw = record[key];
      if (typeof raw !== 'string') continue;
      const q = raw.trim().toLowerCase();
      if (!q) continue;
      const star = q.indexOf('*');
      if (star >= 0) templatePrefixes.push(q.slice(0, star));
      else templateExact.add(q);
    }
  }
  for (let index = 0; index < blocks.length; index++) {
    const record = blocks[index];
    const classname = typeof record.classname === 'string' ? record.classname.trim().toLowerCase() : '';
    if (NEVER_DYNAMIC_CLASSNAMES.has(classname)) continue;
    const parentname = record.parentname;
    const hasParent = typeof parentname === 'string' && parentname.trim() !== '';
    const targetname = typeof record.targetname === 'string' ? record.targetname.trim().toLowerCase() : '';
    const isTemplateMember =
      targetname !== '' &&
      (templateExact.has(targetname) || templatePrefixes.some((p) => targetname.startsWith(p)));
    if (hasParent || DYNAMIC_ENTITY_CLASSNAMES.has(classname) || isTemplateMember) {
      indices.add(index);
    }
  }
  return indices;
}

/** 读 mesh 上记录的枢轴（`markDynamicEntities` 写入；没有则回落原点）。 */
function pivotOf(mesh: THREE.Mesh | undefined): [number, number, number] {
  const raw = mesh?.userData?.[DYNAMIC_ENTITY_PIVOT_KEY];
  if (!Array.isArray(raw) || raw.length < 3) return [0, 0, 0];
  return [finiteComponent(raw[0]), finiteComponent(raw[1]), finiteComponent(raw[2])];
}

/** 沿父链找 mesh 所属的实体节点（brush 优先取带 `vbsp_model` 的节点；prop_dynamic 等无 `vbsp_model` 则取同 `vbsp_entity_index` 的最外层放置节点），确保旋转枢轴对齐实体 origin 而非世界原点。 */
function findBrushEntityNode(mesh: THREE.Object3D, entityIndex: number): THREE.Object3D | null {
  let fallback: THREE.Object3D | null = null;
  for (let node: THREE.Object3D | null = mesh; node; node = node.parent) {
    const userData = node.userData as Record<string, unknown>;
    if (userData.vbsp_entity_index !== entityIndex) continue;
    if (typeof userData.vbsp_model === 'string' && userData.vbsp_model !== '') return node;
    fallback = node;
  }
  return fallback;
}

/** 给动态实体下的 mesh 打标，必须在合并步骤前调用（合并后模型身份就没了）。 */
export function markDynamicEntities(
  root: THREE.Object3D,
  dynamicEntityIndices: ReadonlySet<number>,
): number {
  if (dynamicEntityIndices.size === 0) return 0;
  root.updateMatrixWorld(true);
  let marked = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const userData = mesh.userData as Record<string, unknown>;
    if (userData.vbspRot) return;
    const entityIndex = userData.vbsp_entity_index;
    if (typeof entityIndex !== 'number' || !dynamicEntityIndices.has(entityIndex)) return;
    if (typeof userData[DYNAMIC_ENTITY_MESH_KEY] === 'number') return;
    // 枢轴 = 实体节点（`brush_<下标>` 或 `prop_<下标>` 放置节点，其 translation 即 BSP origin）的世界坐标。
    const entityNode = findBrushEntityNode(mesh, entityIndex);
    const pivot = entityNode ? entityNode.getWorldPosition(new THREE.Vector3()) : null;
    userData[DYNAMIC_ENTITY_MESH_KEY] = entityIndex;
    userData[DYNAMIC_ENTITY_PIVOT_KEY] = pivot ? [pivot.x, pivot.y, pivot.z] : [0, 0, 0];
    marked++;
  });
  return marked;
}

/** 该节点是否被 `markDynamicEntities` 标成动态实体 mesh（供 `MergeOptions.exclude` 用）。 */
export function isDynamicEntityNode(obj: THREE.Object3D): boolean {
  return typeof (obj.userData as Record<string, unknown>)[DYNAMIC_ENTITY_MESH_KEY] === 'number';
}

/** 把打过标的 mesh 按实体下标收进独立 `THREE.Group`，返回「实体下标 → 组」。 */
export function collectDynamicEntityGroups(root: THREE.Object3D): Map<number, THREE.Group> {
  const meshesByEntity = new Map<number, THREE.Mesh[]>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const entityIndex = (mesh.userData as Record<string, unknown>)[DYNAMIC_ENTITY_MESH_KEY];
    if (typeof entityIndex !== 'number') return;
    const list = meshesByEntity.get(entityIndex);
    if (list) list.push(mesh);
    else meshesByEntity.set(entityIndex, [mesh]);
  });

  const groups = new Map<number, THREE.Group>();
  // 世界坐标要现取：合并路径下 mesh 已被清成单位变换，未合并路径下还要算上父链平移。
  root.updateMatrixWorld(true);
  const world = new THREE.Vector3();
  const worldQuat = new THREE.Quaternion();
  const worldScale = new THREE.Vector3();
  for (const [entityIndex, meshes] of meshesByEntity) {
    const group = new THREE.Group();
    group.name = `vbsp_dyn_ent_${entityIndex}`;
    // 标记：静态矩阵冻结必须放过这棵子树，否则运行期改 group.position / rotation 不会生效。
    (group.userData as Record<string, unknown>)[DYNAMIC_ENTITY_GROUP_KEY] = entityIndex;
    const pivot = pivotOf(meshes[0]);
    const placement = dynamicEntityGroupPlacement(pivot);
    group.position.set(placement.position[0], placement.position[1], placement.position[2]);
    for (const mesh of meshes) {
      // 世界变换必须在 reparent 前取（挂进组之后父链就变了）。合并路径下旋转/缩放为单位阵，
      // 未合并路径下（如 prop_dynamic 放置节点）需要把父节点的旋转与缩放一并保住。
      mesh.getWorldPosition(world);
      mesh.getWorldQuaternion(worldQuat);
      mesh.getWorldScale(worldScale);
      const offset = dynamicEntityGroupPlacement(pivot, [world.x, world.y, world.z]).meshOffset;
      mesh.position.set(offset[0], offset[1], offset[2]);
      mesh.quaternion.copy(worldQuat);
      mesh.scale.copy(worldScale);
      group.add(mesh);
    }
    root.add(group);
    groups.set(entityIndex, group);
  }
  return groups;
}
