/** 主线程侧的 WASM 懒初始化（服务 BSP 解析、mosaic 画质切换与默认纹理包解压）。 */

import { initSync, mosaic_decode, decompress_mtz, parse_mtz_index } from '../../pkg/websurf_wasm.js';
import { createMainWasmInitializer } from '../../../../src/ts-shared/wasm/loader.js';

export const ensureMainWasm = createMainWasmInitializer(initSync);
export { mosaic_decode, decompress_mtz, parse_mtz_index };
