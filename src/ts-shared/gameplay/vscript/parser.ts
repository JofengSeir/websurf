/** Squirrel 子集递归下降解析器：生成不可变 AST，语法错误转 VScriptSyntaxError 并带行列号。 */

import { VScriptSyntaxError } from './errors.js';
import { tokenize, type Token } from './lexer.js';

export interface Program {
  readonly body: Stmt[];
}

export interface Pos {
  readonly line: number;
  readonly column: number;
}

export type Stmt =
  | ({ readonly kind: 'block'; readonly body: Stmt[] } & Pos)
  | ({ readonly kind: 'empty' } & Pos)
  | ({ readonly kind: 'expr'; readonly expression: Expr } & Pos)
  | ({ readonly kind: 'local'; readonly declarations: readonly LocalDecl[] } & Pos)
  | ({ readonly kind: 'function'; readonly name: string; readonly params: readonly string[]; readonly body: Stmt[] } & Pos)
  | ({ readonly kind: 'if'; readonly test: Expr; readonly consequent: Stmt; readonly alternate: Stmt | null } & Pos)
  | ({ readonly kind: 'while'; readonly test: Expr; readonly body: Stmt } & Pos)
  | ({ readonly kind: 'doWhile'; readonly body: Stmt; readonly test: Expr } & Pos)
  | ({ readonly kind: 'for'; readonly init: Stmt | null; readonly test: Expr | null; readonly update: Expr | null; readonly body: Stmt } & Pos)
  | ({ readonly kind: 'foreach'; readonly indexName: string | null; readonly valueName: string; readonly iterable: Expr; readonly body: Stmt } & Pos)
  | ({ readonly kind: 'return'; readonly value: Expr | null } & Pos)
  | ({ readonly kind: 'break' } & Pos)
  | ({ readonly kind: 'continue' } & Pos);

export interface LocalDecl {
  readonly constant: boolean;
  readonly name: string;
  readonly init: Expr | null;
}

export type TableEntry =
  | { readonly computed: false; readonly key: string; readonly value: Expr }
  | { readonly computed: true; readonly key: Expr; readonly value: Expr };

export type Expr =
  | ({ readonly kind: 'literal'; readonly value: string | number | boolean | null } & Pos)
  | ({ readonly kind: 'identifier'; readonly name: string } & Pos)
  | ({ readonly kind: 'root' } & Pos)
  | ({ readonly kind: 'this' } & Pos)
  | ({ readonly kind: 'array'; readonly elements: Expr[] } & Pos)
  | ({ readonly kind: 'table'; readonly entries: TableEntry[] } & Pos)
  | ({ readonly kind: 'function'; readonly name: string | null; readonly params: readonly string[]; readonly body: Stmt[] } & Pos)
  | ({ readonly kind: 'unary'; readonly op: string; readonly argument: Expr } & Pos)
  | ({ readonly kind: 'update'; readonly op: '++' | '--'; readonly prefix: boolean; readonly target: Expr } & Pos)
  | ({ readonly kind: 'binary'; readonly op: string; readonly left: Expr; readonly right: Expr } & Pos)
  | ({ readonly kind: 'logical'; readonly op: '&&' | '||'; readonly left: Expr; readonly right: Expr } & Pos)
  | ({ readonly kind: 'conditional'; readonly test: Expr; readonly consequent: Expr; readonly alternate: Expr } & Pos)
  | ({ readonly kind: 'assign'; readonly op: string; readonly target: Expr; readonly value: Expr } & Pos)
  | ({ readonly kind: 'member'; readonly object: Expr; readonly property: string } & Pos)
  | ({ readonly kind: 'index'; readonly object: Expr; readonly index: Expr } & Pos)
  | ({ readonly kind: 'call'; readonly callee: Expr; readonly args: Expr[] } & Pos);

export interface ParseOptions {
  readonly maxTokens?: number;
  readonly maxNestingDepth?: number;
}

const ASSIGN_OPS = new Set([
  '=', '<-', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=',
]);

function isAssignable(expr: Expr): boolean {
  return expr.kind === 'identifier' || expr.kind === 'member' || expr.kind === 'index';
}

function describeToken(token: Token): string {
  if (token.kind === 'eof') return 'end of input';
  if (token.kind === 'string') return 'string literal';
  return `'${token.text}'`;
}

/** 解析完整脚本；不执行、不触碰宿主。 */
export function parseSource(source: string, options: ParseOptions = {}): Program {
  const tokens = tokenize(source, options.maxTokens ?? 131072);
  const parser = new Parser(tokens, options.maxNestingDepth ?? 64);
  return parser.parseChunk();
}

