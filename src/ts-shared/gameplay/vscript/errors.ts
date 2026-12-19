/** VScript 解释器的受控错误类型；所有错误在运行时边界转成诊断，不向宿主帧循环抛出。 */

export class VScriptSyntaxError extends Error {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = 'VScriptSyntaxError';
    this.line = line;
    this.column = column;
  }
}

export class VScriptRuntimeError extends Error {
  line: number | null;
  column: number | null;

  constructor(message: string, line: number | null = null, column: number | null = null) {
    super(message);
    this.name = 'VScriptRuntimeError';
    this.line = line;
    this.column = column;
  }

  /** 最内层求值节点补全位置；已有位置时保持不变。 */
  attachLocation(line: number, column: number): this {
    if (this.line === null) {
      this.line = line;
      this.column = column;
    }
    return this;
  }
}

/** 执行预算（步数 / 调用深度 / 容器大小 / 重入）耗尽。 */
export class VScriptLimitError extends VScriptRuntimeError {
  constructor(message: string) {
    super(message);
    this.name = 'VScriptLimitError';
  }
}

/** 宿主 adapter 缺失能力、抛异常或返回非法数据。 */
export class VScriptHostError extends VScriptRuntimeError {
  constructor(message: string) {
    super(message);
    this.name = 'VScriptHostError';
  }
}
