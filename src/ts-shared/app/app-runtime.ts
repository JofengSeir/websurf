/**
 * 三端 app 入口的通用 bootstrap 装配（单权威主线程，D-136 收口）。
 *
 * 固定装配序：
 * 1. 创建 Renderer + 通用回调骨架（`onCullStats` / `onSceneLoaded` / `onMapPhysicsParam` / `onPhysEvent`）
 * 2. `beforeRendererInit` → `renderer.init` → `renderer.start`
 * 3. 创建 `InputBridge` + `afterRendererStart`
 * 4. 预热主线程 WASM（`ensureMainWasm`）
 */

function errorText(value: unknown, fallback = '未知错误'): string {
	if (value === null || value === undefined) return fallback;
	if (typeof value === 'string') return value.trim() ? value : fallback;
	if (value instanceof Error) return value.message.trim() ? value.message : fallback;
	if (typeof value === 'object') {
		const message = (value as { message?: unknown }).message;
		if (typeof message === 'string' && message.trim()) return message;
		try {
			const json = JSON.stringify(value);
			if (json && json !== '{}' && json !== '[]') return json;
		} catch {
			// 循环引用等无法序列化：落到 fallback
		}
		return fallback;
	}
	return String(value);
}

/** Worker 创建参数：内嵌构建用 Blob URL（file:// 下 module worker 不可用），dev 用入口 URL。 */
export interface AppWorkerSpec {
	inlineJs?: string;
	url: string;
}

/** 主线程 → Worker 的 `wasm-init` 载荷。 */
export interface AppWasmSpec {
	inlineB64?: string;
	mtzB64?: string;
	url: string;
}

/** 渲染器最小接口：bootstrap 只碰 init/start/setDeathY。 */
export interface AppRendererLike {
	init(canvas: HTMLCanvasElement, width: number, height: number, dpr: number, config: unknown): void;
	start(): void;
	setDeathY(deathY: number): void;
}

/** InputBridge 最小接口：bootstrap 只转发低频控制消息。 */
export interface AppBridgeLike {
	sendSetDeathThreshold?(value: number): void;
	sendSetMapPhysicsParam?(name: string, value: number | boolean): void;
}

/** bootstrap 输入：端标识、画布与配置。 */
export interface AppRuntimeProfile<C> {
	/** 端标识：'debug' | 'game' | 'viewer'（日志/诊断用）。 */
	readonly id: string;
	readonly canvas: HTMLCanvasElement;
	readonly config: C;
}

/** 钩子/工厂拿到的装配上下文。 */
export interface AppBootstrapContext<
	C,
	R extends AppRendererLike,
	B extends AppBridgeLike,
> {
	readonly profile: AppRuntimeProfile<C>;
	readonly canvas: HTMLCanvasElement;
	readonly config: C;
	readonly width: number;
	readonly height: number;
	readonly dpr: number;
	renderer: R | null;
	bridge: B | null;
}

/** 端特有语义与回调：通用骨架由 runtime 装配，端只补差异。 */
export interface AppHooks<
	C,
	R extends AppRendererLike,
	B extends AppBridgeLike,
> {
	/** 必选：主线程 wasm 预热（debug=`ensureMainWasm()`；game=`renderer.initPrediction()`）。 */
	ensureMainWasm(ctx: AppBootstrapContext<C, R, B>): Promise<void>;
	/** 必选：死亡阈值下发时机（debug='immediate'；game='after-scene'）。 */
	readonly deathThresholdPolicy: 'immediate' | 'after-scene';
	/** 必选：端特有的 scene-bundle 后处理。 */
	onSceneBundle(bundle: unknown, message: unknown): void;

	createRenderer(): R;
	createInputBridge(ctx: AppBootstrapContext<C, R, B>): B;
	beforeRendererInit?(ctx: AppBootstrapContext<C, R, B>): void;
	afterRendererStart?(ctx: AppBootstrapContext<C, R, B>): void;

	status?(message: string, kind: 'success' | 'error' | ''): void;
	error?(message: string): void;
	health?(message: string): void;

	onCullStats?(stats: unknown): void;
	onSceneLoaded?(deathY: number): void;
	onPhysEvent?(event: unknown): void;
}

