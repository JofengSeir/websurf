#!/usr/bin/env node
/**
 * 仓库基础设施与工作流自检门禁（L1，零外部依赖）：
 *   1. `.github/workflows/*.yml` 与 `.github/actions/ * /action.yml` 的 YAML 结构、复合 action shell、
 *      `ci-gates.yml` 必需 job 与 Cargo cache key 唯一性、工作流引用脚本存在性、以及本地 L1/L2 门禁同步；
 *   2. `staged-rules.mjs` 的 `isGeneratedPath` 正反样本自测（含 docs 白名单）与已跟踪文件零误杀扫描；
 *   3. 已跟踪 Windows 脚本（`.cmd`/`.bat`/`.ps1`）纯 ASCII + 纯 CRLF 检查；
 *   4. 根与三端 `package.json` 及 `gates.mjs` 引用的 `.mjs` 目标文件存在性检查；
 *   5. tracked/staged Markdown 相对链接/锚点目标入库与 `docs/` 状态标签检查（只认 index 目标）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { L1_STATIC_GATES, L2_LOGIC_TESTS, buildTsBundleSteps } from './lib/gates.mjs';
import { DOCS_TRACKED_ALLOW, SCRIPT_EXT, isGeneratedPath } from './lib/staged-rules.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APPS = ['debug', 'game', 'viewer'];
const violations = [];
const fail = (msg) => violations.push(msg);

function listFiles(dir, extRe) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, extRe));
    else if (ent.isFile() && extRe.test(ent.name)) out.push(full);
  }
  return out.sort();
}

function getTrackedFiles() {
  if (!existsSync(join(REPO, '.git'))) return null;
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    return out.split('\0').filter(Boolean);
  } catch (err) {
    const reason = err && typeof err.code === 'string'
      ? `${err.code}: ${err.message}`
      : `exit ${err?.status ?? 'unknown'}: ${(err?.stderr || err?.message || '').toString().trim()}`;
    fail(`无法运行 git ls-files（${reason}），拒绝静默跳过已跟踪文件扫描`);
    return null;
  }
}

// ── 1) Workflow & Composite Action YAML 校验 ──────────────────────────────────
function parseYamlStepsAndBlocks(rel, text, isComposite) {
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = -1;
  let inSteps = false;
  let stepsIndent = -1;
  let stepItemIndent = -1;
  let currentStep = null;
  const steps = [];
  const jobIds = new Set();
  let inJobs = false;
  let jobsIndent = -1;
  let jobEntryIndent = -1;
  const cargoCacheKeys = [];

  const flushStep = () => {
    if (currentStep) {
      steps.push(currentStep);
      currentStep = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const lineNo = i + 1;
    if (/^ *\t/.test(raw)) {
      fail(`${rel}:${lineNo}: YAML 禁止使用 Tab 缩进`);
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const indent = raw.match(/^ */)[0].length;
    if (inBlock) {
      if (indent > blockIndent) continue;
      inBlock = false;
      blockIndent = -1;
    }
    if (trimmed.startsWith('#')) continue;

    if (/^jobs\s*:\s*$/.test(trimmed)) {
      inJobs = true;
      jobsIndent = indent;
      jobEntryIndent = -1;
    } else if (inJobs) {
      if (indent <= jobsIndent) {
        inJobs = false;
        jobEntryIndent = -1;
      } else {
        if (jobEntryIndent === -1) jobEntryIndent = indent;
        if (indent === jobEntryIndent) {
          const jm = /^([A-Za-z0-9_-]+)\s*:/.exec(trimmed);
          if (jm) jobIds.add(jm[1]);
        }
      }
    }

    if (/^(?:cache-cargo-key|key)\s*:\s*wasm-/.test(trimmed)) {
      cargoCacheKeys.push({ lineNo, value: trimmed.split(':').slice(1).join(':').trim() });
    }

    if (/^steps\s*:\s*$/.test(trimmed)) {
      flushStep();
      inSteps = true;
      stepsIndent = indent;
      stepItemIndent = -1;
      continue;
    }

    if (inSteps) {
      if (indent <= stepsIndent && !trimmed.startsWith('-')) {
        flushStep();
        inSteps = false;
        stepsIndent = -1;
        stepItemIndent = -1;
      } else {
        const isListStart = /^-\s+/.test(trimmed) || trimmed === '-';
        if (isListStart && (stepItemIndent === -1 || indent <= stepItemIndent)) {
          flushStep();
          stepItemIndent = indent;
          currentStep = { lineNo, hasUses: false, hasRun: false, hasShell: false, usesTarget: null };
          const afterDash = trimmed.slice(1).trim();
          if (afterDash) {
            if (/^uses\s*:/.test(afterDash)) {
              currentStep.hasUses = true;
              currentStep.usesTarget = afterDash.replace(/^uses\s*:\s*/, '').trim();
            } else if (/^run\s*:/.test(afterDash)) {
              currentStep.hasRun = true;
            } else if (/^shell\s*:/.test(afterDash)) {
              currentStep.hasShell = true;
            }
            if (/:\s*[|>][+-]?\s*$/.test(afterDash)) {
              inBlock = true;
              blockIndent = indent;
            }
            continue;
          }
        } else if (currentStep && indent > stepItemIndent) {
          if (/^uses\s*:/.test(trimmed)) {
            currentStep.hasUses = true;
            currentStep.usesTarget = trimmed.replace(/^uses\s*:\s*/, '').trim();
          } else if (/^run\s*:/.test(trimmed)) {
            currentStep.hasRun = true;
          } else if (/^shell\s*:/.test(trimmed)) {
            currentStep.hasShell = true;
          }
        }
      }
    }

    if (/:\s*[|>][+-]?\s*$/.test(trimmed)) {
      inBlock = true;
      blockIndent = indent;
    }
  }
  flushStep();

  for (const s of steps) {
    if (!s.hasUses && !s.hasRun) {
      fail(`${rel}:${s.lineNo}: step 既没有 uses 也没有 run`);
    }
    if (s.hasUses && (s.hasRun || s.hasShell)) {
      fail(`${rel}:${s.lineNo}: step 同时包含 uses 与 run/shell（疑似 YAML 合并错位）`);
    }
    if (isComposite && s.hasRun && !s.hasShell) {
      fail(`${rel}:${s.lineNo}: composite action 的 run step 必须显式指定 shell`);
    }
    if (s.usesTarget && s.usesTarget.startsWith('./.github/actions/')) {
      const actionDir = join(REPO, s.usesTarget.slice(2));
      if (!existsSync(join(actionDir, 'action.yml')) && !existsSync(join(actionDir, 'action.yaml'))) {
        fail(`${rel}:${s.lineNo}: 引用的复合 action 不存在: ${s.usesTarget}`);
      }
    }
  }

  for (const m of text.matchAll(/(?:src\/scripts|apps\/[^/\s'"]+\/scripts)\/[A-Za-z0-9._/-]+\.mjs/g)) {
    const scriptRel = m[0];
    if (!existsSync(join(REPO, scriptRel))) {
      fail(`${rel}: 引用的脚本不存在: ${scriptRel}`);
    }
  }

  return { jobIds, cargoCacheKeys, stepCount: steps.length };
}

const workflowFiles = listFiles(join(REPO, '.github', 'workflows'), /\.ya?ml$/i);
const actionFiles = listFiles(join(REPO, '.github', 'actions'), /^action\.ya?ml$/i);
let yamlChecked = 0;

for (const file of [...workflowFiles, ...actionFiles]) {
  const rel = relative(REPO, file).replace(/\\/g, '/');
  const isComposite = rel.startsWith('.github/actions/');
  const text = readFileSync(file, 'utf8');
  const parsed = parseYamlStepsAndBlocks(rel, text, isComposite);
  yamlChecked++;

  if (rel === '.github/workflows/ci-gates.yml') {
    const requiredJobs = [
      'rust-unit-tests', 'wasm-core-tests', 'source-contract', 'render-parity',
      'ts-typecheck', 'debug-gates', 'game-gates', 'glb-parity',
    ];
    for (const j of requiredJobs) {
      if (!parsed.jobIds.has(j)) {
        fail(`${rel}: 缺少必需 job "${j}"`);
      }
    }
    const seenKeys = new Map();
    for (const k of parsed.cargoCacheKeys) {
      if (seenKeys.has(k.value)) {
        fail(`${rel}:${k.lineNo}: Cargo cache key 与行 ${seenKeys.get(k.value)} 重复: ${k.value}`);
      } else {
        seenKeys.set(k.value, k.lineNo);
      }
    }
    for (const gate of [...L1_STATIC_GATES, ...L2_LOGIC_TESTS]) {
      const scriptName = basename(gate.args[0]);
      if (!text.includes(scriptName)) {
        fail(`${rel}: 本地门禁 ${gate.id} (${scriptName}) 未在 ci-gates.yml 中调用`);
      }
    }
  }
}

// ── 2) precheck-staged 规则正反样本自测 + 已跟踪文件扫描 ──────────────────────
const positiveSamples = [
  'apps/debug/pkg/websurf_wasm.js',
  'apps/game/dist/index.html',
  'apps/game/web/app.js',
  'apps/game/web/worker.js',
  'apps/game/web/render-worker.js',
  'apps/game/web/websurf_wasm.js',
  'apps/viewer/web/websurf_viewer_wasm.js',
  'apps/game/web/websurf_wasm_bg.wasm',
  'apps/game/web/websurf_wasm.d.ts',
  'apps/game/web/textures.mtz',
  'apps/game/web/vmts.json',
  'apps/game/web/coi-serviceworker.js',
  '.wasm-pack-cache/wasm-opt/bin/wasm-opt.exe',
  '.tmp/test.log',
  '.dsh/config.json',
  'TODO.md',
  'OWNER.md',
  'docs/guide.md',
];
const negativeSamples = [
  'src/web/coi-serviceworker.js',
  'src/web/index.html',
  'src/materials/textures.mtz',
  'apps/game/web/index.html',
  'apps/game/web/styles.css',
  'AGENTS.md',
  'README.md',
  ...DOCS_TRACKED_ALLOW,
];

for (const sample of positiveSamples) {
  if (!isGeneratedPath(sample)) {
    fail(`staged-rules.mjs isGeneratedPath 未命中生成物/非白名单 docs 正样本: ${sample}`);
  }
}
for (const sample of negativeSamples) {
  if (isGeneratedPath(sample)) {
    fail(`staged-rules.mjs isGeneratedPath 误杀源码或白名单 docs 负样本: ${sample}`);
  }
}

const tracked = getTrackedFiles();
if (tracked) {
  for (const f of tracked) {
    if (isGeneratedPath(f)) {
      fail(`已跟踪文件命中 isGeneratedPath 规则（误杀或生成物入库）: ${f}`);
    }
  }
}

// ── 3) Windows 脚本纯 ASCII + CRLF 检查 ───────────────────────────────────────
const winScripts = tracked
  ? tracked.filter((f) => SCRIPT_EXT.test(f) && existsSync(join(REPO, f)))
  : [
      ...listFiles(join(REPO, 'src', 'scripts'), SCRIPT_EXT),
      ...listFiles(join(REPO, 'apps'), SCRIPT_EXT),
    ].map((p) => relative(REPO, p).replace(/\\/g, '/'));

for (const rel of winScripts) {
  const buf = readFileSync(join(REPO, rel));
  let line = 1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0a) {
      if (i === 0 || buf[i - 1] !== 0x0d) {
        fail(`${rel}:${line}: 行尾是 LF（.cmd/.bat/.ps1 必须 CRLF）`);
        break;
      }
      line++;
      continue;
    }
    if (b > 0x7f) {
      fail(`${rel}:${line}: 含非 ASCII 字节 0x${b.toString(16)}`);
      break;
    }
  }
}

