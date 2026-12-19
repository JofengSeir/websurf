/** VScript Squirrel 子集解释器公开入口；宿主通过 adapter 注入实体查询与副作用。 */

export { createVScriptRuntime, DEFAULT_VSCRIPT_LIMITS } from './runtime.js';
export { parseSource } from './parser.js';
export type { Expr, Program, Stmt } from './parser.js';
export { VScriptHostError, VScriptLimitError, VScriptRuntimeError, VScriptSyntaxError } from './errors.js';
export type {
  VScriptAdapter, VScriptDiagnostic, VScriptDiagnosticKind, VScriptInvocation, VScriptLimits,
  VScriptOptions, VScriptResult, VScriptRuntime,
} from './types.js';
export type { VScriptValue, VScriptVector } from './values.js';
