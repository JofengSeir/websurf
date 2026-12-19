/** VScript 运行时：脚本 scope 生命周期、解析缓存、错误诊断收敛与对外 createVScriptRuntime。 */

import { VScriptHostError, VScriptLimitError, VScriptRuntimeError, VScriptSyntaxError } from './errors.js';
import { createExecState, createRootTable, Evaluator, type ExecState } from './evaluator.js';
import { parseSource, type Program } from './parser.js';
import type {
  VScriptAdapter, VScriptDiagnostic, VScriptDiagnosticKind, VScriptInvocation, VScriptLimits,
  VScriptOptions, VScriptResult, VScriptRuntime,
} from './types.js';
import { isFunction, utf8ByteLength } from './values.js';
import type { VMFrame, VScriptRootTable, VScriptScope, VScriptValue } from './values.js';

export const DEFAULT_VSCRIPT_LIMITS: Readonly<VScriptLimits> = Object.freeze({
  maxSourceBytes: 262144,
  maxCodeLength: 4096,
  maxStepsPerCall: 200000,
  maxCallDepth: 32,
  maxNestingDepth: 64,
  maxTokens: 131072,
  maxArrayLength: 4096,
  maxStringLength: 65536,
  maxTableSlots: 4096,
  maxScopes: 4096,
  maxDiagnostics: 200,
  maxReentrantDepth: 8,
});

