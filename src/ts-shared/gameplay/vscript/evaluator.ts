/** VScript 求值核心：AST 执行、动态 self/activator/caller、内置函数与宿主 adapter 调用。 */

import { VScriptHostError, VScriptLimitError, VScriptRuntimeError } from './errors.js';
import type { Expr, Stmt } from './parser.js';
import type { VScriptAdapter, VScriptDiagnostic, VScriptLimits } from './types.js';
import {
  cloneVector, formatNumber, isArray, isBuiltin, isEntity, isFunction, isTableLike, isTruthy,
  isVector, makeArray, makeEntityHandle, makeTable, makeVector, valueEquals, valueToString,
} from './values.js';
import type {
  VMFrame, VScriptArray, VScriptEntityHandle, VScriptFunction, VScriptRootTable, VScriptScope,
  VScriptTable, VScriptValue, VScriptVector,
} from './values.js';

export interface ExecBudget {
  steps: number;
  readonly maxSteps: number;
}

export interface ExecState {
  readonly budget: ExecBudget;
  readonly diagnostics: VScriptDiagnostic[];
  readonly entityIndex: number;
  readonly scope: VScriptScope;
  readonly root: VScriptRootTable;
  filename: string | null;
  depth: number;
}

export function createExecState(
  entityIndex: number,
  scope: VScriptScope,
  root: VScriptRootTable,
  maxSteps: number,
  filename: string | null,
): ExecState {
  return {
    budget: { steps: 0, maxSteps },
    diagnostics: [],
    entityIndex,
    scope,
    root,
    filename,
    depth: 0,
  };
}

export function createRootTable(): VScriptRootTable {
  return { __vscript: 'root', slots: new Map() };
}

const GLOBAL_BUILTINS = new Set([
  'Vector', 'abs', 'sqrt', 'acos', 'sin', 'cos', 'tan', 'asin', 'atan', 'atan2',
  'floor', 'ceil', 'round', 'pow', 'log', 'exp', 'min', 'max', 'RandomInt', 'RandomFloat',
  'tostring', 'print', 'TraceLine', 'EntFire', 'EntFireByHandle', 'Time', 'getroottable',
  'ScriptPrintMessageChatAll', 'AddThinkToEnt',
]);

class ReturnSignal {
  constructor(readonly value: VScriptValue) {}
}

class BreakSignal {
  constructor(readonly line: number, readonly column: number) {}
}

class ContinueSignal {
  constructor(readonly line: number, readonly column: number) {}
}

type CallExpr = Extract<Expr, { kind: 'call' }>;

interface LValue {
  read(): VScriptValue;
  write(value: VScriptValue): void;
}

function typeName(value: VScriptValue): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string': return 'string';
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'object': break;
  }
  if (isVector(value)) return 'Vector';
  if (isArray(value)) return 'array';
  if (isTableLike(value)) return 'table';
  if (isEntity(value)) return 'entity';
  if (isBuiltin(value)) return 'function';
  if (isFunction(value)) return 'function';
  return 'object';
}

function typeOfName(value: VScriptValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'float';
  if (typeof value === 'string') return 'string';
  if (isVector(value)) return 'vector';
  if (isArray(value)) return 'array';
  if (isTableLike(value)) return 'table';
  if (isEntity(value)) return 'instance';
  return 'function';
}

function handleOrNull(index: number | null): VScriptEntityHandle | null {
  return index === null ? null : makeEntityHandle(index);
}

export class Evaluator {
  private readonly adapter: VScriptAdapter;
  private readonly limits: VScriptLimits;
  private readonly rng: () => number;

  constructor(adapter: VScriptAdapter, limits: VScriptLimits, rng: () => number) {
    this.adapter = adapter;
    this.limits = limits;
    this.rng = rng;
  }

  // ---- 宿主值转换与公共入口 ----

