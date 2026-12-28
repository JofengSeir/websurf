/** 世界构建器：把 `BspProcessorLike` 的一串字节级导出收敛成一份可跨线程传递的 `WorldBundle`。 */

import { bspYawToCsYaw } from './angles.js';
import { loadDefaultsForBsp, type ParseMtzIndex } from '../materials/defaults.js';
import { installVmtFallback } from '../materials/vmt-fallback.js';

/** 本函数用到的 `BspProcessor` 结构面（各工程 `pkg` 的 `BspProcessor` 都满足）。 */
export interface BspProcessorLike {
  metadata(): string;
  parse_spawn_points(): string;
  parse_teleports(): string;
  parse_pvs_data(): string;
  export_brushes_planes(filterJson: string): string;
  export_model_tri_colliders(): string;
  export_model_phy_colliders(): string;
  /** WSBW 二进制 brush 块（与 `export_brushes_planes` 同一份提取，只是不序列化 JSON）。 */
  export_brushes_planes_bin?(filterJson: string): Uint8Array;
  /** WSBW 二进制模型碰撞块，按 `source`（`auto` / `visual` / `phy`）在 Rust 侧选源+回退。 */
  export_model_colliders_bin?(source: string): Uint8Array;
  /** 单独出 `.phy` / 可视网格二进制块（当前 TS 管线不用，留给调试/对照）。 */
  export_model_phy_colliders_bin?(): Uint8Array;
  export_model_tri_colliders_bin?(): Uint8Array;
  /** `.phy` 凸体的生成补面（VBSP `AddBrushBevels` 移植）；只有 debug 的 pkg 导出。 */
  export_model_phy_bevels?(): string;
  /** 取 `export_glb*` 顺带产出的 mosaic manifest（画质切换数据源，JSON 文本）。 */
  take_mosaic_manifest(): string;
  export_missing_textures(): string;
  /** Source 实体 I/O 无损数据（`render_bundle::EntityIoData` 的 JSON）。 */
  export_entity_io?(): string;
  /** `color_correction` 实体与其 32³ `.raw` LUT（JSON 数组文本）；只有新版 wasm 提供。 */
  export_color_corrections?(): string;
  export_glb_with_pakfile_models_with_defaults(defaultsJson: string): Uint8Array;
  export_glb_with_pakfile_models_with_defaults_and_lights(defaultsJson: string): Uint8Array;
  export_glb_with_pakfile_models(): Uint8Array;
  collect_fallback_candidates?(): string;
}

/** 模型碰撞体的来源档位：`visual` 取可视网格，`phy` 取模型自带 `.phy` 凸包，`auto` 先 `phy`、缺失的模型再回退可视网格。 */
export type ColliderSource = 'auto' | 'visual' | 'phy';

/** 场景元数据。前五个字段是 `metadata` 的必读项，读不到时分别退化为 `''` 与 `0`；其余为可选透传字段，只有 debug 侧的 `metadata` 会给出（用 `!== undefined` 判定后展开，故 game 侧产出的对象里这些键不存在而不是 `undefined`）。 */
export interface WorldMetadata {
  mapName: string;
  numFaces: number;
  numVertices: number;
  numBrushes: number;
  numModels: number;
  // debug 特有（元数据面板展示；game 无则缺省）
  magic?: string;
  bspVersion?: number;
  dialect?: 'css' | 'csgo' | 'strata';
  numLeaves?: number;
  numNodes?: number;
  numEntities?: number;
  numStaticProps?: number;
  packedFiles?: number;
}

