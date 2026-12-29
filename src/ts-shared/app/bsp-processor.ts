import { buildWorldBundle, type BspProcessorLike, type WorldBuilderOptions } from '../phys/world-builder.js';
import { collectSkyboxFaces, type SkyboxProcessorLike } from '../world/skybox-extract.js';

export interface GameplayBspProcessor extends BspProcessorLike, SkyboxProcessorLike {
  free(): void;
}

/** 取得处理器所有权。在 GLB 导出取走 BSP 前读取天空与实体，失败时也必须释放 WASM 对象。 */
export async function consumeGameplayBsp(
  proc: GameplayBspProcessor,
  decodeVtf: Parameters<typeof collectSkyboxFaces>[1],
  options: WorldBuilderOptions,
) {
  try {
    const entitiesJson = proc.parse_entities();
    const skyboxFaces = collectSkyboxFaces(proc, decodeVtf, entitiesJson);
    const bundle = await buildWorldBundle(proc, options);
    return { bundle, skyboxFaces, entitiesJson };
  } finally {
    proc.free();
  }
}
