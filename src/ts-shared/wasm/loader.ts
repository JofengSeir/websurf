/** WASM / 纹理包「字节获取」共享单点。 */

/** 构建期内嵌 base64 的全局键名（`__VBSP_WASM_B64__`）；值由 build-dist 注入。 */
const EMBEDDED_WASM_B64_KEY = '__VBSP_WASM_B64__';

/** base64 → `Uint8Array`。 */
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** 读取 dist 内嵌的 wasm base64（`globalThis.__VBSP_WASM_B64__`）。 */
export function readEmbeddedWasmB64(): string | undefined {
  const g = globalThis as unknown as { __VBSP_WASM_B64__?: unknown };
  const v = g[EMBEDDED_WASM_B64_KEY];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** HTTP 取 wasm 字节（`file://` 下不可用——调用方应优先走内嵌 base64 分支）。 */
export async function fetchWasmBytes(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`fetch wasm → ${resp.status}（${url}）`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}

export type WasmInitSync = (options: { module: ArrayBuffer }) => void;

/** 玩法主线程和两类 Worker 必须指向同一份构建产物。 */
export function gameplayWasmUrl(): string {
  const url = (globalThis as { __VBSP_WASM_URL__?: unknown }).__VBSP_WASM_URL__;
  return typeof url === 'string' && url ? url : './websurf_wasm_bg.wasm';
}

export async function initializeWasm(initSync: WasmInitSync, url?: string, embedded?: string): Promise<void> {
  if (embedded) initSync({ module: base64ToBytes(embedded).buffer });
  else if (url) initSync({ module: (await fetchWasmBytes(url)).buffer });
  else throw new Error('缺少 WASM 地址或内嵌数据');
}

/** 按绑定实例复用进行中的初始化。失败不保留，下一次显式操作可以重试。 */
export function createMainWasmInitializer(
  initSync: WasmInitSync,
  resolveUrl: () => string = gameplayWasmUrl,
  loadFallback?: () => Promise<void>,
): () => Promise<void> {
  let ready: Promise<void> | undefined;
  async function start(): Promise<void> {
    const embedded = readEmbeddedWasmB64();
    if (embedded) return initializeWasm(initSync, undefined, embedded);
    try {
      await initializeWasm(initSync, resolveUrl());
    } catch (cause) {
      if (!loadFallback) throw cause;
      await loadFallback();
      const fallback = readEmbeddedWasmB64();
      if (!fallback) throw cause;
      await initializeWasm(initSync, undefined, fallback);
    }
  }
  return () => ready ??= start().catch(error => {
    ready = undefined;
    throw error;
  });
}
