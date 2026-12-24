/** 地图参数驱动的现代全链路光影后处理管线（TSL / WebGPU 版本）。 */
import * as THREE from 'three';
import type { AppRenderer } from '../render/create-renderer.js';
import { parseVec3, type EntityBlockRecords } from '../scene/particles.js';
import type { ColorCorrectionChange } from '../../ts-shared/entity/types.js';
import {
	ColorCorrectionManager,
	emptyColorCorrectionState,
	isColorCorrectionKillSwitchOn,
	type ColorCorrectionDebugState,
} from './color-correction.js';
import {
	createBilateralAoNodeMaterial,
	createBloomBlurNodeMaterial,
	createBloomExtractNodeMaterial,
	createCinematicCompositeNodeMaterial,
	createExposureAdaptNodeMaterial,
	createExposureDownsampleNodeMaterial,
	createGodRaysNodeMaterial,
	createLumaDownsampleNodeMaterial,
	createSsaoNodeMaterial,
} from '../tsl/post-fx-nodes.js';

export interface MapAtmosphereParams {
	hasSun: boolean;
	sunDir: [number, number, number];
	sunColor: [number, number, number];
	sunIntensity: number;
	fogEnabled: boolean;
	fogStart: number;
	fogEnd: number;
	fogColor: [number, number, number];
	fogMaxDensity: number;
}

export const DEFAULT_MAP_ATMOSPHERE: MapAtmosphereParams = {
	hasSun: false,
	sunDir: [0.35, 0.82, 0.45],
	sunColor: [1.0, 0.94, 0.84],
	sunIntensity: 0.0,
	fogEnabled: false,
	fogStart: 500,
	fogEnd: 6000,
	fogColor: [0.55, 0.62, 0.70],
	fogMaxDensity: 0.65,
};

function kv(block: Record<string, string>, lowerKey: string, exactKey?: string): string | undefined {
	return block[lowerKey] ?? (exactKey ? block[exactKey] : undefined);
}

function numKv(block: Record<string, string>, lowerKey: string, fallback: number): number {
	const raw = block[lowerKey];
	if (raw === undefined) return fallback;
	const v = Number.parseFloat(raw);
	return Number.isFinite(v) ? v : fallback;
}

function dirFromSourceAngles(pitchDeg: number, yawDeg: number): [number, number, number] {
	const p = (pitchDeg * Math.PI) / 180;
	const y = (yawDeg * Math.PI) / 180;
	const cp = Math.cos(p);
	const sx = cp * Math.cos(y);
	const sy = cp * Math.sin(y);
	const sz = -Math.sin(p);
	const len = Math.hypot(sy, sz, sx) || 1;
	return [sy / len, sz / len, sx / len];
}

function parseRgbLinear(
	raw: string | undefined,
	fallback: [number, number, number],
): { color: [number, number, number]; intensity: number } {
	if (!raw) return { color: fallback, intensity: 1.0 };
	const parts = raw.trim().split(/\s+/).map(Number);
	if (parts.length < 3 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1]) || !Number.isFinite(parts[2])) {
		return { color: fallback, intensity: 1.0 };
	}
	const c = new THREE.Color().setRGB(
		Math.min(255, Math.max(0, parts[0])) / 255,
		Math.min(255, Math.max(0, parts[1])) / 255,
		Math.min(255, Math.max(0, parts[2])) / 255,
		THREE.SRGBColorSpace,
	);
	const bright = parts.length >= 4 && Number.isFinite(parts[3]) ? Math.max(0, parts[3]) : 255;
	return { color: [c.r, c.g, c.b], intensity: Math.min(2.0, Math.max(0.15, bright / 320)) };
}

