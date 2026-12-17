/** 构建 WebSurf-game 的 dist/（single 全内嵌 / --multi 多文件 ESM），内核见 `src/scripts/lib/dist-pack.mjs`。 */
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIST_LAUNCHER_FILES, runDistBuildCli } from '../../../src/scripts/lib/dist-pack.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WASM_FILE = 'websurf_wasm_bg.wasm';

runDistBuildCli({
  build,
  appRoot: ROOT,
  repoRoot: join(ROOT, '..', '..'),
  appName: 'WebSurf-game',
  port: 8091,
  wasmFile: WASM_FILE,
  headerComment: '/* WebSurf-game embedded build — auto-generated, do not edit */\n',
  stylesFile: 'styles.css',
  extraMultiEntries: [{ entry: 'src/worker/render-worker.ts', out: 'render-worker.js' }],
  copyLicense: true,
  copySingleSw: true,
  precacheFiles: ['./index.html', './app.js', './worker.js', './render-worker.js', `./${WASM_FILE}`, './textures.mtz', './vmts.json', './styles.css', './coi-serviceworker.js'],
  keepSingle: ['index.html', 'app.js', 'styles.css', 'coi-serviceworker.js', ...DIST_LAUNCHER_FILES, 'LICENSE.cs-movement', 'NOTICE.cs-movement'],
  keepMulti: ['index.html', 'app.js', 'worker.js', 'render-worker.js', 'styles.css', WASM_FILE, 'textures.mtz', 'vmts.json', 'coi-serviceworker.js', ...DIST_LAUNCHER_FILES, 'LICENSE.cs-movement', 'NOTICE.cs-movement'],
});
