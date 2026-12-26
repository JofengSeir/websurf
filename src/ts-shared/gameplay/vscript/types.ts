/** VScript 解释器对外契约：宿主 adapter、执行结果诊断、限制项与运行时接口。 */

import type { VScriptValue, VScriptVector } from './values.js';

export type VScriptDiagnosticKind = 'syntax' | 'runtime' | 'limit' | 'host' | 'print';

export interface VScriptDiagnostic {
  readonly kind: VScriptDiagnosticKind;
  readonly message: string;
  readonly entityIndex: number;
  readonly line?: number;
  readonly column?: number;
  readonly filename?: string;
}

export interface VScriptLimits {
  /** loadScript 源码的 UTF-8 字节上限。 */
  readonly maxSourceBytes: number;
  /** RunScriptCode 字符串的 UTF-8 字节上限。 */
  readonly maxCodeLength: number;
  /** 每次 loadScript/runScriptCode/callFunction 的 AST 求值步数上限。 */
  readonly maxStepsPerCall: number;
  /** 脚本函数嵌套调用深度上限。 */
  readonly maxCallDepth: number;
  /** 解析器嵌套深度上限（实际钳制到 1..256）。 */
  readonly maxNestingDepth: number;
  /** 词法 token 数上限（含 EOF）。 */
  readonly maxTokens: number;
  readonly maxArrayLength: number;
  readonly maxStringLength: number;
  readonly maxTableSlots: number;
  /** 同时存活的实体脚本 scope 数上限。 */
  readonly maxScopes: number;
  /** 单次调用收集的诊断条数上限（终止错误始终写入 error）。 */
  readonly maxDiagnostics: number;
  /** 宿主回调重入解释器的嵌套层数上限。 */
  readonly maxReentrantDepth: number;
}

export interface VScriptOptions {
  readonly limits?: Partial<VScriptLimits>;
  /** RandomInt 的 [0,1) 随机源；默认 Math.random，可注入确定性序列。 */
  readonly rng?: () => number;
}

export interface VScriptInvocation {
  readonly activatorIndex?: number | null;
  readonly callerIndex?: number | null;
}

export interface VScriptResult {
  readonly ok: boolean;
  readonly kind: 'loadScript' | 'runScriptCode' | 'callFunction';
  readonly entityIndex: number | null;
  readonly value: VScriptValue;
  readonly steps: number;
  readonly error: VScriptDiagnostic | null;
  readonly diagnostics: readonly VScriptDiagnostic[];
}

/**
 * 宿主能力注入点。实体以下标标识；向量坐标沿用 VScript 的 x/y/z 轴（调用方负责与引擎坐标系换算）。
 * scheduleInput 收到秒级延迟（尚未乘 tick interval），按 target/input/value/delay/activator/caller 原样入队。
 */
export interface VScriptAdapter {
  /** 返回严格大于 previousIndex 的下一个匹配实体下标，未找到返回 null。 */
  findByName(previousIndex: number | null, targetName: string): number | null;
  /** 返回严格大于 previousIndex 的下一个匹配类名实体下标，未找到返回 null。 */
  findByClassname?(previousIndex: number | null, classname: string): number | null;
  /** 返回严格大于 previousIndex 且位于球内的下一个实体下标，未找到返回 null。 */
  findInSphere(previousIndex: number | null, origin: VScriptVector, radius: number): number | null;
  findByNameWithin?(previousIndex: number | null, targetName: string, origin: VScriptVector, radius: number): number | null;
  findByClassnameWithin?(previousIndex: number | null, classname: string, origin: VScriptVector, radius: number): number | null;
  findByNameNearest?(targetName: string, origin: VScriptVector, maxRadius: number): number | null;
  findByClassnameNearest?(classname: string, origin: VScriptVector, maxRadius: number): number | null;
  getClassname(entityIndex: number): string;
  getName?(entityIndex: number): string;
  getTeam(entityIndex: number): number;
  getHealth(entityIndex: number): number;
  setHealth?(entityIndex: number, health: number): void;
  getOrigin(entityIndex: number): VScriptVector;
  getAngles(entityIndex: number): VScriptVector;
  getMoveParent?(entityIndex: number): number | null;
  getVelocity?(entityIndex: number): VScriptVector;
  keyValueFromString(entityIndex: number, key: string, value: string): void;
  scheduleInput?(
    entityIndex: number | null,
    input: string,
    value: string,
    delaySeconds: number,
    activatorIndex: number | null,
    callerIndex: number | null,
  ): void;
  scheduleInputByName?(
    targetName: string,
    input: string,
    value: string,
    delaySeconds: number,
    activatorIndex: number | null,
    callerIndex: number | null,
  ): void;
  precacheScriptSound?(soundName: string, entityIndex: number): void;
  /** 默认用「下标仍存活」判定；覆盖后可接实体删除状态。 */
  isValid?(entityIndex: number): boolean;
  destroy?(entityIndex: number): void;
  now?(): number;
  chatMessage?(message: string): void;
  /** 返回 1 表示起点到终点无遮挡；缺省实现按无遮挡处理。 */
  traceLine?(start: VScriptVector, end: VScriptVector, ignoreIndex: number | null): number;
  setOrigin?(entityIndex: number, origin: VScriptVector): void;
  setAngles?(entityIndex: number, angles: VScriptVector): void;
  setAbsVelocity?(entityIndex: number, velocity: VScriptVector): void;
  setScriptOverlayMaterial?(entityIndex: number, material: string | null): void;
  /** 注册或清除实体的 VScript Think 回调函数（`AddThinkToEnt` / `thinkfunction`）。 */
  setThinkFunction?(entityIndex: number, funcName: string | null): void;
  log?(message: string, entityIndex: number): void;
}

export interface VScriptRuntime {
  /** 解析并在该实体脚本 scope 中执行顶层语句；重复加载合并顶层绑定，失败时不安装本次顶层定义。 */
  loadScript(entityIndex: number, source: string, options?: { filename?: string }): VScriptResult;
  /** 执行一段 RunScriptCode；scope 不存在时惰性创建空 scope。 */
  runScriptCode(entityIndex: number, code: string, context?: VScriptInvocation): VScriptResult;
  /** 调用 scope 中定义的脚本函数；未找到时返回 runtime 诊断。 */
  callFunction(entityIndex: number, functionName: string, args?: readonly unknown[], context?: VScriptInvocation): VScriptResult;
  /** 销毁实体 scope；返回此前是否存在。 */
  terminateScope(entityIndex: number): boolean;
  hasScope(entityIndex: number): boolean;
  /** 回合重开时仅清空实体 scope，保留跨回合共享根表 ::（Source 引擎语义）。 */
  resetScopes?(): void;
  /** 清空所有实体 scope 与共享根表 ::。 */
  reset(): void;
}