/** 从 BSP 实体 lump 提取地图太阳与大气散射参数（仅显式 `env_sun` 启用太阳光柱）。 */
export function extractMapAtmosphere(blocks: EntityBlockRecords | null | undefined): MapAtmosphereParams {
	const out: MapAtmosphereParams = {
		...DEFAULT_MAP_ATMOSPHERE,
		sunDir: [...DEFAULT_MAP_ATMOSPHERE.sunDir],
		sunColor: [...DEFAULT_MAP_ATMOSPHERE.sunColor],
		fogColor: [...DEFAULT_MAP_ATMOSPHERE.fogColor],
	};
	if (!blocks || blocks.length === 0) return out;

	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		const cls = (block['classname'] ?? '').toLowerCase();
		if (cls === 'env_sun') {
			const angles = parseVec3(kv(block, 'angles'), [0, 0, 0]);
			const pitchRaw = kv(block, 'pitch');
			const pitch = pitchRaw !== undefined && Number.isFinite(Number.parseFloat(pitchRaw))
				? Number.parseFloat(pitchRaw)
				: angles[0];
			const useAngles = (kv(block, 'use_angles') ?? '0').trim() === '1';
			const dir = dirFromSourceAngles(useAngles ? angles[0] : -Math.abs(pitch), angles[1]);
			if (dir[1] < -0.05) {
				dir[0] = -dir[0];
				dir[1] = -dir[1];
				dir[2] = -dir[2];
			}
			const parsed = parseRgbLinear(kv(block, 'rendercolor'), [1.0, 0.94, 0.84]);
			const hdrScale = Math.min(2.0, Math.max(0.3, numKv(block, 'hdrcolorscale', 1.0)));
			out.hasSun = true;
			out.sunDir = dir;
			out.sunColor = parsed.color;
			out.sunIntensity = Math.min(1.6, 0.85 * hdrScale);
		} else if (cls === 'env_fog_controller') {
			const enabled = (kv(block, 'fogenable') ?? '0').trim() === '1';
			const parsed = parseRgbLinear(kv(block, 'fogcolor'), [0.55, 0.62, 0.70]);
			out.fogEnabled = enabled;
			out.fogStart = Math.max(0, numKv(block, 'fogstart', 500));
			out.fogEnd = Math.max(out.fogStart + 200, numKv(block, 'fogend', 5000));
			out.fogColor = parsed.color;
			out.fogMaxDensity = Math.min(1.0, Math.max(0.05, numKv(block, 'fogmaxdensity', 0.75)));
		}
	}
	return out;
}

export interface CinematicTonemapParams {
	keyValue?: number;
	minExposure?: number;
	maxExposure?: number;
	bloomScale?: number;
}

export interface AutoExposureDebugState {
	autoExposure: boolean;
	avgLum: number | null;
	avgLogLum: number | null;
	targetExp: number | null;
	currentExp: number | null;
	keyValue: number;
	minExposure: number;
	maxExposure: number;
	bloomScale: number;
	bloomStrength: number;
	snapPending: boolean;
	frames: number;
}

export interface CinematicPostFxPrefsOverride {
	keyValue?: number;
	bloomGain?: number;
	ssao?: number;
	vignette?: number;
	godRays?: number;
	mie?: number;
	agx?: boolean;
}

export interface CinematicPostFxDebug {
	ssao?: number;
	godRays?: number;
	sceneBloom?: number;
	bloomGain?: number;
	mie?: number;
	vignette?: number;
	agx?: boolean;
	keyValue?: number;
	minExp?: number;
	maxExp?: number;
	bloomScale?: number;
}

const globalHost = globalThis as Record<string, unknown>;

const AUTO_EXPOSURE_DEFAULT_KEY_VALUE = 0.18;
const AUTO_EXPOSURE_DEFAULT_MIN = 0.55;
const AUTO_EXPOSURE_DEFAULT_MAX = 2.0;
const AUTO_EXPOSURE_MIN_LIMIT = 0.05;
const AUTO_EXPOSURE_MAX_LIMIT = 64.0;
const AUTO_EXPOSURE_KEY_LIMIT_MIN = 0.005;
const AUTO_EXPOSURE_KEY_LIMIT_MAX = 8.0;
const AUTO_EXPOSURE_ADAPT_RATE = 2.5;
const AUTO_EXPOSURE_MAX_DT = 0.25;
const BLOOM_BASE_STRENGTH = 0.22;
const BLOOM_SCALE_MAX = 8.0;

interface EffectivePostFxParams {
	keyValue: number;
	minExposure: number;
	maxExposure: number;
	bloomScale: number;
	bloomStrength: number;
}

interface ExposureSample {
	avgLum: number | null;
	avgLogLum: number | null;
	targetExp: number | null;
	currentExp: number | null;
}

function finitePositive(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function finiteNonNegative(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function clampNumber(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, value));
}

export class CinematicPostFx {
	private readonly renderer: AppRenderer;
	private readonly quadScene = new THREE.Scene();
	private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
	private readonly quadMesh: THREE.Mesh;

	private sceneTarget: THREE.RenderTarget | null = null;
	private aoTarget: THREE.RenderTarget | null = null;
	private aoScratch: THREE.RenderTarget | null = null;
	private godRaysTarget: THREE.RenderTarget | null = null;
	private bloom0: THREE.RenderTarget | null = null;
	private bloom0Scratch: THREE.RenderTarget | null = null;
	private bloom1: THREE.RenderTarget | null = null;
	private bloom1Scratch: THREE.RenderTarget | null = null;
	private bloom2: THREE.RenderTarget | null = null;
	private bloom2Scratch: THREE.RenderTarget | null = null;

