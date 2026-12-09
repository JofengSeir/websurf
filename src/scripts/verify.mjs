#!/usr/bin/env node
/**
 * 仓库统一分层校验器：按 L1（静态架构/契约）→ L2（逻辑单测）→ L3（类型/打包）→ L4（Rust/WASM）
 * 分层调度；同层无副作用门禁自动并行执行并汇总全量报告，替代割裂的串行脚本长链。
 *
 * 用法：
 *   node src/scripts/verify.mjs <arch|gates|fast|ts|rust|full> [--list] [--skip-wasm] [--continue] [--serial]
 *   npm run verify:arch   # L1 静态架构与契约门禁（全并行，<1s）
 *   npm run verify:gates  # L1 + L2 全部门禁与 TS 单测（全并行，~1.5s）
 *   npm run verify:fast   # L1 + L2 + 三端 typecheck（无 pkg 时传 --skip-wasm 自动跳过未生成 wasm 类型）
 *   npm run verify:ts     # 三端 build:ts + L1 + L2 + 共享产物指纹
 *   npm run verify:rust   # websurf-phys + websurf-wasm-core 宿主机单测
 *   npm run verify:full   # rust + wasm + check:api + ts + L1 + L2 + GLB 门禁
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  APPS,
  L1_STATIC_GATES,
  L2_LOGIC_TESTS,
  buildTsBundleSteps,
  buildTypecheckSteps,
} from './lib/gates.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROFILES = ['arch', 'gates', 'fast', 'ts', 'rust', 'full'];

const argv = process.argv.slice(2);
const profile = argv.find((a) => !a.startsWith('-'));
const listOnly = argv.includes('--list');
const skipWasm = argv.includes('--skip-wasm');
const keepGoing = argv.includes('--continue');
const serial = argv.includes('--serial');

if (!profile || !PROFILES.includes(profile)) {
  console.error('用法: node src/scripts/verify.mjs <arch|gates|fast|ts|rust|full> [--list] [--skip-wasm] [--continue] [--serial]');
  process.exit(1);
}

function findCacheBinaryDir(repoRoot, binName) {
  const cacheRoot = join(repoRoot, '.wasm-pack-cache');
  if (!existsSync(cacheRoot)) return null;
  const exeName = process.platform === 'win32' ? `${binName}.exe` : binName;
  const stack = [cacheRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isFile() && ent.name.toLowerCase() === exeName) return dir;
      if (ent.isDirectory()) stack.push(full);
    }
  }
  return null;
}

function findOnPath(binName) {
  const exeName = process.platform === 'win32' ? `${binName}.exe` : binName;
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, exeName))) return dir;
  }
  return null;
}

function detectWasmCoreCargoArgs() {
  if (process.platform === 'win32') {
    const res = spawnSync('rustup', ['toolchain', 'list'], { cwd: REPO, encoding: 'utf8', windowsHide: true });
    if (res.status === 0 && /stable-x86_64-pc-windows-msvc/.test(res.stdout ?? '')) {
      return ['+stable-x86_64-pc-windows-msvc', 'test', '-p', 'websurf-wasm-core'];
    }
  }
  return ['test', '-p', 'websurf-wasm-core'];
}

function buildPhases(name) {
  const rustPhase = {
    name: 'L4 Rust 单测',
    parallel: false,
    steps: [
      { id: 'cargo-phys', kind: 'cargo', label: 'cargo test -p websurf-phys', args: ['test', '-p', 'websurf-phys'] },
      { id: 'cargo-phys-debug', kind: 'cargo', label: 'cargo test -p websurf-phys --features phys-debug', args: ['test', '-p', 'websurf-phys', '--features', 'phys-debug'] },
      { id: 'cargo-wasm-core', kind: 'cargo', label: 'cargo test -p websurf-wasm-core (host)', args: detectWasmCoreCargoArgs(), isWasmCoreHost: true },
    ],
  };
  const l1Phase = { name: 'L1 静态架构与契约门禁', parallel: !serial, steps: L1_STATIC_GATES };
  const l2Phase = { name: 'L2 TS 单测与实体行为', parallel: !serial, steps: L2_LOGIC_TESTS };
  const l3TypecheckPhase = { name: 'L3 三端 TypeScript 类型检查', parallel: !serial, steps: buildTypecheckSteps() };
  const l3BuildPhase = { name: 'L3 三端构建与共享产物指纹', parallel: false, steps: buildTsBundleSteps() };

  if (name === 'arch') return [l1Phase];
  if (name === 'gates') return [l1Phase, l2Phase];
  if (name === 'rust') return [rustPhase];
  if (name === 'fast') return [l1Phase, l2Phase, l3TypecheckPhase];
  if (name === 'ts') return [l3BuildPhase, l1Phase, l2Phase];

  const wasmBuildSteps = skipWasm
    ? []
    : APPS.map((app) => ({
        id: `build-wasm-${app}`,
        kind: 'npm',
        label: `apps/${app} build:wasm`,
        args: ['--prefix', `apps/${app}`, 'run', 'build:wasm'],
        needsWasmCache: true,
      }));
  const wasmApiSteps = APPS.map((app) => ({
    id: `check-api-${app}`,
    kind: 'npm',
    label: `apps/${app} check:api`,
    args: ['--prefix', `apps/${app}`, 'run', 'check:api'],
  }));
  return [
    rustPhase,
    ...(wasmBuildSteps.length ? [{ name: 'L4 三端 WASM 构建', parallel: false, steps: wasmBuildSteps }] : []),
    { name: 'L4 三端 WASM API 契约', parallel: !serial, steps: wasmApiSteps },
    l3BuildPhase,
    l1Phase,
    l2Phase,
    {
      name: 'L4 三端 GLB 一致性',
      parallel: false,
      steps: [{ id: 'glb-parity', kind: 'node', label: 'Three-end GLB parity (check-glb-parity.mjs)', args: ['src/scripts/check-glb-parity.mjs'] }],
    },
  ];
}

const wasmBindgenDir = findCacheBinaryDir(REPO, 'wasm-bindgen');
const wasmOptDir = findCacheBinaryDir(REPO, 'wasm-opt') ?? findOnPath('wasm-opt');
const phases = buildPhases(profile);
const allSteps = phases.flatMap((p) => p.steps);

if (listOnly) {
  console.log(`[verify:${profile}] 共 ${phases.length} 层 / ${allSteps.length} 项门禁：`);
  let idx = 1;
  for (const phase of phases) {
    console.log(`  [${phase.name}] (${phase.parallel ? 'parallel' : 'serial'})`);
    for (const step of phase.steps) {
      console.log(`    ${String(idx++).padStart(2, ' ')}. ${step.label}`);
    }
  }
  process.exit(0);
}

if (allSteps.some((s) => s.needsWasmCache) && !wasmOptDir) {
  console.error('[verify] 未找到 wasm-opt：release 构建需要 Binaryen wasm-opt（加入 .wasm-pack-cache 或 PATH）。');
  process.exit(1);
}

function buildEnv(step) {
  const env = { ...process.env };
  if (step.needsWasmCache && (wasmBindgenDir || wasmOptDir)) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    const cacheDirs = [...new Set([wasmBindgenDir, wasmOptDir].filter(Boolean))];
    env[pathKey] = `${cacheDirs.join(delimiter)}${delimiter}${env[pathKey] ?? ''}`;
  }
  return env;
}

function spawnStepAsync(step) {
  const started = Date.now();
  return new Promise((resolve) => {
    const env = buildEnv(step);
    let cmd;
    let args;
    if (step.kind === 'node') {
      cmd = process.execPath;
      args = step.args;
    } else if (step.kind === 'cargo') {
      cmd = 'cargo';
      args = step.args;
    } else if (step.kind === 'tsc') {
      // 直接跑 typescript 包里的 JS 入口，避免 Windows 上 spawn tsc.cmd 需要 shell（Node 会抛 EINVAL）。
      const tscJs = join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
      const rootBin = join(REPO, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
      const bin = existsSync(rootBin) ? rootBin : join(REPO, 'apps', step.app, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
      if (existsSync(tscJs)) {
        cmd = process.execPath;
        args = [tscJs, '-p', join('apps', step.app, 'tsconfig.json'), '--noEmit'];
      } else {
        cmd = bin;
        args = ['-p', join('apps', step.app, 'tsconfig.json'), '--noEmit'];
      }
    } else if (process.platform === 'win32') {
      cmd = 'cmd.exe';
      args = ['/d', '/s', '/c', 'npm', ...step.args];
    } else {
      cmd = 'npm';
      args = step.args;
    }

    const child = spawn(cmd, args, { cwd: REPO, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      resolve({ step, ok: false, code: 1, ms: Date.now() - started, output: err.message });
    });
    child.on('close', (code) => {
      const combined = (stdout + (stderr ? `\n${stderr}` : '')).trim();
      if (step.kind === 'tsc' && code !== 0 && (skipWasm || !existsSync(join(REPO, 'apps', step.app, 'pkg')))) {
        const nonPkg = combined
          .split(/\r?\n/)
          .filter((l) => l.trim() && !/Cannot find module '.*pkg\/websurf/.test(l));
        if (nonPkg.length === 0) {
          resolve({ step, ok: true, code: 0, ms: Date.now() - started, output: '(0 non-pkg errors; pkg/ not built)' });
          return;
        }
        resolve({ step, ok: false, code: code ?? 1, ms: Date.now() - started, output: nonPkg.join('\n') });
        return;
      }
      resolve({ step, ok: code === 0, code: code ?? 1, ms: Date.now() - started, output: combined });
    });
  });
}

const totalStarted = Date.now();
const results = [];
let hasFailure = false;

for (const phase of phases) {
  console.log(`\n=== ${phase.name} (${phase.steps.length} 项 · ${phase.parallel ? '并行' : '串行'}) ===`);
  let phaseResults;
  if (phase.parallel && phase.steps.length > 1) {
    phaseResults = await Promise.all(phase.steps.map((s) => spawnStepAsync(s)));
  } else {
    phaseResults = [];
    for (const step of phase.steps) {
      const r = await spawnStepAsync(step);
      phaseResults.push(r);
      if (!r.ok && !keepGoing) break;
    }
  }
  for (const r of phaseResults) {
    results.push(r);
    const sec = (r.ms / 1000).toFixed(2).padStart(5, ' ');
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${sec}s  ${r.step.label}`);
    if (!r.ok) {
      hasFailure = true;
      if (r.output) {
        const lines = r.output.split(/\r?\n/);
        const tail = lines.length > 30 ? lines.slice(-30) : lines;
        for (const l of tail) console.error(`         ${l}`);
      }
    }
  }
  if (hasFailure && !keepGoing) break;
}

const totalSec = ((Date.now() - totalStarted) / 1000).toFixed(2);
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\n[verify:${profile}] ${hasFailure ? 'FAIL' : 'PASS'} — ${passed}/${results.length} 通过，${failed} 失败（总耗时 ${totalSec}s）`);
if (hasFailure) process.exit(1);