// ── 4) package.json 与 gates.mjs 脚本目标完整性 ───────────────────────────────
const pkgDirs = [REPO, ...APPS.map((a) => join(REPO, 'apps', a))];
let pkgScriptTargets = 0;
for (const dir of pkgDirs) {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) {
    fail(`缺少 package.json: ${relative(REPO, pkgPath)}`);
    continue;
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const relPkg = relative(REPO, pkgPath).replace(/\\/g, '/');
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    const cmdStr = String(cmd);
    const cdMatch = /^\s*cd\s+([^\s&]+)\s*&&/.exec(cmdStr);
    const baseDir = cdMatch ? join(dir, cdMatch[1]) : dir;
    for (const m of cmdStr.matchAll(/\bnode\s+([^\s'"]+\.mjs)\b/g)) {
      const target = join(baseDir, m[1]);
      pkgScriptTargets++;
      if (!existsSync(target) || !statSync(target).isFile()) {
        fail(`${relPkg} scripts.${name} 引用的脚本不存在: ${m[1]}`);
      }
    }
  }
}
for (const step of [...L1_STATIC_GATES, ...L2_LOGIC_TESTS, ...buildTsBundleSteps()]) {
  if (step.kind === 'node') {
    const target = join(REPO, step.args[0]);
    pkgScriptTargets++;
    if (!existsSync(target) || !statSync(target).isFile()) {
      fail(`gates.mjs ${step.id} 引用的脚本不存在: ${step.args[0]}`);
    }
  }
}

// ── 5) tracked Markdown 链接、锚点与文档状态标签 ──────────────────────────────
function markdownSlug(text) {
  return text.trim().toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[`*\[\]_]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function markdownAnchors(text) {
  const anchors = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:~~~|```)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const base = markdownSlug(match[1]);
    const count = counts.get(base) || 0;
    counts.set(base, count + 1);
    anchors.add(count ? `${base}-${count}` : base);
  }
  return anchors;
}

function checkMarkdownDocs() {
  if (!existsSync(join(REPO, '.git'))) return 0;
  let files;
  try {
    // 只认已进入 index 的文件（tracked 或已 staged）；未跟踪文档不能作为链接目标放绿。
    const out = execFileSync('git', ['ls-files', '-z', '--cached'], {
      cwd: REPO, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    });
    files = out.split('\0').filter(Boolean).map((file) => file.replace(/\\/g, '/'));
  } catch (err) {
    fail(`Markdown 检查无法枚举 tracked/staged 文件：${(err?.message || String(err)).trim()}`);
    return 0;
  }
  const trackedSet = new Set(files);
  const trackedDirectory = (target) => {
    const prefix = `${target}/`;
    for (const file of trackedSet) if (file.startsWith(prefix)) return true;
    return false;
  };
  const anchorCache = new Map();
  const anchorsAt = (absolute) => {
    if (!anchorCache.has(absolute)) anchorCache.set(absolute, markdownAnchors(readFileSync(absolute, 'utf8')));
    return anchorCache.get(absolute);
  };

  for (const file of files) {
    if (!file.startsWith('docs/') || !file.endsWith('.md') || file === 'docs/README.md') continue;
    const absolute = join(REPO, file);
    if (!existsSync(absolute)) continue;
    const head = readFileSync(absolute, 'utf8').split(/\r?\n/).slice(0, 30).join('\n');
    if (!/\b(?:current|historical-snapshot|archived-design)\b/.test(head)) {
      fail(`${file}: docs 文档头部缺 current / historical-snapshot / archived-design 状态标签`);
    }
  }

  let linkCount = 0;
  const markdownFiles = files.filter((file) => file.toLowerCase().endsWith('.md') && existsSync(join(REPO, file)));
  for (const file of markdownFiles) {
    const sourceAbs = join(REPO, file);
    let inFence = false;
    const lines = readFileSync(sourceAbs, 'utf8').split(/\r?\n/).map((line) => {
      if (/^\s*(?:~~~|```)/.test(line)) { inFence = !inFence; return ''; }
      return inFence ? '' : line;
    });
    for (let index = 0; index < lines.length; index += 1) {
      for (const match of lines[index].matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const raw = match[1].trim().split(/\s+["']/)[0].replace(/^<|>$/g, '');
        if (!raw || /^(?:https?:|mailto:|data:)/i.test(raw)) continue;
        const [rawPath, rawAnchor = ''] = raw.split('#');
        if (!rawPath && !rawAnchor) continue;
        let decodedPath = rawPath;
        let anchor = rawAnchor;
        try { decodedPath = decodeURI(rawPath); anchor = decodeURI(rawAnchor); } catch { /* 按原始字符串检查 */ }
        const absolute = !rawPath
          ? sourceAbs
          : rawPath.startsWith('/') ? resolve(REPO, decodedPath.replace(/^\/+/, '')) : resolve(dirname(sourceAbs), decodedPath);
        const target = relative(REPO, absolute).replace(/\\/g, '/');
        linkCount += 1;
        if (!existsSync(absolute)) {
          fail(`${file}:${index + 1}: Markdown 链接目标不存在：${raw}`);
          continue;
        }
        const targetTracked = statSync(absolute).isDirectory() ? trackedDirectory(target) : trackedSet.has(target);
        if (!targetTracked) {
          fail(`${file}:${index + 1}: Markdown 链接目标不在 tracked 集合（本机 ignored 文件不能作为 tracked 文档依赖）：${raw}`);
          continue;
        }
        if (anchor && statSync(absolute).isFile() && !anchorsAt(absolute).has(anchor)) {
          fail(`${file}:${index + 1}: Markdown 链接锚点不存在：${raw}`);
        }
      }
    }
  }
  return linkCount;
}

const docLinks = checkMarkdownDocs();

if (violations.length > 0) {
  console.error(`[repo-infra] FAIL（${violations.length} 项违规）：`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(
  `[repo-infra] OK：${yamlChecked} 份工作流/Action 校验通过、precheck 规则自测通过（${tracked ? tracked.length : 0} 跟踪文件 0 误杀）、` +
  `${winScripts.length} 个 Windows 脚本（ASCII+CRLF）、${pkgScriptTargets} 个脚本入口、${docLinks} 条 Markdown 链接/锚点检查就位。`,
);
