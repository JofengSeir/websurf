/** 构建 WebSurf-debug 的 dist/（single 全内嵌 / --multi 多文件 ESM），内核见 `src/scripts/lib/dist-pack.mjs`。 */
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIST_LAUNCHER_FILES, runDistBuildCli } from '../../../src/scripts/lib/dist-pack.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WASM_FILE = 'websurf_wasm_bg.wasm';

const UPSTREAM_LICENSE =
  '/*!\n' +
  ' * @license\n' +
  ' * @unsurf/cs-movement — Counter-Strike style movement physics\n' +
  ' * Copyright 2026 unsurf\n' +
  ' * SPDX-License-Identifier: Apache-2.0\n' +
  ' * (modified by WebSurf — see NOTICE.cs-movement)\n' +
  ' */\n';

runDistBuildCli({
  build,
  appRoot: ROOT,
  repoRoot: join(ROOT, '..', '..'),
  appName: 'WebSurf-debug',
  port: 8081,
  wasmFile: WASM_FILE,
  headerComment: '/* WebSurf single-file build — auto-generated, do not edit */\n',
  upstreamLicense: UPSTREAM_LICENSE,
  copyLicense: true,
  copySingleSw: true,
  precacheFiles: ['./index.html', './app.js', './worker.js', `./${WASM_FILE}`, './textures.mtz', './vmts.json', './coi-serviceworker.js'],
  keepSingle: ['index.html', 'app.js', 'coi-serviceworker.js', ...DIST_LAUNCHER_FILES, 'LICENSE.cs-movement', 'NOTICE.cs-movement'],
  keepMulti: ['index.html', 'app.js', 'worker.js', WASM_FILE, 'textures.mtz', 'vmts.json', 'coi-serviceworker.js', ...DIST_LAUNCHER_FILES, 'LICENSE.cs-movement', 'NOTICE.cs-movement'],
});
