/** 默认配置纹理包（textures.mtz，MTZ 容器）的加载与解压。 */

import { ensureMainWasm, decompress_mtz, parse_mtz_index } from './wasm/main-wasm.js';
import { fetchMtzIndex } from '../../../src/ts-shared/materials/defaults.js';
import { base64ToBytes } from '../../../src/ts-shared/wasm/loader.js';

/** 非内嵌路径下的取包地址（相对页面）。 */
const DEFAULT_TEXTURE_PACK_URL = './textures.mtz';

/** 解压结果缓存：键为 `materials/<小写名>`，值为存在标记或字节码；未加载或加载失败时为 null。 */
let cachedPack: Record<string, string> | null = null;

/** 加载并解析默认纹理包键集合：HTTP 下优先只拉取 MTZ7 头部索引，失败时回退整包解压。 */
export async function loadDefaultTexturePack(): Promise<Record<string, string> | null> {
	if (cachedPack) return cachedPack;
	try {
		await ensureMainWasm();
		const embedded = (globalThis as unknown as { __VBSP_TEXTURES_MTZ_B64__?: string })
			.__VBSP_TEXTURES_MTZ_B64__;
		if (embedded) {
			const bytes = base64ToBytes(embedded);
			cachedPack = JSON.parse(decompress_mtz(bytes)) as Record<string, string>;
			console.log(`[default-pack] 默认纹理包已加载（内嵌）: ${Object.keys(cachedPack).length} 条`);
			return cachedPack;
		}
		const idxRes = await fetchMtzIndex(DEFAULT_TEXTURE_PACK_URL, parse_mtz_index);
		if (idxRes?.kind === 'index') {
			const keysOnly: Record<string, string> = {};
			for (const k of idxRes.index.keys.keys()) {
				keysOnly[k] = '';
			}
			cachedPack = keysOnly;
			console.log(`[default-pack] 默认纹理包索引已加载（MTZ7 Range）: ${Object.keys(cachedPack).length} 条`);
			return cachedPack;
		}
		if (idxRes?.kind === 'full') {
			cachedPack = JSON.parse(decompress_mtz(idxRes.bytes)) as Record<string, string>;
			console.log(`[default-pack] 默认纹理包已加载: ${Object.keys(cachedPack).length} 条`);
			return cachedPack;
		}
		const resp = await fetch(DEFAULT_TEXTURE_PACK_URL);
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
		const bytes = new Uint8Array(await resp.arrayBuffer());
		cachedPack = JSON.parse(decompress_mtz(bytes)) as Record<string, string>;
		console.log(`[default-pack] 默认纹理包已加载: ${Object.keys(cachedPack).length} 条`);
	} catch (e) {
		console.warn('[default-pack] 默认纹理包加载失败（缺失比对/回退降级）:', e);
		cachedPack = null;
	}
	return cachedPack;
}
