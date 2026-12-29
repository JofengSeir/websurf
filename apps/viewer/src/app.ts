import { startObserver } from '../../../src/replay/observer/app.js';
import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, mosaic_decode, parse_mtz_index } from '../pkg/websurf_viewer_wasm.js';
import { createMainWasmInitializer } from '../../../src/ts-shared/wasm/loader.js';

/** 动态插入 classic `<script>` 并等它加载完（回退分支加载 wasm-embedded.js 用）；加载结束（成功/失败/超时）后移除标签，超时 10 s。 */
function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script'); const fail = (m: string): void => { s.remove(); reject(new Error(m)); };
    s.src = src; s.onload = () => { clearTimeout(timer); s.remove(); resolve(); };
    s.onerror = () => { clearTimeout(timer); fail(`script 加载失败: ${src}`); };
    const timer = setTimeout(() => fail(`script 加载超时（10s）: ${src}`), 10_000);
    document.head.appendChild(s);
  });
}

export const ensureWasm = createMainWasmInitializer(
  initSync,
  () => new URL('./websurf_viewer_wasm_bg.wasm', import.meta.url).href,
  () => loadScript(new URL('./wasm-embedded.js', import.meta.url).href),
);

startObserver({ ready: ensureWasm, BspProcessor, decode_vtf_to_png, decompress_mtz, parse_mtz_index, mosaic_decode });
