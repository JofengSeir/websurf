/**
 * 「优化处理」运行时开关（owner 2026-11-19 要求：面板新增「优化处理」tab，默认全部关闭）。
 *
 * 这些开关都是**有画面代价**的性能兜底手段：默认关，只有用户主动勾选后才生效。
 * 每个开关对应一个可测量的兜底路径：
 *
 * - `waterRtReuse`：帧预算不足（或上一帧漏槽）时，本帧跳过水面折射/镜面的整场景 RT 渲染，
 *   复用上一帧 RT（倒影/折射滞后 1 帧）。实现：`src/renderer-shared/shader/water.ts`。
 * - `bloomDirect`：帧预算不足时跳过光晕层（bright/blur/overlay），直接出主画面。
 *   实现：`src/renderer-shared/environment/post-fx.ts`。
 * - `mirrorLowRes`：水面镜面 RT 用半分辨率（1024² → 512²）渲染后再拉伸采样。
 *   实现：`src/renderer-shared/shader/water.ts`。
 * - `skipWaterRt`：主动跳过水面折射/深度/镜面整场景 RT 渲染，水体改用静态环境反射回落。
 *   实现：`src/renderer-shared/shader/water.ts` & `glsl.ts`。
 * - `skipBloom`：主动跳过整条泛光后处理链（深度预渲 + 光效缓冲 + 模糊/叠加）。
 *   实现：`src/renderer-shared/environment/post-fx.ts`。
 * - `skip3dSkybox`：跳过 3D 微缩天空盒 pass，仅保留 2D 天空背景。
 *   实现：`src/renderer-shared/environment/render-sky-pass.ts`。
 * - `skipDecorEffects`：隐藏并暂停更新装饰性粒子/激光/聚光束/资产标牌，不影响玩法实体。
 *   实现：`src/renderer-shared/scene/render-session.ts`。
 * - `predictiveBudget`：预测预算（PB-1 负载表 + PB-2 前瞻控制器）。开画前按「本帧已花时间 +
 *   各通道 EMA + 前瞻负载」算账，决定水面整场景 RT / 泛光在**本帧**让路（复用上一帧 RT / 直出）。
 *   **默认开启**（静止与低速保持满画质，仅在高速/重载窗口提前让路）；可取消勾选做 A/B 对比。
 *   门控在 `src/renderer-shared/scene/render-session.ts`，消费在 `shader/water.ts` 与
 *   `environment/post-fx.ts`。
 *
 * 数据来源：两端 config 的 `optimize` 段（debug `apps/debug/src/config.ts`、
 * game `apps/game/src/config.ts`），由 config-sync 下发到这里；面板勾选即改 config 再同步。
 * 该模块只保存运行时开关，不落盘（落盘由各端面板偏好负责）。
 */

export interface OptimizeFlags {
  /** 帧预算不足时跳过水面 RT 更新（复用上一帧），画面滞后换准时提交。 */
  waterRtReuse: boolean;
  /** 帧预算不足时跳过光晕层（直出）。 */
  bloomDirect: boolean;
  /** 水面镜面 RT 降为一半分辨率。 */
  mirrorLowRes: boolean;
  /** 主动关闭水面实时折射与镜面 RT（水体改用静态环境反射）。 */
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

/** 默认开关：`predictiveBudget` 默认开启（动静自适应），其余 7 项有明显画面代价默认全关。 */
export const OPTIMIZE_DEFAULTS: Readonly<OptimizeFlags> = Object.freeze({
  waterRtReuse: false,
  bloomDirect: false,
  mirrorLowRes: false,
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

const OPTIMIZE_KEYS: readonly (keyof OptimizeFlags)[] = [
  'waterRtReuse',
  'bloomDirect',
  'mirrorLowRes',
  'skipWaterRt',
  'skipBloom',
  'skip3dSkybox',
  'skipDecorEffects',
  'predictiveBudget',
];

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
    desc: '关闭水面RT/泛光/3D天空/装饰特效',
    flags: Object.freeze({
      waterRtReuse: false,
      bloomDirect: false,
      mirrorLowRes: false,
      skipWaterRt: true,
      skipBloom: true,
      skip3dSkybox: true,
      skipDecorEffects: true,
      predictiveBudget: true,
    }),
  },
  {
    id: 'quality',
    label: '满血画质',
    desc: '关闭一切降级与前瞻，全特效直出',
    flags: Object.freeze({
      waterRtReuse: false,
      bloomDirect: false,
      mirrorLowRes: false,
      skipWaterRt: false,
      skipBloom: false,
      skip3dSkybox: false,
      skipDecorEffects: false,
      predictiveBudget: false,
    }),
  },
]);

/** 若当前 8 项开关与某档预设完全一致，返回其 id；自定义组合返回 null。 */
export function matchOptimizePreset(flags: Readonly<OptimizeFlags>): OptimizePresetId | null {
  for (const preset of OPTIMIZE_PRESETS) {
    if (OPTIMIZE_KEYS.every((k) => flags[k] === preset.flags[k])) {
      return preset.id;
    }
  }
  return null;
}

let current: OptimizeFlags = { ...OPTIMIZE_DEFAULTS };

/** 合并写入（面板/config 同步进来）。只接受布尔值，缺失字段保持原值。 */
export function setOptimizeFlags(patch: Partial<OptimizeFlags> | null | undefined): void {
  if (!patch) return;
  const next = { ...current };
  if (typeof patch.waterRtReuse === 'boolean') next.waterRtReuse = patch.waterRtReuse;
  if (typeof patch.bloomDirect === 'boolean') next.bloomDirect = patch.bloomDirect;
  if (typeof patch.mirrorLowRes === 'boolean') next.mirrorLowRes = patch.mirrorLowRes;
  if (typeof patch.skipWaterRt === 'boolean') next.skipWaterRt = patch.skipWaterRt;
  if (typeof patch.skipBloom === 'boolean') next.skipBloom = patch.skipBloom;
  if (typeof patch.skip3dSkybox === 'boolean') next.skip3dSkybox = patch.skip3dSkybox;
  if (typeof patch.skipDecorEffects === 'boolean') next.skipDecorEffects = patch.skipDecorEffects;
  if (typeof patch.predictiveBudget === 'boolean') next.predictiveBudget = patch.predictiveBudget;
  current = next;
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

// 诊断/验收口（浏览器控制台）：`__vbspOptimize.get()` 读当前开关；
// `__vbspOptimize.set({ waterRtReuse: true })` 临时打开（不落盘，刷新即回默认）。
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
