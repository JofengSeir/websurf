/**
 * 计算构建版本号（自动写入 `RENDER_REV` / `__WEBSURF_BUILD_REV__`）。
 *
 * 硬约束（与 `dist-pack.mjs` 保持一致）：只用 `node:*` 内建模块，零外部依赖、零 `apps/` 引用。
 * 口径（每次打包实时取时间，重新打包即变，便于识别浏览器里的旧包）：
 *   1. 取**本次打包的本地时间**并带时区偏移（如 `2026-12-10T03:30:12+08:00`；UTC 环境写 `Z`）；
 *   2. 接当前提交的短哈希（git 默认缩写长度，通常 7~8 位，如 `c6998fa9`）：
 *      `2026-12-10T03:30:12+08:00-c6998fa9`；
 *   3. 若工作树有未提交改动（`git status --porcelain` 非空），再追加基于 `git diff HEAD` +
 *      `git status --porcelain` 的 6 位 sha256 指纹（`-dirty-<6hex>`）；
 *   4. 同一进程内只计算一次：dist 打包会对 app/worker 多次取 esbuild 配置，必须拿到同一串；
 *   5. 无 git 环境时回退 `'dev'`（三端产物一致，不会破坏指纹门禁）。
 *
 * 跨端产物指纹门禁（`src/scripts/check-shared-artifacts.mjs`）在比对前会把本 rev 字面量归一化，
 * 因此三端各自打包时间不同不会破坏共享模块一致性判据。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function runGit(args) {
  return execFileSync('git', args, {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** 本地时间 ISO 8601（带时区偏移；UTC 写 Z），精确到秒。 */
function localTimeIso(now) {
  const pad = (n) => String(n).padStart(2, '0');
  const offMin = -now.getTimezoneOffset();
  const zone =
    offMin === 0
      ? 'Z'
      : `${offMin > 0 ? '+' : '-'}${pad(Math.floor(Math.abs(offMin) / 60))}:${pad(Math.abs(offMin) % 60)}`;
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${zone}`
  );
}

/** 进程内缓存（见口径 4）。 */
let cachedRev;

function computeBuildRevUncached() {
  const time = localTimeIso(new Date());
  try {
    const short = runGit(['rev-parse', '--short', 'HEAD']).trim();
    if (!short) return 'dev';
    const status = runGit(['status', '--porcelain']).trim();
    if (!status) return `${time}-${short}`;
    let diff = '';
    try {
      diff = runGit(['diff', 'HEAD']);
    } catch {
      diff = '';
    }
    const hash = createHash('sha256')
      .update(status)
      .update('\n')
      .update(diff)
      .digest('hex')
      .slice(0, 6);
    return `${time}-${short}-dirty-${hash}`;
  } catch {
    return 'dev';
  }
}

/** 当前构建版本号，例如 `2026-12-10T03:30:12+08:00-c6998fa9-dirty-a1082e`。 */
export function computeBuildRev() {
  if (cachedRev === undefined) cachedRev = computeBuildRevUncached();
  return cachedRev;
}
