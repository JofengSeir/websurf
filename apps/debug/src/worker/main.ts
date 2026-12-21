/** debug Worker 入口：短生命周期 BSP 解析与 GLB/碰撞导出 Worker（`bsp-load`），兼处理回放导入（`import`）。 */

/// <reference lib="webworker" />

import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, parse_mtz_index } from '../../pkg/websurf_wasm.js';
import { handleReplayImport } from '../../../../src/replay/worker-handler.js';
import { installBspWorker } from '../../../../src/ts-shared/app/bsp-worker-handler.js';

installBspWorker(
  {
    initSync: (module) => initSync(module),
    createProcessor: (bytes) => new BspProcessor(bytes),
    decodeVtfToPng: (vtf) => decode_vtf_to_png(vtf),
    decompressMtz: (bytes) => decompress_mtz(bytes),
    parseMtzIndex: (bytes) => parse_mtz_index(bytes),
  },
  (data) => {
    if ((data as { type?: string } | null)?.type === 'import') {
      void handleReplayImport(data as Parameters<typeof handleReplayImport>[0]);
      return true;
    }
    return false;
  },
);