/** 一次解析的全部产出。 */
export interface WorldBundle {
  metadata: WorldMetadata;
  brushJson: string;
  triJson: string;
  /** WSBW 二进制 brush 块（独立 `ArrayBuffer`，主线程建完世界后可直接 transfer）。只有 `colliderEncoding` 含 `bin` 且 wasm 提供该导出时存在。 */
  brushBin?: ArrayBuffer;
  /** WSBW 二进制模型碰撞块；只有 `colliderEncoding` 含 `bin` 且 wasm 提供该导出时存在。 */
  triBin?: ArrayBuffer;
  /** `.phy` 凸体块的生成补面 JSON（`export_model_phy_bevels` 的输出；只服务 debug 的第六路线框显示）。该导出只有 debug 的 `pkg` 提供，其余工程为 `'[]'`。 */
  phyBevelsJson: string;
  teleportJson: string;
  spawnJson: string;
  pvsJson: string;
  /** GLB 字节（transfer 零拷贝用；buffer.slice 独立副本）。 */
  glbBytes: ArrayBuffer;
  /** 纹理画质 manifest（画质切换数据源；失败时缺省）。 */
  mosaicManifest?: string;
  /** 缺失材质纹理列表（collectMissingTextures 时收集；失败时缺省）。 */
  missingTextures?: string[];
  /** Source 实体 I/O 原文 + 全部 `model="*N"` 实体体积（`export_entity_io` 的 JSON 文本）。 */
  entityIoJson?: string;
  /** `color_correction` LUT 列表（`export_color_corrections()` 的 JSON 文本）；缺省 = 本图无可用 LUT。 */
  colorCorrectionsJson?: string;
  /** 初始出生点（Y-up 坐标 + cs-movement yaw）。 */
  spawn: { x: number; y: number; z: number; yawDeg: number };
  /** 全部出生点列表（spawn 下拉切换用；[[x,y,z,yaw], ...]）。 */
  spawnList: Array<[number, number, number, number]>;
}

/** 构建选项；四项全部可省。 */
export interface WorldBuilderOptions {
  /** 模型碰撞来源（debug 三档；game 固定 auto 等价，缺省 auto）。 */
  colliderSource?: ColliderSource;
  /** 碰撞数据编码：`json` 只出 JSON 文本，`bin` 只出 WSBW 二进制块（缺导出时整对回退 JSON），`both` 两者都出；缺省 `json`。 */
  colliderEncoding?: 'json' | 'bin' | 'both';
  /** export_brushes_planes 过滤 JSON（缺省 = Rust ColliderFilter::default）。 */
  brushFilterJson?: string;
  /** 收集缺失纹理列表（export_missing_textures；debug 特有）。 */
  collectMissingTextures?: boolean;
  /** 默认纹理包解压函数（两端 pkg decompress_mtz 注入；缺省跳过 mtz 回退）。 */
  decompressMtz?: (bytes: Uint8Array) => string;
  /** MTZ7 头部索引解析函数（两端 pkg parse_mtz_index 注入；启用 HTTP Range 按需切片）。 */
  parseMtzIndex?: ParseMtzIndex;
  /** 解析阶段提示回调（debug 刷状态区；回调后让出主线程）。 */
  onProgress?: (stage: string) => void;
  /** 可选：textures.mtz 绝对 URL（Worker 环境不能解析相对 './textures.mtz'）。 */
  mtzUrl?: string;
  /** 可选：vmts.json 绝对 URL（Worker 环境不能解析相对 'vmts.json'）。 */
  vmtsUrl?: string;
  /** 可选：内嵌 textures.mtz base64（single 构建传给 Worker）。 */
  embeddedMtzB64?: string;
}

/** 缺省 brush 过滤条件；五个键与 Rust 侧 `ColliderFilter::default` 逐字段同值。 */
const DEFAULT_BRUSH_FILTER = {
  include_ladder: true,
  include_solid: true,
  min_brush_volume: 0,
  skip_sky: false,
  skip_nodraw: false,
};