  /** callFunction 的宿主实参转成脚本值；数组/对象递归深度上限 8。 */
  fromHostValue(raw: unknown, depth = 0): VScriptValue {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'boolean' || typeof raw === 'string') return raw;
    if (typeof raw === 'number') return raw;
    if (typeof raw !== 'object' || depth >= 8) return null;
    if (Array.isArray(raw)) {
      return makeArray(raw.slice(0, this.limits.maxArrayLength).map((item) => this.fromHostValue(item, depth + 1)));
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.x === 'number' && typeof record.y === 'number' && typeof record.z === 'number') {
      return makeVector(record.x, record.y, record.z);
    }
    const table = makeTable();
    for (const key of Object.keys(record).slice(0, this.limits.maxTableSlots)) {
      table.slots.set(key, this.fromHostValue(record[key], depth + 1));
    }
    return table;
  }

  runChunk(state: ExecState, body: readonly Stmt[], frame: VMFrame): VScriptValue {
    try {
      this.execStatements(state, frame, body);
      return null;
    } catch (signal) {
      return this.unwrapSignal(signal);
    }
  }

  callClosure(
    state: ExecState,
    closure: VScriptFunction,
    args: readonly VScriptValue[],
    callerFrame: VMFrame,
    thisValue: VScriptValue,
    line: number,
    column: number,
  ): VScriptValue {
    this.step(state);
    if (state.depth >= this.limits.maxCallDepth) {
      throw new VScriptLimitError(`maximum call depth exceeded (${this.limits.maxCallDepth})`)
        .attachLocation(line, column);
    }
    const frame: VMFrame = {
      locals: new Map(),
      parent: closure.closureFrame,
      thisValue,
      context: callerFrame.context,
    };
    for (let i = 0; i < closure.params.length; i++) {
      const param = closure.params[i]!;
      frame.locals.set(param, i < args.length ? args[i]! : null);
    }
    state.depth++;
    const previousFilename = state.filename;
    if (closure.filename !== null) state.filename = closure.filename;
    try {
      this.execStatements(state, frame, closure.body);
    } catch (signal) {
      if (signal instanceof ReturnSignal) {
        state.depth--;
        state.filename = previousFilename;
        return signal.value;
      }
      if (signal instanceof BreakSignal) {
        state.depth--;
        state.filename = previousFilename;
        throw new VScriptRuntimeError('break outside of a loop', signal.line, signal.column);
      }
      if (signal instanceof ContinueSignal) {
        state.depth--;
        state.filename = previousFilename;
        throw new VScriptRuntimeError('continue outside of a loop', signal.line, signal.column);
      }
      // 错误向上抛出时保留闭包文件名，供运行时收敛诊断使用。
      throw signal;
    }
    state.depth--;
    state.filename = previousFilename;
    return null;
  }

  private unwrapSignal(signal: unknown): VScriptValue {
    if (signal instanceof ReturnSignal) return signal.value;
    if (signal instanceof BreakSignal) {
      throw new VScriptRuntimeError('break outside of a loop', signal.line, signal.column);
    }
    if (signal instanceof ContinueSignal) {
      throw new VScriptRuntimeError('continue outside of a loop', signal.line, signal.column);
    }
    throw signal;
  }

  private step(state: ExecState): void {
    if (state.budget.steps >= state.budget.maxSteps) {
      throw new VScriptLimitError(`execution step limit exceeded (${state.budget.maxSteps})`);
    }
    state.budget.steps++;
  }

  private error(where: { line: number; column: number }, message: string): VScriptRuntimeError {
    return new VScriptRuntimeError(message, where.line, where.column);
  }

  private hostError(where: { line: number; column: number }, message: string): VScriptHostError {
    return new VScriptHostError(message).attachLocation(where.line, where.column);
  }

  private hostCall<T>(where: { line: number; column: number }, label: string, fn: () => T): T {
    try {
      return fn();
    } catch (err: unknown) {
      if (err instanceof VScriptRuntimeError) {
        throw err.attachLocation(where.line, where.column);
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw this.hostError(where, `${label} failed: ${detail}`);
    }
  }

  private setMapSlot(
    slots: Map<string, VScriptValue>,
    key: string,
    value: VScriptValue,
  ): void {
    if (!slots.has(key) && slots.size >= this.limits.maxTableSlots) {
      throw new VScriptLimitError(`table slot limit exceeded (${this.limits.maxTableSlots})`);
    }
    slots.set(key, value);
  }

  private guardString(where: { line: number; column: number }, text: string): string {
    if (text.length > this.limits.maxStringLength) {
      throw this.stringLimitError().attachLocation(where.line, where.column);
    }
    return text;
  }

  private stringLimitError(): VScriptLimitError {
    return new VScriptLimitError(`string length limit exceeded (${this.limits.maxStringLength})`);
  }

  /** 在剩余预算内字符串化；超限统一报告运行时的 maxStringLength。 */
  private stringifyValue(value: VScriptValue, budget: number = this.limits.maxStringLength): string {
    try {
      return valueToString(value, undefined, budget);
    } catch (err: unknown) {
      if (err instanceof VScriptLimitError) throw this.stringLimitError();
      throw err;
    }
  }

  private tableKey(where: { line: number; column: number }, value: VScriptValue): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return formatNumber(value);
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (value === null) return 'null';
    throw this.error(where, `invalid table key of type ${typeName(value)}`);
  }

  private makeFunction(
    state: ExecState,
    frame: VMFrame,
    name: string | null,
    params: readonly string[],
    body: Stmt[],
    line: number,
    column: number,
  ): VScriptFunction {
    return {
      __vscript: 'function',
      name: name ?? '<anonymous>',
      params,
      body,
      closureFrame: frame,
      filename: state.filename,
      line,
      column,
    };
  }

  // ---- 语句执行 ----

  private execStatements(state: ExecState, frame: VMFrame, body: readonly Stmt[]): void {
    for (const stmt of body) this.execStmt(state, frame, stmt);
  }

  private execStmt(state: ExecState, frame: VMFrame, stmt: Stmt): void {
    switch (stmt.kind) {
      case 'block':
        this.execStatements(state, frame, stmt.body);
        return;
      case 'empty':
        return;
      case 'expr':
        this.evalExpr(state, frame, stmt.expression);
        return;
      case 'local':
        for (const decl of stmt.declarations) {
          if (decl.constant && !decl.init) throw this.error(stmt, 'const requires an initializer');
          if (frame.constants?.has(decl.name)) throw this.error(stmt, 'cannot redeclare a constant');
          const value = decl.init === null ? null : this.evalExpr(state, frame, decl.init);
          frame.locals.set(decl.name, value);
          if (decl.constant) (frame.constants ??= new Set()).add(decl.name);
        }
        return;
      case 'function': {
        this.step(state);
        const closure = this.makeFunction(state, frame, stmt.name, stmt.params, stmt.body, stmt.line, stmt.column);
        if (frame.parent === null) {
          this.setMapSlot(state.scope.slots, stmt.name, closure);
        } else {
          frame.locals.set(stmt.name, closure);
        }
        return;
      }
      case 'if':
        this.step(state);
        if (isTruthy(this.evalExpr(state, frame, stmt.test))) {
          this.execStmt(state, frame, stmt.consequent);
        } else if (stmt.alternate !== null) {
          this.execStmt(state, frame, stmt.alternate);
        }
        return;
      case 'while':
        for (;;) {
          this.step(state);
          if (!isTruthy(this.evalExpr(state, frame, stmt.test))) break;
          try {
            this.execStmt(state, frame, stmt.body);
          } catch (signal: unknown) {
            if (signal instanceof BreakSignal) break;
            if (signal instanceof ContinueSignal) continue;
            throw signal;
          }
        }
        return;
      case 'doWhile':
        for (;;) {
          this.step(state);
          try {
            this.execStmt(state, frame, stmt.body);
          } catch (signal: unknown) {
            if (signal instanceof BreakSignal) break;
            if (!(signal instanceof ContinueSignal)) throw signal;
          }
          if (!isTruthy(this.evalExpr(state, frame, stmt.test))) break;
        }
        return;
      case 'for': {
        const loopFrame: VMFrame = {
          locals: new Map(),
          parent: frame,
          thisValue: frame.thisValue,
          context: frame.context,
        };
        if (stmt.init !== null) this.execStmt(state, loopFrame, stmt.init);
        for (;;) {
          this.step(state);
          if (stmt.test !== null && !isTruthy(this.evalExpr(state, loopFrame, stmt.test))) break;
          try {
            this.execStmt(state, loopFrame, stmt.body);
          } catch (signal: unknown) {
            if (signal instanceof BreakSignal) break;
            if (!(signal instanceof ContinueSignal)) throw signal;
          }
          if (stmt.update !== null) this.evalExpr(state, loopFrame, stmt.update);
        }
        return;
      }
      case 'foreach': {
        const iterable = this.evalExpr(state, frame, stmt.iterable);
        const entries: [VScriptValue, VScriptValue][] = [];
        if (isArray(iterable)) {
          for (let i = 0; i < iterable.items.length; i++) entries.push([i, iterable.items[i]!]);
        } else if (isTableLike(iterable)) {
          for (const [key, value] of iterable.slots) entries.push([key, value]);
        } else if (typeof iterable === 'string') {
          for (let i = 0; i < iterable.length; i++) entries.push([i, iterable.charAt(i)]);
        } else {
          throw this.error(stmt, `cannot iterate over ${typeName(iterable)}`);
        }
        for (const [key, value] of entries) {
          this.step(state);
          const loopFrame: VMFrame = {
            locals: new Map(),
            parent: frame,
            thisValue: frame.thisValue,
            context: frame.context,
          };
          if (stmt.indexName !== null) loopFrame.locals.set(stmt.indexName, key);
          loopFrame.locals.set(stmt.valueName, value);
          try {
            this.execStmt(state, loopFrame, stmt.body);
          } catch (signal: unknown) {
            if (signal instanceof BreakSignal) break;
            if (signal instanceof ContinueSignal) continue;
            throw signal;
          }
        }
        return;
      }
      case 'return':
        throw new ReturnSignal(stmt.value === null ? null : this.evalExpr(state, frame, stmt.value));
      case 'break':
        throw new BreakSignal(stmt.line, stmt.column);
      case 'continue':
        throw new ContinueSignal(stmt.line, stmt.column);
      default:
        throw new VScriptRuntimeError(`unsupported statement kind '${(stmt as { kind: string }).kind}'`);
    }
  }

  // ---- 表达式求值 ----

  private evalExpr(state: ExecState, frame: VMFrame, expr: Expr): VScriptValue {
    this.step(state);
    try {
      return this.evalExprInner(state, frame, expr);
    } catch (err: unknown) {
      if (err instanceof VScriptRuntimeError) throw err.attachLocation(expr.line, expr.column);
      throw err;
    }
  }

  private evalExprInner(state: ExecState, frame: VMFrame, expr: Expr): VScriptValue {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'identifier':
        return this.lookupIdentifier(state, frame, expr.name, expr);
      case 'root':
        return state.root;
      case 'this':
        return frame.thisValue;
      case 'array': {
        if (expr.elements.length > this.limits.maxArrayLength) {
          throw new VScriptLimitError(`array length limit exceeded (${this.limits.maxArrayLength})`)
            .attachLocation(expr.line, expr.column);
        }
        const items = expr.elements.map((element) => this.evalExpr(state, frame, element));
        return makeArray(items);
      }
      case 'table': {
        const table = makeTable();
        for (const entry of expr.entries) {
          const key = entry.computed
            ? this.tableKey(expr, this.evalExpr(state, frame, entry.key))
            : entry.key;
          const value = this.evalExpr(state, frame, entry.value);
          this.setMapSlot(table.slots, key, value);
        }
        return table;
      }
      case 'function':
        return this.makeFunction(state, frame, expr.name, expr.params, expr.body, expr.line, expr.column);
      case 'unary': {
        const value = this.evalExpr(state, frame, expr.argument);
        switch (expr.op) {
          case '!': return !isTruthy(value);
          case 'typeof': return typeOfName(value);
          case '-': {
            if (typeof value === 'number') return -value;
            if (isVector(value)) return makeVector(-value.x, -value.y, -value.z);
            throw this.error(expr, `operator '-' cannot be applied to ${typeName(value)}`);
          }
          case '+': {
            if (typeof value === 'number') return value;
            throw this.error(expr, `operator '+' cannot be applied to ${typeName(value)}`);
          }
          case '~': {
            if (typeof value === 'number') return ~value;
            throw this.error(expr, `operator '~' cannot be applied to ${typeName(value)}`);
          }
          default:
            throw this.error(expr, `unsupported unary operator '${expr.op}'`);
        }
      }
      case 'update': {
        const target = this.resolveLValue(state, frame, expr.target, false, expr);
        const previous = target.read();
        if (typeof previous !== 'number') {
          throw this.error(expr, `operator '${expr.op}' requires a number`);
        }
        const next = expr.op === '++' ? previous + 1 : previous - 1;
        target.write(next);
        return expr.prefix ? next : previous;
      }
      case 'binary': {
        const left = this.evalExpr(state, frame, expr.left);
        const right = this.evalExpr(state, frame, expr.right);
        return this.applyBinary(expr, expr.op, left, right);
      }
      case 'logical': {
        const left = this.evalExpr(state, frame, expr.left);
        if (expr.op === '&&') {
          if (!isTruthy(left)) return false;
          return isTruthy(this.evalExpr(state, frame, expr.right));
        }
        if (isTruthy(left)) return true;
        return isTruthy(this.evalExpr(state, frame, expr.right));
      }
      case 'conditional':
        return isTruthy(this.evalExpr(state, frame, expr.test))
          ? this.evalExpr(state, frame, expr.consequent)
          : this.evalExpr(state, frame, expr.alternate);
      case 'assign':
        return this.evalAssign(state, frame, expr);
      case 'member':
        return this.evalMemberGet(state, frame, expr);
      case 'index': {
        const object = this.evalExpr(state, frame, expr.object);
        const index = this.evalExpr(state, frame, expr.index);
        return this.readIndex(expr, object, index);
      }
      case 'call':
        return this.evalCall(state, frame, expr);
      default:
        throw new VScriptRuntimeError(`unsupported expression kind '${(expr as { kind: string }).kind}'`);
    }
  }

  private lookupIdentifier(
    state: ExecState,
    frame: VMFrame,
    name: string,
    where: { line: number; column: number },
  ): VScriptValue {
    if (name === 'self') return makeEntityHandle(state.entityIndex);
    if (name === 'activator') return handleOrNull(frame.context.activatorIndex);
    if (name === 'caller') return handleOrNull(frame.context.callerIndex);
    for (let current: VMFrame | null = frame; current !== null; current = current.parent) {
      const local = current.locals.get(name);
      if (local !== undefined) return local;
    }
    const scoped = state.scope.slots.get(name);
    if (scoped !== undefined) return scoped;
    const rooted = state.root.slots.get(name);
    if (rooted !== undefined) return rooted;
    if (name === 'Entities' || GLOBAL_BUILTINS.has(name)) {
      return { __vscript: 'builtin', name };
    }
    throw this.error(where, `the index '${name}' does not exist`);
  }

  private resolveLValue(
    state: ExecState,
    frame: VMFrame,
    target: Expr,
    newSlot: boolean,
    where: { line: number; column: number },
  ): LValue {
    if (target.kind === 'identifier') {
      const name = target.name;
      if (name === 'self' || name === 'activator' || name === 'caller') {
        throw this.error(target, `cannot assign to '${name}'`);
      }
      if (newSlot) {
        return {
          read: () => {
            const value = state.scope.slots.get(name);
            if (value === undefined) throw this.error(target, `the index '${name}' does not exist`);
            return value;
          },
          write: (value) => this.setMapSlot(state.scope.slots, name, value),
        };
      }
      for (let current: VMFrame | null = frame; current !== null; current = current.parent) {
        const map = current.locals;
        if (map.has(name)) {
          if (current.constants?.has(name)) throw this.error(target, 'cannot assign to a constant');
          return {
            read: () => {
              const value = map.get(name);
              if (value === undefined) throw this.error(target, `the index '${name}' does not exist`);
              return value;
            },
            write: (value) => { map.set(name, value); },
          };
        }
      }
      for (const map of [state.scope.slots, state.root.slots]) {
        if (map.has(name)) {
          return {
            read: () => {
              const value = map.get(name);
              if (value === undefined) throw this.error(target, `the index '${name}' does not exist`);
              return value;
            },
            write: (value) => this.setMapSlot(map, name, value),
          };
        }
      }
      throw this.error(target, `the index '${name}' does not exist`);
    }
    if (target.kind === 'member') {
      const object = this.evalExpr(state, frame, target.object);
      const property = target.property;
      if (isTableLike(object)) {
        const map = object.slots;
        return {
          read: () => {
            const value = map.get(property);
            if (value === undefined) throw this.error(target, `the index '${property}' does not exist`);
            return value;
          },
          write: (value) => this.setMapSlot(map, property, value),
        };
      }
      if (isVector(object)) {
        if (property !== 'x' && property !== 'y' && property !== 'z') {
          throw this.error(target, `the index '${property}' does not exist`);
        }
        return {
          read: () => object[property],
          write: (value) => {
            if (typeof value !== 'number') {
              throw this.error(target, `Vector.${property} requires a number`);
            }
            object[property] = value;
          },
        };
      }
      throw this.error(target, `cannot assign property '${property}' on ${typeName(object)}`);
    }
    if (target.kind === 'index') {
      const object = this.evalExpr(state, frame, target.object);
      const index = this.evalExpr(state, frame, target.index);
      if (isArray(object)) {
        if (typeof index !== 'number' || !Number.isInteger(index)) {
          throw this.error(target, 'array index must be an integer');
        }
        if (index < 0 || index >= object.items.length) {
          throw this.error(target, `array index out of range (${formatNumber(index)})`);
        }
        return {
          read: () => object.items[index]!,
          write: (value) => { object.items[index] = value; },
        };
      }
      if (isTableLike(object)) {
        const key = this.tableKey(target, index);
        const map = object.slots;
        return {
          read: () => {
            const value = map.get(key);
            if (value === undefined) throw this.error(target, `the index '${key}' does not exist`);
            return value;
          },
          write: (value) => this.setMapSlot(map, key, value),
        };
      }
      throw this.error(target, `cannot assign an index on ${typeName(object)}`);
    }
    throw this.error(where, 'invalid assignment target');
  }

  private evalAssign(
    state: ExecState,
    frame: VMFrame,
    expr: Extract<Expr, { kind: 'assign' }>,
  ): VScriptValue {
    const target = this.resolveLValue(state, frame, expr.target, expr.op === '<-', expr);
    if (expr.op === '=' || expr.op === '<-') {
      const value = this.evalExpr(state, frame, expr.value);
      target.write(value);
      return value;
    }
    const left = target.read();
    const right = this.evalExpr(state, frame, expr.value);
    const operator = expr.op.slice(0, -1);
    const value = this.applyBinary(expr, operator, left, right);
    target.write(value);
    return value;
  }

  private applyBinary(
    where: { line: number; column: number },
    op: string,
    left: VScriptValue,
    right: VScriptValue,
  ): VScriptValue {
    switch (op) {
      case '+': {
        if (typeof left === 'number' && typeof right === 'number') return left + right;
        if (isVector(left) && isVector(right)) {
          return makeVector(left.x + right.x, left.y + right.y, left.z + right.z);
        }
        if (typeof left === 'string' || typeof right === 'string') {
          const leftText = this.stringifyValue(left);
          const rightText = this.stringifyValue(right, this.limits.maxStringLength - leftText.length);
          return this.guardString(where, leftText + rightText);
        }
        throw this.error(where, `operator '+' cannot combine ${typeName(left)} and ${typeName(right)}`);
      }
      case '-': {
        if (typeof left === 'number' && typeof right === 'number') return left - right;
        if (isVector(left) && isVector(right)) {
          return makeVector(left.x - right.x, left.y - right.y, left.z - right.z);
        }
        throw this.error(where, `operator '-' cannot combine ${typeName(left)} and ${typeName(right)}`);
      }
      case '*': {
        if (typeof left === 'number' && typeof right === 'number') return left * right;
        if (isVector(left) && typeof right === 'number') {
          return makeVector(left.x * right, left.y * right, left.z * right);
        }
        if (typeof left === 'number' && isVector(right)) {
          return makeVector(left * right.x, left * right.y, left * right.z);
        }
        throw this.error(where, `operator '*' cannot combine ${typeName(left)} and ${typeName(right)}`);
      }
      case '/': {
        if (typeof left === 'number' && typeof right === 'number') return left / right;
        if (isVector(left) && typeof right === 'number') {
          return makeVector(left.x / right, left.y / right, left.z / right);
        }
        throw this.error(where, `operator '/' cannot combine ${typeName(left)} and ${typeName(right)}`);
      }
      case '%':
        if (typeof left === 'number' && typeof right === 'number') return left % right;
        throw this.error(where, `operator '%' requires two numbers`);
      case '&':
      case '|':
      case '^':
      case '<<':
      case '>>':
      case '>>>': {
        if (typeof left !== 'number' || typeof right !== 'number') {
          throw this.error(where, `operator '${op}' requires two numbers`);
        }
        switch (op) {
          case '&': return left & right;
          case '|': return left | right;
          case '^': return left ^ right;
          case '<<': return left << right;
          case '>>': return left >> right;
          default: return left >>> right;
        }
      }
      case '==': return valueEquals(left, right);
      case '!=': return !valueEquals(left, right);
      case '<':
      case '<=':
      case '>':
      case '>=': {
        if (typeof left === 'number' && typeof right === 'number') {
          if (op === '<') return left < right;
          if (op === '<=') return left <= right;
          if (op === '>') return left > right;
          return left >= right;
        }
        if (typeof left === 'string' && typeof right === 'string') {
          if (op === '<') return left < right;
          if (op === '<=') return left <= right;
          if (op === '>') return left > right;
          return left >= right;
        }
        throw this.error(where, `operator '${op}' requires two numbers or two strings`);
      }
      default:
        throw this.error(where, `unsupported binary operator '${op}'`);
    }
  }

  private evalMemberGet(
    state: ExecState,
    frame: VMFrame,
    expr: Extract<Expr, { kind: 'member' }>,
  ): VScriptValue {
    const object = this.evalExpr(state, frame, expr.object);
    const property = expr.property;
    if (isVector(object)) {
      if (property === 'x' || property === 'y' || property === 'z') return object[property];
      throw this.error(expr, `the index '${property}' does not exist`);
    }
    if (isTableLike(object)) {
      const value = object.slots.get(property);
      if (value !== undefined) return value;
      throw this.error(expr, `the index '${property}' does not exist`);
    }
    throw this.error(expr, `the index '${property}' does not exist on ${typeName(object)}`);
  }

  private readIndex(
    where: { line: number; column: number },
    object: VScriptValue,
    index: VScriptValue,
  ): VScriptValue {
    if (isArray(object)) {
      if (typeof index !== 'number' || !Number.isInteger(index)) {
        throw this.error(where, 'array index must be an integer');
      }
      if (index < 0 || index >= object.items.length) {
        throw this.error(where, `array index out of range (${formatNumber(index)})`);
      }
      return object.items[index]!;
    }
    if (isTableLike(object)) {
      const key = this.tableKey(where, index);
      const value = object.slots.get(key);
      if (value !== undefined) return value;
      throw this.error(where, `the index '${key}' does not exist`);
    }
    if (typeof object === 'string') {
      if (typeof index !== 'number' || !Number.isInteger(index)) {
        throw this.error(where, 'string index must be an integer');
      }
      if (index < 0 || index >= object.length) {
        throw this.error(where, `string index out of range (${formatNumber(index)})`);
      }
      return object.charAt(index);
    }
    throw this.error(where, `cannot index ${typeName(object)}`);
  }

  // ---- 调用与成员方法 ----

  private evalArgs(state: ExecState, frame: VMFrame, args: readonly Expr[]): VScriptValue[] {
    return args.map((arg) => this.evalExpr(state, frame, arg));
  }

  private evalCall(state: ExecState, frame: VMFrame, expr: CallExpr): VScriptValue {
    const callee = expr.callee;
    if (callee.kind === 'member') {
      const object = this.evalExpr(state, frame, callee.object);
      const args = this.evalArgs(state, frame, expr.args);
      return this.callMember(state, frame, object, callee.property, args, expr);
    }
    if (callee.kind === 'identifier') {
      const value = this.lookupIdentifier(state, frame, callee.name, callee);
      const args = this.evalArgs(state, frame, expr.args);
      return this.invokeValue(state, frame, value, args, null, expr);
    }
    const value = this.evalExpr(state, frame, callee);
    const args = this.evalArgs(state, frame, expr.args);
    return this.invokeValue(state, frame, value, args, null, expr);
  }

  private invokeValue(
    state: ExecState,
    frame: VMFrame,
    callee: VScriptValue,
    args: VScriptValue[],
    thisValue: VScriptValue | null,
    expr: CallExpr,
  ): VScriptValue {
    if (isFunction(callee)) {
      return this.callClosure(
        state, callee, args, frame, thisValue ?? frame.thisValue, expr.line, expr.column,
      );
    }
    if (isBuiltin(callee)) {
      return this.callBuiltin(state, callee.name, args, expr);
    }
    throw this.error(expr, `attempt to call a ${typeName(callee)} value`);
  }

  private callMember(
    state: ExecState,
    frame: VMFrame,
    object: VScriptValue,
    name: string,
    args: VScriptValue[],
    expr: CallExpr,
  ): VScriptValue {
    if (isEntity(object)) return this.callEntityMethod(object, name, args, expr);
    if (isTableLike(object)) {
      const own = object.slots.get(name);
      if (own !== undefined) return this.invokeValue(state, frame, own, args, object, expr);
      return this.callTableMethod(object, name, args, expr);
    }
    if (isArray(object)) return this.callArrayMethod(object, name, args, expr);
    if (typeof object === 'string') return this.callStringMethod(expr, object, name, args);
    if (isVector(object)) {
      if (name === 'tostring') {
        this.expectArgCount(args, name, 0, 0, expr);
        return this.stringifyValue(object);
      }
      throw this.error(expr, `Vector method '${name}' is not supported`);
    }
    if (typeof object === 'number' || typeof object === 'boolean' || object === null) {
      return this.callPrimitiveMethod(expr, object, name, args);
    }
    if (isBuiltin(object)) {
      if (object.name === 'Entities') return this.callEntitiesMethod(state, name, args, expr);
      throw this.error(expr, `builtin '${object.name}' has no method '${name}'`);
    }
    throw this.error(expr, `the index '${name}' does not exist on ${typeName(object)}`);
  }

  private expectArgCount(
    args: readonly VScriptValue[],
    name: string,
    min: number,
    max: number,
    where: { line: number; column: number },
  ): void {
    if (args.length < min || args.length > max) {
      const expected = min === max ? String(min) : `${min}..${max}`;
      throw this.error(where, `${name} expects ${expected} argument(s), got ${args.length}`);
    }
  }

  private callTableMethod(
    table: VScriptTable | VScriptRootTable,
    name: string,
    args: VScriptValue[],
    expr: CallExpr,
  ): VScriptValue {
    const slots = table.slots;
    switch (name) {
      case 'len':
        this.expectArgCount(args, 'table.len', 0, 0, expr);
        return slots.size;
      case 'rawget': {
        this.expectArgCount(args, 'table.rawget', 1, 1, expr);
        const key = this.tableKey(expr, args[0]!);
        return slots.get(key) ?? null;
      }
      case 'rawset': {
        this.expectArgCount(args, 'table.rawset', 2, 2, expr);
        const key = this.tableKey(expr, args[0]!);
        this.setMapSlot(slots, key, args[1]!);
        return table;
      }
      case 'rawdelete': {
        this.expectArgCount(args, 'table.rawdelete', 1, 1, expr);
        return slots.delete(this.tableKey(expr, args[0]!));
      }
      case 'rawin': {
        this.expectArgCount(args, 'table.rawin', 1, 1, expr);
        return slots.has(this.tableKey(expr, args[0]!));
      }
      case 'clear':
        this.expectArgCount(args, 'table.clear', 0, 0, expr);
        slots.clear();
        return null;
      default:
        throw this.error(expr, `the index '${name}' does not exist`);
    }
  }

  private callArrayMethod(
    array: VScriptArray,
    name: string,
    args: VScriptValue[],
    expr: CallExpr,
  ): VScriptValue {
    const items = array.items;
    switch (name) {
      case 'len':
        this.expectArgCount(args, 'array.len', 0, 0, expr);
        return items.length;
      case 'push':
        if (args.length < 1) this.expectArgCount(args, 'array.push', 1, 1, expr);
        for (const item of args) {
          if (items.length >= this.limits.maxArrayLength) {
            throw new VScriptLimitError(`array length limit exceeded (${this.limits.maxArrayLength})`)
              .attachLocation(expr.line, expr.column);
          }
          items.push(item);
        }
        return array;
      case 'pop':
        this.expectArgCount(args, 'array.pop', 0, 0, expr);
        if (items.length === 0) throw this.error(expr, 'cannot pop from an empty array');
        return items.pop()!;
      case 'top':
        this.expectArgCount(args, 'array.top', 0, 0, expr);
        return items.length === 0 ? null : items[items.length - 1]!;
      case 'clear':
        this.expectArgCount(args, 'array.clear', 0, 0, expr);
        items.length = 0;
        return null;
      case 'extend': {
        this.expectArgCount(args, 'array.extend', 1, 1, expr);
        const other = args[0]!;
        if (!isArray(other)) throw this.error(expr, 'array.extend expects an array');
        for (const item of other.items) {
          if (items.length >= this.limits.maxArrayLength) {
            throw new VScriptLimitError(`array length limit exceeded (${this.limits.maxArrayLength})`)
              .attachLocation(expr.line, expr.column);
          }
          items.push(item);
        }
        return array;
      }
      case 'insert': {
        this.expectArgCount(args, 'array.insert', 2, 2, expr);
        const index = args[0]!;
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > items.length) {
          throw this.error(expr, 'array.insert index is out of range');
        }
        if (items.length >= this.limits.maxArrayLength) {
          throw new VScriptLimitError(`array length limit exceeded (${this.limits.maxArrayLength})`)
            .attachLocation(expr.line, expr.column);
        }
        items.splice(index, 0, args[1]!);
        return null;
      }
      case 'remove': {
        this.expectArgCount(args, 'array.remove', 1, 1, expr);
        const index = args[0]!;
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= items.length) {
          throw this.error(expr, 'array.remove index is out of range');
        }
        return items.splice(index, 1)[0]!;
      }
      case 'reverse':
        this.expectArgCount(args, 'array.reverse', 0, 0, expr);
        items.reverse();
        return array;
      case 'slice': {
        this.expectArgCount(args, 'array.slice', 1, 2, expr);
        const start = args[0]!;
        if (typeof start !== 'number' || !Number.isInteger(start)) {
          throw this.error(expr, 'array.slice start must be an integer');
        }
        const endValue = args.length > 1 ? args[1]! : items.length;
        if (typeof endValue !== 'number' || !Number.isInteger(endValue)) {
          throw this.error(expr, 'array.slice end must be an integer');
        }
        return makeArray(items.slice(start, endValue));
      }
      case 'tostring':
        this.expectArgCount(args, 'array.tostring', 0, 0, expr);
        return this.stringifyValue(array);
      default:
        throw this.error(expr, `array method '${name}' is not supported`);
    }
  }

  private callStringMethod(
    where: CallExpr,
    text: string,
    name: string,
    args: VScriptValue[],
  ): VScriptValue {
    switch (name) {
      case 'len':
        this.expectArgCount(args, 'string.len', 0, 0, where);
        return text.length;
      case 'tostring':
        this.expectArgCount(args, 'string.tostring', 0, 0, where);
        return text;
      case 'tointeger': {
        this.expectArgCount(args, 'string.tointeger', 0, 0, where);
        const parsed = Number(text.trim());
        return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
      }
      case 'tofloat': {
        this.expectArgCount(args, 'string.tofloat', 0, 0, where);
        const parsed = Number(text.trim());
        return Number.isFinite(parsed) ? parsed : 0;
      }
      case 'slice': {
        this.expectArgCount(args, 'string.slice', 1, 2, where);
        const start = args[0]!;
        if (typeof start !== 'number' || !Number.isInteger(start)) {
          throw this.error(where, 'string.slice start must be an integer');
        }
        const endValue = args.length > 1 ? args[1]! : text.length;
        if (typeof endValue !== 'number' || !Number.isInteger(endValue)) {
          throw this.error(where, 'string.slice end must be an integer');
        }
        return text.slice(start, endValue);
      }
      case 'find': {
        this.expectArgCount(args, 'string.find', 1, 1, where);
        const needle = this.stringifyValue(args[0]!);
        const found = text.indexOf(needle);
        return found < 0 ? null : found;
      }
      case 'tolower':
        this.expectArgCount(args, 'string.tolower', 0, 0, where);
        return text.toLowerCase();
      case 'toupper':
        this.expectArgCount(args, 'string.toupper', 0, 0, where);
        return text.toUpperCase();
      default:
        throw this.error(where, `string method '${name}' is not supported`);
    }
  }

  private callPrimitiveMethod(
    where: CallExpr,
    value: null | boolean | number,
    name: string,
    args: VScriptValue[],
  ): VScriptValue {
    if (name === 'tostring') {
      this.expectArgCount(args, 'tostring', 0, 0, where);
      return this.stringifyValue(value);
    }
    if (typeof value === 'number' && name === 'tointeger') {
      this.expectArgCount(args, 'tointeger', 0, 0, where);
      return Math.trunc(value);
    }
    throw this.error(where, `the index '${name}' does not exist on ${typeName(value)}`);
  }

  // ---- 宿主实体与调度方法 ----

  private readVector(raw: unknown, where: { line: number; column: number }, label: string): VScriptVector {
    let x: unknown;
    let y: unknown;
    let z: unknown;
    if (Array.isArray(raw)) {
      x = raw[0]; y = raw[1]; z = raw[2];
    } else if (typeof raw === 'object' && raw !== null) {
      const record = raw as { x?: unknown; y?: unknown; z?: unknown };
      x = record.x; y = record.y; z = record.z;
    }
    if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' ||
      !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw this.hostError(where, `${label} returned an invalid vector`);
    }
    return makeVector(x, y, z);
  }

  private readFiniteNumber(raw: unknown, where: { line: number; column: number }, label: string): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw this.hostError(where, `${label} returned a non-finite number`);
    }
    return raw;
  }

  private requireVectorArg(
    value: VScriptValue,
    where: { line: number; column: number },
    label: string,
  ): VScriptVector {
    if (!isVector(value)) throw this.error(where, `${label} expects a Vector`);
    return value;
  }

  private requireIndexArg(
    value: VScriptValue,
    where: { line: number; column: number },
    label: string,
    allowNull: boolean,
  ): number | null {
    if (value === null && allowNull) return null;
    if (!isEntity(value)) throw this.error(where, `${label} expects an entity handle${allowNull ? ' or null' : ''}`);
    return value.index;
  }

  private callEntityMethod(
    handle: VScriptEntityHandle,
    name: string,
    args: VScriptValue[],
    expr: CallExpr,
  ): VScriptValue {
    const adapter = this.adapter;
    const index = handle.index;
    switch (name) {
      case 'IsValid': {
        this.expectArgCount(args, 'entity.IsValid', 0, 0, expr);
        if (adapter.isValid === undefined) return true;
        const raw = this.hostCall(expr, 'isValid', () => adapter.isValid!(index));
        if (typeof raw !== 'boolean') throw this.hostError(expr, 'isValid returned a non-boolean value');
        return raw;
      }
      case 'GetClassname': {
        this.expectArgCount(args, 'entity.GetClassname', 0, 0, expr);
        const raw = this.hostCall(expr, 'getClassname', () => adapter.getClassname(index));
        if (typeof raw !== 'string') throw this.hostError(expr, 'getClassname returned a non-string value');
        return raw;
      }
      case 'GetName': {
        this.expectArgCount(args, 'entity.GetName', 0, 0, expr);
        if (adapter.getName === undefined) return '';
        const raw = this.hostCall(expr, 'getName', () => adapter.getName!(index));
        if (typeof raw !== 'string') throw this.hostError(expr, 'getName returned a non-string value');
        return raw;
      }
      case 'GetTeam': {
        this.expectArgCount(args, 'entity.GetTeam', 0, 0, expr);
        const raw = this.hostCall(expr, 'getTeam', () => adapter.getTeam(index));
        return this.readFiniteNumber(raw, expr, 'getTeam');
      }
      case 'GetHealth': {
        this.expectArgCount(args, 'entity.GetHealth', 0, 0, expr);
        const raw = this.hostCall(expr, 'getHealth', () => adapter.getHealth(index));
        return this.readFiniteNumber(raw, expr, 'getHealth');
      }
      case 'SetHealth': {
        this.expectArgCount(args, 'entity.SetHealth', 1, 1, expr);
        const hp = this.numberArg(args[0]!, expr, 'entity.SetHealth');
        if (adapter.setHealth !== undefined) {
          this.hostCall(expr, 'setHealth', () => adapter.setHealth!(index, hp));
        } else {
          this.hostCall(expr, 'keyValueFromString', () => adapter.keyValueFromString(index, 'health', String(hp)));
        }
        return null;
      }
      case 'GetMoveParent': {
        this.expectArgCount(args, 'entity.GetMoveParent', 0, 0, expr);
        return this.lookupEntity(null, expr, 'getMoveParent', () => adapter.getMoveParent?.(index) ?? null);
      }
      case 'GetOrigin': {
        this.expectArgCount(args, 'entity.GetOrigin', 0, 0, expr);
        const raw = this.hostCall(expr, 'getOrigin', () => adapter.getOrigin(index));
        return this.readVector(raw, expr, 'getOrigin');
      }
      case 'GetAngles': {
        this.expectArgCount(args, 'entity.GetAngles', 0, 0, expr);
        const raw = this.hostCall(expr, 'getAngles', () => adapter.getAngles(index));
        return this.readVector(raw, expr, 'getAngles');
      }
      case 'GetForwardVector': {
        this.expectArgCount(args, 'entity.GetForwardVector', 0, 0, expr);
        const raw = this.hostCall(expr, 'getAngles', () => adapter.getAngles(index));
        const a = this.readVector(raw, expr, 'getAngles');
        const pitch = (a.x * Math.PI) / 180;
        const yaw = (a.y * Math.PI) / 180;
        const cp = Math.cos(pitch);
        return makeVector(cp * Math.cos(yaw), cp * Math.sin(yaw), -Math.sin(pitch));
      }
      case 'GetVelocity': {
        this.expectArgCount(args, 'entity.GetVelocity', 0, 0, expr);
        if (adapter.getVelocity === undefined) return makeVector(0, 0, 0);
        const raw = this.hostCall(expr, 'getVelocity', () => adapter.getVelocity!(index));
        return this.readVector(raw, expr, 'getVelocity');
      }
      case 'Destroy': {
        this.expectArgCount(args, 'entity.Destroy', 0, 0, expr);
        if (adapter.destroy !== undefined) {
          this.hostCall(expr, 'destroy', () => adapter.destroy!(index));
        }
        return null;
      }
      case '__KeyValueFromString': {
        this.expectArgCount(args, 'entity.__KeyValueFromString', 2, 2, expr);
        const key = this.stringifyValue(args[0]!);
        const value = this.stringifyValue(args[1]!);
        this.hostCall(expr, 'keyValueFromString', () => adapter.keyValueFromString(index, key, value));
        return null;
      }
      case 'PrecacheScriptSound': {
        this.expectArgCount(args, 'entity.PrecacheScriptSound', 1, 1, expr);
        const soundName = typeof args[0] === 'string' ? args[0] : this.stringifyValue(args[0]!);
        if (adapter.precacheScriptSound !== undefined) {
          this.hostCall(expr, 'precacheScriptSound', () => adapter.precacheScriptSound!(soundName, index));
        }
        return null;
      }
      case 'SetOrigin': {
        this.expectArgCount(args, 'entity.SetOrigin', 1, 1, expr);
        const origin = this.requireVectorArg(args[0]!, expr, 'entity.SetOrigin');
        if (adapter.setOrigin === undefined) {
          throw this.hostError(expr, 'adapter.setOrigin is not implemented');
        }
        this.hostCall(expr, 'setOrigin', () => adapter.setOrigin!(index, cloneVector(origin)));
        return null;
      }
      case 'SetAngles': {
        this.expectArgCount(args, 'entity.SetAngles', 1, 3, expr);
        if (args.length === 2) throw this.error(expr, 'SetAngles expects a vector or pitch, yaw, roll');
        const angles = args.length === 1 ? this.requireVectorArg(args[0]!, expr, 'entity.SetAngles')
          : makeVector(this.numberArg(args[0]!, expr, name), this.numberArg(args[1]!, expr, name), this.numberArg(args[2]!, expr, name));
        if (adapter.setAngles === undefined) {
          throw this.hostError(expr, 'adapter.setAngles is not implemented');
        }
        this.hostCall(expr, 'setAngles', () => adapter.setAngles!(index, cloneVector(angles)));
        return null;
      }
      case 'SetAbsVelocity': {
        this.expectArgCount(args, 'entity.SetAbsVelocity', 1, 1, expr);
        const velocity = this.requireVectorArg(args[0]!, expr, 'entity.SetAbsVelocity');
        if (adapter.setAbsVelocity === undefined) {
          throw this.hostError(expr, 'adapter.setAbsVelocity is not implemented');
        }
        this.hostCall(expr, 'setAbsVelocity', () => adapter.setAbsVelocity!(index, cloneVector(velocity)));
        return null;
      }
      case 'SetScriptOverlayMaterial': {
        this.expectArgCount(args, 'entity.SetScriptOverlayMaterial', 1, 1, expr);
        const material = args[0] === null ? null : this.stringifyValue(args[0]!);
        if (adapter.setScriptOverlayMaterial === undefined) {
          throw this.hostError(expr, 'adapter.setScriptOverlayMaterial is not implemented');
        }
        this.hostCall(expr, 'setScriptOverlayMaterial', () => adapter.setScriptOverlayMaterial!(index, material));
        return null;
      }
      default:
        throw this.error(expr, `entity method '${name}' is not supported`);
    }
  }

  private lookupEntity(
    previousIndex: number | null,
    where: { line: number; column: number },
    label: string,
    find: () => number | null,
  ): VScriptEntityHandle | null {
    const raw = this.hostCall(where, label, find);
    if (raw === null || raw === undefined || raw === -1) return null;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      throw this.hostError(where, `${label} returned an invalid entity index`);
    }
    if (previousIndex !== null && raw <= previousIndex) {
      throw this.hostError(where, `${label} returned entity index ${raw} which does not advance past ${previousIndex}`);
    }
    return makeEntityHandle(raw);
  }

  private callEntitiesMethod(
    state: ExecState,
    name: string,
    args: VScriptValue[],
    expr: CallExpr,
  ): VScriptValue {
    void state;
    switch (name) {
      case 'FindByName': {
        this.expectArgCount(args, 'Entities.FindByName', 2, 2, expr);
        const previous = this.requireIndexArg(args[0]!, expr, 'Entities.FindByName', true);
        const targetName = args[1]!;
        if (typeof targetName !== 'string') {
          throw this.error(expr, 'Entities.FindByName expects a string name');
        }
        return this.lookupEntity(previous, expr, 'findByName', () =>
          this.adapter.findByName(previous, targetName));
      }
      case 'FindByClassname': {
        this.expectArgCount(args, 'Entities.FindByClassname', 2, 2, expr);
        const previous = this.requireIndexArg(args[0]!, expr, 'Entities.FindByClassname', true);
        const classname = args[1]!;
        if (typeof classname !== 'string') {
          throw this.error(expr, 'Entities.FindByClassname expects a string classname');
        }
        if (this.adapter.findByClassname === undefined) return null;
        return this.lookupEntity(previous, expr, 'findByClassname', () =>
          this.adapter.findByClassname!(previous, classname));
      }
      case 'FindInSphere': {
        this.expectArgCount(args, 'Entities.FindInSphere', 3, 3, expr);
        const previous = this.requireIndexArg(args[0]!, expr, 'Entities.FindInSphere', true);
        const origin = this.requireVectorArg(args[1]!, expr, 'Entities.FindInSphere');
        const radius = args[2]!;
        if (typeof radius !== 'number' || !Number.isFinite(radius)) {
          throw this.error(expr, 'Entities.FindInSphere expects a finite radius');
        }
        const originCopy = cloneVector(origin);
        return this.lookupEntity(previous, expr, 'findInSphere', () =>
          this.adapter.findInSphere(previous, originCopy, radius));
      }
      case 'FindByNameWithin': {
        this.expectArgCount(args, 'Entities.FindByNameWithin', 4, 4, expr);
        const previous = this.requireIndexArg(args[0]!, expr, 'Entities.FindByNameWithin', true);
        const targetName = args[1]!;
        if (typeof targetName !== 'string') {
          throw this.error(expr, 'Entities.FindByNameWithin expects a string name');
        }
        const origin = this.requireVectorArg(args[2]!, expr, 'Entities.FindByNameWithin');
        const radius = this.numberArg(args[3]!, expr, 'Entities.FindByNameWithin');
        if (this.adapter.findByNameWithin === undefined) return null;
        const originCopy = cloneVector(origin);
        return this.lookupEntity(previous, expr, 'findByNameWithin', () =>
          this.adapter.findByNameWithin!(previous, targetName, originCopy, radius));
      }
      case 'FindByClassnameWithin': {
        this.expectArgCount(args, 'Entities.FindByClassnameWithin', 4, 4, expr);
        const previous = this.requireIndexArg(args[0]!, expr, 'Entities.FindByClassnameWithin', true);
        const classname = args[1]!;
        if (typeof classname !== 'string') {
          throw this.error(expr, 'Entities.FindByClassnameWithin expects a string classname');
        }
        const origin = this.requireVectorArg(args[2]!, expr, 'Entities.FindByClassnameWithin');
        const radius = this.numberArg(args[3]!, expr, 'Entities.FindByClassnameWithin');
        if (this.adapter.findByClassnameWithin === undefined) return null;
        const originCopy = cloneVector(origin);
        return this.lookupEntity(previous, expr, 'findByClassnameWithin', () =>
          this.adapter.findByClassnameWithin!(previous, classname, originCopy, radius));
      }
      case 'FindByNameNearest': {
        this.expectArgCount(args, 'Entities.FindByNameNearest', 3, 3, expr);
        const targetName = args[0]!;
        if (typeof targetName !== 'string') {
          throw this.error(expr, 'Entities.FindByNameNearest expects a string name');
        }
        const origin = this.requireVectorArg(args[1]!, expr, 'Entities.FindByNameNearest');
        const maxRadius = this.numberArg(args[2]!, expr, 'Entities.FindByNameNearest');
        if (this.adapter.findByNameNearest === undefined) return null;
        const originCopy = cloneVector(origin);
        return this.lookupEntity(null, expr, 'findByNameNearest', () =>
          this.adapter.findByNameNearest!(targetName, originCopy, maxRadius));
      }
      case 'FindByClassnameNearest': {
        this.expectArgCount(args, 'Entities.FindByClassnameNearest', 3, 3, expr);
        const classname = args[0]!;
        if (typeof classname !== 'string') {
          throw this.error(expr, 'Entities.FindByClassnameNearest expects a string classname');
        }
        const origin = this.requireVectorArg(args[1]!, expr, 'Entities.FindByClassnameNearest');
        const maxRadius = this.numberArg(args[2]!, expr, 'Entities.FindByClassnameNearest');
        if (this.adapter.findByClassnameNearest === undefined) return null;
        const originCopy = cloneVector(origin);
        return this.lookupEntity(null, expr, 'findByClassnameNearest', () =>
          this.adapter.findByClassnameNearest!(classname, originCopy, maxRadius));
      }
      default:
        throw this.error(expr, `Entities.${name} is not supported`);
    }
  }

  // ---- 全局内置函数 ----

  private numberArg(value: VScriptValue, where: { line: number; column: number }, label: string): number {
    if (typeof value !== 'number') throw this.error(where, `${label} expects a number`);
    return value;
  }

  private callBuiltin(
    state: ExecState,
    name: string,
    args: VScriptValue[],
    expr: CallExpr,
  ): VScriptValue {
    switch (name) {
      case 'Vector': {
        this.expectArgCount(args, 'Vector', 0, 3, expr);
        const x = args.length > 0 ? this.numberArg(args[0]!, expr, 'Vector') : 0;
        const y = args.length > 1 ? this.numberArg(args[1]!, expr, 'Vector') : 0;
        const z = args.length > 2 ? this.numberArg(args[2]!, expr, 'Vector') : 0;
        return makeVector(x, y, z);
      }
      case 'abs':
        this.expectArgCount(args, 'abs', 1, 1, expr);
        return Math.abs(this.numberArg(args[0]!, expr, 'abs'));
      case 'sqrt':
        this.expectArgCount(args, 'sqrt', 1, 1, expr);
        return Math.sqrt(this.numberArg(args[0]!, expr, 'sqrt'));
      case 'acos': {
        this.expectArgCount(args, 'acos', 1, 1, expr);
        const value = this.numberArg(args[0]!, expr, 'acos');
        const clamped = Number.isNaN(value) ? 0 : Math.max(-1, Math.min(1, value));
        return Math.acos(clamped);
      }
      case 'asin': {
        this.expectArgCount(args, 'asin', 1, 1, expr);
        const value = this.numberArg(args[0]!, expr, 'asin');
        const clamped = Number.isNaN(value) ? 0 : Math.max(-1, Math.min(1, value));
        return Math.asin(clamped);
      }
      case 'sin':
        this.expectArgCount(args, 'sin', 1, 1, expr);
        return Math.sin(this.numberArg(args[0]!, expr, 'sin'));
      case 'cos':
        this.expectArgCount(args, 'cos', 1, 1, expr);
        return Math.cos(this.numberArg(args[0]!, expr, 'cos'));
      case 'tan':
        this.expectArgCount(args, 'tan', 1, 1, expr);
        return Math.tan(this.numberArg(args[0]!, expr, 'tan'));
      case 'atan':
        this.expectArgCount(args, 'atan', 1, 1, expr);
        return Math.atan(this.numberArg(args[0]!, expr, 'atan'));
      case 'atan2':
        this.expectArgCount(args, 'atan2', 2, 2, expr);
        return Math.atan2(this.numberArg(args[0]!, expr, 'atan2'), this.numberArg(args[1]!, expr, 'atan2'));
      case 'floor':
        this.expectArgCount(args, 'floor', 1, 1, expr);
        return Math.floor(this.numberArg(args[0]!, expr, 'floor'));
      case 'ceil':
        this.expectArgCount(args, 'ceil', 1, 1, expr);
        return Math.ceil(this.numberArg(args[0]!, expr, 'ceil'));
      case 'round':
        this.expectArgCount(args, 'round', 1, 1, expr);
        return Math.round(this.numberArg(args[0]!, expr, 'round'));
      case 'pow':
        this.expectArgCount(args, 'pow', 2, 2, expr);
        return Math.pow(this.numberArg(args[0]!, expr, 'pow'), this.numberArg(args[1]!, expr, 'pow'));
      case 'log':
        this.expectArgCount(args, 'log', 1, 1, expr);
        return Math.log(this.numberArg(args[0]!, expr, 'log'));
      case 'exp':
        this.expectArgCount(args, 'exp', 1, 1, expr);
        return Math.exp(this.numberArg(args[0]!, expr, 'exp'));
      case 'min':
      case 'max': {
        if (args.length < 1) throw this.error(expr, `${name} expects at least 1 argument`);
        const numbers = args.map((arg) => this.numberArg(arg, expr, name));
        return name === 'min' ? Math.min(...numbers) : Math.max(...numbers);
      }
      case 'RandomInt': {
        this.expectArgCount(args, 'RandomInt', 2, 2, expr);
        const a = Math.trunc(this.numberArg(args[0]!, expr, 'RandomInt'));
        const b = Math.trunc(this.numberArg(args[1]!, expr, 'RandomInt'));
        const low = Math.min(a, b);
        const high = Math.max(a, b);
        const span = high - low + 1;
        if (!Number.isFinite(span) || span <= 0) throw this.error(expr, 'RandomInt range is invalid');
        let sample = Number(this.rng());
        if (!Number.isFinite(sample)) sample = 0;
        sample = Math.min(0.999999999999, Math.max(0, sample));
        return low + Math.floor(sample * span);
      }
      case 'RandomFloat': {
        this.expectArgCount(args, 'RandomFloat', 2, 2, expr);
        const a = this.numberArg(args[0]!, expr, 'RandomFloat');
        const b = this.numberArg(args[1]!, expr, 'RandomFloat');
        let sample = Number(this.rng());
        if (!Number.isFinite(sample)) sample = 0;
        sample = Math.min(1, Math.max(0, sample));
        return a + sample * (b - a);
      }
      case 'Time': {
        this.expectArgCount(args, 'Time', 0, 0, expr);
        if (this.adapter.now === undefined) return 0;
        const raw = this.hostCall(expr, 'now', () => this.adapter.now!());
        return this.readFiniteNumber(raw, expr, 'now');
      }
      case 'ScriptPrintMessageChatAll': {
        this.expectArgCount(args, 'ScriptPrintMessageChatAll', 1, 1, expr);
        const message = this.stringifyValue(args[0]!);
        if (this.adapter.chatMessage !== undefined) {
          try { this.adapter.chatMessage(message); } catch { /* 聊天输出失败不影响脚本 */ }
        }
        return null;
      }
      case 'AddThinkToEnt': {
        this.expectArgCount(args, 'AddThinkToEnt', 2, 2, expr);
        const targetIndex = this.requireIndexArg(args[0]!, expr, 'AddThinkToEnt target', true);
        const rawFn = args[1]!;
        let funcName: string | null;
        if (rawFn === null) {
          funcName = null;
        } else if (typeof rawFn === 'string') {
          const trimmed = rawFn.trim();
          funcName = trimmed.length > 0 ? trimmed : null;
        } else {
          throw this.error(expr, 'AddThinkToEnt expects a string or null function name');
        }
        if (targetIndex !== null && this.adapter.setThinkFunction !== undefined) {
          this.hostCall(expr, 'setThinkFunction', () => this.adapter.setThinkFunction!(targetIndex, funcName));
        }
        return null;
      }
      case 'tostring':
        this.expectArgCount(args, 'tostring', 1, 1, expr);
        return this.guardString(expr, this.stringifyValue(args[0]!));
      case 'print': {
        const maxLength = this.limits.maxStringLength;
        const parts: string[] = [];
        let length = 0;
        for (const arg of args) {
          if (parts.length > 0) {
            if (length + 1 > maxLength) throw this.stringLimitError();
            parts.push(' ');
            length++;
          }
          const text = this.stringifyValue(arg, maxLength - length);
          parts.push(text);
          length += text.length;
        }
        const message = parts.join('');
        const diagnostic: VScriptDiagnostic = {
          kind: 'print',
          message,
          entityIndex: state.entityIndex,
        };
        if (state.filename !== null) {
          (diagnostic as { filename?: string }).filename = state.filename;
        }
        if (state.diagnostics.length < this.limits.maxDiagnostics) {
          state.diagnostics.push(diagnostic);
        }
        if (this.adapter.log !== undefined) {
          try { this.adapter.log(message, state.entityIndex); } catch { /* 日志失败不影响脚本 */ }
        }
        return null;
      }
      case 'getroottable': {
        this.expectArgCount(args, 'getroottable', 0, 0, expr);
        return state.root;
      }
      case 'TraceLine': {
        this.expectArgCount(args, 'TraceLine', 2, 3, expr);
        const start = this.requireVectorArg(args[0]!, expr, 'TraceLine');
        const end = this.requireVectorArg(args[1]!, expr, 'TraceLine');
        let ignoreIndex: number | null = null;
        if (args.length > 2 && args[2] !== null) {
          ignoreIndex = this.requireIndexArg(args[2]!, expr, 'TraceLine', true);
        }
        if (this.adapter.traceLine === undefined) return 1;
        const raw = this.hostCall(expr, 'traceLine', () =>
          this.adapter.traceLine!(cloneVector(start), cloneVector(end), ignoreIndex));
        return this.readFiniteNumber(raw, expr, 'traceLine');
      }
      case 'EntFire': {
        this.expectArgCount(args, 'EntFire', 2, 6, expr);
        const targetName = args[0]!;
        if (typeof targetName !== 'string') throw this.error(expr, 'EntFire expects a string target');
        const input = args[1]!;
        if (typeof input !== 'string') throw this.error(expr, 'EntFire expects a string input');
        const value = args.length > 2 && args[2] !== null ? this.stringifyValue(args[2]!) : '';
        let delay = 0;
        if (args.length > 3 && args[3] !== null) {
          delay = this.numberArg(args[3]!, expr, 'EntFire delay');
          if (!Number.isFinite(delay)) throw this.error(expr, 'EntFire delay must be finite');
        }
        const activatorIndex = args.length > 4 ? this.requireIndexArg(args[4]!, expr, 'EntFire activator', true) : null;
        const callerIndex = args.length > 5 ? this.requireIndexArg(args[5]!, expr, 'EntFire caller', true) : null;
        if (this.adapter.scheduleInputByName !== undefined) {
          this.hostCall(expr, 'scheduleInputByName', () =>
            this.adapter.scheduleInputByName!(targetName, input, value, delay, activatorIndex, callerIndex));
        } else if (this.adapter.scheduleInput !== undefined) {
          let cursor: number | null = null;
          while (true) {
            const next = this.adapter.findByName(cursor, targetName);
            if (next === null || (cursor !== null && next <= cursor)) break;
            cursor = next;
            this.hostCall(expr, 'scheduleInput', () =>
              this.adapter.scheduleInput!(next, input, value, delay, activatorIndex, callerIndex));
          }
        }
        return null;
      }
      case 'EntFireByHandle': {
        this.expectArgCount(args, 'EntFireByHandle', 3, 6, expr);
        const targetIndex = this.requireIndexArg(args[0]!, expr, 'EntFireByHandle target', true);
        const input = args[1]!;
        if (typeof input !== 'string') throw this.error(expr, 'EntFireByHandle expects a string input');
        const value = args.length > 2 && args[2] !== null
          ? this.stringifyValue(args[2]!)
          : '';
        let delay = 0;
        if (args.length > 3 && args[3] !== null) {
          delay = this.numberArg(args[3]!, expr, 'EntFireByHandle delay');
          if (!Number.isFinite(delay)) throw this.error(expr, 'EntFireByHandle delay must be finite');
        }
        const activatorIndex = args.length > 4 ? this.requireIndexArg(args[4]!, expr, 'EntFireByHandle activator', true) : null;
        const callerIndex = args.length > 5 ? this.requireIndexArg(args[5]!, expr, 'EntFireByHandle caller', true) : null;
        if (this.adapter.scheduleInput === undefined) {
          throw this.hostError(expr, 'adapter.scheduleInput is not implemented');
        }
        this.hostCall(expr, 'scheduleInput', () =>
          this.adapter.scheduleInput!(targetIndex, input, value, delay, activatorIndex, callerIndex));
        return null;
      }
      default:
        throw this.error(expr, `builtin '${name}' is not supported`);
    }
  }
}