function sanitizeLimit(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function resolveLimits(partial?: Partial<VScriptLimits>): VScriptLimits {
  const source: Partial<VScriptLimits> = typeof partial === 'object' && partial !== null ? partial : {};
  const defaults = DEFAULT_VSCRIPT_LIMITS;
  return {
    maxSourceBytes: sanitizeLimit(source.maxSourceBytes, defaults.maxSourceBytes, 1, 16 * 1024 * 1024),
    maxCodeLength: sanitizeLimit(source.maxCodeLength, defaults.maxCodeLength, 1, 1024 * 1024),
    maxStepsPerCall: sanitizeLimit(source.maxStepsPerCall, defaults.maxStepsPerCall, 1, 10_000_000),
    maxCallDepth: sanitizeLimit(source.maxCallDepth, defaults.maxCallDepth, 1, 128),
    maxNestingDepth: sanitizeLimit(source.maxNestingDepth, defaults.maxNestingDepth, 1, 256),
    maxTokens: sanitizeLimit(source.maxTokens, defaults.maxTokens, 1, 2_000_000),
    maxArrayLength: sanitizeLimit(source.maxArrayLength, defaults.maxArrayLength, 1, 1_000_000),
    maxStringLength: sanitizeLimit(source.maxStringLength, defaults.maxStringLength, 1, 4_000_000),
    maxTableSlots: sanitizeLimit(source.maxTableSlots, defaults.maxTableSlots, 1, 1_000_000),
    maxScopes: sanitizeLimit(source.maxScopes, defaults.maxScopes, 1, 1_000_000),
    maxDiagnostics: sanitizeLimit(source.maxDiagnostics, defaults.maxDiagnostics, 0, 10_000),
    maxReentrantDepth: sanitizeLimit(source.maxReentrantDepth, defaults.maxReentrantDepth, 1, 64),
  };
}

function toIndex(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function resolveInvocation(context?: VScriptInvocation): { activatorIndex: number | null; callerIndex: number | null } {
  return {
    activatorIndex: toIndex(context?.activatorIndex),
    callerIndex: toIndex(context?.callerIndex),
  };
}

class VScriptRuntimeImpl implements VScriptRuntime {
  private readonly limits: VScriptLimits;
  private readonly adapter: VScriptAdapter;
  private readonly evaluator: Evaluator;
  private readonly root: VScriptRootTable = createRootTable();
  private readonly scopes = new Map<number, VScriptScope>();
  private readonly parseCache = new Map<string, Program>();
  private activeInvocations = 0;

  constructor(adapter: VScriptAdapter, options?: VScriptOptions) {
    this.adapter = adapter;
    this.limits = resolveLimits(options?.limits);
    const customRng = options?.rng;
    const rng = typeof customRng === 'function' ? () => customRng() : () => Math.random();
    this.evaluator = new Evaluator(adapter, this.limits, rng);
  }

  loadScript(entityIndex: number, source: string, options?: { filename?: string }): VScriptResult {
    return this.guard('loadScript', entityIndex, () => {
      if (typeof source !== 'string') {
        return this.failure('loadScript', entityIndex, 'runtime', 'script source must be a string');
      }
      if (utf8ByteLength(source) > this.limits.maxSourceBytes) {
        return this.failure('loadScript', entityIndex, 'limit',
          `script source exceeds ${this.limits.maxSourceBytes} bytes`);
      }
      const filename = typeof options?.filename === 'string' && options.filename.length > 0
        ? options.filename : null;
      let program: Program;
      try {
        program = this.parseDocument(source, filename);
      } catch (err: unknown) {
        if (err instanceof VScriptSyntaxError) {
          return this.syntaxFailure('loadScript', entityIndex, err, filename);
        }
        throw err;
      }
      if (!this.scopes.has(entityIndex) && this.scopes.size >= this.limits.maxScopes) {
        return this.failure('loadScript', entityIndex, 'limit',
          `script scope limit exceeded (${this.limits.maxScopes})`);
      }
      const scope = this.createScope(entityIndex, filename, this.scopes.get(entityIndex));
      const state = createExecState(
        entityIndex, scope, this.root, this.limits.maxStepsPerCall, filename,
      );
      return this.executeWithState('loadScript', entityIndex, state, () => {
        const value = this.evaluator.runChunk(state, program.body, scope.chunkFrame);
        this.scopes.set(entityIndex, scope);
        return value;
      });
    });
  }

  runScriptCode(entityIndex: number, code: string, context?: VScriptInvocation): VScriptResult {
    return this.guard('runScriptCode', entityIndex, () => {
      if (typeof code !== 'string') {
        return this.failure('runScriptCode', entityIndex, 'runtime', 'RunScriptCode input must be a string');
      }
      if (utf8ByteLength(code) > this.limits.maxCodeLength) {
        return this.failure('runScriptCode', entityIndex, 'limit',
          `RunScriptCode exceeds ${this.limits.maxCodeLength} bytes`);
      }
      let program: Program;
      try {
        program = this.parseDocument(code, null);
      } catch (err: unknown) {
        if (err instanceof VScriptSyntaxError) {
          return this.syntaxFailure('runScriptCode', entityIndex, err, null);
        }
        throw err;
      }
      const contextError = this.checkInvocationContext('runScriptCode', entityIndex, context);
      if (contextError !== null) return contextError;
      const scope = this.ensureScope(entityIndex);
      const resolved = resolveInvocation(context);
      const frame: VMFrame = {
        locals: new Map(),
        parent: null,
        thisValue: this.root,
        context: {
          selfIndex: entityIndex,
          activatorIndex: resolved.activatorIndex,
          callerIndex: resolved.callerIndex,
        },
      };
      const state = createExecState(
        entityIndex, scope, this.root, this.limits.maxStepsPerCall, null,
      );
      return this.executeWithState('runScriptCode', entityIndex, state, () =>
        this.evaluator.runChunk(state, program.body, frame));
    });
  }

  callFunction(
    entityIndex: number,
    functionName: string,
    args?: readonly unknown[],
    context?: VScriptInvocation,
  ): VScriptResult {
    return this.guard('callFunction', entityIndex, () => {
      if (typeof functionName !== 'string' || functionName.length === 0) {
        return this.failure('callFunction', entityIndex, 'runtime',
          'function name must be a non-empty string');
      }
      if (args !== undefined && !Array.isArray(args)) {
        return this.failure('callFunction', entityIndex, 'runtime',
          'function arguments must be an array');
      }
      const contextError = this.checkInvocationContext('callFunction', entityIndex, context);
      if (contextError !== null) return contextError;
      const scope = this.ensureScope(entityIndex);
      const target = scope.slots.get(functionName) ?? this.root.slots.get(functionName);
      if (target === undefined) {
        return this.failure('callFunction', entityIndex, 'runtime',
          `function '${functionName}' is not defined`);
      }
      if (!isFunction(target)) {
        return this.failure('callFunction', entityIndex, 'runtime',
          `the index '${functionName}' is not a function`);
      }
      const resolved = resolveInvocation(context);
      const callerFrame: VMFrame = {
        locals: new Map(),
        parent: null,
        thisValue: this.root,
        context: {
          selfIndex: entityIndex,
          activatorIndex: resolved.activatorIndex,
          callerIndex: resolved.callerIndex,
        },
      };
      const callArgs: VScriptValue[] = [];
      if (args !== undefined) {
        for (const raw of args) callArgs.push(this.evaluator.fromHostValue(raw));
      }
      const state = createExecState(
        entityIndex, scope, this.root, this.limits.maxStepsPerCall, null,
      );
      return this.executeWithState('callFunction', entityIndex, state, () =>
        this.evaluator.callClosure(
          state, target, callArgs, callerFrame, this.root, target.line, target.column,
        ));
    });
  }

  terminateScope(entityIndex: number): boolean {
    return this.scopes.delete(entityIndex);
  }

  hasScope(entityIndex: number): boolean {
    return this.scopes.has(entityIndex);
  }

  resetScopes(): void {
    this.scopes.clear();
  }

  reset(): void {
    this.scopes.clear();
    this.root.slots.clear();
    this.parseCache.clear();
  }

  private createScope(
    entityIndex: number,
    filename: string | null,
    previous?: VScriptScope,
  ): VScriptScope {
    const chunkFrame: VMFrame = {
      locals: new Map(),
      parent: null,
      thisValue: this.root,
      context: { selfIndex: entityIndex, activatorIndex: null, callerIndex: null },
    };
    const slots = previous === undefined
      ? new Map<string, VScriptValue>()
      : new Map<string, VScriptValue>(previous.slots);
    return { entityIndex, slots, chunkFrame, filename };
  }

  /** 显式传入的 activator/caller 必须是宿主认为存活的实体；缺省 isValid 时跳过。 */
  private checkInvocationContext(
    kind: 'runScriptCode' | 'callFunction',
    entityIndex: number,
    context?: VScriptInvocation,
  ): VScriptResult | null {
    const checker = this.adapter.isValid;
    if (typeof checker !== 'function') return null;
    const resolved = resolveInvocation(context);
    for (const [label, index] of [['activator', resolved.activatorIndex], ['caller', resolved.callerIndex]] as const) {
      if (index === null) continue;
      let valid: boolean;
      try {
        valid = checker.call(this.adapter, index) === true;
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        return this.failure(kind, entityIndex, 'host', `adapter isValid failed: ${detail}`);
      }
      if (!valid) {
        return this.failure(kind, entityIndex, 'runtime', `${label} entity index ${index} is not valid`);
      }
    }
    return null;
  }

  private ensureScope(entityIndex: number): VScriptScope {
    const existing = this.scopes.get(entityIndex);
    if (existing !== undefined) return existing;
    if (this.scopes.size >= this.limits.maxScopes) {
      throw new VScriptLimitError(`script scope limit exceeded (${this.limits.maxScopes})`);
    }
    const scope = this.createScope(entityIndex, null);
    this.scopes.set(entityIndex, scope);
    return scope;
  }

  private parseDocument(source: string, filename: string | null): Program {
    const key = `${filename ?? ''}\u0000${source}`;
    const cached = this.parseCache.get(key);
    if (cached !== undefined) return cached;
    const program = parseSource(source, {
      maxTokens: this.limits.maxTokens,
      maxNestingDepth: this.limits.maxNestingDepth,
    });
    if (this.parseCache.size >= 64) {
      const oldest = this.parseCache.keys().next();
      if (!oldest.done) this.parseCache.delete(oldest.value);
    }
    this.parseCache.set(key, program);
    return program;
  }

  private makeDiagnostic(
    kind: VScriptDiagnosticKind,
    message: string,
    entityIndex: number,
    line: number | null,
    column: number | null,
    filename: string | null,
  ): VScriptDiagnostic {
    const diagnostic: {
      kind: VScriptDiagnosticKind;
      message: string;
      entityIndex: number;
      line?: number;
      column?: number;
      filename?: string;
    } = { kind, message, entityIndex };
    if (line !== null) diagnostic.line = line;
    if (column !== null) diagnostic.column = column;
    if (filename !== null) diagnostic.filename = filename;
    return diagnostic;
  }

  private failure(
    kind: VScriptResult['kind'],
    entityIndex: number,
    diagnosticKind: VScriptDiagnosticKind,
    message: string,
    position?: { line: number | null; column: number | null; filename: string | null },
  ): VScriptResult {
    const diagnostic = this.makeDiagnostic(
      diagnosticKind, message, entityIndex,
      position?.line ?? null, position?.column ?? null, position?.filename ?? null,
    );
    return {
      ok: false, kind, entityIndex, value: null, steps: 0, error: diagnostic, diagnostics: [diagnostic],
    };
  }

  private syntaxFailure(
    kind: 'loadScript' | 'runScriptCode' | 'callFunction',
    entityIndex: number,
    error: VScriptSyntaxError,
    filename: string | null,
  ): VScriptResult {
    return this.failure(kind, entityIndex, 'syntax', error.message, {
      line: error.line, column: error.column, filename,
    });
  }

  private toDiagnostic(err: unknown, entityIndex: number, state: ExecState | null): VScriptDiagnostic {
    const filename = state?.filename ?? null;
    if (err instanceof VScriptSyntaxError) {
      return this.makeDiagnostic('syntax', err.message, entityIndex, err.line, err.column, filename);
    }
    if (err instanceof VScriptLimitError) {
      return this.makeDiagnostic('limit', err.message, entityIndex, err.line, err.column, filename);
    }
    if (err instanceof VScriptHostError) {
      return this.makeDiagnostic('host', err.message, entityIndex, err.line, err.column, filename);
    }
    if (err instanceof VScriptRuntimeError) {
      return this.makeDiagnostic('runtime', err.message, entityIndex, err.line, err.column, filename);
    }
    const message = err instanceof Error ? err.message : String(err);
    return this.makeDiagnostic(
      'runtime', `internal script error: ${message}`, entityIndex, null, null, filename,
    );
  }

  private executeWithState(
    kind: VScriptResult['kind'],
    entityIndex: number,
    state: ExecState,
    work: () => VScriptValue,
  ): VScriptResult {
    try {
      const value = work();
      return {
        ok: true, kind, entityIndex, value, steps: state.budget.steps,
        error: null, diagnostics: state.diagnostics.slice(),
      };
    } catch (err: unknown) {
      const diagnostic = this.toDiagnostic(err, entityIndex, state);
      state.diagnostics.push(diagnostic);
      return {
        ok: false, kind, entityIndex, value: null, steps: state.budget.steps,
        error: diagnostic, diagnostics: state.diagnostics.slice(),
      };
    }
  }

  private guard(
    kind: VScriptResult['kind'],
    entityIndex: number,
    run: () => VScriptResult,
  ): VScriptResult {
    if (typeof entityIndex !== 'number' || !Number.isInteger(entityIndex) || entityIndex < 0) {
      const diagnostic = this.makeDiagnostic(
        'runtime', `invalid entity index '${String(entityIndex)}'`, -1, null, null, null,
      );
      return {
        ok: false, kind, entityIndex: null, value: null, steps: 0,
        error: diagnostic, diagnostics: [diagnostic],
      };
    }
    if (this.activeInvocations >= this.limits.maxReentrantDepth) {
      return this.failure(kind, entityIndex, 'limit',
        `reentrant script invocation limit exceeded (${this.limits.maxReentrantDepth})`);
    }
    this.activeInvocations++;
    try {
      return run();
    } catch (err: unknown) {
      const diagnostic = this.toDiagnostic(err, entityIndex, null);
      return {
        ok: false, kind, entityIndex, value: null, steps: 0,
        error: diagnostic, diagnostics: [diagnostic],
      };
    } finally {
      this.activeInvocations--;
    }
  }
}

/** 创建绑定到宿主 adapter 的独立 VScript 运行时；每个运行时拥有自己的 scope 表与共享根表。 */
export function createVScriptRuntime(adapter: VScriptAdapter, options?: VScriptOptions): VScriptRuntime {
  return new VScriptRuntimeImpl(adapter, options);
}
