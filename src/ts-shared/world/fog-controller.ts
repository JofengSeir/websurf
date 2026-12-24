/** `env_fog_controller` → 线性雾参数。 */

/** 线性雾参数（`color` 为 0xRRGGBB，端点单位 HU）。 */
export interface FogParams {
	color: number;
	start: number;
	end: number;
	/** 雾因子上限（`fogmaxdensity`，0..1；1 = 不加限）。 */
	maxDensity: number;
}

/** 实体列表项（`parse_entities` 的最小结构面）。 */
type EntityLike = { classname?: string; props?: Record<string, string> };

/** 实体 JSON（`parse_entities` 的输出：数组或 `{ entities }`）→ 雾参数；无则 null。 */
export function fogParamsFromEntities(entitiesJson: string): FogParams | null {
	let list: EntityLike[] = [];
	try {
		const parsed: unknown = JSON.parse(entitiesJson);
		list = Array.isArray(parsed) ? (parsed as EntityLike[]) : ((parsed as { entities?: EntityLike[] }).entities ?? []);
	} catch {
		return null;
	}
	for (const e of list) {
		if (e?.classname !== 'env_fog_controller') continue;
		const p = e.props ?? {};
		if ((p.fogenable ?? '1') === '0') return null;
		const rgb = (p.fogcolor ?? '').trim().split(/\s+/).map(Number);
		if (rgb.length < 3 || rgb.some((v) => !Number.isFinite(v))) return null;
		const clamp = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));
		const color = (clamp(rgb[0]) << 16) | (clamp(rgb[1]) << 8) | clamp(rgb[2]);
		const start = Number.parseFloat(p.fogstart ?? '');
		const end = Number.parseFloat(p.fogend ?? '');
		if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
		const md = Number.parseFloat(p.fogmaxdensity ?? '1');
		const maxDensity = Number.isFinite(md) ? Math.min(1, Math.max(0, md)) : 1;
		return { color, start, end, maxDensity };
	}
	return null;
}