	private luma32: THREE.RenderTarget | null = null;
	private luma8: THREE.RenderTarget | null = null;
	private luma2: THREE.RenderTarget | null = null;
	private avgLog: THREE.RenderTarget | null = null;
	private exposureA: THREE.RenderTarget | null = null;
	private exposureB: THREE.RenderTarget | null = null;
	private exposureCurrent: THREE.RenderTarget | null = null;

	private readonly ssaoNode: ReturnType<typeof createSsaoNodeMaterial>;
	private readonly bilateralAoNode: ReturnType<typeof createBilateralAoNodeMaterial>;
	private readonly godRaysNode: ReturnType<typeof createGodRaysNodeMaterial>;
	private readonly brightNode: ReturnType<typeof createBloomExtractNodeMaterial>;
	private readonly blurNode: ReturnType<typeof createBloomBlurNodeMaterial>;
	private readonly compositeNode: ReturnType<typeof createCinematicCompositeNodeMaterial>;
	private readonly logLumaNode: ReturnType<typeof createLumaDownsampleNodeMaterial>;
	private readonly downsampleNode: ReturnType<typeof createExposureDownsampleNodeMaterial>;
	private readonly adaptNode: ReturnType<typeof createExposureAdaptNodeMaterial>;

	private width = 0;
	private height = 0;
	private atmosphere: MapAtmosphereParams = { ...DEFAULT_MAP_ATMOSPHERE };
	private colorCorrections: ColorCorrectionManager | null = null;

	private keyValue = AUTO_EXPOSURE_DEFAULT_KEY_VALUE;
	private minExposure = AUTO_EXPOSURE_DEFAULT_MIN;
	private maxExposure = AUTO_EXPOSURE_DEFAULT_MAX;
	private bloomScale = 1.0;
	private exposureFrames = 0;
	private exposureSnapPending = true;
	private lastExposureTimeMs = 0;
	private lastExposureSample: ExposureSample | null = null;
	private lightweight = false;
	private effectiveParams: EffectivePostFxParams = {
		keyValue: AUTO_EXPOSURE_DEFAULT_KEY_VALUE,
		minExposure: AUTO_EXPOSURE_DEFAULT_MIN,
		maxExposure: AUTO_EXPOSURE_DEFAULT_MAX,
		bloomScale: 1.0,
		bloomStrength: BLOOM_BASE_STRENGTH,
	};

	private readonly sizeBuf = new THREE.Vector2();
	private readonly camForward = new THREE.Vector3();
	private readonly sunWorldPt = new THREE.Vector3();
	private readonly sunDirVec = new THREE.Vector3();

