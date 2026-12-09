/** 鼠标输入缓冲：Pointer Lock 首事件丢弃 + 增量削平（CLAMP）。 */

/** 过滤后的鼠标像素增量（不含灵敏度；符号即方向）。 */
export interface MouseDelta {
	dx: number;
	dy: number;
}

/** 单轴削平阈值（像素）。`process` 与 `push` 都经 `clampDelta` 走这个上限。 */
const MAX_DELTA = 1000;

/** 鼠标增量缓冲；两条路径共用同一套门（未锁定 / `discardNext` / 削平）。 */
export class MouseBuffer {
	/** 累积路径的 X 累加器（只被 push / drain / clear 读写）。 */
	private bufferX = 0;
	/** 累积路径的 Y 累加器（只被 push / drain / clear 读写）。 */
	private bufferY = 0;
	/** 锁定状态；为 false 时 `process` 与 `push` 都不产生输出。 */
	private locked = false;
	/** 待丢弃的首事件标志：由 `onLockChange` 置位，被 `process` / `push` 消费一次。 */
	private discardNext = false;

	/** 处理单个 `mousemove` 增量并立即返回（不累积）。 */
	process(movementX: number, movementY: number): MouseDelta | null {
		if (!this.locked) return null;

		// 首事件：消费 discardNext，本次不产生增量
		if (this.discardNext) {
			this.discardNext = false;
			return null;
		}

		// 逐轴削平后直出（保留方向，不丢弃事件）
		return {
			dx: clampDelta(movementX),
			dy: clampDelta(movementY),
		};
	}

	/** 累积路径：按同一套门过滤后把增量累加进内部 buffer。 */
	push(movementX: number, movementY: number): void {
		if (!this.locked) return;

		// 首事件：消费 discardNext，本次不累加
		if (this.discardNext) {
			this.discardNext = false;
			return;
		}

		// 削平后再累加：异常大的单次事件不会把总量一次顶穿
		this.bufferX += clampDelta(movementX);
		this.bufferY += clampDelta(movementY);
	}

	/** 取出累积量并把两个累加器清零（不做平滑、不求平均）。 */
	drain(): MouseDelta {
		const dx = this.bufferX;
		const dy = this.bufferY;
		this.bufferX = 0;
		this.bufferY = 0;
		return { dx, dy };
	}

	/** 清零两个累加器；不改动 `locked` 与 `discardNext`。 */
	clear(): void {
		this.bufferX = 0;
		this.bufferY = 0;
	}

	/** 锁定状态变化时调用（两个工程都接在 `PointerLockController.onLockChange` 上）。 */
	onLockChange(locked: boolean): void {
		this.locked = locked;
		this.clear();
		this.discardNext = true;
	}
}

/** 单轴削平：超上限取上限、低下限取下限，范围内原样返回（保留符号）。 */
function clampDelta(v: number): number {
	if (v > MAX_DELTA) return MAX_DELTA;
	if (v < -MAX_DELTA) return -MAX_DELTA;
	return v;
}
