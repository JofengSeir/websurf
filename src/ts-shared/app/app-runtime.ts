/** Debug 与 Game 的玩法主线程装配。 */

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

/** 渲染器最小接口：装配生命周期与共享回调。 */
export interface AppRendererLike {
	onSceneLoaded: ((deathY: number) => void) | null;
	onMapPhysicsParam: ((name: string, value: number | boolean) => void) | null;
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
	/** 主线程预热与实际读图共用可重试的初始化器。 */
	ensureMainWasm(): Promise<void>;
	/** 必选：死亡阈值下发时机（debug='immediate'；game='after-scene'）。 */
	readonly deathThresholdPolicy: 'immediate' | 'after-scene';

	createRenderer(): R;
	createInputBridge(ctx: AppBootstrapContext<C, R, B>): B;
	beforeRendererInit?(ctx: AppBootstrapContext<C, R, B>): void;
	afterRendererStart?(ctx: AppBootstrapContext<C, R, B>): void;

	error?(message: string): void;

	onSceneLoaded?(deathY: number): void;
}

/** createAppRuntime 的返回：装配好的主线程运行时。 */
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
	readonly deathThresholdY: number;
	sendDeathThreshold(deathY: number): void;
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
	const rendererRef = hooks.createRenderer();
	ctx.renderer = rendererRef;
	rendererRef.onSceneLoaded = (deathY: number): void => {
		hooks.onSceneLoaded?.(deathY);
		if (hooks.deathThresholdPolicy === 'immediate') sendDeathThreshold(deathY);
	};
	rendererRef.onMapPhysicsParam = (name: string, value: number | boolean): void => {
		ctx.bridge?.sendSetMapPhysicsParam?.(name, value);
	};
	hooks.beforeRendererInit?.(ctx);
	rendererRef.init(canvas, width, height, dpr, config);
	rendererRef.start();
	ctx.bridge = hooks.createInputBridge(ctx);
	hooks.afterRendererStart?.(ctx);

	void hooks.ensureMainWasm().catch((err: unknown): void => {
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
		get deathThresholdY(): number {
			return deathThresholdY;
		},
		sendDeathThreshold,
	};
}
