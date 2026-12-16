import { startObserver } from '../../../src/replay/observer/app.js';
import { BspProcessor, decode_vtf_to_png, decompress_mtz, initSync, mosaic_decode, parse_mtz_index } from '../pkg/websurf_viewer_wasm.js';
import { base64ToBytes, readEmbeddedWasmB64 } from '../../../src/ts-shared/wasm/loader.js';

let wasmReady: Promise<void> | null = null;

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
/** 确保 WASM 就绪。结果缓存在模块级 `wasmReady`，重复调用只 await 同一个 Promise。 */
export function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = (async () => {
      // 判定统一为「非空字符串」（共享层 loader）：空串 / 非字符串注入不算命中
      const embedded = readEmbeddedWasmB64();
      if (embedded) {
        // single 构建（file:// 双击）：base64 内嵌在 app.js，直接同步初始化
        console.log('[wasm] 路径：内嵌命中（single 构建的 app.js 内嵌）');
        initSync({ module: base64ToBytes(embedded) });
        return;
      }
      // ① 请求外置 WASM（multi 部署主路径；dev 同源也走这条）
      const url = new URL('./websurf_viewer_wasm_bg.wasm', import.meta.url);
      try {
        const resp = await fetch(url);
        if (resp.ok) {
          console.log('[wasm] 路径：外置请求成功（multi 部署主路径）');
          initSync({ module: await resp.arrayBuffer() });
          return;
        }
        console.warn(`[wasm] 外置请求 ${resp.status}，回退内嵌副本…`);
      } catch {
        console.warn('[wasm] 外置请求失败（file:// 或网络），回退内嵌副本…');
      }
      // ② 回退：动态加载 wasm-embedded.js（multi 构建生成的内嵌副本）
      await loadScript(new URL('./wasm-embedded.js', import.meta.url).href);
      const fallback = readEmbeddedWasmB64();
      if (fallback) {
        console.log('[wasm] 路径：内嵌回退副本命中（wasm-embedded.js）');
        initSync({ module: base64ToBytes(fallback) });
        return;
      }
      // ③ 外置与内嵌回退都不可用 → 抛错
      throw new Error(
        'WASM 加载失败：外置请求与内嵌回退均不可用——请运行 npm run build:wasm 后重试',
      );
    })().catch((e) => { wasmReady = null; throw e; }); // 失败不缓存：断网→联网后再调一次会重试
  }
  return wasmReady;
}


startObserver({ ready: ensureWasm, BspProcessor, decode_vtf_to_png, decompress_mtz, parse_mtz_index, mosaic_decode });
