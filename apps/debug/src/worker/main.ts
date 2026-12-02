/**
 * debug Worker 入口：短生命周期 BSP 解析与 GLB/碰撞导出 Worker（`bsp-load`）。
 *
 * D3 起 debug 与 game 同形：物理已收归主线程单权威（`authorityMode: 'main'`），
 * Worker 只负责载图解析，不再持有 PhysWorld、配置副本或面板消息协议。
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
        initSync: (module) => initSync(module),
        createProcessor: (bytes) => new BspProcessor(bytes),
        decodeVtfToPng: (vtf) => decode_vtf_to_png(vtf),
        decompressMtz: (bytes) => decompress_mtz(bytes),
      },
      (msg, transfer) => (transfer ? self.postMessage(msg, transfer) : self.postMessage(msg)),
    );
  }
};
