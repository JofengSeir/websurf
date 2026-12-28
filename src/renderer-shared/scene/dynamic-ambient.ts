/** 动态实体的实时 BSP leaf ambient cube 采样追踪器（节流 + 平滑插值，零热路径分配）。 */
import { sourceToWorld } from '../../ts-shared/coords.js';
import { parseVec3, type EntityBlockRecords } from '../effects/entity-blocks.js';
import * as THREE from 'three';
import type { PvsManager } from '../../ts-shared/world/pvs-manager.js';
import { cloneLitMaterial, getAmbientCubeUniform, type AmbientCubeUniform } from '../shader/lightmap/material-patch.js';

type AmbCubeUniform = AmbientCubeUniform;

interface TrackedEntityAmbient {
	entityIndex: number;
	group: THREE.Group;
	uniforms: AmbCubeUniform[];
	/** uniform 初值已乘入的 cube 量级；重采样写回时保持一致。 */
	gain: number;
	baseCenter: THREE.Vector3;
	fixedProbe: boolean;
	baseGroupPos: THREE.Vector3;
	lastSampleGroupPos: THREE.Vector3;
	current: Float32Array;
	target: Float32Array;
	initialized: boolean;
	dirty: boolean;
	converging: boolean;
	nextSampleMs: number;
}

const SAMPLE_INTERVAL_MS = 150;
const MOVE_THRESHOLD_SQ = 8 * 8;
const LERP_RATE = 6.0;
const CONVERGE_EPS = 0.0015;

export class DynamicAmbientTracker {
	private readonly owned = new Map<number, THREE.Material[]>();
	private readonly byEntity = new Map<number, TrackedEntityAmbient>();
	private readonly probePos = { x: 0, y: 0, z: 0 };
	private readonly probeBuf = new Float32Array(18);
	private lastTickMs = 0;

	collect(dynGroups: ReadonlyMap<number, THREE.Group>, blocks?: EntityBlockRecords | null): number {
		this.clear();
		if (dynGroups.size === 0) return 0;
		// Only unambiguous stationary point targets are shared by all template instances.
		const anchors = new Map<string, number[] | null>();
		for (const block of blocks ?? []) {
			const name = block.targetname?.trim().toLowerCase();
			if (!name) continue;
			const pos = parseVec3(block.origin, [NaN, NaN, NaN]);
			const fixed = !anchors.has(name) && !block.parentname && pos.every(Number.isFinite)
				&& block.classname?.toLowerCase() === 'info_target';
			anchors.set(name, fixed ? sourceToWorld(pos) : null);
		}
		for (const [id, group] of dynGroups) {
			const key = blocks?.[id]?.lightingorigin?.trim().toLowerCase();
			const anchor = key && anchors.get(key);
			if (anchor) group.userData.vbspFixedProbe = anchor;
			else delete group.userData.vbspFixedProbe;
			this.track(id, group, false);
		}
		return this.byEntity.size;
	}

	registerClone(entityIndex: number, group: THREE.Group): void {
		if (this.byEntity.get(entityIndex)?.group === group) return;
		this.remove(entityIndex);
		const copies = new Map<THREE.Material, THREE.Material>();
		const isolate = (mat: THREE.Material) => {
			if (!getAmbientCubeUniform(mat)) return mat;
			let copy = copies.get(mat);
			if (!copy) {
				copy = cloneLitMaterial(mat);
				copies.set(mat, copy);
			}
			return copy;
		};
		group.traverse(obj => {
			const mesh = obj as THREE.Mesh;
			if (!mesh.isMesh) return;
			mesh.material = Array.isArray(mesh.material) ? mesh.material.map(isolate) : isolate(mesh.material);
		});
		if (!copies.size) return;
		this.owned.set(entityIndex, [...copies.values()]);
		this.track(entityIndex, group, true);
	}

	remove(entityIndex: number): void {
		this.byEntity.delete(entityIndex);
		const copies = this.owned.get(entityIndex);
		if (!copies) return;
		for (const mat of copies) mat.dispose();
		this.owned.delete(entityIndex);
	}

