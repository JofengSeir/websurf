/** BSP 加载：WASM 懒初始化 → 元数据 → 出生点 → 默认纹理包 → GLB 导出。 */

export interface ObserverBindings {
  ready(): Promise<void>;
  BspProcessor: new (bytes: Uint8Array) => {
    metadata(): string;
    parse_spawn_points(): string;
    parse_entities(): string;
    parse_pvs_data(): string;
    export_entity_io?(): string;
    export_glb_with_pakfile_models_with_defaults_and_lights(defaults: string): Uint8Array;
    export_glb_with_pakfile_models(): Uint8Array;
    collect_fallback_candidates?(): string;
    take_mosaic_manifest(): string;
    free(): void;
  };
  decode_vtf_to_png(bytes: Uint8Array): Uint8Array;
  decompress_mtz(bytes: Uint8Array): string;
  parse_mtz_index?(bytes: Uint8Array): string;
  mosaic_decode(code: string, scale: number): Uint8Array;
}
import { loadDefaultsForBsp } from '../../../ts-shared/materials/defaults.js';
import { installVmtFallback } from '../../../ts-shared/materials/vmt-fallback.js';
import { fogParamsFromEntities } from '../../../renderer-shared/environment/fog-controller.js'; import { skyCameraFromEntities, type SkyCameraParams } from '../../../renderer-shared/environment/miniature-sky.js'; import { buildSkyboxCubeTexture, collectSkyboxFaces, type SkyboxProcessorLike } from '../../../renderer-shared/environment/skybox.js';

export interface BspMeta {
  schema_version?: number;
  magic?: string;
  bsp_version?: number;
  dialect?: string;
  map_name?: string;
  num_models?: number;
  num_faces?: number;
  num_vertices?: number;
  num_brushes?: number;
  num_static_props?: number;
  packed_files?: number;
}

export interface SpawnPoint {
  classname: string;
  origin: number[];
  angles: number[];
}

export interface BspLoadResult {
  fileName: string;
  meta: BspMeta;
  spawnPoints: SpawnPoint[];
  /** 推荐出生点下标（wasm 规则：有 info_player_start 时取它的下标，否则 0）。 */
  primary: number;
  glbBytes: ArrayBuffer; skyboxTexture: import('three').CubeTexture | null; /** 纹理画质 manifest（`{ 纹理名小写: mosaic v4 字节码 }`，GLB 导出后由 `take_mosaic_manifest` 取出的副产物）；无 mosaic 数据时为空对象。 */ mosaicManifest: Record<string, string>;
  /** 地图雾（`env_fog_controller`）；无控制器为 null。 */
  fogParams: { color: number; start: number; end: number; maxDensity: number } | null;
  /** 3D 天空盒的 `sky_camera` 参数；无则 null（渲染端不加天空层）。 */
  skyCamera: SkyCameraParams | null;
  /** `parse_pvs_data` 的载荷（天空区判据按 cluster 采样用）。 */
  pvsJson: string;
  /** Source 实体 I/O 无损数据（`export_entity_io`，必须在 GLB 导出之前取）。wasm 产物没有该方法时缺省 ⇒ viewer 不启用通用实体运行期，其余产物照常。 */
  entityIoJson?: string;
  /** 解析 + GLB 导出的耗时（ms），`performance.now` 前后差值。 */
  elapsedMs: number;
}

