/** 共享 BSP 载入与解析流水线：Worker 优先 + 主线程回退，统一提取 skyboxFaces、fogParams、skyCamera 与 WorldBundle。 */

import { buildWorldBundle } from '../phys/world-builder.js';
import { loadBspInWorker } from './bsp-worker-client.js';
import { collectSkyboxFaces, type SkyboxProcessorLike } from '../../renderer-shared/environment/skybox.js';
import { fogParamsFromEntities } from '../../renderer-shared/environment/fog-controller.js';
import { skyCameraFromEntities } from '../../renderer-shared/environment/miniature-sky.js';

type WorkerLoadParams = Parameters<typeof loadBspInWorker>[0];
type MainWorldBundle = Awaited<ReturnType<typeof buildWorldBundle>>;
type MainWorldBundleOpts = NonNullable<Parameters<typeof buildWorldBundle>[1]>;

export interface MainThreadBspProcessor extends SkyboxProcessorLike {
  parse_entities(): string;
  free(): void;
}

export interface LoadBspPipelineOptions {
  worker: WorkerLoadParams['worker'];
  wasm: WorkerLoadParams['wasm'];
  bspBytes: ArrayBuffer;
  colliderSource?: WorkerLoadParams['colliderSource'];
  colliderEncoding: WorkerLoadParams['colliderEncoding'];
  collectMissingTextures?: boolean;
  onProgress?: (stage: string) => void;
  /** 主线程回退工厂：仅在 Worker 不可用或超时时调用。 */
  createMainProcessor: (bytes: Uint8Array) => MainThreadBspProcessor;
  decodeVtfToPng: Parameters<typeof collectSkyboxFaces>[1];
  decompressMtz: MainWorldBundleOpts['decompressMtz'];
}

export interface LoadBspPipelineResult {
  bundle: MainWorldBundle;
  entitiesJson: string;
  skyboxFaces: ReturnType<typeof collectSkyboxFaces>;
  fogParams: ReturnType<typeof fogParamsFromEntities>;
  skyCamera: ReturnType<typeof skyCameraFromEntities>;
  usedWorker: boolean;
  elapsedMs?: number;
}

export async function runBspLoadPipeline(opts: LoadBspPipelineOptions): Promise<LoadBspPipelineResult> {
  const workerRes = await loadBspInWorker({
    worker: opts.worker,
    wasm: opts.wasm,
    bspBytes: opts.bspBytes,
    colliderSource: opts.colliderSource,
    colliderEncoding: opts.colliderEncoding,
    collectMissingTextures: opts.collectMissingTextures,
    onProgress: opts.onProgress,
  });

  let skyboxFaces: ReturnType<typeof collectSkyboxFaces>;
  let entitiesJson: string;
  let bundle: MainWorldBundle;
  let usedWorker = false;
  let elapsedMs: number | undefined;

  if (workerRes) {
    usedWorker = true;
    elapsedMs = workerRes.elapsedMs;
    console.info(`[load-bsp] Worker 解析完成 (${workerRes.elapsedMs.toFixed(0)}ms)`);
    skyboxFaces = workerRes.skyboxFaces;
    entitiesJson = workerRes.entitiesJson;
    bundle = workerRes.bundle;
  } else {
    const proc = opts.createMainProcessor(new Uint8Array(opts.bspBytes));
    try {
      skyboxFaces = collectSkyboxFaces(proc, opts.decodeVtfToPng);
      entitiesJson = proc.parse_entities();
      bundle = await buildWorldBundle(proc as unknown as Parameters<typeof buildWorldBundle>[0], {
        colliderSource: opts.colliderSource,
        colliderEncoding: opts.colliderEncoding,
        collectMissingTextures: opts.collectMissingTextures,
        decompressMtz: opts.decompressMtz,
        onProgress: opts.onProgress,
      });
    } finally {
      proc.free();
    }
  }

  return {
    bundle,
    entitiesJson,
    skyboxFaces,
    fogParams: fogParamsFromEntities(entitiesJson),
    skyCamera: skyCameraFromEntities(entitiesJson),
    usedWorker,
    elapsedMs,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 渲染出生点 `<select>` 选项列表（`spawnJson` 由 `WorldBundle.spawnJson` 提供）。 */
export function populateSpawnSelect(selectEl: HTMLSelectElement | null | undefined, spawnJson: string): void {
  if (!selectEl) return;
  const spawnPoints = (JSON.parse(spawnJson) as {
    spawn_points?: Array<{ classname: string; origin: number[] }>;
  }).spawn_points ?? [];
  selectEl.innerHTML = spawnPoints
    .map(
      (sp, i) =>
        `<option value="${i}">${i}: ${escapeHtml(sp.classname)} (${sp.origin.map((n) => n.toFixed(0)).join(',')})</option>`,
    )
    .join('');
}