class Parser {
  private readonly tokens: Token[];
  private readonly maxDepth: number;
  private pos = 0;
  private depth = 0;

  constructor(tokens: Token[], maxDepth: number) {
    this.tokens = tokens;
    this.maxDepth = Math.max(1, Math.min(256, Math.floor(maxDepth)));
  }

  parseChunk(): Program {
    const body: Stmt[] = [];
    while (this.peek().kind !== 'eof') {
      body.push(this.parseStatement());
    }
    return { body };
  }

  private peek(offset = 0): Token {
    const index = this.pos + offset;
    if (index >= this.tokens.length) return this.tokens[this.tokens.length - 1]!;
    return this.tokens[index]!;
  }

  private next(): Token {
    const token = this.peek();
    if (token.kind !== 'eof') this.pos++;
    return token;
  }

  private fail(message: string, token: Token): never {
    throw new VScriptSyntaxError(message, token.line, token.column);
  }

  private checkPunct(text: string): boolean {
    const token = this.peek();
    return token.kind === 'punct' && token.text === text;
  }

  private matchPunct(text: string): boolean {
    if (!this.checkPunct(text)) return false;
    this.pos++;
    return true;
  }

  private expectPunct(text: string): Token {
    const token = this.peek();
    if (token.kind !== 'punct' || token.text !== text) {
      this.fail(`expected '${text}' but found ${describeToken(token)}`, token);
    }
    this.pos++;
    return token;
  }

  private isKeyword(word: string): boolean {
    const token = this.peek();
    return token.kind === 'keyword' && token.text === word;
  }

  private matchKeyword(word: string): boolean {
    if (!this.isKeyword(word)) return false;
    this.pos++;
    return true;
  }

  private expectKeyword(word: string): Token {
    const token = this.peek();
    if (token.kind !== 'keyword' || token.text !== word) {
      this.fail(`expected '${word}' but found ${describeToken(token)}`, token);
    }
    this.pos++;
    return token;
  }

  private expectIdentifier(what: string): Token {
    const token = this.peek();
    if (token.kind !== 'identifier') {
      this.fail(`expected ${what} but found ${describeToken(token)}`, token);
    }
    this.pos++;
    return token;
  }

  private entering<T>(fn: () => T): T {
    this.depth++;
    try {
      if (this.depth > this.maxDepth) {
        const token = this.peek();
        throw new VScriptSyntaxError(`maximum nesting depth exceeded (${this.maxDepth})`, token.line, token.column);
      }
      return fn();
    } finally {
      this.depth--;
    }
  }

  private parseStatement(): Stmt {
    return this.entering(() => this.parseStatementInner());
  }

  private parseStatementInner(): Stmt {
    const token = this.peek();
    if (token.kind === 'punct') {
      if (token.text === ';') { this.pos++; return { kind: 'empty', line: token.line, column: token.column }; }
      if (token.text === '{') return this.parseBlock();
    }
    if (token.kind === 'keyword') {
      switch (token.text) {
        case 'const':
        case 'local':
        case 'var': {
          const stmt = this.parseLocalStatement(true);
          return stmt;
        }
        case 'function':
          return this.parseFunctionDeclaration();
        case 'if':
          return this.parseIf();
        case 'while':
          return this.parseWhile();
        case 'do':
          return this.parseDoWhile();
        case 'for':
          return this.parseFor();
        case 'foreach':
          return this.parseForeach();
        case 'return':
          return this.parseReturn();
        case 'break':
        case 'continue': {
          this.pos++;
          this.matchPunct(';');
          return { kind: token.text, line: token.line, column: token.column };
        }
        default:
          this.fail(`unexpected keyword '${token.text}'`, token);
      }
    }
    const expression = this.parseExpression();
    this.matchPunct(';');
    return { kind: 'expr', expression, line: expression.line, column: expression.column };
  }

  private parseBlock(): Stmt {
    const open = this.expectPunct('{');
    const body: Stmt[] = [];
    while (!this.checkPunct('}')) {
      if (this.peek().kind === 'eof') this.fail("expected '}'", this.peek());
      body.push(this.parseStatement());
    }
    this.expectPunct('}');
    return { kind: 'block', body, line: open.line, column: open.column };
  }

