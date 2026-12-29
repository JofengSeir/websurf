import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { bundleIife } from './lib/dist-pack.mjs';

const read = path => readFile(path, 'utf8');
const bundle = entry => bundleIife({ build, entry: resolve('apps/game/src', entry), options: { minify: true } });
const [app, worker, wasm, page, stylesheet, license, notice] = await Promise.all([
  bundle('app.ts'), bundle('worker/main.ts'), readFile('apps/game/pkg/websurf_wasm_bg.wasm'),
  read('apps/game/web/index.html'), read('apps/game/web/styles.css'), read('src/phys/LICENSE'), read('src/phys/NOTICE'),
]);
const player = gzipSync(JSON.stringify({ app, worker, wasm: wasm.toString('base64') })).toString('base64');
const script = `<div id="unpacking" style="position:fixed;inset:0;background:#081819;color:#8df3dd;display:grid;place-items:center;z-index:999999;font:17px system-ui">WebSurf　 /　 正在解压离线练习场…</div>
<script type="application/octet-stream" id="playerData">${player}</script>
<script type="application/octet-stream" id="mapData"><!--PRACTICE_DATA--></script>
<script>
(async () => {
  const read = id => {
    const node = document.getElementById(id);
    node.remove();
    return node.textContent;
  };
  function unpack(b64) {
    const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(b64) : Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')));
  }
  const [meta, bsp] = read('mapData').split('.');
  const {config, vmts, textures} = await unpack(meta).json();
  const {app, worker, wasm} = await unpack(read('playerData')).json();
  globalThis.__VBSP_WASM_B64__ = wasm;
  globalThis.__practiceVmt = vmts;
  globalThis.__practiceTextures = textures;
  globalThis.__VBSP_WORKER_JS__ = 'globalThis.__practiceVmt=' + JSON.stringify(vmts)
    + ';globalThis.__practiceTextures=' + JSON.stringify(textures) + ';' + worker;
  globalThis.__practice = {config, bytes: await unpack(bsp).arrayBuffer()};
  const node = document.createElement('script');
  node.textContent = app;
  document.body.append(node);
  document.getElementById('unpacking').remove();
})().catch(e => document.getElementById('unpacking').textContent = String(e));
</script>`;
const template = page.replace(/<link [^>]*styles\.css[^>]*>/, () => '<style>' + stylesheet + '</style>')
  .replace('<script src="./coi-serviceworker.js"></script>', '')
  .replace('<script type="module" src="./app.js"></script>', () => script)
  .replace('</body>', () => '<!--\n' + notice + '\n' + license + '\n-->\n</body>');
if (!template.includes('<!--PRACTICE_DATA-->')) throw new Error('Game 页面入口已发生变化');
await writeFile('apps/debug/web/scenario-player.html', template);
console.log('Debug 播放器模板已生成');

const [mapPath, preset, output] = process.argv.slice(2);
if (mapPath) {
  if (!preset || !/\.html$/i.test(output ?? '')) throw new Error('用法：npm run build:scenario -- map.bsp config.json|k3 outfile.html');
  const { outputFiles } = await build({
    stdin: { contents: "export * from './src/debug-tools/scenario/pack.ts'; export * from './src/debug-tools/scenario/presets.ts'", resolveDir: process.cwd() },
    platform: 'browser', bundle: true, format: 'esm', write: false,
  });
  const { pack, practiceRoutes, k3Fingerprint } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const api = await import('../../apps/game/pkg/websurf_wasm.js');
  api.initSync({ module: wasm });
  const mtz = await readFile('src/materials/textures.mtz');
  const file = new File([await readFile(mapPath)], basename(mapPath));
  const config = preset === 'k3'
    ? { version: 1, map: file.name, fingerprint: k3Fingerprint, scenes: practiceRoutes() }
    : JSON.parse(await read(preset));
  const result = await pack(template, file, config, api, await read('src/materials/vmts-fallback.json'), mtz);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, new Uint8Array(await result.arrayBuffer()));
  console.log(output, result.size);
}
