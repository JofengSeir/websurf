/** `apps/game` OffscreenCanvas 独立渲染 Worker 入口：全部渲染管线与 SAB 同步逻辑位于共享内核 `src/renderer-shared/worker/render-worker-core.ts`，本入口仅绑定 `apps/game` 的 wasm 初始化与解码接口。 */

/// <reference lib="webworker" />

import { initSync, mosaic_decode } from '../../pkg/websurf_wasm.js';
import { installRenderWorker } from '../../../../src/renderer-shared/worker/render-worker-core.js';

installRenderWorker({
  initSync: (bytes) => initSync({ module: bytes } as unknown as ArrayBuffer),
  mosaicDecode: (code, scale) => mosaic_decode(code, scale),
});