	constructor(renderer: AppRenderer) {
		this.renderer = renderer;
		this.ssaoNode = createSsaoNodeMaterial();
		this.ssaoNode.uRadius.value = 36.0;
		this.bilateralAoNode = createBilateralAoNodeMaterial();
		this.godRaysNode = createGodRaysNodeMaterial();
		this.brightNode = createBloomExtractNodeMaterial();
		this.brightNode.uThreshold.value = 0.88;
		this.brightNode.uSoftKnee.value = 0.22;
		this.blurNode = createBloomBlurNodeMaterial();
		this.compositeNode = createCinematicCompositeNodeMaterial();
		this.logLumaNode = createLumaDownsampleNodeMaterial();
		this.downsampleNode = createExposureDownsampleNodeMaterial();
		this.adaptNode = createExposureAdaptNodeMaterial();

		this.quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeNode.material);
		this.quadMesh.frustumCulled = false;
		this.quadScene.add(this.quadMesh);
		globalHost['__vbspPostFx'] = this;
	}

	get enabled(): boolean {
		return globalHost['__vbspCinematicPostFx'] !== false;
	}

	setLightweight(enabled: boolean): void {
		this.lightweight = enabled;
	}

	loadColorCorrections(json: string | null | undefined): void {
		this.resetColorCorrection();
		if (!json) return;
		const manager = ColorCorrectionManager.fromJson(json, (message) =>
			console.warn(`[render][color-correction] ${message}`),
		);
		if (manager.size === 0) {
			manager.dispose();
			return;
		}
		this.colorCorrections = manager;
	}

	resetColorCorrection(): void {
		this.colorCorrections?.dispose();
		this.colorCorrections = null;
	}

	applyColorCorrectionChange(change: ColorCorrectionChange): boolean {
		return this.colorCorrections?.applyCommand(change) ?? false;
	}

	updateColorCorrection(dt: number): void {
		this.colorCorrections?.update(dt);
	}

	getColorCorrectionState(): ColorCorrectionDebugState {
		if (!this.colorCorrections) {
			return emptyColorCorrectionState(isColorCorrectionKillSwitchOn());
		}
		return this.colorCorrections.getDebugState();
	}

	setAtmosphere(params: MapAtmosphereParams): void {
		this.atmosphere = {
			...params,
			sunDir: [...params.sunDir],
			sunColor: [...params.sunColor],
			fogColor: [...params.fogColor],
		};
	}

	setTonemapParams(params: CinematicTonemapParams): void {
		if (params.keyValue !== undefined) {
			this.keyValue = clampNumber(
				finitePositive(params.keyValue, this.keyValue),
				AUTO_EXPOSURE_KEY_LIMIT_MIN,
				AUTO_EXPOSURE_KEY_LIMIT_MAX,
			);
		}
		if (params.minExposure !== undefined) {
			this.minExposure = clampNumber(
				finitePositive(params.minExposure, this.minExposure),
				AUTO_EXPOSURE_MIN_LIMIT,
				AUTO_EXPOSURE_MAX_LIMIT,
			);
		}
		if (params.maxExposure !== undefined) {
			this.maxExposure = clampNumber(
				finitePositive(params.maxExposure, this.maxExposure),
				AUTO_EXPOSURE_MIN_LIMIT,
				AUTO_EXPOSURE_MAX_LIMIT,
			);
		}
		if (this.minExposure > this.maxExposure) {
			const swap = this.minExposure;
			this.minExposure = this.maxExposure;
			this.maxExposure = swap;
		}
		if (params.bloomScale !== undefined) {
			this.bloomScale = clampNumber(finiteNonNegative(params.bloomScale, this.bloomScale), 0, BLOOM_SCALE_MAX);
		}
	}

	setBloomScale(bloomScale: number): void {
		this.setTonemapParams({ bloomScale });
	}

	resetAutoExposure(): void {
		this.exposureSnapPending = true;
		this.exposureFrames = 0;
		this.lastExposureTimeMs = 0;
		this.lastExposureSample = null;
	}

	getExposureState(): AutoExposureDebugState {
		const autoExposure = globalHost['__vbspAutoExposure'] !== false;
		const sample = autoExposure ? this.lastExposureSample : null;
		const eff = this.effectiveParams;
		return {
			autoExposure,
			avgLum: sample?.avgLum ?? null,
			avgLogLum: sample?.avgLogLum ?? null,
			targetExp: sample?.targetExp ?? null,
			currentExp: autoExposure ? (sample?.currentExp ?? null) : 1.0,
			keyValue: eff.keyValue,
			minExposure: eff.minExposure,
			maxExposure: eff.maxExposure,
			bloomScale: eff.bloomScale,
			bloomStrength: eff.bloomStrength,
			snapPending: this.exposureSnapPending,
			frames: this.exposureFrames,
		};
	}

	async sampleExposureState(): Promise<AutoExposureDebugState> {
		const autoExposure = globalHost['__vbspAutoExposure'] !== false;
		const rt = this.exposureCurrent;
		if (!autoExposure || !rt || this.exposureFrames === 0) return this.getExposureState();
		const isHalf = rt.texture.type === THREE.HalfFloatType;
		let raw: ArrayLike<number>;
		try {
			raw = (await this.renderer.readRenderTargetPixelsAsync(rt, 0, 0, 1, 1)) as ArrayLike<number>;
		} catch (err) {
			console.warn('[render][postfx] 自动曝光调试读回失败:', err);
			return this.getExposureState();
		}
		const decode = (v: number): number => (isHalf ? THREE.DataUtils.fromHalfFloat(v) : v / 255);
		const finiteOrNull = (v: number): number | null => (Number.isFinite(v) ? v : null);
		this.lastExposureSample = {
			avgLum: finiteOrNull(decode(raw[2] ?? 0)),
			avgLogLum: finiteOrNull(decode(raw[3] ?? 0)),
			targetExp: finiteOrNull(decode(raw[1] ?? 0)),
			currentExp: finiteOrNull(decode(raw[0] ?? 0)),
		};
		return this.getExposureState();
	}

	private resolveEffectiveParams(
		dbg: CinematicPostFxDebug,
		prefs: CinematicPostFxPrefsOverride,
	): EffectivePostFxParams {
		const keyValue = finitePositive(dbg.keyValue, finitePositive(prefs.keyValue, this.keyValue));
		let minExposure = finitePositive(dbg.minExp, this.minExposure);
		let maxExposure = finitePositive(dbg.maxExp, this.maxExposure);
		if (minExposure > maxExposure) {
			const swap = minExposure;
			minExposure = maxExposure;
			maxExposure = swap;
		}
		minExposure = clampNumber(minExposure, AUTO_EXPOSURE_MIN_LIMIT, AUTO_EXPOSURE_MAX_LIMIT);
		maxExposure = clampNumber(maxExposure, AUTO_EXPOSURE_MIN_LIMIT, AUTO_EXPOSURE_MAX_LIMIT);
		const dbgBloomScale = finiteNonNegative(dbg.bloomScale, NaN);
		const bloomScale = Number.isFinite(dbgBloomScale)
			? clampNumber(dbgBloomScale, 0, BLOOM_SCALE_MAX)
			: this.bloomScale;
		const bloomGain = clampNumber(
			finiteNonNegative(dbg.bloomGain, finiteNonNegative(prefs.bloomGain, 1.0)),
			0,
			BLOOM_SCALE_MAX,
		);
		let bloomStrength = BLOOM_BASE_STRENGTH * bloomScale * bloomGain;
		if (typeof dbg.sceneBloom === 'number' && Number.isFinite(dbg.sceneBloom)) {
			bloomStrength = Math.max(0, dbg.sceneBloom);
		}
		return { keyValue, minExposure, maxExposure, bloomScale, bloomStrength };
	}

	private makeRt(w: number, h: number, type: THREE.TextureDataType, withDepthTexture: boolean): THREE.RenderTarget {
		const rt = new THREE.RenderTarget(w, h, {
			type,
			format: THREE.RGBAFormat,
			colorSpace: THREE.NoColorSpace,
			minFilter: THREE.LinearFilter,
			magFilter: THREE.LinearFilter,
			depthBuffer: withDepthTexture,
			stencilBuffer: false,
		});
		if (withDepthTexture) {
			const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
			depthTex.format = THREE.DepthFormat;
			depthTex.minFilter = THREE.NearestFilter;
			depthTex.magFilter = THREE.NearestFilter;
			rt.depthTexture = depthTex;
		}
		return rt;
	}

	private ensureTargets(): boolean {
		this.renderer.getDrawingBufferSize(this.sizeBuf);
		const w = Math.max(2, Math.floor(this.sizeBuf.x));
		const h = Math.max(2, Math.floor(this.sizeBuf.y));
		if (w === this.width && h === this.height && this.sceneTarget) return true;
		this.disposeTargets();
		this.width = w;
		this.height = h;
		const type = THREE.HalfFloatType;
		this.ensureExposureTargets(type);
		const w2 = Math.max(1, Math.floor(w / 2));
		const h2 = Math.max(1, Math.floor(h / 2));
		const w4 = Math.max(1, Math.floor(w / 4));
		const h4 = Math.max(1, Math.floor(h / 4));
		const w8 = Math.max(1, Math.floor(w / 8));
		const h8 = Math.max(1, Math.floor(h / 8));

		this.sceneTarget = this.makeRt(w, h, type, true);
		this.aoTarget = this.makeRt(w2, h2, type, false);
		this.aoScratch = this.makeRt(w2, h2, type, false);
		this.godRaysTarget = this.makeRt(w2, h2, type, false);
		this.bloom0 = this.makeRt(w2, h2, type, false);
		this.bloom0Scratch = this.makeRt(w2, h2, type, false);
		this.bloom1 = this.makeRt(w4, h4, type, false);
		this.bloom1Scratch = this.makeRt(w4, h4, type, false);
		this.bloom2 = this.makeRt(w8, h8, type, false);
		this.bloom2Scratch = this.makeRt(w8, h8, type, false);
		return true;
	}

	private ensureExposureTargets(type: THREE.TextureDataType): void {
		if (this.luma32 && this.luma8 && this.luma2 && this.avgLog && this.exposureA && this.exposureB) {
			if (this.luma32.texture.type === type && this.exposureCurrent) return;
		}
		this.disposeExposureTargets();
		this.luma32 = this.makeRt(32, 32, type, false);
		this.luma8 = this.makeRt(8, 8, type, false);
		this.luma2 = this.makeRt(2, 2, type, false);
		this.avgLog = this.makeRt(1, 1, type, false);
		this.exposureA = this.makeRt(1, 1, type, false);
		this.exposureB = this.makeRt(1, 1, type, false);
		this.exposureCurrent = this.exposureA;
		this.resetAutoExposure();
	}

	private disposeExposureTargets(): void {
		this.luma32?.dispose();
		this.luma8?.dispose();
		this.luma2?.dispose();
		this.avgLog?.dispose();
		this.exposureA?.dispose();
		this.exposureB?.dispose();
		this.luma32 = null;
		this.luma8 = null;
		this.luma2 = null;
		this.avgLog = null;
		this.exposureA = null;
		this.exposureB = null;
		this.exposureCurrent = null;
		this.lastExposureSample = null;
	}

	private renderQuad(mat: THREE.Material, target: THREE.RenderTarget | null): void {
		this.quadMesh.material = mat;
		this.renderer.setRenderTarget(target);
		this.renderer.render(this.quadScene, this.quadCamera);
	}

	private runDownsamplePass(srcTex: THREE.Texture, target: THREE.RenderTarget): void {
		this.downsampleNode.tSrc.value = srcTex;
		this.downsampleNode.uDstRes.value.set(target.width, target.height);
		this.renderQuad(this.downsampleNode.material, target);
	}

	private runAutoExposure(eff: EffectivePostFxParams, dtSeconds?: number): boolean {
		if (
			!this.sceneTarget ||
			!this.luma32 ||
			!this.luma8 ||
			!this.luma2 ||
			!this.avgLog ||
			!this.exposureA ||
			!this.exposureB ||
			!this.exposureCurrent
		) {
			return false;
		}
		const nowMs = performance.now();
		const snap = this.exposureSnapPending || this.exposureFrames === 0;
		let dt = 0;
		if (!snap) {
			if (typeof dtSeconds === 'number' && Number.isFinite(dtSeconds) && dtSeconds >= 0) {
				dt = dtSeconds;
			} else {
				dt = (nowMs - this.lastExposureTimeMs) / 1000;
				if (!(dt >= 0)) dt = 0;
			}
			dt = Math.min(dt, AUTO_EXPOSURE_MAX_DT);
		}
		const alpha = 1 - Math.exp(-dt * AUTO_EXPOSURE_ADAPT_RATE);

		this.logLumaNode.tScene.value = this.sceneTarget.texture;
		this.renderQuad(this.logLumaNode.material, this.luma32);
		this.runDownsamplePass(this.luma32.texture, this.luma8);
		this.runDownsamplePass(this.luma8.texture, this.luma2);
		this.runDownsamplePass(this.luma2.texture, this.avgLog);

		const prev = this.exposureCurrent;
		const next = prev === this.exposureA ? this.exposureB : this.exposureA;
		this.adaptNode.tAvgLog.value = this.avgLog.texture;
		this.adaptNode.tPrevExp.value = prev.texture;
		this.adaptNode.uKeyValue.value = eff.keyValue;
		this.adaptNode.uMinExp.value = eff.minExposure;
		this.adaptNode.uMaxExp.value = eff.maxExposure;
		this.adaptNode.uAlpha.value = alpha;
		this.adaptNode.uSnap.value = snap ? 1.0 : 0.0;
		this.renderQuad(this.adaptNode.material, next);
		this.exposureCurrent = next;
		this.exposureSnapPending = false;
		this.lastExposureTimeMs = nowMs;
		this.exposureFrames++;
		return true;
	}

	beginScenePass(): THREE.RenderTarget | null {
		if (!this.enabled) return null;
		this.ensureTargets();
		if (!this.sceneTarget) return null;
		this.renderer.setRenderTarget(this.sceneTarget);
		return this.sceneTarget;
	}

	private runBlurPass(
		srcTex: THREE.Texture,
		target: THREE.RenderTarget,
		scratch: THREE.RenderTarget,
		xStretch = 1.0,
	): void {
		this.blurNode.tInput.value = srcTex;
		this.blurNode.uDir.value.set((xStretch / target.width) * 1.35, 0);
		this.renderQuad(this.blurNode.material, scratch);

		this.blurNode.tInput.value = scratch.texture;
		this.blurNode.uDir.value.set(0, 1.35 / target.height);
		this.renderQuad(this.blurNode.material, target);
	}

	present(
		camera: THREE.PerspectiveCamera,
		chromaActive = false,
		outputTarget: THREE.RenderTarget | null = null,
		dtSeconds?: number,
	): void {
		if (
			!this.sceneTarget ||
			!this.sceneTarget.depthTexture ||
			!this.aoTarget ||
			!this.aoScratch ||
			!this.godRaysTarget ||
			!this.bloom0 ||
			!this.bloom0Scratch ||
			!this.bloom1 ||
			!this.bloom1Scratch ||
			!this.bloom2 ||
			!this.bloom2Scratch
		) {
			return;
		}
		const prevAutoClear = this.renderer.autoClear;
		this.renderer.autoClear = false;

		const dbg = (globalHost['__vbspPostFxDebug'] as CinematicPostFxDebug | undefined) ?? {};
		const prefs = (globalHost['__vbspPostFxPrefs'] as CinematicPostFxPrefsOverride | undefined) ?? {};
		const eff = this.resolveEffectiveParams(dbg, prefs);
		const lightweight = this.lightweight;
		if (lightweight) eff.bloomStrength = 0;
		this.effectiveParams = eff;
		const aoStrength = lightweight ? 0 : finiteNonNegative(dbg.ssao, finiteNonNegative(prefs.ssao, 0.0));
		const godRayBase = lightweight ? 0 : finiteNonNegative(dbg.godRays, finiteNonNegative(prefs.godRays, 0.45));
		const sceneBloomStrength = eff.bloomStrength;
		const vignetteStrength = lightweight ? 0 : finiteNonNegative(dbg.vignette, finiteNonNegative(prefs.vignette, 0.0));
		const agxEnabled = typeof dbg.agx === 'boolean' ? dbg.agx : typeof prefs.agx === 'boolean' ? prefs.agx : true;

		let exposureApplied = false;
		if (globalHost['__vbspAutoExposure'] !== false) {
			exposureApplied = this.runAutoExposure(eff, dtSeconds);
		} else {
			this.exposureSnapPending = true;
			this.exposureFrames = 0;
			this.lastExposureTimeMs = 0;
			this.lastExposureSample = null;
		}
		const exposureTexture = this.exposureCurrent?.texture ?? null;
		const exposureFlag = exposureApplied ? 1.0 : 0.0;
		if (exposureTexture) {
			this.godRaysNode.tExposure.value = exposureTexture;
			this.compositeNode.tExposure.value = exposureTexture;
		}
		this.godRaysNode.uExposureEnabled.value = exposureFlag;
		this.compositeNode.uExposureEnabled.value = exposureFlag;

		const near = Math.max(0.1, camera.near);
		const far = Math.max(near + 10, camera.far);
		const tanHalfY = Math.tan((camera.fov * Math.PI) / 360);
		const tanHalfX = tanHalfY * (camera.aspect || this.width / Math.max(1, this.height));

		if (aoStrength > 0.001) {
			this.ssaoNode.tDepth.value = this.sceneTarget.depthTexture;
			this.ssaoNode.uInvRes.value.set(1 / this.aoTarget.width, 1 / this.aoTarget.height);
			this.ssaoNode.uNear.value = near;
			this.ssaoNode.uFar.value = far;
			this.ssaoNode.uTanHalfFov.value.set(tanHalfX, tanHalfY);
			this.renderQuad(this.ssaoNode.material, this.aoTarget);

			this.bilateralAoNode.tAo.value = this.aoTarget.texture;
			this.bilateralAoNode.uDir.value.set(1.2 / this.aoTarget.width, 0);
			this.renderQuad(this.bilateralAoNode.material, this.aoScratch);

			this.bilateralAoNode.tAo.value = this.aoScratch.texture;
			this.bilateralAoNode.uDir.value.set(0, 1.2 / this.aoTarget.height);
			this.renderQuad(this.bilateralAoNode.material, this.aoTarget);
		}

		camera.updateMatrixWorld();
		this.camForward.setFromMatrixColumn(camera.matrixWorld, 2).negate().normalize();
		let sunVis = 0;
		const atm = this.atmosphere;
		if (atm.hasSun && godRayBase > 0.001) {
			this.sunDirVec.set(atm.sunDir[0], atm.sunDir[1], atm.sunDir[2]).normalize();
			const sunDot = this.camForward.dot(this.sunDirVec);
			if (sunDot > 0.05) {
				this.sunWorldPt.copy(camera.position).addScaledVector(this.sunDirVec, 10000);
				this.sunWorldPt.project(camera);
				const sx = this.sunWorldPt.x * 0.5 + 0.5;
				const sy = 0.5 - this.sunWorldPt.y * 0.5;
				const edgeDist = Math.max(Math.abs(sx - 0.5), Math.abs(sy - 0.5));
				const screenMask = 1.0 - THREE.MathUtils.smoothstep(edgeDist, 0.72, 1.45);
				const angleMask = THREE.MathUtils.smoothstep(sunDot, 0.08, 0.55);
				sunVis = screenMask * angleMask * Math.min(1.4, Math.max(0.45, atm.sunIntensity));
				this.godRaysNode.uSunScreenPos.value.set(sx, sy);
			}
		}
		if (sunVis > 0.002) {
			this.godRaysNode.tScene.value = this.sceneTarget.texture;
			this.godRaysNode.tDepth.value = this.sceneTarget.depthTexture;
			this.godRaysNode.uSunColor.value.set(atm.sunColor[0], atm.sunColor[1], atm.sunColor[2]);
			this.godRaysNode.uSunVisibility.value = sunVis;
			this.renderQuad(this.godRaysNode.material, this.godRaysTarget);
			this.runBlurPass(this.godRaysTarget.texture, this.godRaysTarget, this.bloom0Scratch, 1.0);
		}

		if (sceneBloomStrength > 0.001) {
			this.brightNode.tInput.value = this.sceneTarget.texture;
			this.renderQuad(this.brightNode.material, this.bloom0);
			this.runBlurPass(this.bloom0.texture, this.bloom0, this.bloom0Scratch, 1.15);
			this.runBlurPass(this.bloom0.texture, this.bloom1, this.bloom1Scratch, 1.45);
			this.runBlurPass(this.bloom1.texture, this.bloom2, this.bloom2Scratch, 1.75);
		}

		this.compositeNode.tScene.value = this.sceneTarget.texture;
		this.compositeNode.tDepth.value = this.sceneTarget.depthTexture;
		this.compositeNode.tAo.value = this.aoTarget.texture;
		this.compositeNode.tGodRays.value = this.godRaysTarget.texture;
		this.compositeNode.tBloom0.value = this.bloom0.texture;
		this.compositeNode.tBloom1.value = this.bloom1.texture;
		this.compositeNode.tBloom2.value = this.bloom2.texture;
		this.compositeNode.uAoStrength.value = aoStrength;
		this.compositeNode.uGodRayStrength.value = sunVis > 0.002 ? godRayBase : 0.0;
		this.compositeNode.uBloomStrength.value = sceneBloomStrength;
		this.compositeNode.uVignetteStrength.value = vignetteStrength;
		this.compositeNode.uAgxEnabled.value = agxEnabled ? 1.0 : 0.0;
		this.compositeNode.uChromaStrength.value = chromaActive ? 0.012 : 0.0;

		const ccState = this.colorCorrections?.getRenderState() ?? null;
		const ccWeight =
			ccState && ccState.texture && globalHost['__vbspColorCorrection'] !== false
				? ccState.weight
				: 0.0;
		if (ccState?.texture) {
			this.compositeNode.tColorCorrection.value = ccState.texture;
		}
		this.compositeNode.uColorCorrectionWeight.value = ccWeight;

		this.renderQuad(this.compositeNode.material, outputTarget);
		this.renderer.autoClear = prevAutoClear;
	}

	private disposeTargets(): void {
		this.sceneTarget?.depthTexture?.dispose();
		this.sceneTarget?.dispose();
		this.aoTarget?.dispose();
		this.aoScratch?.dispose();
		this.godRaysTarget?.dispose();
		this.bloom0?.dispose();
		this.bloom0Scratch?.dispose();
		this.bloom1?.dispose();
		this.bloom1Scratch?.dispose();
		this.bloom2?.dispose();
		this.bloom2Scratch?.dispose();
		this.sceneTarget = null;
		this.aoTarget = null;
		this.aoScratch = null;
		this.godRaysTarget = null;
		this.bloom0 = null;
		this.bloom0Scratch = null;
		this.bloom1 = null;
		this.bloom1Scratch = null;
		this.bloom2 = null;
		this.bloom2Scratch = null;
	}

	dispose(): void {
		this.disposeTargets();
		this.disposeExposureTargets();
		this.resetAutoExposure();
		this.resetColorCorrection();
		this.ssaoNode.material.dispose();
		this.bilateralAoNode.material.dispose();
		this.godRaysNode.material.dispose();
		this.brightNode.material.dispose();
		this.blurNode.material.dispose();
		this.compositeNode.material.dispose();
		this.logLumaNode.material.dispose();
		this.downsampleNode.material.dispose();
		this.adaptNode.material.dispose();
		this.quadMesh.geometry.dispose();
		if (globalHost['__vbspPostFx'] === this) delete globalHost['__vbspPostFx'];
	}
}
