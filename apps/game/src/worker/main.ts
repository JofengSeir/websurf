/** game Worker 入口：短生命周期 BSP 解析与 GLB/碰撞导出 Worker（`bsp-load`）。 */

/// <reference lib="webworker" />

import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, parse_mtz_index } from '../../pkg/websurf_wasm.js';
import { installBspWorker } from '../../../../src/ts-shared/app/bsp-worker-handler.js';

installBspWorker({ BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, parse_mtz_index });
