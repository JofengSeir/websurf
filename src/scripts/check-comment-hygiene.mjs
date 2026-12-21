#!/usr/bin/env node
/**
 * 注释卫生门禁：源码注释只写当前契约，不承载开发历史。
 *
 * 扫描范围：src/、apps/、test/entity-io/、.github/workflows/、.githooks/ 与根 Cargo.toml 中的源码/配置注释；
 * 排除生成物、src/vendor、夹具与构建目录。
 * 拦截项：日期；任务/决定/阶段编号；任务面板与决策文件引用；个人裁定记录；commit/checkpoint 哈希；
 * 仓内 file:line 锚点；Windows 或用户目录绝对路径。
 * 语义类问题（旧实现演变、排障经过、注释掉的代码、过期符号）无法机械判断，按 AGENTS.md §3.2 自查。
 * 用法：node src/scripts/check-comment-hygiene.mjs [--file <path>]
 *   --file 仅检查指定文件（可重复，用于排查和验证规则）。
 * 退出码：0=通过；1=发现违规；2=参数或读取错误。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const JS_EXPR_KEYWORDS = new Set(['return','throw','case','delete','void','typeof','instanceof','in','of','new','yield','await','do','else','extends']);
const JS_LITERAL_KEYWORDS = new Set(['this','true','false','null','super','undefined']);
const REGEX_PREV_PUNCT = new Set(['(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCAN_ROOTS = ['src', 'apps', 'test/entity-io', '.github/workflows', '.github/actions', '.githooks', 'Cargo.toml'];
const SKIP_DIRS = new Set([
  '.git', '.tmp', 'temp', 'node_modules', 'target', 'pkg', 'dist',
  '.dsh', '.workbuddy', '.zcode', '.wasm-pack-cache', '.cargo-home',
]);
const EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.rs', '.css', '.html', '.htm',
  '.toml', '.yml', '.yaml', '.sh', '.ps1', '.cmd', '.bat',
]);

function extractComments(file, text) {
  const base = file.replace(/\\/g, '/').split('/').pop().toLowerCase();
  const out = [];
  if (base === 'pre-commit') {
    scanHash(text, 0, text.length, out);
    return out;
  }
  const dot = base.lastIndexOf('.');
  const ext = dot === -1 ? '' : base.slice(dot + 1);
  if (ext === 'rs') scanRust(text, 0, text.length, out);
  else if (ext === 'css') scanCss(text, 0, text.length, out);
  else if (ext === 'html' || ext === 'htm') scanHtml(text, 0, text.length, out);
  else if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) scanJs(text, 0, false, out);
  else if (ext === 'cmd' || ext === 'bat') scanCmd(text, out);
  else if (['toml', 'yml', 'yaml', 'sh', 'ps1'].includes(ext)) scanHash(text, 0, text.length, out);
  return out;
}

function scanCmd(s, out) {
  const n = s.length;
  let lineStart = 0;
  while (lineStart <= n) {
    let lineEnd = s.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = n;
    let k = lineStart;
    while (k < lineEnd && (s[k] === ' ' || s[k] === '\t')) k++;
    if (s[k] === '@') k++;
    let isComment = false;
    if (s[k] === ':' && s[k + 1] === ':') isComment = true;
    else if (
      (s[k] === 'r' || s[k] === 'R') &&
      (s[k + 1] === 'e' || s[k + 1] === 'E') &&
      (s[k + 2] === 'm' || s[k + 2] === 'M') &&
      (k + 3 >= lineEnd || /\s/.test(s[k + 3]))
    ) isComment = true;
    if (isComment) pushComment(s, out, k, lineEnd, 'cmd');
    lineStart = lineEnd + 1;
    if (lineEnd === n) break;
  }
}

const RULES = [
  {
    id: 'date',
    re: /\b(?:19|20)\d{2}(?:[-/.]\d{1,2}){1,2}\b|\b(?:19|20)\d{2}年\d{1,2}月(?:\d{1,2}日)?/,
    hint: '删除日期，历史归提交记录和文档',
  },
  {
    id: 'ticket',
    re: /\b(?:T|D)-[A-Za-z]?\d+[A-Za-z0-9]*\b|\btask-\d+\b|\bP\d+\s+B\d+\b|\bWave\s+[A-Z]\b/,
    hint: '删除任务、决定或阶段编号，改写为当前契约',
  },
  {
    id: 'commit',
    re: /\bcommit\s+[0-9a-f]{6,40}\b|\b(?:ckpt|checkpoint)\b[^\n]{0,20}\b[0-9a-f]{6,40}\b/i,
    hint: '删除提交或检查点哈希',
  },
  {
    id: 'line-ref',
    re: /(?<![A-Za-z0-9_./-])(?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|css|html|htm|toml|json|yml|yaml|sh|cmd|bat|ps1):\d+(?:-\d+)?\b/,
    hint: '改用当前符号或文件路径，不写行号',
  },
  {
    id: 'board',
    re: /看板|OWNER\.md/,
    hint: '删除任务面板或决策文件引用',
  },
  {
    id: 'owner',
    re: /(?:按|由|经|听)\s*owner\b|\bowner\s*(?:裁定|决定|要求|确认|采用|指定|拍板)|owner\s*20\d{2}/i,
    hint: '删除个人裁定记录，只写当前生效规则',
  },
  {
    id: 'abs-path',
    re: /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s]+|(?<![\w.])\/(?:home|Users|root|mnt)\/[^\s]+/,
    hint: '删除本机绝对路径',
  },
];

function isEligible(rel) {
  if (rel === 'Cargo.toml' || rel === '.githooks/pre-commit') return true;
  if (rel.startsWith('src/vendor/')) return false;
  if (/^apps\/[^/]+\/web\//.test(rel)) {
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    if (base !== 'index.html' && base !== 'styles.css') return false;
  }
  return EXTENSIONS.has(extname(rel).toLowerCase());
}

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('plot-')) continue;
      if (dir === join(ROOT, 'src') && ent.name === 'vendor') continue;
      walk(full, out);
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
}

function collectFiles() {
  const out = [];
  for (const rootRel of SCAN_ROOTS) {
    const full = join(ROOT, rootRel);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out
    .filter((full) => isEligible(relative(ROOT, full).split(sep).join('/')))
    .sort();
}

function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function usageError(message) {
  console.error('[comment-hygiene] ' + message);
  console.error('用法: node src/scripts/check-comment-hygiene.mjs [--file <path>]');
  process.exit(2);
}

const argv = process.argv.slice(2);
let onlyFiles = null;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') {
    console.log('用法: node src/scripts/check-comment-hygiene.mjs [--file <path>]');
    process.exit(0);
  }
  if (arg === '--file') {
    const value = argv[++i];
    if (!value) usageError('--file 缺少路径');
    if (!onlyFiles) onlyFiles = [];
    onlyFiles.push(resolve(process.cwd(), value));
    continue;
  }
  usageError('未知参数: ' + arg);
}

const files = onlyFiles ?? collectFiles();
if (files.length === 0) usageError('没有找到可扫描的文件');

const violations = [];
let scanned = 0;
let commentBlocks = 0;
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    console.error('[comment-hygiene] 读取失败: ' + file + ' (' + error.message + ')');
    process.exit(2);
  }
  scanned++;
  const display = (onlyFiles ? relative(process.cwd(), file) : relative(ROOT, file)).split(sep).join('/');
  const comments = extractComments(file, text);
  commentBlocks += comments.length;
  const starts = lineStartsOf(text);
  for (const comment of comments) {
    const firstLine = lineAt(starts, comment.start);
    const lines = comment.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\r$/, '');
      for (const rule of RULES) {
        if (rule.re.test(line)) {
          violations.push({
            file: display,
            line: firstLine + i,
            rule: rule.id,
            text: line.trim(),
            hint: rule.hint,
          });
        }
      }
    }
  }
}

if (violations.length > 0) {
  const fileCount = new Set(violations.map((v) => v.file)).size;
  for (const v of violations) {
    const excerpt = v.text.length > 160 ? v.text.slice(0, 157) + '...' : v.text;
    console.log('[comment-hygiene] ' + v.file + ':' + v.line + ' [' + v.rule + '] ' + excerpt);
    console.log('  修复: ' + v.hint);
  }
  console.log('[comment-hygiene] FAIL：发现 ' + violations.length + ' 处注释违规（涉及 ' + fileCount + ' 个文件）。规范见 AGENTS.md §3.2。' + '\n');
  process.exit(1);
}

console.log('[comment-hygiene] OK：扫描 ' + scanned + ' 个文件、' + commentBlocks + ' 段注释。');

function pushComment(text, out, start, end, type) {
  out.push({ start, end, type, text: text.slice(start, end) });
}

function scanJs(s, i, stopAtBrace, out, limit = s.length) {
  const n = limit;
  let depth = 0;
  let regexAllowed = true;
  let prevChar = '';
  while (i < n) {
    const c = s[i];
    const d = s[i + 1];
    if (c === '/' && d === '/') {
      const start = i;
      i += 2;
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      pushComment(s, out, start, i, 'line');
      continue;
    }
    if (c === '/' && d === '*') {
      const start = i;
      i += 2;
      while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      pushComment(s, out, start, i, 'block');
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipQuoted(s, i, c);
      regexAllowed = false; prevChar = c; continue;
    }
    if (c === '`') {
      i = skipTemplate(s, i, out);
      regexAllowed = false; prevChar = c; continue;
    }
    if (c === '/' && regexAllowed) {
      const j = skipRegex(s, i);
      if (j !== -1) { i = j; regexAllowed = false; prevChar = '/'; continue; }
    }
    if (c === '{') { depth++; i++; regexAllowed = true; prevChar = c; continue; }
    if (c === '}') {
      if (stopAtBrace && depth === 0) return i + 1;
      if (depth > 0) depth--;
      i++; regexAllowed = false; prevChar = c; continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z_$]/.test(c) || c.charCodeAt(0) > 127) {
      let j = i + 1;
      while (j < n && (/[A-Za-z0-9_$]/.test(s[j]) || s.charCodeAt(j) > 127)) j++;
      const word = s.slice(i, j);
      i = j;
      regexAllowed = JS_EXPR_KEYWORDS.has(word);
      if (JS_LITERAL_KEYWORDS.has(word)) regexAllowed = false;
      prevChar = word;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(s[j])) j++;
      i = j; regexAllowed = false; prevChar = c; continue;
    }
    if (c === ')' || c === ']') { regexAllowed = false; i++; prevChar = c; continue; }
    if ((c === '+' && d === '+') || (c === '-' && d === '-')) { regexAllowed = false; i += 2; prevChar = c + d; continue; }
    if (c === '.' && d === '.' && s[i + 2] === '.') { regexAllowed = false; i += 3; continue; }
    regexAllowed = true;
    if (c === ')' || c === ']') regexAllowed = false;
    prevChar = c;
    i++;
  }
  return i;
}

function skipQuoted(s, i, quote) {
  const n = s.length;
  i++;
  while (i < n) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === quote) return i + 1;
    if (c === '\n' || c === '\r') return i;
    i++;
  }
  return i;
}

function skipTemplate(s, i, out) {
  const n = s.length;
  i++;
  while (i < n) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return i + 1;
    if (c === '$' && s[i + 1] === '{') {
      i = scanJs(s, i + 2, true, out, n);
      continue;
    }
    i++;
  }
  return i;
}

function skipRegex(s, i) {
  const n = s.length;
  let j = i + 1;
  let inClass = false;
  while (j < n) {
    const c = s[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '\n' || c === '\r') return -1;
    if (c === '[') inClass = true;
    else if (c === ']' && inClass) inClass = false;
    else if (c === '/' && !inClass) {
      j++;
      while (j < n && /[a-z]/i.test(s[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

function scanHtml(s, i, n, out) {
  while (i < n) {
    if (s.startsWith('<!--', i)) {
      const start = i;
      const end = s.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      pushComment(s, out, start, i, 'html');
      continue;
    }
    if (s[i] !== '<') { i++; continue; }
    const lower = s.slice(i, i + 12).toLowerCase();
    if (/^<script\b/.test(lower)) {
      const close = s.indexOf('>', i);
      if (close === -1) break;
      const endTag = s.toLowerCase().indexOf('</script', close + 1);
      const contentEnd = endTag === -1 ? n : endTag;
      scanJs(s, close + 1, false, out, contentEnd);
      i = endTag === -1 ? n : s.indexOf('>', endTag) + 1;
      continue;
    }
    if (/^<style\b/.test(lower)) {
      const close = s.indexOf('>', i);
      if (close === -1) break;
      const endTag = s.toLowerCase().indexOf('</style', close + 1);
      const contentEnd = endTag === -1 ? n : endTag;
      scanCss(s, close + 1, contentEnd, out);
      i = endTag === -1 ? n : s.indexOf('>', endTag) + 1;
      continue;
    }
    if (s[i + 1] === '!' || s[i + 1] === '?') {
      const close = s.indexOf('>', i + 2);
      i = close === -1 ? n : close + 1;
      continue;
    }
    const close = s.indexOf('>', i + 1);
    i = close === -1 ? n : close + 1;
  }
}

function scanCss(s, i, end, out) {
  const n = end;
  while (i < n) {
    const c = s[i];
    if (c === '/' && s[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      pushComment(s, out, start, i, 'css');
      continue;
    }
    if (c === '"' || c === "'") { i = skipQuoted(s, i, c); continue; }
    i++;
  }
}

function scanRust(s, i, n, out) {
  while (i < n) {
    const c = s[i];
    if (c === '/' && s[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      pushComment(s, out, start, i, 'line');
      continue;
    }
    if (c === '/' && s[i + 1] === '*') {
      const start = i;
      let depth = 0;
      while (i < n) {
        if (s[i] === '/' && s[i + 1] === '*') { depth++; i += 2; continue; }
        if (s[i] === '*' && s[i + 1] === '/') { depth--; i += 2; if (depth === 0) break; continue; }
        i++;
      }
      pushComment(s, out, start, i, 'block');
      continue;
    }
    // raw string r"...", r#"..."#, br#"..."#
    let j = i;
    if ((c === 'b' || c === 'c') && s[i + 1] === 'r') j = i + 1;
    if (s[j] === 'r') {
      let k = j + 1;
      while (s[k] === '#') k++;
      if (s[k] === '"') {
        const hashes = k - (j + 1);
        const closer = '"' + '#'.repeat(hashes);
        const end = s.indexOf(closer, k + 1);
        i = end === -1 ? n : end + closer.length;
        continue;
      }
    }
    if (c === '"') {
      i++;
      while (i < n) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "'") {
      // char literal vs lifetime
      const next = s[i + 1];
      if (next === '\\') {
        let k = i + 2;
        while (k < n && k < i + 12 && s[k] !== "'" && s[k] !== '\n') k++;
        if (s[k] === "'") { i = k + 1; continue; }
      } else {
        let k = i + 1;
        while (k < n && k < i + 6 && s[k] !== "'" && s[k] !== '\n') k++;
        if (k < n && s[k] === "'" && k > i + 1) { i = k + 1; continue; }
      }
      i++;
      continue;
    }
    i++;
  }
}

function scanHash(s, i, n, out) {
  // Line-based # comments for TOML/YAML/SH, ignoring # inside quotes.
  let lineStart = 0;
  while (lineStart <= n) {
    let lineEnd = s.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = n;
    let quote = null;
    for (let k = lineStart; k < lineEnd; k++) {
      const c = s[k];
      if (quote) {
        if (c === '\\' && quote === '"') { k++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"') { quote = '"'; continue; }
      if (c === "'") { quote = "'"; continue; }
      if (c === '#') {
        pushComment(s, out, k, lineEnd, 'hash');
        break;
      }
    }
    lineStart = lineEnd + 1;
    if (lineEnd === n) break;
  }
}

