/** 默认纹理包装载：textures.mtz 字节 → defaults JSON 字符串（三应用共用的单一实现）。 */

import { base64ToBytes, fetchWasmBytes } from '../wasm/loader.js';

/** MTZ 解压函数签名（wasm 导出 `decompress_mtz`：字节 → JSON 文本）。 */
export type DecompressMtz = (bytes: Uint8Array) => string;

/** 装载默认纹理包并解压成 defaults JSON（`{ "materials/<小写路径>": "#mosaic 第 4 版字节码" }`）。 */
export async function loadDefaultsJson(
  decompressMtz: DecompressMtz,
  opts?: { mtzUrl?: string; embeddedMtzB64?: string },
): Promise<string> {
  try {
    const embeddedMtz =
      opts?.embeddedMtzB64 ??
      (globalThis as unknown as { __VBSP_TEXTURES_MTZ_B64__?: string }).__VBSP_TEXTURES_MTZ_B64__;
    if (embeddedMtz) {
      // single 打包（file://）：内嵌 base64
      const mtzBytes = base64ToBytes(embeddedMtz);
      const json = decompressMtz(mtzBytes);
      console.log('[load-bsp] 默认纹理包已加载（内嵌，缺失纹理回退可用）');
      return json;
    }
    const mtzBytes = await fetchWasmBytes(opts?.mtzUrl ?? './textures.mtz');
    const json = decompressMtz(mtzBytes);
    console.log('[load-bsp] 默认纹理包已加载（缺失纹理回退可用）');
    return json;
  } catch (e) {
    console.warn('[load-bsp] 默认纹理包加载失败（缺失纹理保持占位色）:', e);
    return '{}';
  }
}
