#!/usr/bin/env node
/**
 * 解耦架构守护门禁（单一权威）：
 * 1. 零反向依赖：`src/` 下所有 `.ts` 严禁 import `apps/` 下任何文件；
 * 2. 零转发空壳：`apps/{debug,game,viewer}/src/` 下所有 `.ts` 严禁纯 `export ... from` 转发壳文件；
 * 3. debug 面板控件 100% 接线：`apps/debug/web/index.html` 中所有交互控件 ID 必须在源码中存在引用；
 * 4. 统一内核单源化：`render-worker-core.ts`、`frame-probe.ts`、`savepoint.ts`、`renderer-main-base.ts`
 *    必须位于 `src/`，且 `apps/game/src/worker/render-worker.ts` 保持薄入口（≤ 40 行）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APPS = ['debug', 'game', 'viewer'];
const failures = [];

function walkTs(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === 'pkg' || ent.name === 'dist') continue;
      walkTs(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .trim();
}

// 1. Zero reverse imports (src -> apps)
const srcTsFiles = walkTs(join(REPO, 'src'));
const reverseImportRe = /\bfrom\s+['"][^'"]*(?:^|\/)apps\//;
for (const file of srcTsFiles) {
  const txt = readFileSync(file, 'utf8');
  const lines = txt.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\/\/.*$/, '');
    if (reverseImportRe.test(line)) {
      failures.push(`[reverse-import] ${relative(REPO, file)}:${i + 1} 反向引用了 apps/: ${lines[i].trim()}`);
    }
  }
}

// 2. Zero pure re-export forwarding shells in apps/*/src
for (const app of APPS) {
  const files = walkTs(join(REPO, 'apps', app, 'src'));
  for (const file of files) {
    const body = stripComments(readFileSync(file, 'utf8'));
    if (!body) continue;
    const stmts = body
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const allReExports =
      stmts.length > 0 &&
      stmts.every((s) => /^export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+['"][^'"]+['"]$/.test(s));
    if (allReExports) {
      failures.push(`[forwarding-shell] ${relative(REPO, file)} 是纯转发空壳（请直接从 src/ 导入）`);
    }
  }
}

// 3. Debug panel HTML interactive controls 100% referenced in TS
const debugHtmlPath = join(REPO, 'apps/debug/web/index.html');
if (existsSync(debugHtmlPath)) {
  const html = readFileSync(debugHtmlPath, 'utf8');
  const controlIds = new Set();
  for (const m of html.matchAll(/<(?:input|select|button|textarea)\b[^>]*\bid="([^"]+)"/g)) {
    controlIds.add(m[1]);
  }
  const searchFiles = [
    ...walkTs(join(REPO, 'apps/debug/src')),
    ...walkTs(join(REPO, 'src/renderer-shared/config')),
    ...walkTs(join(REPO, 'src/debug-tools')),
    ...walkTs(join(REPO, 'src/ts-shared/app')),
    ...walkTs(join(REPO, 'src/ts-shared/gameplay')),
    ...walkTs(join(REPO, 'src/ts-shared/input')),
  ];
  const corpus = searchFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
  for (const id of controlIds) {
    if (!corpus.includes(`'${id}'`) && !corpus.includes(`"${id}"`) && !corpus.includes(`#${id}`)) {
      failures.push(`[orphan-control] apps/debug/web/index.html 中的交互控件 #${id} 在 TS 中无任何引用`);
    }
  }
}

// 4. Unified core single-source invariants
const requiredCoreFiles = [
  'src/renderer-shared/worker/render-worker-core.ts',
  'src/renderer-shared/render/frame-probe.ts',
  'src/ts-shared/gameplay/savepoint.ts',
  'src/ts-shared/app/renderer-main-base.ts',
  'src/ts-shared/app/dom-helpers.ts',
  'src/ts-shared/coords.ts',
  'src/wasm-core/coords.rs',
  'src/wasm-core/vbsp/dialects/mod.rs',
  'src/wasm-core/vbsp/dialects/css.rs',
  'src/wasm-core/vbsp/dialects/csgo.rs',
];
for (const rel of requiredCoreFiles) {
  if (!existsSync(join(REPO, rel))) {
    failures.push(`[missing-core] 统一内核文件缺失: ${rel}`);
  }
}
const gameRwPath = join(REPO, 'apps/game/src/worker/render-worker.ts');
if (existsSync(gameRwPath)) {
  const lineCount = readFileSync(gameRwPath, 'utf8').split(/\r?\n/).length;
  if (lineCount > 40) {
    failures.push(`[thick-entry] apps/game/src/worker/render-worker.ts 共 ${lineCount} 行（上限 40 行，核心逻辑应留在 src/renderer-shared/worker/render-worker-core.ts）`);
  }
}

if (failures.length > 0) {
  console.error(`[check-architecture] FAIL（${failures.length} 项违规）：`);
  for (const msg of failures) console.error(`  - ${msg}`);
  process.exit(1);
}

console.log(
  `[check-architecture] OK：0 反向依赖（扫描 src ${srcTsFiles.length} 个 TS 文件）、0 转发空壳、debug 面板控件 100% 接线、统一内核单源就位。`,
);