/** 执行完整解析管线。 */
export async function buildWorldBundle(
  proc: BspProcessorLike,
  options: WorldBuilderOptions = {},
): Promise<WorldBundle> {
  const yieldUi = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  /** 切出独立 `ArrayBuffer`（copy，byteOffset=0），供 `postMessage` transfer。 */
  const toTransferable = (bytes: Uint8Array): ArrayBuffer => {
    const copy = new Uint8Array(bytes);
    return copy.buffer as ArrayBuffer;
  };
  const stage = async (s: string): Promise<void> => {
    if (options.onProgress) {
      options.onProgress(s);
      await yieldUi();
    }
  };

  await stage('WASM 解析中');
  const rawMeta = JSON.parse(proc.metadata()) as Record<string, unknown>;
  const metadata: WorldMetadata = {
    mapName: String(rawMeta.map_name ?? ''),
    numFaces: Number(rawMeta.num_faces ?? 0),
    numVertices: Number(rawMeta.num_vertices ?? 0),
    numBrushes: Number(rawMeta.num_brushes ?? 0),
    numModels: Number(rawMeta.num_models ?? 0),
    // debug 元数据面板扩展字段（game 的 metadata 无则缺省）
    ...(rawMeta.magic !== undefined ? { magic: String(rawMeta.magic) } : {}),
    ...(rawMeta.bsp_version !== undefined ? { bspVersion: Number(rawMeta.bsp_version) } : {}),
    ...(rawMeta.dialect === 'css' || rawMeta.dialect === 'csgo' || rawMeta.dialect === 'strata'
      ? { dialect: rawMeta.dialect }
      : {}),
    ...(rawMeta.num_leaves !== undefined ? { numLeaves: Number(rawMeta.num_leaves) } : {}),
    ...(rawMeta.num_nodes !== undefined ? { numNodes: Number(rawMeta.num_nodes) } : {}),
    ...(rawMeta.num_entities !== undefined ? { numEntities: Number(rawMeta.num_entities) } : {}),
    ...(rawMeta.num_static_props !== undefined ? { numStaticProps: Number(rawMeta.num_static_props) } : {}),
    ...(rawMeta.packed_files !== undefined ? { packedFiles: Number(rawMeta.packed_files) } : {}),
  };

  await stage('解析出生点/传送点/PVS');
  const spawnJson = proc.parse_spawn_points();
  const teleportJson = proc.parse_teleports();
  const pvsJson = proc.parse_pvs_data();
  // 实体 I/O 必须在 export_glb* 前取（同一条「GLB 消费 BSP」理由）。
  // wasm 未提供该方法时 ⇒ 不启用实体运行期，其余字段照常产出。
  let entityIoJson: string | undefined;
  if (typeof proc.export_entity_io === 'function') {
    try {
      entityIoJson = proc.export_entity_io();
    } catch (e) {
      console.warn('[load-bsp] 实体 I/O 导出失败，本图不启用 Source 实体运行期:', e);
    }
  }
  // 颜色校正 LUT 同样在 export_glb* 前取：导出会消费 BSP 数据（共用的 pakfile 读取路径）。
  // 旧 wasm 没有该方法时保持 undefined，渲染端按「本图无 LUT」降级。
  let colorCorrectionsJson: string | undefined;
  if (typeof proc.export_color_corrections === 'function') {
    try {
      colorCorrectionsJson = proc.export_color_corrections();
    } catch (e) {
      console.warn('[load-bsp] color_correction LUT 导出失败，本图不启用颜色校正:', e);
    }
  }

  await stage('导出碰撞体');
  const filterJson = options.brushFilterJson ?? JSON.stringify(DEFAULT_BRUSH_FILTER);
  // 碰撞数据编码： json —— 两块 JSON 文本（缺省）； bin —— 只出 WSBW 二进制块（apps/game 省掉 JSON 字符串化与 Worker 侧解析）； both —— 两套都出。
  const encoding = options.colliderEncoding ?? 'json';
  const binCapable =
    typeof proc.export_brushes_planes_bin === 'function' &&
    typeof proc.export_model_colliders_bin === 'function';
  if (encoding !== 'json' && !binCapable) {
    console.warn('[load-bsp] 当前 wasm 没有 WSBW 二进制导出，碰撞数据退回 JSON');
  }
  const useBin = encoding !== 'json' && binCapable;
  const emitJson = encoding !== 'bin' || !useBin;

  // colliderSource 选源规则（JSON / 二进制两档共用同一判据）：
  // visual → 可视网格三角形；phy → 模型自带 .phy 凸包；
  // auto → 先 phy，再按实例把 .phy 缺失的模型补成可视网格。
  const colliderSource = options.colliderSource ?? 'auto';

  // 两块二进制先各试一次。成对是硬约束：没有任何消费者接受「一块二进制 + 一块 JSON」，
  // 缺一块就把整对作废并强制走 JSON 两件套，否则 game 会落到 world-json 却带着 '[]'。
  let brushBin: ArrayBuffer | undefined;
  let triBin: ArrayBuffer | undefined;
  if (useBin) {
    try {
      brushBin = toTransferable(proc.export_brushes_planes_bin!(filterJson));
    } catch (e) {
      console.warn('[load-bsp] brush 二进制导出失败，退回 JSON:', e);
    }
    try {
      triBin = toTransferable(proc.export_model_colliders_bin!(colliderSource));
    } catch (e) {
      console.warn('[load-bsp] 模型碰撞二进制导出失败，退回 JSON:', e);
    }
    if (!brushBin || !triBin) {
      console.warn('[load-bsp] WSBW 二进制块不完整，退回 JSON 两件套');
      brushBin = undefined;
      triBin = undefined;
    }
  }
  const useJson = emitJson || !brushBin || !triBin;

  let brushJson = '[]';
  if (useJson) {
    brushJson = proc.export_brushes_planes(filterJson);
  }

  // JSON 三角碰撞档：按 colliderSource 选源，任何一步抛错都落到下面的 catch：
  // 先重试 visual，再失败才给 '[]'。二进制档的选源+逐模型回退由 Rust 侧一条路完成。
  let triJson = '[]';
  // 已知的实例数：auto 分支上面已得，其余分支留空（避免为一行日志数字整表 JSON.parse）
  let triCount: number | undefined;
  if (useJson) {
    try {
      if (colliderSource === 'visual') {
        triJson = proc.export_model_tri_colliders();
      } else if (colliderSource === 'auto') {
        // 逐模型回退：`.phy` 优先，缺失/解析失败的模型改用可视网格三角形。
        // 整表为空才回退不够用——`.phy` 缺失只影响个别模型，而其余模型已产出条目 ⇒ 那些模型
        // 静默无碰撞。
        const phyArr = JSON.parse(proc.export_model_phy_colliders()) as Array<{ name: string }>;
        const have = new Set(phyArr.map((e) => e.name));
        const visArr = JSON.parse(proc.export_model_tri_colliders()) as Array<{ name: string }>;
        const fallback = visArr.filter((e) => !have.has(e.name));
        triJson = JSON.stringify(phyArr.concat(fallback));
        triCount = phyArr.length + fallback.length;
        console.log(
          `[load-bsp] 模型碰撞(auto)：.phy ${phyArr.length} 实例 + 可视回退 ${fallback.length} 实例（${new Set(fallback.map((e) => e.name)).size} 模型）`,
        );
      } else {
        triJson = proc.export_model_phy_colliders();
      }
      const triDesc = triCount === undefined
        ? `${(triJson.length / 1048576).toFixed(1)} MB`
        : `${triCount} 个实例`;
      console.log(`[load-bsp] 模型三角形碰撞网格(${colliderSource}): ${triDesc}`);
    } catch (e) {
      console.warn('[load-bsp] 模型碰撞导出失败，回退可视网格:', e);
      try {
        triJson = proc.export_model_tri_colliders();
      } catch {
        triJson = '[]';
      }
    }
  }
  if (triBin) {
    console.log(
      `[load-bsp] 模型碰撞二进制(${colliderSource}): ${(triBin.byteLength / 1048576).toFixed(1)} MB`,
    );
  }

  // `.phy` 凸体的生成补面（VBSP `AddBrushBevels` 的移植，只服务 debug 的第六路线框）。
  // 该导出只有 debug 的 `pkg` 提供，其余工程 `typeof` 判定为 undefined ⇒ 保持 '[]'。
  // 必须在 `export_glb*` 前取：那些导出会消费 BSP 数据（与上面两组同一条理由）。
  let phyBevelsJson = '[]';
  if (typeof proc.export_model_phy_bevels === 'function') {
    try {
      phyBevelsJson = proc.export_model_phy_bevels();
    } catch (e) {
      console.warn('[load-bsp] .phy 补面导出失败（第六路线框不可用）:', e);
    }
  }

  await stage('导出 GLB（含 PAKFILE 模型）');
  // 回退 VMT 文本表（游戏本体自带材质的原文）：必须在缺失纹理扫描、预扫与导出前装入；取不到只降级为「缺 VMT」
  await installVmtFallback(proc, options.vmtsUrl ?? 'vmts.json');
  // 缺失纹理必须在 export_glb* 前取：导出会消费 BSP 的 face/材质数据。
  // （mosaic manifest 相反，必须在 GLB 之后 take）
  let missingTextures: string[] | undefined;
  if (options.collectMissingTextures) {
    try {
      missingTextures = JSON.parse(proc.export_missing_textures()) as string[];
    } catch (e) {
      console.warn('[load-bsp] 缺失纹理列表生成失败:', e);
    }
  }
  // 默认纹理包：注入 decompressMtz 才走这段；若同时注入 parseMtzIndex 与 collect_fallback_candidates
  // 则仅通过 HTTP Range 拉取当前地图实际缺失的贴图分片，否则回退整包。
  let defaultsJson = '{}';
  if (options.decompressMtz) {
    let candidateGroups: string[][] | undefined;
    if (options.parseMtzIndex && typeof proc.collect_fallback_candidates === 'function') {
      try {
        candidateGroups = JSON.parse(proc.collect_fallback_candidates()) as string[][];
      } catch (e) {
        console.warn('[load-bsp] 预扫回退候选键失败，回退整包加载:', e);
      }
    }
    defaultsJson = await loadDefaultsForBsp(options.decompressMtz, {
      mtzUrl: options.mtzUrl,
      embeddedMtzB64: options.embeddedMtzB64,
      parseMtzIndex: options.parseMtzIndex,
      candidateGroups,
    });
  }
  let glbBytes: Uint8Array;
  try {
    glbBytes = proc.export_glb_with_pakfile_models_with_defaults_and_lights(defaultsJson);
  } catch (e) {
    console.warn('[load-bsp] 带默认纹理回退的 GLB 导出失败，回退无回退导出:', e);
    glbBytes = proc.export_glb_with_pakfile_models();
  }
  // 独立副本：wasm 线性内存会增长/复用，直接 transfer 原视图会连带 detach 整块内存。
  const glbBuffer = glbBytes.buffer.slice(
    glbBytes.byteOffset,
    glbBytes.byteOffset + glbBytes.byteLength,
  );

  // mosaic manifest 是唯一必须在 GLB 之后取的数据：export_glb* 解码 VTF 时已顺手产出， take_mosaic_manifest 直接复用那份结果。
  let mosaicManifest: string | undefined;
  try {
    mosaicManifest = proc.take_mosaic_manifest();
  } catch (e) {
    console.warn('[load-bsp] mosaic manifest take 失败（画质切换不可用）:', e);
  }

  // 出生点解析：primary 越界或为负时退到索引 0，再退到列表首项，最终退到固定占位点。
  // yaw 取 `angles[1]`（BSP 原始 Source yaw）经 `bspYawToCsYaw` 换算。
  const spawnData = JSON.parse(spawnJson) as {
    spawn_points?: Array<{ classname: string; origin: number[]; angles: number[] }>;
    primary?: number;
  };
  const spawnPoints = spawnData.spawn_points ?? [];
  const primaryIdx = (spawnData.primary ?? 0) >= 0 ? (spawnData.primary ?? 0) : 0;
  const primary = spawnPoints[primaryIdx] ?? spawnPoints[0];
  const spawn = primary
    ? {
        x: primary.origin[0],
        y: primary.origin[1],
        z: primary.origin[2],
        yawDeg: bspYawToCsYaw(primary.angles[1]),
      }
    : { x: 0, y: 100, z: 0, yawDeg: 0 };
  const spawnList: Array<[number, number, number, number]> = spawnPoints.map((sp) => [
    sp.origin[0],
    sp.origin[1],
    sp.origin[2],
    bspYawToCsYaw(sp.angles[1]),
  ]);

  return {
    metadata,
    brushJson,
    triJson,
    brushBin,
    triBin,
    phyBevelsJson,
    teleportJson,
    spawnJson,
    pvsJson,
    glbBytes: glbBuffer instanceof ArrayBuffer ? glbBuffer : new Uint8Array(glbBuffer).slice().buffer,
    mosaicManifest,
    missingTextures,
    entityIoJson,
    colorCorrectionsJson,
    spawn,
    spawnList,
  };
}