  private parseLocalStatement(requireSemicolon: boolean): Stmt {
    const keyword = this.next();
    const declarations: LocalDecl[] = [];
    do {
      const name = this.expectIdentifier('variable name');
      let init: Expr | null = null;
      if (this.matchPunct('=')) init = this.parseExpression();
      declarations.push({ name: name.text, init, constant: keyword.text === 'const' });
    } while (this.matchPunct(','));
    if (requireSemicolon) this.matchPunct(';');
    return { kind: 'local', declarations, line: keyword.line, column: keyword.column };
  }

  private parseFunctionDeclaration(): Stmt {
    const keyword = this.expectKeyword('function');
    const name = this.expectIdentifier('function name');
    const params = this.parseParameters();
    const body = this.parseBlockBody();
    return { kind: 'function', name: name.text, params, body, line: keyword.line, column: keyword.column };
  }

  private parseParameters(): string[] {
    this.expectPunct('(');
    const params: string[] = [];
    if (this.matchPunct(')')) return params;
    for (;;) {
      const name = this.expectIdentifier('parameter name');
      params.push(name.text);
      if (this.matchPunct(',')) {
        if (this.matchPunct(')')) break;
        continue;
      }
      this.expectPunct(')');
      break;
    }
    return params;
  }

  private parseBlockBody(): Stmt[] {
    this.expectPunct('{');
    const body: Stmt[] = [];
    while (!this.checkPunct('}')) {
      if (this.peek().kind === 'eof') this.fail("expected '}'", this.peek());
      body.push(this.parseStatement());
    }
    this.expectPunct('}');
    return body;
  }

  private parseIf(): Stmt {
    const keyword = this.expectKeyword('if');
    this.expectPunct('(');
    const test = this.parseExpression();
    this.expectPunct(')');
    const consequent = this.parseStatement();
    const alternate = this.matchKeyword('else') ? this.parseStatement() : null;
    return { kind: 'if', test, consequent, alternate, line: keyword.line, column: keyword.column };
  }

  private parseWhile(): Stmt {
    const keyword = this.expectKeyword('while');
    this.expectPunct('(');
    const test = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return { kind: 'while', test, body, line: keyword.line, column: keyword.column };
  }

  private parseDoWhile(): Stmt {
    const keyword = this.expectKeyword('do');
    const body = this.parseStatement();
    this.expectKeyword('while');
    this.expectPunct('(');
    const test = this.parseExpression();
    this.expectPunct(')');
    this.matchPunct(';');
    return { kind: 'doWhile', body, test, line: keyword.line, column: keyword.column };
  }

  private parseFor(): Stmt {
    const keyword = this.expectKeyword('for');
    this.expectPunct('(');
    let init: Stmt | null = null;
    if (!this.matchPunct(';')) {
      if (this.isKeyword('local') || this.isKeyword('var')) {
        init = this.parseLocalStatement(false);
        this.expectPunct(';');
      } else {
        const expression = this.parseExpression();
        this.expectPunct(';');
        init = { kind: 'expr', expression, line: expression.line, column: expression.column };
      }
    }
    let test: Expr | null = null;
    if (!this.checkPunct(';')) test = this.parseExpression();
    this.expectPunct(';');
    let update: Expr | null = null;
    if (!this.checkPunct(')')) update = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return { kind: 'for', init, test, update, body, line: keyword.line, column: keyword.column };
  }

  private parseForeach(): Stmt {
    const keyword = this.expectKeyword('foreach');
    this.expectPunct('(');
    const first = this.expectIdentifier('foreach variable');
    let indexName: string | null = null;
    let valueName = first.text;
    if (this.matchPunct(',')) {
      indexName = first.text;
      valueName = this.expectIdentifier('foreach value name').text;
    }
    this.expectKeyword('in');
    const iterable = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return { kind: 'foreach', indexName, valueName, iterable, body, line: keyword.line, column: keyword.column };
  }

  private parseReturn(): Stmt {
    const keyword = this.expectKeyword('return');
    if (this.matchPunct(';')) {
      return { kind: 'return', value: null, line: keyword.line, column: keyword.column };
    }
    const nextToken = this.peek();
    if (
      nextToken.kind === 'eof' ||
      (nextToken.kind === 'punct' && nextToken.text === '}') ||
      nextToken.line > keyword.line
    ) {
      return { kind: 'return', value: null, line: keyword.line, column: keyword.column };
    }
    const value = this.parseExpression();
    this.matchPunct(';');
    return { kind: 'return', value, line: keyword.line, column: keyword.column };
  }

  private parseExpression(): Expr {
    return this.entering(() => this.parseAssignment());
  }

