/** 构建 WebSurf-viewer 的 dist/（single 全内嵌 / --multi 多文件 ESM），内核见 `src/scripts/lib/dist-pack.mjs`。 */
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIST_LAUNCHER_FILES, runDistBuildCli } from '../../../src/scripts/lib/dist-pack.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WASM_FILE = 'websurf_viewer_wasm_bg.wasm';

runDistBuildCli({
  build,
  appRoot: ROOT,
  repoRoot: join(ROOT, '..', '..'),
  appName: 'WebSurf-viewer',
  port: 8101,
  demoReplay: 'assets/maps/surf_null_4.replay',
  wasmFile: WASM_FILE,
  wasmDir: 'web',
  headerComment: '/* WebSurf-viewer single-file build — auto-generated, do not edit */\n',
  hasNoJekyll: true,
  demoReplays: ['surf_null_4.replay'],
  wasmEmbeddedFallback: true,
  multiFromWeb: true,
  logLevel: 'warning',
  precacheFiles: ['./index.html', './app.js', './worker.js', `./${WASM_FILE}`, './wasm-embedded.js', './textures.mtz', './vmts.json', './coi-serviceworker.js'],
  keepSingle: ['.nojekyll', ...DIST_LAUNCHER_FILES, 'index.html', 'app.js'],
  keepMulti: ['.nojekyll', ...DIST_LAUNCHER_FILES, 'index.html', 'app.js', 'worker.js', WASM_FILE, 'wasm-embedded.js', 'textures.mtz', 'vmts.json', 'coi-serviceworker.js'],
});
