/** Squirrel 子集词法分析：把源码切成带行列号的 token，不执行源码或宿主代码。 */

import { VScriptSyntaxError } from './errors.js';

export type TokenKind = 'number' | 'string' | 'identifier' | 'keyword' | 'punct' | 'eof';

export interface Token {
  kind: TokenKind;
  /** 标识符与标点的原文、字符串解码后的值、数字字面量原文。 */
  text: string;
  /** 仅 number token 有效。 */
  number: number;
  line: number;
  column: number;
}

const KEYWORDS = new Set([
  'local', 'var', 'const', 'function', 'if', 'else', 'while', 'do', 'for', 'foreach', 'in',
  'return', 'break', 'continue', 'null', 'true', 'false', 'this', 'typeof',
]);

const PUNCTUATORS = [
  '>>>=', '>>>', '<<=', '>>=',
  '<-', '<=', '>=', '==', '!=', '&&', '||', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '::',
  '(', ')', '[', ']', '{', '}', ',', ';', '.', ':', '?',
  '+', '-', '*', '/', '%', '=', '<', '>', '!', '~', '&', '|', '^',
];

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isHexDigit(ch: string): boolean {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

/**
 * 把源码转成 token 序列；maxTokens 超限时抛 VScriptSyntaxError。
 * 支持 // 与 # 行注释、块注释、单双引号转义字符串与 @"..." 原样字符串。
 */
export function tokenize(source: string, maxTokens = 131072): Token[] {
  const tokens: Token[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let column = 1;

  if (source.charCodeAt(0) === 0xfeff) i = 1;

  const push = (kind: TokenKind, text: string, startLine: number, startColumn: number, number = 0): void => {
    if (tokens.length >= maxTokens) {
      throw new VScriptSyntaxError(`token limit exceeded (${maxTokens})`, startLine, startColumn);
    }
    tokens.push({ kind, text, number, line: startLine, column: startColumn });
  };

  const advanceNewline = (): void => {
    if (source[i] === '\r') {
      i++;
      if (source[i] === '\n') i++;
    } else {
      i++;
    }
    line++;
    column = 1;
  };

  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') {
      i++; column++;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      advanceNewline();
      continue;
    }
    if (ch === '#') {
      while (i < n && source[i] !== '\n' && source[i] !== '\r') { i++; column++; }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2; column += 2;
      while (i < n && source[i] !== '\n' && source[i] !== '\r') { i++; column++; }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const commentLine = line;
      const commentColumn = column;
      i += 2; column += 2;
      let closed = false;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2; column += 2; closed = true; break;
        }
        if (source[i] === '\n' || source[i] === '\r') advanceNewline();
        else { i++; column++; }
      }
      if (!closed) throw new VScriptSyntaxError('unterminated block comment', commentLine, commentColumn);
      continue;
    }

    const startLine = line;
    const startColumn = column;

    if (ch === '@' && source[i + 1] === '"') {
      i += 2; column += 2;
      let text = '';
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === '"') {
          if (source[i + 1] === '"') { text += '"'; i += 2; column += 2; continue; }
          i++; column++; closed = true; break;
        }
        if (c === '\n' || c === '\r') {
          text += '\n';
          advanceNewline();
        } else {
          text += c; i++; column++;
        }
      }
      if (!closed) throw new VScriptSyntaxError('unterminated verbatim string', startLine, startColumn);
      push('string', text, startLine, startColumn);
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++; column++;
      let text = '';
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === quote) { i++; column++; closed = true; break; }
        if (c === '\n' || c === '\r') {
          throw new VScriptSyntaxError('unterminated string literal', startLine, startColumn);
        }
        if (c === '\\') {
          i++; column++;
          if (i >= n) break;
          const esc = source[i];
          i++; column++;
          switch (esc) {
            case 'n': text += '\n'; break;
            case 'r': text += '\r'; break;
            case 't': text += '\t'; break;
            case 'a': text += '\x07'; break;
            case 'b': text += '\b'; break;
            case 'f': text += '\f'; break;
            case 'v': text += '\v'; break;
            case '0': text += '\0'; break;
            case '\\': text += '\\'; break;
            case '"': text += '"'; break;
            case "'": text += "'"; break;
            case 'x': {
              const hex = source.slice(i, i + 2);
              if (hex.length < 2 || !isHexDigit(hex[0]) || !isHexDigit(hex[1])) {
                throw new VScriptSyntaxError('invalid hex escape', line, column);
              }
              text += String.fromCharCode(parseInt(hex, 16));
              i += 2; column += 2;
              break;
            }
            case 'u': {
              const hex = source.slice(i, i + 4);
              if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
                throw new VScriptSyntaxError('invalid unicode escape', line, column);
              }
              text += String.fromCharCode(parseInt(hex, 16));
              i += 4; column += 4;
              break;
            }
            default: text += esc; break;
          }
          continue;
        }
        text += c; i++; column++;
      }
      if (!closed) throw new VScriptSyntaxError('unterminated string literal', startLine, startColumn);
      push('string', text, startLine, startColumn);
      continue;
    }

    if (isDigit(ch) || (ch === '.' && isDigit(source[i + 1] ?? ''))) {
      const start = i;
      let value: number;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2; column += 2;
        const digitsStart = i;
        while (i < n && isHexDigit(source[i])) { i++; column++; }
        if (i === digitsStart) throw new VScriptSyntaxError('invalid hexadecimal literal', startLine, startColumn);
        value = parseInt(source.slice(start + 2, i), 16);
      } else {
        while (i < n && isDigit(source[i])) { i++; column++; }
        if (source[i] === '.') {
          i++; column++;
          while (i < n && isDigit(source[i])) { i++; column++; }
        }
        if (source[i] === 'e' || source[i] === 'E') {
          i++; column++;
          if (source[i] === '+' || source[i] === '-') { i++; column++; }
          const expStart = i;
          while (i < n && isDigit(source[i])) { i++; column++; }
          if (i === expStart) throw new VScriptSyntaxError('invalid exponent in number literal', startLine, startColumn);
        }
        value = Number(source.slice(start, i));
      }
      if (i < n && isIdentStart(source[i] ?? '')) {
        throw new VScriptSyntaxError('invalid number literal', startLine, startColumn);
      }
      if (!Number.isFinite(value)) {
        throw new VScriptSyntaxError('number literal is not finite', startLine, startColumn);
      }
      push('number', source.slice(start, i), startLine, startColumn, value);
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      while (i < n && isIdentPart(source[i] ?? '')) { i++; column++; }
      const word = source.slice(start, i);
      push(KEYWORDS.has(word) ? 'keyword' : 'identifier', word, startLine, startColumn);
      continue;
    }

    let matched: string | null = null;
    for (const p of PUNCTUATORS) {
      if (source.startsWith(p, i)) { matched = p; break; }
    }
    if (matched === null) {
      throw new VScriptSyntaxError(`unexpected character '${ch}'`, startLine, startColumn);
    }
    i += matched.length; column += matched.length;
    push('punct', matched, startLine, startColumn);
  }

  push('eof', '', line, column);
  return tokens;
}
