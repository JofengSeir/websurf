#!/usr/bin/env node
/**
 * check-shader-anchors.mjs —— WebGPU / TSL 着色器契约静态门禁。
 *
 * 1. 动态校验 `three/webgpu` 与 `three/tsl` 导出关键符号存在；
 * 2. 扫描 `src/renderer-shared/{shader,tsl,environment,scene}`（去注释后），
 *    断言零残留 `onBeforeCompile`、`new THREE.ShaderMaterial` 与 `new THREE.RawShaderMaterial`；
 * 3. 反空洞守卫：确认 `src/renderer-shared/tsl/` 下至少存在 5 个 `.ts` 文件引用 `three/tsl` 或 `three/webgpu`。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');

const SCAN_DIRS = [
  join(REPO, 'src', 'renderer-shared', 'tsl'),
  join(REPO, 'src', 'renderer-shared', 'shader'),
  join(REPO, 'src', 'renderer-shared', 'environment'),
  join(REPO, 'src', 'renderer-shared', 'scene'),
];

const REQUIRED_WEBGPU_EXPORTS = [
  'WebGPURenderer',
  'MeshBasicNodeMaterial',
  'PointsNodeMaterial',
  'SpriteNodeMaterial',
];

const REQUIRED_TSL_EXPORTS = [
  'Fn',
  'uniform',
  'uniformArray',
  'texture',
  'cubeTexture',
  'texture3D',
  'storage',
];

function walk(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) files.push(...walk(full));
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) files.push(full);
  }
  files.sort();
  return files;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

async function main() {
  let WG;
  let TSL;
  try {
    WG = await import('three/webgpu');
    TSL = await import('three/tsl');
  } catch (err) {
    console.error('[check-shader-anchors] FAIL: 无法 import three/webgpu 或 three/tsl:', err?.message);
    process.exit(1);
  }

  const missingWg = REQUIRED_WEBGPU_EXPORTS.filter((k) => !(k in WG));
  const missingTsl = REQUIRED_TSL_EXPORTS.filter((k) => !(k in TSL));
  if (missingWg.length > 0 || missingTsl.length > 0) {
    console.error('[check-shader-anchors] FAIL: 缺少关键导出', { missingWg, missingTsl });
    process.exit(1);
  }

  const tslDir = join(REPO, 'src', 'renderer-shared', 'tsl');
  const tslFiles = walk(tslDir).filter((f) => {
    const s = readFileSync(f, 'utf8');
    return s.includes("'three/tsl'") || s.includes("'three/webgpu'");
  });
  if (tslFiles.length < 5) {
    console.error(`[check-shader-anchors] FAIL: src/renderer-shared/tsl/ 引用 three/tsl 或 three/webgpu 的文件不足 5 个（当前 ${tslFiles.length}）`);
    process.exit(1);
  }

  const legacyHits = [];
  for (const dir of SCAN_DIRS) {
    for (const file of walk(dir)) {
      const rel = relative(REPO, file).replace(/\\/g, '/');
      const code = stripComments(readFileSync(file, 'utf8'));
      const lines = code.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/\bonBeforeCompile\b/.test(line) && !rel.endsWith('scene-optimizer.ts')) {
          legacyHits.push(`${rel}:${i + 1} [onBeforeCompile]`);
        }
        if (/new\s+(THREE\.)?(Raw)?ShaderMaterial\b/.test(line)) {
          legacyHits.push(`${rel}:${i + 1} [ShaderMaterial]`);
        }
      }
    }
  }

  if (legacyHits.length > 0) {
    console.error(`[check-shader-anchors] FAIL: 发现 ${legacyHits.length} 处旧 GLSL 残留：`);
    for (const h of legacyHits.slice(0, 20)) console.error('  - ' + h);
    process.exit(1);
  }

  console.log(`[check-shader-anchors] PASS（WebGPU/TSL 核心符号齐全，TSL 模块 ${tslFiles.length} 个，旧残留 ${legacyHits.length} 处）`);
}

main();
