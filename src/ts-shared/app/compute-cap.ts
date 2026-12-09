/** 计算频率上限（compute cap，task-95）：主线程「固定步长模拟时钟」每秒最多补算的目标频率（Hz）。 */

/** 计算频率上限下限（Hz）。 */
export const COMPUTE_CAP_MIN = 48;
/** 计算频率上限上限（Hz）。 */
export const COMPUTE_CAP_MAX = 2000;
/** 默认计算频率上限（Hz，默认 1000、最高 2000）。 */
export const COMPUTE_CAP_DEFAULT = 1000;

/** 把任意数值夹进 48..2000 并取整；非有限数返回默认值。 */
export function clampComputeCapHz(value: number): number {
	if (!Number.isFinite(value)) return COMPUTE_CAP_DEFAULT;
	return Math.min(COMPUTE_CAP_MAX, Math.max(COMPUTE_CAP_MIN, Math.round(value)));
}

/** `rendererMain.simClockStats` 的公共形状（与 `src/ts-shared/app/sim-clock.ts` 的 `SimClockStats` 结构兼容）。 */
export interface SimClockStatsLike {
	/** 目标频率（面板上限与目标步频的较小者）。 */
	targetHz: number;
	/** 当前生效的计算频率上限（可选）。 */
	capHz?: number;
	/** 滚动窗口的实测频率。 */
	actualHz: number;
	/** 累计补算步数。 */
	steps: number;
	/** 上次 pump 的欠账毫秒数（可选，调试用）。 */
	lastOwedMs?: number;
}

/** HUD 双指标文案：`计算 xxxHz / 呈现 xxxfps`。 `stats` 缺失（renderer 未就绪/回放/单步闸门）时计算侧显示 `—`。 */
export function formatComputeHudText(stats: SimClockStatsLike | null, fps: number): string {
	const compute = stats && Number.isFinite(stats.actualHz) ? `${Math.round(stats.actualHz)}Hz` : '—';
	const present = Number.isFinite(fps) && fps > 0 ? `${Math.round(fps)}fps` : '--fps';
	return `计算 ${compute} / 呈现 ${present}`;
}
