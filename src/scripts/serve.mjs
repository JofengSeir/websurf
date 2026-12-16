#!/usr/bin/env node
/**
 * WebSurf 开发服务器（Node 版；行为与 src/scripts/tools/serve.py 等价，不依赖系统 Python）。
 *
 * 用法：node src/scripts/serve.mjs [port] [root_dir] [host]
 *   - port：默认 8080
 *   - root_dir：服务根目录，默认 = 当前工作目录。dev.cmd 传各自工程目录（服务根 = 工程根
 *     ⇒ /web/index.html 可访问）；start.cmd 传 dist 目录本身 ⇒ 页面走 /index.html。
 *
 * 为什么存在：Windows 上 `where python` 常命中 Microsoft Store 的 App Execution Alias
 * （%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe）——where 返回 0，但实际执行
 * 静默失败 / exit 9009。Node 在 dev 链里已被 build:ts / build:wasm / check:api 证明可用，
 * 故静态服务只用 Node，不依赖 Python 运行时。
 *
 * 与 `src/scripts/tools/serve.py` 的等价点：
 *   - 默认 bind 到 127.0.0.1:<port>（仅本机可达；需要局域网访问时设 WEBSURF_HOST=0.0.0.0 或传第 3 参数）；
 *   - 所有响应（含 3xx / 4xx / 5xx）都带 Access-Control-Allow-Origin: *、
 *     Cross-Origin-Opener-Policy: same-origin、Cross-Origin-Embedder-Policy: require-corp
 *     ⇒ 页面 crossOriginIsolated，SharedArrayBuffer 可用；
 *   - Cache-Control: no-store；.wasm / .bsp / .js / .mjs / .html 的 MIME 覆盖；
 *   - 访问日志写 stderr，stdout 只留启动提示；端口占用时明确报错并 exit 1。
 * 有意差异：目录且无 index.html 时返回 404，不生成 Python 版服务的目录列表（dev 链不需要）。
 *
 * 另外启动时把自身 PID 写到 .tmp/dev-server-<port>.pid，供 dev-port.mjs 精确识别并
 * 回收「上一次的 WebSurf 服务」，避免误杀占用同一端口的其它 node 进程。
 */
import http from 'node:http';
import {
  createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, '..', '..');