export async function loadBspFile(bindings: ObserverBindings, file: File, onProgress?: (stage: string) => void): Promise<BspLoadResult> {
  const { BspProcessor, decode_vtf_to_png, decompress_mtz, parse_mtz_index } = bindings;
  await bindings.ready();
  const stage = async (s: string): Promise<void> => {
    if (onProgress) {
      onProgress(s);
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  // 先让出一帧：解析与导出都在同步段内完成，不给浏览器绘制机会就没有加载反馈
  await new Promise((r) => setTimeout(r, 0));

  const t0 = performance.now();
  await stage('WASM 解析中');
  const proc = new BspProcessor(new Uint8Array(await file.arrayBuffer()));
  // 解析/导出全程借用同一个 wasm 句柄，结束（含异常）后必须显式 free，
  // 否则 WASM 线性内存不会回收、反复换图会持续增长。
  try {
  const meta = JSON.parse(proc.metadata()) as BspMeta;
  await stage('解析出生点/传送点/PVS');
  // parse_spawn_points 是借用方法，必须先于取走 Bsp 实例的 GLB 导出调用
  const spawnJson = proc.parse_spawn_points(); const skyboxFaces = collectSkyboxFaces(proc as typeof proc & SkyboxProcessorLike, (v) => decode_vtf_to_png(v)); const entitiesJson = proc.parse_entities(); const pvsJson = proc.parse_pvs_data(); const fogParams = fogParamsFromEntities(entitiesJson); const skyCamera = skyCameraFromEntities(entitiesJson);
  // 实体 I/O 必须先于 `export_glb*` 取（那些导出会消费 BSP 实例）。
  // wasm 产物没有该方法时保持 undefined，viewer 降级为「不启用实体运行期」。
  let entityIoJson: string | undefined;
  const ioExporter = (proc as { export_entity_io?: () => string }).export_entity_io;
  if (typeof ioExporter === 'function') {
    try {
      entityIoJson = ioExporter.call(proc);
    } catch (e) {
      console.warn('[bsp] 实体 I/O 导出失败，本图不启用 Source 实体运行期:', e);
    }
  }
  await stage('加载默认纹理包');
  // 回退 VMT 文本表（游戏本体自带材质的原文）：必须在预扫与导出前装入；取不到只降级为「缺 VMT」
  await installVmtFallback(proc);
  let candidateGroups: string[][] | undefined;
  if (parse_mtz_index && typeof proc.collect_fallback_candidates === 'function') {
    try {
      candidateGroups = JSON.parse(proc.collect_fallback_candidates()) as string[][];
    } catch (e) {
      console.warn('[bsp] 预扫回退候选键失败，回退整包加载:', e);
    }
  }
  const defaultsJson = await loadDefaultsForBsp(decompress_mtz, {
    parseMtzIndex: parse_mtz_index,
    candidateGroups,
  });
  await stage('导出 GLB（含 PAKFILE 模型）');
  let glb: Uint8Array;
  try {
    glb = proc.export_glb_with_pakfile_models_with_defaults_and_lights(defaultsJson);
  } catch (e) {
    console.warn('[bsp] 带默认纹理回退的 GLB 导出失败，回退无回退导出:', e);
    glb = proc.export_glb_with_pakfile_models();
  }
  // mosaic manifest 必须在 GLB 导出之后取：GLB 导出解码 VTF 时会顺手把图缩成 mosaic，这里直接复用那份结果。
  const mosaicManifestJson = proc.take_mosaic_manifest();
  const glbBytes = glb.buffer.slice(
    glb.byteOffset,
    glb.byteOffset + glb.byteLength,
  ) as ArrayBuffer;
  const elapsedMs = performance.now() - t0; const skyboxTexture = await buildSkyboxCubeTexture(skyboxFaces);

  const spawnData = JSON.parse(spawnJson) as {
    spawn_points?: SpawnPoint[];
    primary?: number;
    total?: number;
  };
  const spawnPoints = spawnData.spawn_points ?? [];
  const primary = spawnData.primary ?? 0;

  return { fileName: file.name, meta, spawnPoints, primary, glbBytes, skyboxTexture, fogParams, skyCamera, pvsJson, entityIoJson, elapsedMs, mosaicManifest: JSON.parse(mosaicManifestJson) as Record<string, string> };
  } finally {
    proc.free();
  }
}

/** 把底层异常翻译成人话；返回 [给人看的一句, 原始信息]。判据是对 `message` 依次做正则匹配（解析类 → WASM/网络类 → 内存类），全不中时给通用文案；第二个元素始终是原始信息，供引导层的「详情」行展示。 */
export function humanizeBspError(e: unknown): [string, string] {
  const raw = e instanceof Error ? e.message : String(e);
  if (/magic|format|parse|binrw|unexpected|invalid/i.test(raw)) {
    return ['这不是有效的（或暂不支持的）BSP 地图文件', raw];
  }
  if (/wasm|fetch|404|network/i.test(raw)) {
    return ['运行时组件缺失：请先完成构建（npm run build:wasm）', raw];
  }
  if (/memory|allocation/i.test(raw)) {
    return ['地图过大，内存不足导致解析失败', raw];
  }
  return ['地图加载失败', raw];
}
