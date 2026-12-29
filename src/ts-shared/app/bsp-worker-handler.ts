/** 专用 BSP 解析 Worker 的消息处理器（运行在独立的短生命周期 Worker 内，复用了现有 worker.js）。 */

import { base64ToBytes, fetchWasmBytes } from '../wasm/loader.js';
import type { ColliderSource, WorldBundle } from '../phys/world-builder.js';
import type { SkyboxFacePng } from '../world/skybox-extract.js';
import { consumeGameplayBsp, type GameplayBspProcessor } from './bsp-processor.js';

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
  initSync(options: { module: ArrayBuffer }): void;
  BspProcessor: new (bytes: Uint8Array) => GameplayBspProcessor;
  decode_vtf_to_png(vtf: Uint8Array): Uint8Array;
  decompress_mtz(bytes: Uint8Array): string;
  parse_mtz_index?(bytes: Uint8Array): string;
}

let wasmInitialized = false;

async function ensureWorkerWasm(req: BspLoadWorkerRequest, deps: BspWorkerHandlerDeps): Promise<void> {
  if (wasmInitialized) return;
  let bytes: Uint8Array;
  if (req.wasmB64) bytes = base64ToBytes(req.wasmB64);
  else if (req.wasmUrl) bytes = await fetchWasmBytes(req.wasmUrl);
  else throw new Error('BSP Worker 缺少 wasmB64 / wasmUrl');
  deps.initSync({ module: toStandaloneBuffer(bytes) });
  wasmInitialized = true;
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
    await ensureWorkerWasm(req, deps);
    const { bundle, entitiesJson, skyboxFaces } = await consumeGameplayBsp(
      new deps.BspProcessor(new Uint8Array(req.bspBytes)),
      deps.decode_vtf_to_png,
      {
        colliderEncoding: req.colliderEncoding,
        colliderSource: req.colliderSource,
        collectMissingTextures: req.collectMissingTextures,
        decompressMtz: deps.decompress_mtz,
        parseMtzIndex: deps.parse_mtz_index,
        mtzUrl: req.mtzUrl,
        vmtsUrl: req.vmtsUrl,
        embeddedMtzB64: req.embeddedMtzB64,
        onProgress: (stage) => post({ type: 'bsp-progress', stage }),
      },
    );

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