/** createAppRuntime() 的返回：装配好的主线程运行时。 */
export interface AppRuntime<
	C,
	R extends AppRendererLike,
	B extends AppBridgeLike,
> {
	readonly profile: AppRuntimeProfile<C>;
	readonly canvas: HTMLCanvasElement;
	readonly config: C;
	readonly width: number;
	readonly height: number;
	readonly dpr: number;
	readonly renderer: R;
	bridge: B | null;
	readonly wasmReady: Promise<void>;
	readonly deathThresholdY: number;
	sendDeathThreshold(deathY: number): void;
	notifySceneBundle(bundle: unknown, message: unknown): void;
	dispose(): void;
}

interface RendererCallbackSink {
	onCullStats?: ((stats: unknown) => void) | null;
	onSceneLoaded?: ((deathY: number) => void) | null;
	onMapPhysicsParam?: ((name: string, value: number | boolean) => void) | null;
	onPhysEvent?: ((event: unknown) => void) | null;
}

export function createAppRuntime<
	C,
	R extends AppRendererLike,
	B extends AppBridgeLike,
>(
	profile: AppRuntimeProfile<C>,
	hooks: AppHooks<C, R, B>,
): AppRuntime<C, R, B> {
	const { canvas, config } = profile;
	const width = canvas.clientWidth;
	const height = canvas.clientHeight;
	const dpr = globalThis.devicePixelRatio || 1;

	let deathThresholdY = 0;
	const ctx: AppBootstrapContext<C, R, B> = {
		profile,
		canvas,
		config,
		width,
		height,
		dpr,
		renderer: null,
		bridge: null,
	};

	const sendDeathThreshold = (deathY: number): void => {
		deathThresholdY = deathY;
		ctx.renderer?.setDeathY(deathY);
		ctx.bridge?.sendSetDeathThreshold?.(deathY);
	};
	const notifySceneBundle = (bundle: unknown, message: unknown): void => {
		hooks.onSceneBundle(bundle, message);
	};

	const rendererRef = hooks.createRenderer();
	ctx.renderer = rendererRef;
	const sink = rendererRef as unknown as RendererCallbackSink;
	sink.onCullStats = hooks.onCullStats ? (stats): void => hooks.onCullStats?.(stats) : null;
	sink.onSceneLoaded = (deathY: number): void => {
		hooks.onSceneLoaded?.(deathY);
		if (hooks.deathThresholdPolicy === 'immediate') sendDeathThreshold(deathY);
	};
	sink.onMapPhysicsParam = (name: string, value: number | boolean): void => {
		ctx.bridge?.sendSetMapPhysicsParam?.(name, value);
	};
	sink.onPhysEvent = (event: unknown): void => {
		hooks.onPhysEvent?.(event);
	};

	hooks.beforeRendererInit?.(ctx);
	rendererRef.init(canvas, width, height, dpr, config);
	rendererRef.start();
	ctx.bridge = hooks.createInputBridge(ctx);
	hooks.afterRendererStart?.(ctx);

	const wasmReady = hooks.ensureMainWasm(ctx).catch((err: unknown): void => {
		hooks.error?.(`主线程 WASM 初始化失败: ${errorText(err)}`);
	});

	return {
		profile,
		canvas,
		config,
		width,
		height,
		dpr,
		get renderer(): R {
			return rendererRef;
		},
		get bridge(): B | null {
			return ctx.bridge;
		},
		wasmReady,
		get deathThresholdY(): number {
			return deathThresholdY;
		},
		sendDeathThreshold,
		notifySceneBundle,
		dispose(): void {
			// 单权威主线程无常驻 Worker 需销毁
		},
	};
}