const port = Number(process.argv[2] ?? 8080);
const root = resolve(process.argv[3] ?? process.cwd());
const host = process.env.WEBSURF_HOST ?? process.argv[4] ?? '127.0.0.1';

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[serve] invalid port: ${process.argv[2]}`);
  process.exit(1);
}
if (!existsSync(root)) {
  console.error(`[serve] serve root does not exist: ${root}`);
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bsp': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.mtz': 'application/octet-stream',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.vtf': 'application/octet-stream',
  '.vmt': 'text/plain; charset=utf-8',
  '.dem': 'application/octet-stream',
  '.replay': 'application/octet-stream',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.mp4': 'video/mp4',
};

const BASE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  'Pragma': 'no-cache',
  'Expires': '0',
};

function send(res, status, body, contentType, headOnly) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': contentType,
    'Content-Length': buf.length,
  });
  res.end(headOnly ? undefined : buf);
}

const TEXT = 'text/plain; charset=utf-8';
const HTML = 'text/html; charset=utf-8';

const server = http.createServer((req, res) => {
  const method = (req.method ?? 'GET').toUpperCase();
  const headOnly = method === 'HEAD';
  if (method !== 'GET' && method !== 'HEAD') {
    send(res, 501, 'Unsupported method\n', TEXT, headOnly);
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    send(res, 400, 'Bad request\n', TEXT, headOnly);
    return;
  }
  if (pathname.includes('\0')) {
    send(res, 400, 'Bad request\n', TEXT, headOnly);
    return;
  }

  const rel = pathname.replace(/\\/g, '/').replace(/^\/+/, '');
  let full = resolve(root, rel);
  // 防目录穿越：URL 里编码过的 .. 在这里统一被前缀判据拦下。
  if (full !== root && !full.startsWith(root + sep)) {
    send(res, 403, 'Forbidden\n', TEXT, headOnly);
    return;
  }

  let st;
  try {
    const rootReal = realpathSync(root);
    const fullReal = realpathSync(full);
    if (fullReal !== rootReal && !fullReal.startsWith(rootReal + sep)) {
      send(res, 403, 'Forbidden\n', TEXT, headOnly);
      return;
    }
    st = statSync(fullReal);
    full = fullReal;
  } catch {
    send(res, 404, 'Not found\n', TEXT, headOnly);
    return;
  }
  if (st.isDirectory()) {
    if (!pathname.endsWith('/')) {
      res.writeHead(301, { ...BASE_HEADERS, Location: `${pathname}/`, 'Content-Length': 0 });
      res.end();
      return;
    }
    const index = join(full, 'index.html');
    if (!existsSync(index)) {
      send(res, 404, 'Not found\n', TEXT, headOnly);
      return;
    }
    full = index;
    st = statSync(index);
  }

  const type = TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream';
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && st.size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start;
      let end;
      if (m[1] === '') {
        const suffix = Number(m[2]);
        start = Math.max(0, st.size - suffix);
        end = st.size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? st.size - 1 : Math.min(st.size - 1, Number(m[2]));
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= st.size) {
        res.writeHead(416, {
          ...BASE_HEADERS,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${st.size}`,
          'Content-Length': 0,
        });
        res.end();
        process.stderr.write(`${req.socket.remoteAddress ?? '-'} - "${method} ${req.url}" 416 -\n`);
        return;
      }
      const chunkLen = end - start + 1;
      res.writeHead(206, {
        ...BASE_HEADERS,
        'Accept-Ranges': 'bytes',
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': chunkLen,
        'Last-Modified': st.mtime.toUTCString(),
      });
      if (headOnly) {
        res.end();
      } else {
        const stream = createReadStream(full, { start, end });
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      }
      process.stderr.write(`${req.socket.remoteAddress ?? '-'} - "${method} ${req.url}" 206 -\n`);
      return;
    }
  }
  res.writeHead(200, {
    ...BASE_HEADERS,
    'Accept-Ranges': 'bytes',
    'Content-Type': type,
    'Content-Length': st.size,
    'Last-Modified': st.mtime.toUTCString(),
  });
  if (headOnly) {
    res.end();
  } else {
    const stream = createReadStream(full);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }
  process.stderr.write(`${req.socket.remoteAddress ?? '-'} - "${method} ${req.url}" 200 -\n`);
});

const pidFile = join(REPO, '.tmp', `dev-server-${port}.pid`);
mkdirSync(dirname(pidFile), { recursive: true });
writeFileSync(pidFile, String(process.pid));

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    if (readFileSync(pidFile, 'utf8').trim() === String(process.pid)) unlinkSync(pidFile);
  } catch { /* 文件或被别的端口清理过 */ }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(0); });
process.on('SIGTERM', () => { cleanup(); process.exit(0); });

server.on('error', (e) => {
  cleanup();
  if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EADDRINUSE') {
    console.error(`[ERROR] port ${port} is already in use: ${e.message}`);
    console.error(`[HINT] use another port, or inspect: node src/scripts/dev-port.mjs ${port} --check-only`);
  } else {
    console.error(`[ERROR] cannot start server: ${e.message}`);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  const appPath = existsSync(join(root, 'web', 'index.html')) ? 'web/index.html' : 'index.html';
  const displayHost = host === '0.0.0.0' ? 'localhost' : host;
  console.log(`Serving ${root} at http://${displayHost}:${port}/`);
  console.log(`  App:   http://${displayHost}:${port}/${appPath}`);
  console.log('  Quit:  Ctrl+C');
});
