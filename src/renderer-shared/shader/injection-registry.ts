/** 注入登记处：把「材质被哪些着色器注入改造过」变成可累加的事实，并据此生成 `customProgramCacheKey`。 */
import type * as THREE from 'three';

/** 注入 tag（稳定字符串，进缓存键，改名即视作新程序）。 */
export type InjectionTag =
	| 'lightmap'
	| 'prop-lightmap'
	| 'vertex-lighting'
	| 'ambient-cube'
	| 'world-transition'
	| 'bumpmap'
	| 'detail'
	| 'fog';

interface InjectionRecord {
	/** tag → 变体键（无变体为空串）。 */
	tags: Map<InjectionTag, string>;
	/** 已挂到材质上的 `customProgramCacheKey`（用于幂等重挂）。 */
	appliedKey: string;
}

/** 材质 → 其累积注入记录（`WeakMap`：材质被 GC 时记录一并回收）。 */
const records = new WeakMap<THREE.Material, InjectionRecord>();

/** 缓存键前缀：所有注入键共用 `vbsp-` 家族，便于日志辨识。 */
const KEY_PREFIX = 'vbsp-inject';

/** 由 tag 集合算出稳定键（排序 ⇒ 同组合恒同键；变体值进键 ⇒ 值变则键变）。 */
function computeKey(rec: InjectionRecord): string {
	const parts: string[] = [];
	for (const tag of [...rec.tags.keys()].sort()) {
		const variant = rec.tags.get(tag) ?? '';
		parts.push(variant ? `${tag}(${variant})` : tag);
	}
	return `${KEY_PREFIX}|${parts.join(',')}`;
}

/** 登记一次注入并把缓存键刷到材质上。 */
export function registerInjection(
	material: THREE.Material,
	tag: InjectionTag,
	variant = '',
): string {
	let rec = records.get(material);
	if (!rec) {
		rec = { tags: new Map(), appliedKey: '' };
		records.set(material, rec);
	}
	rec.tags.set(tag, variant);
	const key = computeKey(rec);
	if (rec.appliedKey !== key) {
		material.customProgramCacheKey = () => key;
		rec.appliedKey = key;
	}
	return key;
}

/** 读某材质当前的注入 tag 列表（按字典序；未登记注入返回空数组）。诊断与门禁用。 */
export function injectionTagsOf(material: THREE.Material): readonly string[] {
	const rec = records.get(material);
	if (!rec) return [];
	return [...rec.tags.keys()].sort();
}

/** 读某材质当前的注入缓存键（未登记注入返回空串）。 */
export function injectionKeyOf(material: THREE.Material): string {
	return records.get(material)?.appliedKey ?? '';
}

/** 某材质是否带某个注入。 */
export function hasInjection(material: THREE.Material, tag: InjectionTag): boolean {
	return records.get(material)?.tags.has(tag) ?? false;
}