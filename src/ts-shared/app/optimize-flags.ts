/** 渲染性能预设与五项运行时开关，三端共用。 */

export interface OptimizeFlags {
  /** 简化水体：关闭实时折射与平面镜像 RT（仅保留静态水体着色）。 */
  skipWaterRt: boolean;
  /** 主动关闭泛光后处理（跳过深度预渲与模糊叠加）。 */
  skipBloom: boolean;
  /** 关闭 3D 天空盒（仅保留 2D 天空背景）。 */
  skip3dSkybox: boolean;
  /** 关闭装饰性粒子/激光/聚光束/资产标牌（不影响玩法实体）。 */
  skipDecorEffects: boolean;
  /** 预测预算：开画前按已花时间 + 通道 EMA + 前瞻负载，让水面 RT / 泛光本帧让路。 */
  predictiveBudget: boolean;
}

/** 默认仅启用预测预算，保留所有画面效果。 */
export const OPTIMIZE_DEFAULTS: Readonly<OptimizeFlags> = Object.freeze({
  skipWaterRt: false,
  skipBloom: false,
  skip3dSkybox: false,
  skipDecorEffects: false,
  predictiveBudget: true,
});

export type OptimizePresetId = 'balanced' | 'competitive' | 'quality';

export interface OptimizePreset {
  id: OptimizePresetId;
  label: string;
  desc: string;
  flags: Readonly<OptimizeFlags>;
}

export const OPTIMIZE_KEYS = Object.freeze(Object.keys(OPTIMIZE_DEFAULTS) as (keyof OptimizeFlags)[]);

/** 三端共用的性能预设表（单源定义，避免各端预设漂移）。 */
export const OPTIMIZE_PRESETS: readonly OptimizePreset[] = Object.freeze([
  {
    id: 'balanced',
    label: '默认平衡',
    desc: '静置满画质，高速/重载前瞻让路',
    flags: Object.freeze({ ...OPTIMIZE_DEFAULTS }),
  },
  {
    id: 'competitive',
    label: '竞速极速',
    desc: '关闭泛光/3D天空/装饰（保留实时水体）',
    flags: Object.freeze({
      ...OPTIMIZE_DEFAULTS,
      skipBloom: true,
      skip3dSkybox: true,
      skipDecorEffects: true,
    }),
  },
  {
    id: 'quality',
    label: '满血画质',
    desc: '关闭一切降级与前瞻，全特效直出',
    flags: Object.freeze({
      ...OPTIMIZE_DEFAULTS,
      predictiveBudget: false,
    }),
  },
]);

/** 自定义组合返回 null。 */
export function matchOptimizePreset(flags: Readonly<OptimizeFlags>): OptimizePresetId | null {
  for (const preset of OPTIMIZE_PRESETS) {
    if (OPTIMIZE_KEYS.every((k) => flags[k] === preset.flags[k])) {
      return preset.id;
    }
  }
  return null;
}

/** 精简端只恢复完整预设，旧档里的自定义开关组合回落到产品默认值。 */
export function productOptimize(product: 'game' | 'viewer' | 'practice', saved?: unknown): OptimizeFlags {
  const preset = saved && typeof saved === 'object' ? matchOptimizePreset(saved as OptimizeFlags) : null;
  const id = preset ?? (product === 'game' ? 'competitive' : 'balanced');
  return { ...OPTIMIZE_PRESETS.find(p => p.id === id)!.flags };
}

let current: OptimizeFlags = { ...OPTIMIZE_DEFAULTS };

/** 仅合并仍支持的布尔开关：读取存档时丢弃未知键，不会恢复已取消的调度路径。 */
export function mergeOptimizeFlags(base: Readonly<OptimizeFlags>, patch: unknown): OptimizeFlags {
  const next = { ...base };
  if (!patch || typeof patch !== 'object') return next;
  const values = patch as Record<string, unknown>;
  for (const key of OPTIMIZE_KEYS) {
    const value = values[key];
    if (typeof value === 'boolean') next[key] = value;
  }
  return next;
}

export function setOptimizeFlags(patch: Partial<OptimizeFlags> | null | undefined): void {
  if (patch) current = mergeOptimizeFlags(current, patch);
}

/** 当前生效的开关（共享层只读）。 */
export function optimizeFlags(): Readonly<OptimizeFlags> {
  return current;
}

/** 单个开关查询，供热路径用（避免每帧分配对象）。 */
export function optimizeFlag(name: keyof OptimizeFlags): boolean {
  return current[name];
}

/** 恢复默认（测试/换图用，面板不需要）。 */
export function resetOptimizeFlags(): void {
  current = { ...OPTIMIZE_DEFAULTS };
}

// 诊断/验收口（浏览器控制台）：`__vbspOptimize.get` 读当前开关；
// `__vbspOptimize.set({ skipWaterRt: true })` 临时打开（不落盘，刷新即回默认）。
// 面板与 config-sync 走 setOptimizeFlags，这个口只给 A/B 与自动化验收用。
const diagHost = globalThis as {
  __vbspOptimize?: { get: () => OptimizeFlags; set: (patch: Partial<OptimizeFlags>) => OptimizeFlags };
};
diagHost.__vbspOptimize = {
  get: () => ({ ...current }),
  set: (patch: Partial<OptimizeFlags>) => {
    setOptimizeFlags(patch);
    return { ...current };
  },
};
