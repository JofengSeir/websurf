/** game Worker 入口：短生命周期 BSP 解析与 GLB/碰撞导出 Worker（`bsp-load`）。 */

/// <reference lib="webworker" />

import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, parse_mtz_index } from '../../pkg/websurf_wasm.js';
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
        parseMtzIndex: (bytes) => parse_mtz_index(bytes),
      },
      (msg, transfer) => (transfer ? self.postMessage(msg, transfer) : self.postMessage(msg)),
    );
  }
};
