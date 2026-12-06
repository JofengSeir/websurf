/**
 * 场景子树的显存释放（三应用共用的单一实现）。
 *
 * 2026-10-04 由三份同源分叉合并：debug 版释放 11 个材质贴图槽位（覆盖最全，取为共享基准）、
 * viewer 版释放 map + lightMap 两个槽位、game 版只释放 map。共享版取并集（即 debug 的
 * 11 槽位）——`dispose` 幂等，多释放只影响换图后旧资源的回收，不改任何渲染输出；
 * game 与 viewer 由此补上 lightMap 图集等槽位的释放（原先每次换图在显存里多留一份旧图集）。
 *
 * 调用约束：只对即将丢弃的子树调用（三应用都只对 `userData.isBspModel` 的 BSP 模型子树
 * 调用；`RenderSession.disposeScene` 另外对主根/天空组/spot 光柱调用）；不要对仍被其他
 * 场景引用的资源所在子树调用。
 */

import * as THREE from 'three';

/** 材质标准贴图槽位（原 debug 版的 11 槽并集）；重复 dispose 幂等。 */
const MATERIAL_TEXTURE_KEYS = [
  'map',
  'lightMap',
  'emissiveMap',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'alphaMap',
  'bumpMap',
  'specularMap',
  'envMap',
];

/** 防止「替换材质 ↔ 原始材质」链（或病态自引用）导致递归死循环。 */
const materialsBeingDisposed = new WeakSet<THREE.Material>();

/** 释放单个材质的槽位贴图并 dispose 自身；整槽替换掉的原始材质沿 userData 链一并释放。 */
function disposeMaterial(mat: THREE.Material): void {
  const first = !materialsBeingDisposed.has(mat);
  if (first) materialsBeingDisposed.add(mat);
  const ud = mat.userData as
    | { __vbspAmbCubeTex?: THREE.Texture; __vbspReplacedMaterial?: THREE.Material }
    | undefined;
  const ambTex = ud?.__vbspAmbCubeTex;
  if (ambTex?.isTexture) ambTex.dispose();
  // 释放材质引用的各张贴图（列表覆盖 map/lightMap/emissive 等常用槽位；重复 dispose 幂等）
  for (const key of MATERIAL_TEXTURE_KEYS) {
    const tex = (mat as unknown as Record<string, unknown>)[key] as THREE.Texture | undefined;
    if (tex?.isTexture) tex.dispose();
  }
  mat.dispose();
  // 整槽替换的原始材质（`seedRiverWater` 的河道兜底、`applyRefractShaders` 的折射材质）已经
  // 不在场景里，`disposeObject` 遍历只看得见替换后的材质 ⇒ 原材质的槽位贴图（含被替换着色器
  // 以 uMap 复用的 map）在这里补释放，否则每次换图都在显存里多留一份。链式替换由递归覆盖。
  const replaced = ud?.__vbspReplacedMaterial;
  if (first && replaced && replaced !== mat) disposeMaterial(replaced);
}

/** 逐渲染对象释放几何、材质及其引用的贴图（槽位清单见文件头）；重复 dispose 幂等。 */
export function disposeObject(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    // 原实现只认 `isMesh`，于是 Points / Line / LineSegments / Sprite 的 geometry/material
    // 完全不释放（换图后留在显存）。这里按「带 geometry 或 material 的渲染对象」统一处理。
    const target = child as THREE.Object3D & {
      isSprite?: boolean;
      isInstancedMesh?: boolean;
      geometry?: THREE.BufferGeometry;
      material?: THREE.Material | THREE.Material[];
    };
    const geometry = target.geometry;
    const material = target.material;
    if (!geometry && !material) return;
    // Sprite 的 geometry 是 three 模块级共享对象（内部 `_geometry`）：整图销毁时不能 dispose，
    // 否则之后新建的 Sprite 会拿到已释放的几何（换图后 sprite 实体变空/报错）。
    if (!target.isSprite) geometry?.dispose();
    if (target.isInstancedMesh) {
      (target as unknown as THREE.InstancedMesh).dispose?.();
    }
    const materials = Array.isArray(material) ? material : material ? [material] : [];
    for (const mat of materials) {
      if (mat) disposeMaterial(mat);
    }
  });
}
