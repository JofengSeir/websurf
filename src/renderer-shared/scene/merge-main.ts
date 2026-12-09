/** 主世界合并（P2-2c 从 `render-session.ts` 的 `mergeMain` 原样搬出）。 */
import * as THREE from 'three';
import { mergeIntoNewRoot, mergeOpaqueByMaterial, mergeRigidPivotByMaterial, mergeStatsOf } from './scene-optimizer.js';
import { subdivideVertexLitBatch } from './vlight-subdivide.js';
import { smoothVertexLightingBatch } from '../shader/lightmap-shader.js';
import { collectDynamicEntityGroups, isDynamicEntityNode, markDynamicEntities } from './dynamic-entities.js';

export interface MergeMainOptions {
  /** 半透明/水面是否单独分块（`RenderSession.translucentSplit`）。 */
  translucentSplit: boolean;
  /** 运行期可整体变换的动态实体下标；空集/缺省表示开关关闭（整段打标与收组跳过）。 */
  dynamicEntityIndices: ReadonlySet<number> | null;
  /** 端标识，只用于日志（`RenderSession.app`）。 */
  app: string;
}

export interface MergeMainResult {
  root: THREE.Object3D;
  /** 动态实体组（key = 实体下标）；开关关闭时为 `null`（调用方保持原表不动）。 */
  dynGroups: Map<number, THREE.Group> | null;
}

export async function mergeMainRoots(root: THREE.Scene, opts: MergeMainOptions): Promise<MergeMainResult> {
  const dynamicSet = opts.dynamicEntityIndices;
  // 不透明块细分粒度：512 的一半（半透明/水面块不受影响，见 MergeOptions.opaqueTargetCells 注释）。
  let dynGroups: Map<number, THREE.Group> | null = null;
  const dynamicOn = dynamicSet !== null && dynamicSet.size > 0;
  if (dynamicOn && dynamicSet) {
    const marked = markDynamicEntities(root, dynamicSet);
    if (marked > 0) {
      console.info(
        `[optimizeScene] 动态实体: ${marked} 个 mesh 脱静态合并（${dynamicSet.size} 个实体）`,
      );
    }
  }
  // `exclude`：`momentary_rot_button`（符文盘）这类要单独挂 pivot 转的实体不并进块，
  // 否则顶点被烘焙到世界空间后找不回模型边界（见 `rot-buttons.ts`）；
  // 动态 brush 实体同理。
  const optRoot = mergeIntoNewRoot(root, {
    translucentSplit: opts.translucentSplit,
    // 视距 18000 时主遍是「可见块数 × 单 draw 提交」的瓶颈（实测 5µs/draw、GPU 只忙 24%）。
    opaqueTargetCells: 128,
    exclude: dynamicOn
      ? (m) => Boolean((m.userData as { vbspRot?: unknown }).vbspRot) || isDynamicEntityNode(m)
      : (m) => Boolean((m.userData as { vbspRot?: unknown }).vbspRot),
  });
  // 逐顶点烘焙的 prop 曲面（`s1_ramp1_b` / `s1_window01_1` 这类）在 merged chunk 上仍带 `_vbsp_vlight`；vhv 的条带采样不连续，Gouraud 会把跳变画成硬边（见 shader 侧 `smoothVertexLighting` 的说明）。
  const vlightGeoms: THREE.BufferGeometry[] = [];
  const seenVlightGeoms = new Set<THREE.BufferGeometry>();
  optRoot.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (!mesh.geometry.getAttribute('_vbsp_vlight')) return;
    if (seenVlightGeoms.has(mesh.geometry)) return;
    seenVlightGeoms.add(mesh.geometry);
    vlightGeoms.push(mesh.geometry);
  });
  const subdivided = await subdivideVertexLitBatch(vlightGeoms);
  const smoothed = await smoothVertexLightingBatch(vlightGeoms);
  if (smoothed > 0) console.info(`[optimizeScene] 逐顶点光照去接缝: 细分 ${subdivided} 层, 改写 ${smoothed} 个空间格子`);
  // 二级合批：把「同材质、不同 chunk/不同槽」的重复提交按材质并成 1 个 draw。
  const matStats = mergeOpaqueByMaterial(optRoot);
  if (matStats) {
    console.info(
      `[optimizeScene] 材质二级合批: ${matStats.meshes} mesh / ${matStats.slots} 槽 / ${matStats.materials} 材质` +
        ` → ${matStats.drawCallsAfter} draw（合并 ${matStats.mergedMeshes} 个，移除 ${matStats.removedMeshes} 个，` +
        `${matStats.tris} 三角，${matStats.ms.toFixed(1)}ms${matStats.failed > 0 ? `，失败 ${matStats.failed}` : ''}）`,
    );
  }
  const stats = mergeStatsOf(optRoot);
  if (stats) {
    console.log(
      `[optimizeScene] 分块合并: ${stats.meshes} mesh → ${stats.chunks} 块（${opts.app}）` +
        ` | draw call 估算 ${stats.drawCallEst}`,
    );
  }
  // 合并结束后按实体收组（必须在 `mergeWaterSurfaces` 之前完成——装配侧紧接着
  // 会按父节点归并水面，提前成组能让每个实体成为独立 parent，避免跨实体水面被并掉）。
  if (dynamicOn) {
    dynGroups = collectDynamicEntityGroups(optRoot);
    if (dynGroups.size > 0) {
      console.info(`[optimizeScene] 动态实体: ${dynGroups.size} 组独立挂载（运行期可整体变换）`);
      if ((globalThis as { __vbspDynGroupMergeOff?: boolean }).__vbspDynGroupMergeOff !== true) {
        let dynBefore = 0;
        let dynAfter = 0;
        for (const group of dynGroups.values()) {
          if (group.children.length < 2) continue;
          const s = mergeRigidPivotByMaterial(group, {
            opaqueOnly: true,
            preserveDynamicEntity: true,
            batchPrefix: 'dynBatch',
          });
          if (s.mergedMeshes > 0) {
            dynBefore += s.removedMeshes;
            dynAfter += s.mergedMeshes;
          }
        }
        if (dynBefore > 0) {
          console.info(`[optimizeScene] 动态实体组内合批: ${dynBefore} mesh → ${dynAfter} 块（${dynGroups.size} 组）`);
        }
      }
    }
  }
  return { root: optRoot, dynGroups };
}
