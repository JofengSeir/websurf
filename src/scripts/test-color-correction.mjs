/**
 * Source color_correction 32³ .raw LUT 与运行期权重状态机的 Node 单测。
 *
 * 覆盖：.raw 布局（idx = (b*32*32+g*32+r)*3，R 最快）、base64 解码/长度校验、
 * 1024×32 纹理展开、半 texel 坐标与三线性采样（CPU 镜像）、Enable/Disable/SetWeight
 * 与 fadeIn/fadeOut 权重状态机、color_correction 实体 I/O（含 logic_relay/logic_auto 延迟输出）、
 * world-builder 可选 export_color_corrections 消费。
 *
 * 运行：node src/scripts/test-color-correction.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function resolveEsbuild() {
  const require = createRequire(import.meta.url);
  const candidates = [
    root,
    path.join(root, 'apps', 'debug'),
    path.join(root, 'apps', 'game'),
    path.join(root, 'apps', 'viewer'),
  ];
  for (const dir of candidates) {
    try {
      return require.resolve('esbuild', { paths: [dir] });
    } catch {
      // 下一个候选
    }
  }
  throw new Error('找不到 esbuild：先在 apps/debug（或 game/viewer）执行 npm ci');
}

const esbuild = createRequire(import.meta.url)(resolveEsbuild());
const tmpDir = mkdtempSync(path.join(tmpdir(), 'websurf-color-correction-'));
process.on('exit', () => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响测试结论
  }
});

const threeUrl = pathToFileURL(path.join(root, 'node_modules', 'three', 'build', 'three.module.js')).href;
const externalThreePlugin = {
  name: 'external-three',
  setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({ path: threeUrl, external: true }));
    build.onResolve({ filter: /^three\/examples\/jsm\// }, (args) => ({
      path: pathToFileURL(path.join(root, 'node_modules', args.path)).href,
      external: true,
    }));
  },
};

let bundleSeq = 0;
async function loadTsBundle(relPath) {
  const built = await esbuild.build({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    plugins: [externalThreePlugin],
    write: false,
    logLevel: 'silent',
  });
  const outFile = path.join(tmpDir, `bundle-${bundleSeq++}.mjs`);
  writeFileSync(outFile, built.outputFiles[0].text, 'utf8');
  return import(pathToFileURL(outFile).href);
}

const cc = await loadTsBundle('src/renderer-shared/environment/color-correction.ts');
const { EntityGameplay } = await loadTsBundle('src/ts-shared/gameplay/entity-gameplay.ts');
const { Variant } = await loadTsBundle('src/ts-shared/entity/variant.ts');
const { buildWorldBundle } = await loadTsBundle('src/ts-shared/phys/world-builder.ts');

function makeRaw(fn) {
  const raw = new Uint8Array(cc.COLOR_CORRECTION_RAW_BYTES);
  for (let b = 0; b < 32; b++) {
    for (let g = 0; g < 32; g++) {
      for (let r = 0; r < 32; r++) {
        for (let ch = 0; ch < 3; ch++) {
          raw[cc.colorCorrectionRawIndex(r, g, b, ch)] = fn(r, g, b, ch) & 0xff;
        }
      }
    }
  }
  return raw;
}

const gradientRaw = makeRaw((r, g, b, ch) => (ch === 0 ? r * 8 : ch === 1 ? g * 8 : b * 8));
const patternRaw = makeRaw((r, g, b, ch) => r * 7 + g * 13 + b * 29 + ch * 53);
const gradientB64 = Buffer.from(gradientRaw).toString('base64');
const patternB64 = Buffer.from(patternRaw).toString('base64');

function nearTriple(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `通道 ${i}: 实际 ${actual[i]} 期望 ${expected[i]}`);
  }
}

// ── .raw 布局、base64 解析、纹理展开 ──────────────────────────────────────────

test('color-correction: .raw 32³ 常量与 Source 字节布局（R 最快）', () => {
  assert.equal(cc.COLOR_CORRECTION_RAW_BYTES, 98304);
  assert.equal(cc.COLOR_CORRECTION_TEXTURE_WIDTH, 1024);
  assert.equal(cc.COLOR_CORRECTION_TEXTURE_HEIGHT, 32);
  assert.equal(cc.colorCorrectionRawIndex(0, 0, 0, 0), 0);
  assert.equal(cc.colorCorrectionRawIndex(1, 0, 0, 0), 3, 'r+1 前进 3 字节');
  assert.equal(cc.colorCorrectionRawIndex(0, 1, 0, 0), 32 * 3, 'g+1 前进 32*3 字节');
  assert.equal(cc.colorCorrectionRawIndex(0, 0, 1, 0), 32 * 32 * 3, 'b+1 前进 32*32*3 字节');
  assert.equal(cc.colorCorrectionRawIndex(31, 31, 31, 2), 98303);
  assert.equal(gradientRaw[cc.colorCorrectionRawIndex(7, 3, 11, 0)], 56);
  assert.equal(gradientRaw[cc.colorCorrectionRawIndex(7, 3, 11, 1)], 24);
  assert.equal(gradientRaw[cc.colorCorrectionRawIndex(7, 3, 11, 2)], 88);
});

test('color-correction: base64 解码只接受 98304 字节的标准载荷', () => {
  assert.equal(gradientB64.length, 131072, '98304 字节标准 base64 为 131072 字符、无 padding');
  const decoded = cc.decodeColorCorrectionLutBase64(gradientB64);
  assert.ok(decoded instanceof Uint8Array);
  assert.equal(decoded.length, 98304);
  assert.deepEqual(decoded, gradientRaw);
  assert.equal(cc.decodeColorCorrectionLutBase64(''), null);
  assert.equal(cc.decodeColorCorrectionLutBase64(null), null);
  assert.equal(cc.decodeColorCorrectionLutBase64(123), null);
  assert.equal(cc.decodeColorCorrectionLutBase64(Buffer.alloc(98304).toString('base64').slice(0, 100)), null, '截断的 LUT 拒收');
  assert.equal(cc.decodeColorCorrectionLutBase64(Buffer.alloc(98305).toString('base64')), null, '长度不符拒收');
  assert.equal(cc.decodeColorCorrectionLutBase64('!!!!'), null, '非法 base64 拒收');
});

test('color-correction: 98304 字节 raw 展开为 1024×32 RGBA 纹理（x=b*32+r, y=g）', () => {
  const tex = cc.buildColorCorrectionTextureData(gradientRaw);
  assert.equal(tex.length, 1024 * 32 * 4);
  for (const [r, g, b] of [[5, 9, 17], [0, 0, 0], [31, 31, 31], [1, 30, 15]]) {
    const off = (g * 1024 + (b * 32 + r)) * 4;
    assert.equal(tex[off], r * 8, `R @ (${r},${g},${b})`);
    assert.equal(tex[off + 1], g * 8, `G @ (${r},${g},${b})`);
    assert.equal(tex[off + 2], b * 8, `B @ (${r},${g},${b})`);
    assert.equal(tex[off + 3], 255, 'alpha=255');
  }
  assert.throws(() => cc.buildColorCorrectionTextureData(new Uint8Array(10)), /98304/);
});

// ── 坐标采样 ──────────────────────────────────────────────────────────────────

test('color-correction: 半 texel 坐标 (c*31+0.5)/32 与切片 UV', () => {
  assert.equal(cc.colorCorrectionTexelCoord(0), 0.5 / 32);
  assert.equal(cc.colorCorrectionTexelCoord(1), 31.5 / 32);
  assert.equal(cc.colorCorrectionTexelCoord(0.5), 16 / 32);
  assert.ok(Math.abs(cc.colorCorrectionTexelCoord(0.25) - (0.25 * 31 + 0.5) / 32) < 1e-12);
  assert.equal(cc.colorCorrectionTexelCoord(-1), 0.5 / 32, '低端钳制');
  assert.equal(cc.colorCorrectionTexelCoord(2), 31.5 / 32, '高端钳制');
  const uv00 = cc.colorCorrectionTextureUv(0, 0, 0);
  nearTriple([uv00[0], uv00[1], 0], [0.5 / 1024, 0.5 / 32, 0]);
  const uv1 = cc.colorCorrectionTextureUv(1, 1, 31);
  nearTriple([uv1[0], uv1[1], 0], [1023.5 / 1024, 31.5 / 32, 0]);
  const uvMid = cc.colorCorrectionTextureUv(0.5, 0.5, 7);
  nearTriple([uvMid[0], uvMid[1], 0], [(7 * 32 + 16) / 1024, 16 / 32, 0]);
});

test('color-correction: CPU 采样镜像与 .raw 三线性参考一致（含 b 切片 lerp）', () => {
  const tex = cc.buildColorCorrectionTextureData(patternRaw);
  const coords = [
    [0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5],
    [0.123, 0.456, 0.789], [0.9, 0.1, 0.5], [1 / 31, 2 / 31, 3 / 31],
    [30 / 31, 29 / 31, 28 / 31], [0.01, 0.99, 0.5],
  ];
  for (const [r, g, b] of coords) {
    nearTriple(cc.sampleColorCorrectionTexture(tex, r, g, b), cc.sampleColorCorrectionRaw(patternRaw, r, g, b), 1e-9);
  }
  // 精确格点：采样值 == raw 对应三元组 / 255。
  nearTriple(cc.sampleColorCorrectionTexture(tex, 7 / 31, 3 / 31, 11 / 31), [
    patternRaw[cc.colorCorrectionRawIndex(7, 3, 11, 0)] / 255,
    patternRaw[cc.colorCorrectionRawIndex(7, 3, 11, 1)] / 255,
    patternRaw[cc.colorCorrectionRawIndex(7, 3, 11, 2)] / 255,
  ], 1e-12);
  // b=0.5 → 第 15、16 片的等权平均（r=g=0，片内无插值）。
  const b0 = patternRaw[cc.colorCorrectionRawIndex(0, 0, 15, 0)] / 255;
  const b1 = patternRaw[cc.colorCorrectionRawIndex(0, 0, 16, 0)] / 255;
  assert.ok(Math.abs(cc.sampleColorCorrectionTexture(tex, 0, 0, 0.5)[0] - (b0 + b1) / 2) < 1e-12);
  // 0.5 三轴 → 8 个相邻格点等权平均。
  const avg = [0, 0, 0];
  for (const ri of [15, 16]) for (const gi of [15, 16]) for (const bi of [15, 16]) {
    for (let ch = 0; ch < 3; ch++) avg[ch] += patternRaw[cc.colorCorrectionRawIndex(ri, gi, bi, ch)] / 255 / 8;
  }
  nearTriple(cc.sampleColorCorrectionTexture(tex, 0.5, 0.5, 0.5), avg, 1e-12);
});

// ── 权重状态机 ───────────────────────────────────────────────────────────────

test('color-correction: 多实体 Enable/Disable/SetWeight、fade 与 killSwitch 状态', () => {
  const warnings = [];
  const mgr = new cc.ColorCorrectionManager([
    {
      entityIndex: 194, targetname: 'cc_a', filename: 'a.raw',
      maxweight: 1, fadeInDuration: 1, fadeOutDuration: 0.5, minfalloff: 0, maxfalloff: 1000,
      startDisabled: true, lutBase64: gradientB64,
    },
    {
      entityIndex: 269, targetname: 'cc_b', filename: 'b.raw',
      maxweight: 0.5, fadeInDuration: 0.2, fadeOutDuration: 0.2,
      startDisabled: false, lutBase64: patternB64,
    },
    { entityIndex: 300, targetname: 'bad', lutBase64: 'not-a-98304-byte-lut' },
  ], (m) => warnings.push(m));
  try {
    assert.equal(mgr.size, 2, '非法 LUT 条目被跳过');
    assert.equal(warnings.length, 1);
    let st = mgr.getDebugState(true);
    assert.equal(st.killSwitch, true);
    assert.equal(st.lutCount, 2);
    assert.equal(st.hasLut, true);
    assert.equal(st.entityIndex, 269, 'StartDisabled=false 且权重最大的实体初始生效');
    assert.equal(st.targetname, 'cc_b');
    assert.equal(st.filename, 'b.raw');
    assert.equal(st.currentWeight, 0.5);
    assert.equal(st.targetWeight, 0.5);
    assert.equal(st.weight, 0.5);
    assert.deepEqual(st.entries.map((e) => [e.entityIndex, e.enabled, e.currentWeight]), [[194, false, 0], [269, true, 0.5]]);
    const r0 = mgr.getRenderState();
    assert.ok(r0.texture, '激活实体带 DataTexture');
    assert.equal(r0.weight, 0.5);
    assert.equal(r0.entityIndex, 269);

    // Disable：fadeOutDuration=0.2 线性衰减到 0。
    assert.equal(mgr.applyCommand({ entity: 269, action: 'disable' }), true);
    st = mgr.getDebugState(true);
    assert.equal(st.entityIndex, 269, '淡出期间仍按当前权重生效');
    assert.equal(st.currentWeight, 0.5);
    assert.equal(st.targetWeight, 0);
    mgr.update(0.05);
    assert.ok(Math.abs(mgr.getDebugState(true).currentWeight - 0.375) < 1e-9, '0.05s / 0.2s → 0.375');
    mgr.update(0.15);
    st = mgr.getDebugState(true);
    assert.equal(st.currentWeight, 0);
    assert.equal(st.entityIndex, null, '全部权重归零后无生效实体');
    assert.equal(st.hasLut, false);
    assert.equal(st.weight, 0);
    assert.equal(mgr.getRenderState().texture, null);

    // Enable（fadeInDuration=1）+ SetWeight（改 maxweight）。
    assert.equal(mgr.applyCommand({ entity: 194, action: 'enable' }), true);
    st = mgr.getDebugState(true);
    assert.equal(st.entityIndex, 194);
    assert.equal(st.targetname, 'cc_a');
    assert.equal(st.currentWeight, 0);
    assert.equal(st.targetWeight, 1);
    mgr.update(0.25);
    assert.ok(Math.abs(mgr.getDebugState(true).currentWeight - 0.25) < 1e-9);
    assert.equal(mgr.applyCommand({ entity: 194, action: 'setweight', weight: 0.4 }), true);
    st = mgr.getDebugState(true);
    assert.ok(Math.abs(st.currentWeight - 0.1) < 1e-9, '0.4 × fade 0.25');
    assert.equal(st.targetWeight, 0.4);
    assert.equal(st.maxweight, 0.4);
    mgr.update(0.75);
    assert.ok(Math.abs(mgr.getDebugState(true).currentWeight - 0.4) < 1e-9);

    // 调试名称跟随较高权重，合成使用两张 LUT。
    assert.equal(mgr.applyCommand({ entity: 269, action: 'enable' }), true);
    st = mgr.getDebugState(true);
    assert.equal(st.entityIndex, 194, 'cc_b 淡入中权重仍为 0');
    mgr.update(0.2);
    st = mgr.getDebugState(true);
    assert.equal(st.entityIndex, 269, 'cc_b 0.5 大于 cc_a 0.4');
    assert.equal(st.weight, 0.9);
    const blend = mgr.getRenderState();
    assert.equal(blend.weight, 0.9);
    const version = blend.texture.version;
    assert.equal(mgr.getRenderState().texture.version, version);
    const a = cc.buildColorCorrectionTextureData(Buffer.from(gradientB64, 'base64'));
    const b = cc.buildColorCorrectionTextureData(Buffer.from(patternB64, 'base64'));
    for (const i of [0, 17, 581, 10000, 98306]) {
      assert.equal(blend.texture.image.data[i], Math.round((4 * a[i] + 5 * b[i]) / 9));
    }
    mgr.applyCommand({ entity: 269, action: 'disable' });
    mgr.update(0.2);
    st = mgr.getDebugState(true);
    assert.equal(st.entityIndex, 194, 'cc_b 淡出为 0 后回落到 cc_a');
    assert.equal(st.weight, 0.4);

    // killSwitch：内部 currentWeight 保留，实际应用 weight 为 0。
    st = mgr.getDebugState(false);
    assert.equal(st.killSwitch, false);
    assert.equal(st.currentWeight, 0.4);
    assert.equal(st.weight, 0);
    assert.equal(mgr.getDebugState(true).weight, 0.4, '恢复 killSwitch 后立即生效');

    // 非法输入。
    assert.equal(mgr.applyCommand({ entity: 999, action: 'enable' }), false);
    assert.equal(mgr.applyCommand({ entity: 194, action: 'setweight', weight: Number.NaN }), false);
    assert.equal(mgr.applyCommand({ entity: 194, action: 'setweight', weight: 5 }), true);
    assert.equal(mgr.getDebugState(true).maxweight, 1, 'maxweight 夹到 [0,1]');
    mgr.applyCommand({ entity: 194, action: 'setweight', weight: -2 });
    assert.equal(mgr.getDebugState(true).maxweight, 0);
    mgr.applyCommand({ entity: 194, action: 'setweight', weight: 1 });

    // fadeOutDuration=0.5 的平滑关闭。
    mgr.applyCommand({ entity: 194, action: 'disable' });
    mgr.update(0.25);
    assert.ok(Math.abs(mgr.getDebugState(true).currentWeight - 0.5) < 1e-9);
    assert.equal(mgr.getDebugState(true).targetWeight, 0);
    mgr.update(0.25);
    assert.equal(mgr.getDebugState(true).currentWeight, 0);

    // 时长为 0 即时切换。
    mgr.applyCommand({ entity: 194, action: 'enable' });
    assert.equal(mgr.getDebugState(true).currentWeight, 0, 'fadeInDuration=1 仍需时间');
  } finally {
    mgr.dispose();
  }
  const empty = mgr.getDebugState(true);
  assert.equal(empty.lutCount, 0);
  assert.equal(empty.hasLut, false);
  assert.equal(empty.entityIndex, null);
  assert.deepEqual(mgr.getRenderState(), { texture: null, weight: 0, entityIndex: null });
  mgr.dispose();
});

test('color-correction: StartDisabled=false 立即生效、时长为 0 即时开关、JSON 解析容错', () => {
  const mgr = cc.ColorCorrectionManager.fromJson(JSON.stringify([{
    entityIndex: 5, targetname: 'instant', filename: 'i.raw', maxweight: 0.75,
    fadeInDuration: 0, fadeOutDuration: 0, startDisabled: false, lutBase64: gradientB64,
  }]));
  try {
    assert.equal(mgr.getDebugState(true).currentWeight, 0.75);
    mgr.applyCommand({ entity: 5, action: 'disable' });
    assert.equal(mgr.getDebugState(true).currentWeight, 0, 'fadeOutDuration=0 即时归零');
    mgr.applyCommand({ entity: 5, action: 'enable' });
    assert.equal(mgr.getDebugState(true).currentWeight, 0.75, 'fadeInDuration=0 即时恢复');
  } finally {
    mgr.dispose();
  }
  const bad = [];
  const invalid = cc.ColorCorrectionManager.fromJson('{not json', (m) => bad.push(m));
  assert.equal(invalid.size, 0);
  assert.equal(bad.length, 1);
  const nonArray = [];
  assert.equal(cc.ColorCorrectionManager.fromJson('{"a":1}', (m) => nonArray.push(m)).size, 0);
  assert.equal(nonArray.length, 1);
  assert.equal(cc.ColorCorrectionManager.fromJson(null).size, 0);
  assert.equal(cc.ColorCorrectionManager.fromJson('[]').size, 0);
  const dupWarn = [];
  const dup = new cc.ColorCorrectionManager([
    { entityIndex: 1, lutBase64: gradientB64 },
    { entityIndex: 1, lutBase64: patternB64 },
    { entityIndex: -1, lutBase64: gradientB64 },
  ], (m) => dupWarn.push(m));
  assert.equal(dup.size, 1, '重复/负 entityIndex 跳过');
  assert.equal(dupWarn.length, 2);
  dup.dispose();
  const emptyState = cc.emptyColorCorrectionState(true);
  assert.deepEqual(emptyState, {
    killSwitch: true, hasLut: false, lutCount: 0, entityIndex: null, targetname: '', filename: '',
    currentWeight: 0, targetWeight: 0, maxweight: 0, weight: 0, entries: [],
  });
});

test('color-correction: __vbspColorCorrection 字面默认 true，false 即时关闭且不覆盖显式 false', () => {
  assert.equal(globalThis.__vbspColorCorrection, true, '模块初始化后全局开关字面为 true');
  assert.equal(cc.isColorCorrectionKillSwitchOn(), true);
  globalThis.__vbspColorCorrection = false;
  try {
    assert.equal(cc.isColorCorrectionKillSwitchOn(), false);
    const mgr = new cc.ColorCorrectionManager([{ entityIndex: 1, targetname: 't', maxweight: 1, lutBase64: gradientB64 }]);
    try {
      assert.equal(mgr.getDebugState().killSwitch, false);
      assert.equal(mgr.getDebugState().weight, 0, 'killSwitch=false 时应用权重为 0');
      assert.equal(mgr.getDebugState().currentWeight, 1, '内部当前权重保留，恢复后立即生效');
      globalThis.__vbspColorCorrection = true;
      assert.equal(mgr.getDebugState().weight, 1);
    } finally {
      mgr.dispose();
    }
  } finally {
    globalThis.__vbspColorCorrection = true;
  }
});

// ── Entity I/O：color_correction 类 + relay/logic_auto 延迟输出 ────────────────

function s6Block(flat) {
  const lines = [];
  for (let i = 0; i + 1 < flat.length; i += 2) lines.push('"' + flat[i] + '" "' + flat[i + 1] + '"');
  return '{\n' + lines.join('\n') + '\n}';
}

test('color-correction: 实体类 Enable/Disable/SetWeight、StartDisabled 与 relay/延迟输出转发', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const changes = [];
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => null,
    onColorCorrectionChange: (change) => changes.push(change),
  });
  try {
    const entities = [
      ['classname', 'color_correction', 'targetname', 'cc_target', 'filename', 'materials/correction/test.raw',
        'maxweight', '0.8', 'fadeInDuration', '0.25', 'fadeOutDuration', '0.5', 'minfalloff', '10', 'maxfalloff', '200',
        'StartDisabled', '1'],
      ['classname', 'logic_relay', 'targetname', 'relay_on', 'OnTrigger', 'cc_target,Enable,,0,-1'],
      ['classname', 'logic_auto', 'targetname', 'auto_delayed', 'spawnflags', '1',
        'OnMapSpawn', 'cc_target,SetWeight,0.35,9,-1'],
    ];
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    const ccEntity = gp.system.entList.findFirstByName('cc_target');
    assert.ok(ccEntity, 'color_correction 已建模为实体类');
    assert.equal(ccEntity.classname, 'color_correction');
    assert.equal(ccEntity.getNumber('maxweight'), 0.8);
    assert.equal(ccEntity.getNumber('fadeinduration'), 0.25);
    assert.equal(ccEntity.getNumber('fadeoutduration'), 0.5);
    assert.equal(ccEntity.getNumber('minfalloff'), 10);
    assert.equal(ccEntity.getNumber('maxfalloff'), 200);
    assert.equal(ccEntity.getBool('colorcorrectionenabled'), false, 'StartDisabled 初态关闭');
    assert.equal(changes.length, 0, '出生阶段不发多余事件（初态由 wasm 载荷给定）');

    gp.system.acceptInputOn('cc_target', 'Enable', Variant.void());
    assert.deepEqual(changes.at(-1), { entity: ccEntity.index, action: 'enable', duration: 0.25 });
    assert.equal(ccEntity.getBool('colorcorrectionenabled'), true);
    gp.system.acceptInputOn('cc_target', 'SetWeight', Variant.fromFloat(0.6));
    assert.deepEqual(changes.at(-1), { entity: ccEntity.index, action: 'setweight', weight: 0.6 });
    assert.equal(ccEntity.getNumber('maxweight'), 0.6);
    gp.system.acceptInputOn('cc_target', 'Disable', Variant.void());
    assert.deepEqual(changes.at(-1), { entity: ccEntity.index, action: 'disable', duration: 0.5 });
    assert.equal(ccEntity.getBool('colorcorrectionenabled'), false);

    // logic_relay OnTrigger → cc_target Enable（经事件队列，下一帧生效）。
    const before = changes.length;
    gp.system.acceptInputOn('relay_on', 'Trigger', Variant.void());
    gp.update(0.02, raw);
    assert.ok(changes.length > before);
    assert.deepEqual(changes.at(-1), { entity: ccEntity.index, action: 'enable', duration: 0.25 });

    // logic_auto OnMapSpawn 延迟 9s 的 SetWeight：9s 前不到达，9s 后到达。
    const beforeDelayed = changes.length;
    let seen = false;
    for (let t = 0; t < 8.5; t += 0.25) {
      gp.update(0.25, raw);
      if (changes.length > beforeDelayed) seen = true;
    }
    assert.equal(seen, false, '9s 延迟输出在 8.5s 前不应触发');
    for (let t = 8.5; t < 10; t += 0.25) gp.update(0.25, raw);
    const delayed = changes.find((c, i) => i >= beforeDelayed && c.action === 'setweight');
    assert.deepEqual(delayed, { entity: ccEntity.index, action: 'setweight', weight: 0.35 });

    // host sink 直连（attach/EffectSink 链路的兜底入口）。
    gp.system.host.setColorCorrection?.(ccEntity.index, 'setweight', 0.5);
    assert.deepEqual(changes.at(-1), { entity: ccEntity.index, action: 'setweight', weight: 0.5 });
    gp.system.acceptInputOn('cc_target', 'AddOutput', Variant.fromString('fadeinduration 10'));
    gp.system.acceptInputOn('cc_target', 'Enable');
    assert.equal(changes.at(-1).duration, 10);
    gp.system.acceptInputOn('cc_target', 'Kill');
    gp.update(0.05, raw);
    assert.deepEqual(changes.at(-1), { entity: ccEntity.index, action: 'remove' });
  } finally {
    gp.dispose();
  }
});

// ── world-builder：可选 export_color_corrections 消费 ──────────────────────────

const WORLD_BRUSH_JSON = JSON.stringify([
  { planes: [{ normal: [0, 0, 1], dist: 0 }], min: [0, 0, 0], max: [1, 1, 1], is_ladder: false, is_solid: true, entity: -1, start_solid: true },
]);
const WORLD_TRI_JSON = JSON.stringify([
  { name: 'stub', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices: [[0, 1, 2]], min: [0, 0, 0], max: [1, 1, 0] },
]);

function worldBuilderProc(overrides = {}) {
  return {
    metadata: () => JSON.stringify({ map_name: 'stub', num_faces: 1, num_vertices: 3, num_brushes: 1, num_models: 0 }),
    parse_spawn_points: () => JSON.stringify({ spawn_points: [{ classname: 'info_player_start', origin: [0, 100, 0], angles: [0, 0, 0] }], primary: 0 }),
    parse_teleports: () => '{"teleports":[]}',
    parse_pvs_data: () => '{}',
    export_brushes_planes: () => WORLD_BRUSH_JSON,
    export_brushes_planes_bin: () => new Uint8Array([1, 2, 3, 4]),
    export_model_phy_colliders: () => WORLD_TRI_JSON,
    export_model_tri_colliders: () => WORLD_TRI_JSON,
    export_model_colliders_bin: () => new Uint8Array([5, 6, 7, 8]),
    export_glb_with_pakfile_models_with_defaults_and_lights: () => new Uint8Array([9, 9, 9]),
    export_glb_with_pakfile_models: () => new Uint8Array([9, 9, 9]),
    take_mosaic_manifest: () => '{}',
    ...overrides,
  };
}

async function buildWith(overrides) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    return await buildWorldBundle(worldBuilderProc(overrides), { colliderEncoding: 'json' });
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('world-builder: 可选 export_color_corrections 调用时机与缺导出兼容', async () => {
  const calls = [];
  const payload = JSON.stringify([{ entityIndex: 194, targetname: 'synthetic_cc', filename: 'stub.raw', lutBase64: gradientB64 }]);
  const bundle = await buildWith({
    export_color_corrections: () => { calls.push('cc'); return payload; },
    export_glb_with_pakfile_models_with_defaults_and_lights: () => { calls.push('glb'); return new Uint8Array([9, 9, 9]); },
  });
  assert.equal(bundle.colorCorrectionsJson, payload, '载荷原样进 WorldBundle');
  assert.deepEqual(calls, ['cc', 'glb'], '必须在 export_glb* 之前调用');
  const legacy = await buildWith({});
  assert.equal(legacy.colorCorrectionsJson, undefined, '旧 wasm 无导出保持 undefined');
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const failed = await buildWith({ export_color_corrections: () => { throw new Error('no pak'); } });
    assert.equal(failed.colorCorrectionsJson, undefined, '导出抛错不影响其余产物');
  } finally {
    console.warn = realWarn;
  }
  assert.ok(warnings.some((w) => w.includes('color_correction')));
});