  private parseAssignment(): Expr {
    const left = this.parseConditional();
    const token = this.peek();
    if (token.kind === 'punct' && ASSIGN_OPS.has(token.text)) {
      if (!isAssignable(left)) this.fail('invalid assignment target', token);
      this.pos++;
      const value = this.parseAssignment();
      return { kind: 'assign', op: token.text, target: left, value, line: token.line, column: token.column };
    }
    return left;
  }

  private parseConditional(): Expr {
    const test = this.parseLogicalOr();
    if (!this.checkPunct('?')) return test;
    this.pos++;
    const consequent = this.parseAssignment();
    this.expectPunct(':');
    const alternate = this.parseAssignment();
    return { kind: 'conditional', test, consequent, alternate, line: test.line, column: test.column };
  }

  private parseLogicalOr(): Expr {
    let left = this.parseLogicalAnd();
    while (this.checkPunct('||')) {
      const op = this.next();
      const right = this.parseLogicalAnd();
      left = { kind: 'logical', op: '||', left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseLogicalAnd(): Expr {
    let left = this.parseBitwiseOr();
    while (this.checkPunct('&&')) {
      const op = this.next();
      const right = this.parseBitwiseOr();
      left = { kind: 'logical', op: '&&', left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseBitwiseOr(): Expr {
    let left = this.parseBitwiseXor();
    while (this.checkPunct('|')) {
      const op = this.next();
      const right = this.parseBitwiseXor();
      left = { kind: 'binary', op: '|', left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseBitwiseXor(): Expr {
    let left = this.parseBitwiseAnd();
    while (this.checkPunct('^')) {
      const op = this.next();
      const right = this.parseBitwiseAnd();
      left = { kind: 'binary', op: '^', left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseBitwiseAnd(): Expr {
    let left = this.parseEquality();
    while (this.checkPunct('&')) {
      const op = this.next();
      const right = this.parseEquality();
      left = { kind: 'binary', op: '&', left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseEquality(): Expr {
    let left = this.parseRelational();
    while (this.checkPunct('==') || this.checkPunct('!=')) {
      const op = this.next();
      const right = this.parseRelational();
      left = { kind: 'binary', op: op.text, left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseRelational(): Expr {
    let left = this.parseShift();
    while (this.checkPunct('<') || this.checkPunct('<=') || this.checkPunct('>') || this.checkPunct('>=')) {
      const op = this.next();
      const right = this.parseShift();
      left = { kind: 'binary', op: op.text, left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseShift(): Expr {
    let left = this.parseAdditive();
    while (this.checkPunct('<<') || this.checkPunct('>>') || this.checkPunct('>>>')) {
      const op = this.next();
      const right = this.parseAdditive();
      left = { kind: 'binary', op: op.text, left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.checkPunct('+') || this.checkPunct('-')) {
      const op = this.next();
      const right = this.parseMultiplicative();
      left = { kind: 'binary', op: op.text, left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (this.checkPunct('*') || this.checkPunct('/') || this.checkPunct('%')) {
      const op = this.next();
      const right = this.parseUnary();
      left = { kind: 'binary', op: op.text, left, right, line: op.line, column: op.column };
    }
    return left;
  }

  private parseUnary(): Expr {
    return this.entering(() => {
      const token = this.peek();
      if (token.kind === 'punct' && (token.text === '!' || token.text === '-' || token.text === '+' || token.text === '~')) {
        this.pos++;
        const argument = this.parseUnary();
        return { kind: 'unary', op: token.text, argument, line: token.line, column: token.column };
      }
      if (token.kind === 'keyword' && token.text === 'typeof') {
        this.pos++;
        const argument = this.parseUnary();
        return { kind: 'unary', op: 'typeof', argument, line: token.line, column: token.column };
      }
      if (token.kind === 'punct' && (token.text === '++' || token.text === '--')) {
        this.pos++;
        const argument = this.parseUnary();
        if (!isAssignable(argument)) this.fail(`prefix '${token.text}' requires a variable`, token);
        return { kind: 'update', op: token.text, prefix: true, target: argument, line: token.line, column: token.column };
      }
      return this.parsePostfix();
    });
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();
    for (;;) {
      const token = this.peek();
      if (token.kind === 'punct' && token.text === '.') {
        this.pos++;
        const name = this.peek();
        if (name.kind !== 'identifier' && name.kind !== 'keyword') {
          this.fail("expected property name after '.'", name);
        }
        this.pos++;
        expr = { kind: 'member', object: expr, property: name.text, line: token.line, column: token.column };
        continue;
      }
      if (token.kind === 'punct' && token.text === '[') {
        this.pos++;
        const index = this.parseExpression();
        this.expectPunct(']');
        expr = { kind: 'index', object: expr, index, line: token.line, column: token.column };
        continue;
      }
      if (token.kind === 'punct' && token.text === '(') {
        this.pos++;
        const args = this.parseArguments();
        expr = { kind: 'call', callee: expr, args, line: expr.line, column: expr.column };
        continue;
      }
      if (token.kind === 'punct' && (token.text === '++' || token.text === '--')) {
        if (!isAssignable(expr)) this.fail(`postfix '${token.text}' requires a variable`, token);
        this.pos++;
        expr = { kind: 'update', op: token.text, prefix: false, target: expr, line: token.line, column: token.column };
        continue;
      }
      break;
    }
    return expr;
  }

  private parseArguments(): Expr[] {
    const args: Expr[] = [];
    if (this.matchPunct(')')) return args;
    for (;;) {
      args.push(this.parseExpression());
      if (this.matchPunct(',')) {
        if (this.matchPunct(')')) break;
        continue;
      }
      this.expectPunct(')');
      break;
    }
    return args;
  }

  private parsePrimary(): Expr {
    const token = this.peek();
    if (token.kind === 'number') {
      this.pos++;
      return { kind: 'literal', value: token.number, line: token.line, column: token.column };
    }
    if (token.kind === 'string') {
      this.pos++;
      return { kind: 'literal', value: token.text, line: token.line, column: token.column };
    }
    if (token.kind === 'keyword') {
      if (token.text === 'null' || token.text === 'true' || token.text === 'false') {
        this.pos++;
        const value = token.text === 'null' ? null : token.text === 'true';
        return { kind: 'literal', value, line: token.line, column: token.column };
      }
      if (token.text === 'this') {
        this.pos++;
        return { kind: 'this', line: token.line, column: token.column };
      }
      if (token.text === 'function') {
        this.pos++;
        let name: string | null = null;
        if (this.peek().kind === 'identifier') name = this.next().text;
        const params = this.parseParameters();
        const body = this.parseBlockBody();
        return { kind: 'function', name, params, body, line: token.line, column: token.column };
      }
      this.fail(`unexpected keyword '${token.text}'`, token);
    }
    if (token.kind === 'identifier') {
      this.pos++;
      return { kind: 'identifier', name: token.text, line: token.line, column: token.column };
    }
    if (token.kind === 'punct') {
      if (token.text === '(') {
        this.pos++;
        const inner = this.parseExpression();
        this.expectPunct(')');
        return inner;
      }
      if (token.text === '[') {
        this.pos++;
        const elements: Expr[] = [];
        if (!this.matchPunct(']')) {
          for (;;) {
            elements.push(this.parseExpression());
            if (this.matchPunct(',')) {
              if (this.matchPunct(']')) break;
              continue;
            }
            this.expectPunct(']');
            break;
          }
        }
        return { kind: 'array', elements, line: token.line, column: token.column };
      }
      if (token.text === '{') return this.parseTableLiteral();
      if (token.text === '::') {
        this.pos++;
        const nextToken = this.peek();
        if (nextToken.kind === 'identifier') {
          this.pos++;
          const rootExpr: Expr = { kind: 'root', line: token.line, column: token.column };
          return { kind: 'member', object: rootExpr, property: nextToken.text, line: nextToken.line, column: nextToken.column };
        }
        return { kind: 'root', line: token.line, column: token.column };
      }
    }
    this.fail(`unexpected ${describeToken(token)}`, token);
  }

  private parseTableLiteral(): Expr {
    const open = this.expectPunct('{');
    const entries: TableEntry[] = [];
    while (!this.checkPunct('}')) {
      if (this.peek().kind === 'eof') this.fail("expected '}'", this.peek());
      let entry: TableEntry;
      if (this.matchPunct('[')) {
        const key = this.parseExpression();
        this.expectPunct(']');
        this.expectPunct('=');
        const value = this.parseExpression();
        entry = { computed: true, key, value };
      } else {
        const keyToken = this.peek();
        if (keyToken.kind !== 'identifier' && keyToken.kind !== 'string') {
          this.fail('expected table key', keyToken);
        }
        this.pos++;
        this.expectPunct('=');
        const value = this.parseExpression();
        entry = { computed: false, key: keyToken.text, value };
      }
      entries.push(entry);
      if (this.matchPunct(',') || this.matchPunct(';')) continue;
      if (this.checkPunct('}')) break;
      this.fail("expected ',' or '}' in table literal", this.peek());
    }
    this.expectPunct('}');
    return { kind: 'table', entries, line: open.line, column: open.column };
  }
}
