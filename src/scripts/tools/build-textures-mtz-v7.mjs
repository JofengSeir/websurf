#!/usr/bin/env node
/**
 * 从原始 VTF 目录（`test/vtf-full/materials` + `test/fallback-src/materials`）构建高清 `MTZ7`
 * 默认纹理包 `src/materials/textures.mtz`：
 *   - 不透明贴图编码为 128px AVIF（crf=38）；
 *   - 含透明通道的贴图尝试双流 Alpha AVIF 128px，若失败或体积大于 WebP 128px q45 则选用 WebP；
 *   - 按 VTF 内容 SHA-256 去重，并用 `#ref` 保留 `RESOLVED.json`、`vmts-fallback.json` 与旧包别名；
 *   - 仓库内无本地 VTF 的旧包非废料条目，解码其原生 50×50 图转为 WebP 保留，确保零回归。
 *
 * 用法：
 *   node src/scripts/tools/build-textures-mtz-v7.mjs [--ffmpeg <path>] [--concurrency 8] [--out src/materials/textures.mtz]
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const arg = (k, d) => {
  const i = process.argv.indexOf('--' + k);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};

const OUT = resolve(ROOT, arg('out', 'src/materials/textures.mtz'));
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '8')));
const CACHE_DIR = join(ROOT, '.tmp', 'mtz7-cache');
const HD_CACHE_DIR = join(ROOT, '.tmp', 'mtz7-hd-cache');
const BACKUP_V6 = join(ROOT, '.tmp', 'textures-v6-backup.mtz');
mkdirSync(CACHE_DIR, { recursive: true });
mkdirSync(HD_CACHE_DIR, { recursive: true });

function findFfmpeg() {
  const cli = arg('ffmpeg', '');
  const candidates = [
    cli,
    process.env.FFMPEG_BIN ?? '',
    join(homedir(), 'FFmpeg', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    'ffmpeg',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg' || existsSync(c)) return c;
  }
  throw new Error('未找到 ffmpeg，请通过 --ffmpeg 或 FFMPEG_BIN 指定路径');
}
const FFMPEG = findFfmpeg();

const PKG_JS = join(ROOT, 'apps', 'debug', 'pkg', 'websurf_wasm.js');
const PKG_WASM = join(ROOT, 'apps', 'debug', 'pkg', 'websurf_wasm_bg.wasm');
const wasm = await import(pathToFileURL(PKG_JS).href);
wasm.initSync({ module: readFileSync(PKG_WASM) });

if (!existsSync(BACKUP_V6) && existsSync(OUT)) {
  copyFileSync(OUT, BACKUP_V6);
  console.log(`[mtz7] 已备份旧包至 ${relative(ROOT, BACKUP_V6)}`);
}

const WASTE_RE = /^materials\/(vgui|hud|console|overviews|voice|shadertest|maps)\/|\/shadertest\/|cubemap/;
const NON_COLOR_RE = /(_height|_ref|_spec|_mask|_dudv)$/;
const NORMAL_NAME_RE = /(_normal|_bump|_ssbump)$/;

function walkVtfs(dir, rootDir, outMap) {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkVtfs(full, rootDir, outMap);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.vtf')) {
      const key = 'materials/' + relative(rootDir, full).replace(/\\/g, '/').toLowerCase().replace(/\.vtf$/, '');
      if (WASTE_RE.test(key) || NON_COLOR_RE.test(key)) continue;
      if (!outMap.has(key)) outMap.set(key, full);
    }
  }
}

const vtfByKey = new Map();
const fullRoot = join(ROOT, 'test', 'vtf-full', 'materials');
const fbRoot = join(ROOT, 'test', 'fallback-src', 'materials');
walkVtfs(fullRoot, fullRoot, vtfByKey);
walkVtfs(fbRoot, fbRoot, vtfByKey);
console.log(`[mtz7] 有效彩色 VTF 键: ${vtfByKey.size}`);

// 按 VTF 文件内容 SHA-256 去重
const shaToTask = new Map();
const keyToSha = new Map();
for (const [key, full] of vtfByKey) {
  const buf = readFileSync(full);
  const sha = createHash('sha256').update(buf).digest('hex');
  keyToSha.set(key, sha);
  if (!shaToTask.has(sha)) shaToTask.set(sha, { sha, full, keys: [key], legacyCode: null });
  else shaToTask.get(sha).keys.push(key);
}
console.log(`[mtz7] 去重后唯一 VTF 载荷: ${shaToTask.size}`);

// 收集别名：RESOLVED.json + vmts-fallback.json
const aliasToKey = new Map();
const resolvedPath = join(ROOT, 'test', 'fallback-src', 'RESOLVED.json');
if (existsSync(resolvedPath)) {
  const resolved = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  for (const [mat, tex] of Object.entries(resolved)) {
    const mk = 'materials/' + mat.toLowerCase();
    const tk = 'materials/' + tex.toLowerCase();
    if (!keyToSha.has(mk) && keyToSha.has(tk)) aliasToKey.set(mk, tk);
  }
}
const vmtsPath = join(ROOT, 'src', 'materials', 'vmts-fallback.json');
const texVmtInfo = new Map();
function ensureTexInfo(key) {
  let info = texVmtInfo.get(key);
  if (!info) {
    info = { referenced: false, needsAlphaTransparency: false, needsAlphaEnvMask: false, isNormal: false };
    texVmtInfo.set(key, info);
  }
  return info;
}
function extractVmtVal(vdf, keyRe) {
  const m = keyRe.exec(vdf);
  return m ? m[1].replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase().replace(/\.vtf$/, '') : null;
}
if (existsSync(vmtsPath)) {
  const vmts = JSON.parse(readFileSync(vmtsPath, 'utf8'));
  for (const [mat, vdfRaw] of Object.entries(vmts)) {
    const mk = 'materials/' + mat.toLowerCase().replace(/^materials\//, '');
    const vdf = String(vdfRaw);
    const s = vdf.toLowerCase();
    const explicitTrans = /"?\$(?:translucent|alphatest|decal|vertexalpha|additive)"?\s+"?1"?/i.test(s);
    const baseEnvMask = /"?\$basealphaenvmapmask"?\s+"?1"?/i.test(s);
    const normEnvMask = /"?\$normalmapalphaenvmapmask"?\s+"?1"?/i.test(s);

    const base1 = extractVmtVal(vdf, /"?\$basetexture"?\s+"([^"]+)"/i);
    if (base1) {
      const tk = 'materials/' + base1;
      const bi = ensureTexInfo(tk);
      bi.referenced = true;
      if (explicitTrans) bi.needsAlphaTransparency = true;
      if (baseEnvMask) bi.needsAlphaEnvMask = true;
      if (!keyToSha.has(mk) && !aliasToKey.has(mk) && keyToSha.has(tk)) {
        aliasToKey.set(mk, tk);
      }
    }
    const base2 = extractVmtVal(vdf, /"?\$basetexture2"?\s+"([^"]+)"/i);
    if (base2) {
      const bi2 = ensureTexInfo('materials/' + base2);
      bi2.referenced = true;
      if (explicitTrans) bi2.needsAlphaTransparency = true;
    }
    const bump = extractVmtVal(vdf, /"?\$bumpmap"?\s+"([^"]+)"/i);
    if (bump) {
      const ni = ensureTexInfo('materials/' + bump);
      ni.referenced = true;
      ni.isNormal = true;
      if (normEnvMask) ni.needsAlphaEnvMask = true;
    }
    const detail = extractVmtVal(vdf, /"?\$detail"?\s+"([^"]+)"/i);
    if (detail) {
      ensureTexInfo('materials/' + detail).referenced = true;
    }
  }
}

const SOLID_WORLD_CATS = new Set([
  'concrete', 'stone', 'wood', 'brick', 'plaster', 'dev', 'tile',
  'de_dust', 'de_aztec', 'de_chateau', 'de_piranesi', 'de_cbble',
  'de_train', 'de_inferno', 'de_nuke', 'de_port', 'de_prodigy', 'de_tides',
  'cs_havana', 'cs_italy', 'cs_assault', 'cs_compound', 'cs_office', 'cs_militia',
  'composite', 'nature',
]);
const TRANSPARENCY_NAME_RE = /(\{|grate|fence|bush|ivy|tree|leaf|leaves|foliage|wire|chain|net|glass|window|web|vine|branch|grass|fern|plant|sign|decal|overlay|rail|ladder|grill|bars|arch|railing|truss|lattice|hedge|reed|weed|flower|moss|cloth|curtain|banner|flag|rope|cable|scaffold|vent|screen|mesh|iron|gate)/i;
const LOW_PRIORITY_MODEL_RE = /^materials\/models\/(weapons|humans|police|combine_|zombie|antlion|barnacle|headcrab|manhack|stalker|vortigaunt|alyx|barney|breen|eli|gman|kleiner|mossman|monk|odessa|player|gibs|effects|items|v_|w_)/;
const DECAL_SPRITE_CATS = new Set(['decals', 'sprites', 'particle', 'effects', 'editor', 'overlays', 'cable']);

function alphaPolicyForKeys(keys) {
  let anyTrans = false;
  let anyMask = false;
  let anySkybox = false;
  let allReferenced = true;
  for (const k of keys) {
    if (k.startsWith('materials/skybox/')) anySkybox = true;
    const info = texVmtInfo.get(k);
    if (!info || !info.referenced) {
      allReferenced = false;
    } else {
      if (info.needsAlphaTransparency) anyTrans = true;
      if (info.needsAlphaEnvMask) anyMask = true;
    }
  }
  if (anyTrans) return 'trans';
  if (anyMask) return 'mask';
  if (anySkybox || allReferenced) return 'strip';
  for (const k of keys) {
    const cat = k.split('/')[1] || '';
    if (!SOLID_WORLD_CATS.has(cat) || TRANSPARENCY_NAME_RE.test(k)) return 'trans';
  }
  return 'strip';
}

function tierForKeys(keys) {
  let best = { maxSide: 128, crf: 38, alphaCrf: 32, webpQ: 45, pixFmt: 'yuv420p' };
  for (const k of keys) {
    if (NORMAL_NAME_RE.test(k) || texVmtInfo.get(k)?.isNormal) {
      return { maxSide: 256, crf: 30, alphaCrf: 32, webpQ: 60, pixFmt: 'yuv444p' };
    }
    const cat = k.split('/')[1] || '';
    if (cat !== 'models' && !DECAL_SPRITE_CATS.has(cat)) {
      best = { maxSide: 256, crf: 34, alphaCrf: 30, webpQ: 55, pixFmt: 'yuv420p' };
    } else if (cat === 'models' && !LOW_PRIORITY_MODEL_RE.test(k) && best.maxSide < 192) {
      best = { maxSide: 192, crf: 36, alphaCrf: 32, webpQ: 50, pixFmt: 'yuv420p' };
    }
  }
  return best;
}

// 保留旧包中仓库无本地 VTF 的有用条目
let legacyAliased = 0;
let legacyFallbackTasks = 0;
if (existsSync(BACKUP_V6)) {
  const oldJson = wasm.decompress_mtz(new Uint8Array(readFileSync(BACKUP_V6)));
  const oldObj = JSON.parse(oldJson);
  const payloadOf = (v) => {
    const m = /^#mosaic v4\nB\[[^:\]]+:(\d+x\d+)\](.*)$/s.exec(v);
    return m ? m[1] + '|' + m[2] : null;
  };
  const mosaicToVtfKey = new Map();
  for (const [k, v] of Object.entries(oldObj)) {
    if (keyToSha.has(k)) {
      const p = payloadOf(v);
      if (p && !mosaicToVtfKey.has(p)) mosaicToVtfKey.set(p, k);
    }
  }
  const mosaicToSha = new Map();
  for (const [k, v] of Object.entries(oldObj)) {
    if (keyToSha.has(k) || aliasToKey.has(k)) continue;
    if (WASTE_RE.test(k) || NON_COLOR_RE.test(k)) continue;
    const p = payloadOf(v);
    if (p && mosaicToVtfKey.has(p)) {
      aliasToKey.set(k, mosaicToVtfKey.get(p));
      legacyAliased++;
      continue;
    }
    const sha = 'leg_' + createHash('sha256').update(p ?? v).digest('hex').slice(0, 24);
    keyToSha.set(k, sha);
    if (!mosaicToSha.has(sha)) {
      mosaicToSha.set(sha, true);
      shaToTask.set(sha, { sha, full: null, keys: [k], legacyCode: v });
      legacyFallbackTasks++;
    } else {
      shaToTask.get(sha).keys.push(k);
    }
  }
}
console.log(`[mtz7] 别名数: ${aliasToKey.size} (含旧包匹配 ${legacyAliased}), 保留旧包独有载荷: ${legacyFallbackTasks}`);

// PNG alpha 分析（支持 filter 0..4，RGB/Gray 快速跳过 inflate）
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function analyzePngAlpha(pngBuf) {
  let pos = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idats = [];
  while (pos + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(pos);
    const type = pngBuf.subarray(pos + 4, pos + 8).toString('latin1');
    const data = pngBuf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 4)) {
    return { hasAlpha: false, hasAlphaHoles: false };
  }
  const bpp = colorType === 6 ? 4 : 2;
  const raw = inflateSync(Buffer.concat(idats));
  const stride = w * bpp;
  let prev = Buffer.alloc(stride);
  let cur = Buffer.alloc(stride);
  let hasAlpha = false;
  let holes = 0;
  for (let y = 0; y < h; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      cur[i] = val;
    }
    for (let x = 0; x < w; x++) {
      const alpha = cur[x * bpp + (bpp - 1)];
      if (alpha < 250) hasAlpha = true;
      if (alpha < 32) holes++;
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  const total = w * h;
  return { hasAlpha, hasAlphaHoles: total > 0 && holes * 100 >= total };
}

function encodeB64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function encodeOne(task) {
  const tier = tierForKeys(task.keys);
  const alphaMode = task.legacyCode ? 'trans' : alphaPolicyForKeys(task.keys);
  const allowAlpha = alphaMode !== 'strip';
  const pfTag = tier.pixFmt === 'yuv444p' ? '_444' : '';
  const tag = `${tier.maxSide}_${tier.crf}_${allowAlpha ? 1 : 0}${pfTag}${alphaMode === 'mask' ? '_m' : ''}`;
  const metaPath = join(HD_CACHE_DIR, `${task.sha}.${tag}.json`);
  const binPath = join(HD_CACHE_DIR, `${task.sha}.${tag}.bin`);
  if (existsSync(metaPath) && existsSync(binPath)) {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    return { ...meta, bytes: readFileSync(binPath) };
  }

  const pngPath = join(CACHE_DIR, `${task.sha}.png`);
  let pngBuf;
  if (existsSync(pngPath)) {
    pngBuf = readFileSync(pngPath);
  } else {
    if (task.legacyCode) {
      pngBuf = Buffer.from(wasm.mosaic_decode(task.legacyCode, 1));
    } else {
      try {
        pngBuf = Buffer.from(wasm.decode_vtf_to_png(new Uint8Array(readFileSync(task.full))));
      } catch {
        return null;
      }
    }
    writeFileSync(pngPath, pngBuf);
  }

  const alphaInfo = allowAlpha ? analyzePngAlpha(pngBuf) : { hasAlpha: false, hasAlphaHoles: false };
  const hasAlpha = alphaInfo.hasAlpha;
  const hasAlphaHoles = alphaMode === 'trans' ? alphaInfo.hasAlphaHoles : false;
  const webpPath = join(HD_CACHE_DIR, `${task.sha}.webp`);
  const avifPath = join(HD_CACHE_DIR, `${task.sha}.avif`);
  const scaleVf = `scale='min(${tier.maxSide},iw)':'min(${tier.maxSide},ih)':force_original_aspect_ratio=decrease:flags=lanczos`;

  let codec = 'w';
  let outBytes = null;

  if (task.legacyCode) {
    await execFileAsync(FFMPEG, [
      '-loglevel', 'error', '-y', '-i', pngPath,
      '-c:v', 'libwebp', '-quality', '55', '-compression_level', '6',
      webpPath,
    ]);
    outBytes = readFileSync(webpPath);
  } else if (!hasAlpha) {
    try {
      await execFileAsync(FFMPEG, [
        '-loglevel', 'error', '-y', '-i', pngPath,
        '-vf', scaleVf,
        '-c:v', 'libaom-av1', '-still-picture', '1', '-crf', String(tier.crf), '-cpu-used', '6', '-pix_fmt', tier.pixFmt, '-f', 'avif',
        avifPath,
      ]);
      codec = 'a';
      outBytes = readFileSync(avifPath);
    } catch {
      await execFileAsync(FFMPEG, [
        '-loglevel', 'error', '-y', '-i', pngPath,
        '-vf', scaleVf,
        '-c:v', 'libwebp', '-quality', String(tier.webpQ), '-compression_level', '6',
        webpPath,
      ]);
      codec = 'w';
      outBytes = readFileSync(webpPath);
    }
  } else {
    await execFileAsync(FFMPEG, [
      '-loglevel', 'error', '-y', '-i', pngPath,
      '-vf', scaleVf,
      '-c:v', 'libwebp', '-quality', String(tier.webpQ), '-compression_level', '6',
      webpPath,
    ]);
    const webpBytes = readFileSync(webpPath);
    const yuvaFmt = tier.pixFmt === 'yuv444p' ? 'yuva444p' : 'yuva420p';
    let avifBytes = null;
    try {
      await execFileAsync(FFMPEG, [
        '-loglevel', 'error', '-y', '-i', pngPath,
        '-filter_complex', `[0:v]${scaleVf},format=${yuvaFmt},split[c][a];[a]alphaextract[al]`,
        '-map', '[c]', '-map', '[al]',
        '-c:v', 'libaom-av1', '-still-picture', '1', '-crf:0', String(tier.crf), '-crf:1', String(tier.alphaCrf), '-cpu-used', '6',
        '-pix_fmt:0', tier.pixFmt, '-pix_fmt:1', 'gray', '-f', 'avif',
        avifPath,
      ]);
      const cand = readFileSync(avifPath);
      if (cand.includes('auxiliary:alpha') && cand.length < webpBytes.length) {
        avifBytes = cand;
      }
    } catch {
      // fallback to webp
    }
    if (avifBytes) {
      codec = 'a';
      outBytes = avifBytes;
    } else {
      codec = 'w';
      outBytes = webpBytes;
    }
  }

  const meta = { codec, hasAlphaHoles };
  writeFileSync(metaPath, JSON.stringify(meta));
  writeFileSync(binPath, outBytes);
  return { ...meta, bytes: outBytes };
}

const tasks = [...shaToTask.values()];
const results = new Map();
let nextIdx = 0;
let doneCount = 0;

async function worker() {
  while (true) {
    const i = nextIdx++;
    if (i >= tasks.length) return;
    const t = tasks[i];
    const res = await encodeOne(t);
    if (res) results.set(t.sha, res);
    doneCount++;
    if (doneCount % 250 === 0 || doneCount === tasks.length) {
      console.log(`[mtz7] 编码进度: ${doneCount}/${tasks.length}`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

// 组装 MTZ7 JSON
const lines = [];
const canonicalBySha = new Map();
const sortedShas = [...shaToTask.keys()].sort();
let avifCount = 0;
let webpCount = 0;
let avifBytes = 0;
let webpBytes = 0;
let alphaHoleCount = 0;

let skippedDecode = 0;
for (const sha of sortedShas) {
  const t = shaToTask.get(sha);
  const res = results.get(sha);
  if (!res) {
    skippedDecode++;
    continue;
  }
  const keys = [...t.keys].sort();
  const canon = keys[0];
  canonicalBySha.set(sha, canon);
  if (res.codec === 'a') {
    avifCount++;
    avifBytes += res.bytes.length;
  } else {
    webpCount++;
    webpBytes += res.bytes.length;
  }
  if (res.hasAlphaHoles) alphaHoleCount++;
  const val = `#img v1 ${res.codec} ${res.hasAlphaHoles ? 1 : 0} ${encodeB64Url(res.bytes)}`;
  lines.push(`  ${JSON.stringify(canon)}: ${JSON.stringify(val)}`);
  for (let i = 1; i < keys.length; i++) {
    lines.push(`  ${JSON.stringify(keys[i])}: ${JSON.stringify('#ref ' + canon)}`);
  }
}

for (const [mk, tk] of [...aliasToKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  const sha = keyToSha.get(tk);
  const canon = canonicalBySha.get(sha);
  if (canon) {
    lines.push(`  ${JSON.stringify(mk)}: ${JSON.stringify('#ref ' + canon)}`);
  }
}

const mtz7Json = '{\n' + lines.join(',\n') + '\n}\n';
const pass1 = wasm.decompress_mtz(wasm.compress_mtz(mtz7Json));
const outBytes = wasm.compress_mtz(pass1);
const pass2 = wasm.decompress_mtz(outBytes);
const pass3 = wasm.decompress_mtz(wasm.compress_mtz(pass2));
if (pass2 !== pass3) {
  throw new Error('MTZ7 压缩-解压未收敛到定点');
}

const oldSize = existsSync(BACKUP_V6) ? statSync(BACKUP_V6).size : 0;
writeFileSync(OUT, Buffer.from(outBytes));
console.log(
  `[mtz7] 完成: ${relative(ROOT, OUT)} (${oldSize} B -> ${outBytes.length} B, ` +
  `${(outBytes.length / 1048576).toFixed(2)} MB); ` +
  `总键=${lines.length}, 唯一载荷=${avifCount + webpCount}, 跳过无法解码=${skippedDecode} ` +
  `(AVIF=${avifCount} / ${(avifBytes / 1048576).toFixed(2)} MB, WebP=${webpCount} / ${(webpBytes / 1048576).toFixed(2)} MB, ` +
  `alphaHoles=${alphaHoleCount})`,
);
