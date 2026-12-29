/** 主线程侧 BSP Loader Worker 客户端：在独立短生命周期 Worker 中执行 BSP 解析与 GLB 导出，完成后立即 `terminate` 释放临时 WASM 解析堆。 */

import type { ColliderSource, WorldBundle } from '../phys/world-builder.js';
import type { SkyboxFacePng } from '../world/skybox-extract.js';
import type { BspLoadWorkerRequest, BspLoadWorkerResponse } from './bsp-worker-handler.js';

/** Worker 创建参数：内嵌构建用 Blob URL（file:// 下 module worker 不可用），dev 用入口 URL。 */
export interface AppWorkerSpec {
	inlineJs?: string;
	url: string;
}

/** BSP Worker 的 WASM 与材质包来源。 */
export interface AppWasmSpec {
	inlineB64?: string;
	mtzB64?: string;
	url: string;
}

export interface BspWorkerLoadResult {
  bundle: WorldBundle;
  skyboxFaces: SkyboxFacePng[] | null;
  entitiesJson: string;
  elapsedMs: number;
}

export interface BspWorkerLoadSpec {
  worker: AppWorkerSpec;
  wasm: AppWasmSpec;
  bspBytes: ArrayBuffer;
  colliderEncoding?: 'json' | 'bin' | 'both';
  colliderSource?: ColliderSource;
  collectMissingTextures?: boolean;
  onProgress?: (stage: string) => void;
}

function resolveHttpUrl(relOrAbs: string | undefined): string | undefined {
  if (!relOrAbs) return undefined;
  if (typeof window === 'undefined' || window.location.protocol === 'file:') return undefined;
  try {
    return new URL(relOrAbs, window.location.href).href;
  } catch {
    return relOrAbs;
  }
}

export function canUseBspWorker(): boolean {
  const g = globalThis as { __vbspMultiCoreOff?: boolean; __vbspBspWorkerOff?: boolean };
  if (g.__vbspMultiCoreOff === true || g.__vbspBspWorkerOff === true) return false;
  return typeof Worker !== 'undefined';
}

export async function loadBspInWorker(spec: BspWorkerLoadSpec): Promise<BspWorkerLoadResult | null> {
  if (!canUseBspWorker()) return null;

  let worker: Worker;
  let blobUrl: string | null = null;
  try {
    if (spec.worker.inlineJs) {
      blobUrl = URL.createObjectURL(new Blob([spec.worker.inlineJs], { type: 'text/javascript' }));
      worker = new Worker(blobUrl);
    } else {
      worker = new Worker(spec.worker.url, { type: 'module' });
    }
  } catch {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    return null;
  }

  const cleanup = (): void => {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };

  return new Promise<BspWorkerLoadResult>((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<BspLoadWorkerResponse>) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'bsp-progress') {
        spec.onProgress?.(msg.stage);
      } else if (msg.type === 'bsp-done') {
        cleanup();
        resolve({
          bundle: msg.bundle,
          skyboxFaces: msg.skyboxFaces,
          entitiesJson: msg.entitiesJson,
          elapsedMs: msg.elapsedMs,
        });
      } else if (msg.type === 'bsp-error') {
        cleanup();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (ev) => {
      cleanup();
      reject(new Error(ev.message || 'BSP Worker 运行失败'));
    };

    const req: BspLoadWorkerRequest = {
      type: 'bsp-load',
      bspBytes: spec.bspBytes,
      wasmB64: spec.wasm.inlineB64,
      wasmUrl: resolveHttpUrl(spec.wasm.url),
      mtzUrl: resolveHttpUrl('./textures.mtz'),
      vmtsUrl: resolveHttpUrl('./vmts.json'),
      embeddedMtzB64: spec.wasm.mtzB64,
      colliderEncoding: spec.colliderEncoding,
      colliderSource: spec.colliderSource,
      collectMissingTextures: spec.collectMissingTextures,
    };
    worker.postMessage(req, [spec.bspBytes]);
  });
}
