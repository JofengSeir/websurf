/** 专用 BSP 解析 Worker 的消息处理器（运行在独立的短生命周期 Worker 内，复用了现有 worker.js）。 */

import { base64ToBytes, fetchWasmBytes } from '../wasm/loader.js';
import {
  buildWorldBundle,
  type BspProcessorLike,
  type ColliderSource,
  type WorldBundle,
} from '../phys/world-builder.js';
import {
  collectSkyboxFaces,
  type SkyboxFacePng,
  type SkyboxProcessorLike,
} from '../world/skybox-extract.js';

export interface BspLoadWorkerRequest {
  type: 'bsp-load';
  bspBytes: ArrayBuffer;
  wasmB64?: string;
  wasmUrl?: string;
  mtzUrl?: string;
  vmtsUrl?: string;
  embeddedMtzB64?: string;
  colliderEncoding?: 'json' | 'bin' | 'both';
  colliderSource?: ColliderSource;
  collectMissingTextures?: boolean;
}

export interface BspLoadWorkerDone {
  type: 'bsp-done';
  bundle: WorldBundle;
  skyboxFaces: SkyboxFacePng[] | null;
  entitiesJson: string;
  elapsedMs: number;
}

export type BspLoadWorkerResponse =
  | { type: 'bsp-progress'; stage: string }
  | BspLoadWorkerDone
  | { type: 'bsp-error'; message: string };

export interface BspWorkerHandlerDeps {
  initSync: (module: ArrayBuffer) => void;
  createProcessor: (bytes: Uint8Array) => BspProcessorLike & SkyboxProcessorLike & { parse_entities(): string };
  decodeVtfToPng: (vtf: Uint8Array) => Uint8Array;
  decompressMtz: (bytes: Uint8Array) => string;
  parseMtzIndex?: (bytes: Uint8Array) => string;
}

let wasmInitialized = false;

async function ensureWorkerWasm(
  req: BspLoadWorkerRequest,
  initSync: (module: ArrayBuffer) => void,
): Promise<void> {
  if (wasmInitialized) return;
  if (req.wasmB64) {
    initSync(base64ToBytes(req.wasmB64).buffer as ArrayBuffer);
    wasmInitialized = true;
    return;
  }
  if (req.wasmUrl) {
    const bytes = await fetchWasmBytes(req.wasmUrl);
    initSync(bytes.buffer as ArrayBuffer);
    wasmInitialized = true;
    return;
  }
  throw new Error('BSP Worker 缺少 wasmB64 / wasmUrl');
}

function toStandaloneBuffer(u8: Uint8Array): ArrayBuffer {
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength && u8.buffer instanceof ArrayBuffer) {
    return u8.buffer;
  }
  return u8.slice().buffer as ArrayBuffer;
}

export async function handleBspLoadMessage(
  req: BspLoadWorkerRequest,
  deps: BspWorkerHandlerDeps,
  post: (msg: BspLoadWorkerResponse, transfer?: Transferable[]) => void,
): Promise<void> {
  const t0 = performance.now();
  try {
    post({ type: 'bsp-progress', stage: 'WASM 解析中' });
    await ensureWorkerWasm(req, deps.initSync);
    const proc = deps.createProcessor(new Uint8Array(req.bspBytes));
    const skyboxFaces = collectSkyboxFaces(proc, (v) => deps.decodeVtfToPng(v));
    const entitiesJson = proc.parse_entities();
    const bundle = await buildWorldBundle(proc, {
      colliderEncoding: req.colliderEncoding,
      colliderSource: req.colliderSource,
      collectMissingTextures: req.collectMissingTextures,
      decompressMtz: deps.decompressMtz,
      parseMtzIndex: deps.parseMtzIndex,
      mtzUrl: req.mtzUrl,
      vmtsUrl: req.vmtsUrl,
      embeddedMtzB64: req.embeddedMtzB64,
      onProgress: (stage) => post({ type: 'bsp-progress', stage }),
    });

    const transfer: Transferable[] = [bundle.glbBytes];
    if (bundle.brushBin) transfer.push(bundle.brushBin);
    if (bundle.triBin) transfer.push(bundle.triBin);
    if (skyboxFaces) {
      for (const face of skyboxFaces) {
        const buf = toStandaloneBuffer(face.png);
        face.png = new Uint8Array(buf);
        transfer.push(buf);
      }
    }

    post(
      {
        type: 'bsp-done',
        bundle,
        skyboxFaces,
        entitiesJson,
        elapsedMs: performance.now() - t0,
      },
      transfer,
    );
  } catch (err) {
    post({
      type: 'bsp-error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 通用 BSP 解析 Worker 入口装配器：绑定 `self.onmessage`，可选扩展其他消息分支（如回放导入）。 */
export function installBspWorker(
  deps: BspWorkerHandlerDeps,
  onExtraMessage?: (data: unknown) => boolean,
): void {
  const scope = globalThis as unknown as {
    onmessage: ((e: MessageEvent) => void) | null;
    postMessage: (msg: unknown, transfer?: Transferable[]) => void;
  };
  scope.onmessage = (e: MessageEvent) => {
    if (onExtraMessage?.(e.data)) return;
    const data = e.data as { type?: string } | null;
    if (data?.type === 'bsp-load') {
      void handleBspLoadMessage(
        data as BspLoadWorkerRequest,
        deps,
        (msg, transfer) => (transfer ? scope.postMessage(msg, transfer) : scope.postMessage(msg)),
      );
    }
  };
}