	private track(entityIndex: number, group: THREE.Group, spawned: boolean): void {
		const box = new THREE.Box3();
		const center = new THREE.Vector3();
		const uniformSet = new Set<AmbCubeUniform>();
		group.traverse((obj) => {
			const mesh = obj as THREE.Mesh;
			if (!mesh.isMesh) return;
			const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
			for (const mat of mats) {
				if (!mat) continue;
				const u = getAmbientCubeUniform(mat);
				if (
					u
					&& Array.isArray(u.value)
					&& u.value.length === 6
					&& u.value.every((v) => v && typeof v.set === 'function')
				) {
					uniformSet.add(u);
				}
			}
		});
		if (uniformSet.size === 0) return;

		const uniforms = [...uniformSet];
		const first = uniforms[0].value;
		const gain = Number.isFinite(uniforms[0].gain) && uniforms[0].gain > 0 ? uniforms[0].gain : 1;
		const current = new Float32Array(18);
		const target = new Float32Array(18);
		for (let j = 0; j < 6; j++) {
			current[j * 3] = first[j].x;
			current[j * 3 + 1] = first[j].y;
			current[j * 3 + 2] = first[j].z;
		}
		target.set(current);

		group.updateMatrixWorld(true);
		box.setFromObject(group);
		if (box.isEmpty()) center.copy(group.position);
		else box.getCenter(center);

		const probe = group.userData.vbspFixedProbe as number[] | undefined;
		if (probe) center.fromArray(probe);
		const entry: TrackedEntityAmbient = {
			fixedProbe: !!probe,
			entityIndex,
			group,
			uniforms,
			gain,
			baseCenter: center.clone(),
			baseGroupPos: group.position.clone(),
			lastSampleGroupPos: group.position.clone(),
			current,
			target,
			initialized: !spawned && !probe,
			dirty: spawned || !!probe,
			converging: false,
			nextSampleMs: 0,
		};
		this.byEntity.set(entityIndex, entry);
	}

	markMoved(entityIndex: number): void {
		const entry = this.byEntity.get(entityIndex);
		if (entry && !entry.fixedProbe) entry.dirty = true;
	}

	update(pvs: PvsManager | null, nowMs: number): void {
		if (this.byEntity.size === 0 || !pvs || !pvs.hasLeafAmbient()) return;
		const dt = this.lastTickMs > 0 ? Math.min(0.1, Math.max(0, (nowMs - this.lastTickMs) / 1000)) : 1 / 60;
		this.lastTickMs = nowMs;
		const alpha = 1 - Math.exp(-dt * LERP_RATE);

		for (const entry of this.byEntity.values()) {
			const gp = entry.group.position;
			const movedSq = entry.fixedProbe ? 0 :
				(gp.x - entry.lastSampleGroupPos.x) ** 2
				+ (gp.y - entry.lastSampleGroupPos.y) ** 2
				+ (gp.z - entry.lastSampleGroupPos.z) ** 2;

			if ((entry.dirty || movedSq >= MOVE_THRESHOLD_SQ) && nowMs >= entry.nextSampleMs) {
				entry.dirty = false;
				entry.nextSampleMs = nowMs + SAMPLE_INTERVAL_MS;
				entry.lastSampleGroupPos.copy(gp);

				this.probePos.x = entry.baseCenter.x + (entry.fixedProbe ? 0 : gp.x - entry.baseGroupPos.x);
				this.probePos.y = entry.baseCenter.y + (entry.fixedProbe ? 0 : gp.y - entry.baseGroupPos.y);
				this.probePos.z = entry.baseCenter.z + (entry.fixedProbe ? 0 : gp.z - entry.baseGroupPos.z);

				let ok = pvs.getLitAmbientCubeAt(this.probePos, this.probeBuf);
				if (!ok) {
					this.probePos.y += 24;
					ok = pvs.getLitAmbientCubeAt(this.probePos, this.probeBuf);
				}
				if (ok) {
					for (let k = 0; k < 18; k++) entry.target[k] = this.probeBuf[k] * entry.gain;
					if (!entry.initialized) {
						entry.current.set(entry.target);
						entry.initialized = true;
					}
					entry.converging = true;
				}
			}

			if (!entry.converging) continue;
			let maxDiff = 0;
			for (let k = 0; k < 18; k++) {
				const diff = entry.target[k] - entry.current[k];
				const abs = Math.abs(diff);
				if (abs > maxDiff) maxDiff = abs;
				entry.current[k] += diff * alpha;
			}
			for (const u of entry.uniforms) {
				for (let j = 0; j < 6; j++) {
					u.value[j].set(entry.current[j * 3], entry.current[j * 3 + 1], entry.current[j * 3 + 2]);
				}
			}
			if (maxDiff < CONVERGE_EPS) {
				entry.current.set(entry.target);
				for (const u of entry.uniforms) {
					for (let j = 0; j < 6; j++) {
						u.value[j].set(entry.target[j * 3], entry.target[j * 3 + 1], entry.target[j * 3 + 2]);
					}
				}
				entry.converging = false;
			}
		}
	}

	clear(): void {
		for (const id of this.owned.keys()) this.remove(id);
		this.byEntity.clear();
		this.lastTickMs = 0;
	}
}
