/** WASM / 纹理包「字节获取」共享单点。 */

/** 构建期内嵌 base64 的全局键名（`__VBSP_WASM_B64__`）；值由 build-dist 注入。 */
const EMBEDDED_WASM_B64_KEY = '__VBSP_WASM_B64__';

/** base64 → `Uint8Array`。 */
export function base64ToBytes(b64: string): Uint8Array {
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
export async function fetchWasmBytes(url: string): Promise<Uint8Array> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`fetch wasm → ${resp.status}（${url}）`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}
