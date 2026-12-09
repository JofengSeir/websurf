/**
 * 三端 `build:worker` 共用打包入口：把自动计算的 `__WEBSURF_BUILD_REV__` 注入 `web/<out>.js`。
 *
 * 为什么要有这一步：`web/worker.js`（以及 game 的 `web/render-worker.js`）同样是 esbuild 产物，
 * 直接命令行跑 esbuild 不会 define rev，`RENDER_REV` 在 worker 运行期就会静默回退 `'dev'`，
 * 与页面显示的版本对不上。worker 统一走本入口，保证 rev 注入与 `build-app.mjs` 同源。
 *
 * 用法（在 `apps/<app>/` 下由 `npm run build:worker` 调用）：
 *   node ../../src/scripts/build-worker.mjs <入口名>:<产物名> [...]
 *   例：main:worker                  → src/worker/main.ts → web/worker.js
 *       render-worker:render-worker  → src/worker/render-worker.ts → web/render-worker.js
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { computeBuildRev } from './lib/build-rev.mjs';

const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('[build-worker] 用法：node ../../src/scripts/build-worker.mjs <入口名>:<产物名> [...]');
  process.exit(1);
}

const appRoot = process.cwd();
const req = createRequire(join(appRoot, 'package.json'));
const { build } = req('esbuild');
const rev = computeBuildRev();

for (const spec of specs) {
  const [srcName, outName, ...rest] = spec.split(':');
  if (!srcName || !outName || rest.length > 0) {
    console.error(`[build-worker] 参数格式应为 <入口名>:<产物名>（收到 ${spec}）`);
    process.exit(1);
  }
  await build({
    entryPoints: [join(appRoot, 'src', 'worker', `${srcName}.ts`)],
    outfile: join(appRoot, 'web', `${outName}.js`),
    bundle: true,
    format: 'esm',
    target: 'es2022',
    define: {
      __WEBSURF_BUILD_REV__: JSON.stringify(rev),
    },
    logLevel: 'info',
  });
}
