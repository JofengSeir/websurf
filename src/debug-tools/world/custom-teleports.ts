import { preferences } from '../../ts-shared/app/profile.js';
/** 自定义传送点的数据层（侧边栏面板用）：按地图名分组保存玩家当前位置或手输坐标，之后一键传送回去。 */

export interface CustomTeleport {
	id: string;
	name: string;
	pos: [number, number, number];
	yaw: number | null;
	createdAt: number;
}

const STORAGE_PREFIX = 'vbsp:customTeleports:';
const MAX_PER_MAP = 50;

function makeId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function loadCustomTeleports(mapName: string): CustomTeleport[] {
	try {
		const raw = preferences().getItem(STORAGE_PREFIX + mapName);
		if (!raw) return [];
		const arr = JSON.parse(raw) as unknown;
		if (!Array.isArray(arr)) return [];
		return arr.filter(
			(t): t is CustomTeleport =>
				!!t &&
				typeof t === 'object' &&
				typeof (t as CustomTeleport).id === 'string' &&
				Array.isArray((t as CustomTeleport).pos) &&
				(t as CustomTeleport).pos.length === 3,
		);
	} catch {
		return [];
	}
}

export function saveCustomTeleports(mapName: string, list: CustomTeleport[]): boolean {
	try {
		preferences().setItem(STORAGE_PREFIX + mapName, JSON.stringify(list)); return true;
	} catch (err) {
		console.error('[custom-teleports] 写入失败（如配额用尽）:', err); return false;
	}
}

export function addCustomTeleport(
	mapName: string,
	tp: Omit<CustomTeleport, 'id' | 'createdAt'>,
): CustomTeleport[] {
	const list = loadCustomTeleports(mapName);
	const entry: CustomTeleport = {
		...tp,
		id: makeId(),
		createdAt: Date.now(),
	};
	const next = [...list, entry].slice(-MAX_PER_MAP);
	saveCustomTeleports(mapName, next);
	return next;
}

export function removeCustomTeleport(mapName: string, id: string): CustomTeleport[] {
	const list = loadCustomTeleports(mapName);
	const next = list.filter((t) => t.id !== id);
	if (next.length === list.length) return list;
	saveCustomTeleports(mapName, next);
	return next;
}

export function clearCustomTeleports(mapName: string): void {
	try {
		preferences().removeItem(STORAGE_PREFIX + mapName);
	} catch {
		// 删除失败时静默
	}
}
