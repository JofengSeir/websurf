/** BSP 加载：WASM 懒初始化 → 元数据 → 出生点 → 默认纹理包 → GLB 导出。 */

import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, mosaic_decode } from '../../pkg/websurf_viewer_wasm.js';
import { base64ToBytes, readEmbeddedWasmB64 } from '../../../../src/ts-shared/wasm/loader.js';
import { loadDefaultsJson } from '../../../../src/ts-shared/materials/defaults.js';
import { installVmtFallback } from '../../../../src/ts-shared/materials/vmt-fallback.js';
import { fogParamsFromEntities } from '../../../../src/renderer-shared/environment/fog-controller.js'; import { skyCameraFromEntities, type SkyCameraParams } from '../../../../src/renderer-shared/environment/miniature-sky.js'; import { buildSkyboxCubeTexture, collectSkyboxFaces, type SkyboxProcessorLike } from '../../../../src/renderer-shared/environment/skybox.js';

export interface BspMeta {
  schema_version?: number;
  magic?: string;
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
  glbBytes: ArrayBuffer; skyboxTexture: import('three').CubeTexture | null; /** 纹理画质 manifest（`{ 纹理名小写: mosaic v4 字节码 }`，P6 新增导出）；无 mosaic 数据时为空对象。 */ mosaicManifest: Record<string, string>;
  /** 地图雾（`env_fog_controller`）；无控制器为 null。 */
  fogParams: { color: number; start: number; end: number; maxDensity: number } | null;
  /** 3D 天空盒的 `sky_camera` 参数；无则 null（渲染端不加天空层）。 */
  skyCamera: SkyCameraParams | null;
  /** `parse_pvs_data` 的载荷（天空区判据按 cluster 采样用）。 */
  pvsJson: string;
  /** Source 实体 I/O 无损数据（`export_entity_io`，必须在 GLB 导出之前取）。 wasm 未重建时缺省 ⇒ viewer 不启用通用实体运行期，其余产物照常。 */
  entityIoJson?: string;
  /** 解析 + GLB 导出的耗时（ms），`performance.now` 前后差值。 */
  elapsedMs: number;
}

let wasmReady: Promise<void> | null = null;

/** 动态插入 classic `<script>` 并等它加载完（回退分支加载 wasm-embedded.js 用）；三条路径都移除标签，超时 10 s。 */
function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script'); const fail = (m: string): void => { s.remove(); reject(new Error(m)); };
    s.src = src; s.onload = () => { clearTimeout(timer); s.remove(); resolve(); };
    s.onerror = () => { clearTimeout(timer); fail(`script 加载失败: ${src}`); };
    const timer = setTimeout(() => fail(`script 加载超时（10s）: ${src}`), 10_000);
    document.head.appendChild(s);
  });
}
/** 确保 WASM 就绪。结果缓存在模块级 `wasmReady`，重复调用只 await 同一个 Promise。 */
export function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = (async () => {
      // 判定统一为「非空字符串」（共享层 loader）：空串 / 非字符串注入不算命中
      const embedded = readEmbeddedWasmB64();
      if (embedded) {
        // single 构建（file:// 双击）：base64 内嵌在 app.js，直接同步初始化
        console.log('[wasm] 路径：内嵌命中（single 构建的 app.js 内嵌）');
        initSync({ module: base64ToBytes(embedded) });
        return;
      }
      // ① 请求外置 WASM（multi 部署主路径；dev 同源也走这条）
      const url = new URL('./websurf_viewer_wasm_bg.wasm', import.meta.url);
      try {
        const resp = await fetch(url);
        if (resp.ok) {
          console.log('[wasm] 路径：外置请求成功（multi 部署主路径）');
          initSync({ module: await resp.arrayBuffer() });
          return;
        }
        console.warn(`[wasm] 外置请求 ${resp.status}，回退内嵌副本…`);
      } catch {
        console.warn('[wasm] 外置请求失败（file:// 或网络），回退内嵌副本…');
      }
      // ② 回退：动态加载 wasm-embedded.js（multi 构建生成的内嵌副本）
      await loadScript(new URL('./wasm-embedded.js', import.meta.url).href);
      const fallback = readEmbeddedWasmB64();
      if (fallback) {
        console.log('[wasm] 路径：内嵌回退副本命中（wasm-embedded.js）');
        initSync({ module: base64ToBytes(fallback) });
        return;
      }
      // ③ 外置与内嵌回退都不可用 → 抛错
      throw new Error(
        'WASM 加载失败：外置请求与内嵌回退均不可用——请运行 npm run build:wasm 后重试',
      );
    })().catch((e) => { wasmReady = null; throw e; }); // 失败不缓存：断网→联网后再调一次会重试
  }
  return wasmReady;
}

export async function loadBspFile(file: File, onProgress?: (stage: string) => void): Promise<BspLoadResult> {
  await ensureWasm();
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
  // parse_spawn_points 是借用方法，必须在取走 Bsp 实例的 GLB 导出之前调用
  const spawnJson = proc.parse_spawn_points(); const skyboxFaces = collectSkyboxFaces(proc as BspProcessor & SkyboxProcessorLike, (v) => decode_vtf_to_png(v)); const entitiesJson = proc.parse_entities(); const pvsJson = proc.parse_pvs_data(); const fogParams = fogParamsFromEntities(entitiesJson); const skyCamera = skyCameraFromEntities(entitiesJson);
  // 实体 I/O 必须在 `export_glb*` 之前取（那些导出会消费 BSP 实例）。
  // 老 wasm 产物没有该方法 ⇒ 保持 undefined，viewer 降级为「不启用实体运行期」。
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
  // 缺失纹理回退（与 game 同款）：装载失败回落 '{}'（无回退表），导出失败回落裸导出
  const defaultsJson = await loadDefaultsJson(decompress_mtz);
  // 回退 VMT 文本表（游戏本体自带材质的原文）：必须在导出前装入；取不到只降级为「缺 VMT」
  await installVmtFallback(proc);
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

// P6：本文件是 viewer 侧唯一导入 `pkg/` 的地方（见文件头），画质切换需要 mosaic 解码，
// 故在这里转出，`core/scene.ts` 从本模块取（不新开第二个 pkg 导入点）。
export { mosaic_decode };
