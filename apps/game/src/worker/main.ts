/**
 * game Worker 入口：短生命周期 BSP 解析与 GLB/碰撞导出 Worker（`bsp-load`）。
 *
 * `apps/game` 采用主线程单权威物理 + OffscreenCanvas 独立渲染 Worker，
 * 不再拉起旧双线权威物理 Worker。
 */

/// <reference lib="webworker" />

import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync } from '../../pkg/websurf_wasm.js';
import {
  handleBspLoadMessage,
  type BspLoadWorkerRequest,
} from '../../../../src/ts-shared/app/bsp-worker-handler.js';

self.onmessage = (e: MessageEvent) => {
  const data = e.data as { type?: string } | null;
  if (data?.type === 'bsp-load') {
    void handleBspLoadMessage(
      data as BspLoadWorkerRequest,
      {
        initSync: (module) => initSync({ module } as unknown as ArrayBuffer),
        createProcessor: (bytes) => new BspProcessor(bytes),
        decodeVtfToPng: (vtf) => decode_vtf_to_png(vtf),
        decompressMtz: (bytes) => decompress_mtz(bytes),
      },
      (msg, transfer) => (transfer ? self.postMessage(msg, transfer) : self.postMessage(msg)),
    );
  }
};
