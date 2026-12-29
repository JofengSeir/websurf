/**
 * ts-shared 及共享渲染/回放逻辑的 Node 单测。
 *
 * 覆盖 ts-shared、共享渲染层、回放与 debug-tools 的核心逻辑：
 * - src/ts-shared/app/sim-clock.ts      固定步长累加器（时基、钳制、频率、统计、回调）；
 * - src/ts-shared/input/key-mask.ts、input-layer.ts  键位掩码与输入累加/消费；
 * - src/ts-shared/app/config-sync.ts    全量同步与增量 patch 的纯边界；
 * - src/ts-shared/phys/world-builder.ts 碰撞数据 JSON/WSBW 编码降级（二进制块成对不变量）；
 * - src/renderer-shared 的场景/水面/可见性/后处理/渲染设置/渲染 SAB 与帧调度单测；
 * - src/replay 的回放解析与 src/debug-tools 的调试工具单测。
 *
 * 运行：node src/scripts/test-ts-shared.mjs（或根目录 npm run test:ts）。
 * 依赖：只用 Node 内置 node:test / node:assert/strict；TS 由各端已有的 esbuild 在内存中转译，
 *       不依赖 Node 22 的 --experimental-strip-types（CI 是 Node 22，见 ci-gates.yml）。
 * 约定：全部用假时钟 / 假调度器，不睡真实时间，整套 < 2s。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 三端各自装了 esbuild（根没有）：按 debug -> game -> viewer -> 根 依次解析。 */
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

const tmpDir = mkdtempSync(path.join(tmpdir(), 'websurf-ts-shared-'));
process.on('exit', () => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响测试结论
  }
});

/**
 * 读 .ts 源码（含相对 import）-> esbuild 打包成单文件 ESM -> 写临时目录 -> 动态 import。
 *
 * 用于「纯函数长在实体类文件里」的模块（如 `classes/brush.ts`）：单文件转译会留下未解析的
 * `../start-solid.js` 等 import。打包只引入共享层纯 TS，不碰 three/wasm。
 */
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

async function loadTsBundle(relPath, name) {
  const built = await esbuild.build({
    entryPoints: [path.isAbsolute(relPath) ? relPath : path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    plugins: [externalThreePlugin],
    write: false,
    logLevel: 'silent',
  });
  const outFile = path.join(tmpDir, name + '.mjs');
  writeFileSync(outFile, built.outputFiles[0].text, 'utf8');
  return import(pathToFileURL(outFile).href);
}

/** 读 .ts 源码 -> esbuild 转译成 ESM -> 写临时目录 -> 动态 import。 */
async function loadTs(relPath, name) {
  const source = readFileSync(path.join(root, relPath), 'utf8');
  const transformed = esbuild.transformSync(source, {
    loader: 'ts',
    format: 'esm',
    target: 'node20',
    sourcefile: relPath,
  });
  const outFile = path.join(tmpDir, name + '.mjs');
  writeFileSync(outFile, transformed.code, 'utf8');
  return import(pathToFileURL(outFile).href);
}

const { createSimClock } = await loadTs('src/ts-shared/app/sim-clock.ts', 'sim-clock');
const { KEY_MASK, keysToMask, maskToKeys } = await loadTs('src/ts-shared/input/key-mask.ts', 'key-mask');
const { createConfigSync } = await loadTs('src/ts-shared/app/config-sync.ts', 'config-sync');
const optimizeFlagsMod = await loadTs('src/ts-shared/app/optimize-flags.ts', 'optimize-flags');
// 门平移换算是 `classes/brush.ts` 的一部分（独立成模块会让 debug 端的 `__esm` 包装差异
// 触发 shared-artifacts 的跨端文本分叉判定），因此打包该文件后 import。
const {
  doorMoveDirection,
  doorModelSize,
  doorMoveDistance,
  doorMoveSpeed,
  doorTravelSeconds,
  doorMoveOffset,
  funcRotatingAxis,
  rotatingSpeedLimit,
  rotatingDegreesToRadians,
  axisAngleEuler,
  rotDoorAxis,
  rotDoorSpeed,
  rotDoorAngleEuler,
} = await loadTsBundle('src/ts-shared/entity/classes/brush.ts', 'entity-brush');
// 碰撞数据编码降级：只打包共享层 TS（不碰 wasm），用桩 proc 驱动 buildWorldBundle。
const { buildWorldBundle } = await loadTsBundle('src/ts-shared/phys/world-builder.ts', 'phys-world-builder');
// 实体运行期宿主：验证 load() 保留出生期 func_door 镜像并在 update() 重放到 predPhys。
const { EntityGameplay } = await loadTsBundle('src/ts-shared/gameplay/entity-gameplay.ts', 'entity-gameplay');
const { EntitySystem, createRecordingHost } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'entity-system');
// 预测呈现循环：验证 phys.tick 返回状态复用与 afterTick/take_event 回退条件。
const { createPlayerPresentation } = await loadTsBundle('src/ts-shared/app/player-presentation.ts', 'player-presentation');

// 近平面控制器：验证纯转视角不触发球距离重扫、ratio=0 命中短路。
const { NearPlaneController } = await loadTsBundle('src/renderer-shared/camera/near-plane.ts', 'near-plane');
// 渲染回归：BloomPostFx 复用帧跳过模糊 + VisibilityController 静态包围缓存 + 水面斜裁剪 + 透明排序。
const { BloomPostFx, buildDepthProxy } = await loadTsBundle('src/renderer-shared/environment/post-fx.ts', 'post-fx');
const { createRenderFrameContext, mirrorFrameContext } = await loadTsBundle('src/renderer-shared/scene/render-context.ts', 'render-context');
const { VisibilityController, LOD_PVS_HIDDEN } = await loadTsBundle('src/renderer-shared/scene/visibility-controller.ts', 'visibility-controller');
const { applyObliqueWaterClip } = await loadTsBundle('src/renderer-shared/shader/water/planar-reflect.ts', 'planar-reflect');
const { TransparentSorter } = await loadTsBundle('src/renderer-shared/scene/transparent-sorter.ts', 'transparent-sorter');
const { mergeIntoChunks, mergeOpaqueByMaterial, mergeOrderIndependentByMaterial, mergeRigidPivotByMaterial } = await loadTsBundle('src/renderer-shared/scene/scene-optimizer.ts', 'scene-optimizer');
const { mergeWaterSurfaces } = await loadTsBundle('src/renderer-shared/scene/water-merge.ts', 'water-merge');
const { SpriteGlows } = await loadTsBundle('src/renderer-shared/effects/sprites.ts', 'entity-sprites');
const { Beams } = await loadTsBundle('src/renderer-shared/effects/beams.ts', 'entity-beams');
const { DynamicPointLights } = await loadTsBundle('src/renderer-shared/effects/dynamic-lights-rig.ts', 'entity-lights');
const { prepareClusterIndex, applyClusterIndex } = await loadTsBundle('src/renderer-shared/scene/cluster-filter.ts', 'cluster-filter');
const { PlaneInspector } = await loadTsBundle('src/debug-tools/plane-inspector.ts', 'plane-inspector');
const { applyWaterShaders, renderWaterFramePasses, resetWaterShaders } = await loadTsBundle('src/renderer-shared/shader/water.ts', 'water');
const {
  parseVdxtBuffer,
  createDxtTexture,
  decodeDxtMip0ToRgba,
  VDXT_HEADER_BYTES,
} = await loadTsBundle('src/renderer-shared/scene/dxt-texture.ts', 'dxt-texture');
const { applyTextureQuality } = await loadTsBundle('src/renderer-shared/scene/texture-quality.ts', 'texture-quality');
const { expandInstancedProps, INST_PROP_STRIDE_FLOATS } = await loadTsBundle('src/renderer-shared/scene/instanced-props.ts', 'instanced-props');
const { disposeObject } = await loadTsBundle('src/renderer-shared/scene/dispose.ts', 'dispose');

// 旋转枢轴的「rest 零变化」不变量：组位置 = pivot、mesh 局部位置 = 原位置 - pivot 时，
// 世界坐标在旋转 0 的情况下逐分量不变（pivot 加回本身的抵消）。
const {
  dynamicEntityGroupPlacement,
  markDynamicEntities,
  collectDynamicEntityGroups,
  DYNAMIC_ENTITY_PIVOT_KEY,
} = await loadTsBundle('src/renderer-shared/scene/dynamic-entities.ts', 'dynamic-entities');
const THREE = await import('three');


const { normalizeDeployId, isStaleDeploy, deployVersionUrl } = await loadTs(
  'src/ts-shared/app/deploy-freshness.ts',
  'deploy-freshness',
);

function near(actual, expected, relTol) {
  return Math.abs(actual - expected) <= Math.abs(expected) * relTol;
}

/** 固定步长时钟的假时钟推进：首次 pump 只建立时基，之后按 tickMs 手动推进。 */
function advance(clock, baseMs, durationMs, tickMs) {
  let steps = 0;
  for (let t = tickMs; t <= durationMs + 1e-9; t += tickMs) {
    steps += clock.pump(baseMs + t);
  }
  return steps;
}

/** 不落地的调度器桩：避免单测启动真实 MessageChannel 泵。 */
const fakeScheduler = { post() {}, delay() {}, cancel() {}, dispose() {} };

// ── deploy-freshness：静态页部署自检的纯边界 ─────────────────────────────────────

test('deploy-freshness: 部署 id 只接受 r<run>-<sha7>，占位符/畸形值一律忽略', () => {
  assert.equal(normalizeDeployId(' r325-71eae5a '), 'r325-71eae5a');
  assert.equal(normalizeDeployId('R325-ABCDEF1'), 'R325-ABCDEF1');
  assert.equal(normalizeDeployId('__DEPLOY_ID__'), null);
  assert.equal(normalizeDeployId(''), null);
  assert.equal(normalizeDeployId(null), null);
  assert.equal(normalizeDeployId(325), null);
  assert.equal(normalizeDeployId('r1-abcdef'), null, 'sha 不足 7 位应拒绝');
  assert.equal(normalizeDeployId('v325-abcdef1'), null, '前缀必须是 r');
});

test('deploy-freshness: 只有两边的部署 id 都合法且不同才算过期', () => {
  assert.equal(isStaleDeploy('r325-71eae5a', 'r326-aaaaaaaa'), true);
  assert.equal(isStaleDeploy('r325-71eae5a', 'r325-71eae5a'), false);
  assert.equal(isStaleDeploy(null, 'r326-aaaaaaaa'), false);
  assert.equal(isStaleDeploy('r325-71eae5a', '__DEPLOY_ID__'), false);
  assert.equal(isStaleDeploy('__DEPLOY_ID__', 'r326-aaaaaaaa'), false);
});

test('deploy-freshness: version.json 取页面同目录，兼容目录/页面/无扩展名三种 URL', () => {
  const base = 'https://jofengseir.github.io/websurf';
  assert.equal(deployVersionUrl(base + '/game/'), base + '/game/version.json');
  assert.equal(deployVersionUrl(base + '/game/index.html?x=1#y'), base + '/game/version.json');
  assert.equal(deployVersionUrl(base + '/game'), base + '/game/version.json');
  assert.equal(deployVersionUrl(base + '/'), base + '/version.json');
  assert.equal(deployVersionUrl(base + '/index.html'), base + '/version.json');
  assert.equal(deployVersionUrl(base + '/game/app.js'), base + '/game/version.json');
});

// ── sim-clock：固定步长累加器 ───────────────────────────────────────────────────

test('sim-clock: 首次 pump 只建立时基，返回 0 步', () => {
  const clock = createSimClock({ step: () => {}, getTargetHz: () => 60 });
  assert.equal(clock.pump(1000), 0);
  assert.equal(clock.stats.steps, 0);
});

test('sim-clock: 60Hz 下 1s 推进约 60 步，且每步 dt 恒为 1/60', () => {
  const dts = [];
  const clock = createSimClock({ step: (dt) => dts.push(dt), getTargetHz: () => 60 });
  clock.pump(0);
  const steps = advance(clock, 0, 1000, 10);
  assert.ok(near(steps, 60, 0.02), 'steps=' + steps);
  assert.ok(dts.length > 0 && dts.every((dt) => Math.abs(dt - 1 / 60) < 1e-12));
  assert.equal(clock.stats.steps, dts.length);
});

test('sim-clock: cap 生效（target 1000 + cap 120 -> 120Hz）', () => {
  const clock = createSimClock({ step: () => {}, getTargetHz: () => 1000, getCapHz: () => 120 });
  clock.pump(0);
  const steps = advance(clock, 0, 1000, 10);
  assert.ok(near(steps, 120, 0.03), 'steps=' + steps);
  assert.equal(clock.stats.targetHz, 1000);
  assert.equal(clock.stats.capHz, 120);
});

test('sim-clock: 默认 maxCatchUpMs=50 丢弃卡顿欠账（5s 跳跃只补 50 步）', () => {
  const clock = createSimClock({ step: () => {}, getTargetHz: () => 1000 });
  clock.pump(0);
  assert.equal(clock.pump(5000), 50);
  assert.equal(clock.stats.steps, 50);
  assert.equal(clock.stats.lastOwedMs, 5000);
});

test('sim-clock: 单拍补步硬上限 64（MAX_STEPS_PER_PUMP）', () => {
  const clock = createSimClock({ step: () => {}, getTargetHz: () => 1000, maxCatchUpMs: 250 });
  clock.pump(0);
  assert.equal(clock.pump(5000), 64);
});

test('sim-clock: 期望频率夹到 [1, 2000]', () => {
  const high = createSimClock({ step: () => {}, getTargetHz: () => 5000 });
  high.pump(0);
  assert.equal(high.stats.targetHz, 2000);
  const low = createSimClock({ step: () => {}, getTargetHz: () => 0 });
  low.pump(0);
  assert.equal(low.stats.targetHz, 1);
});

test('sim-clock: 非法频率回退 / 沿用上一有效值', () => {
  let target = Number.NaN;
  const clock = createSimClock({ step: () => {}, getTargetHz: () => target });
  clock.pump(0);
  assert.equal(clock.stats.targetHz, 1);
  target = 480;
  clock.pump(4);
  assert.equal(clock.stats.targetHz, 480);
  target = Number.NaN;
  clock.pump(8);
  assert.equal(clock.stats.targetHz, 480);
});

test('sim-clock: 时间戳回拨按经过 0 处理（不产生负步数）', () => {
  const clock = createSimClock({ step: () => {}, getTargetHz: () => 480 });
  clock.pump(1000);
  assert.equal(clock.pump(0), 0);
  const nanSteps = clock.pump(Number.NaN);
  assert.equal(typeof nanSteps, 'number');
  assert.ok(nanSteps >= 0);
});

test('sim-clock: setOnRate 只在有效频率变化时回调，null 取消订阅', () => {
  const rates = [];
  let target = 240;
  const clock = createSimClock({ step: () => {}, getTargetHz: () => target });
  clock.setOnRate((rate) => rates.push(rate));
  clock.pump(0);
  clock.pump(10);
  assert.deepEqual(rates, []);
  target = 480;
  clock.pump(20);
  assert.deepEqual(rates, [480]);
  clock.setOnRate(null);
  target = 240;
  clock.pump(30);
  assert.deepEqual(rates, [480]);
});

test('sim-clock: start/stop 幂等且只翻转 running（注入调度器桩，不跑真实泵）', () => {
  const clock = createSimClock({ step: () => {}, getTargetHz: () => 60, scheduler: fakeScheduler });
  assert.equal(clock.running, false);
  clock.start();
  assert.equal(clock.running, true);
  clock.start();
  clock.stop();
  assert.equal(clock.running, false);
  clock.stop();
});

test('sim-clock: step 抛错向 pump 调用方传播', () => {
  const clock = createSimClock({
    step: () => {
      throw new Error('boom');
    },
    getTargetHz: () => 1000,
  });
  clock.pump(0);
  assert.throws(() => clock.pump(10), /boom/);
});

// ── key-mask：按键位掩码 ───────────────────────────────────────────────────────

test('key-mask: keysToMask / maskToKeys 位掩码往返', () => {
  const mask = KEY_MASK.forward | KEY_MASK.jump;
  const keys = maskToKeys(mask);
  assert.equal(keys.forward, true);
  assert.equal(keys.jump, true);
  assert.equal(keys.backward, false);
  assert.equal(keysToMask(keys), mask);
  assert.equal(keysToMask(maskToKeys(0)), 0);
});

// ── config-sync：全量同步 / 增量 patch ─────────────────────────────────────────

function makeSync(hooks) {
  const calls = [];
  const config = { render: { fov: 90, vsync: true }, audio: { volume: 0.8 } };
  const sync = createConfigSync({
    config,
    sections: ['render', 'audio'],
    send: (section, patch) => calls.push(['send', section, patch]),
    render: {
      render: (patch) => calls.push(['render', 'render', patch]),
      audio: (patch) => calls.push(['render', 'audio', patch]),
    },
    afterSection: (section, patch) => calls.push(['after', section, patch]),
    ...(hooks || {}),
  });
  return { sync, config, calls };
}

test('config-sync: syncConfig 按 sections 顺序逐段全量下发', () => {
  const { sync, calls } = makeSync();
  sync.syncConfig();
  const sends = calls.filter((c) => c[0] === 'send');
  assert.deepEqual(sends.map((c) => c[1]), ['render', 'audio']);
  assert.deepEqual(sends[0][2], { fov: 90, vsync: true });
  assert.deepEqual(sends[1][2], { volume: 0.8 });
});

test('config-sync: render -> send -> afterSection 顺序稳定', () => {
  const { sync, calls } = makeSync();
  sync.syncConfig({ sections: ['render'] });
  assert.deepEqual(calls.map((c) => c[0]), ['render', 'send', 'after']);
});

test('config-sync: syncConfig({ render: false }) 跳过主线程副作用', () => {
  const { sync, calls } = makeSync();
  sync.syncConfig({ render: false });
  assert.equal(calls.some((c) => c[0] === 'render'), false);
  assert.equal(calls.filter((c) => c[0] === 'send').length, 2);
});

test('config-sync: applyPatch 只下发真正变化的字段', () => {
  const { sync, config, calls } = makeSync();
  sync.syncConfig();
  calls.length = 0;
  sync.applyPatch('render', { fov: 100 });
  assert.equal(config.render.fov, 100);
  const sends = calls.filter((c) => c[0] === 'send');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0][2], { fov: 100 });
});

test('config-sync: applyPatch 无变化时不下发（含同值重复 patch）', () => {
  const { sync, calls } = makeSync();
  assert.deepEqual(calls, []);
  sync.applyPatch('render', { fov: 90 });
  assert.equal(calls.filter((c) => c[0] === 'send').length, 0);
});

test('config-sync: transform 返回 null 时该段完全丢弃（不 render / 不 send / 不记快照）', () => {
  const { sync, calls } = makeSync({ transform: (section) => (section === 'audio' ? null : undefined) });
  sync.syncConfig();
  const sends = calls.filter((c) => c[0] === 'send');
  assert.deepEqual(sends.map((c) => c[1]), ['render']);
  calls.length = 0;
  sync.applyPatch('audio', { volume: 0.1 });
  assert.equal(calls.length, 0);
});

test('config-sync: snapshot 返回 sections 的深拷贝', () => {
  const { sync, config } = makeSync();
  const snap = sync.snapshot();
  assert.deepEqual(snap, { render: { fov: 90, vsync: true }, audio: { volume: 0.8 } });
  snap.render.fov = 12;
  assert.equal(config.render.fov, 90);
});

// ── door-motion：func_door 平移换算 ────────────────────────────────────────────
// 口径对照 Source `CBaseDoor::Spawn`：方向由 `AngleVectors` 的 forward 转 Y-up，
// 行程 = |dir·OBB| - lip，speed 是 HU/s。真实样例来自
// test/maps/ze_cursed_bear_tales_v1_2.bsp（Y-up 尺寸 = BSP model AABB 的 [y,z,x]）。

function vecNear(actual, expected, tol = 1e-9) {
  assert.equal(actual.length, 3, '三维向量');
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= tol, '[' + actual.join(',') + '] != [' + expected.join(',') + ']');
  }
}

test('door-motion: movedir 角度 → Y-up 单位向量（pitch/yaw，roll 不参与）', () => {
  vecNear(doorMoveDirection([-90, 0, 0]), [0, 1, 0]);
  vecNear(doorMoveDirection([90, 0, 0]), [0, -1, 0]);
  vecNear(doorMoveDirection([0, 0, 0]), [0, 0, 1]);
  vecNear(doorMoveDirection([0, 90, 0]), [1, 0, 0]);
  vecNear(doorMoveDirection([0, 180, 0]), [0, 0, -1]);
  vecNear(doorMoveDirection([0, 270, 0]), [-1, 0, 0]);
  vecNear(doorMoveDirection([0, 15, 0]), [Math.sin(Math.PI / 12), 0, Math.cos(Math.PI / 12)]);
  vecNear(doorMoveDirection([0, 90, 45]), doorMoveDirection([0, 90, 0]));
});

test('door-motion: 缺键/非法 movedir 返回 null（调用方回退旧隐藏近似）', () => {
  assert.equal(doorMoveDirection(undefined), null);
  assert.equal(doorMoveDirection(null), null);
  assert.equal(doorMoveDirection([]), null);
  assert.equal(doorMoveDirection([0, 0]), null);
  assert.equal(doorMoveDirection([Number.NaN, 0, 0]), null);
});

test('door-motion: brush 体积并集尺寸（AABB 平移不变，等价 OBB 尺寸）', () => {
  assert.deepEqual(doorModelSize([{ mins: [0, 0, 0], maxs: [10, 20, 30] }]), [10, 20, 30]);
  assert.deepEqual(doorModelSize([
    { mins: [-5, 0, 0], maxs: [0, 4, 8] },
    { mins: [0, 10, -2], maxs: [6, 12, 8] },
  ]), [11, 12, 10]);
  assert.equal(doorModelSize([]), null);
  assert.equal(doorModelSize(undefined), null);
});

test('door-motion: 行程 = |dir·OBB| - lip，投影小于 lip 时钳 0', () => {
  const size = [320, 304, 36];
  assert.equal(doorMoveDistance(size, [0, 1, 0], 64), 240); // lvl2_door
  assert.equal(doorMoveDistance([1, 656, 168], [0, 1, 0], 300), 356); // lvl1_door_08
  assert.equal(doorMoveDistance(size, [0, 1, 0], 0), 304);
  assert.equal(doorMoveDistance(size, [0, 1, 0], 304), 0);
  assert.equal(doorMoveDistance(size, [0, 1, 0], 400), 0);
  assert.ok(near(doorMoveDistance([356, 16, 356], [Math.SQRT1_2, 0, Math.SQRT1_2], 0), 503.46, 1e-4)); // 45° 门
  assert.equal(doorMoveDistance(size, undefined, 0), 0);
  assert.equal(doorMoveDistance(undefined, [0, 1, 0], 0), 0);
});

test('door-motion: speed 0/非有限/负数回落到 Source 默认 100 HU/s', () => {
  assert.equal(doorMoveSpeed(0), 100);
  assert.equal(doorMoveSpeed(-3), 100);
  assert.equal(doorMoveSpeed(Number.NaN), 100);
  assert.equal(doorMoveSpeed(250), 250);
});

test('door-motion: 行程时长 = 距离 / speed，按剩余进度线性折算', () => {
  assert.equal(doorTravelSeconds(240, 100), 2.4);
  assert.equal(doorTravelSeconds(240, 0), 2.4); // speed 0 → 100
  assert.equal(doorTravelSeconds(240, 100, 0.25), 0.6);
  assert.equal(doorTravelSeconds(240, 100, -0.5), 1.2);
  assert.equal(doorTravelSeconds(0, 100), 0);
  assert.equal(doorTravelSeconds(156, 1), 156); // speed=1：忠实 Source 的慢速
});

test('door-motion: 位移 = 方向 * 行程 * progress，progress 钳 0..1', () => {
  vecNear(doorMoveOffset([0, 1, 0], 240, 0.5), [0, 120, 0]);
  vecNear(doorMoveOffset([0, 1, 0], 240, 2), [0, 240, 0]);
  vecNear(doorMoveOffset([0, 1, 0], 240, -1), [0, 0, 0]);
  vecNear(doorMoveOffset(undefined, 240, 1), [0, 0, 0]);
  vecNear(doorMoveOffset([1, 0, 0], 240, 0), [0, 0, 0]);
});

// ── rotation：func_rotating / func_door_rotating 的轴与角度换算 ────────────────
// 轴语义以 bmodels.cpp:673-684 的 QAngle + physics_main.cpp:794-797 的欧拉积分 +
// vector.h:2191-2196 的 QAngleToAngularImpulse 为准：flag4 绕 Source X、flag8 绕 Source Y、
// 默认绕 Source Z；换到 three 轴序（convert.rs 的 map_coords）即 [0,0,1] / [1,0,0] / [0,1,0]。

test('rotation: func_rotating 轴旗标 → three 轴（X/Y/Z + BACKWARDS）', () => {
  vecNear(funcRotatingAxis(0), [0, 1, 0]); // 默认 Y_AXIS 名 → 实际绕 Source Z（竖直）
  vecNear(funcRotatingAxis(4), [0, 0, 1]); // Z_AXIS 名 → 实际绕 Source X
  vecNear(funcRotatingAxis(8), [1, 0, 0]); // X_AXIS 名 → 实际绕 Source Y
  vecNear(funcRotatingAxis(2), [0, -1, 0]); // BACKWARDS 取负
  vecNear(funcRotatingAxis(6), [0, 0, -1]);
  vecNear(funcRotatingAxis(10), [-1, 0, 0]);
  // BSP 实证（ze_cursed，flags / 数量）：512×2、513×1、516×1、580×1、581×2、582×1、585×4；
  // 其中 512 是 SMALL/LARGE 半径位，不影响轴。
  vecNear(funcRotatingAxis(513), [0, 1, 0]); // 512+1 lvl2_rotate（START_ON + 默认轴）
  vecNear(funcRotatingAxis(516), [0, 0, 1]); // 512+4 piege01
  vecNear(funcRotatingAxis(581), [0, 0, 1]); // 512+64+4+1 lvl2_rotate5/6
  vecNear(funcRotatingAxis(585), [1, 0, 0]); // 512+64+8+1 lvl2_rotate01..4
  vecNear(funcRotatingAxis(Number.NaN), [0, 1, 0]);
});

test('rotation: maxspeed 0/非有限回落 100、负值取绝对值', () => {
  assert.equal(rotatingSpeedLimit(0), 100);
  assert.equal(rotatingSpeedLimit(Number.NaN), 100);
  assert.equal(rotatingSpeedLimit(Number.POSITIVE_INFINITY), 100);
  assert.equal(rotatingSpeedLimit(-80), 80);
  assert.equal(rotatingSpeedLimit(8), 8);
  assert.equal(rotatingSpeedLimit(100), 100);
});

test('rotation: 角度→弧度与单轴欧拉写回，rest（0°）严格恒等', () => {
  assert.equal(rotatingDegreesToRadians(180), Math.PI);
  assert.equal(rotatingDegreesToRadians(90), Math.PI / 2);
  assert.equal(rotatingDegreesToRadians(Number.NaN), 0);
  vecNear(axisAngleEuler([0, 1, 0], Math.PI / 2), [0, Math.PI / 2, 0]);
  vecNear(axisAngleEuler([1, 0, 0], Math.PI), [Math.PI, 0, 0]);
  vecNear(axisAngleEuler([0, 0, 1], -Math.PI / 4), [0, 0, -Math.PI / 4]);
  // rest 不变量：未旋转时三分量必须都是 0（否则枢轴组会带着初始旋转出生）。
  vecNear(axisAngleEuler([0, 1, 0], 0), [0, 0, 0]);
  vecNear(axisAngleEuler([0, 0, 1], rotatingDegreesToRadians(0)), [0, 0, 0]);
  vecNear(axisAngleEuler(null, 1.23), [0, 0, 0]);
  vecNear(axisAngleEuler([Number.NaN, 0, 0], 1), [0, 0, 0]);
});

test('rotation: func_door_rotating 轴（YAW/ROLL/PITCH + BACKWARDS）', () => {
  vecNear(rotDoorAxis(0), [0, 1, 0]); // 默认 YAW → 竖直
  vecNear(rotDoorAxis(2), [0, -1, 0]);
  vecNear(rotDoorAxis(64), [0, 0, 1]); // ROTATE_ROLL → 绕 Source X
  vecNear(rotDoorAxis(128), [1, 0, 0]); // ROTATE_PITCH → 绕 Source Y
  vecNear(rotDoorAxis(66), [0, 0, -1]);
  vecNear(rotDoorAxis(130), [-1, 0, 0]);
  vecNear(rotDoorAxis(12), [0, 1, 0]); // ze_cursed flags=12（NONSOLID_TO_PLAYER|PASSABLE）非轴
  vecNear(rotDoorAxis(Number.NaN), [0, 1, 0]);
});

test('rotation: 旋转门速度 0/非有限/负数回落 100 度/秒', () => {
  assert.equal(rotDoorSpeed(0), 100);
  assert.equal(rotDoorSpeed(-30), 100);
  assert.equal(rotDoorSpeed(Number.NaN), 100);
  assert.equal(rotDoorSpeed(30), 30);
  assert.equal(rotDoorSpeed(300), 300);
});

test('rotation: 旋转门角度按 progress 线性插值并钳 0..1', () => {
  vecNear(rotDoorAngleEuler([0, 1, 0], 180, 0), [0, 0, 0]);
  vecNear(rotDoorAngleEuler([0, 1, 0], 180, 0.5), [0, Math.PI / 2, 0]);
  vecNear(rotDoorAngleEuler([0, 1, 0], 180, 1), [0, Math.PI, 0]);
  vecNear(rotDoorAngleEuler([0, 1, 0], 180, 2), [0, Math.PI, 0]);
  vecNear(rotDoorAngleEuler([0, 1, 0], 180, -1), [0, 0, 0]);
  vecNear(rotDoorAngleEuler([0, 0, 1], 90, 1), [0, 0, Math.PI / 2]);
  vecNear(rotDoorAngleEuler([0, 1, 0], 180, Number.NaN), [0, 0, 0]);
});

test('rotation: 枢轴组放置的 rest 零变化不变量（world = pivot + worldPos - pivot）', () => {
  const pivot = [12556, 12896, -140]; // lvl2_rotate 的 BSP origin
  const meshWorld = [12556, 12896, -140]; // 合并后 mesh 已清零局部变换，世界坐标 = 0；这里取与 pivot 重合的最简分支
  const placed = dynamicEntityGroupPlacement(pivot, meshWorld);
  vecNear(placed.position, pivot);
  vecNear(placed.meshOffset, [0, 0, 0]);
  const world = [placed.position[0] + placed.meshOffset[0], placed.position[1] + placed.meshOffset[1], placed.position[2] + placed.meshOffset[2]];
  vecNear(world, meshWorld);
  // 带内部偏移的 mesh（多 primitive / 非零局部变换）：世界坐标同样逐分量不变。
  const offsetWorld = [12600, 12896, -100];
  const placed2 = dynamicEntityGroupPlacement(pivot, offsetWorld);
  vecNear(placed2.position, pivot);
  vecNear(placed2.meshOffset, [44, 0, 40]);
  vecNear([
    placed2.position[0] + placed2.meshOffset[0],
    placed2.position[1] + placed2.meshOffset[1],
    placed2.position[2] + placed2.meshOffset[2],
  ], offsetWorld);
  // 未合并路径：子 mesh 世界坐标 = 实体 origin（父链平移仍在），偏移应为 0 而不是 -pivot。
  vecNear(dynamicEntityGroupPlacement(pivot, pivot).meshOffset, [0, 0, 0]);
  // 缺 pivot（旧 GLB / 无 origin 实体）→ 组在原点，不旋转。
  vecNear(dynamicEntityGroupPlacement(null, [4, 5, 6]).position, [0, 0, 0]);
  vecNear(dynamicEntityGroupPlacement(null, [4, 5, 6]).meshOffset, [4, 5, 6]);
  vecNear(dynamicEntityGroupPlacement([1, Number.NaN, 3], [1, 2, 3]).position, [1, 0, 3]);
});

test('rotation: 动态实体组绕自身 BSP origin 旋转（rest 世界坐标零变化）', () => {
  // 造一个未合并的场景：实体节点 translation = BSP origin（GLB 导出即如此），
  // mesh 几何已世界烘焙、局部变换单位阵（scene-optimizer 的 exclude 分支结果）。
  const root = new THREE.Scene();
  const entityNode = new THREE.Group();
  entityNode.name = 'brush_5';
  entityNode.userData.vbsp_entity_index = 5;
  entityNode.userData.vbsp_model = '*1';
  entityNode.position.set(10, 20, 30);
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  mesh.userData.vbsp_entity_index = 5;
  entityNode.add(mesh);
  root.add(entityNode);

  assert.equal(markDynamicEntities(root, new Set([5])), 1);
  assert.deepEqual(mesh.userData[DYNAMIC_ENTITY_PIVOT_KEY], [10, 20, 30]);
  // 合并路径：exclude 分支把顶点烘焙到世界空间、局部变换清零，mesh 成为新 root 的直接子节点。
  root.add(mesh);
  mesh.position.set(0, 0, 0);
  mesh.rotation.set(0, 0, 0);
  mesh.scale.set(1, 1, 1);
  const groups = collectDynamicEntityGroups(root);
  const group = groups.get(5);
  assert.ok(group, '组已建立');
  assert.deepEqual([group.position.x, group.position.y, group.position.z], [10, 20, 30]);
  assert.deepEqual([mesh.position.x, mesh.position.y, mesh.position.z], [-10, -20, -30]);

  root.updateMatrixWorld(true);
  const pivotPoint = new THREE.Vector3(10, 20, 30); // 恰在枢轴上的顶点
  const offPoint = new THREE.Vector3(11, 20, 30); // 枢轴 +1 HU
  const worldOf = (v) => v.clone().applyMatrix4(mesh.matrixWorld);
  vecNear(worldOf(pivotPoint).toArray(), [10, 20, 30], 1e-6); // rest：零变化
  vecNear(worldOf(offPoint).toArray(), [11, 20, 30], 1e-6);

  group.rotation.y = Math.PI / 2; // func_rotating 默认轴（three Y = 竖直）
  root.updateMatrixWorld(true);
  vecNear(worldOf(pivotPoint).toArray(), [10, 20, 30], 1e-6); // 枢轴点严格不动（不绕世界原点公转）
  // three Y 轴 +90°：相对偏移 (1,0,0) → (0,0,-1)。
  vecNear(worldOf(offPoint).toArray(), [10, 20, 29], 1e-6);
});

test('rotation: 未合并路径（多 primitive 子 mesh）rest 世界坐标不变', () => {
  // merge === false 时不跑合并器：几何仍是模型局部坐标，mesh 保持挂在实体节点下，
  // 世界坐标 = 实体 origin + 局部偏移。偏移必须按世界坐标算，否则会少加一次 origin。
  const root = new THREE.Scene();
  const entityNode = new THREE.Group();
  entityNode.name = 'brush_7';
  entityNode.userData.vbsp_entity_index = 7;
  entityNode.userData.vbsp_model = '*2';
  entityNode.position.set(100, -50, 4);
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  mesh.userData.vbsp_entity_index = 7;
  entityNode.add(mesh);
  root.add(entityNode);

  markDynamicEntities(root, new Set([7]));
  const groups = collectDynamicEntityGroups(root);
  const group = groups.get(7);
  assert.ok(group, '组已建立');
  assert.deepEqual([group.position.x, group.position.y, group.position.z], [100, -50, 4]);
  assert.deepEqual([mesh.position.x, mesh.position.y, mesh.position.z], [0, 0, 0]);

  root.updateMatrixWorld(true);
  const localPoint = new THREE.Vector3(1, 0, 0); // 模型局部顶点
  vecNear(localPoint.clone().applyMatrix4(mesh.matrixWorld).toArray(), [101, -50, 4], 1e-6);
  group.rotation.y = Math.PI / 2;
  root.updateMatrixWorld(true);
  vecNear(localPoint.clone().applyMatrix4(mesh.matrixWorld).toArray(), [100, -50, 3], 1e-6);
});
// ── world-builder：碰撞数据编码降级 ────────────────────────────────────────────

const WORLD_BRUSH_JSON = JSON.stringify([
  { planes: [{ normal: [0, 0, 1], dist: 0 }], min: [0, 0, 0], max: [1, 1, 1], is_ladder: false, is_solid: true, entity: -1, start_solid: true },
]);
const WORLD_TRI_JSON = JSON.stringify([
  { name: 'stub', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices: [[0, 1, 2]], min: [0, 0, 0], max: [1, 1, 0] },
]);

/** 最小 BspProcessor 桩：只覆盖 buildWorldBundle 会调用的导出。 */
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

/** 跑一次 buildWorldBundle；测试期替换 fetch，避免 installVmtFallback 打真实请求。 */
async function buildWith(overrides, encoding) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    return await buildWorldBundle(worldBuilderProc(overrides), { colliderEncoding: encoding });
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('WASM 启动共用预热结果，失败可重试，内嵌优先，备用脚本仅在外置失败后加载', async () => {
  const { createMainWasmInitializer } = await loadTsBundle('src/ts-shared/wasm/loader.ts', 'wasm-init');
  const saved = globalThis.__VBSP_WASM_B64__;
  const fetchOriginal = globalThis.fetch;
  const calls = [];
  try {
    delete globalThis.__VBSP_WASM_B64__;
    const init = ({module}) => calls.push(new Uint8Array(module)[0]);
    const ensure = createMainWasmInitializer(init);
    let requests = 0;
    globalThis.fetch = async () => {
      if (++requests === 1) return { ok: false, status: 503 };
      return { ok: true, arrayBuffer: async () => new Uint8Array([7]).buffer };
    };
    const warmup = ensure();
    assert.equal(ensure(), warmup);
    await assert.rejects(warmup, /503/);
    await Promise.all([ensure(), ensure()]);
    await ensure();
    assert.equal(requests, 2);
    globalThis.fetch = async () => { throw new Error('offline'); };
    const fallback = async () => { globalThis.__VBSP_WASM_B64__ = 'Kg=='; };
    await createMainWasmInitializer(init, () => 'viewer.wasm', fallback)();
    await createMainWasmInitializer(init, () => assert.fail('内嵌命中不需要外置 URL'))();
    assert.deepEqual(calls, [7, 42, 42]);
  } finally {
    globalThis.fetch = fetchOriginal;
    if (saved === undefined) delete globalThis.__VBSP_WASM_B64__;
    else globalThis.__VBSP_WASM_B64__ = saved;
  }
});

test('BSP Worker 只读取一次实体表，正常导出及解析失败均释放处理器', async () => {
  const { handleBspLoadMessage } = await loadTsBundle('src/ts-shared/app/bsp-worker-handler.ts', 'bsp-worker');
  const originalFetch = globalThis.fetch;
  const calls = [];
  const messages = [];
  const entities = '[{"classname":"worldspawn","props":{"skyname":"probe"}}]';
  const deps = {
    initSync: ({module}) => calls.push('init:' + new Uint8Array(module)[0]),
    BspProcessor: class {
      constructor(bytes) {
        return worldBuilderProc({
          parse_entities: () => {
            calls.push('entities');
            if (!bytes.length) throw new Error('empty');
            return entities;
          },
          read_pakfile_file: () => { calls.push('sky'); return new Uint8Array(); },
          free: () => calls.push('free'),
        });
      }
    },
  };
  try {
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    for (const length of [1, 0]) {
      await handleBspLoadMessage({
        type: 'bsp-load', wasmB64: 'Kg==', bspBytes: new ArrayBuffer(length), colliderEncoding: 'bin',
      }, deps, msg => { if (msg.type !== 'bsp-progress') messages.push(msg); });
    }
    assert.deepEqual(messages.map(m => m.type), ['bsp-done', 'bsp-error']);
    assert.equal(messages[0].entitiesJson, entities);
    assert.equal(messages[1].message, 'empty');
    assert.ok(calls.includes('sky'));
    assert.deepEqual(calls.filter(c => c !== 'sky'), ['init:42', 'entities', 'free', 'entities', 'free']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('world-builder: 两块二进制成功时只出二进制，JSON 保持占位', async () => {
  const bundle = await buildWith({}, 'bin');
  assert.ok(bundle.brushBin && bundle.triBin, '两块二进制都应存在');
  assert.equal(bundle.brushJson, '[]');
  assert.equal(bundle.triJson, '[]');
});

test('world-builder: 任一二进制块失败 -> 整对作废并强制 JSON 两件套', async () => {
  const cases = [
    { export_model_colliders_bin: () => { throw new Error('tri boom'); } },
    { export_brushes_planes_bin: () => { throw new Error('brush boom'); } },
  ];
  for (const overrides of cases) {
    const bundle = await buildWith(overrides, 'bin');
    assert.equal(bundle.brushBin, undefined, '不得留下半套 brush 二进制');
    assert.equal(bundle.triBin, undefined, '不得留下半套 tri 二进制');
    assert.notEqual(bundle.brushJson, '[]', 'brushJson 必须由 JSON 出口补齐');
    assert.notEqual(bundle.triJson, '[]', 'triJson 必须由 JSON 出口补齐');
  }
});

test('world-builder: both 档同时保留二进制与两份 JSON', async () => {
  const bundle = await buildWith({}, 'both');
  assert.ok(bundle.brushBin && bundle.triBin);
  assert.notEqual(bundle.brushJson, '[]');
  assert.notEqual(bundle.triJson, '[]');
});

const {
  fallbackKey: fbKey,
  buildStemIndex: fbStemIndex,
  resolveFallbackCandidates: fbResolve,
  coalesceRanges: fbCoalesce,
  loadDefaultsForBsp: fbLoadForBsp,
} = await loadTsBundle('src/ts-shared/materials/defaults.ts', 'defaults-range');

test('defaults: fallbackKey 与 resolveFallbackCandidates 精确/唯一基名/碰撞防卫', () => {
  assert.equal(fbKey('MATERIALS\\Concrete\\Wall01'), 'materials/materials/concrete/wall01');
  assert.equal(fbKey('/materials/Concrete/Wall01/'), 'materials/concrete/wall01');
  const keys = new Map([
    ['materials/concrete/wall01', 0],
    ['materials/extra/wall01', 4],
    ['materials/metal/grate01', 1],
    ['materials/a/dup', 2],
    ['materials/b/dup', 3],
  ]);
  const index = {
    headerLen: 100,
    totalLen: 500,
    payloads: [
      ['a', 0, 100, 50],
      ['a', 1, 150, 60],
      ['w', 0, 210, 40],
      ['w', 0, 250, 40],
    ],
    keys,
    stems: fbStemIndex(keys.keys()),
  };
  const res = fbResolve(index, [
    ['concrete/wall01'],
    ['grate01'],
    ['other/wall01'],
    ['dup'],
  ]);
  assert.deepEqual(res.neededPids, [0, 1]);
  assert.equal(res.keyToPid.get('materials/concrete/wall01'), 0);
  assert.equal(res.keyToPid.get('materials/grate01'), 1);
  assert.deepEqual(res.ambigGuardStems, ['wall01']);
});

test('defaults: coalesceRanges 合并相邻区间并在超限时拆分', () => {
  const spans = fbCoalesce([
    { pid: 0, offset: 100, len: 50 },
    { pid: 1, offset: 200, len: 50 },
    { pid: 2, offset: 20000, len: 50 },
  ], 1000, 10000);
  assert.equal(spans.length, 2);
  assert.deepEqual([spans[0].start, spans[0].end], [100, 249]);
  assert.deepEqual([spans[1].start, spans[1].end], [20000, 20049]);
});

test('defaults: loadDefaultsForBsp 走 206 Range 切片并复用会话缓存', async () => {
  const blob0 = new Uint8Array([1, 2, 3, 4]);
  const fullMtz = new Uint8Array(200);
  fullMtz.set([0x4d, 0x54, 0x5a, 0x37], 0);
  fullMtz.set(blob0, 100);
  let rangeCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    rangeCalls++;
    const h = init?.headers?.Range ?? '';
    const m = /^bytes=(\d+)-(\d+)$/.exec(h);
    const s = Number(m[1]);
    const e = Math.min(fullMtz.length - 1, Number(m[2]));
    return { status: 206, ok: true, arrayBuffer: async () => fullMtz.slice(s, e + 1).buffer };
  };
  try {
    const parseIdx = () => JSON.stringify({
      headerLen: 100,
      totalLen: 200,
      payloads: [['a', 0, 100, 4]],
      keys: { 'materials/brick/wall01': 0 },
    });
    const j1 = await fbLoadForBsp(() => '{}', {
      mtzUrl: 'http://test.local/range-test.mtz',
      parseMtzIndex: parseIdx,
      candidateGroups: [['brick/wall01']],
    });
    const o1 = JSON.parse(j1);
    assert.ok(o1['materials/brick/wall01'].startsWith('#img v1 a 0 '));
    const callsAfterFirst = rangeCalls;
    const j2 = await fbLoadForBsp(() => '{}', {
      mtzUrl: 'http://test.local/range-test.mtz',
      parseMtzIndex: parseIdx,
      candidateGroups: [['brick/wall01']],
    });
    assert.equal(j2, j1);
    assert.equal(rangeCalls, callsAfterFirst, '第二次应完全复用索引与 blob 缓存，不再发 Range 请求');
  } finally {
    globalThis.fetch = realFetch;
  }
});

const { PvsManager, computeWorldLightRadius } = await loadTsBundle('src/ts-shared/world/pvs-manager.ts', 'pvs-manager');

test('pvs-manager: hasLeafAmbient 与 getAmbientCubeAt 正确解码正负指数与实心 leaf', () => {
  const makeLeafAmbientEntry = (valid, faces) => {
    const buf = new Uint8Array(25);
    buf[0] = valid ? 1 : 0;
    for (let f = 0; f < 6; f++) {
      const [r, g, b, exp] = faces[f] ?? [0, 0, 0, 0];
      const off = 1 + f * 4;
      buf[off] = r & 0xff;
      buf[off + 1] = g & 0xff;
      buf[off + 2] = b & 0xff;
      buf[off + 3] = exp & 0xff;
    }
    return buf;
  };

  const leaf0 = makeLeafAmbientEntry(true, [
    [255, 128, 0, 0],    // +X: exp=0 -> [255, 128, 0]
    [255, 0, 0, 2],      // -X: exp=+2 -> [1020, 0, 0]
    [0, 255, 0, -2],     // +Y: exp=-2 -> [0, 63.75, 0]
    [0, 0, 255, -1],     // -Y: exp=-1 -> [0, 0, 127.5]
    [128, 128, 128, 1],  // +Z: exp=+1 -> [256, 256, 256]
    [64, 64, 64, 0],     // -Z
  ]);
  const leaf1 = makeLeafAmbientEntry(false, []);
  const packed = new Uint8Array(50);
  packed.set(leaf0, 0);
  packed.set(leaf1, 25);
  const leafAmbientB64 = Buffer.from(packed).toString('base64');

  const basePvs = {
    rootNode: 0,
    nodes: [{ normal: [0, 1, 0], dist: 0, children: [-1, -2] }],
    leaves: [
      { cluster: 0, mins: [-100, 0, -100], maxs: [100, 100, 100], isSolid: false },
      { cluster: -1, mins: [-100, -100, -100], maxs: [100, 0, 100], isSolid: true },
    ],
    faceClusters: [],
    pvsBitsBase64: '',
    clusterCount: 1,
    bytesPerRow: 1,
  };

  const withoutAmb = new PvsManager(JSON.stringify(basePvs));
  assert.equal(withoutAmb.hasLeafAmbient(), false);
  const cubeOut = new Float32Array(18);
  assert.equal(withoutAmb.getAmbientCubeAt({ x: 0, y: 10, z: 0 }, cubeOut), false);

  const withAmb = new PvsManager(JSON.stringify({ ...basePvs, leafAmbientB64 }));
  assert.equal(withAmb.hasLeafAmbient(), true);
  assert.equal(withAmb.getAmbientCubeAt({ x: 0, y: 10, z: 0 }, cubeOut), true);
  assert.ok(Math.abs(cubeOut[0] - 255) < 1e-4);
  assert.ok(Math.abs(cubeOut[1] - 128) < 1e-4);
  assert.equal(cubeOut[2], 0);
  assert.ok(Math.abs(cubeOut[3] - 1020) < 1e-4); // 正指数 2^2
  assert.ok(Math.abs(cubeOut[7] - 63.75) < 1e-4); // 负指数 2^-2
  assert.ok(Math.abs(cubeOut[11] - 127.5) < 1e-4); // 负指数 2^-1
  assert.equal(withAmb.getAmbientCubeAt({ x: 0, y: -10, z: 0 }, cubeOut), false, '实心 leaf / valid=0 应返回 false');
});

/** 构造 TS 天空遮挡几何 fixture：boxes 用 Source 坐标，`sky` 决定全部 6 侧是否标记为天空材质。 */
const makeSkyOcclusion = (boxes) => {
  const sides = [];
  const offsets = [0];
  for (const box of boxes) {
    const planes = [
      [1, 0, 0, box.max[0]], [-1, 0, 0, -box.min[0]],
      [0, 1, 0, box.max[1]], [0, -1, 0, -box.min[1]],
      [0, 0, 1, box.max[2]], [0, 0, -1, -box.min[2]],
    ];
    for (const plane of planes) sides.push(...plane, box.sky ? 1 : 0);
    offsets.push(offsets[offsets.length - 1] + 6);
  }
  const floats = Float32Array.from(sides);
  return {
    skyOccluderOffsets: offsets,
    skyOccluderSidesB64: Buffer.from(floats.buffer).toString('base64'),
  };
};

test('pvs-manager: getLitAmbientCubeAt 叠加点光/天光并遵循 PVS 与 leaf flags', () => {
  const entry = new Uint8Array(25);
  entry[0] = 1;
  for (let f = 0; f < 6; f++) {
    entry[1 + f * 4] = 10; // 六面均以 R=10 作基线
  }
  const base = {
    rootNode: 0,
    nodes: [{ normal: [1, 0, 0], dist: 10, children: [-1, -2] }],
    leaves: [
      { cluster: 0, mins: [10, -100, -100], maxs: [100, 100, 100], isSolid: false, flags: 1 },
      { cluster: 1, mins: [-100, -100, -100], maxs: [10, 100, 100], isSolid: false },
    ],
    faceClusters: [],
    pvsBitsBase64: Buffer.from([0b01, 0b10]).toString('base64'),
    clusterCount: 2,
    bytesPerRow: 1,
    leafAmbientB64: Buffer.from([...entry, ...entry]).toString('base64'),
  };
  // Three {x:20,y:0,z:0} → Source [0,20,0] 落 leaf0（flags=1）；原点落 leaf1（flags 缺省=0）。
  const atSky = { x: 20, y: 0, z: 0 };
  const atGround = { x: 0, y: 0, z: 0 };
  const out = new Float32Array(18);
  const rawOut = new Float32Array(18);
  const point = {
    origin: [10, 20, 0], intensity: [2, 4, 6], normal: [0, 0, 0],
    cluster: 0, kind: 1, style: 0, radius: 100,
    constantAttn: 1, linearAttn: 0, quadraticAttn: 0,
  };
  const lit = new PvsManager(JSON.stringify({ ...base, worldLights: [point] }));
  assert.equal(lit.hasWorldLights(), true, '带 worldLights 的地图应报告 WorldLights 生效');
  assert.equal(new PvsManager(JSON.stringify(base)).hasWorldLights(), false, '无 worldLights 时保持 raw fallback');
  assert.equal(lit.getLitAmbientCubeAt(atSky, out), true);
  assert.ok(Math.abs(out[0] - 12) < 1e-4 && Math.abs(out[1] - 4) < 1e-4 && Math.abs(out[2] - 6) < 1e-4);
  assert.ok(Math.abs(out[3] - 10) < 1e-4 && out[4] === 0 && out[5] === 0, '-X 背光面不加点光');
  for (const face of [2, 3, 4, 5]) {
    assert.ok(Math.abs(out[face * 3] - 10) < 1e-4, '侧面 Lambert 权重 0');
    assert.equal(out[face * 3 + 1], 0);
    assert.equal(out[face * 3 + 2], 0);
  }
  assert.equal(lit.getAmbientCubeAt(atSky, rawOut), true, '原始采样接口保持未叠加');
  assert.equal(rawOut[0], 10);

  for (const [cosine, weight] of [[1, 1], [0.75, 0.25], [-1, 0]]) {
    const spot = { ...point, kind: 2, normal: [-cosine, Math.sqrt(1 - cosine ** 2), 0],
      stopdot: 1, stopdot2: 0.5, exponent: 2 };
    const manager = new PvsManager(JSON.stringify({ ...base, worldLights: [spot] }));
    assert.equal(manager.getLitAmbientCubeAt(atSky, out), true);
    assert.equal(out[0], 10 + 2 * weight);
    assert.equal(out[1], 4 * weight);
  }

  assert.equal(lit.getLitAmbientCubeAt(atGround, out), true);
  assert.equal(out[0], 10, 'leaf1 的 PVS 行不含 cluster0，点光应被剔除');
  assert.equal(out[1], 0);

  const unknownCluster = new PvsManager(JSON.stringify({ ...base, worldLights: [{ ...point, origin: [10, 0, 0], cluster: 99 }] }));
  assert.equal(unknownCluster.getLitAmbientCubeAt(atGround, out), true);
  assert.ok(Math.abs(out[0] - 12) < 1e-4, '无效光簇号按未知放行');

  const sky = {
    origin: [0, 0, 0], intensity: [1, 1, 1], normal: [0, 0, -1],
    cluster: 0, kind: 3, style: 0, radius: 0,
    constantAttn: 0, linearAttn: 0, quadraticAttn: 0,
  };
  // Source 坐标：atSky → [0, 20, 0]。屋顶天空 brush 覆盖 z=100..110，纯 trigger 侧不会出现在导出数据里。
  const openSky = makeSkyOcclusion([{ min: [-100, -100, 100], max: [100, 100, 110], sky: true }]);
  const skylit = new PvsManager(JSON.stringify({ ...base, worldLights: [sky], ...openSky }));
  assert.equal(skylit.getLitAmbientCubeAt(atSky, out), true);
  assert.ok(Math.abs(out[0] - 10) < 1e-4 && out[1] === 0 && out[2] === 0, 'Lambert 垂直于太阳的侧面不受天光');
  assert.ok(Math.abs(out[12] - 11) < 1e-4 && Math.abs(out[13] - 1) < 1e-4, '+Z 面满额天光');
  assert.ok(Math.abs(out[15] - 10) < 1e-4 && out[16] === 0, '-Z 面背天光');
  assert.equal(skylit.getLitAmbientCubeAt(atGround, out), true);
  assert.equal(out[0], 10, '非 SKY leaf 不吃天光');
  assert.equal(out[1], 0);

  // leaf flags=0x01 SKY，但头顶 z=40..50 有实心 CS_ITALY/BLACK ceiling（isSky=0）：不得叠加天光。
  const blockedSky = makeSkyOcclusion([
    { min: [-100, -100, 100], max: [100, 100, 110], sky: true },
    { min: [-100, -100, 40], max: [100, 100, 50], sky: false },
  ]);
  const blocked = new PvsManager(JSON.stringify({ ...base, worldLights: [sky], ...blockedSky }));
  assert.equal(blocked.getLitAmbientCubeAt(atSky, out), true);
  assert.equal(out[0], 10, '被实心 brush 挡住时 SKY leaf 不得叠加天光 +X');
  assert.equal(out[1], 0);
  assert.equal(out[12], 10, '被实心 brush 挡住时 SKY leaf 不得叠加天光 +Z');
  assert.equal(out[13], 0);

  // 缺遮挡数据（旧 JSON / 缺字段）时 fail-closed：即使 leaf flags=SKY 也不加天光。
  const noOcclusion = new PvsManager(JSON.stringify({ ...base, worldLights: [sky] }));
  assert.equal(noOcclusion.getLitAmbientCubeAt(atSky, out), true);
  assert.equal(out[0], 10);
  assert.equal(out[12], 10);
  assert.equal(out[13], 0);

  const noLights = new PvsManager(JSON.stringify(base));
  assert.equal(noLights.getLitAmbientCubeAt(atSky, out), true);
  assert.equal(noLights.getAmbientCubeAt(atSky, rawOut), true);
  assert.deepEqual([...out], [...rawOut], '缺 worldLights 时与原始 leaf ambient 完全一致');
});

test('pvs-manager: SKY leaf 被实心 brush 遮挡或缺少遮挡数据时不叠加 skylight', () => {
  const entry = new Uint8Array(25);
  entry[0] = 1;
  const base = {
    rootNode: 0,
    nodes: [{ normal: [0, 0, 1], dist: 0, children: [-1, -1] }],
    leaves: [{ cluster: 0, mins: [-100, -100, -100], maxs: [100, 100, 100], isSolid: false, flags: 1 }],
    faceClusters: [],
    pvsBitsBase64: '',
    clusterCount: 1,
    bytesPerRow: 1,
    leafAmbientB64: Buffer.from(entry).toString('base64'),
  };
  const sky = {
    origin: [0, 0, 0], intensity: [1, 1, 1], normal: [0, 0, -1],
    cluster: 0, kind: 3, style: 0, radius: 0,
    constantAttn: 0, linearAttn: 0, quadraticAttn: 0,
  };
  const at = { x: 0, y: 0, z: 0 };
  const open = makeSkyOcclusion([{ min: [-100, -100, 100], max: [100, 100, 110], sky: true }]);
  const lit = new PvsManager(JSON.stringify({ ...base, worldLights: [sky], ...open }));
  const out = new Float32Array(18);
  assert.equal(lit.getLitAmbientCubeAt(at, out), true);
  assert.ok(Math.abs(out[12] - 1) < 1e-5 && Math.abs(out[13] - 1) < 1e-5, '看到 TOOLS/TOOLSSKYBOX 时 +Z 面加满额天光');
  assert.ok(Math.abs(out[0]) < 1e-5, 'Lambert 侧面不受垂直天光');

  const blockedGeo = makeSkyOcclusion([
    { min: [-100, -100, 100], max: [100, 100, 110], sky: true },
    { min: [-100, -100, 40], max: [100, 100, 50], sky: false },
  ]);
  const blocked = new PvsManager(JSON.stringify({ ...base, worldLights: [sky], ...blockedGeo }));
  assert.equal(blocked.getLitAmbientCubeAt(at, out), true);
  assert.equal(out[12], 0, 'leaf flags=0x01 SKY 但上方实心 brush 挡住 => +Z 面不加天光');
  assert.equal(out[0], 0, '被挡时侧面也不加天光');

  const missing = new PvsManager(JSON.stringify({ ...base, worldLights: [sky] }));
  assert.equal(missing.getLitAmbientCubeAt(at, out), true);
  assert.equal(out[12], 0, '无遮挡数据时 fail-closed，不回到旧 leaf.flags 无条件天光');
});

test('pvs-manager: computeWorldLightRadius 半径剔除、点光 LOS 遮挡与 Top-4 上限', () => {
  assert.equal(computeWorldLightRadius({ intensity: [0.05, 0.05, 0.05], radius: 0, constantAttn: 1, linearAttn: 0, quadraticAttn: 0 }, false), 2000);
  assert.equal(computeWorldLightRadius({ intensity: [0.05, 0.05, 0.05], radius: 320, constantAttn: 1, linearAttn: 0, quadraticAttn: 0 }, false), 320);
  assert.ok(Math.abs(computeWorldLightRadius({ intensity: [3, 0, 0], radius: 0, constantAttn: 0, linearAttn: 1, quadraticAttn: 0 }, false) - 100) < 1e-3);
  assert.ok(Math.abs(computeWorldLightRadius({ intensity: [3, 0, 0], radius: 0, constantAttn: 0, linearAttn: 1, quadraticAttn: 0 }, true) - 200) < 1e-3);

  const entry = new Uint8Array(25);
  entry[0] = 1;
  const base = {
    rootNode: 0,
    nodes: [{ normal: [0, 0, 1], dist: 0, children: [-1, -1] }],
    leaves: [{ cluster: 0, mins: [-20000, -20000, -20000], maxs: [20000, 20000, 20000], isSolid: false, flags: 0 }],
    faceClusters: [],
    pvsBitsBase64: '',
    clusterCount: 1,
    bytesPerRow: 1,
    leafAmbientB64: Buffer.from(entry).toString('base64'),
  };
  const at = { x: 0, y: 0, z: 0 };
  const out = new Float32Array(18);

  const makePoint = (origin, intensity, radius = 0) => ({
    origin, intensity, normal: [0, 0, 0],
    cluster: 0, kind: 1, style: 0, radius,
    constantAttn: 1, linearAttn: 0, quadraticAttn: 0,
  });

  // 半径剔除：纯常数衰减 radius=0 在 5000 HU 被剔除，1000 HU 保留。
  const farLit = new PvsManager(JSON.stringify({ ...base, worldLights: [makePoint([5000, 0, 0], [1, 2, 3])] }));
  assert.equal(farLit.getLitAmbientCubeAt(at, out), true);
  assert.equal(out[0], 0, '超过 2000 HU 兜底半径的纯常数衰减点光应被剔除');

  const nearLit = new PvsManager(JSON.stringify({ ...base, worldLights: [makePoint([1000, 0, 0], [1, 2, 3])] }));
  assert.equal(nearLit.getLitAmbientCubeAt(at, out), true);
  assert.ok(Math.abs(out[0] - 1) < 1e-5 && Math.abs(out[1] - 2) < 1e-5, '2000 HU 内点光应保留');

  // LOS 遮挡：实心 brush 挡住点光时不得叠加。
  const wallGeo = makeSkyOcclusion([{ min: [40, -100, -100], max: [50, 100, 100], sky: false }]);
  const blockedPt = new PvsManager(JSON.stringify({ ...base, worldLights: [makePoint([80, 0, 0], [1, 1, 1])], ...wallGeo }));
  assert.equal(blockedPt.getLitAmbientCubeAt(at, out), true);
  assert.equal(out[0], 0, '被实心 brush 挡住的点光应被剔除');

  const openPt = new PvsManager(JSON.stringify({ ...base, worldLights: [makePoint([20, 0, 0], [1, 1, 1])], ...wallGeo }));
  assert.equal(openPt.getLitAmbientCubeAt(at, out), true);
  assert.ok(Math.abs(out[0] - 1) < 1e-5, '未被遮挡的点光应正常叠加');

  // Top-4 上限：仅最强 4 盏（0.6 + 0.5 + 0.4 + 0.3 = 1.8）叠加。
  const top4 = new PvsManager(JSON.stringify({
    ...base,
    worldLights: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map((v) => makePoint([10, 0, 0], [v, v, v])),
  }));
  assert.equal(top4.getLitAmbientCubeAt(at, out), true);
  assert.ok(Math.abs(out[0] - 1.8) < 1e-5, `期望最强 4 盏合计 1.8，实得 ${out[0]}`);
});

const { resolveOriginalFaceIndex } = await loadTsBundle('src/renderer-shared/scene/cluster-filter.ts', 'cluster-filter');
const { vlightGateAccepts } = await loadTsBundle('src/renderer-shared/scene/vlight-gate.ts', 'vlight-gate');

test('cluster-filter: resolveOriginalFaceIndex 还原 PVS 过滤后的原始三角形下标', () => {
  const unmapped = { userData: {} };
  assert.equal(resolveOriginalFaceIndex(unmapped, 7), 7);
  const mapped = { userData: { clusterIndex: { multiSlotTri: new Int32Array([10, 42, 99]) } } };
  assert.equal(resolveOriginalFaceIndex(mapped, 1), 42);
  assert.equal(resolveOriginalFaceIndex(mapped, 5), 5);
});

test('vlight-gate: 对称切平面上限拒绝平行凹陷面并放行同平面/缓曲坡面', () => {
  // 距离 300 HU、沿法线偏移 64 HU（如柱体背面圆管）必须被拒绝。
  assert.equal(vlightGateAccepts(1, 0, 0, 1, 0, 0, 64, 293, 0, 300), false);
  // 同平面或缓曲坡面（距离 48 HU、偏移 4 HU）应被放行。
  assert.equal(vlightGateAccepts(0, 0, 1, 0, 0, 1, 48, 0, 4, 48.166), true);
  // 弯曲平滑坡道相邻段（弦向量与平均法线近正交）：应放行以保持平滑渐变
  assert.equal(vlightGateAccepts(-0.21, 0.58, 0.79, -0.31, 0.53, 0.79, 150, 60, 0, 161.55), true);
  // 大跨度平滑法线坡道内点（d=369, dot≈0.96, 沿平均法线偏移≈30）：应按 bendTol 放行
  assert.equal(vlightGateAccepts(-0.789, -0.352, 0.503, -0.903, -0.247, 0.352, 200, -100, 300, 374.166), true);
});

test('render-sky-pass: 离屏 γ2.2 渲染目标下临时编码 fog.color 并在渲染后精确恢复', async () => {
  const { renderSceneWithFogColorSpace } = await loadTsBundle(
    'src/renderer-shared/environment/render-sky-pass.ts',
    'render-sky-pass-fog',
  );
  const origR = 0.8069522579;
  const origG = 1.0;
  const origB = 0.9911020971;
  const fogColor = {
    r: origR,
    g: origG,
    b: origB,
    setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; },
  };
  const scene = { fog: { color: fogColor } };
  let seenOffscreen = null;
  let seenDirect = null;
  const offscreenRenderer = {
    getRenderTarget: () => ({ id: 'rt' }),
    render: () => { seenOffscreen = [fogColor.r, fogColor.g, fogColor.b]; },
  };
  const directRenderer = {
    getRenderTarget: () => null,
    render: () => { seenDirect = [fogColor.r, fogColor.g, fogColor.b]; },
  };
  const cam = {};
  renderSceneWithFogColorSpace(offscreenRenderer, scene, cam);
  assert.ok(seenOffscreen, '离屏 render 应被调用');
  assert.ok(Math.abs(seenOffscreen[0] - Math.pow(origR, 1 / 2.2)) < 1e-6);
  assert.ok(Math.abs(seenOffscreen[1] - Math.pow(origG, 1 / 2.2)) < 1e-6);
  assert.ok(Math.abs(seenOffscreen[2] - Math.pow(origB, 1 / 2.2)) < 1e-6);
  assert.ok(Math.abs(fogColor.r - origR) < 1e-9);
  assert.ok(Math.abs(fogColor.g - origG) < 1e-9);
  assert.ok(Math.abs(fogColor.b - origB) < 1e-9);
  renderSceneWithFogColorSpace(directRenderer, scene, cam);
  assert.ok(seenDirect, '直画 render 应被调用');
  assert.equal(seenDirect[0], origR);
  assert.equal(seenDirect[1], origG);
  assert.equal(seenDirect[2], origB);
});

test('beams: collectBeamEntities 解析 SF_BEAM_SHADEIN / SF_BEAM_SHADEOUT 标志位', async () => {
  const { collectBeamEntities } = await loadTsBundle(
    'src/renderer-shared/effects/beams.ts',
    'beams-shade-flags',
  );
  const beams = collectBeamEntities([
    {
      classname: 'env_beam',
      targetname: 'b_out',
      origin: '0 0 0',
      targetpoint: '0 0 256',
      spawnflags: '257',
      BoltWidth: '20',
      rendercolor: '255 255 255',
      renderamt: '255',
    },
    {
      classname: 'env_beam',
      targetname: 'b_in',
      origin: '0 0 0',
      targetpoint: '0 0 256',
      spawnflags: '128',
      BoltWidth: '10',
      rendercolor: '255 255 255',
      renderamt: '255',
    },
  ]);
  assert.equal(beams.length, 2);
  assert.equal(beams[0].shadeOut, true);
  assert.equal(beams[0].shadeIn, false);
  assert.equal(beams[0].visible, true);
  assert.equal(beams[1].shadeIn, true);
  assert.equal(beams[1].shadeOut, false);
  assert.equal(beams[1].visible, false);
});

test('命名反射贴图只供显式引用的材质使用，卸图时释放', async () => {
  const cubes = await loadTsBundle('src/renderer-shared/environment/local-cubemaps.ts', 'named-cubes');
  const oldBitmap = globalThis.createImageBitmap, oldCanvas = globalThis.OffscreenCanvas;
  globalThis.createImageBitmap = async () => ({ close() {} });
  globalThis.OffscreenCanvas = class {
    getContext() { return { drawImage() {}, save() {}, translate() {}, rotate() {}, restore() {} }; }
  };
  try {
    const name = 'materials/example metal/reflect.vtf';
    const gltf = {
      asset: { extras: { vbsp_cubemaps: [{ path: name, img: 0, size: 4 }] } },
      parser: { json: { images: [{ bufferView: 0 }] }, getDependency: async () => new ArrayBuffer(1) },
    };
    assert.equal(await cubes.collectLocalCubemaps(gltf, new THREE.Group()), 1);
    assert.equal(cubes.findNearestLocalCubemap(new THREE.Vector3()), null);
    let disposed = 0;
    cubes.findNamedCubemap(name).texture.addEventListener('dispose', () => disposed++);
    cubes.resetLocalCubemaps();
    assert.equal(disposed, 1);
    assert.equal(cubes.findNamedCubemap(name), undefined);
  } finally {
    cubes.resetLocalCubemaps();
    if (oldBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = oldBitmap;
    if (oldCanvas === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = oldCanvas;
  }
});

test('dynamic-ambient: 移动重采样保留 prop cube gain 并叠加 WorldLights', async () => {
  const shim = path.join(tmpDir, 'ambient-tracker-shim.ts');
  const srcDir = path.join(root, 'src/renderer-shared').replaceAll('\\', '/');
  writeFileSync(shim, [
    `export { applyLightmapToMeshes, getAmbientCubeUniform } from '${srcDir}/shader/lightmap/material-patch.ts';`,
    `export { DynamicAmbientTracker } from '${srcDir}/scene/dynamic-ambient.ts';`,
  ].join('\n'), 'utf8');
  const { applyLightmapToMeshes, getAmbientCubeUniform, DynamicAmbientTracker } = await loadTsBundle(shim, 'ambient-tracker');
  const scene = new THREE.Scene();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  mesh.userData.ambientCube = new Array(18).fill(1);
  const group = new THREE.Group();
  group.add(mesh);
  scene.add(group);
  applyLightmapToMeshes(scene, null);
  const uniform = getAmbientCubeUniform(mesh.material);
  assert.ok(uniform, '带 ambientCube 的 prop 应创建可变 uniform');
  assert.ok(Math.abs(uniform.gain - 2.44) < 1e-6);
  assert.ok(Math.abs(uniform.value[0].x - 2.44) < 1e-6);
  const tracker = new DynamicAmbientTracker();
  assert.equal(tracker.collect(new Map([[7, group]])), 1);
  const raw = new Float32Array(18);
  raw.fill(0.5);
  let calls = 0;
  const fakePvs = {
    hasLeafAmbient: () => true,
    getLitAmbientCubeAt(_pos, out) {
      calls++;
      out.set(raw);
      return true;
    },
  };
  tracker.markMoved(7);
  let now = 1000;
  for (let i = 0; i < 40; i++) {
    tracker.update(fakePvs, now);
    now += 200;
  }
  assert.ok(calls >= 1, 'markMoved 后应触发 lit ambient 重采样');
  for (const face of uniform.value) {
    assert.ok(Math.abs(face.x - 0.5 * 2.44) < 0.01, `重采样写回应为 raw*gain，实际 ${face.x}`);
  }
  const a = group.clone(true), b = group.clone(true);
  a.position.x = 100;
  b.position.x = -100;
  tracker.registerClone(8, a);
  tracker.registerClone(9, b);
  const mat = a.children[0].material;
  tracker.registerClone(8, a);
  assert.equal(a.children[0].material, mat);
  tracker.update({
    hasLeafAmbient: () => true,
    getLitAmbientCubeAt(pos, out) { out.fill(pos.x > 0 ? 1 : 0.1); return true; },
  }, now);
  const own = getAmbientCubeUniform(mat);
  assert.ok(Math.abs(own.value[0].x - 2.44) < 0.001);
  assert.ok(Math.abs(getAmbientCubeUniform(b.children[0].material).value[0].x - 0.244) < 0.001);
  assert.ok(Math.abs(uniform.value[0].x - 1.22) < 0.001);
  const shader = { ...THREE.ShaderLib.basic, uniforms: {} };
  mat.onBeforeCompile(shader);
  assert.equal(shader.uniforms.vbspAmbCube, own);
  let disposed = 0;
  mat.addEventListener('dispose', () => disposed++);
  tracker.remove(8);
  tracker.clear();
  assert.equal(disposed, 1);
  tracker.collect(new Map([[0, group]]), [{ lightingorigin: 'Probe' },
    { classname: 'info_target', targetname: 'probe', origin: '10 20 30' }]);
  const clone = group.clone(true);
  clone.position.set(100, 200, 300);
  tracker.registerClone(10, clone);
  const samples = [];
  fakePvs.getLitAmbientCubeAt = (pos, out) => { samples.push({ ...pos }); out.set(raw); return true; };
  tracker.update(fakePvs, now);
  clone.position.y += 512;
  tracker.markMoved(10);
  tracker.update(fakePvs, now + 500);
  assert.deepEqual(samples, [{ x: 20, y: 30, z: 10 }, { x: 20, y: 30, z: 10 }]);
  tracker.bindCloneProbe(10, { entity: 11, origin: [33, 22, 11] });
  tracker.markMoved(11, [7, 5, 3]);
  tracker.markMoved(1, [-4, 6, -8]);
  tracker.update(fakePvs, now + 1000);
  assert.deepEqual(samples.slice(-2), [{ x: 16, y: 36, z: 2 }, { x: 40, y: 27, z: 14 }]);
  tracker.bindCloneProbe(20, { entity: 21, origin: [1, 2, 3] });
  tracker.markMoved(21, [0, 100, 0]);
  tracker.registerClone(20, group.clone(true));
  tracker.update(fakePvs, now + 1500);
  assert.deepEqual(samples.at(-1), { x: 1, y: 102, z: 3 });
  const count = samples.length;
  tracker.remove(11);
  tracker.markMoved(11, [900, 800, 700]);
  tracker.update(fakePvs, now + 2000);
  assert.equal(samples.length, count);
  tracker.clear();
});

const { effectivePropCubeGain, setWorldLightsPropCubeGainActive } = await loadTsBundle(
  'src/renderer-shared/shader/lightmap/state.ts',
  'lightmap-state-gain',
);
test('lightmap: WorldLights 生效路径 prop cube gain 1.0，raw fallback 仍 2.44', () => {
  const g = globalThis;
  const prev = g.__vbspPropCubeGain;
  try {
    delete g.__vbspPropCubeGain;
    setWorldLightsPropCubeGainActive(false);
    assert.equal(effectivePropCubeGain(), 2.44, 'raw fallback 保留 2.44');
    setWorldLightsPropCubeGainActive(true);
    assert.equal(effectivePropCubeGain(), 1.0, 'WorldLights 路径默认降为 1.0');
    g.__vbspPropCubeGain = 2.44;
    assert.equal(effectivePropCubeGain(), 1.0, 'render prefs 默认档 2.44 在 WorldLights 路径按自动档');
    g.__vbspPropCubeGain = 1.25;
    assert.equal(effectivePropCubeGain(), 1.25, '非默认显式覆盖仍优先');
  } finally {
    setWorldLightsPropCubeGainActive(false);
    if (prev === undefined) delete g.__vbspPropCubeGain; else g.__vbspPropCubeGain = prev;
  }
});

test('EntityGameplay.load preserves spawn-time func_door brushSolid/brushOffset and replays them to predPhys', () => {
  const entitiesText = [
    '{\n"classname" "worldspawn"\n}',
    '{\n"classname" "func_door"\n"targetname" "lvl1_door_08"\n"model" "*1"\n"spawnpos" "1"\n"movedir" "-90 0 0"\n"lip" "300"\n"speed" "100"\n}',
  ].join('\n');
  const entityIoJson = JSON.stringify({
    entities_text: entitiesText,
    volumes: [
      {
        index: 1,
        model: '*1',
        origin: [10974.5, 1208, -2912],
        brushes: [
          {
            mins: [10974, 880, -2932],
            maxs: [10975, 1536, -2892],
            planes: [],
          },
        ],
      },
    ],
  });

  let physRef = null;
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }),
    getPhys: () => physRef,
  });

  gp.load(entityIoJson);
  assert.equal(gp.brushSolidOf(1), true, 'spawnpos=1 的 func_door 出生即应保留 solid=true 镜像');
  const offAfterLoad = gp.brushOffsetOf(1);
  assert.ok(offAfterLoad, 'spawnpos=1 的 func_door 出生即应保留 brushOffset 镜像');
  assert.ok(Math.abs(offAfterLoad[0]) < 1e-6);
  assert.ok(Math.abs(offAfterLoad[1] - 356) < 1e-6, `预期 y 偏移 356，实际 ${offAfterLoad[1]}`);
  assert.ok(Math.abs(offAfterLoad[2]) < 1e-6);

  const solidCalls = [];
  const offsetCalls = [];
  physRef = {
    set_brush_solid(entity, solid) {
      solidCalls.push([entity, solid]);
      return true;
    },
    set_brush_offset(entity, x, y, z) {
      offsetCalls.push([entity, x, y, z]);
      return 1;
    },
  };

  gp.update(0.01);
  assert.deepEqual(solidCalls, [[1, true]], 'predPhys 建立后首次 update() 必须重放 set_brush_solid(1, true)');
  assert.equal(offsetCalls.length, 1, 'predPhys 建立后首次 update() 必须重放 set_brush_offset');
  assert.equal(offsetCalls[0][0], 1);
  assert.ok(Math.abs(offsetCalls[0][1]) < 1e-6);
  assert.ok(Math.abs(offsetCalls[0][2] - 356) < 1e-6);
  assert.ok(Math.abs(offsetCalls[0][3]) < 1e-6);
});

test('simClock.pendingMs 与 64tick 固定步长插值在 144Hz/320Hz 下无重复帧与锯齿回跳', () => {
  for (const [label, frameMs] of [['144Hz', 1000 / 144], ['320Hz', 1000 / 320]]) {
    const physHz = 64;
    const physStepSec = 1 / physHz;
    const speed = 250; // HU/s
    let physAcc = 0;
    let physX = 0;
    let prevX = 0;
    let curX = 0;

    const clock = createSimClock({
      getTargetHz: () => 1000,
      getCapHz: () => 1000,
      step: (dt) => {
        physAcc += dt;
        while (physAcc + 1e-9 >= physStepSec) {
          prevX = curX;
          physX += speed * physStepSec;
          curX = physX;
          physAcc -= physStepSec;
        }
      },
    });

    clock.pump(0); // 建立时基
    // 模拟真实浏览器：单调时间下 4ms 粗唤醒不均 + 每次 rAF 渲染前补 pump(now)
    let tCursor = 0;
    const deltas = [];
    let lastCamX = 0;
    for (let f = 1; f <= 120; f++) {
      const now = f * frameMs;
      // 模拟在本次 rAF 之前最多有一次 4ms 定时器先醒
      if (now - tCursor >= 4) {
        tCursor += 4;
        clock.pump(tCursor);
      }
      tCursor = now;
      // 渲染前补 pump 到当前 rAF 时刻（与 RendererMain.tick 行为一致）
      clock.pump(now);
      assert.ok(clock.pendingMs >= 0 && clock.pendingMs < 1.0 + 1e-9, `${label} pendingMs 越界: ${clock.pendingMs}`);
      const alpha = Math.max(0, Math.min(1, (physAcc + clock.pendingMs / 1000) / physStepSec));
      const camX = prevX + (curX - prevX) * alpha;
      deltas.push(camX - lastCamX);
      lastCamX = camX;
    }

    // 跳过首个 64Hz 物理步建立双快照前的启动帧，后续每一帧位移必须严格相等且无零帧/回跳
    const startIdx = Math.ceil((2 * 1000 / physHz) / frameMs) + 1;
    const expected = speed * (frameMs / 1000);
    for (let i = startIdx; i < deltas.length; i++) {
      assert.ok(
        Math.abs(deltas[i] - expected) < 1e-6,
        `${label} frame ${i} 位移抖动: got=${deltas[i].toFixed(6)}, expected=${expected.toFixed(6)}`,
      );
    }
  }
});

test('NearPlaneController 视锥安全收缩、防 Z-Fighting、动态位移与旋转格网均成立', () => {
  const THREE = createRequire(import.meta.url)('three');
  const ctrl = new NearPlaneController();

  // 1. 大图默认 near 封顶 7 HU（对齐起源 DEFAULT_NEARZ = 7，避免近裁剪面过大导致穿墙）
  const surf666Default = NearPlaneController.defaultNearForScene(32720);
  assert.equal(surf666Default, 7, `surf_666 默认 near 应封顶 7，实际 ${surf666Default}`);
  ctrl.setDefaultNear(surf666Default);

  const root = new THREE.Group();
  root.userData.isBspModel = true;
  const scene = new THREE.Scene();
  scene.add(root);

  // 100x100x100 墙体：中心在 z=-114，正面在 z=-64（模拟脚下 64 HU 地面）
  const wallGeom = new THREE.BoxGeometry(100, 100, 100);
  const mesh = new THREE.Mesh(wallGeom, new THREE.MeshBasicMaterial());
  mesh.position.set(0, 0, -114);
  mesh.updateMatrixWorld(true);
  root.add(mesh);

  const cam = new THREE.PerspectiveCamera(75, 16 / 9, surf666Default, 3272000);
  const k75 = Math.sqrt(1 + Math.tan((75 * Math.PI) / 360) ** 2 * (1 + (16 / 9) ** 2));

  // 2. 站在地面 64 HU 上且 ratio=0：near 保持 7 HU（不降到 0.05，彻底消除远距 Z-Fighting）
  ctrl.update(cam, scene, 0, 0, 0, { roots: [root] });
  assert.ok(Math.abs(cam.near - 7) < 1e-6, `64 HU 地面不应把 near 压低，实际 ${cam.near}`);
  assert.ok(cam.near * k75 < 64, '四角点距离必须小于 64 HU');

  // 3. 贴墙 16 HU（正前方墙面 z=-16，FOV=90° 16:9）：near 必须自动缩到 < 16 / k
  mesh.position.set(0, 0, -66);
  mesh.updateMatrixWorld(true);
  cam.fov = 90;
  cam.updateProjectionMatrix();
  const k90 = Math.sqrt(1 + Math.tan((90 * Math.PI) / 360) ** 2 * (1 + (16 / 9) ** 2));
  ctrl.update(cam, scene, 0, 0, 0, { roots: [root] });
  assert.ok(cam.near * k90 < 16, `16 HU 贴墙四角点必须 < 16：near=${cam.near}, k=${k90}`);
  assert.ok(cam.near > 5 && cam.near < 7, `16 HU 贴墙 near 应在 (5, 7) 高精度区间，实际 ${cam.near}`);

  // 4. 贴顶/极近 8 HU（FOV=110° 16:9）：FOV 变大也必须打破滞回并继续收缩
  mesh.position.set(0, 0, -58);
  mesh.updateMatrixWorld(true);
  cam.fov = 110;
  cam.updateProjectionMatrix();
  const k110 = Math.sqrt(1 + Math.tan((110 * Math.PI) / 360) ** 2 * (1 + (16 / 9) ** 2));
  ctrl.update(cam, scene, 0, 0, 0, { roots: [root] });
  assert.ok(cam.near * k110 < 8, `8 HU 贴顶 110° FOV 四角点必须 < 8：near=${cam.near}, k=${k110}`);

  // 5. 纯旋转 90°（位置/FOV 不变）：复用滞回缓存，不触发重扫
  const nearBeforeRot = cam.near;
  mesh.position.set(0, 0, -5000);
  mesh.updateMatrixWorld(true);
  cam.rotation.y = Math.PI / 2;
  cam.updateMatrixWorld(true);
  ctrl.update(cam, scene, 0, 0, 0, { roots: [root] });
  assert.ok(Math.abs(cam.near - nearBeforeRot) < 1e-6, '纯旋转不应重扫近平面，应复用滞回结果');

  // 6. 移开后恢复 defaultNear=7
  ctrl.update(cam, scene, 5, 0, 0, { roots: [root] });
  assert.ok(Math.abs(cam.near - 7) < 1e-6, `移开后应恢复 defaultNear=7，实际 ${cam.near}`);

  // 7. 动态门/移动实体靠近（不换 geometry.uuid）+ invalidateCache()：__nearBox 必须跟随刷新
  mesh.position.set(5, 0, -64); // 距 (5, 0, 0) 正面 14 HU
  mesh.updateMatrixWorld(true);
  ctrl.invalidateCache();
  ctrl.update(cam, scene, 5, 0, 0, { roots: [root] });
  assert.ok(cam.near * k110 < 14, `动态实体移动后应刷新 AABB 并收缩 near：实际 ${cam.near}`);

  // 8. 旋转 45° 的实体斜墙：必须仍走精确球距离路径（不退回六向射线漏 45° 墙）
  mesh.rotation.y = Math.PI / 4;
  mesh.position.set(5, 0, -82); // 旋转后最近顶点/面约 82 - 50*sqrt(2) ≈ 11.29 HU
  mesh.updateMatrixWorld(true);
  ctrl.invalidateCache();
  ctrl.update(cam, scene, 5, 0, 0, { roots: [root] });
  assert.ok(cam.near * k110 < 12, `旋转 45° 斜墙应精确探测并收缩 near：实际 ${cam.near}`);
  assert.equal(globalThis.__vbspNearStats?.tris > 0, true, '旋转 mesh 应走精确三角形距离而非射线回退');

  // 9. 隐藏父组（parent.visible = false）：应跳过整棵子树，不误缩 near
  const dynGroup = new THREE.Group();
  dynGroup.visible = false;
  root.remove(mesh);
  dynGroup.add(mesh);
  root.add(dynGroup);
  ctrl.invalidateCache();
  ctrl.update(cam, scene, 5, 0, 0, { roots: [root] });
  assert.ok(Math.abs(cam.near - 7) < 1e-6, `隐藏父组不应参与探测，应恢复 7，实际 ${cam.near}`);
});

test('BloomPostFx 复用帧跳过 6 趟冗余模糊，无可见光效时零开销全跳过', () => {
  const renderCalls = [];
  let drawW = 800;
  let drawH = 600;
  const mockRenderer = {
    capabilities: { isWebGL2: true },
    autoClear: true,
    getDrawingBufferSize(target) {
      return target.set(drawW, drawH);
    },
    setRenderTarget() {},
    clear() {},
    render(scene) {
      renderCalls.push(scene);
    },
  };
  const fx = new BloomPostFx(mockRenderer);
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(75, 4 / 3, 1, 1000);
  cam.position.set(0, 0, 0);
  cam.lookAt(0, 0, -1);
  cam.updateMatrixWorld(true);

  const glowMesh = new THREE.Mesh(
    new THREE.BoxGeometry(2, 2, 2),
    new THREE.MeshBasicMaterial({ blending: THREE.AdditiveBlending }),
  );
  glowMesh.position.set(0, 0, -20);
  glowMesh.updateMatrixWorld(true);
  scene.add(glowMesh);

  globalThis.__vbspBloomBlurStats = undefined;

  // 0. 无光效 / 隐藏 / 视锥外：renderGlow 与 overlay 均 0 次 render
  fx.ensureSize();
  renderCalls.length = 0;
  fx.renderGlow(scene, cam, []);
  fx.overlay();
  assert.equal(renderCalls.length, 0, `空光效列表应 0 次 render，实际 ${renderCalls.length}`);

  glowMesh.visible = false;
  fx.renderGlow(scene, cam, [glowMesh]);
  fx.overlay();
  assert.equal(renderCalls.length, 0, '隐藏光效不应触发 render');

  glowMesh.visible = true;
  glowMesh.position.set(0, 0, 500); // 相机背后，视锥外
  glowMesh.updateMatrixWorld(true);
  fx.renderGlow(scene, cam, [glowMesh]);
  fx.overlay();
  assert.equal(renderCalls.length, 0, '视锥外光效不应触发 render');
  assert.equal(globalThis.__vbspBloomBlurStats?.emptySkips, 3);

  // 回到视野内：第 1 帧立即重画 glowTarget（2 趟）+ overlay 完整 7 趟
  glowMesh.position.set(0, 0, -20);
  glowMesh.updateMatrixWorld(true);
  fx.ensureSize();
  renderCalls.length = 0;
  fx.renderGlow(scene, cam, [glowMesh]);
  const glowCalls1 = renderCalls.length;
  renderCalls.length = 0;
  fx.overlay();
  const overlayCalls1 = renderCalls.length;
  assert.equal(glowCalls1, 2, `第 1 帧 renderGlow 应有 2 趟（深度+光效），实际 ${glowCalls1}`);
  assert.equal(overlayCalls1, 7, `第 1 帧 overlay 应运行完整 7 趟，实际 ${overlayCalls1}`);

  // 第 2 帧：glowTick=1 被隔帧跳过（0 趟），overlay 只跑 1 趟最终叠加（省掉 6 趟模糊）
  fx.ensureSize();
  renderCalls.length = 0;
  fx.renderGlow(scene, cam, [glowMesh]);
  const glowCalls2 = renderCalls.length;
  renderCalls.length = 0;
  fx.overlay();
  const overlayCalls2 = renderCalls.length;
  assert.equal(glowCalls2, 0, `第 2 帧 renderGlow 应被隔帧跳过，实际 ${glowCalls2}`);
  assert.equal(overlayCalls2, 1, `第 2 帧 overlay 应只跑 1 趟最终叠加，实际 ${overlayCalls2}`);
  assert.equal(globalThis.__vbspBloomBlurStats?.blurRuns, 1);
  assert.equal(globalThis.__vbspBloomBlurStats?.overlayRuns, 2);

  // 分辨率变化：ensureSize 重置 glowTick 且置 blurDirty=true，下一帧完整重画并模糊
  drawW = 1280;
  drawH = 720;
  fx.ensureSize();
  renderCalls.length = 0;
  fx.renderGlow(scene, cam, [glowMesh]);
  fx.overlay();
  assert.equal(renderCalls.length, 9, `改尺寸后应完整重画并模糊（2+7=9 趟），实际 ${renderCalls.length}`);
  fx.dispose();
});

test('跨通道错峰令牌与 Bloom 空间分块深度代理视锥/距离剔除', () => {
  resetWaterShaders();
  const scene = new THREE.Scene();
  const waterMat = new THREE.MeshBasicMaterial({ name: 'water_0' });
  waterMat.userData.vbsp_water = { fog: [0.1, 0.2, 0.3], aboveWater: true };
  const waterMesh = new THREE.Mesh(new THREE.BoxGeometry(200, 2, 200), waterMat);
  waterMesh.position.set(0, 0, -200);
  waterMesh.updateMatrixWorld(true);
  scene.add(waterMesh);
  applyWaterShaders(scene);

  const glowMesh = new THREE.Mesh(
    new THREE.BoxGeometry(2, 2, 2),
    new THREE.MeshBasicMaterial({ blending: THREE.AdditiveBlending }),
  );
  glowMesh.position.set(0, 0, -100);
  glowMesh.updateMatrixWorld(true);
  scene.add(glowMesh);

  // 造一个 >16384 三角的多块场景测试 4x2x4 空间分块深度代理
  const bigGeo = new THREE.BoxGeometry(10, 10, 10, 28, 28, 28);
  const cellNear = new THREE.Mesh(bigGeo, new THREE.MeshBasicMaterial());
  cellNear.position.set(0, 0, -50); // 位于相机与光效之间（应保留）
  const cellBehind = new THREE.Mesh(bigGeo.clone(), new THREE.MeshBasicMaterial());
  cellBehind.position.set(0, 0, 500); // 相机背后（应被视锥剔除）
  const cellFar = new THREE.Mesh(bigGeo.clone(), new THREE.MeshBasicMaterial());
  cellFar.position.set(0, 0, -900); // 远超可见光效距离（应被距离剔除）
  const worldRoot = new THREE.Group();
  worldRoot.add(cellNear, cellBehind, cellFar);
  worldRoot.updateMatrixWorld(true);
  const proxy = buildDepthProxy(worldRoot);
  assert.ok(proxy && proxy.cells > 1, `大场景应拆成多个空间深度代理块，实际 cells=${proxy?.cells}`);

  const renderCalls = [];
  const mockRenderer = {
    capabilities: { isWebGL2: true },
    autoClear: true,
    getDrawingBufferSize: (v) => v.set(800, 600),
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (c) => c.set(0x000000),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: (s) => { renderCalls.push(s); },
  };
  const cam = new THREE.PerspectiveCamera(75, 4 / 3, 1, 2000);
  cam.position.set(0, 50, 50);
  cam.lookAt(0, 0, -100);
  cam.updateMatrixWorld(true);

  const fx = new BloomPostFx(mockRenderer);
  const frameCtx = createRenderFrameContext();
  fx.setFrameContext(frameCtx);
  fx.setDepthProxy(proxy.mesh);
  fx.ensureSize();

  // 第 1 帧先让 Bloom 完成首帧建缓冲（hasRenderedGlow=true），之后模拟水面占用 heavyPassUsed
  fx.renderGlow(scene, cam, [glowMesh]);
  fx.overlay();
  const depthStats = globalThis.__vbspBloomDepthDrawn;
  assert.ok(depthStats && depthStats.drawnCells < depthStats.totalCells, `部分深度块应被剔除: ${JSON.stringify(depthStats)}`);
  assert.ok(depthStats.drawnCells >= 1, '相机与光效之间的遮挡块必须保留');

  // 推进到下一次 cadence 窗口（cadence=2 ⇒ 奇数帧跳过，第 2 次偶帧才想重画）
  frameCtx.heavyPassUsed = false;
  fx.renderGlow(scene, cam, [glowMesh]); // tick=1，跳过
  fx.overlay();

  // Water V2 不占用 heavyPassUsed 令牌；验证重型通道置位 heavyPassUsed=true 时 Bloom 顺延 1 帧
  frameCtx.heavyPassUsed = false;
  cam.position.x = 12;
  cam.updateMatrixWorld(true);
  renderWaterFramePasses(mockRenderer, scene, cam, frameCtx);
  assert.equal(frameCtx.heavyPassUsed, false, 'Water V2 单通道不应占用重型 RT 令牌');
  frameCtx.heavyPassUsed = true;
  renderCalls.length = 0;
  fx.renderGlow(scene, cam, [glowMesh]);
  assert.equal(renderCalls.length, 0, '同帧 heavyPassUsed=true 时 Bloom 应顺延 1 帧');
  fx.overlay();
  assert.equal(renderCalls.length, 1, '顺延帧 overlay 仍应叠加 1 趟');

  // 下一帧 heavyPassUsed=false 时立即补画
  frameCtx.heavyPassUsed = false;
  renderCalls.length = 0;
  fx.renderGlow(scene, cam, [glowMesh]);
  assert.equal(renderCalls.length, 2, '次帧 heavyPassUsed=false 时 Bloom 应立即补画');
  fx.dispose();
  resetWaterShaders();
});

test('mergeOpaqueByMaterial 不因单个独有槽连坐退回，且 mergeOrderIndependentByMaterial 仅合并静态 Additive/Refract', () => {
  // 1. 多材质 mesh 带 1 个共享槽 + 1 个独有槽：共享槽仍应合批，独有槽拆出保留，不连坐退回
  const sharedMat = new THREE.MeshBasicMaterial({ name: 'shared_rock', color: 0x888888 });
  const uniqueMatA = new THREE.MeshBasicMaterial({ name: 'unique_a', color: 0xff0000 });
  const uniqueMatB = new THREE.MeshBasicMaterial({ name: 'unique_b', color: 0x00ff00 });

  const mkTwoGroupGeo = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0,  1, 0, 0,  0, 1, 0,
      2, 0, 0,  3, 0, 0,  2, 1, 0,
    ], 3));
    g.addGroup(0, 3, 0);
    g.addGroup(3, 3, 1);
    return g;
  };
  const opRoot = new THREE.Group();
  const mA = new THREE.Mesh(mkTwoGroupGeo(), [sharedMat, uniqueMatA]);
  const mB = new THREE.Mesh(mkTwoGroupGeo(), [sharedMat, uniqueMatB]);
  const pureUnique = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ name: 'only_once' }));
  opRoot.add(mA, mB, pureUnique);

  const opStats = mergeOpaqueByMaterial(opRoot);
  assert.ok(opStats && opStats.removedMeshes === 2, `两只混合多材质 mesh 应被替换，实际 removed=${opStats?.removedMeshes}`);
  assert.equal(opStats.mergedMeshes, 3, '应产出 1 个 shared_rock + 2 个独有单槽');
  assert.ok(opRoot.children.includes(pureUnique), '纯独有单材质 mesh 应原样保留');

  // 2. mergeOrderIndependentByMaterial：合并静态 AdditiveBlending 与 depthWrite=true 的 Refract，跳过 NormalBlending / vbspRot / dynamic
  const oiRoot = new THREE.Group();
  const addMat = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const refrMat = new THREE.ShaderMaterial({ transparent: true, depthWrite: true });
  refrMat.__vbspRefractInject = true;
  const normalTransMat = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.NormalBlending });

  for (let i = 0; i < 4; i++) {
    const a = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), addMat);
    a.position.set(i * 10, 0, 0);
    const r = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), refrMat);
    r.position.set(i * 10, 10, 0);
    oiRoot.add(a, r);
  }
  const rotMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), addMat);
  rotMesh.userData.vbspRot = true;
  const dynMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), addMat);
  dynMesh.userData.vbspDynamicEntity = 1;
  const glassMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), normalTransMat);
  oiRoot.add(rotMesh, dynMesh, glassMesh);

  let replacedRemoved = 0;
  let replacedAdded = 0;
  const oiStats = mergeOrderIndependentByMaterial(oiRoot, {
    spatialCell: 4096,
    onReplaced: (rem, add) => { replacedRemoved = rem.length; replacedAdded = add.length; },
  });
  assert.equal(oiStats?.removedMeshes, 8);
  assert.equal(oiStats?.mergedMeshes, 2);
  assert.equal(replacedRemoved, 8);
  assert.equal(replacedAdded, 2);
  assert.ok(oiRoot.children.includes(rotMesh), 'vbspRot 不得参与合批');
  assert.ok(oiRoot.children.includes(dynMesh), '动态实体不得参与合批');
  assert.ok(oiRoot.children.includes(glassMesh), 'NormalBlending 半透明不得参与合批');

  // 3. 同视觉属性但不同 uuid 的纯 MeshBasicMaterial 应合并；带自定义 onBeforeCompile 的不得合并
  const dupRoot = new THREE.Group();
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  const cloneA = new THREE.MeshBasicMaterial({ map: tex, color: 0xc9a8ff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const cloneB = new THREE.MeshBasicMaterial({ map: tex, color: 0xc9a8ff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const customCompile = new THREE.MeshBasicMaterial({ map: tex, color: 0xc9a8ff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  customCompile.onBeforeCompile = () => {};
  const m1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cloneA);
  const m2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cloneB);
  const m3 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), customCompile);
  dupRoot.add(m1, m2, m3);
  const dupStats = mergeOrderIndependentByMaterial(dupRoot, { spatialCell: 8192 });
  assert.equal(dupStats?.removedMeshes, 2, '相同纯 MeshBasicMaterial 克隆体应合批');
  assert.equal(dupStats?.mergedMeshes, 1);
  assert.ok(dupRoot.children.includes(m3), '带自定义 onBeforeCompile 的材质不得参与去重合并');

  // 4. allowRot=true 时刚性 rot-button pivot 内应按局部矩阵烘焙合并
  const rotPivot = new THREE.Group();
  rotPivot.position.set(100, 20, -50);
  rotPivot.rotation.y = Math.PI / 2;
  const r1 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), cloneA);
  r1.position.set(10, 0, 0);
  r1.userData.vbspRot = true;
  const r2 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), cloneB);
  r2.position.set(-10, 0, 0);
  r2.userData.vbspRot = true;
  rotPivot.add(r1, r2);
  rotPivot.updateMatrixWorld(true);
  const rotStats = mergeOrderIndependentByMaterial(rotPivot, { spatialCell: 0, allowRot: true });
  assert.equal(rotStats?.removedMeshes, 2);
  assert.equal(rotStats?.mergedMeshes, 1);
  assert.equal(rotPivot.children.length, 1);
  const rotBox = rotPivot.children[0].geometry.boundingBox;
  assert.ok(rotBox && rotBox.min.x <= -10.9 && rotBox.max.x >= 10.9, 'rot-button 内部应按局部矩阵而非世界矩阵烘焙');
});

test('VisibilityController 静态块缓存世界包围盒且动态位移后立即刷新', () => {
  const vis = new VisibilityController();
  const geom = new THREE.BoxGeometry(10, 10, 10);
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.position.set(100, 0, 0);
  mesh.updateMatrixWorld(true);
  const root = new THREE.Group();
  root.add(mesh);
  vis.collect(root);
  vis.setCullDistance(500, 0);

  const cam = { position: new THREE.Vector3(0, 0, 0) };
  vis.update(cam, null);
  assert.equal(vis.items[0].center.x, 100);
  assert.equal(vis.items[0].box.min.x, 95);

  // 静态块 matrixWorld 未变时走缓存分支；把 center 临时改成哨兵值验证不会重复乘法覆盖
  vis.items[0].center.x = 12345;
  vis.update(cam, null);
  assert.equal(vis.items[0].center.x, 12345, '静态块 matrixWorld 未变时应命中世界包围缓存');

  // 动态块移动后：matrixWorld 变化，必须立即失效缓存并刷新 center/box
  mesh.position.set(250, 0, 0);
  mesh.updateMatrixWorld(true);
  vis.update(cam, null);
  assert.equal(vis.items[0].center.x, 250, '动态块位移后必须刷新 center');
  assert.equal(vis.items[0].box.min.x, 245, '动态块位移后必须刷新 box');

  root.rotation.z = Math.PI / 2;
  root.scale.set(5, 1, 1);
  root.updateMatrixWorld(true);
  vis.update(cam, null);
  assert.ok(Math.abs(vis.items[0].center.y - 1250) < 1e-6);
  assert.equal(mesh.visible, false, '父节点缩放与旋转必须刷新子块距离剔除');
  cam.position.y = 1250;
  vis.update(cam, null);
  assert.equal(mesh.visible, true, '相机移动到块附近必须恢复可见');
});

test('applyObliqueWaterClip 将镜像近平面精确对齐水面，剔除水下几何', () => {
  const vcam = new THREE.PerspectiveCamera(75, 16 / 9, 1, 5000);
  vcam.position.set(0, -20, 0);
  vcam.lookAt(0, 0, -50);
  vcam.updateMatrixWorld(true);
  vcam.updateProjectionMatrix();

  const ok = applyObliqueWaterClip(vcam, 0, 20, 0);
  assert.equal(ok, true, '水面上方镜像相机应成功应用斜裁剪');

  // 水面上的点 (0, 0, -50) 应落在近平面 z_ndc ≈ -1.0；水下 (-5) 应 < -1.0 被裁剪；水上 (+20) 应在 (-1, 1) 内保留
  const projZ = (p) => p.clone().applyMatrix4(vcam.matrixWorldInverse).applyMatrix4(vcam.projectionMatrix).z;
  const zOnPlane = projZ(new THREE.Vector3(0, 0, -50));
  const zUnderwater = projZ(new THREE.Vector3(0, -5, -50));
  const zAboveWater = projZ(new THREE.Vector3(0, 20, -50));
  assert.ok(Math.abs(zOnPlane - (-1)) < 1e-4, `水面上的点应位于近平面 z=-1，实际 ${zOnPlane}`);
  assert.ok(zUnderwater < -1, `水下点应被近平面裁剪 (z<-1)，实际 ${zUnderwater}`);
  assert.ok(zAboveWater > -1 && zAboveWater < 1, `水上点应保留在视锥内，实际 ${zAboveWater}`);

  // 相机几乎贴着水面时安全退回 false
  const vcamNear = new THREE.PerspectiveCamera(75, 16 / 9, 1, 5000);
  vcamNear.position.set(0, -0.1, 0);
  vcamNear.lookAt(0, 0, -50);
  vcamNear.updateMatrixWorld(true);
  assert.equal(applyObliqueWaterClip(vcamNear, 0, 0.1, 0.25), false);
});

test('TransparentSorter 共面跳过排序且非共面走局部空间扁平重心排序', () => {
  const sorter = new TransparentSorter();

  // 1. 共面水平透明面（y=0 两三角）：相机移动不触发归并排序或 index 重传
  const flatGeom = new THREE.BufferGeometry();
  flatGeom.setAttribute('position', new THREE.Float32BufferAttribute([
    -10, 0, -10,  10, 0, -10,  10, 0, 10,
    -10, 0, -10,  10, 0, 10,  -10, 0, 10,
  ], 3));
  flatGeom.setIndex([0, 1, 2, 3, 4, 5]);
  const flatMesh = new THREE.Mesh(flatGeom, new THREE.MeshBasicMaterial({ transparent: true }));
  flatMesh.updateMatrixWorld(true);

  // 2. 非共面 3D 透明体：两块重叠玻璃板在 z=0 与 z=-20
  const glassGeom = new THREE.BufferGeometry();
  glassGeom.setAttribute('position', new THREE.Float32BufferAttribute([
    -5, -5, 0,   5, -5, 0,   0, 5, 0,
    -5, -5, -20, 5, -5, -20, 0, 5, -20,
  ], 3));
  glassGeom.setIndex([0, 1, 2, 3, 4, 5]);
  const glassMesh = new THREE.Mesh(glassGeom, new THREE.MeshBasicMaterial({ transparent: true }));
  glassMesh.updateMatrixWorld(true);

  const root = new THREE.Group();
  root.add(flatMesh, glassMesh);
  sorter.collect(root);

  const cam = new THREE.PerspectiveCamera(75, 1, 1, 1000);
  cam.position.set(0, 5, 50);
  sorter.update(cam, null, -1);
  const flatVer0 = flatGeom.index.version;
  // 从 +z 看：远端 z=-20（顶点 3,4,5）必须先画，近端 z=0（0,1,2）后画
  assert.deepEqual(Array.from(glassGeom.index.array), [3, 4, 5, 0, 1, 2]);

  // 相机移到 -z（-50）：共面块 index.version 不变（零排序/零上传），玻璃块反转为 [0,1,2, 3,4,5]
  cam.position.set(0, 5, -50);
  sorter.update(cam, null, -1);
  assert.equal(flatGeom.index.version, flatVer0, '共面透明块移动相机不应重传 index');
  assert.deepEqual(Array.from(glassGeom.index.array), [0, 1, 2, 3, 4, 5]);
});

test('回合复原同时清除动态灯的直接位移与父级变换', () => {
  const lights = new DynamicPointLights([
    { targetname: 'pivot', origin: '0 0 0' },
    { classname: 'light_dynamic', origin: '12 0 0', parentname: 'pivot' },
    { classname: 'light_dynamic', origin: '0 0 30' },
  ]);
  const positions = () => lights.update(0).map(l => [...l.position]);
  const initial = positions();
  assert.equal(initial.length, 2);
  lights.setEntityOffset(0, [100, 200, 300]);
  lights.setEntityRotation(0, [0, 90, 0]);
  lights.setEntityOffset(2, [10, 20, 30]);
  assert.notDeepEqual(positions(), initial);
  lights.setEntityOffset(1, [23, 47, -3]);
  lights.setEntityRotation(0, [0, Math.PI, 0]);
  assert.deepEqual(positions()[0], initial[0].map((v, i) => v + [23, 47, -3][i]));
  lights.setEntityActive(1, false);
  lights.resetRoundState();
  assert.deepEqual(positions(), initial);
  lights.setEntityOffset(0, [0, 0, 0]);
  assert.deepEqual(positions(), initial);
});

function effectCanvasDocument() {
  return {
    createElement() {
      return {
        width: 64,
        height: 64,
        getContext() {
          return {
            fillStyle: '',
            createRadialGradient() {
              return { addColorStop() {} };
            },
            createImageData(w, h) {
              return { data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData() {},
            fillRect() {},
          };
        },
      };
    },
  };
}

test('渲染 Worker 无 document 时仍能构造光晕、光束和烟雾贴图', async () => {
  const { makeGlowTexture, makeBeamTexture, makeSmokeCloudTexture } =
    await loadTsBundle('src/renderer-shared/effects/textures.ts', 'worker-effect-textures');
  const prevDoc = globalThis.document, prevCanvas = globalThis.OffscreenCanvas;
  delete globalThis.document;
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() { return effectCanvasDocument().createElement().getContext(); }
  };
  try {
    const textures = [makeGlowTexture(16), makeBeamTexture(32, 8), makeSmokeCloudTexture(16)];
    assert.deepEqual(textures.map(t => [t.image.width, t.image.height]), [[16, 16], [32, 8], [32, 16]]);
    for (const texture of textures) texture.dispose();
  } finally {
    if (prevDoc !== undefined) globalThis.document = prevDoc;
    if (prevCanvas === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = prevCanvas;
  }
});

test('PCF: authored emission fills the pool and locked sprites follow their control point', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-lock');
  const field = new PcfEffectField({ origin: [0, 0, -100], angles: [0, 0, 0] }, { layers: [{
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 1000, capacity: 16, burst: 0, lifeMin: 8, lifeMax: 8,
    spread: 0, sizeMin: 1, sizeMax: 1, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1,
    authoredPool: true, lockToControlPoint: true, minScreenSize: 0.05,
  }] }, null);
  const camera = { getWorldQuaternion: q => q.identity(),
    matrixWorldInverse: { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] },
    projectionMatrix: { elements: [1,0,0,0, 0,1,0,0, 0,0,-1,-1, 0,0,-2,0] } };
  try {
    field.update(0.02, camera);
    assert.equal(field.mesh.count, 16);
    assert.equal(field.mesh.instanceMatrix.array[0], 10);
    field.setOffset([200, 10, -100]);
    field.update(0.02, camera);
    assert.equal(field.mesh.instanceMatrix.array[0], 20);
    assert.ok(field.particles.every(p => p.x === 200 && p.y === 10 && p.z === -200));
  } finally {
    field.dispose();
  }
});

test('PCF: continuous streams retain a fresh head under saturation and interpolate moving emitters', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-stream');
  const field = new PcfEffectField({ origin: [0, 0, 0], angles: [0, 0, 0] }, { layers: [{
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 150, capacity: 64, burst: 0, lifeMin: 1.4, lifeMax: 1.4,
    spread: 0, sizeMin: 1, sizeMax: 1, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1,
  }] }, null);
  try {
    for (let i = 1; i <= 100; i++) {
      field.setOffset([i, 0, 0]);
      field.update(0.05, { getWorldQuaternion: q => q.identity() });
      assert.ok(field.particles.length <= 64);
      assert.ok(field.particles.some(p => p.age < 0.023));
      assert.ok(field.particles.every(p => Math.abs(p.x + p.age * 20 - i) < 1e-5));
    }
  } finally {
    field.dispose();
  }
});

test('PCF: falling control points drive child trails until Stop, then particles age out', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-child');
  const make = (params) => new PcfEffectField({ origin: [0, 0, 0] }, { layers: [{
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 0, capacity: 24, burst: 1, lifeMin: 4.2, lifeMax: 4.2,
    spread: 0, sizeMin: 1, sizeMax: 1, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1, ...params,
  }] }, null);
  const camera = { getWorldQuaternion: q => q.identity() };
  for (const fps of [20, 60]) {
    const parent = make({ spawnBox: [[0, 12000, 0], [0, 12000, 0]], gravityY: -1800, drag: 0.0025 });
    const tail = make({ parentLayer: 0, burst: 0, rate: 20, lifeMin: 1, lifeMax: 1 });
    try {
      tail.bindControlPoints([parent]);
      for (let i = 1; i <= 3.9 * fps; i++) {
        parent.update(1 / fps, camera);
        tail.update(1 / fps, camera);
        if (i === fps) assert.ok(tail.particles.every(p => p.y > 10000));
        if (i === 3.8 * fps) assert.ok(parent.particles[0].y > 0);
      }
      assert.ok(parent.particles[0].y < 0);
      tail.stopEmitting();
      tail.update(0.5, camera);
      assert.ok(tail.particleCount && tail.particles.every(p => p.age >= 0.5));
      tail.update(0.5, camera);
      assert.equal(tail.mesh.visible, false);
    } finally {
      tail.dispose();
      parent.dispose();
    }
  }
});

test('PCF: stationary additive glow retains the authored intensity as its radius grows', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-core');
  const field = new PcfEffectField({ origin: [0, 0, 0] }, { layers: [{
    material: 'particle/particle_glow_05_additive.vmt', colorMin: 0xffffff, colorMax: 0xffffff,
    rate: 13, capacity: 256, burst: 0, lifeMin: 1, lifeMax: 1, sizeMin: 700, sizeMax: 700,
    spread: 0, speedMin: 0, speedMax: 0, gravityY: 0, gravity: [0, 0, 0], alpha: 1,
    radiusScales: [[0, 1, 5, 8, 0.5]],
  }] }, null);
  try {
    field.update(0.5, { getWorldQuaternion: q => q.identity() });
    assert.equal(field.mesh.instanceColor.array[0], 1);
    assert.equal(field.mesh.instanceMatrix.array[0], 4550);
  } finally {
    field.dispose();
  }
});

test('PCF: short alpha decay preserves the leading edge and dims overlapping trails', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-decay');
  const field = new PcfEffectField({ origin: [0, 0, 0] }, { layers: [{
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 10, capacity: 20, burst: 0, lifeMin: 2, lifeMax: 2,
    spread: 0, sizeMin: 1, sizeMax: 1, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1,
    alphaDecay: [0.03, 0, 0.1], colorFade: [0, 0.05, 1],
  }] }, null);
  try {
    field.update(0.1, { getWorldQuaternion: q => q.identity() }, 4);
    const colors = field.mesh.instanceColor.array;
    assert.ok(Math.abs(colors[0] - 0.05) < 1e-6);
    assert.ok(Math.abs(colors[3] - 0.5) < 1e-6);
  } finally {
    field.dispose();
  }
});

test('PCF: fixed trails end at the moving head and biased radial emission preserves its plane', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-trail');
  const { collectMapPcfProfiles } = await loadTsBundle('src/renderer-shared/scene/particle-profiles.ts', 'pcf-map');
  const base = {
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 0, capacity: 1, burst: 1, lifeMin: 1, lifeMax: 5,
    lifetimeExponent: 2, sizeMin: 8, sizeMax: 8, gravityY: 0, alpha: 1, alphaRange: [0, 1],
    spread: 0, speedMin: 0, speedMax: 0,
  };
  const profiles = collectMapPcfProfiles({ asset: { extras: { vbsp_pcf_profiles: {
    beam: { layers: [{ ...base, localVelocity: [[0, 100, 0], [0, 100, 0]], fixedTrailLength: 1000 }] },
    ring: { layers: [{ ...base, distanceBias: [1, 0, 1], spread: 100, spreadMin: 100, speedMin: 80, speedMax: 80,
      radiusScales: [[0, 1, 1, 3, 5]], easedRadiusCurves: [0], rotationDegrees: [90, 90] }] },
  } } } });
  const create = name => new PcfEffectField({ origin: [0, 0, 0] }, profiles.get(name), null, false, () => 0.25);
  const beam = create('beam'), ring = create('ring');
  const camera = { getWorldQuaternion: q => q.identity() };
  try {
    beam.update(0.25, camera);
    const m = beam.mesh.instanceMatrix.array;
    assert.equal(m[5], 1000);
    assert.equal(m[13] + m[5] / 2, 25);
    assert.equal(beam.particles[0].alpha, 0.25);
    assert.equal(beam.particles[0].life, 1.25);
    ring.update(1.25 / 4, camera);
    const p = ring.particles[0];
    assert.equal(p.y, 0);
    assert.equal(p.vy, 0);
    assert.ok(Math.abs(Math.hypot(p.x, p.z) - 125) < 1e-5);
    assert.ok(Math.abs(ring.mesh.instanceMatrix.array[1] - 10.5) < 1e-5);
  } finally {
    beam.dispose();
    ring.dispose();
  }
});

test('PCF: radius scale follows normalized lifetime without clipping large sprites', async () => {
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-scale');
  const field = new PcfEffectField({ origin: [0, 0, 0] }, { layers: [{
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 0, capacity: 1, burst: 1, lifeMin: 2, lifeMax: 2,
    spread: 0, sizeMin: 700, sizeMax: 700, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1,
    radiusScales: [[0, 1, 5, 8, 0.5]],
  }] }, null);
  try {
    const camera = { getWorldQuaternion: q => q.identity() };
    field.update(0, camera);
    assert.equal(field.mesh.instanceMatrix.array[0], 3500);
    field.update(1, camera);
    assert.equal(field.mesh.instanceMatrix.array[0], 4550);
    field.update(1, camera);
    assert.equal(field.mesh.count, 0);
  } finally {
    field.dispose();
  }
});

test('PCF: 归一化淡出按单颗寿命采样，绝对时间与旧版持续秒数独立', async () => {
  const { collectMapPcfProfiles } = await loadTsBundle('src/renderer-shared/scene/particle-profiles.ts', 'pcf-timing');
  const { PcfEffectField } = await loadTsBundle('src/renderer-shared/scene/entity-extras/pcf-field.ts', 'pcf-window');
  const base = {
    colorMin: 0xffffff, colorMax: 0xffffff, rate: 0, capacity: 1, burst: 1, lifeMin: 1, lifeMax: 3,
    spread: 0, sizeMin: 1, sizeMax: 1, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1,
  };
  const layers = [
    { ...base, fadeOutStart: { min: 0.125, max: 0.625, exponent: 2, proportional: true } },
    { ...base, fadeOutStart: { min: 0, max: 0, exponent: 1, proportional: false } },
    { ...base, fadeOut: 0.5 }, { ...base, alphaRise: [0, 0.5, 0], alphaDecay: [0.5, 1, 0] },
    base,
  ];
  const profiles = collectMapPcfProfiles({ asset: { extras: { vbsp_pcf_profiles: { probe: { layers } } } } });
  const field = new PcfEffectField({origin: [0, 0, 0]}, profiles.get('probe'), null, false, () => 0.5);
  try {
    const camera = new THREE.PerspectiveCamera();
    field.update(0.5, camera);
    const colors = field.mesh.instanceColor.array;
    assert.equal(colors[0], 1);
    assert.equal(colors[3], 0.84375);
    assert.equal(colors[9], 0.5);
    field.stopEmitting();
    field.update(0.75, camera);
    assert.equal(colors[0], 0.5);
    assert.equal(colors[6], 1);
    assert.equal(colors[9], 0.84375);
    assert.equal(colors[12], 1);
    field.update(0.75, camera);
    assert.equal(field.mesh.count, 0);
  } finally {
    field.dispose();
  }
});

test('内置光带和拖尾停发后继续衰减，重开不带入上轮粒子', async () => {
  const { ParticleSystems } = await loadTsBundle('src/renderer-shared/scene/particles.ts', 'legacy-tails');
  const old = globalThis.document;
  globalThis.document = effectCanvasDocument();
  try {
    const systems = new ParticleSystems(['tendies_endparticle01', 'tendies_alch01'].map((effect, entityIndex) =>
      ({entityIndex, effect, startActive: false, origin: [0, 0, -50]})));
    const camera = new THREE.PerspectiveCamera();
    const rope = systems.ropes[0], field = systems.alchFields[0];
    systems.update(0.1, camera);
    assert.equal(rope.hasRibbon, false);
    assert.equal(field.spriteParticles.length, 0);
    for (const id of [0, 1]) systems.setEntityActive(id, true);
    for (let i = 0; i < 12; i++) systems.update(0.05, camera);
    for (const id of [0, 1]) systems.setEntityActive(id, false);
    const head = field.spriteParticles[0], age = head.age;
    systems.update(0.1, camera);
    assert.ok(rope.hasRibbon && head.age > age);
    for (let i = 0; i < 70; i++) systems.update(0.1, camera);
    assert.equal(rope.hasRibbon, false);
    assert.equal(field.spriteParticles.length + field.trailParticles.length, 0);
    for (const id of [0, 1]) systems.setEntityActive(id, true);
    systems.update(0.5, camera);
    systems.resetRoundState();
    assert.equal(rope.hasRibbon, false);
    assert.equal(field.spriteParticles.length + field.trailParticles.length, 0);
    systems.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});

test('PCF: Stop 后立即重启、删除及复用索引不截断旧粒子，重开立即清场', async () => {
  const { ParticleSystems } = await loadTsBundle('src/renderer-shared/scene/particles.ts', 'tail-particles');
  const old = globalThis.document;
  globalThis.document = effectCanvasDocument();
  try {
    const cam = new THREE.PerspectiveCamera();
    const systems = new ParticleSystems([{entityIndex: 0, startActive: true, origin: [0, 0, -20], effect: 'probe'}],
      new Map([['probe', {label: 'probe', layers: [{
        colorMin: 0xffffff, colorMax: 0xffffff, rate: 0, capacity: 1, burst: 1, lifeMin: 1, lifeMax: 1,
        spread: 0, sizeMin: 1, sizeMax: 1, speedMin: 0, speedMax: 0, gravityY: 0, alpha: 1, fadeOut: 1,
      }]}]]));
    systems.setEntityActive(0, false);
    assert.ok(systems.cloneEntity(0, 1, [0, 0, 0]));
    systems.update(0.1, cam);
    const first = systems.pcfFields[1];
    systems.setEntityActive(1, false);
    systems.setEntityActive(1, true);
    systems.update(0.1, cam);
    const next = systems.pcfFields[1];
    assert.notEqual(first, next);
    assert.ok(first.mesh.parent === systems.root && first.particleCount === 1 && !first.active);
    systems.removeEntity(1);
    assert.equal(systems.isEntityActive(1), null);
    assert.ok(next.mesh.parent === systems.root && !next.active);
    assert.ok(systems.cloneEntity(0, 1, [200, 0, 0]));
    for (let i = 0; i < 8; i++) systems.update(0.1, cam);
    assert.equal(first.mesh.parent, null);
    assert.ok(next.mesh.parent === systems.root);
    systems.resetRoundState();
    assert.equal(next.mesh.parent, null);
    assert.equal(systems.pcfFields.length, 1);
    systems.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});

test('粒子回合复原按每个发射器的初值纠正 Start 和 Stop', async () => {
  const { ParticleSystems } = await loadTsBundle('src/renderer-shared/scene/particles.ts', 'round-particles');
  const prevDoc = globalThis.document;
  globalThis.document = effectCanvasDocument();
  try {
    const systems = new ParticleSystems([false, true].map((startActive, entityIndex) => ({
      entityIndex, startActive, origin: [0, 0, 0], effect: 'test_effect',
    })));
    systems.setEntityActive(0, true);
    systems.setEntityActive(1, false);
    assert.deepEqual(systems.pcfFields.map(f => f.active), [true, false]);
    systems.resetRoundState();
    assert.deepEqual(systems.pcfFields.map(f => f.active), [false, true]);
    assert.deepEqual([0, 1].map(i => systems.isEntityActive(i)), [false, true]);
    systems.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('SpriteGlows 与 Beams 静止视角零重传且全隐时置 visible=false', () => {
  const prevDoc = globalThis.document;
  globalThis.document = effectCanvasDocument();
  try {
    const cam = new THREE.PerspectiveCamera(75, 1, 1, 1000);
    cam.position.set(0, 0, 50);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    const sprites = new SpriteGlows([{
      entityIndex: 1,
      startVisible: true,
      origin: [0, 0, 0],
      size: 16,
      color: new THREE.Color(1, 1, 1),
      model: 'sprites/glow01.vmt',
    }]);
    const spriteMesh = sprites.root.children[0];
    const spritePosAttr = spriteMesh.geometry.getAttribute('position');

    sprites.update(cam, null);
    assert.equal(spriteMesh.visible, true);
    const sv1 = spritePosAttr.version;

    // 相机纯平移不旋转：基向量不变，零顶点重写/零 GPU 上传
    cam.position.set(10, 5, 50);
    cam.updateMatrixWorld(true);
    sprites.update(cam, null);
    assert.equal(spritePosAttr.version, sv1, 'SpriteGlows 基向量未变时不应重传顶点');

    // 相机旋转：基向量变化，更新顶点
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    sprites.update(cam, null);
    assert.ok(spritePosAttr.version > sv1, 'SpriteGlows 旋转后应更新顶点');

    // 全部隐藏后：mesh.visible=false 且后续帧零上传
    sprites.setEntityVisible(1, false);
    sprites.update(cam, null);
    assert.equal(spriteMesh.visible, false, '全隐后 SpriteGlows mesh 应置 visible=false');
    const svHidden = spritePosAttr.version;
    cam.rotation.y += 0.5;
    cam.updateMatrixWorld(true);
    sprites.update(cam, null);
    assert.equal(spritePosAttr.version, svHidden, '全隐后旋转相机不应上传顶点');

    // Beams：PVS 不可见时置 visible=false 且零上传；可见且视角未变时零上传
    const beams = new Beams([{
      entityIndex: 2,
      start: new THREE.Vector3(0, 0, 0),
      end: new THREE.Vector3(0, 100, 0),
      width: 4,
      color: new THREE.Color(1, 0.5, 0),
    }]);
    const beamMesh = beams.root.children[0];
    const beamPosAttr = beamMesh.geometry.getAttribute('position');

    let pvsVisible = true;
    const pvs = {
      getClusterAt: () => 1,
      isVisible: () => pvsVisible,
    };
    beams.update(cam, pvs);
    assert.equal(beamMesh.visible, true);
    const bv1 = beamPosAttr.version;
    beams.update(cam, pvs);
    assert.equal(beamPosAttr.version, bv1, 'Beams 视角未变时不应重传顶点');

    pvsVisible = false;
    beams.update(cam, pvs);
    assert.equal(beamMesh.visible, false, 'Beams 全被 PVS 剔除时应置 visible=false');
    const bvHidden = beamPosAttr.version;
    beams.update(cam, pvs);
    assert.equal(beamPosAttr.version, bvHidden, 'Beams 全隐后不应重传顶点');

    const byPosition = { getClusterAt: p => p.x > 50 ? 2 : 1, isVisible: c => c === 1 };
    sprites.setEntityVisible(1, true);
    sprites.setEntityOffset(1, [100, 0, 0]);
    beams.setEntityOffset(2, [100, 0, 0]);
    beams.setWidth(2, 79);
    sprites.update(cam, byPosition);
    beams.update(cam, byPosition);
    assert.equal(spriteMesh.visible, false);
    assert.equal(beamMesh.visible, false);
    sprites.setEntityVisible(1, false);
    beams.setEntityVisible(2, false);
    sprites.resetRoundState();
    beams.resetRoundState();
    sprites.update(cam, byPosition);
    beams.update(cam, byPosition);
    assert.equal(spriteMesh.visible, true);
    assert.equal(beamMesh.visible, true);
    assert.equal(beams.beams[0].width, 4);
    assert.equal(beams.beams[0].end.x, 0);

    sprites.dispose();
    beams.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('Beams 按实体下标切换运行期可见性并驱动绘制与顶点刷新', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement() {
      return {
        width: 64,
        height: 64,
        getContext() {
          return {
            fillStyle: '',
            createRadialGradient() {
              return { addColorStop() {} };
            },
            createImageData(w, h) {
              return { data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData() {},
            fillRect() {},
          };
        },
      };
    },
  };
  const beams = new Beams([
    { entityIndex: 7, visible: true, start: new THREE.Vector3(0, 0, 0), end: new THREE.Vector3(0, 100, 0), width: 4, color: new THREE.Color(1, 0.5, 0) },
    { entityIndex: 8, visible: false, start: new THREE.Vector3(0, 0, 0), end: new THREE.Vector3(50, 100, 0), width: 4, color: new THREE.Color(0, 0.5, 1) },
  ]);
  const mesh = beams.root.children[0];
  const posAttr = mesh.geometry.getAttribute('position');
  const cam = new THREE.PerspectiveCamera(70, 1, 1, 1000);
  cam.position.set(0, 0, 200);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  try {
    assert.equal(beams.visibleCount, 1);
    assert.equal(beams.isEntityVisible(7), true);
    assert.equal(beams.isEntityVisible(8), false);
    assert.equal(beams.isEntityVisible(999), null);
    assert.equal(beams.setEntityVisible(999, true), false);
    beams.update(cam, null);
    assert.equal(mesh.visible, true);
    assert.equal(beams.draws, 1);
    const version = posAttr.version;
    beams.update(cam, null);
    assert.equal(posAttr.version, version, '可见性未变时不应重传顶点');
    assert.equal(beams.setEntityVisible(8, true), true);
    beams.update(cam, null);
    assert.equal(beams.visibleCount, 2);
    assert.equal(beams.draws, 1);
    assert.notEqual(posAttr.version, version, 'TurnOn 后应重传顶点');
    assert.equal(beams.setEntityVisible(7, false), true);
    beams.update(cam, null);
    assert.equal(beams.visibleCount, 1);
    assert.equal(beams.setEntityVisible(8, false), true);
    beams.update(cam, null);
    assert.equal(beams.visibleCount, 0);
    assert.equal(beams.draws, 0);
    assert.equal(mesh.visible, false, '全部关闭后不应绘制光束');
  } finally {
    beams.dispose();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('applyClusterIndex 批量追加连续面和离散面后，逐面拾取与原始索引始终一致', () => {
  const geom = new THREE.BufferGeometry();
  const units = Array.from({ length: 144 }, (_, t) => t < 64 ? 1 : 2 + t % 2);
  const positions = units.flatMap((_, t) => [t, 0, 0, t + 1, 0, 0, t, 1, 0]);
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('_vbsp_face', new THREE.Int32BufferAttribute(units.flatMap(u => [u, u, u]), 1));
  geom.setIndex(units.flatMap((_, t) => [t * 3, t * 3 + 2, t * 3 + 1]));
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.userData.lodLevel = 0;
  const items = [{ mesh, clusterIds: [1, 2, 3] }];
  const row = new Uint8Array(8);
  const pvs = { getFaceCluster: f => f, isVisible: c => row[c] === 1, visibleRow: () => row };
  assert.equal(prepareClusterIndex(items, pvs, 2).prepared, 1);
  let cluster = 0;
  for (const ids of [[2], [1, 2, 3], [1, 3], [3], [], [1], [2, 3]]) {
    row.fill(0);
    for (const id of ids) row[id] = 1;
    applyClusterIndex(items, pvs, ++cluster);
    const actual = new Set();
    for (let slot = 0; slot < geom.drawRange.count / 3; slot++) {
      const t = resolveOriginalFaceIndex(mesh, slot);
      actual.add(t);
      assert.deepEqual(Array.from(geom.index.array.subarray(slot * 3, slot * 3 + 3)), [t * 3, t * 3 + 2, t * 3 + 1]);
    }
    assert.equal(actual.size * 3, geom.drawRange.count);
    assert.deepEqual(actual, new Set(units.flatMap((u, t) => ids.includes(u) ? [t] : [])));
  }
});

test('applyClusterIndex 无翻位跳过 GPU 上传、局部切片上传且跳过 LOD_FAR 块', () => {
  // 2 个三角形分别在 cluster 10 与 cluster 20，同一单 group 合并块（增量路径）
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0,   10, 0, 0,   0, 10, 0,
    50, 0, 0,  60, 0, 0,   50, 10, 0,
  ], 3));
  geom.setAttribute('_vbsp_face', new THREE.Int32BufferAttribute([0, 0, 0, 1, 1, 1], 1));
  geom.setIndex([0, 1, 2, 3, 4, 5]);
  geom.addGroup(0, 6, 0);
  const mesh = new THREE.Mesh(geom, [new THREE.MeshBasicMaterial()]);
  mesh.userData.lodLevel = 0;
  mesh.updateMatrixWorld(true);

  const row = new Uint8Array(32);
  row[10] = 1;
  row[20] = 1;
  const pvs = {
    getFaceCluster: (f) => (f === 0 ? 10 : 20),
    isVisible: (c) => row[c] === 1,
    visibleRow: () => row,
  };

  const items = [{ mesh, clusterIds: [10, 20] }];
  const prep = prepareClusterIndex(items, pvs, 2);
  assert.equal(prep.prepared, 1, `prepareClusterIndex failed: ${JSON.stringify(prep)}`);

  // 第 1 次（cluster 1）：全量建出，visTris=2
  applyClusterIndex(items, pvs, 1);
  const attr = mesh.geometry.getAttribute('index') || mesh.geometry.index;
  attr.clearUpdateRanges?.();
  const ver1 = attr.version;
  assert.equal(mesh.geometry.drawRange.count, 6);

  // 第 2 次（换到 cluster 2，但一个无关 cluster 30 翻位，本块 0 个三角翻位）：
  // 必须跳过 GPU 上传（attr.version 不变）！
  row[30] = 1;
  applyClusterIndex(items, pvs, 2);
  assert.equal(attr.version, ver1, '本块无三角翻位时不应触发 GPU index 上传');

  // 第 3 次（换到 cluster 3，cluster 10 隐藏）：仅翻位 1 个三角，上传范围必须收窄而不是整块
  row[10] = 0;
  applyClusterIndex(items, pvs, 3);
  assert.equal(mesh.geometry.drawRange.count, 3);
  assert.ok(attr.version > ver1, '有置换翻位时应触发上传');
  assert.ok(attr.updateRanges.length === 1 && attr.updateRanges[0].count === 3, `应只上传 3 索引切片，实际 ${JSON.stringify(attr.updateRanges)}`);

  // 第 4 次：LOD_FAR（lodLevel=2）块直接跳过，不改 lastCluster 也不上传
  mesh.userData.lodLevel = 2;
  row[10] = 1;
  const verBeforeFar = attr.version;
  applyClusterIndex(items, pvs, 4);
  assert.equal(attr.version, verBeforeFar, 'LOD_FAR 块不应在场外重建或上传');

  // 大范围翻位后再缩回单点翻位，验证可见前缀及原始面关联。
  mesh.userData.lodLevel = 0;
  row.fill(1);
  row[20] = 0;
  applyClusterIndex(items, pvs, 5);
  assert.equal(geom.drawRange.count, 3);
  assert.deepEqual(Array.from(attr.array.slice(0, 3)), [0, 1, 2]);
  row.fill(0);
  row[20] = 1;
  applyClusterIndex(items, pvs, 6);
  assert.equal(geom.drawRange.count, 3);
  assert.deepEqual(Array.from(attr.array.slice(0, 3)), [3, 4, 5]);
  row[20] = 0;
  applyClusterIndex(items, pvs, 7);
  assert.equal(geom.drawRange.count, 0);
});

test('applyClusterIndex 跨帧 LOD_FAR->LOD_NEAR 不丢差分且未上传 updateRanges 合并', () => {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0,   10, 0, 0,   0, 10, 0,
    50, 0, 0,  60, 0, 0,   50, 10, 0,
  ], 3));
  geom.setAttribute('_vbsp_face', new THREE.Int32BufferAttribute([0, 0, 0, 1, 1, 1], 1));
  geom.setIndex([0, 1, 2, 3, 4, 5]);
  geom.addGroup(0, 6, 0);
  const mesh = new THREE.Mesh(geom, [new THREE.MeshBasicMaterial()]);
  mesh.userData.lodLevel = 0;
  mesh.updateMatrixWorld(true);

  const row = new Uint8Array(32);
  let rowVer = 1;
  const pvs = {
    getFaceCluster: (f) => (f === 0 ? 10 : 20),
    isVisible: (c) => row[c] === 1,
    visibleRow: () => row,
    get visibleRowVersion() { return rowVer; },
  };
  const items = [{ mesh, clusterIds: [10, 20] }];
  const prep = prepareClusterIndex(items, pvs, 2);
  assert.equal(prep.prepared, 1);

  // A: 初始全不可见（ver=1）
  applyClusterIndex(items, pvs, 1);
  assert.equal(mesh.geometry.drawRange.count, 0);
  const attr = mesh.geometry.index;
  attr.clearUpdateRanges?.();

  // B: 块在 LOD_FAR 时 PVS 翻为可见（ver=2）
  mesh.userData.lodLevel = 2;
  row[10] = 1;
  row[20] = 1;
  rowVer = 2;
  applyClusterIndex(items, pvs, 2);
  assert.equal(mesh.geometry.drawRange.count, 0);

  // C: 同 ver=2 再跑一帧（不得清空 pendingChanged）
  applyClusterIndex(items, pvs, 2);

  // D: 块回到 LOD_NEAR（仍在同一 ver=2 / cluster 2）：必须补齐可见三角形
  mesh.userData.lodLevel = 0;
  applyClusterIndex(items, pvs, 2);
  assert.equal(mesh.geometry.drawRange.count, 6, 'LOD_FAR->LOD_NEAR 不应丢失同版本差分');
  assert.equal(mesh.visible, true);

  // E: 模拟帧间未上传（不调 clearUpdateRanges）连续两次局部切片修改，范围应合并而非覆盖丢失
  attr.clearUpdateRanges?.();
  row[10] = 0;
  rowVer = 3;
  applyClusterIndex(items, pvs, 3);
  row[10] = 1;
  rowVer = 4;
  applyClusterIndex(items, pvs, 4);
  assert.equal(attr.updateRanges.length, 1);
  assert.equal(attr.updateRanges[0].start, 0);
  assert.ok(attr.updateRanges[0].count >= 3, `未上传切片应保留并合并，实际 ${JSON.stringify(attr.updateRanges)}`);

  // 整块被 PVS 隐藏时，跳过两次跨区更新。回到可见层时只有第二个面可见。
  mesh.userData.lodLevel = LOD_PVS_HIDDEN;
  mesh.visible = false;
  const oldVersion = attr.version;
  row.fill(0);
  rowVer++;
  applyClusterIndex(items, pvs, 5);
  row[1] = 1;
  rowVer++;
  applyClusterIndex(items, pvs, 6);
  assert.equal(attr.version, oldVersion);
  assert.equal(geom.drawRange.count, 6, '隐藏时不修改原有索引');
  mesh.userData.lodLevel = 0;
  row[20] = 1;
  rowVer++;
  applyClusterIndex(items, pvs, 7);
  assert.equal(mesh.visible, true);
  assert.equal(geom.drawRange.count, 3);
  assert.deepEqual(Array.from(attr.array.slice(0, 3)), [3, 4, 5]);
});

test('mergeOpaqueByMaterial 隔离 wireframe 与不同 userData extras 的 MeshBasicMaterial', () => {
  const root = new THREE.Group();
  const solidA = new THREE.MeshBasicMaterial({ color: 0x777777 });
  const solidB = new THREE.MeshBasicMaterial({ color: 0x777777 });
  const wireMat = new THREE.MeshBasicMaterial({ color: 0x777777, wireframe: true });
  const udWireMat = new THREE.MeshBasicMaterial({ color: 0x777777 });
  udWireMat.userData = { vbsp_wireframe: true };
  const wvtMat = new THREE.MeshBasicMaterial({ color: 0x777777 });
  wvtMat.userData = { vbsp_basetexture2: 1 };

  for (const [i, m] of [solidA, solidB, wireMat, udWireMat, wvtMat].entries()) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), m);
    mesh.position.set(i * 10, 0, 0);
    root.add(mesh);
  }
  const stats = mergeOpaqueByMaterial(root);
  assert.ok(stats !== null);
  assert.equal(stats.drawCallsAfter, 4, `solidA+solidB 应合并为 1 draw，其余 3 个特殊材质各自隔离，实际 ${stats.drawCallsAfter}`);
});

test('PlaneInspector 实例包围盒覆盖模板以外的实例与盒内起点', () => {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial(), 2);
  mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(80, 0, -10));
  mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(80, 0, 50));
  const inspector = new PlaneInspector();
  const hit = inspector.cast(new THREE.Vector3(80, 0, 0), new THREE.Vector3(0, 0, -1), mesh, [], [], [], 10);
  assert.equal(hit?.distance, 9);
});

const { drawSkyRoom } = await loadTsBundle('src/renderer-shared/environment/sky-room.ts', 'sky-room');
test('天空内壁只在盒外遮蔽内部物件，保留关卡显隐与开口结构', () => {
  const root = new THREE.Group(), shell = new THREE.Group(), prop = new THREE.Group();
  prop.add(new THREE.Mesh(new THREE.BoxGeometry()));
  root.add(shell, prop);
  for (const axis of ['x', 'y', 'z']) for (const sign of [-1, 1]) {
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(20, 20));
    plane.position[axis] = 10 * sign;
    plane.lookAt(0, 0, 0);
    shell.add(plane);
  }
  const draw = (x, expected) => drawSkyRoom(root, [0, 0, 0], new THREE.Vector3(x, 0, 0),
    () => assert.equal(prop.visible, expected));
  draw(15, false);
  assert.ok(shell.visible && prop.visible);
  draw(5, true);
  shell.visible = false;
  draw(15, true);
  shell.visible = true;
  shell.remove(shell.children[0]);
  const open = root.clone();
  drawSkyRoom(open, [0, 0, 0], new THREE.Vector3(15, 0, 0), () => assert.ok(open.children[1].visible));
});
const smokeModule = await loadTsBundle('src/renderer-shared/effects/volumetric-smoke.ts', 'smoke-clone');
test('烟雾旋转只改变新生烟尾，偏心体积按本地尺寸随动', () => {
  const old = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    const box = { mins: [15, 0, -2], maxs: [25, 4, 2] };
    const smoke = new smokeModule.VolumetricSmoke(smokeModule.collectVolumetricSmokeEmitters([
      { classname: 'env_smoketrail', origin: '10 20 30', lifetime: '1', spawnrate: '10' },
      { classname: 'func_smokevolume', origin: '0 10 2' },
    ], new Map([[1, box]])));
    const camera = new THREE.PerspectiveCamera();
    smoke.update(camera, null, 0.05);
    smoke.update(camera, null, 0.1);
    smoke.setEntityRotation(0, [0, 0, -Math.PI / 2]);
    smoke.update(camera, null, 0.1);
    const trail = smoke.byEntity.get(0).trail;
    assert.ok(trail.some(p => p.dir[1] === 1) && trail.some(p => p.dir[0] > 0.99));
    assert.ok(smoke.cloneEntity(1, 5, [100, 50, 20], [0, Math.PI / 2, 0], [10, 2, 0]));
    const volume = smoke.byEntity.get(5).emitter;
    assert.deepEqual(volume.origin.map(Math.round), [110, 52, 10]);
    smoke.setEntityOffset(5, [2, 3, 4]);
    smoke.setEntityRotation(5, [0, Math.PI, 0]);
    assert.deepEqual(volume.origin.map(Math.round), [102, 55, 24]);
    assert.deepEqual(volume.box, box);
    assert.deepEqual(smoke.byEntity.get(1).emitter.origin, [20, 2, 0]);
    smoke.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});

test('烟尾粒子保留出生位置、独立于克隆，出生色按剩余寿命衰减', () => {
  const old = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    const smoke = new smokeModule.VolumetricSmoke(smokeModule.collectVolumetricSmokeEmitters([{
      classname: 'env_smoketrail', origin: '0 0 0', startcolor: '255 0 0', endcolor: '0 0 255',
      lifetime: '1', spawnrate: '10', spawnradius: '0', minspeed: '0', maxspeed: '0',
    }]));
    const camera = new THREE.PerspectiveCamera();
    smoke.update(camera, null, 0.05);
    for (let i = 0; i < 10; i++) smoke.update(camera, null, 0.1);
    smoke.setEntityOffset(0, [100, 0, 0]);
    smoke.cloneEntity(0, 1, [200, 0, 0]);
    smoke.update(camera, null, 0.1);
    const { position, color } = smoke.root.children[0].geometry.attributes;
    const centerX = i => (position.getX(i * 4) + position.getX(i * 4 + 2)) / 2;
    assert.ok(Math.abs(centerX(0) - 50) < 1e-4, '帧中途出生的粒子保留当时的发射位置');
    assert.ok(Math.abs(centerX(3)) < 1e-4);
    assert.ok(Math.abs(centerX(10) - 200) < 1e-4);
    assert.equal(color.getW(13 * 4), 0, '新克隆不应继承源实体已经发出的烟团');
    assert.equal(color.getZ(36), 0);
    for (const p of [0, 4, 9]) {
      const red = new THREE.Color(color.getX(p * 4), 0, 0).convertLinearToSRGB().r;
      assert.ok(Math.abs(red - (0.95 - p / 10)) < 1e-4);
    }
    assert.ok(color.getW(16) > color.getW(0) && color.getW(16) > color.getW(36));
    smoke.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});
test('天空烟雾在天空相机位置计算距离并响应 opacity，主世界 PVS 不屏蔽天空', async () => {
  const { EntityExtras } = await loadTsBundle('src/renderer-shared/scene/entity-extras/index.ts', 'sky-extras');
  const old = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 0, 5000);
    camera.updateMatrixWorld();
    const extras = EntityExtras.fromBlocks([
      { classname: 'env_smoketrail', origin: '5000 0 0', opacity: '0', lifetime: '1' },
    ], undefined, undefined, undefined, { camera, contains: p => p[2] === 5000 });
    const main = new THREE.PerspectiveCamera();
    const pvs = { getClusterAt: () => 1, isVisible: () => false };
    extras.update(main, pvs, 0.1);
    const mesh = extras.root.children[0].children[0];
    assert.ok(mesh.layers.isEnabled(1) && !mesh.layers.isEnabled(0));
    const attrs = mesh.geometry.attributes.color;
    assert.equal(attrs.getW(0), 0);
    extras.setEffectSize('smoke-opacity', 0, 1);
    extras.update(main, pvs, 0.1);
    assert.ok(attrs.getW(0) > 0);
    extras.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});

test('烟雾实体 I/O 按初态切换，重复停发不重置寿命，Kill 关闭余下发射器', () => {
  const events = [];
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }),
    getPhys: () => null,
    onSmokeActiveChange: (index, on) => events.push([index, on]),
  });
  try {
    gp.load(JSON.stringify({ entities_text: [
      '{"classname" "env_steam" "targetname" "jet" "InitialState" "0"}',
      '{"classname" "env_smoketrail" "targetname" "trail"}',
    ].join('\n'), volumes: [] }));
    const jet = gp.system.entList.findFirstByName('jet').index;
    const trail = gp.system.entList.findFirstByName('trail').index;
    gp.system.acceptInputOn('jet', 'Toggle');
    gp.system.acceptInputOn('trail', 'TurnOff');
    gp.system.acceptInputOn('trail', 'TurnOff');
    gp.update(0.02);
    gp.system.acceptInputOn('jet', 'Kill');
    gp.update(0.02);
    assert.deepEqual(events, [[jet, true], [trail, false], [jet, false]]);
  } finally {
    gp.dispose();
  }
});

test('烟尾停发期间只保留旧烟团，删除后索引立即释放，寿命到期回收槽位', () => {
  const old = globalThis.document;
  globalThis.document = effectCanvasDocument();
  try {
    const smoke = new smokeModule.VolumetricSmoke(smokeModule.collectVolumetricSmokeEmitters([{
      classname: 'env_smoketrail', origin: '0 0 0', spawnrate: '10', lifetime: '1',
    }]));
    const camera = new THREE.PerspectiveCamera();
    smoke.setEntityActive(0, false);
    smoke.cloneEntity(0, 1, [0, 0, 0]);
    const slot = smoke.byEntity.get(1).slotStart;
    smoke.update(camera, null, 0.05);
    smoke.setEntityActive(1, false);
    smoke.update(camera, null, 0.1);
    const { color } = smoke.root.children[0].geometry.attributes;
    assert.equal(color.getW(slot * 4), 0);
    assert.ok(color.getW((slot + 1) * 4) > 0);
    smoke.setEntityActive(1, true);
    smoke.update(camera, null, 0.1);
    assert.ok(color.getW(slot * 4) > 0);
    assert.equal(color.getW((slot + 1) * 4), 0);
    assert.ok(color.getW((slot + 2) * 4) > 0);
    smoke.removeEntity(1);
    assert.equal(smoke.isEntityActive(1), null);
    smoke.update(camera, null, 0.1);
    assert.ok(color.getW((slot + 1) * 4) > 0);
    assert.ok(smoke.cloneEntity(0, 1, [100, 0, 0]));
    for (let i = 0; i < 11; i++) smoke.update(camera, null, 0.1);
    assert.equal(smoke.byEntity.get(1).slotStart, slot);
    smoke.resetRoundState();
    assert.equal(smoke.isEntityActive(1), null);
    smoke.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});

test('并发烟尾不挤掉后续实例，回收后仍能继续发射', () => {
  const old = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    const smoke = new smokeModule.VolumetricSmoke(smokeModule.collectVolumetricSmokeEmitters([{
      classname: 'env_smoketrail', origin: '0 0 0', spawnrate: '80', lifetime: '1',
    }]));
    for (let i = 1; i <= 32; i++) assert.ok(smoke.cloneEntity(0, i, [i, 0, 0]));
    const camera = new THREE.PerspectiveCamera();
    smoke.update(camera, null, 0.05);
    assert.ok(smoke.removeEntity(12));
    assert.ok(smoke.cloneEntity(0, 33, [33, 0, 0]));
    smoke.update(camera, null, 0.05);
    assert.equal(smoke.emitters.length, 34);
    for (let i = 0; i < 11; i++) smoke.update(camera, null, 0.1);
    assert.equal(smoke.emitters.length, 33);
    smoke.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});
test('烟雾模板隐藏后副本独立移动、重新查询 PVS 并回收槽位', () => {
  const old = globalThis.document;
  globalThis.document = { createElement: () => ({ getContext: () => null }) };
  try {
    const smoke = new smokeModule.VolumetricSmoke(smokeModule.collectVolumetricSmokeEmitters([
      { classname: 'env_smoketrail', origin: '10 20 30' },
    ]));
    smoke.setEntityActive(0, false);
    assert.ok(smoke.cloneEntity(0, 10, [1, 2, 3]));
    assert.ok(smoke.cloneEntity(0, 11, [4, 5, 6]));
    const points = [];
    const pvs = { getClusterAt: p => points.push(Object.values(p)), isVisible: () => true };
    const camera = new THREE.PerspectiveCamera();
    smoke.update(camera, pvs);
    assert.deepEqual(points, [[21, 32, 13], [24, 35, 16]]);
    assert.ok(smoke.removeEntity(10));
    smoke.setEntityOffset(11, [0, 8, 0]);
    smoke.update(camera, pvs);
    assert.deepEqual(points.at(-1), [24, 43, 16]);
    assert.equal(smoke.isEntityActive(10), null);
    assert.equal(smoke.isEntityActive(0), false);
    const initialAlpha = smoke.byEntity.get(0).emitter.alpha;
    smoke.setOpacity(0, 0);
    smoke.resetRoundState();
    assert.equal(smoke.isEntityActive(0), true);
    assert.equal(smoke.byEntity.get(0).emitter.alpha, initialAlpha);
    smoke.dispose();
  } finally {
    if (old === undefined) delete globalThis.document;
    else globalThis.document = old;
  }
});
const beamModule = await loadTsBundle('src/renderer-shared/effects/beams.ts', 'beam-anchors');
test('SF_BEAM_RING 保持闭环直径、克隆锚点与直线光束的独立索引', () => {
  const flags = { classname: 'env_beam', LightningStart: 'a', LightningEnd: 'b' };
  const beams = new beamModule.Beams(beamModule.collectBeamEntities([
    { targetname: 'a', origin: '-40 0 0' }, { targetname: 'b', origin: '40 0 0' },
    { ...flags, spawnflags: '9' }, { ...flags, spawnflags: '1' }, { ...flags, spawnflags: '8' },
  ]));
  const camera = new THREE.PerspectiveCamera();
  beams.cloneEntity(4, 10, [0, 0, 0], [11, 12], [0, Math.PI / 2, 0], [0, 0, 0]);
  assert.equal(beams.isEntityVisible(10), false);
  beams.setEntityVisible(10, true);
  beams.setEntityOffset(11, [0, -300, 0]);
  beams.setEntityOffset(12, [0, 300, 0]);
  beams.update(camera);
  const geom = beams.root.children[1].geometry;
  const p = geom.attributes.position;
  const midpoint = (attr, i) => new THREE.Vector3().fromBufferAttribute(attr, i)
    .add(new THREE.Vector3().fromBufferAttribute(attr, i + 1)).multiplyScalar(0.5);
  assert.ok(p.count > 8 && geom.index.array.slice(-6).includes(0));
  assert.ok(midpoint(p, 0).distanceTo(new THREE.Vector3(40, 300, 0)) < 1e-4);
  assert.ok(Math.abs(midpoint(p, p.count / 4).z - Math.hypot(40, 300)) < 1e-4);
  const batch = beams.root.children[0].geometry.attributes.position;
  assert.equal(midpoint(batch, p.count).z, -40);
  assert.equal(midpoint(batch, p.count + 2).z, 40);
  assert.ok(Math.abs(midpoint(batch, p.count / 4).x + 40) < 1e-4);
  camera.position.set(100, 0, 0);
  beams.update(camera);
  assert.ok(Math.abs(batch.getY(p.count) - batch.getY(p.count + 1)) > 0);
  camera.position.set(0, 100, 0);
  beams.update(camera);
  assert.ok(Math.abs(batch.getX(p.count) - batch.getX(p.count + 1)) > 0);
  beams.update(camera, { getClusterAt: () => 3, isVisible: () => false });
  assert.equal(beams.root.children[1].visible, false);
  beams.dispose();
});
test('光束模板每一批的两个端点独立跟随，回收后可复用', () => {
  const beams = new beamModule.Beams([{ start: new THREE.Vector3(), end: new THREE.Vector3(0, 0, 80),
    width: 10, color: new THREE.Color(), entityIndex: 1 }]);
  beams.cloneEntity(1, 4, [1, 0, 0], [2, 3]);
  beams.cloneEntity(1, 7, [2, 0, 0], [5, 6]);
  beams.setEntityOffset(2, [0, 60, 0]);
  beams.setEntityOffset(3, [0, -60, 0]);
  beams.setWidth(4, 120);
  const points = [];
  const pvs = { getClusterAt: p => points.push(p.toArray()), isVisible: () => true };
  beams.update(new THREE.PerspectiveCamera(), pvs);
  assert.deepEqual(points.slice(0, 4), [[1, 60, 0], [1, -60, 80], [2, 0, 0], [2, 0, 80]]);
  const pos = beams.root.children[1].geometry.attributes.position;
  const side = new THREE.Vector3().fromBufferAttribute(pos, 0).sub(new THREE.Vector3().fromBufferAttribute(pos, 1));
  assert.ok(Math.abs(side.length() - 120) < 1e-4);
  assert.ok(Math.abs(side.dot(new THREE.Vector3(1, 60, 0))) < 1e-3);
  assert.ok(Math.abs(side.dot(new THREE.Vector3(0, -120, 80))) < 1e-3);
  assert.ok(beams.removeEntity(4));
  assert.equal(beams.isEntityVisible(4), null);
  beams.dispose();
});
const ropeModule = await loadTsBundle('src/renderer-shared/effects/ropes.ts', 'rope-curve');
test('绳段按 Slack 偏置求形，跨簇取并集且恢复原始索引', () => {
  const { chains } = ropeModule.collectRopeChains([
    { classname: 'move_rope', origin: '0 0 240', NextKey: 'end', Slack: '60', Type: '0', Width: '2' },
    { classname: 'keyframe_rope', origin: '648 -135 248', targetname: 'end' },
  ]);
  const segment = chains[0].segments[0];
  const curve = ropeModule.settleRope(segment);
  assert.equal(segment.nodes, 10);
  assert.ok(curve.getPoint(0.5).y > 210 && curve.getPoint(0.5).y < 244);
  assert.ok(curve.getPoint(1).distanceTo(segment.end) < 1e-5);
  const ropes = new ropeModule.Ropes(chains);
  const g = ropes.root.children[0].geometry;
  const original = g.index.array.slice();
  const pvs = { visibleRowVersion: 1, getClusterAt: p => p.z > 300 ? 2 : 1, isVisible: c => c === 2 };
  ropes.updateVisibility(pvs);
  assert.equal(g.drawRange.count, original.length);
  ropes.updateVisibility({ ...pvs, isVisible: () => false });
  assert.equal(g.drawRange.count, 0);
  ropes.updateVisibility(null);
  assert.equal(g.drawRange.count, original.length);
  assert.deepEqual(g.index.array, original);
  ropes.dispose();
});

const vlightSubdiv = await loadTsBundle('src/renderer-shared/scene/vlight-subdivide.ts', 'vlight-scale');
test('混合尺度网格扩大光照采样范围，同时保留原顶点和来源区间', () => {
  const g = new THREE.BufferGeometry();
  const positions = [0,0,0, 512,0,0, 0,512,0, 1,1,0, 2,1,0, 1,2,0];
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const colors = positions.map((_, i) => i >= 3 && i < 6 ? 1 : 0.5);
  g.setAttribute('_vbsp_vlight', new THREE.Float32BufferAttribute(colors, 3));
  g.setIndex([0,1,2, 3,4,5, 3,4,5, 3,4,5]);
  g.userData.websurfMergeSourceTable = { ranges: [{ start: 0, count: 3 }, { start: 3, count: 9 }] };
  const workerGeometry = g.clone();
  assert.equal(vlightSubdiv.subdivideVertexLit(g), 0);
  assert.ok(g.getAttribute('_vbsp_vlight').getX(1) < 1);
  assert.equal(g.getAttribute('position').count, 6);
  assert.equal(g.userData.websurfMergeSourceTable.ranges[1].start, 3);
  const prepared = vlightSubdiv.prepareSubdivideVertexLit(workerGeometry);
  assert.ok(prepared);
  assert.equal(workerGeometry.getAttribute('position').count, 6);
  workerGeometry.dispose();
  g.dispose();
});

test('PlaneInspector 仅对可见网格做射线包围盒前向排序，跳过隐藏块', () => {
  const inspector = new PlaneInspector();
  const root = new THREE.Group();

  // 前方 z=-20 放一个隐藏组内的块（模拟 PVS 隐藏块）
  const hiddenGroup = new THREE.Group();
  hiddenGroup.visible = false;
  const frontMesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 2), new THREE.MeshBasicMaterial());
  frontMesh.position.set(0, 0, -20);
  frontMesh.name = 'hidden-front';
  frontMesh.updateMatrixWorld(true);
  hiddenGroup.add(frontMesh);

  // 后方 z=-50 放一个可见块
  const backMesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 2), new THREE.MeshBasicMaterial());
  backMesh.position.set(0, 0, -50);
  backMesh.name = 'visible-back';
  backMesh.updateMatrixWorld(true);

  root.add(hiddenGroup, backMesh);
  root.updateMatrixWorld(true);

  const hit = inspector.cast(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1), root, [], [], [], 1000);
  assert.ok(hit !== null, '应命中后方可见块');
  assert.equal(hit.meshName, 'visible-back', `应跳过隐藏前块并命中 visible-back，实际 ${hit.meshName}`);
});

test('EntitySystem 活跃 think 集合按序号触发且支持 useEntities / O(1) getEntity', () => {
  const { host } = createRecordingHost();
  const sys = new EntitySystem({ host });
  sys.load({
    entities_text: [
      '{\n"classname" "func_button"\n"targetname" "btn_a"\n}',
      '{\n"classname" "info_target"\n"targetname" "tgt_b"\n}',
      '{\n"classname" "info_target"\n"targetname" "tgt_c"\n}',
    ].join('\n'),
    volumes: [
      { index: 0, origin: [0, 0, 0], brushes: [{ mins: [-10, -10, -10], maxs: [10, 10, 10], planes: [] }] },
    ],
  });

  assert.equal(sys.useEntities.length, 1);
  assert.equal(sys.useEntities[0].index, 0);
  assert.equal(sys.getEntity(0)?.targetname, 'btn_a');
  assert.equal(sys.getEntity(2)?.targetname, 'tgt_c');
  assert.equal(sys.getEntity(999), undefined);

  const picked = sys.pickUseFromView([0, 0, 30], [0, 0, -1], 80);
  assert.equal(picked?.index, 0);

  const order = [];
  const e2 = sys.getEntity(2);
  const e1 = sys.getEntity(1);
  e2.setThink((ent) => order.push(ent.index), 0.05);
  e1.setThink((ent) => order.push(ent.index), 0.05);
  sys.frame(0.02);
  assert.deepEqual(order, [], '未到 nextThink 不应触发');
  e2.clearThink();
  sys.frame(0.04);
  assert.deepEqual(order, [1], 'clearThink 后不应再触发 e2，仅触发 e1');

  e2.setThink((ent) => order.push(ent.index), 0.01);
  e1.setThink((ent) => order.push(ent.index), 0.01);
  sys.frame(0.02);
  assert.deepEqual(order, [1, 1, 2], '同 tick 多个活跃 think 必须按 entity.index 升序执行');
  sys.dispose();
});

test('EntityGameplay update 复用传入 state 且预索引同步 trigger_teleport', () => {
  let stateReads = 0;
  const teleportCalls = [];
  const phys = {
    set_teleport_enabled: (idx, enabled) => teleportCalls.push([idx, enabled]),
  };
  const gp = new EntityGameplay({
    getPlayerState: () => {
      stateReads++;
      return { posX: 0, posY: 0, posZ: 0, onGround: true };
    },
    getPhys: () => phys,
  });

  gp.load(JSON.stringify({
    entities_text: '{\n"classname" "trigger_teleport"\n"targetname" "tp1"\n"StartDisabled" "1"\n}\n{\n"classname" "info_target"\n"targetname" "dummy"\n}',
    volumes: [],
  }));

  const readsAfterLoad = stateReads;
  gp.update(1 / 1000, { posX: 10, posY: 20, posZ: 30, velX: 0, velY: 0, velZ: 0, onGround: true });
  assert.equal(stateReads, readsAfterLoad, '传入 rawState 时不应重复回调 getPlayerState()');
  assert.deepEqual(teleportCalls, [[0, false]], 'StartDisabled=1 的 trigger_teleport 应同步为 false');

  gp.system.acceptInputOn('tp1', 'Enable');
  gp.update(1 / 1000, { posX: 10, posY: 20, posZ: 30, velX: 0, velY: 0, velZ: 0, onGround: true });
  assert.deepEqual(teleportCalls, [[0, false], [0, true]], 'Enable 后应同步为 true');
  gp.system.acceptInputOn('tp1', 'Toggle');
  gp.update(0.01);
  assert.deepEqual(teleportCalls, [[0, false], [0, true], [0, false]], 'Toggle 只翻 triggerSolidFlag，Rust 也必须同步关闭');
  gp.system.acceptInputOn('tp1', 'Toggle');
  gp.update(0.01);
  assert.deepEqual(teleportCalls, [[0, false], [0, true], [0, false], [0, true]], 'Toggle 再次打开后应同步恢复');
  gp.system.acceptInputOn('tp1', 'Kill');
  gp.update(0.01);
  gp.update(0.01);
  assert.deepEqual(teleportCalls, [[0, false], [0, true], [0, false], [0, true], [0, false]], 'Kill 必须关闭物理传送且不重复写入');
  assert.equal(gp.teleportEnabledOf(0), false);
  gp.dispose();
});

test('EntityGameplay 按 teleportJson 触发区编号追踪传送触发器：缺失/模板摘除项关闭，Toggle 状态同步', () => {
  const calls = [];
  const phys = {
    set_teleport_enabled: (idx, enabled) => calls.push(['en', idx, enabled]),
    set_teleport_target: (idx, target) => calls.push(['target', idx, target]),
    set_teleport_landmark: (idx, has, x, y, z) => calls.push(['lm', idx, has, x, y, z]),
    set_teleport_destination_active: (idx, active) => calls.push(['dest:active', idx, active]),
    set_teleport_destination_name: (idx, name) => calls.push(['dest:name', idx, name]),
    set_teleport_destination_origin: (idx, x, y, z) => calls.push(['dest:origin', idx, x, y, z]),
  };
  const gp = new EntityGameplay({ getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }), getPhys: () => phys });
  const entityIo = JSON.stringify({
    entities_text: [
      '{\n"classname" "trigger_teleport"\n"targetname" "tp_vis"\n"target" "dest"\n"spawnflags" "1"\n}',
      '{\n"classname" "info_teleport_destination"\n"targetname" "dest"\n"origin" "10 20 30"\n}',
    ].join('\n'),
    volumes: [],
  });
  const teleportJson = JSON.stringify({
    teleports: [{ index: 1, targetname: 'dest', origin: [20, 30, 10], angles: [0, 0, 0] }],
    triggers: [{ index: 0, target: 'dest' }, { index: 0, target: 'dest' }, { index: 7, target: 'dest' }],
  });
  gp.load(entityIo, teleportJson, 'tele-index-test');
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true };
  gp.update(1 / 64, raw);
  assert.deepEqual(calls.filter((c) => c[0] === 'en'), [['en', 0, true], ['en', 7, false]], '按编号去重同步；实体表中不存在的触发区（如模板摘除源）必须关闭');
  assert.equal(gp.teleportEnabledOf(7), false);
  gp.system.acceptInputOn('tp_vis', 'Toggle');
  gp.update(1 / 64, raw);
  assert.equal(gp.teleportEnabledOf(0), false, 'Toggle 关闭后 Rust 也关闭');
  gp.system.acceptInputOn('tp_vis', 'Toggle');
  gp.update(1 / 64, raw);
  assert.equal(gp.teleportEnabledOf(0), true, 'Toggle 再次打开后 Rust 恢复');
  gp.dispose();
});

test('EntityGameplay 同步传送目的地存活/改名/入口改目标/非标准索引并在复原后回到初始数据', () => {
  const calls = [];
  const phys = {
    set_teleport_destination_yaw: (idx, yaw) => calls.push(['dest:yaw', idx, yaw]),
    respawn: () => {},
    set_teleport_enabled: (idx, enabled) => calls.push(['enabled', idx, enabled]),
    set_teleport_target: (idx, target) => calls.push(['target', idx, target]),
    set_teleport_landmark: (idx, has, x, y, z) => calls.push(['landmark', idx, has, x, y, z]),
    set_teleport_destination_active: (idx, active) => calls.push(['dest:active', idx, active]),
    set_teleport_destination_name: (idx, name) => calls.push(['dest:name', idx, name]),
    set_teleport_destination_origin: (idx, x, y, z) => calls.push(['dest:origin', idx, x, y, z]),
  };
  const gp = new EntityGameplay({ getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }), getPhys: () => phys });
  const entityIo = JSON.stringify({
    entities_text: [
      '{\n"classname" "trigger_teleport"\n"targetname" "tp_main"\n"target" "dest_a"\n"spawnflags" "1"\n}',
      '{\n"classname" "info_teleport_destination"\n"targetname" "dest_a"\n"origin" "100 200 300"\n"angles" "0 30 0"\n}',
      '{\n"classname" "info_teleport_destination"\n"targetname" "dest_b"\n"origin" "400 500 600"\n"angles" "0 0 0"\n}',
      '{\n"classname" "point_spotlight"\n"targetname" "spot"\n"origin" "700 800 900"\n"angles" "90 0 0"\n}',
      '{\n"classname" "info_target"\n"targetname" "dup"\n"origin" "10 20 30"\n}',
      '{\n"classname" "info_target"\n"targetname" "dup"\n"origin" "40 50 60"\n}',
    ].join('\n'),
    volumes: [],
  });
  const teleportJson = JSON.stringify({
    teleports: [
      { index: 1, targetname: 'dest_a', origin: [200, 300, 100], angles: [0, 30, 0] },
      { index: 2, targetname: 'dest_b', origin: [500, 600, 400], angles: [0, 0, 0] },
      { index: 3, targetname: 'spot', origin: [800, 900, 700], angles: [90, 0, 0] },
      { index: 4, targetname: 'dup', origin: [20, 30, 10], angles: [0, 0, 0] },
      { index: 5, targetname: 'dup', origin: [50, 60, 40], angles: [0, 0, 0] },
    ],
    triggers: [],
  });
  gp.load(entityIo, teleportJson, 'tele-sync-test');
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true };
  const step = (dt = 0.016) => gp.update(dt, raw);
  const values = (kind, idx) => calls.filter((c) => c[0] === kind && c[1] === idx).map((c) => c[2]);
  step();
  for (const idx of [1, 2, 3, 4, 5]) {
    assert.deepEqual(values('dest:active', idx), [true], `目的地 ${idx} 首帧应同步存活，非标准实体也不能漏`);
    const ent = gp.system.getEntity(idx);
    assert.deepEqual(values('dest:name', idx), [ent.targetname], `目的地 ${idx} 首帧应同步当前名字`);
    const originCalls = calls.filter((c) => c[0] === 'dest:origin' && c[1] === idx);
    assert.equal(originCalls.length, 1, `目的地 ${idx} 首帧应同步初始坐标`);
    assert.deepEqual(originCalls[0].slice(2), ent.origin, `目的地 ${idx} 坐标应与实体层一致`);
  }

  gp.system.getEntity(1).keyValue('angles', '0 77 0');
  step();
  step();
  assert.deepEqual(values('dest:yaw', 1), [30, 77]);
  gp.system.getEntity(3).kill();
  step();
  assert.deepEqual(values('dest:active', 3), [true, false], 'Kill 非标准目的地后应下发生效状态 false');
  gp.system.getEntity(4).kill();
  step();
  assert.deepEqual(values('dest:active', 4), [true, false], 'Kill 同名目的地第一个后应单独失效');
  assert.deepEqual(values('dest:active', 5), [true], '同名第二个目的地仍存活，不应被连坐');

  gp.system.getEntity(2).keyValue('targetname', 'renamed_b');
  gp.system.getEntity(0).set('target', 'renamed_b');
  step();
  assert.deepEqual(values('dest:name', 2), ['dest_b', 'renamed_b'], 'AddOutput targetname 后应同步新名字');
  assert.deepEqual(values('target', 0), ['dest_a', 'renamed_b'], '入口 target 变化应同步到物理表');

  calls.length = 0;
  assert.equal(gp.resetCurrentStage(), true);
  for (const idx of [1, 2, 3, 4, 5]) {
    assert.deepEqual(values('dest:active', idx), [true], `复原后目的地 ${idx} 应重新存活`);
    const ent = gp.system.getEntity(idx);
    assert.deepEqual(values('dest:name', idx), [ent.targetname], `复原后目的地 ${idx} 名字应恢复初始`);
    const originCalls = calls.filter((c) => c[0] === 'dest:origin' && c[1] === idx);
    assert.equal(originCalls.length, 1, `复原后目的地 ${idx} 坐标应重新下发`);
    assert.deepEqual(originCalls[0].slice(2), ent.origin);
  }
  assert.equal(gp.system.getEntity(2).targetname, 'dest_b');
  assert.equal(gp.system.getEntity(3).classname, 'point_spotlight');
  assert.deepEqual(values('target', 0), ['dest_a'], '复原后入口目标应恢复初始 dest_a');
  // 读档复位把 physRef 置空，下一拍会按镜像整体重放一次；再下一拍进入稳态不再重复下发。
  step();
  calls.length = 0;
  step();
  assert.equal(calls.filter((c) => c[0].startsWith('dest:')).length, 0, '复原后稳态不应重复下发目的地状态');
  gp.dispose();
});

test('water: 解耦版每帧直出半分辨率折射+单层 512² 镜像（无延后/无丢弃，静止零重渲）', () => {
  resetWaterShaders();
  const scene = new THREE.Scene();
  for (const y of [0, 50]) {
    const mat = new THREE.MeshBasicMaterial({ name: `water_${y}` });
    mat.userData.vbsp_water = { fog: [0.1, 0.2, 0.3], aboveWater: true };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(200, 2, 200), mat);
    mesh.position.set(0, y, -200);
    mesh.updateMatrixWorld(true);
    scene.add(mesh);
  }
  const injected = applyWaterShaders(scene);
  assert.equal(injected, 2);

  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 1, 5000);
  camera.position.set(0, 120, 100);
  camera.lookAt(0, 25, -200);
  camera.updateMatrixWorld(true);

  let renders = 0;
  const mockRenderer = {
    capabilities: { isWebGL2: true },
    extensions: { has: () => true },
    getDrawingBufferSize: (v) => v.set(640, 360),
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (c) => c,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => { renders++; },
    xr: { enabled: false },
    shadowMap: { autoUpdate: false },
  };

  // 第 1 帧：折射颜色 RT + 深度回退 RT + 第 1 层镜像 RT（3 次 render；硬件 DepthTexture 回退默认关闭）
  renderWaterFramePasses(mockRenderer, scene, camera);
  assert.equal(renders, 3, '首帧应直接完成折射（颜色+深度回退）与第 1 层镜像 RT');
  // 第 2 帧静止：补齐第 2 层镜像 RT（1 次 render）
  renders = 0;
  renderWaterFramePasses(mockRenderer, scene, camera);
  assert.equal(renders, 1, '第 2 帧应补齐剩余可见镜像层');
  // 第 3 帧继续静止：全部 RT 就绪且相机未动 → 0 次 render
  renders = 0;
  renderWaterFramePasses(mockRenderer, scene, camera);
  assert.equal(renders, 0, '静止且全部可见层 RT 就绪后应跳过重复渲染');
  // 相机移动：立即刷新折射 + 1 层镜像，无 cadence 延后
  camera.position.x += 10;
  camera.updateMatrixWorld(true);
  renders = 0;
  renderWaterFramePasses(mockRenderer, scene, camera);
  assert.equal(renders, 3, '相机移动时应立即刷新折射（颜色+深度回退）与 1 层镜像（0 延后）');
  resetWaterShaders();
});
test('water: merged 多层水 mesh 用 bbox 顶面选隐藏层（不能拿包围球中心把水面留进折射 RT）', () => {
  resetWaterShaders();
  try {
    const scene = new THREE.Scene();
    const mat = new THREE.MeshBasicMaterial({ name: 'water_merged_multilevel' });
    mat.userData.vbsp_water = { fog: [0.1, 0.2, 0.3], aboveWater: true };
    // 高度 4：bbox 顶面 y=2，包围球中心 y=0；两者相差 2 HU → 旧逻辑的 1.5 HU 容差匹配不上，水不会被隐藏。
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(200, 4, 200), mat);
    mesh.position.set(0, 0, -200);
    mesh.updateMatrixWorld(true);
    scene.add(mesh);
    assert.equal(applyWaterShaders(scene), 1);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 1, 5000);
    camera.position.set(0, 120, 100);
    camera.lookAt(0, 25, -200);
    camera.updateMatrixWorld(true);
    let hiddenAtRender = false;
    const mockRenderer = {
      capabilities: { isWebGL2: true },
      extensions: { has: () => true },
      getDrawingBufferSize: (v) => v.set(640, 360),
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      getClearColor: (c) => c,
      getClearAlpha: () => 1,
      setClearColor: () => {},
      clear: () => {},
      render: () => { if (!mesh.visible) hiddenAtRender = true; },
      xr: { enabled: false },
      shadowMap: { autoUpdate: false },
    };
    renderWaterFramePasses(mockRenderer, scene, camera);
    assert.equal(hiddenAtRender, true, '折射/深度 pass 必须隐藏 bbox 顶面所在的水面 mesh，否则 RT 会采到水自身');
    assert.equal(mesh.visible, true, '渲染后必须恢复 mesh.visible');
  } finally {
    resetWaterShaders();
  }
});

test('PlaneInspector.cast 无分配标量 rayAabbTmin / castTriggerAABB 保持精确命中与未命中', () => {
  const inspector = new PlaneInspector();
  const solid = {
    min: { x: -10, y: -10, z: -60 },
    max: { x: 10, y: 10, z: -40 },
    planes: [
      { normal: { x: 0, y: 0, z: 1 }, dist: -40 },
      { normal: { x: 0, y: 0, z: -1 }, dist: 60 },
      { normal: { x: 1, y: 0, z: 0 }, dist: 10 },
      { normal: { x: -1, y: 0, z: 0 }, dist: 10 },
      { normal: { x: 0, y: 1, z: 0 }, dist: 10 },
      { normal: { x: 0, y: -1, z: 0 }, dist: 10 },
    ],
  };
  const trigger = {
    mins: { x: -5, y: -5, z: -30 },
    maxs: { x: 5, y: 5, z: -20 },
    target: 'dest1',
    destIndex: 3,
    classname: 'trigger_teleport',
    spawnflags: 0,
    startDisabled: false,
  };

  const hitTrig = inspector.cast(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1), null, [solid], [], [trigger], 1000);
  assert.equal(hitTrig?.type, 'trigger');
  assert.equal(hitTrig?.distance, 20);
  assert.deepEqual(hitTrig?.normal, [0, 0, 1]);

  const hitSolid = inspector.cast(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1), null, [solid], [], [], 1000);
  assert.equal(hitSolid?.type, 'solid');
  assert.equal(hitSolid?.distance, 40);

  const miss = inspector.cast(new THREE.Vector3(100, 0, 0), new THREE.Vector3(0, 0, -1), null, [solid], [], [trigger], 1000);
  assert.equal(miss, null);
});

function buildSyntheticVdxt(width, height, format, mipCount) {
  const blockBytes = format === 1 || format === 2 ? 8 : 16;
  const mipSizes = [];
  let total = VDXT_HEADER_BYTES;
  for (let m = 0; m < mipCount; m++) {
    const mw = Math.max(1, width >> m);
    const mh = Math.max(1, height >> m);
    const sz = ((mw + 3) >> 2) * ((mh + 3) >> 2) * blockBytes;
    mipSizes.push(sz);
    total += sz;
  }
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  view.setUint8(0, 0x56); // V
  view.setUint8(1, 0x44); // D
  view.setUint8(2, 0x58); // X
  view.setUint8(3, 0x54); // T
  view.setUint16(4, width, true);
  view.setUint16(6, height, true);
  view.setUint8(8, format);
  view.setUint8(9, mipCount);
  let cursor = VDXT_HEADER_BYTES;
  const u8 = new Uint8Array(buf);
  for (let m = 0; m < mipCount; m++) {
    u8.fill((m + 1) & 0xff, cursor, cursor + mipSizes[m]);
    cursor += mipSizes[m];
  }
  return buf;
}

test('dxt-texture: parseVdxtBuffer 校验头部、mip 切片与独立拷贝', () => {
  const ab = buildSyntheticVdxt(8, 8, 5, 4);
  const parsed = parseVdxtBuffer(ab);
  assert.ok(parsed);
  assert.equal(parsed.width, 8);
  assert.equal(parsed.height, 8);
  assert.equal(parsed.format, 5);
  assert.equal(parsed.mipmaps.length, 4);
  assert.equal(parsed.mipmaps[0].data.length, 4 * 16);
  assert.equal(parsed.mipmaps[3].width, 1);
  assert.equal(parsed.mipmaps[3].data.length, 16);
  // 拷贝与原 ArrayBuffer 隔离，不钉住整份 GLB 内存
  new Uint8Array(ab).fill(0);
  assert.equal(parsed.mipmaps[0].data[0], 1);

  assert.equal(parseVdxtBuffer(new ArrayBuffer(8)), null);
});

test('dxt-texture: createDxtTexture 支持 S3TC+SRGB 直通与缺扩展 CPU 回退', () => {
  const abMulti = buildSyntheticVdxt(8, 8, 1, 4);
  const parsedMulti = parseVdxtBuffer(abMulti);
  const { texture: compMulti, isCompressed: c1 } = createDxtTexture(parsedMulti, { s3tc: true, s3tcSrgb: true });
  assert.equal(c1, true);
  assert.equal(compMulti.isCompressedTexture, true);
  assert.equal(compMulti.format, THREE.RGB_S3TC_DXT1_Format);
  assert.equal(compMulti.minFilter, THREE.LinearMipmapLinearFilter);
  assert.equal(compMulti.wrapS, THREE.RepeatWrapping);
  assert.equal(compMulti.flipY, false);
  assert.equal(compMulti.generateMipmaps, false);

  const abSingle = buildSyntheticVdxt(8, 8, 3, 1);
  const parsedSingle = parseVdxtBuffer(abSingle);
  const { texture: compSingle } = createDxtTexture(parsedSingle, { s3tc: true, s3tcSrgb: true });
  assert.equal(compSingle.minFilter, THREE.LinearFilter, '单层 mip 必须关 mipmap 采样以免 WebGL2 黑纹理');

  // 仅有 s3tc 但缺 s3tcSrgb 时必须回退 CPU 解码
  const { texture: fbTex, isCompressed: cFb } = createDxtTexture(parsedMulti, { s3tc: true, s3tcSrgb: false });
  assert.equal(cFb, false);
  assert.equal(fbTex.isDataTexture, true);

  // BC1 全白块 (c0=0xFFFF, c1=0x0000, sel=0) 与 BC3 alpha=0 检验
  const bc1 = new Uint8Array(VDXT_HEADER_BYTES + 8);
  bc1.set([0x56, 0x44, 0x58, 0x54, 4, 0, 4, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
  bc1[VDXT_HEADER_BYTES] = 0xff;
  bc1[VDXT_HEADER_BYTES + 1] = 0xff;
  const rgba = decodeDxtMip0ToRgba(parseVdxtBuffer(bc1.buffer));
  assert.equal(rgba.length, 4 * 4 * 4);
  assert.deepEqual(Array.from(rgba.slice(0, 4)), [255, 255, 255, 255]);
});

test('texture-quality: CompressedTexture 切换 mini 与还原 original 不破坏原纹理', async () => {
  const ab = buildSyntheticVdxt(4, 4, 1, 1);
  const { texture: origComp } = createDxtTexture(parseVdxtBuffer(ab), { s3tc: true, s3tcSrgb: true });
  origComp.name = 'brick/wall01';
  const mat = new THREE.MeshBasicMaterial({ map: origComp });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  const origImages = new Map();
  const prevCreateBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async () => ({ width: 8, height: 8, close() {} });
  try {
    const manifest = { 'brick/wall01': 'M_TEST' };
    const deps = { decode: () => new Uint8Array([137, 80, 78, 71]) };
    const rMini = await applyTextureQuality(mesh, manifest, 'mini', origImages, deps);
    assert.equal(rMini.matched, 1);
    assert.notEqual(mat.map, origComp);
    assert.equal(mat.map.isCompressedTexture, undefined);
    assert.equal(origImages.get(mat.map), origComp);

    const rOrig = await applyTextureQuality(mesh, manifest, 'original', origImages, deps);
    assert.equal(rOrig.mapCount, 1);
    assert.equal(mat.map, origComp);
    assert.equal(origImages.size, 0);
  } finally {
    globalThis.createImageBitmap = prevCreateBitmap;
  }
});

test('instanced-props: 二进制 Float32Array 展开、天空/空间分桶、透明回退、可见性与近平面探测', async () => {
  const root = new THREE.Group();
  const geom = new THREE.BoxGeometry(10, 10, 10);
  const opaqueMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const transMat = new THREE.MeshBasicMaterial({ color: 0x00ff00, transparent: true, opacity: 0.5 });

  const tplOpaque = new THREE.Mesh(geom, opaqueMat);
  tplOpaque.name = 'prop_pillar';
  // 3 个实例：2 个在同一空间桶 (100,0,0) & (200,0,0)，1 个在天空桶 (9000,0,0)
  const stride = INST_PROP_STRIDE_FLOATS;
  const f32 = new Float32Array(3 * stride);
  const writeInst = (idx, pos, hasCube, cubeVal) => {
    const b = idx * stride;
    f32[b] = pos[0]; f32[b + 1] = pos[1]; f32[b + 2] = pos[2];
    f32[b + 3] = 0; f32[b + 4] = 0; f32[b + 5] = 0; f32[b + 6] = 1;
    f32[b + 7] = 1; f32[b + 8] = 1; f32[b + 9] = 1;
    f32[b + 10] = hasCube ? 1 : 0;
    if (hasCube) f32.fill(cubeVal, b + 11, b + 29);
  };
  writeInst(0, [500, 0, 0], true, 0.4);
  writeInst(1, [600, 0, 0], true, 0.8);
  writeInst(2, [9000, 0, 0], false, 0);
  tplOpaque.userData.vbsp_instanced_props = { bufferView: 0, count: 3, strideFloats: stride, hasAnyCube: true };
  root.add(tplOpaque);

  const tplTrans = new THREE.Mesh(geom, transMat);
  tplTrans.userData.vbsp_instanced_props = { bufferView: 0, count: 3, strideFloats: stride, hasAnyCube: false };
  root.add(tplTrans);

  const mockGltf = {
    parser: {
      getDependency: async (_kind, idx) => (idx === 0 ? f32.buffer : null),
    },
  };
  const mockPvs = {
    enabled: true,
    currentClusterId: 1,
    update: () => {},
    isVisible: (c) => c === 1,
    getClusterAt: (p) => (p.x > 8000 ? 99 : 1),
  };

  const stats = await expandInstancedProps(root, mockGltf, { pvs: mockPvs, skyCluster: 99 });
  assert.equal(stats.templates, 2);
  assert.equal(stats.instancedMeshes, 1, '主世界 2 个不透明实例应合并为 1 个 InstancedMesh');
  assert.equal(stats.singleMeshes, 1, '天空区 1 个实例应单独成 Mesh');
  assert.equal(stats.uninstancedTranslucent, 3, '透明 prop 必须回退为独立 Mesh 保住排序');

  const inst = root.children.find((c) => c.isInstancedMesh);
  assert.ok(inst);
  assert.equal(inst.count, 2);
  assert.ok(inst.userData.__vbspInstancedAmbCubes instanceof Float32Array);
  assert.equal(inst.userData.__vbspInstancedAmbCubes.length, 36);
  assert.deepEqual(inst.userData.splitClusters, [1]);

  // VisibilityController 必须按 InstancedMesh 包围球/盒判定而非局部 (0,0,0) 几何
  root.updateMatrixWorld(true);
  const vis = new VisibilityController();
  vis.enablePvs = false;
  vis.collect(root, null);
  vis.setCullDistance(1000, 100);
  const resNear = vis.update({ position: new THREE.Vector3(500, 0, 0) }, null);
  assert.ok(resNear.visible >= 1);
  assert.equal(inst.visible, true);

  // NearPlaneController 必须能探测到远离原点的 InstancedMesh 实例表面
  const near = new NearPlaneController();
  const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 10000);
  cam.position.set(500, 0, 10); // 距 (500,0,0) 的 10x10x10 盒子表面 (+5) 只有 5 HU
  cam.updateMatrixWorld(true);
  near.setDefaultNear(8);
  near.update(cam, root, 500, 0, 10, { roots: [root] });
  assert.ok(cam.near < 4, `预期 InstancedMesh 触发 near 收缩 (<4), 实际 cam.near=${cam.near}`);

  // disposeObject 释放 __vbspAmbCubeTex 与 InstancedMesh
  let disposedTex = false;
  inst.material = new THREE.MeshBasicMaterial();
  inst.material.userData.__vbspAmbCubeTex = { isTexture: true, dispose: () => { disposedTex = true; } };
  disposeObject(root);
  assert.equal(disposedTex, true);
});

test('pvs-manager & visibility-controller: visibleRow 缓存、visibleRowVersion 失效与 __vbspPvsCullAll 切换', () => {
  // 2 个 cluster：cluster 0 仅可见 {0}，cluster 1 可见 {0, 1}
  const bits = new Uint8Array([0b01, 0b11]);
  const pvsData = {
    rootNode: 0,
    nodes: [{ normal: [1, 0, 0], dist: 0, children: [-1, -2] }],
    leaves: [
      { cluster: 1, mins: [0, -100, -100], maxs: [100, 100, 100], isSolid: false },
      { cluster: 0, mins: [-100, -100, -100], maxs: [0, 100, 100], isSolid: false },
    ],
    faceClusters: [],
    pvsBitsBase64: Buffer.from(bits).toString('base64'),
    clusterCount: 2,
    bytesPerRow: 1,
  };
  const pvs = new PvsManager(JSON.stringify(pvsData));
  assert.equal(pvs.update({ x: -10, y: 0, z: 0 }), true);
  const v0 = pvs.visibleRowVersion;
  const rowA = pvs.visibleRow();
  assert.ok(rowA);
  assert.equal(rowA[0], 1);
  assert.equal(rowA[1], 0);
  // 同一 cluster 再次调用必须复用同一缓冲且版本号不变
  const rowB = pvs.visibleRow();
  assert.equal(rowB, rowA);
  assert.equal(pvs.visibleRowVersion, v0);

  const root = new THREE.Group();
  const m0 = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshBasicMaterial());
  m0.userData.splitClusters = [0];
  const m1 = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshBasicMaterial());
  m1.userData.splitClusters = [1];
  root.add(m0, m1);
  root.updateMatrixWorld(true);

  const vis = new VisibilityController();
  vis.enablePvs = true;
  vis.collect(root, pvs);
  vis.setCullDistance(10000, 0);

  // 同 cluster 连跑两帧（第二帧命中 item 级 visibleRowVersion 缓存）
  vis.update({ position: new THREE.Vector3(-10, 0, 0) }, pvs);
  assert.equal(m0.visible, true);
  assert.equal(m1.visible, false);
  vis.update({ position: new THREE.Vector3(-12, 0, 0) }, pvs);
  assert.equal(m0.visible, true);
  assert.equal(m1.visible, false);

  // 切换到 cluster 1：version 递增，缓存失效，m1 变为可见
  vis.update({ position: new THREE.Vector3(10, 0, 0) }, pvs);
  assert.ok(pvs.visibleRowVersion > v0);
  assert.equal(m0.visible, true);
  assert.equal(m1.visible, true);

  // __vbspPvsCullAll 翻转时触发整剔与恢复
  const g = globalThis;
  const prevCullAll = g.__vbspPvsCullAll;
  try {
    g.__vbspPvsCullAll = true;
    vis.update({ position: new THREE.Vector3(10, 0, 0) }, pvs);
    assert.equal(m0.visible, false);
    assert.equal(m1.visible, false);
    g.__vbspPvsCullAll = false;
    vis.update({ position: new THREE.Vector3(10, 0, 0) }, pvs);
    assert.equal(m0.visible, true);
    assert.equal(m1.visible, true);
  } finally {
    g.__vbspPvsCullAll = prevCullAll;
  }
});

test('entity-system: stats() 结构缓存与删/增实体失效保持准确', () => {
  const { host } = createRecordingHost();
  const sys = new EntitySystem({ host });
  sys.load({
    entities_text: '{\n"classname" "worldspawn"\n}\n{\n"classname" "info_player_start"\n"targetname" "sp1"\n}',
    volumes: [],
  });
  const s1 = sys.stats();
  assert.equal(s1.entityCount, 3); // worldspawn + info_player_start + player
  assert.equal(s1.classCounts.info_player_start, 1);
  // 第二次调用直接命中缓存，classCounts 引用一致且结果相同
  const s2 = sys.stats();
  assert.equal(s2.classCounts, s1.classCounts);
  // 删除实体后缓存失效
  const sp = sys.entList.findFirstByName('sp1');
  assert.ok(sp);
  sys.removeEntity(sp);
  sys.frame(0.016);
  const s3 = sys.stats();
  assert.equal(s3.entityCount, 2);
  assert.equal(s3.classCounts.info_player_start, undefined);
});

test('TransparentSorter 分离面拓扑排序：宽水面+分裂玻璃、水下反转、门帘遮挡、异侧不反转', () => {
  const makeBoxMesh = (minX, minY, minZ, maxX, maxY, maxZ) => {
    const g = new THREE.BoxGeometry(maxX - minX, maxY - minY, maxZ - minZ);
    g.translate((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
    g.computeBoundingBox();
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ transparent: true }));
    m.updateMatrixWorld(true);
    return m;
  };

  // 1. 宽水面 y=0 + 上方两块在 x=0 切开的玻璃 y=48
  const water = makeBoxMesh(-500, 0, -100, 500, 0, 100);
  const farGlass = makeBoxMesh(-500, 48, -100, 0, 48, 100);
  const nearGlass = makeBoxMesh(0, 48, -100, 500, 48, 100);

  const root = new THREE.Group();
  root.add(water, farGlass, nearGlass);
  const sorter = new TransparentSorter();
  sorter.collect(root);

  const cam = new THREE.PerspectiveCamera(75, 1, 1, 2000);
  // 相机在玻璃上方右侧：水面最近点在脚下 (dist² ≈ 94² = 8836)，比远端玻璃 (200²+46² ≈ 42116) 更近，
  // 但水面在 y=0、玻璃在 y=48、相机在 y=94，水面必须先于两块玻璃绘制。
  cam.position.set(200, 94, -66);
  sorter.update(cam, null, -1);
  assert.ok(water.renderOrder < farGlass.renderOrder, '水面上方视角：水面必须先于远端玻璃绘制');
  assert.ok(water.renderOrder < nearGlass.renderOrder, '水面上方视角：水面必须先于近端玻璃绘制');

  // 水下视角 (y=-50)：玻璃在 y=48 比水面 y=0 更远，拓扑顺序反转
  cam.position.set(200, -50, -66);
  sorter.update(cam, null, -1);
  assert.ok(farGlass.renderOrder < water.renderOrder, '水下视角：远端玻璃必须先于水面绘制');
  assert.ok(nearGlass.renderOrder < water.renderOrder, '水下视角：近端玻璃必须先于水面绘制');

  // 2. 门帘 vs 室内玻璃（z 分离）
  const curtain = makeBoxMesh(-100, 0, -100, 100, 200, -100);
  const roomGlass = makeBoxMesh(-100, 0, 100, 100, 0, 200);
  const root2 = new THREE.Group();
  root2.add(curtain, roomGlass);
  const sorter2 = new TransparentSorter();
  sorter2.collect(root2);
  cam.position.set(0, 120, -400);
  sorter2.update(cam, null, -1);
  assert.ok(roomGlass.renderOrder < curtain.renderOrder, '门帘后方玻璃必须先于门帘绘制');

  // 3. 相机严格夹在两块之间：互不遮挡，保持距离降序
  const leftNear = makeBoxMesh(-150, 0, -50, -50, 100, 50);
  const rightFar = makeBoxMesh(200, 0, -50, 400, 100, 50);
  const root3 = new THREE.Group();
  root3.add(leftNear, rightFar);
  const sorter3 = new TransparentSorter();
  sorter3.collect(root3);
  cam.position.set(0, 50, 0);
  sorter3.update(cam, null, -1);
  assert.ok(rightFar.renderOrder < leftNear.renderOrder, '相机在两块之间时保持距离降序');

  // 4. 45° 斜面玻璃盖在平行斜瀑布上方（AABB 三轴高度重叠且瀑布更大 + id 更大）：定向分离面必须排对前后
  const makeSlantedQuad = (offset, halfW, halfSpan) => {
    const g = new THREE.BufferGeometry();
    // 沿法线 (0, 1/sqrt2, 1/sqrt2) 偏移 offset
    const nOff = offset / Math.SQRT2;
    g.setAttribute('position', new THREE.Float32BufferAttribute([
      -halfW, -halfSpan + nOff,  halfSpan + nOff,
       halfW, -halfSpan + nOff,  halfSpan + nOff,
       halfW,  halfSpan + nOff, -halfSpan + nOff,
      -halfW, -halfSpan + nOff,  halfSpan + nOff,
       halfW,  halfSpan + nOff, -halfSpan + nOff,
      -halfW,  halfSpan + nOff, -halfSpan + nOff,
    ], 3));
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5 }));
    m.updateMatrixWorld(true);
    return m;
  };
  const slantedGlass = makeSlantedQuad(34, 150, 200); // 先建（id 更小）
  const slantedWaterfall = makeSlantedQuad(0, 220, 260); // 后建且 AABB 更大（box clampPoint 距离可能同为 0 或更近）
  const root4 = new THREE.Group();
  root4.add(slantedGlass, slantedWaterfall);
  const sorter4 = new TransparentSorter();
  sorter4.collect(root4);
  // 相机在玻璃前侧（+Y/+Z 侧）
  cam.position.set(0, 120, 120);
  sorter4.update(cam, null, -1);
  assert.ok(slantedGlass.renderOrder > slantedWaterfall.renderOrder, '相机在斜玻璃前侧时，瀑布必须先于玻璃绘制');
  // 相机绕到瀑布后侧（-Y/-Z 侧）
  cam.position.set(0, -120, -120);
  sorter4.update(cam, null, -1);
  assert.ok(slantedWaterfall.renderOrder > slantedGlass.renderOrder, '相机在斜瀑布后侧时，玻璃必须先于瀑布绘制');
});

test('buildDepthProxy(root, pvs) 跳过半透明并按 PVS 剔除代理分块', () => {
  const bigGeo = new THREE.BoxGeometry(10, 10, 10, 28, 28, 28);
  const gA = bigGeo.clone();
  gA.setAttribute('_vbsp_face', new THREE.Int32BufferAttribute(new Array(gA.getAttribute('position').count).fill(0), 1));
  const meshVis = new THREE.Mesh(gA, new THREE.MeshBasicMaterial());
  meshVis.position.set(0, 0, -50);

  const gB = bigGeo.clone();
  gB.setAttribute('_vbsp_face', new THREE.Int32BufferAttribute(new Array(gB.getAttribute('position').count).fill(1), 1));
  const meshCulled = new THREE.Mesh(gB, new THREE.MeshBasicMaterial());
  meshCulled.position.set(200, 0, -50);

  const transMesh = new THREE.Mesh(bigGeo.clone(), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }));
  transMesh.position.set(0, 0, -60);

  const root = new THREE.Group();
  root.add(meshVis, meshCulled, transMesh);
  root.updateMatrixWorld(true);

  const proxy = buildDepthProxy(root, { getFaceCluster: (f) => (f === 0 ? 10 : 20) });
  assert.ok(proxy && proxy.cells >= 2);
  assert.equal(proxy.triangles, Math.floor(gA.index.count / 3) * 2, '半透明不写深度网格不应进入深度代理');

  const glowMesh = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshBasicMaterial({ blending: THREE.AdditiveBlending }));
  glowMesh.position.set(0, 0, -150);
  const scene = new THREE.Scene();
  scene.add(glowMesh);
  scene.updateMatrixWorld(true);

  const mockRenderer = {
    capabilities: { isWebGL2: true },
    autoClear: true,
    getDrawingBufferSize: (v) => v.set(800, 600),
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (c) => c.set(0x000000),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => {},
  };
  const cam = new THREE.PerspectiveCamera(75, 4 / 3, 1, 2000);
  cam.position.set(0, 0, 50);
  cam.lookAt(0, 0, -100);
  cam.updateMatrixWorld(true);

  const fx = new BloomPostFx(mockRenderer);
  fx.setDepthProxy(proxy.mesh);
  fx.ensureSize();
  const row = new Uint8Array(32);
  row[10] = 1; // cluster 20 不可见
  fx.renderGlow(scene, cam, [glowMesh], row);
  const stats = globalThis.__vbspBloomDepthDrawn;
  assert.ok(stats && stats.drawnCells >= 1 && stats.drawnCells < stats.totalCells, `PVS 不可见分块应被剔除: ${JSON.stringify(stats)}`);
});

test('mergeRigidPivotByMaterial 合批刚性 pivot 直接子网格并跳过嵌套子 pivot', () => {
  const pivot = new THREE.Group();
  const opaqueMat = new THREE.MeshBasicMaterial({ color: 0xabcdef });
  const transMat = new THREE.MeshBasicMaterial({ color: 0xabcdef, transparent: true, opacity: 0.6 });

  const o1 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), opaqueMat);
  o1.position.set(10, 0, 0);
  o1.userData.vbspRot = { id: 1 };
  const o2 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), opaqueMat);
  o2.position.set(-10, 0, 0);
  o2.userData.vbspRot = { id: 1 };

  const t1 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), transMat);
  t1.position.set(0, 10, 0);
  const t2 = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), transMat);
  t2.position.set(0, -10, 0);

  const subPivot = new THREE.Group();
  subPivot.userData.vbspRotPivot = true;
  const subMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), opaqueMat);
  subPivot.add(subMesh);

  pivot.add(o1, o2, t1, t2, subPivot);
  const stats = mergeRigidPivotByMaterial(pivot);
  assert.equal(stats.removedMeshes, 4);
  assert.equal(stats.mergedMeshes, 2);
  assert.ok(subPivot.children.includes(subMesh), '嵌套子 vbspRotPivot 内的网格不得被合并');
});

test('mergeIntoChunks 隔离不同半透明材质，且 mergeWaterSurfaces 支持单材质水面块', () => {
  const makeQuad = (x0, y0, z0, x1, y1, z1, mat) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([
      x0, y0, z0, x1, y0, z0, x1, y1, z1,
      x0, y0, z0, x1, y1, z1, x0, y1, z1,
    ], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1], 2));
    const m = new THREE.Mesh(g, mat);
    m.updateMatrixWorld(true);
    return m;
  };

  // 1. 同一 cell 内不同半透明材质不得合并成多材质块；同材质仍可合并
  const matA = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5 });
  const matB = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.5 });
  const root = new THREE.Group();
  root.add(
    makeQuad(0, 0, 0, 10, 10, 0, matA),
    makeQuad(1, 0, 1, 11, 10, 1, matA),
    makeQuad(2, 0, 2, 12, 10, 2, matB),
  );
  const res = mergeIntoChunks(root, { opaqueTargetCells: 128 });
  assert.equal(res.chunks.length, 2, '同一 cell 两种半透明材质应拆成 2 个单材质块');
  for (const ch of res.chunks) {
    assert.equal(Array.isArray(ch.material), false, '半透明合并块不得为多材质数组');
  }

  // 2. 单材质水面块（geometry.groups 为空）在 mergeWaterSurfaces 中正常归并
  const waterMat = new THREE.MeshBasicMaterial({ transparent: true });
  waterMat.userData.vbsp_water = { fog: [0.1, 0.1, 0.1] };
  const wRoot = new THREE.Group();
  wRoot.add(
    makeQuad(0, 100, 0, 100, 100, 100, waterMat),
    makeQuad(100, 100, 0, 200, 100, 100, waterMat),
  );
  const wStats = mergeWaterSurfaces(wRoot);
  assert.ok(wStats && wStats.mergedMeshes === 1 && wStats.removedMeshes === 2, '单材质水面应成功归并');
  assert.equal(wRoot.children.length, 1);
  const mergedWater = wRoot.children[0];
  assert.equal(Array.isArray(mergedWater.material), false, '单槽水面归并后应传单个 Material');
  assert.equal(mergedWater.geometry.attributes.position.count, 12);

  // 3. 同层同材质但属性集不同（有/无 normal 或交错/非交错）时按属性签名分子桶各自归并，不放弃整组
  const mkMixed = (x0, withNormal) => {
    const m = makeQuad(x0, 200, 0, x0 + 50, 200, 50, waterMat);
    if (withNormal) {
      m.geometry.setAttribute('normal', new THREE.Float32BufferAttribute(new Array(18).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
    }
    return m;
  };
  const mRoot = new THREE.Group();
  mRoot.add(mkMixed(0, true), mkMixed(50, true), mkMixed(100, false), mkMixed(150, false));
  const mStats = mergeWaterSurfaces(mRoot);
  assert.ok(mStats && mStats.groups === 2 && mStats.mergedMeshes === 2 && mStats.removedMeshes === 4, '混合属性水面应按属性签名分子桶全部归并');
});

test('optimize-flags: 默认仅启用预测预算，忽略旧档废弃项，支持局部合并与复位', () => {
  const {
    OPTIMIZE_DEFAULTS,
    setOptimizeFlags,
    optimizeFlags,
    optimizeFlag,
    resetOptimizeFlags,
  } = optimizeFlagsMod;

  resetOptimizeFlags();
  const expectedFalseKeys = [
    'skipWaterRt',
    'skipBloom',
    'skip3dSkybox',
    'skipDecorEffects',
  ];
  const expectedKeys = [...expectedFalseKeys, 'predictiveBudget'];
  assert.deepEqual(Object.keys(OPTIMIZE_DEFAULTS).sort(), [...expectedKeys].sort());
  for (const key of expectedFalseKeys) {
    assert.equal(OPTIMIZE_DEFAULTS[key], false, `OPTIMIZE_DEFAULTS.${key} 必须默认 false`);
    assert.equal(optimizeFlag(key), false);
  }
  assert.equal(OPTIMIZE_DEFAULTS.predictiveBudget, true, 'OPTIMIZE_DEFAULTS.predictiveBudget 必须默认 true');
  assert.equal(optimizeFlag('predictiveBudget'), true);

  setOptimizeFlags({ skipWaterRt: true, skip3dSkybox: true, predictiveBudget: false });
  assert.equal(optimizeFlag('skipWaterRt'), true);
  assert.equal(optimizeFlag('skip3dSkybox'), true);
  assert.equal(optimizeFlag('skipBloom'), false);
  assert.equal(optimizeFlag('skipDecorEffects'), false);
  assert.equal(optimizeFlag('predictiveBudget'), false);
  setOptimizeFlags({ waterRtReuse: true, mirrorLowRes: true, bloomDirect: true });
  assert.deepEqual(Object.keys(optimizeFlags()).sort(), [...expectedKeys].sort());

  // 非布尔值与 null/undefined 应被忽略，不破坏已有状态
  setOptimizeFlags(null);
  setOptimizeFlags(undefined);
  setOptimizeFlags({ skipBloom: 'yes', skipWaterRt: 0, skipDecorEffects: true });
  assert.equal(optimizeFlag('skipBloom'), false);
  assert.equal(optimizeFlag('skipWaterRt'), true);
  assert.equal(optimizeFlag('skipDecorEffects'), true);

  resetOptimizeFlags();
  for (const key of expectedFalseKeys) {
    assert.equal(optimizeFlag(key), false, `resetOptimizeFlags 后 ${key} 应回到 false`);
  }
  assert.equal(optimizeFlag('predictiveBudget'), true, 'resetOptimizeFlags 后 predictiveBudget 应回到 true');
});

test('optimize-flags: OPTIMIZE_PRESETS 三档完备且 matchOptimizePreset 精确匹配', () => {
  const { OPTIMIZE_PRESETS, OPTIMIZE_DEFAULTS, matchOptimizePreset } = optimizeFlagsMod;
  assert.equal(OPTIMIZE_PRESETS.length, 3);
  assert.deepEqual(
    OPTIMIZE_PRESETS.map((p) => p.id),
    ['balanced', 'competitive', 'quality'],
  );
  const byId = Object.fromEntries(OPTIMIZE_PRESETS.map((p) => [p.id, p]));
  assert.deepEqual(byId.balanced.flags, OPTIMIZE_DEFAULTS);
  assert.equal(matchOptimizePreset(byId.balanced.flags), 'balanced');
  assert.equal(matchOptimizePreset(byId.competitive.flags), 'competitive');
  assert.equal(matchOptimizePreset(byId.quality.flags), 'quality');
  assert.equal(byId.competitive.flags.skipWaterRt, false);
  assert.equal(byId.competitive.flags.skipBloom, true);
  assert.equal(byId.competitive.flags.skip3dSkybox, true);
  assert.equal(byId.competitive.flags.skipDecorEffects, true);
  assert.equal(byId.competitive.flags.predictiveBudget, true);
  assert.equal(byId.quality.flags.predictiveBudget, false);
  assert.equal(matchOptimizePreset({ ...byId.balanced.flags, skipBloom: true }), null);
});

// ── PVS cluster 负载表与速度前瞻 ────────────────────────────────────────────────

/** 纯 TS 模块按单文件转译加载（cluster-load-table.ts 无任何运行时 import）。 */
const { buildClusterLoadTable, sampleLookaheadLoad } = await loadTs(
  'src/renderer-shared/scene/cluster-load-table.ts',
  'cluster-load-table',
);

/**
 * 4 房间直线走廊的 PVS 夹具：BSP 只按 x 切三刀（0 / 600 / 1200），因此 getClusterAt 只看 x。
 * rows[c] 是 cluster c 的 PVS 行字节；默认每行 1 字节（clusterCount=4 正好铺满）。
 */
function corridorPvsMap(rows, bytesPerRow = rows[0].length) {
  const bytes = new Uint8Array(4 * bytesPerRow);
  for (let c = 0; c < 4; c++) {
    bytes.set(rows[c], c * bytesPerRow);
  }
  return {
    rootNode: 0,
    // children[0] = 平面正侧（x > dist），children[1] = 负侧；负值 = ~leafIdx
    nodes: [
      { normal: [1, 0, 0], dist: 0, children: [1, -1] },
      { normal: [1, 0, 0], dist: 600, children: [2, -2] },
      { normal: [1, 0, 0], dist: 1200, children: [-4, -3] },
    ],
    leaves: [
      { cluster: 0, mins: [-9999, -9999, -9999], maxs: [0, 9999, 9999], isSolid: false },
      { cluster: 1, mins: [0, -9999, -9999], maxs: [600, 9999, 9999], isSolid: false },
      { cluster: 2, mins: [600, -9999, -9999], maxs: [1200, 9999, 9999], isSolid: false },
      { cluster: 3, mins: [1200, -9999, -9999], maxs: [9999, 9999, 9999], isSolid: false },
    ],
    faceClusters: [],
    pvsBitsBase64: Buffer.from(bytes).toString('base64'),
    clusterCount: 4,
    bytesPerRow,
  };
}

test('pvs-manager: forEachVisibleCluster 含自身、按位序遍历并丢弃尾填充位', () => {
  // 行取样同时覆盖：自身位已置（0/1/2）、自身位未置（3）、行尾越界填充位（3 的 bit7）。
  const pvs = new PvsManager(
    JSON.stringify(
      corridorPvsMap([
        [0b00000011], // c0 ← c0 + c1（自身位重复置位）
        [0b00000110], // c1 ← c1 + c2（自身位未置）
        [0b00001110], // c2 ← c1 + c2 + c3
        [0b10001100], // c3 ← c2 + c3 + bit7（>= clusterCount，必须丢弃）
      ]),
    ),
  );

  let seen = [];
  assert.equal(pvs.forEachVisibleCluster(0, (c) => seen.push(c)), true);
  assert.deepEqual(seen, [0, 1], '自身必须最先回调且不得重复');
  seen = [];
  pvs.forEachVisibleCluster(1, (c) => seen.push(c));
  assert.deepEqual(seen, [1, 2], '自身位未置时也必须回调自身');
  seen = [];
  pvs.forEachVisibleCluster(2, (c) => seen.push(c));
  assert.deepEqual(seen, [2, 1, 3], '位序为 byteIdx*8+bit，自身在最前');
  seen = [];
  pvs.forEachVisibleCluster(3, (c) => seen.push(c));
  assert.deepEqual(seen, [3, 2], '>= clusterCount 的尾填充位必须丢弃');

  // 与 decodePvsRow 同口径：同一张位图两条通路必须给出同一集合
  assert.deepEqual([...pvs.visibleClustersOf(3)].sort((a, b) => a - b), [2, 3]);
  assert.equal(pvs.totalClusterCount, 4, 'totalClusterCount 必须等于地图 cluster 总数');

  // 越界 / 负值：返回 false 且一次都不回调
  seen = [];
  assert.equal(pvs.forEachVisibleCluster(-1, (c) => seen.push(c)), false);
  assert.equal(pvs.forEachVisibleCluster(4, (c) => seen.push(c)), false);
  assert.deepEqual(seen, []);

  // 位图行越界（每行 2 字节但只给了 2 字节 = 仅第 0 行完整）：退化为仅自身可见，仍返回 true
  const shortPvs = new PvsManager(
    JSON.stringify({
      rootNode: 0,
      nodes: [{ normal: [1, 0, 0], dist: 0, children: [-1, -2] }],
      leaves: [
        { cluster: 0, mins: [-1, -1, -1], maxs: [0, 1, 1], isSolid: false },
        { cluster: 1, mins: [0, -1, -1], maxs: [1, 1, 1], isSolid: false },
      ],
      faceClusters: [],
      pvsBitsBase64: Buffer.from([0b00000011, 0b00000001]).toString('base64'),
      clusterCount: 2,
      bytesPerRow: 2,
    }),
  );
  seen = [];
  assert.equal(shortPvs.forEachVisibleCluster(0, (c) => seen.push(c)), true);
  assert.deepEqual(seen, [0, 1], '完整行正常解码（第 2 字节的 bit0 是越界 cluster 8）');
  seen = [];
  assert.equal(shortPvs.forEachVisibleCluster(1, (c) => seen.push(c)), true);
  assert.deepEqual(seen, [1], '行越界时只可见自身');

  // 无 PVS（clusterCount=0）：一律 false，不回调
  const noPvs = new PvsManager(
    JSON.stringify({ ...corridorPvsMap([[0], [0], [0], [0]], 1), clusterCount: 0, pvsBitsBase64: '' }),
  );
  assert.equal(noPvs.enabled, false);
  assert.equal(noPvs.totalClusterCount, 0);
  assert.equal(noPvs.forEachVisibleCluster(0, () => assert.fail('无 PVS 不得回调')), false);
});

/** 走廊 4 房间：0=起点(轻) 1=走廊(轻) 2=洞穴(40000 三角 + 水面) 3=远端(轻)。 */
function corridorLoadFixture() {
  const pvs = new PvsManager(
    JSON.stringify(
      corridorPvsMap([
        [0b00000011], // c0 看得到 c0/c1
        [0b00000011], // c1 同样看得到 c0/c1（洞穴在拐角后，此刻看不见）
        [0b00001110], // c2 看得到 c1/c2/c3
        [0b00001100], // c3 看得到 c2/c3
      ]),
    ),
  );
  const item = (clusterIds, tris, water = false) => ({
    mesh: {
      geometry: { index: { count: tris * 3 } },
      material: water ? { userData: {}, __vbspWaterInject: true } : { userData: {} },
    },
    clusterIds,
  });
  const items = [item([0], 250), item([1], 250), item([2], 40000, true), item([3], 250)];
  return { pvs, item, items };
}

test('cluster-load-table: 重载洞穴负载高于轻载起点，分位单调且水面标记就位', () => {
  const { pvs, item, items } = corridorLoadFixture();
  const table = buildClusterLoadTable(pvs, items);
  assert.ok(table, '有 PVS + 非空 items 必须建出表');
  assert.equal(table.clusterCount, 4);
  assert.equal(table.loadScore.length, 4);
  assert.equal(table.hasWater.length, 4);

  // directScore = 1.1 / 1.1 / 19.5 / 1.1；按 PVS 行求和后 c2、c3 都含洞穴
  assert.ok(Math.abs(table.loadScore[0] - 2.2) < 1e-3, `轻载起点应为 1.1+1.1，实测 ${table.loadScore[0]}`);
  assert.ok(table.loadScore[2] > table.loadScore[0], '洞穴负载必须高于轻载起点');
  assert.ok(table.loadScore[2] > table.loadScore[1], '洞穴负载必须高于看不见它的走廊');
  assert.ok(table.p50 <= table.p85 && table.p85 <= table.maxScore, '分位必须单调且不超过最大值');
  assert.ok(table.maxScore > 0);
  assert.equal(table.hasWater[2], 1, '洞穴可见集含水 → 1');
  assert.equal(table.hasWater[1], 0, '走廊的可见集没有水面 → 0');
  assert.ok(Number.isFinite(table.buildMs) && table.buildMs >= 0, 'buildMs 必须是非负有限值');

  // 非索引几何退回 position.count/3：2500 三角 → w = 2
  const nonIndexed = buildClusterLoadTable(pvs, [
    { mesh: { geometry: { index: null, attributes: { position: { count: 2500 * 3 } } } }, clusterIds: [0] },
  ]);
  assert.ok(nonIndexed);
  assert.ok(Math.abs(nonIndexed.loadScore[0] - 2) < 1e-3, `非索引几何三角形数应取 position.count/3，实测 ${nonIndexed.loadScore[0]}`);

  // 材质数组里任一含水即算含水（__vbspRefractInject 通路）
  const arrayMat = buildClusterLoadTable(pvs, [
    {
      mesh: {
        geometry: { index: { count: 0 } },
        material: [{ userData: {} }, { userData: {}, __vbspRefractInject: true }],
      },
      clusterIds: [0],
    },
  ]);
  assert.ok(arrayMat);
  assert.equal(arrayMat.hasWater[0], 1, '材质数组任一含水 → 该 cluster 含水');
  // c1 的 PVS 行包含 c0（看得到那块水面）→ 也是 1；c2 的行是 {1,2,3}，看不到 c0 → 0
  assert.equal(arrayMat.hasWater[1], 1, '看得到水面块的 cluster 才标记');
  assert.equal(arrayMat.hasWater[2], 0, '看不到水面块的 cluster 不标记');

  // 跨房间块按 1/sqrt(去重后 cluster 数) 摊分，重复 id 只算一次
  const multi = buildClusterLoadTable(pvs, [
    { mesh: { geometry: { index: { count: 2500 * 3 } } }, clusterIds: [2, 2, 3] },
  ]);
  assert.ok(multi);
  // w = (1 + 2500/2500) / sqrt(2) = 1.4142；c2 的可见集含 2 和 3 → 2.8284（未摊分为 4）
  assert.ok(Math.abs(multi.loadScore[2] - 2 * Math.SQRT1_2 * 2) < 1e-3, `摊分权重错误：${multi.loadScore[2]}`);
  assert.equal(multi.loadScore[0], 0, '未被任何块覆盖的 cluster 负载为 0');

  // 越界 / 负数 clusterIds 被丢弃，不污染其它块
  const ignored = buildClusterLoadTable(pvs, [item([-1, 4, 99], 5000), item([0], 250)]);
  assert.ok(ignored);
  assert.ok(Math.abs(ignored.loadScore[0] - 1.1) < 1e-3, '越界 clusterIds 必须丢弃');

  // 建表前置条件：无 PVS / cluster 数 0 / 空 items → null
  const stubPvs = (enabled, count) => ({
    enabled,
    totalClusterCount: count,
    getClusterAt: () => 0,
    forEachVisibleCluster: () => true,
  });
  assert.equal(buildClusterLoadTable(null, items), null);
  assert.equal(buildClusterLoadTable(stubPvs(false, 4), items), null);
  assert.equal(buildClusterLoadTable(stubPvs(true, 0), items), null);
  assert.equal(buildClusterLoadTable(pvs, []), null);
});

test('cluster-load-table: 高速冲向重载洞穴提前预警，静止/低速不误报', () => {
  const { pvs, items } = corridorLoadFixture();
  const table = buildClusterLoadTable(pvs, items);
  assert.ok(table);

  // 站在走廊 x=350（cluster 1），速度 +X 3900 u/s：
  // 近探针 3900*0.06 = 234 HU → x=584（走廊）；远探针 3900*0.14 = 546 HU → x=896（洞穴）。
  assert.equal(pvs.getClusterAt({ x: 350, y: 0, z: 0 }), 1, '夹具自检：x=350 必须落在走廊');
  assert.equal(pvs.getClusterAt({ x: 896, y: 0, z: 0 }), 2, '夹具自检：x=896 必须落在洞穴');

  const fast = sampleLookaheadLoad(table, pvs, { x: 350, y: 0, z: 0 }, { x: 3900, y: 0, z: 0 });
  assert.equal(fast.curCluster, 1);
  assert.equal(fast.aheadCluster, 2, '前方探针必须落在洞穴 cluster');
  assert.ok(fast.aheadScore > fast.curScore, '前方负载必须高于当前');
  assert.equal(fast.aheadHasWater, true, '洞穴可见集含水');
  assert.ok(fast.ratio > 1.2, `ratio 应显著跃升，实测 ${fast.ratio}`);
  assert.ok(fast.pressure >= 0.6, `pressure 应 >= 0.6，实测 ${fast.pressure}`);

  // 调用方已解析 cluster 时用 hint，跳过点定位（结果必须一致）
  const hinted = sampleLookaheadLoad(table, pvs, { x: 350, y: 0, z: 0 }, { x: 3900, y: 0, z: 0 }, 1);
  assert.equal(hinted.curCluster, 1);
  assert.equal(hinted.aheadCluster, 2);
  assert.equal(hinted.ratio, fast.ratio);

  // 静止：不做速度探针，ahead 恒等于当前，不误报跳变
  const still = sampleLookaheadLoad(table, pvs, { x: 350, y: 0, z: 0 }, { x: 0, y: 0, z: 0 });
  assert.equal(still.curCluster, 1);
  assert.equal(still.aheadCluster, still.curCluster, '静止时 ahead 必须等于 cur');
  assert.equal(still.aheadScore, still.curScore);
  assert.equal(still.ratio, 1, '静止时 ratio 必须为 1');
  assert.equal(still.pressure, 0, '静止时 pressure 必须为 0');
  assert.equal(still.aheadHasWater, false);

  // 低速（< 150 HU/s）同样不探针：即便朝向洞穴也不报
  const slow = sampleLookaheadLoad(table, pvs, { x: 350, y: 0, z: 0 }, { x: 100, y: 0, z: 0 });
  assert.equal(slow.aheadCluster, 1);
  assert.equal(slow.ratio, 1);

  // 已站在洞穴里：绝对负载高但前方无更高者 → ratio 仍为 1（「已经在重载区」不算「即将跃升」）
  const inCave = sampleLookaheadLoad(table, pvs, { x: 900, y: 0, z: 0 }, { x: 3900, y: 0, z: 0 });
  assert.equal(inCave.curCluster, 2);
  assert.ok(inCave.aheadScore <= inCave.curScore + 1e-6);
  assert.equal(inCave.ratio, 1);

  // 定位不到 cluster（curCluster=-1）：不崩、负载按 0 计，ratio 保持 1
  const nowhere = sampleLookaheadLoad(table, pvs, { x: 350, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, -1);
  assert.equal(nowhere.curCluster, 1, 'hint=-1 时回落到点定位');
  const noCluster = sampleLookaheadLoad(
    { ...table, clusterCount: 0, loadScore: new Float32Array(0), hasWater: new Uint8Array(0) },
    pvs,
    { x: 350, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  );
  assert.equal(noCluster.curCluster, 1);
  assert.equal(noCluster.curScore, 0);
  assert.equal(noCluster.aheadCluster, 1, '越界 cluster 不参与负载，ahead 保持 curCluster 原值');
  assert.equal(noCluster.ratio, 1);
});






// ── 同帧预算预估与高速运动态控制器 ──────────────────────────────────────────────
// predictive-budget.ts 相对 import ./cluster-load-table.js，必须用 loadTsBundle 打包。

const {
  PredictiveBudgetController,
  DEFAULT_TARGET_SLOT_MS,
  HIGH_MOTION_HOLD_MS,
} = await loadTsBundle('src/renderer-shared/scene/predictive-budget.ts', 'predictive-budget');

/** 320Hz 帧步长（ms）：3.125ms。 */
const PB2_FRAME_320_MS = 1000 / 320;
/** 60Hz 帧步长（ms）：16.667ms，用于跨越 280ms 滞回窗口。 */
const PB2_FRAME_60_MS = 1000 / 60;

test('predictive-budget: 单帧位移 1000 HU 视为传送，不触发 highMotion', () => {
  const ctrl = new PredictiveBudgetController();
  try {
    // 首帧建立位姿基准（此刻还没有 dt，速度必为 0）
    ctrl.beginFrame({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0, null, -1, null);
    // 传送：3.125ms 内前跳 1000 HU（> TELEPORT_DIST_HU=256）
    ctrl.beginFrame({ x: 1000, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, PB2_FRAME_320_MS, null, -1, null);
    assert.equal(ctrl.currentSpeed, 0, '传送帧的瞬时速度必须清零');
    assert.equal(ctrl.currentAngSpeedDegPerSec, 0, '传送帧的角速度必须清零');
    assert.equal(ctrl.highMotion, false, '传送不得触发高速窗口');
    const water = ctrl.evaluateBeforeWater(0.1);
    assert.equal(water.suppressForce, false);
    assert.equal(water.skipWaterRt, false, '传送 + 低耗时不得让路');

    // 反控：同样 dt 下只走 100 HU（< 256）按正常速度计入 → 证明上面的清零来自位移阈值
    const normal = new PredictiveBudgetController();
    normal.beginFrame({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0, null, -1, null);
    normal.beginFrame({ x: 100, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, PB2_FRAME_320_MS, null, -1, null);
    assert.ok(normal.currentSpeed > 2400, `100 HU/帧应按真实高速计入，实测 ${normal.currentSpeed}`);
    assert.equal(normal.highMotion, true, '未越传送阈值的真实高速必须进窗口');
  } finally {
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 3900 u/s 甩弯立即进 highMotion，水面降载但不压强制补跑', () => {
  const { pvs, items } = corridorLoadFixture();
  const table = buildClusterLoadTable(pvs, items);
  assert.ok(table);
  const ctrl = new PredictiveBudgetController();
  try {
    let x = 350; // 走廊 cluster 1，朝 +X 飞向重载洞穴 cluster 2
    let now = 0;
    ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, pvs, 1, table);

    // 直线预热 12 帧（每帧 12.1875 HU）
    for (let i = 0; i < 12; i++) {
      now += PB2_FRAME_320_MS;
      x += 3900 * (PB2_FRAME_320_MS / 1000);
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, pvs, 1, table);
    }
    assert.ok(ctrl.currentSpeed > 3600, `预热后平滑速度应接近 3900，实测 ${ctrl.currentSpeed}`);
    assert.equal(ctrl.highMotion, true, '3900 u/s 已越过无条件高速阈值');
    assert.ok(ctrl.loadPressure >= 0.55, `重载洞穴在前方，pressure 应高，实测 ${ctrl.loadPressure}`);

    // 甩弯：保持 90°/s（每帧 0.28125°）继续飞
    for (let i = 0; i < 8; i++) {
      const ang = 90 * (PB2_FRAME_320_MS / 1000) * (i + 1) * (Math.PI / 180);
      now += PB2_FRAME_320_MS;
      x += 3900 * (PB2_FRAME_320_MS / 1000);
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: Math.cos(ang), y: 0, z: -Math.sin(ang) }, now, pvs, 1, table);
    }
    assert.ok(ctrl.currentAngSpeedDegPerSec > 75, `甩弯角速度应过线，实测 ${ctrl.currentAngSpeedDegPerSec}`);
    assert.equal(ctrl.highMotion, true);
    const water = ctrl.evaluateBeforeWater(0.05);
    assert.equal(water.skipWaterRt, true, '高速弯中必须进入水面降载态');
    assert.equal(water.suppressForce, false, '降载不再无限期压死强制补跑（由最大年龄保鲜兜底）');
    assert.equal(ctrl.waterThrottled, true, '降载态应带 300ms 最小驻留');
    assert.ok(ctrl.skippedWaterFrames >= 1);

    // 角度分支单独验证：1400 u/s（< 2400 无条件阈值）直线不前冲重载区，甩弯后才进窗口
    const angleOnly = new PredictiveBudgetController();
    let ax = 100; // 远离洞穴：1400*0.14 探针仍落在 cluster 1
    let at = 0;
    angleOnly.beginFrame({ x: ax, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, at, pvs, 1, table);
    for (let i = 0; i < 12; i++) {
      at += PB2_FRAME_320_MS;
      ax += 1400 * (PB2_FRAME_320_MS / 1000);
      angleOnly.beginFrame({ x: ax, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, at, pvs, 1, table);
    }
    assert.ok(angleOnly.currentSpeed > 1200 && angleOnly.currentSpeed < 2400, `角速度分支用例速度应在 (1200,2400)，实测 ${angleOnly.currentSpeed}`);
    assert.equal(angleOnly.loadPressure, 0, '夹具自检：直线段前方没有重载');
    assert.equal(angleOnly.highMotion, false, '直线高速但无转向/无压力不得进窗口');
    for (let i = 0; i < 12; i++) {
      const ang = 90 * (PB2_FRAME_320_MS / 1000) * (i + 1) * (Math.PI / 180);
      at += PB2_FRAME_320_MS;
      ax += 1400 * (PB2_FRAME_320_MS / 1000);
      angleOnly.beginFrame({ x: ax, y: 0, z: 0 }, { x: Math.cos(ang), y: 0, z: -Math.sin(ang) }, at, pvs, 1, table);
    }
    assert.ok(angleOnly.currentSpeed < 2400, '速度始终未越过无条件阈值');
    assert.equal(angleOnly.loadPressure, 0, '夹具自检：整段仍在轻载走廊');
    assert.equal(angleOnly.highMotion, true, '仅凭「高速 + 大角速度」也必须进窗口');
  } finally {
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 静止低负载不误报，水面/泛光都不让路也不抑制强跑', () => {
  const ctrl = new PredictiveBudgetController();
  try {
    let now = 0;
    for (let i = 0; i < 20; i++) {
      now += PB2_FRAME_320_MS;
      ctrl.beginFrame({ x: 12, y: 34, z: 56 }, { x: 0, y: 0, z: 1 }, now, null, -1, null);
    }
    assert.equal(ctrl.currentSpeed, 0);
    assert.equal(ctrl.currentAngSpeedDegPerSec, 0);
    assert.equal(ctrl.highMotion, false);
    assert.equal(ctrl.loadRatio, 1);
    assert.equal(ctrl.loadPressure, 0);
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, false);
    assert.equal(ctrl.evaluateBeforeWater(0.1).suppressForce, false);
    assert.equal(ctrl.evaluateBeforeBloom(0.1).skipBloom, false);
    assert.equal(ctrl.skippedWaterFrames, 0, '水面让路计数不得增长');
    assert.equal(ctrl.skippedBloomFrames, 0, '泛光让路计数不得增长');

    // 有负载表但完全静止：无速度探针 → ratio 1 / pressure 0，同样不误报
    const { pvs, items } = corridorLoadFixture();
    const table = buildClusterLoadTable(pvs, items);
    assert.ok(table);
    const still = new PredictiveBudgetController();
    let t = 0;
    for (let i = 0; i < 20; i++) {
      t += PB2_FRAME_320_MS;
      still.beginFrame({ x: 350, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, t, pvs, 1, table);
    }
    assert.equal(still.loadRatio, 1, '静止时 ratio 必须为 1');
    assert.equal(still.loadPressure, 0, '静止时 pressure 必须为 0');
    assert.equal(still.highMotion, false);
    assert.equal(still.evaluateBeforeWater(0.1).skipWaterRt, false);
    assert.equal(still.evaluateBeforeBloom(0.1).skipBloom, false);
  } finally {
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 首帧之后静止/慢速不被预算账本拖去让路', () => {
  const ctrl = new PredictiveBudgetController();
  try {
    let now = 0;
    for (let i = 0; i < 20; i++) {
      now += PB2_FRAME_320_MS;
      ctrl.beginFrame({ x: 12, y: 34, z: 56 }, { x: 0, y: 0, z: 1 }, now, null, -1, null);
    }
    globalThis.__vbspPredTargetMs = 0.05;
    const water = ctrl.evaluateBeforeWater(20);
    assert.equal(water.skipWaterRt, false, '静止时不得因预算超槽跳过水面');
    assert.equal(water.suppressForce, false, '静止时不得抑制强制补跑');
    assert.equal(ctrl.evaluateBeforeBloom(20).skipBloom, false, '静止时不得因预算超槽跳过泛光');
    assert.equal(ctrl.skippedWaterFrames, 0);
    assert.equal(ctrl.skippedBloomFrames, 0);

    // 首帧例外保留：首个 beginFrame 后账本超槽仍然立即让路。
    const first = new PredictiveBudgetController();
    first.beginFrame({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0, null, -1, null);
    assert.equal(first.evaluateBeforeWater(3).skipWaterRt, true);
  } finally {
    delete globalThis.__vbspPredTargetMs;
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 泛光只按实际 elapsed 加自身 EMA，不重复计主画面/天空', () => {
  const ctrl = new PredictiveBudgetController();
  try {
    let x = 0;
    let now = 0;
    ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    for (let i = 0; i < 10; i++) {
      now += PB2_FRAME_60_MS;
      x += 3900 * (PB2_FRAME_60_MS / 1000);
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    }
    assert.equal(ctrl.highMotion, true);
    assert.ok(ctrl.loadPressure < 0.6);
    // 泛光判断只叠加 spentMs 与 emaBloomMs，不叠加主通道/天空 EMA：1.0ms elapsed 不超槽，2.1ms 才超槽。
    ctrl.recordFrame(5, 0, 0, 0.1);
    assert.equal(ctrl.evaluateBeforeBloom(1.0).skipBloom, false);
    assert.equal(ctrl.evaluateBeforeBloom(2.1).skipBloom, true);
    assert.equal(ctrl.skippedBloomFrames, 1);
  } finally {
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 首帧账本超槽即 skipWaterRt，EMA 快照与 reset 干净可复用', () => {
  const ctrl = new PredictiveBudgetController();
  try {
    ctrl.beginFrame({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0, null, -1, null);
    assert.equal(ctrl.targetSlotMs(), DEFAULT_TARGET_SLOT_MS);
    // 首帧（还没 recordFrame 过）就超槽：spentMs=3.0 → 3.0+0.9+0.2+1.1 = 5.2 > 2.45
    const water = ctrl.evaluateBeforeWater(3.0);
    assert.equal(water.skipWaterRt, true, '首帧超槽必须立即让路');
    assert.equal(ctrl.skippedWaterFrames, 1);
    assert.equal(ctrl.evaluateBeforeBloom(3.0).skipBloom, true);

    // recordFrame：只吸收有限正样本，四条 EMA 按 0.85/0.15 更新，并镜像最新快照
    ctrl.recordFrame(1.0, 0.3, 1.2, 0.5);
    const snap = globalThis.__vbspPredBudget;
    assert.ok(snap, 'recordFrame 后必须写 __vbspPredBudget');
    assert.ok(Math.abs(snap.emaMainMs - 0.915) < 1e-9, `emaMain 实测 ${snap.emaMainMs}`);
    assert.ok(Math.abs(snap.emaSkyMs - 0.215) < 1e-9, `emaSky 实测 ${snap.emaSkyMs}`);
    assert.ok(Math.abs(snap.emaWaterMs - 1.115) < 1e-9, `emaWater 实测 ${snap.emaWaterMs}`);
    assert.ok(Math.abs(snap.emaBloomMs - 0.4575) < 1e-9, `emaBloom 实测 ${snap.emaBloomMs}`);
    assert.equal(snap.waterSkipped, 1);
    assert.equal(snap.bloomSkipped, 1);
    assert.equal(snap.highMotion, false);
    assert.equal(snap.speed, 0);
    assert.equal(snap.ratio, 1);
    assert.equal(snap.pressure, 0);
    ctrl.recordFrame(0, -1, Number.NaN, Number.POSITIVE_INFINITY);
    assert.ok(Math.abs(snap.emaMainMs - 0.915) < 1e-9, '0/负数/非有限样本不得污染 EMA');
    assert.ok(Math.abs(snap.emaSkyMs - 0.215) < 1e-9);
    assert.ok(Math.abs(snap.emaWaterMs - 1.115) < 1e-9);
    assert.ok(Math.abs(snap.emaBloomMs - 0.4575) < 1e-9);

    // __vbspPredTargetMs：有限正数覆盖目标槽；非法值一律回落默认
    globalThis.__vbspPredTargetMs = 1.0;
    assert.equal(ctrl.targetSlotMs(), 1.0);
    assert.equal(ctrl.evaluateBeforeWater(0.05).skipWaterRt, true, '1.0ms 槽下 0.05+0.9+0.2+1.1 必超');
    for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY, '2.45', null, undefined]) {
      globalThis.__vbspPredTargetMs = bad;
      assert.equal(ctrl.targetSlotMs(), DEFAULT_TARGET_SLOT_MS, `非法覆盖 ${String(bad)} 必须回落默认值`);
    }
    delete globalThis.__vbspPredTargetMs;

    // reset：EMA 回初值、计数清零、全局快照清空，复位后同一帧账本重新可用
    ctrl.reset();
    assert.equal(globalThis.__vbspPredBudget, undefined, 'reset 必须清空全局快照');
    assert.equal(ctrl.skippedWaterFrames, 0);
    assert.equal(ctrl.skippedBloomFrames, 0);
    assert.equal(ctrl.highMotion, false);
    ctrl.beginFrame({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 0, null, -1, null);
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, false, 'reset 后 EMA 应回到初值');
    assert.equal(ctrl.evaluateBeforeBloom(0.1).skipBloom, false);
  } finally {
    delete globalThis.__vbspPredTargetMs;
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 减速停止超过 HIGH_MOTION_HOLD_MS 后退出 highMotion 并恢复', () => {
  const ctrl = new PredictiveBudgetController();
  try {
    // 60Hz 预热到 3900 u/s（每帧 65 HU，远低于传送阈值）
    let x = 0;
    let now = 0;
    ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    for (let i = 0; i < 8; i++) {
      now += PB2_FRAME_60_MS;
      x += 3900 * (PB2_FRAME_60_MS / 1000);
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    }
    assert.ok(ctrl.currentSpeed > 2400, `预热速度应过 2400，实测 ${ctrl.currentSpeed}`);
    assert.equal(ctrl.highMotion, true);

    // 急停（位置不再前进）：速度按 EMA 衰减，滞回窗口只减不增
    let framesToExit = -1;
    const framesTo200ms = Math.round(200 / PB2_FRAME_60_MS);
    for (let f = 1; f <= 40; f++) {
      now += PB2_FRAME_60_MS;
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
      if (f === framesTo200ms) {
        assert.equal(ctrl.highMotion, true, '200ms 时仍应在滞回窗口内');
      }
      if (!ctrl.highMotion && framesToExit < 0) {
        framesToExit = f;
      }
    }
    assert.ok(framesToExit > 0, '停车后必须最终退出高速窗口');
    assert.ok(
      framesToExit * PB2_FRAME_60_MS >= HIGH_MOTION_HOLD_MS - PB2_FRAME_60_MS,
      `退出必须晚于滞回窗口：第 ${framesToExit} 帧（${(framesToExit * PB2_FRAME_60_MS).toFixed(1)}ms）`,
    );
    assert.ok(ctrl.currentSpeed < 10, `停车 40 帧后速度应衰减到 0 附近，实测 ${ctrl.currentSpeed}`);

    // 恢复：低速 + 低耗时不让路、计数不再增长
    const water = ctrl.evaluateBeforeWater(0.1);
    assert.equal(water.skipWaterRt, false);
    assert.equal(water.suppressForce, false);
    assert.equal(ctrl.evaluateBeforeBloom(0.1).skipBloom, false);
    const before = ctrl.skippedWaterFrames;
    ctrl.evaluateBeforeWater(0.1);
    assert.equal(ctrl.skippedWaterFrames, before, '恢复后不得继续累计让路帧');
  } finally {
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 水面降载有 300ms 墙钟滞回，不逐帧抖动', () => {
  const ctrl = new PredictiveBudgetController();
  const realNow = performance.now;
  let fakeNow = 1000;
  try {
    let x = 0;
    let now = 0;
    ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    for (let i = 0; i < 8; i++) {
      now += PB2_FRAME_60_MS;
      x += 3900 * (PB2_FRAME_60_MS / 1000);
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    }
    assert.equal(ctrl.highMotion, true);

    // 只替换 performance.now 来驱动 300ms 墙钟截止，不睡真实时间。
    performance.now = () => fakeNow;
    globalThis.__vbspPredTargetMs = 0.05;
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, true, '超槽帧应进入降载');
    assert.equal(ctrl.waterThrottled, true);

    // 抬高目标槽，阻止预算再次 re-arm，只观察已建立的最小驻留。
    globalThis.__vbspPredTargetMs = 10000;
    fakeNow = 1099;
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, true, '100ms 内仍在驻留窗口');
    fakeNow = 1299;
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, true, '299ms 仍在驻留窗口');
    fakeNow = 1300;
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, false, '满 300ms 必须自动恢复');
    assert.equal(ctrl.waterThrottled, false);
    assert.equal(ctrl.skippedWaterFrames, 3, '只在驻留窗口内的 3 次评估计数');
  } finally {
    performance.now = realNow;
    delete globalThis.__vbspPredTargetMs;
    delete globalThis.__vbspPredBudget;
  }
});

test('predictive-budget: 减速/静止立即清空水面滞回，不留 300ms 尾巴', () => {
  const ctrl = new PredictiveBudgetController();
  const realNow = performance.now;
  let fakeNow = 2000;
  try {
    let x = 0;
    let now = 0;
    ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    for (let i = 0; i < 8; i++) {
      now += PB2_FRAME_60_MS;
      x += 3900 * (PB2_FRAME_60_MS / 1000);
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    }
    performance.now = () => fakeNow;
    globalThis.__vbspPredTargetMs = 0.05;
    assert.equal(ctrl.evaluateBeforeWater(0.1).skipWaterRt, true);
    globalThis.__vbspPredTargetMs = 10000;
    assert.equal(ctrl.waterThrottled, true);

    // 急停 20 帧（333ms，越过 280ms highMotion 滞回），速度 EMA 衰减到 150 以下。
    for (let i = 0; i < 20; i++) {
      now += PB2_FRAME_60_MS;
      ctrl.beginFrame({ x, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, now, null, -1, null);
    }
    assert.ok(ctrl.currentSpeed < 150, `停车后速度应低于预测门限，实测 ${ctrl.currentSpeed}`);
    assert.equal(ctrl.highMotion, false);
    const before = ctrl.skippedWaterFrames;

    fakeNow = 2100; // 仍在首次进入的 300ms 窗口内
    const water = ctrl.evaluateBeforeWater(0.1);
    assert.equal(water.skipWaterRt, false, '静止/慢速必须立即满画质，不得等 300ms 到期');
    assert.equal(ctrl.waterThrottled, false);
    assert.equal(ctrl.skippedWaterFrames, before, '静止清空不得累计让路帧');
  } finally {
    performance.now = realNow;
    delete globalThis.__vbspPredTargetMs;
    delete globalThis.__vbspPredBudget;
  }
});

test('water: 解耦架构契约（复用 refract-underwater + planar-reflect，彻底移除延后/丢弃调度）', () => {
  const src = readFileSync(path.join(root, 'src/renderer-shared/shader/water.ts'), 'utf8');
  assert.match(src, /renderRefraction/);
  assert.match(src, /renderMirrorPlane/);
  assert.doesNotMatch(
    src,
    /refrCadence|mirrorCadence|waterBudgetSaysSkip|predThrottledActive/,
    '不得再引入旧版延后/降频/丢弃调度器',
  );
});

test('render-context: 预测预算 6 个新字段默认 false/0，镜像仍只带原有 3 项', () => {
  const ctx = createRenderFrameContext();
  assert.equal(ctx.predictiveActive, false);
  assert.equal(ctx.predSkipWaterRt, false);
  assert.equal(ctx.predSuppressWaterForce, false);
  assert.equal(ctx.predSkipBloom, false);
  assert.equal(ctx.lastWaterPassMs, 0);
  assert.equal(ctx.lastBloomPassMs, 0);
  // 既有字段的默认值保持不变
  assert.equal(ctx.budgetLevel, 0);
  assert.equal(ctx.lastFrameDtMs, 0);
  assert.equal(ctx.heavyPassUsed, false);
  assert.equal(ctx.waterInject, false);
  assert.equal(ctx.outputGamma22, true);

  const savedDebug = globalThis.__vbspDebug;
  const savedLevel = globalThis.__vbspBudgetLevel;
  const savedDt = globalThis.__vbspLastFrameDtMs;
  const savedForce = globalThis.__vbspWaterForcePass;
  try {
    // 预测字段是单帧瞬态：mirrorFrameContext 只镜像原有 3 项，不新增镜像键
    globalThis.__vbspDebug = undefined;
    ctx.budgetLevel = 1;
    ctx.lastFrameDtMs = 7.5;
    ctx.predictiveActive = true;
    ctx.predSkipWaterRt = true;
    ctx.predSuppressWaterForce = true;
    ctx.predSkipBloom = true;
    ctx.lastWaterPassMs = 1.2;
    ctx.lastBloomPassMs = 0.4;
    mirrorFrameContext(ctx);
    assert.equal(globalThis.__vbspBudgetLevel, 1);
    assert.equal(globalThis.__vbspLastFrameDtMs, 7.5);
    assert.deepEqual(
      globalThis.__vbspDebug,
      { budgetLevel: 1, lastFrameDtMs: 7.5 },
      '镜像不得带任何预测字段',
    );
  } finally {
    if (savedDebug === undefined) delete globalThis.__vbspDebug;
    else globalThis.__vbspDebug = savedDebug;
    if (savedLevel === undefined) delete globalThis.__vbspBudgetLevel;
    else globalThis.__vbspBudgetLevel = savedLevel;
    if (savedDt === undefined) delete globalThis.__vbspLastFrameDtMs;
    else globalThis.__vbspLastFrameDtMs = savedDt;
    if (savedForce === undefined) delete globalThis.__vbspWaterForcePass;
    else globalThis.__vbspWaterForcePass = savedForce;
  }
});

// ── viewer 回放蹲伏视角与极简 Source AABB 幽灵 ──────────────────────────────────
const duckMod = await loadTsBundle('src/replay/duck.ts', 'viewer-duck');
const samplingMod = await loadTsBundle('src/replay/sampling.ts', 'viewer-sampling');
const shavitMod = await loadTsBundle('src/replay/shavit-replay.ts', 'viewer-shavit');
const gokzMod = await loadTsBundle('src/replay/gokz-rec.ts', 'viewer-gokz');
const visualsMod = await loadTsBundle('src/replay/visuals.ts', 'viewer-visuals');

test('viewer duck: flags 驱动地面 0.2s 渐变、顶板卡蹲、空中瞬切且不加 +9', () => {
  const { computeDuckTrack, FL_ONGROUND, FL_DUCKING, IN_DUCK } = duckMod;
  const n = 25;
  const dt = 0.02; // 50 tick/s -> 0.2s = 10 ticks
  const t = new Float64Array(n);
  const pos = new Float32Array(n * 3);
  const flags = new Int32Array(n);
  const buttons = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    t[i] = i * dt;
    if (i < 12) {
      // 地面：前 2 帧站立，第 2..11 帧地面蹲（含第 11 帧松键但顶板仍 FL_DUCKING=1）
      flags[i] = FL_ONGROUND | (i >= 2 ? FL_DUCKING : 0);
      buttons[i] = i >= 2 && i <= 9 ? IN_DUCK : 0;
    } else if (i < 18) {
      // 空中：立即切换，不加 +9 抬升
      flags[i] = i < 15 ? FL_DUCKING : 0;
      buttons[i] = i < 15 ? IN_DUCK : 0;
    } else {
      // 时间跳变（>0.5s）：立即对齐
      t[i] = t[17] + 1.0 + (i - 18) * dt;
      flags[i] = FL_ONGROUND | FL_DUCKING;
    }
  }
  const res = computeDuckTrack({ count: n, t, pos, vel: null, buttons, flags });
  assert.equal(res.ducked[1], 0);
  assert.ok(Math.abs(res.eyeHeight[1] - 64.09) < 1e-3);
  // 地面第 6 帧（第 2..6 帧共 5 步 = 0.1s，完成一半）与第 7 帧（0.12s = 60%）
  assert.equal(res.ducked[6], 1);
  assert.ok(Math.abs(res.eyeHeight[6] - 55.065) < 0.05, `got ${res.eyeHeight[6]}`);
  assert.equal(res.ducked[7], 1);
  assert.ok(Math.abs(res.eyeHeight[7] - 53.26) < 0.05, `got ${res.eyeHeight[7]}`);
  // 地面第 11 帧（FL_DUCKING=1 但 IN_DUCK=0，顶板卡蹲）保持 46.04
  assert.equal(res.ducked[11], 1);
  assert.ok(Math.abs(res.eyeHeight[11] - 46.04) < 1e-3);
  // 空中第 15 帧（松蹲）瞬切回 64.09，且第 12..14 帧不超过 64.09（无 +9）
  assert.equal(res.ducked[12], 1);
  assert.ok(Math.abs(res.eyeHeight[12] - 46.04) < 1e-3);
  assert.equal(res.ducked[15], 0);
  assert.ok(Math.abs(res.eyeHeight[15] - 64.09) < 1e-3);
  // 时间跳变后立即对齐到蹲高
  assert.equal(res.ducked[18], 1);
  assert.ok(Math.abs(res.eyeHeight[18] - 46.04) < 1e-3);
});

test('viewer duck: viewOffsetZ 动态生效，冻结 64.0 时回退 flags', () => {
  const { computeDuckTrack, FL_DUCKING } = duckMod;
  const n = 4;
  const t = new Float64Array([0, 0.015, 0.03, 0.045]);
  const pos = new Float32Array(n * 3);
  const flags = new Int32Array([0, FL_DUCKING, FL_DUCKING, 0]);
  // 情况 A：POV demo 动态 viewOffsetZ（含 NaN 沿用上一有效值）
  const dyn = new Float32Array([64, 52, Number.NaN, 47]);
  const r1 = computeDuckTrack({ count: n, t, pos, vel: null, buttons: null, flags, viewOffsetZ: dyn });
  assert.ok(Math.abs(r1.eyeHeight[1] - 52) < 1e-4);
  assert.ok(Math.abs(r1.eyeHeight[2] - 52) < 1e-4);
  assert.ok(Math.abs(r1.eyeHeight[3] - 47) < 1e-4);
  assert.equal(r1.ducked[1], 1);

  // 情况 B：SourceTV 冻结在 64.0 -> 回退到 flags
  const frozen = new Float32Array([64, 64, 64, 64]);
  const r2 = computeDuckTrack({ count: n, t, pos, vel: null, buttons: null, flags, viewOffsetZ: frozen });
  assert.equal(r2.ducked[1], 1);
  assert.ok(Math.abs(r2.eyeHeight[1] - 46.04) < 1e-3);
});

test('viewer duck: .rec 按键与竖直速度异常追踪空中收脚/贴坡保持/放脚', () => {
  const { computeDuckTrack, IN_DUCK } = duckMod;
  const n = 7;
  const dt = 0.015;
  const t = new Float64Array(n);
  const pos = new Float32Array(n * 3);
  const vel = new Float32Array(n * 3);
  const buttons = new Int32Array(n);
  // 空中连续下降（vy = -200 HU/s -> 每帧 dy = -3.0）
  for (let i = 0; i < n; i++) {
    t[i] = i * dt;
    vel[i * 3 + 1] = -200;
  }
  pos[1] = 100;
  pos[4] = 97;
  // i=2：刚按 IN_DUCK，下一帧 i=3 才有 +8.5 HU 抬升（deferAirDuck=true）
  buttons[2] = IN_DUCK;
  pos[7] = 94;
  // i=3：FinishDuck 抬升 +8.5（dy = -3 + 8.5 = +5.5）
  buttons[3] = IN_DUCK;
  pos[10] = 99.5;
  // i=4：松开 IN_DUCK 但未放脚，仍保持 airDucked=1
  buttons[4] = 0;
  pos[13] = 96.5;
  // i=5：未出现 -8.5 降落，继续保持 airDucked=1
  pos[16] = 93.5;
  // i=6：FinishUnDuck 放脚 -8.5（dy = -3 - 8.5 = -11.5）
  pos[19] = 82.0;

  const res = computeDuckTrack({ count: n, t, pos, vel, buttons, flags: null });
  assert.equal(res.ducked[2], 0, '按蹲当帧若下帧才收脚，本帧延迟置位');
  assert.equal(res.ducked[3], 1, '收脚当帧置 ducked=1');
  assert.equal(res.ducked[4], 1, '松键未放脚保持 ducked=1');
  assert.equal(res.ducked[5], 1, '贴坡未放脚继续保持 ducked=1');
  assert.equal(res.ducked[6], 0, '放脚 -8.5 HU 后恢复站立');
  assert.equal(res.profile.duckHeight, 55, '实测 +8.5 HU 跃变应自动标定为 CS:S 档');
  assert.ok(Math.abs(res.eyeHeight[3] - 47) < 1e-3);
  assert.ok(Math.abs(res.eyeHeight[6] - 64) < 1e-3);
});

test('viewer duck: 本地真实 .replay 与 .rec 夹具校验（自动标定 CS:S 档，缺夹具时跳过）', () => {
  const replayPath = path.join(root, 'test', 'replay', 'surf_null_4.replay');
  if (existsSync(replayPath)) {
    const buf = readFileSync(replayPath);
    const parsed = shavitMod.parseShavitReplay(buf);
    const { clip } = shavitMod.clipFromShavitReplay('surf_null_4', parsed, {
      version: 2,
      name: 'default',
      axesMode: 'shavit',
      yawMode: 'shavit',
    });
    assert.ok(clip.ducked && clip.onGround && clip.eyeHeight && clip.duckProfile);
    assert.equal(clip.duckProfile.duckHeight, 55);
    assert.ok(Math.abs(clip.duckProfile.airBottomLift - 8.5) < 0.25, `airBottomLift=${clip.duckProfile.airBottomLift}`);
    assert.ok(Math.abs(clip.duckProfile.airTopDrop - 8.5) < 0.25, `airTopDrop=${clip.duckProfile.airTopDrop}`);
    let minEye = Infinity;
    let maxEye = -Infinity;
    let flButNoBtn = 0;
    for (let i = 0; i < clip.count; i++) {
      const flD = (parsed.flags[i] & 2) !== 0 ? 1 : 0;
      assert.equal(clip.ducked[i], flD, `frame ${i} ducked mismatch`);
      if (flD === 1 && (parsed.buttons[i] & 4) === 0) flButNoBtn++;
      if (clip.eyeHeight[i] < minEye) minEye = clip.eyeHeight[i];
      if (clip.eyeHeight[i] > maxEye) maxEye = clip.eyeHeight[i];
    }
    assert.ok(flButNoBtn > 0, '夹具应包含松键后仍处于 FL_DUCKING 的帧');
    assert.ok(Math.abs(minEye - 47) < 1e-3, `minEye=${minEye}`);
    assert.ok(Math.abs(maxEye - 64) < 1e-3, `maxEye=${maxEye}`);
  }

  const recPath = path.join(root, 'test', 'replay', 'replay_css_4060_0_712551_1791246599.rec');
  if (existsSync(recPath)) {
    const buf = readFileSync(recPath);
    const parsed = gokzMod.parseGokzRec(buf);
    const { clip } = gokzMod.clipFromGokzRec('rec_test', parsed, {
      version: 2,
      name: 'default',
      axesMode: 'shavit',
      yawMode: 'shavit',
    });
    assert.ok(clip.ducked && clip.onGround && clip.eyeHeight && clip.duckProfile);
    assert.equal(clip.duckProfile.duckHeight, 55);
    assert.ok(Math.abs(clip.duckProfile.airBottomLift - 8.5) < 0.25, `airBottomLift=${clip.duckProfile.airBottomLift}`);
    assert.ok(Math.abs(clip.duckProfile.airTopDrop - 8.5) < 0.25, `airTopDrop=${clip.duckProfile.airTopDrop}`);
    assert.equal(clip.ducked[447], 1, '.rec 第 447 帧空中收脚应为 ducked=1');
    assert.ok(Math.abs(clip.eyeHeight[447] - 47) < 1e-3);
    assert.equal(clip.ducked[500], 1, '.rec 第 500 帧松键贴坡仍保持 ducked=1');
    assert.equal(clip.ducked[809], 0, '.rec 第 809 帧放脚后应恢复 ducked=0');
    assert.ok(Math.abs(clip.eyeHeight[809] - 64) < 1e-3);
    // 书签起止：起点 tick 125（离开起点区）、终点 tick 2754（进入终点区），终点后的结束后帧不保留
    assert.equal(parsed.meta.preFrames, 125, '.rec 起跑前帧数 = 起点事件 tick');
    assert.equal(parsed.meta.frameCount, 2630, '.rec 正式跑帧数 = 终点 − 起点 + 1');
    assert.equal(parsed.meta.postFrames, 0, '.rec 终点后的帧已丢弃');
    assert.equal(parsed.count, 2755, '.rec 保留 0..终点帧');
    assert.equal(parsed.meta.totalFrames, 2755);
    assert.equal(parsed.events.length, 5, '.rec 五个合法书签事件');
    assert.ok(Math.abs(parsed.meta.time - (2629 * 3) / 200) < 1e-9, '由书签起止推导成绩');
    assert.ok(Math.abs(parsed.t[125]) < 1e-9, '起跑帧主时钟为 0');
    assert.ok(Math.abs(parsed.t[0] + (125 * 3) / 200) < 1e-9, 'prerun 主时钟为负');
    assert.ok(Math.abs(parsed.t[2754] - (2629 * 3) / 200) < 1e-9, '终点帧主时钟等于成绩');
    assert.equal(clip.count, 2755);
    assert.ok(Math.abs(clip.duration - (2629 * 3) / 200) < 1e-6);
    assert.equal(clip.meta.frameCount, 2630);
  }
});

test('viewer gokz .rec: 起止事件优先规则、无事件传送垃圾剔除与非法区间报错', () => {
  const makeRec = ({ totalFrames, bookmarks, frames }) => {
    const headerBytes = 24;
    const tickCells = 10;
    const tickBytes = tickCells * 4;
    const framesStart = headerBytes + bookmarks.length * 524;
    const dv = new DataView(new ArrayBuffer(framesStart + totalFrames * tickBytes));
    dv.setInt32(0, 3, true);
    dv.setInt32(8, totalFrames, true);
    dv.setInt32(12, bookmarks.length, true);
    dv.setInt32(16, tickCells, true);
    dv.setInt32(20, 0, true);
    bookmarks.forEach(([frame, type, index], i) => {
      const o = headerBytes + i * 524;
      dv.setInt32(o, frame, true);
      dv.setInt32(o + 4, type, true);
      dv.setInt32(o + 8, index, true);
    });
    for (let i = 0; i < totalFrames; i++) {
      const o = framesStart + i * tickBytes;
      const x = frames[i] ?? i;
      dv.setInt32(o, 0, true);
      dv.setFloat32(o + 4, x, true);
      dv.setFloat32(o + 8, 0, true);
      dv.setFloat32(o + 12, 0, true);
    }
    return dv.buffer;
  };

  // 起点 = 离开起点区 index 1；终点 = 进入终点区 index 99（优先于其它 index），终点后帧丢弃
  const timed = gokzMod.parseGokzRec(
    makeRec({
      totalFrames: 12,
      bookmarks: [
        [0, 2, 1],
        [2, 3, 1],
        [7, 2, 5],
        [8, 2, 99],
      ],
      frames: Array.from({ length: 12 }, (_, i) => i * 10),
    }),
    { tickrate: 100 },
  );
  assert.equal(timed.meta.preFrames, 2);
  assert.equal(timed.meta.frameCount, 7, '2..8 共 7 帧');
  assert.equal(timed.meta.postFrames, 0);
  assert.equal(timed.count, 9, '终点 8 之后帧丢弃');
  assert.equal(timed.meta.time, 0.06);
  assert.ok(Math.abs(timed.t[2]) < 1e-12);
  assert.ok(Math.abs(timed.t[8] - 0.06) < 1e-12);

  // 没有 type3 起点事件时用 bookmark0 帧号；没有终点事件时从末帧向前剔除传送垃圾帧
  const fallback = gokzMod.parseGokzRec(
    makeRec({
      totalFrames: 7,
      bookmarks: [[2, 2, 1]],
      frames: [0, 10, 20, 30, 40, 50, 5050],
    }),
    { tickrate: 100 },
  );
  assert.equal(fallback.meta.preFrames, 2, '无起跑事件时以 bookmark0 帧号为起点');
  assert.equal(fallback.count, 6, '末帧 5050 传送垃圾剔除');
  assert.equal(fallback.meta.frameCount, 4, '2..5 共 4 帧');
  assert.equal(fallback.meta.postFrames, 0);
  assert.equal(fallback.meta.time, 0.03);

  assert.throws(
    () =>
      gokzMod.parseGokzRec(
        makeRec({ totalFrames: 8, bookmarks: [[0, 2, 1], [5, 3, 1], [3, 2, 99]], frames: Array.from({ length: 8 }, (_, i) => i * 10) }),
        { tickrate: 100 },
      ),
    /起止帧无效/,
  );
});

test('viewer duck: 合成 CS:GO 对称蹲 (+9 HU) 与纯收脚 (+18 HU) 标定分流', () => {
  const { computeDuckTrack, FL_DUCKING } = duckMod;
  const mkAirClip = (lift) => {
    const n = 6;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const flags = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = i * 0.015625;
      let y = 100 - i * 4;
      if (i >= 3) {
        flags[i] = FL_DUCKING;
        y += lift;
      }
      pos[i * 3 + 1] = y;
    }
    return computeDuckTrack({ count: n, t, pos, vel: null, buttons: null, flags });
  };
  const sym = mkAirClip(9);
  assert.equal(sym.profile.duckHeight, 54);
  assert.ok(Math.abs(sym.profile.airBottomLift - 9) < 1e-3);
  assert.ok(Math.abs(sym.profile.airTopDrop - 9) < 1e-3);

  const fullTuck = mkAirClip(18);
  assert.equal(fullTuck.profile.duckHeight, 54);
  assert.ok(Math.abs(fullTuck.profile.airBottomLift - 18) < 1e-3);
  assert.ok(Math.abs(fullTuck.profile.airTopDrop) < 1e-3);
});

test('viewer sampling: sampleClip 正确插值 eyeHeight、计算站立身高延伸轴并保持之和=72', () => {
  const { sampleClip } = samplingMod;
  const clip = {
    id: 'c1',
    name: 'c1',
    count: 2,
    t: new Float64Array([0, 1]),
    pos: new Float32Array([0, 0, 0, 10, 0, 0]),
    ang: new Float32Array([0, 0, 0, 0, 0, 0]),
    vel: null,
    duration: 1,
    bbox: { min: [0, 0, 0], max: [10, 0, 0] },
    maxSpeed: 0,
    resolvedPath: '.replay',
    rule: { version: 2, name: 'default', axesMode: 'shavit', yawMode: 'shavit' },
    buttons: null,
    ducked: new Uint8Array([1, 0]),
    onGround: new Uint8Array([0, 1]),
    eyeHeight: new Float32Array([46.04, 64.09]),
    duckProfile: { standHeight: 72, duckHeight: 54, eyeStand: 64.09, eyeDuck: 46.04, airBottomLift: 18, airTopDrop: 0 },
    meta: null,
  };
  const mid = sampleClip(clip, 0.5);
  assert.ok(mid);
  assert.ok(Math.abs(mid.eyeHeight - 55.065) < 1e-3);
  assert.equal(mid.ducked, true);
  assert.equal(mid.hullHeight, 54);
  assert.equal(mid.standTopExt, 0);
  assert.equal(mid.standBottomExt, 18);
  assert.equal(mid.standBottomExt + mid.hullHeight + mid.standTopExt, 72);

  // 地面蹲：全部 18 HU 差值都在顶面
  const gndClip = { ...clip, onGround: new Uint8Array([1, 1]) };
  const gnd = sampleClip(gndClip, 0);
  assert.ok(gnd);
  assert.equal(gnd.standTopExt, 18);
  assert.equal(gnd.standBottomExt, 0);
  assert.equal(gnd.standBottomExt + gnd.hullHeight + gnd.standTopExt, 72);

  const fallback = sampleClip({ ...clip, ducked: null, onGround: null, eyeHeight: null, duckProfile: null }, 0.5);
  assert.ok(fallback);
  assert.ok(Math.abs(fallback.eyeHeight - 64.09) < 1e-3);
  assert.equal(fallback.ducked, false);
  assert.equal(fallback.hullHeight, 72);
  assert.equal(fallback.standTopExt, 0);
  assert.equal(fallback.standBottomExt, 0);
});

test('viewer visuals: 极简 Source AABB 幽灵尺寸 32×32、不随偏航旋转、蹲姿红线延伸站立身高', () => {
  const { buildGhost, ReplayVisuals } = visualsMod;
  const rig = buildGhost(0xe6c35c);
  let lineLoops = 0;
  rig.root.traverse((obj) => {
    if (obj instanceof THREE.LineLoop) {
      lineLoops++;
      const attr = obj.geometry.getAttribute('position');
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let i = 0; i < attr.count; i++) {
        minX = Math.min(minX, attr.getX(i));
        maxX = Math.max(maxX, attr.getX(i));
        minZ = Math.min(minZ, attr.getZ(i));
        maxZ = Math.max(maxZ, attr.getZ(i));
      }
      assert.equal(minX, -16);
      assert.equal(maxX, 16);
      assert.equal(minZ, -16);
      assert.equal(maxZ, 16);
    }
  });
  assert.equal(lineLoops, 2, '应包含底面与顶面两个方形轮廓');

  const added = [];
  const fakeScene = { add: (o) => added.push(o), remove: () => {} };
  const vis = new ReplayVisuals(fakeScene);
  const clip = {
    id: 'c2',
    name: 'c2',
    count: 1,
    t: new Float64Array([0]),
    pos: new Float32Array([100, 200, 300]),
    ang: new Float32Array([90, -15, 10]),
    vel: null,
    duration: 0,
    bbox: { min: [100, 200, 300], max: [100, 200, 300] },
    maxSpeed: 0,
    resolvedPath: '.replay',
    rule: { version: 2, name: 'default', axesMode: 'shavit', yawMode: 'shavit' },
    buttons: null,
    ducked: new Uint8Array([0]),
    onGround: new Uint8Array([1]),
    eyeHeight: new Float32Array([64.09]),
    duckProfile: null,
    meta: null,
  };
  const track = { id: 'track-1', name: 't1', clip, color: 0xe6c35c, visible: true, offset: 0 };
  vis.setTracks([track]);
  const ghostRoot = added[2];
  const topPlate = ghostRoot.children[1];
  const spine = ghostRoot.children[2];
  const viewDir = ghostRoot.children[3];
  const topExt = ghostRoot.children[4];
  const bottomExt = ghostRoot.children[5];

  // 1. 站立：上下红线均隐藏
  vis.update(
    [{ track, sample: { pos: [100, 200, 300], ang: [90, -15, 10], vel: null, index: 0, eyeHeight: 64.09, ducked: false, hullHeight: 72, standTopExt: 0, standBottomExt: 0 } }],
    'third',
    null,
  );
  assert.equal(ghostRoot.visible, true);
  assert.equal(ghostRoot.rotation.x, 0);
  assert.equal(ghostRoot.rotation.y, 0);
  assert.equal(ghostRoot.rotation.z, 0);
  assert.equal(topPlate.position.y, 72);
  assert.equal(spine.scale.y, 72);
  assert.equal(topExt.visible, false);
  assert.equal(bottomExt.visible, false);
  assert.ok(Math.abs(viewDir.position.y - 64.09) < 1e-3);
  assert.ok(Math.abs(viewDir.rotation.y - (90 * Math.PI) / 180) < 1e-5);
  assert.ok(Math.abs(viewDir.rotation.x - (-15 * Math.PI) / 180) < 1e-5);

  // 2. 地面蹲（54 HU + 上方 18 HU 红线，下方隐藏）
  vis.update(
    [{ track, sample: { pos: [100, 200, 300], ang: [45, 20, 0], vel: null, index: 0, eyeHeight: 46.04, ducked: true, hullHeight: 54, standTopExt: 18, standBottomExt: 0 } }],
    'third',
    null,
  );
  assert.equal(topPlate.position.y, 54);
  assert.equal(spine.scale.y, 54);
  assert.equal(topExt.visible, true);
  assert.equal(topExt.position.y, 54);
  assert.equal(topExt.scale.y, 18);
  assert.equal(bottomExt.visible, false);

  // 3. CS:S 空中蹲（55 HU + 上 8.5 + 下 8.5 红线）
  vis.update(
    [{ track, sample: { pos: [100, 200, 300], ang: [45, 20, 0], vel: null, index: 0, eyeHeight: 47, ducked: true, hullHeight: 55, standTopExt: 8.5, standBottomExt: 8.5 } }],
    'third',
    null,
  );
  assert.equal(topPlate.position.y, 55);
  assert.equal(spine.scale.y, 55);
  assert.equal(topExt.visible, true);
  assert.equal(topExt.position.y, 55);
  assert.equal(topExt.scale.y, 8.5);
  assert.equal(bottomExt.visible, true);
  assert.equal(bottomExt.scale.y, 8.5);

  // 4. CS:GO 头不动纯收脚（54 HU + 上隐藏 + 下 18 HU 红线）
  vis.update(
    [{ track, sample: { pos: [100, 200, 300], ang: [45, 20, 0], vel: null, index: 0, eyeHeight: 46.04, ducked: true, hullHeight: 54, standTopExt: 0, standBottomExt: 18 } }],
    'third',
    null,
  );
  assert.equal(topExt.visible, false);
  assert.equal(bottomExt.visible, true);
  assert.equal(bottomExt.scale.y, 18);
});

const playerHullGhostMod = await loadTsBundle('src/renderer-shared/scene/player-hull-ghost.ts', 'player-hull-ghost');
const pathRecorderMod = await loadTsBundle('src/debug-tools/path-recorder.ts', 'debug-path-recorder');

test('shared player-hull-ghost & debug PathRecorder: CS:S 状态模型、红线延伸与跳变截断', () => {
  const { computeCssHullState, buildPlayerHullGhost, updatePlayerHullGhost } = playerHullGhostMod;

  const stand = computeCssHullState({ ducked: false, onGround: true, standHeight: 72, duckHeight: 55 });
  assert.deepEqual(stand, { hullHeight: 72, standTopExt: 0, standBottomExt: 0, eyeHeight: 64 });

  const gndDuck = computeCssHullState({ ducked: true, onGround: true, standHeight: 72, duckHeight: 55 });
  assert.deepEqual(gndDuck, { hullHeight: 55, standTopExt: 17, standBottomExt: 0, eyeHeight: 47 });

  const airDuck = computeCssHullState({ ducked: true, onGround: false, standHeight: 72, duckHeight: 55 });
  assert.deepEqual(airDuck, { hullHeight: 55, standTopExt: 8.5, standBottomExt: 8.5, eyeHeight: 47 });

  const rig = buildPlayerHullGhost(0x22d3ee);
  updatePlayerHullGhost(rig, {
    pos: [10, 20, 30],
    yawDeg: 90,
    pitchDeg: -10,
    halfWidth: 24,
    ...airDuck,
  });
  assert.equal(rig.bottomPlate.scale.x, 1.5);
  assert.equal(rig.topPlate.scale.z, 1.5);
  assert.equal(rig.topPlate.position.y, 55);
  assert.equal(rig.topExt.visible, true);
  assert.equal(rig.topExt.scale.y, 8.5);
  assert.equal(rig.bottomExt.visible, true);
  assert.equal(rig.bottomExt.scale.y, 8.5);
  assert.equal(rig.root.matrixWorld.elements[12], 10);
  assert.equal(rig.root.matrixWorld.elements[13], 20);
  assert.equal(rig.root.matrixWorld.elements[14], 30);

  const { PathRecorder } = pathRecorderMod;
  const rec = new PathRecorder();
  rec.setHull(16, 72, 55);
  rec.start();
  // t=0: 地面站立; t=100: 空中蹲; t=200: 传送跳变(>100 HU)
  rec.addRender(0, 0, 0, 0, { g: 1, k: 0, yaw: 0, pitch: 0, eye: 64, duck: 0 });
  rec.addRender(100, 10, 58.5, 0, { g: 0, k: 32, yaw: 90, pitch: -15, eye: 47, duck: 1 });
  rec.addRender(200, 500, 100, 0, { g: 0, k: 0, yaw: 180, pitch: 0, eye: 64, duck: 0 });
  rec.addTick(1, 0, 0, 0, 0, undefined, { g: 1, yaw: 0, pitch: 0, eye: 64 });
  rec.addTick(2, 100, 10, 58.5, 0, undefined, { g: 0, yaw: 90, pitch: -15, eye: 47 });

  // 录制中若开启 hideWhileRecording，两个模型应自动隐藏
  const hidden = rec.updateGhostsAt(100, { hideWhileRecording: true });
  assert.equal(hidden.render, null);
  assert.equal(hidden.tick, null);

  rec.stop();
  const shown = rec.updateGhostsAt(100, { hideWhileRecording: true });
  assert.ok(shown.render && shown.tick);
  assert.equal(shown.render.ducked, true);
  assert.equal(shown.render.standTopExt, 8.5);
  assert.equal(shown.render.standBottomExt, 8.5);
  assert.equal(shown.tick.ducked, true);
  assert.equal(shown.tick.standTopExt, 8.5);
  assert.equal(shown.tick.standBottomExt, 8.5);

  // 跳变段 t=140 应吸附到端点(t=100)而不插值到传送中点
  const jumpSnap = rec.samplePoseAt('render', 140);
  assert.ok(jumpSnap);
  assert.equal(jumpSnap.pos[0], 10);

  // depthTest=false 透视选项应穿透到所有子材质，默认保持 true
  const xrayRig = buildPlayerHullGhost(0x22d3ee, { depthTest: false });
  xrayRig.root.traverse((c) => {
    if (c.material) assert.equal(c.material.depthTest, false);
  });
  rig.root.traverse((c) => {
    if (c.material) assert.equal(c.material.depthTest, true);
  });

  // 延后结算偏差梳：addTick 先于 addRender 落点且坐标一致时，偏差应为 0（无 1-tick 假滞后）
  const rec2 = new PathRecorder();
  rec2.setHull(16, 72, 55);
  assert.equal(rec2.group.children[3].visible, false, 'deviBuf 默认应隐藏以匹配未勾选复选框');
  rec2.setDotsVisible(false);
  rec2.setTickVisible(false);
  rec2.setTickVisible(true);
  assert.equal(rec2.group.children[2].visible, false, 'setTickVisible(true) 不得覆盖用户关闭的 tickDots');
  rec2.start();
  rec2.addTick(1, 100, 10, 20, 30, undefined, { g: 1, yaw: 0, pitch: 0, eye: 64, duck: 0 });
  rec2.addRender(100, 10, 20, 30, { g: 1, k: 0, yaw: 0, pitch: 0, eye: 64, duck: 0 });
  rec2.stop();
  assert.equal(rec2.deviStats().n, 1);
  assert.equal(rec2.deviStats().max, 0);
  const dual = rec2.updateGhostsAt(100);
  assert.ok(dual.render && dual.tick);
  assert.ok(rec2.group.children[4].children[0].scale.x > rec2.group.children[5].children[0].scale.x, '重合时 renderGhost 应略宽于 tickGhost');

  // 垂距需等 ±250ms 窗口覆盖且跳过传送跳变，避免 1-tick 滞后假偏差与传送尖峰
  const rec3 = new PathRecorder();
  rec3.start();
  rec3.addTick(1, 0, 0, 0, 0);
  rec3.addRender(15, 0, 0, 0);
  rec3.addTick(2, 100, 100, 0, 0);
  rec3.addRender(115, 100, 0, 0);
  rec3.addTick(3, 200, 100, 500, 0); // 传送跳变 (> 100 HU)
  rec3.addRender(215, 100, 500, 0);
  rec3.stop();
  assert.ok(rec3.deviStats().perp.max < 1e-6, '线性同轨且含传送时垂距应为 0');
  assert.ok(rec3.deviStats().max < 20, '传送跳变不应污染偏差梳最大值');

  assert.equal(rec3.nodeCount('tick'), 3);
  assert.equal(rec3.nodeCount('render'), 3);
  assert.equal(rec3.nodeIndexAt('tick', 50), 0);
  assert.equal(rec3.nodeIndexAt('tick', 100), 1);
  assert.equal(rec3.nodeTimeAt('tick', 2), 200);
  assert.equal(rec3.stepTimeFrom('tick', 50, 1), 100);
  assert.equal(rec3.stepTimeFrom('tick', 100, 1), 200);
  assert.equal(rec3.stepTimeFrom('tick', 100, -1), 0);
  assert.equal(rec3.stepTimeFrom('tick', 0, -1), 0);
  assert.equal(rec3.stepTimeFrom('render', 15, 1), 115);
});

test('PvsManager: 扁平 BSP 树查询与坏索引/固体 leaf 防护', () => {
  const pvsJson = JSON.stringify({
    clusterCount: 2,
    bytesPerRow: 1,
    pvsBitsBase64: Buffer.from([0b11, 0b11]).toString('base64'),
    faceClusters: [],
    nodes: [
      { normal: [1, 0, 0], dist: 0, children: [-1, -2] },
    ],
    leaves: [
      { cluster: 1, area: 0, mins: [0, 0, 0], maxs: [10, 10, 10] },
      { cluster: -1, area: 0, mins: [-10, 0, 0], maxs: [0, 10, 10] },
    ],
  });
  const mgr = new PvsManager(pvsJson);
  const flat = mgr.getFlatBspTree();
  assert.ok(flat);
  assert.equal(flat.nodePlanes.length, 4);
  assert.equal(flat.nodeChildren.length, 2);
  assert.equal(flat.leafClusters.length, 2);
  assert.equal(mgr.getClusterAt({ x: 5, y: 0, z: 0 }), 1);
  assert.equal(mgr.getClusterAt({ x: -5, y: 0, z: 0 }), -1);

  const cyclicJson = JSON.stringify({
    clusterCount: 1,
    bytesPerRow: 1,
    pvsBitsBase64: Buffer.from([1]).toString('base64'),
    faceClusters: [],
    nodes: [{ normal: [1, 0, 0], dist: 0, children: [0, 0] }],
    leaves: [{ cluster: 0, area: 0, mins: [0, 0, 0], maxs: [1, 1, 1] }],
  });
  const cyc = new PvsManager(cyclicJson);
  assert.equal(cyc.getClusterAt({ x: 1, y: 0, z: 0 }), -1);
});

test('mergeRigidPivotByMaterial: 动态实体组内不透明合批保留身份且不碰透明面', () => {
  const group = new THREE.Group();
  const opaqueMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const transMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5 });

  const makeTri = (x0) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([x0, 0, 0, x0 + 1, 0, 0, x0, 1, 0], 3));
    return g;
  };

  const m1 = new THREE.Mesh(makeTri(0), opaqueMat);
  m1.userData.vbspDynamicEntity = 42;
  m1.userData.vbspDynamicEntityPivot = [1, 2, 3];
  const m2 = new THREE.Mesh(makeTri(10), opaqueMat);
  m2.userData.vbspDynamicEntity = 42;
  m2.userData.vbspDynamicEntityPivot = [1, 2, 3];
  const m3 = new THREE.Mesh(makeTri(20), transMat);
  m3.userData.vbspDynamicEntity = 42;

  group.add(m1, m2, m3);
  const stats = mergeRigidPivotByMaterial(group, {
    opaqueOnly: true,
    preserveDynamicEntity: true,
    batchPrefix: 'dynBatch',
  });
  assert.equal(stats.removedMeshes, 2);
  assert.equal(stats.mergedMeshes, 1);
  assert.equal(group.children.length, 2);
  const batched = group.children.find((c) => c.name.startsWith('dynBatch:'));
  assert.ok(batched);
  assert.equal(batched.userData.vbspDynamicEntity, 42);
  assert.deepEqual(batched.userData.vbspDynamicEntityPivot, [1, 2, 3]);
  assert.ok(group.children.includes(m3));
});

test('render-sab: SharedArrayBuffer 位姿与遥测 seqlock 往返', async () => {
  const {
    RENDER_SAB_BYTES,
    createRenderSabViews,
    writeRenderPose,
    readRenderPose,
    writeRenderTelemetry,
    readRenderTelemetry,
    isRenderWorkerBusy,
    requestRenderFrame,
    ackRenderFrame,
    resetRenderFrameSync,
    RENDER_FLAG_PRED_READY,
    RENDER_FLAG_RUNNING,
    RENDER_FLAG_HIDDEN,
    RENDER_FLAG_LOW_REFRESH,
  } = await loadTsBundle('src/renderer-shared/render/render-sab.ts', 'render-sab');
  assert.equal(RENDER_FLAG_LOW_REFRESH, 8);
  assert.equal(
    (RENDER_FLAG_LOW_REFRESH & (RENDER_FLAG_PRED_READY | RENDER_FLAG_RUNNING | RENDER_FLAG_HIDDEN)),
    0,
  );
  const sab = new SharedArrayBuffer(RENDER_SAB_BYTES);
  const views = createRenderSabViews(sab);
  writeRenderPose(views, 10, 20, 30, 1.5, -0.25, 73.74, 8, 18, 28, 0.005, 1 / 66, 12345.5, 3);
  const pose = {
    x: 0, y: 0, z: 0, yawRad: 0, pitchRad: 0, fovDeg: 0,
    prevX: 0, prevY: 0, prevZ: 0, physAccSec: 0, physStepSec: 0, writtenAbsMs: 0, flags: 0,
  };
  assert.equal(readRenderPose(views, pose), true);
  assert.equal(pose.x, 10);
  assert.equal(pose.y, 20);
  assert.equal(pose.z, 30);
  assert.equal(pose.yawRad, 1.5);
  assert.equal(pose.pitchRad, -0.25);
  assert.equal(pose.fovDeg, 73.74);
  assert.equal(pose.prevX, 8);
  assert.equal(pose.physAccSec, 0.005);
  assert.equal(pose.writtenAbsMs, 12345.5);
  assert.equal(pose.flags, 3);

  writeRenderTelemetry(views, 120, 4.5, 220.5, 821, 1434, 10, 4, 7, 300000);
  const tel = {
    frameCount: 0, lastFrameMs: 0, emaFps: 0, drawnChunks: 0, totalChunks: 0,
    pvsHidden: 0, pvsClusters: 0, nearPlane: 0, farPlane: 0,
  };
  assert.equal(readRenderTelemetry(views, tel), true);
  assert.equal(tel.frameCount, 120);
  assert.equal(tel.lastFrameMs, 4.5);

  resetRenderFrameSync(views);
  assert.equal(isRenderWorkerBusy(views), false);
  const seq1 = requestRenderFrame(views);
  assert.equal(seq1, 1);
  assert.equal(isRenderWorkerBusy(views), true);
  ackRenderFrame(views, seq1);
  assert.equal(isRenderWorkerBusy(views), false);
  assert.equal(tel.emaFps, 220.5);
  assert.equal(tel.drawnChunks, 821);
  assert.equal(tel.totalChunks, 1434);
  assert.equal(tel.pvsHidden, 10);
  assert.equal(tel.pvsClusters, 4);
  assert.equal(tel.nearPlane, 7);
  assert.equal(tel.farPlane, 300000);
});

test('frame-pacer: 320 → 60 → 320 Hz 切屏重估周期，连续卡顿不误判', async () => {
  const { FramePacer } = await loadTsBundle('src/renderer-shared/render/frame-pacer.ts', 'frame-pacer-switch');
  const pacer = new FramePacer({ renderMode: 'main' });
  let now = 1;
  const frame = (dt) => {
    now += dt;
    return pacer.beginRaf(now, now).isLowRefresh;
  };
  for (let i = 0; i < 32; i++) frame(1000 / 320);
  for (const dt of [16, 80, 180, 166, 166, 166, 12, 22, 15, 16, 600, 17, 16, 3.125]) {
    assert.equal(frame(dt), false, '不稳定间隔不应触发切屏');
  }
  frame(16.6);
  frame(16.8);
  assert.equal(frame(16.7), true);
  for (const dt of [3.125, 6.25, 3.125]) frame(dt);
  assert.equal(pacer.isLowRefresh, false);
});

test('frame-pacer: 按实际唤醒差回溯，长停顿与恢复首帧不污染相位和间隔', async () => {
  const { FramePacer } = await loadTsBundle('src/renderer-shared/render/frame-pacer.ts', 'frame-pacer');
  const pacer = new FramePacer({ renderMode: 'main' });
  assert.equal(pacer.beginRaf(100, 103, 1 / 66).overshootSec, 0.003);
  assert.equal(pacer.beginRaf(117, 145, 1 / 66).overshootSec, 1.5 / 66);
  assert.equal(pacer.beginRaf(134, 194, 1 / 66).overshootSec, 0);
  pacer.resetTiming();
  assert.equal(pacer.beginRaf(500, 499, 1 / 66).overshootSec, 0);
  assert.equal(pacer.snapshot().rafDt.max, 17);
});

// ── 输入层 / 窗口关闭 / DPR：纯逻辑边界 ─────────────────────────────────────────

// 输入层：Pointer Lock 首事件丢弃、CLAMP 削平、灵敏度二次钳制、raw/mousemove 锁存。
const { MouseBuffer } = await loadTsBundle('src/ts-shared/input/mouse-buffer.ts', 'input-mouse-buffer');
const {
  INPUT_CLAMP,
  M_YAW,
  layerMouseDelta,
  qeEquivalentDx,
  bindAdaptiveMouseDelta,
} = await loadTsBundle('src/ts-shared/input/input-layer.ts', 'input-layer');
const { createMapLoader, shouldConfirmClose, DPR_CHECK_EVERY_DEFAULT, createDprWatcher } = await loadTsBundle('src/ts-shared/dom/browser-lifecycle.ts', 'browser-lifecycle');

test('连续换图串行执行，只保留最后一次选择，失败后按场景状态重载', async () => {
  const calls = [];
  const errors = [];
  let finish;
  let retained = true;
  const loader = createMapLoader({
    load: async file => {
      calls.push(file.name);
      if (file.name === 'a') await new Promise(resolve => { finish = resolve; });
      if (file.name === 'bad') throw new Error('bad');
    },
    onError: e => errors.push(e.message),
    onNoMap: () => calls.push('empty'),
    hasPreviousScene: () => retained,
    delayMs: 0,
  });
  const first = loader.open({ name: 'a' });
  const skipped = loader.open({ name: 'b' });
  const last = loader.open({ name: 'c' });
  assert.equal(await skipped, false);
  assert.deepEqual(calls, ['a']);
  finish();
  assert.deepEqual(await Promise.all([first, last]), [true, true]);
  loader.scheduleReload();
  assert.equal(await loader.open({ name: 'bad' }), false);
  assert.equal(loader.file.name, 'c');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(calls, ['a', 'c', 'bad']);
  loader.scheduleReload();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(calls, ['a', 'c', 'bad', 'c']);
  retained = false;
  await loader.open({ name: 'bad' });
  assert.equal(loader.file, null);
  assert.deepEqual(errors, ['bad', 'bad']);
});


test('mouse-buffer: 未锁定不产出、锁定首事件丢弃、超限削平保留符号', () => {
  const buffer = new MouseBuffer();
  assert.equal(buffer.process(10, 20), null, '未锁定时不产出增量');
  buffer.onLockChange(true);
  assert.equal(buffer.process(10, 20), null, '锁定后的首个事件必须丢弃（避免视角突跳）');
  assert.deepEqual(buffer.process(3, -4), { dx: 3, dy: -4 }, '阈值内增量原样直出');
  assert.deepEqual(buffer.process(5000, -5000), { dx: 1000, dy: -1000 }, '超限削到 ±1000 且保留方向');
  buffer.onLockChange(false);
  assert.equal(buffer.process(7, 8), null, '解锁后不再产出');
});

test('mouse-buffer: push 累加、drain 取走清零、clear 不改锁定状态', () => {
  const buffer = new MouseBuffer();
  buffer.onLockChange(true);
  buffer.push(10, 20);
  buffer.push(4, -6);
  buffer.push(1200, -1200);
  assert.deepEqual(buffer.drain(), { dx: 1004, dy: -1006 }, 'push 累加，单次超限先削平');
  assert.deepEqual(buffer.drain(), { dx: 0, dy: 0 }, 'drain 之后必须清零');
  buffer.push(5, 5);
  buffer.clear();
  assert.deepEqual(buffer.drain(), { dx: 0, dy: 0 }, 'clear 只清累加量');
  buffer.push(2, 3);
  assert.deepEqual(buffer.drain(), { dx: 2, dy: 3 }, 'clear 不改变 locked，后续 push 仍然有效');
  buffer.push(1, 1);
  buffer.onLockChange(true);
  assert.deepEqual(buffer.drain(), { dx: 0, dy: 0 }, '锁定状态变化会清空累积量并重新丢弃首事件');
});

test('input-layer: layerMouseDelta 先乘灵敏度再二次钳制', () => {
  assert.deepEqual(layerMouseDelta(10, -10, 1.5), { dx: 15, dy: -15 });
  assert.deepEqual(layerMouseDelta(700, -700, 2), { dx: 1000, dy: -1000 }, '乘完灵敏度后钳到 ±INPUT_CLAMP');
  assert.deepEqual(layerMouseDelta(1000, -1000, 2), { dx: 1000, dy: -1000 });
  assert.deepEqual(layerMouseDelta(0, 0, 1.5), { dx: 0, dy: 0 });
  assert.equal(INPUT_CLAMP, 1000);
});

test('input-layer: qeEquivalentDx 与 speed/M_YAW*dt 等价且同样钳制', () => {
  assert.equal(M_YAW, 0.022);
  const dtF = 1 / 144;
  const speed = 720;
  assert.ok(Math.abs(qeEquivalentDx(speed, dtF) - (speed / M_YAW) * dtF) < 1e-9);
  assert.ok(Math.abs(qeEquivalentDx(speed, dtF) - 720 / 0.022 / 144) < 1e-9, '144Hz 单帧折算约 227px');
  assert.equal(qeEquivalentDx(720, 1), INPUT_CLAMP, '大 dt 折算后必须钳到上限');
  assert.equal(qeEquivalentDx(-720, 1), -INPUT_CLAMP, '负角速度钳到下限');
});

test('input-layer: bindAdaptiveMouseDelta 的 raw 锁存与 mousemove 回退', () => {
  const listeners = new Map();
  const target = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  const emit = (type, event) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const deltas = [];
  let active = false;
  const binding = bindAdaptiveMouseDelta({
    onDelta: (mx, my) => deltas.push([mx, my]),
    isActive: () => active,
    target,
    rawUpdateSupported: true,
  });
  assert.equal(listeners.get('pointerrawupdate').size, 1);
  assert.equal(listeners.get('mousemove').size, 1);
  emit('pointerrawupdate', { movementX: 5, movementY: 5 });
  emit('mousemove', { movementX: 7, movementY: 7 });
  assert.deepEqual(deltas, [], '未激活时两条事件都丢弃');
  active = true;
  emit('pointerrawupdate', { movementX: 0, movementY: 0 });
  emit('mousemove', { movementX: 1, movementY: 2 });
  assert.deepEqual(deltas, [[1, 2]], 'raw 零增量不锁存，mousemove 仍可作为首个增量');
  emit('pointerrawupdate', { movementX: 4, movementY: -4 });
  emit('mousemove', { movementX: 100, movementY: 100 });
  assert.deepEqual(deltas, [[1, 2], [4, -4]], 'raw 一旦产出增量，mousemove 停用（否则灵敏度翻倍）');
  binding.resetRawLatch();
  emit('mousemove', { movementX: 9, movementY: 9 });
  assert.deepEqual(deltas, [[1, 2], [4, -4], [9, 9]], 'resetRawLatch 后回退到 mousemove');
  binding.dispose();
  assert.equal(listeners.get('pointerrawupdate').size, 0);
  assert.equal(listeners.get('mousemove').size, 0);
});

test('input-layer: 未声明 pointerrawupdate 的目标只绑 mousemove', () => {
  const listeners = new Map();
  const target = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
  };
  const deltas = [];
  const binding = bindAdaptiveMouseDelta({
    onDelta: (mx, my) => deltas.push([mx, my]),
    isActive: () => true,
    target,
  });
  assert.equal(listeners.has('pointerrawupdate'), false, '默认探测不到 raw 时不绑该事件');
  assert.equal(typeof listeners.get('mousemove'), 'function');
  listeners.get('mousemove')({ movementX: 3, movementY: 4 });
  assert.deepEqual(deltas, [[3, 4]]);
  binding.dispose();
  assert.equal(listeners.size, 0);
});

test('close-guard: hasMap 或 viewer 回放会话任一成立才拦', () => {
  assert.equal(shouldConfirmClose({ hasMap: false }), false, '空页面刷新 / 关闭不弹框');
  assert.equal(shouldConfirmClose({ hasMap: true }), true);
  assert.equal(shouldConfirmClose({ hasMap: false, hasSession: true }), true, 'viewer 只开回放也拦');
  assert.equal(shouldConfirmClose({ hasMap: false, hasSession: false }), false);
  assert.equal(shouldConfirmClose({ hasMap: true, hasSession: false }), true);
});

test('dpr-watcher: 默认 30 次 poll 才读一次、变化回调且返回值与 current 同步', () => {
  let reads = 0;
  let dpr = 1;
  const seen = [];
  const watcher = createDprWatcher(
    (next) => seen.push(next),
    DPR_CHECK_EVERY_DEFAULT,
    () => {
      reads += 1;
      return dpr;
    },
  );
  assert.equal(DPR_CHECK_EVERY_DEFAULT, 30);
  assert.equal(reads, 1, '构造时必须先读一次初值');
  assert.equal(watcher.current(), 1);
  for (let i = 0; i < 29; i++) assert.equal(watcher.poll(), false);
  assert.equal(reads, 1, '未到 30 次不读 dpr');
  dpr = 2;
  assert.equal(watcher.poll(), true, '第 30 次读到变化');
  assert.equal(reads, 2);
  assert.deepEqual(seen, [2]);
  assert.equal(watcher.current(), 2);
  for (let i = 0; i < 30; i++) assert.equal(watcher.poll(), false, '读到相同值不回调');
  assert.equal(reads, 3);
  dpr = 1.5;
  for (let i = 0; i < 29; i++) watcher.poll();
  assert.equal(watcher.poll(), true);
  assert.deepEqual(seen, [2, 1.5]);
});

test('dpr-watcher: checkEvery 非法值按 1 处理（每次 poll 都读）', () => {
  let reads = 0;
  const watcher = createDprWatcher(
    () => {},
    0,
    () => {
      reads += 1;
      return 1;
    },
  );
  assert.equal(reads, 1);
  assert.equal(watcher.poll(), false);
  assert.equal(reads, 2);
  assert.equal(watcher.poll(), false);
  assert.equal(reads, 3);
});

// ── 渲染档 / 面板规格 / 帧预算：纯逻辑与状态机 ─────────────────────────────────

// 渲染档：默认档结构、路径读写往返、归一化清洗、指纹敏感度、生效行格式。
const {
  LEGACY_PREFS_KEYS,
  LEGACY_RENDER_PREFS_KEY,
  RENDER_PREFS_KEY_PREFIX,
  RENDER_PREFS_VERSION,
  RENDER_EXTRAS_DEFAULTS,
  RENDER_PRESENT_DEFAULTS,
  RENDER_DEBUG_DEFAULTS,
  RENDER_DEFAULT_FOV,
  RENDER_DEFAULT_CULL_DISTANCE,
  RENDER_DEFAULT_PVS,
  defaultRenderPrefs,
  readPrefsPath,
  prefsPathPatch,
  writeRenderPrefs,
  flushRenderPrefs,
  readRenderPrefs,
  renderPrefsFingerprint,
  describeRenderPrefs,
  renderPrefsScope,
  renderPrefsKey,
} = await loadTsBundle('src/renderer-shared/config/render-prefs.ts', 'render-prefs');
const {
  RENDER_PANEL_SPEC,
  RENDER_PANEL_GROUPS,
  MANUAL_RENDER,
  PRODUCT_RENDER,
  renderItemsFor,
  panelItemsFor,
  panelGroupsFor,
} = await loadTsBundle('src/renderer-shared/config/render-panel-spec.ts', 'render-panel-spec');
const { FrameBudgetController } = await loadTsBundle('src/renderer-shared/scene/frame-budget.ts', 'frame-budget');

/** 把单叶补丁合并回一份完整档（测试里做「写 → 读」往返用）。 */
function applyPrefPatch(prefs, patch) {
  const next = { ...prefs };
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (value !== null && typeof value === 'object') next[key] = { ...prefs[key], ...value };
    else next[key] = value;
  }
  return next;
}

test('render-prefs: 默认档版本/结构与常量一致，且每次返回独立对象', () => {
  const d = defaultRenderPrefs();
  assert.equal(RENDER_PREFS_VERSION, 8);
  assert.equal(LEGACY_RENDER_PREFS_KEY, 'vbsp:renderPrefs');
  assert.equal(RENDER_PREFS_KEY_PREFIX, 'vbsp:renderPrefs:');
  assert.deepEqual([...LEGACY_PREFS_KEYS], ['vbsp:panelPrefs', 'vbsp:uiPrefs']);
  assert.deepEqual(d, {
    version: 8,
    lighting: {
      exposure: 2,
      lightGamma: 1,
      ambientScale: 1,
      mode: 'baked',
    },
    textureQuality: 'original',
    culling: { distance: 0, pvs: true },
    camera: { fov: 73.74 },
    extras: {
      lightFloor: 0,
      propCubeGain: 2.44,
      bumpStrength: 0.35,
      bumpDetail: 0.6,
      fogMaxDensity: 0,
      fogScale: 1,
      nearPlaneScale: 1,
    },
    postFx: {
      enabled: true,
      autoExposure: true,
      keyValue: 0.18,
      colorCorrection: true,
      bloomGain: 1,
      ssao: 0,
      vignette: 0,
      godRays: 0,
      mie: 0,
      agx: false,
    },
    present: {
      antialias: false,
    },
    debug: {
      lightmapStage: 'auto',
      outputGamma22: true,
      vertexLightingOff: false,
      bumpOff: false,
      worldTransitionOff: false,
      envMapAll: false,
      lightView: 'normal',
      texLinear: false,
      fullbrightNames: '',
    },
  });
  assert.deepEqual(d.extras, RENDER_EXTRAS_DEFAULTS);
  assert.deepEqual(d.present, RENDER_PRESENT_DEFAULTS);
  assert.deepEqual(d.debug, RENDER_DEBUG_DEFAULTS);
  assert.equal(RENDER_DEFAULT_FOV, 73.74);
  assert.equal(RENDER_DEFAULT_CULL_DISTANCE, 0);
  assert.equal(RENDER_DEFAULT_PVS, true);
  const d2 = defaultRenderPrefs();
  d.lighting.exposure = 99;
  d.extras.bumpStrength = 99;
  assert.equal(d2.lighting.exposure, 2, '默认档不得共享可变对象');
  assert.equal(d2.extras.bumpStrength, 0.35);
});

test('render-prefs: readPrefsPath/prefsPathPatch 各段往返一致', () => {
  const d = defaultRenderPrefs();
  assert.equal(renderPrefsScope(), 'shared', 'Node 无 __VBSP_APP__/location 时回退 shared');
  assert.equal(renderPrefsKey(), 'vbsp:renderPrefs:shared');
  const cases = [
    ['lighting.exposure', 12.5],
    ['lighting.lightGamma', 2.2],
    ['lighting.ambientScale', 0.5],
    ['textureQuality', 'mini'],
    ['culling.distance', 18000],
    ['culling.pvs', false],
    ['camera.fov', 90],
    ['extras.lightFloor', 0.25],
    ['extras.propCubeGain', 3],
    ['extras.bumpStrength', 0.5],
    ['extras.bumpDetail', 1.5],
    ['extras.fogMaxDensity', 0.5],
    ['extras.fogScale', 2],
    ['extras.nearPlaneScale', 1.5],
    ['present.antialias', true],
    ['debug.lightmapStage', 'native'],
    ['debug.outputGamma22', false],
    ['debug.lightView', 'albedo'],
    ['debug.bumpOff', true],
    ['debug.fullbrightNames', 'a,b'],
  ];
  for (const [path, value] of cases) {
    const patch = prefsPathPatch(path, value);
    const dot = path.indexOf('.');
    const expected = dot < 0
      ? { textureQuality: value }
      : { [path.slice(0, dot)]: { [path.slice(dot + 1)]: value } };
    assert.deepEqual(patch, expected, path + ' 补丁形状');
    assert.equal(readPrefsPath(applyPrefPatch(d, patch), path), value, path + ' 往返一致');
  }
  // 四段之外的顶层字段一律进 extras；无点路径按 textureQuality 处理
  assert.deepEqual(prefsPathPatch('extras.bumpStrength', 0.7), { extras: { bumpStrength: 0.7 } });
  assert.deepEqual(prefsPathPatch('nope.x', 1), { extras: { x: 1 } });
  assert.deepEqual(prefsPathPatch('textureQuality', 'mini'), { textureQuality: 'mini' });
  // 缺失路径返回 0；布尔 false / 合法 0 不被误判
  assert.equal(readPrefsPath(d, 'lighting.nope'), 0);
  assert.equal(readPrefsPath(d, 'nope'), 0);
  assert.equal(readPrefsPath(d, 'nope.sub'), 0);
  assert.equal(readPrefsPath(d, 'culling.pvs'), true);
  assert.equal(readPrefsPath(d, 'culling.distance'), 0);
  assert.equal(readPrefsPath(d, 'extras.lightFloor'), 0, '合法 0 与缺失同形（0）');
});

test('render-prefs: readRenderPrefs 在 Node 下走默认档并暴露指纹/来源', () => {
  const savedFp = globalThis.__vbspRenderPrefsFp;
  const savedSource = globalThis.__vbspRenderPrefsSource;
  try {
    const p = readRenderPrefs();
    assert.equal(p.version, 8);
    assert.deepEqual(p, defaultRenderPrefs(), '无 localStorage/location 时读默认档');
    assert.equal(globalThis.__vbspRenderPrefsFp, renderPrefsFingerprint(p), '读取后把指纹写到诊断键');
    assert.equal(globalThis.__vbspRenderPrefsSource, 'storage');
  } finally {
    if (savedFp === undefined) delete globalThis.__vbspRenderPrefsFp;
    else globalThis.__vbspRenderPrefsFp = savedFp;
    if (savedSource === undefined) delete globalThis.__vbspRenderPrefsSource;
    else globalThis.__vbspRenderPrefsSource = savedSource;
  }
});

test('render-prefs: 指纹确定性且对生效字段逐一敏感', () => {
  const base = defaultRenderPrefs();
  const fp = renderPrefsFingerprint(base);
  assert.match(fp, /^[0-9a-f]{8}$/, 'FNV-1a 32 位 → 8 位十六进制');
  assert.equal(renderPrefsFingerprint(defaultRenderPrefs()), fp, '同档必同指纹');
  assert.equal(renderPrefsFingerprint({ ...base, version: 999 }), fp, 'version 不参与指纹');
  const changes = [
    ['lighting.exposure', 3.1],
    ['lighting.lightGamma', 1.5],
    ['lighting.ambientScale', 0.5],
    ['lighting.mode', 'texture'],
    ['textureQuality', 'mini'],
    ['culling.distance', 18000],
    ['culling.pvs', false],
    ['camera.fov', 90],
    ['extras.lightFloor', 0.1],
    ['extras.propCubeGain', 3],
    ['extras.bumpStrength', 0.5],
    ['extras.bumpDetail', 0.9],
    ['extras.fogMaxDensity', 0.5],
    ['extras.fogScale', 2],
    ['extras.nearPlaneScale', 1.5],
    ['present.antialias', true],
    ['debug.lightmapStage', 'native'],
    ['debug.outputGamma22', false],
    ['debug.vertexLightingOff', true],
    ['debug.bumpOff', true],
    ['debug.worldTransitionOff', true],
    ['debug.envMapAll', true],
    ['debug.lightView', 'lightmap'],
    ['debug.texLinear', true],
    ['debug.fullbrightNames', 'a,b'],
    ['postFx.enabled', false],
    ['postFx.autoExposure', false],
    ['postFx.keyValue', 0.3],
    ['postFx.colorCorrection', false],
    ['postFx.bloomGain', 2],
    ['postFx.ssao', 0.4],
    ['postFx.vignette', 0.25],
    ['postFx.godRays', 0.8],
    ['postFx.mie', 0.2],
    ['postFx.agx', true],
  ];
  const seen = new Set([fp]);
  for (const [path, value] of changes) {
    const changed = renderPrefsFingerprint(applyPrefPatch(base, prefsPathPatch(path, value)));
    assert.notEqual(changed, fp, path + ' 变化必须改变指纹');
    assert.equal(seen.has(changed), false, path + ' 指纹不得与既有值碰撞');
    seen.add(changed);
  }
  assert.equal(seen.size, changes.length + 1, '每个生效字段都独立影响指纹');
});

test('render-prefs: describeRenderPrefs 生效行格式与 debug 摘要', () => {
  const d = defaultRenderPrefs();
  const fp = renderPrefsFingerprint(d);
  assert.equal(
    describeRenderPrefs(d),
    '[render-prefs] 生效：exposure=2 lightGamma=1 ambientScale=1 mode=baked quality=original'
      + ' fov=73.74 cull=0（0=自动） pvs=on fp=' + fp
      + ' lightFloor=0 cubeGain=2.44 bump=0.35/0.6 fogMax=0 fogScale=1 nearScale=1'
      + ' aa=off'
      + ' source=storage dbg=- scope=shared',
  );
  const tweaked = applyPrefPatch(d, {
    culling: { pvs: false },
    debug: { lightmapStage: 'native', outputGamma22: false, texLinear: true, fullbrightNames: 'a,b' },
  });
  const line = describeRenderPrefs(tweaked);
  assert.ok(line.includes(' pvs=off '), 'PVS 关显示 off：' + line);
  assert.ok(line.includes(' dbg=stage=native,g22=off,texLinear,fullbright=a,b '), 'debug 摘要只列非默认项：' + line);
  assert.ok(line.includes(' fp=' + renderPrefsFingerprint(tweaked) + ' '), 'fp 与指纹一致');
  assert.ok(line.endsWith(' scope=shared'));
});

test('render-panel-spec: 每项 pref 都能在默认档解析且类型与控件匹配', () => {
  const d = defaultRenderPrefs();
  assert.ok(RENDER_PANEL_SPEC.length >= 20, '规格表至少 20 项');
  assert.ok(RENDER_PANEL_GROUPS.length >= 5);
  const groups = new Set(RENDER_PANEL_GROUPS);
  const ids = new Set();
  let withPref = 0;
  for (const item of RENDER_PANEL_SPEC) {
    assert.equal(ids.has(item.id), false, 'id 不得重复: ' + item.id);
    ids.add(item.id);
    assert.ok(groups.has(item.group), item.id + ' 分组合法');
    assert.ok(['live', 'reload', 'rebuild'].includes(item.apply), item.id + ' 生效方式合法');
    assert.ok(item.label.length > 0 && item.title.length > 0, item.id + ' 文案非空');
    assert.notEqual(Boolean(item.pref), Boolean(item.global), item.id + ' pref/global 必须二选一');
    if (item.pref) {
      withPref++;
      let cur = d;
      let found = true;
      for (const seg of item.pref.split('.')) {
        if (cur !== null && typeof cur === 'object' && seg in cur) cur = cur[seg];
        else { found = false; break; }
      }
      assert.ok(found, item.id + ' pref 路径必须存在于默认档: ' + item.pref);
      const want = item.kind === 'slider' ? 'number' : item.kind === 'toggle' ? 'boolean' : 'string';
      assert.equal(typeof cur, want, item.id + ' 默认值类型匹配 ' + item.kind);
      assert.equal(typeof readPrefsPath(d, item.pref), want, item.id + ' readPrefsPath 类型一致');
      if (item.kind === 'slider') {
        assert.equal(typeof item.min, 'number', item.id + ' min');
        assert.equal(typeof item.max, 'number', item.id + ' max');
        assert.equal(typeof item.step, 'number', item.id + ' step');
        assert.ok(item.min < item.max, item.id + ' min < max');
        assert.ok(item.step > 0, item.id + ' step > 0');
        assert.ok(cur >= item.min && cur <= item.max, item.id + ' 默认值落在量程内');
      }
      if (item.kind === 'select') {
        assert.ok(Array.isArray(item.options) && item.options.length > 0, item.id + ' select 必须有 options');
        assert.ok(item.options.some((o) => o.value === cur), item.id + ' 默认值必须是某个 option');
      }
    } else {
      assert.equal(typeof item.global, 'string');
      assert.ok(item.global.startsWith('__vbsp'), item.id + ' global 键以 __vbsp 开头');
    }
  }
  assert.ok(withPref >= 15, '大多数项落渲染档（实际 ' + withPref + '）');
  for (const app of ['debug', 'game', 'viewer']) {
    const generated = panelItemsFor(app);
    const actual = [...generated.map(i => i.id), ...Object.keys(MANUAL_RENDER[app])];
    const expected = app === 'debug' ? [...ids] : PRODUCT_RENDER[app];
    assert.equal(new Set(actual).size, actual.length, `${app} 控件重复`);
    assert.deepEqual(actual.sort(), [...expected].sort(), `${app} 缺少控件或引用未知配置`);
    assert.deepEqual(panelGroupsFor(app), RENDER_PANEL_GROUPS.filter(g => generated.some(i => i.group === g)));
    for (const id of actual) assert.ok(renderItemsFor('debug').some(i => i.id === id), `${app} 独有 ${id}`);
  }
  assert.ok(panelItemsFor('debug').some(i => i.pref === 'extras.nearPlaneScale'));
});

test('精简端读取旧档只开放指定画面设置，写回时保留未开放项', async () => {
  const { projectRenderPrefs } = await loadTsBundle('src/renderer-shared/config/render-prefs.ts', 'product-render');
  const previous = defaultRenderPrefs();
  previous.lighting.mode = 'texture';
  previous.lighting.lightGamma = 1.6;
  previous.lighting.ambientScale = 1.4;
  previous.camera.fov = 92;
  previous.extras.nearPlaneScale = 3;
  previous.culling.pvs = false;
  previous.present.antialias = true;
  previous.debug.bumpOff = true;
  for (const product of ['game', 'viewer']) {
    const effective = projectRenderPrefs(product, previous);
    assert.equal(effective.lighting.mode, product === 'game' ? 'baked' : 'texture');
    assert.equal(effective.lighting.lightGamma, product === 'game' ? 1.6 : 1);
    assert.equal(effective.lighting.ambientScale, product === 'game' ? 1.4 : 1);
    assert.equal(effective.camera.fov, 92);
    assert.equal(effective.extras.nearPlaneScale, 1);
    assert.equal(effective.culling.pvs, true);
    assert.equal(effective.present.antialias, product === 'game');
    assert.equal(effective.debug.bumpOff, false);
    effective.camera.fov = 83;
    const saved = projectRenderPrefs(product, effective, structuredClone(previous));
    assert.deepEqual(saved, { ...previous, camera: { fov: 83 } });
  }
});

test('game 旧面板恢复个人操作偏好、准星、性能开关与计算帧率上限，但不覆盖物理/体型', async () => {
  const { restoreControls } = await loadTsBundle('apps/game/src/panel/panel-controller.ts', 'game-controls');
  const { createConfig } = await loadTsBundle('apps/game/src/config/index.ts', 'game-config');
  const current = createConfig();
  restoreControls(current, {
    input: { noclipSpeed: 1200, sensitivity: 2.5 },
    hud: { speedMode: 'total', showKeys: false, crosshair: { color: '#ff00aa', size: 10, dot: true } },
    physics: { gravity: 200, mode: 'noclip', computeRateCap: 500 },
    player: { halfWidth: 1 },
    optimize: { skipWaterRt: true },
  });
  const base = createConfig();
  assert.equal(current.physics.gravity, base.physics.gravity);
  assert.equal(current.physics.mode, base.physics.mode);
  assert.equal(current.physics.computeRateCap, 500);
  assert.deepEqual(current.player, base.player);
  assert.equal(current.optimize.skipWaterRt, true);
  assert.equal(current.optimize.skipBloom, base.optimize.skipBloom);
  assert.equal(current.input.noclipSpeed, 1200);
  assert.equal(current.input.sensitivity, 2.5);
  assert.equal(current.hud.speedMode, 'total');
  assert.equal(current.hud.showKeys, false);
  assert.equal(current.hud.crosshair.color, '#ff00aa');
  assert.equal(current.hud.crosshair.size, 10);
  assert.equal(current.hud.crosshair.dot, true);
});

test('练习读点恢复速度，按住期间换图不回写旧图位置', async () => {
  const { Practice, speedReadout } = await loadTsBundle('src/ts-shared/gameplay/practice.ts', 'practice-session');
  const v = { x: 3, y: -12, z: 4 };
  assert.deepEqual(speedReadout(v, 'lateral'), { main: '5', second: '' });
  assert.deepEqual(speedReadout(v, 'lateral-vertical'), { main: '5', second: '12' });
  assert.deepEqual(speedReadout(v, 'total'), { main: '13', second: '' });
  const state = { ...v, vx: 81, vy: -20, vz: 36, yaw: 18, pitch: -2, onGround: false };
  const restored = [];
  let held;
  const session = new Practice({ getFullState: () => state, setHoldPoint: p => { held = p; }, loadSavepoint: p => restored.push(p) });
  session.loadMap('practice-a');
  assert.equal(session.hold(), false);
  assert.equal(session.save(), true);
  assert.ok(session.hold());
  assert.equal(session.save(), false);
  assert.equal(session.points.all().length, 1);
  assert.equal(held.x, state.x);
  session.release();
  assert.equal(restored[0].vx, 81);
  assert.equal(restored[0].vy, -20);
  session.hold();
  session.loadMap('practice-b');
  session.release();
  assert.equal(held, null);
  assert.equal(restored.length, 1);
  assert.equal(session.hold(), false);
});

test('render-prefs: 旧档保留画质与视野，移除旧呈递策略并归一光照分量', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const legacy = {
    version: 8, camera: { fov: 91 }, textureQuality: 'mini',
    present: { desync: true, sync: 'finish', mode: 'rt4', antialias: true },
    debug: { pacerMode: 'latent', cameraLead: 0.5, overshootAlign: false, transChunking: false, lightmapOnly: true },
  };
  let stored = JSON.stringify(legacy);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => stored, setItem: (_, value) => { stored = value; },
  } });
  const mod = await loadTsBundle('src/renderer-shared/config/render-prefs.ts', 'render-prefs-legacy');
  const prefs = mod.readRenderPrefs();
  assert.equal(prefs.camera.fov, 91);
  assert.equal(prefs.textureQuality, 'mini');
  assert.deepEqual(prefs.present, { antialias: true });
  assert.deepEqual(prefs.debug, { ...RENDER_DEBUG_DEFAULTS, lightView: 'lightmap' });
  mod.flushRenderPrefs();
  assert.equal(stored, JSON.stringify(legacy), '没有修改时，页面隐藏或退出不能覆写原档');
  mod.writeRenderPrefs({ debug: { lightView: 'albedo' } });
  mod.flushRenderPrefs();
  assert.deepEqual(JSON.parse(stored).debug, { ...RENDER_DEBUG_DEFAULTS, lightView: 'albedo' });
  legacy.debug.albedoOnly = true;
  stored = JSON.stringify(legacy);
  const conflicted = await loadTsBundle('src/renderer-shared/config/render-prefs.ts', 'render-prefs-conflict');
  assert.equal(conflicted.readRenderPrefs().debug.lightView, 'normal');
});

test('render-prefs: writeRenderPrefs 逐段合并并清洗非法值', () => {
  try {
    const first = writeRenderPrefs({
      lighting: { exposure: Number.NaN, lightGamma: Number.POSITIVE_INFINITY, ambientScale: -8 },
      textureQuality: 'mini',
      culling: { distance: Number.NaN, pvs: 'yes' },
      camera: { fov: Number.NaN },
      extras: { lightFloor: Number.NaN, propCubeGain: 3.5, fogScale: 0, nearPlaneScale: -2 },
      present: { antialias: true },
      debug: { lightmapStage: 'bogus', outputGamma22: false, texLinear: true, fullbrightNames: 42 },
    });
    assert.equal(first.version, 8);
    assert.equal(first.lighting.exposure, 2, 'NaN 回落默认');
    assert.equal(first.lighting.lightGamma, 1, 'Infinity 回落默认');
    assert.equal(first.lighting.ambientScale, -8, '负值本身合法（normalize 只清洗类型/非有限值）');
    assert.equal(first.lighting.mode, 'baked');
    assert.equal(first.textureQuality, 'mini');
    assert.equal(first.culling.distance, 0);
    assert.equal(first.culling.pvs, true, '非布尔回落默认');
    assert.equal(first.camera.fov, 73.74);
    assert.equal(first.extras.lightFloor, 0);
    assert.equal(first.extras.propCubeGain, 3.5);
    assert.equal(first.extras.fogScale, 1, '非正雾倍率回落默认');
    assert.equal(first.extras.nearPlaneScale, 1, '非正近裁面缩放回落默认');
    assert.equal(first.present.antialias, true);
    assert.equal(first.debug.lightmapStage, 'auto', '非法光照阶段回落 auto');
    assert.equal(first.debug.outputGamma22, false);
    assert.equal(first.debug.texLinear, true);
    assert.equal(first.debug.fullbrightNames, '', '非字符串回落默认');
    // 第二次写只合并提供的段，其余保持上一次的值
    const second = writeRenderPrefs({ camera: { fov: 90 }, lighting: { mode: 'texture' } });
    assert.equal(second.camera.fov, 90);
    assert.equal(second.lighting.mode, 'texture');
    assert.equal(second.textureQuality, 'mini', '缺省段保持已存档值');
    assert.equal(second.extras.propCubeGain, 3.5);
    assert.equal(second.debug.texLinear, true);
    assert.equal(writeRenderPrefs({ lighting: { mode: 'whacky' } }).lighting.mode, 'baked', '非 texture 一律 baked');
  } finally {
    flushRenderPrefs();
  }
});

// 帧预算：纯状态机（fake RenderFrameContext + 受控 dt 流），无需 rAF/DOM。
const BUDGET_GLOBAL_KEYS = ['__vbspBudget', '__vbspBudgetOn', '__vbspBudgetForce', '__vbspBudgetLevel'];
function saveBudgetGlobals() {
  const saved = {};
  for (const key of BUDGET_GLOBAL_KEYS) saved[key] = globalThis[key];
  return saved;
}
function restoreBudgetGlobals(saved) {
  for (const key of BUDGET_GLOBAL_KEYS) {
    if (saved[key] === undefined) delete globalThis[key];
    else globalThis[key] = saved[key];
  }
}

test('frame-budget: 60Hz/160Hz 稳定流不误降级（无单槽帧就不升档）', () => {
  const saved = saveBudgetGlobals();
  try {
    for (const dtMs of [1000 / 60, 6.25]) {
      const ctrl = new FrameBudgetController();
      const ctx = { budgetLevel: 0 };
      assert.equal(ctrl.level, 0);
      for (let i = 0; i < 200; i++) ctrl.update(2, dtMs, ctx);
      assert.equal(ctrl.level, 0, dtMs.toFixed(2) + 'ms 流无单槽帧 → 不升档');
      assert.equal(ctx.budgetLevel, 0);
      assert.equal(globalThis.__vbspBudget.level, 0);
      assert.equal(globalThis.__vbspBudget.up, 0);
      assert.equal(globalThis.__vbspBudget.dt, +dtMs.toFixed(3), '诊断行记录真实帧间隔');
      assert.equal(globalThis.__vbspBudget.doubles30, 30, '慢/高刷屏的每帧都算双槽');
      assert.equal(globalThis.__vbspBudget.doublePct, 1);
      assert.equal(globalThis.__vbspBudget.stable, 0, '全双槽 → 稳定计数恒 0');
    }
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: 320Hz 丢槽流在 30 帧评估点升 L1、10 帧后升 L2', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    const single = 3.1;
    const doubleSlot = 6.2;
    for (let i = 0; i < 30; i++) {
      const lost = i < 2;
      ctrl.update(lost ? 5 : 2, lost ? doubleSlot : single, ctx);
      if (i === 28) assert.equal(ctrl.level, 0, '29 帧未到 30 帧评估点');
    }
    assert.equal(ctrl.level, 1, '最近 30 帧 2 次双槽 + 存在单槽 → 升 L1');
    assert.equal(ctx.budgetLevel, 1, '档位必须写进帧上下文');
    assert.equal(globalThis.__vbspBudget.level, 1);
    assert.equal(globalThis.__vbspBudget.up, 1);
    assert.equal(globalThis.__vbspBudget.hold, 180, '升档后最短保持 180 帧');
    assert.equal(globalThis.__vbspBudget.doubles30, 2);
    assert.equal(globalThis.__vbspBudget.doublePct, 0.067);
    for (let i = 0; i < 10; i++) ctrl.update(5, doubleSlot, ctx);
    assert.equal(ctrl.level, 2, 'L1 下最近 30 帧双槽 ≥5 → 升 L2');
    assert.equal(ctx.budgetLevel, 2);
    assert.equal(globalThis.__vbspBudget.up, 2);
    assert.equal(globalThis.__vbspBudget.hold, 180);
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: 持续健康窗口在粘滞期满后降回 L0', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    for (let i = 0; i < 30; i++) ctrl.update(i < 2 ? 5 : 2, i < 2 ? 6.2 : 3.1, ctx);
    assert.equal(ctrl.level, 1);
    assert.equal(globalThis.__vbspBudget.down, 0);
    // 之后全为 3.1ms 单槽帧：粘滞 180 帧 + 恢复窗口 120 帧 + 约 1s 干净时长后降档
    for (let i = 0; i < 700; i++) ctrl.update(2, 3.1, ctx);
    assert.equal(ctrl.level, 0, '粘滞期满且恢复窗口持续健康 → 降回 L0');
    assert.equal(ctx.budgetLevel, 0);
    assert.equal(globalThis.__vbspBudget.down, 1);
    assert.equal(globalThis.__vbspBudget.doubles120, 0);
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: softResetWindow 丢弃切回首帧超大 dt', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    for (let i = 0; i < 100; i++) ctrl.update(2, 3.1, ctx);
    assert.equal(globalThis.__vbspBudget.stable, 100);
    ctrl.softResetWindow();
    ctrl.update(2, 250, ctx);
    assert.equal(globalThis.__vbspBudget.doubles120, 0, '切回首帧 250ms 不得记成双槽');
    assert.equal(globalThis.__vbspBudget.stable, 0, '软重置清空稳定计数，且首帧不采样');
    assert.equal(globalThis.__vbspBudget.doubles30, 0);
    ctrl.update(2, 3.1, ctx);
    assert.equal(globalThis.__vbspBudget.stable, 1, '丢弃只发生一次，下一帧恢复采样');
    assert.equal(globalThis.__vbspBudget.doubles120, 0);
    assert.equal(ctrl.level, 0, '软重置不改变档位');
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: __vbspBudgetOn=false 复位 L0 且不采样', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    for (let i = 0; i < 30; i++) ctrl.update(i < 2 ? 5 : 2, i < 2 ? 6.2 : 3.1, ctx);
    assert.equal(ctrl.level, 1);
    const doublesBefore = globalThis.__vbspBudget.doubles120;
    globalThis.__vbspBudgetOn = false;
    ctrl.update(2, 6.2, ctx);
    assert.equal(ctrl.level, 0, '逃生舱开关立即复位 L0');
    assert.equal(ctx.budgetLevel, 0);
    assert.equal(globalThis.__vbspBudget.level, 0);
    assert.equal(globalThis.__vbspBudget.doubles120, doublesBefore, '关闭期间不采样（窗口不变）');
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: __vbspBudgetForce 钳制 0..2，reset 归零档位/窗口', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: -1 };
    globalThis.__vbspBudgetForce = 1.9;
    ctrl.update(1, 3.1, ctx);
    assert.equal(ctrl.level, 1, 'force 向下取整');
    assert.equal(ctx.budgetLevel, 1);
    assert.equal(globalThis.__vbspBudgetForce, 1.9, '测试不修改 force 键本身');
    globalThis.__vbspBudgetForce = -3;
    ctrl.update(1, 3.1, ctx);
    assert.equal(ctrl.level, 0, 'force 负数钳到 0');
    globalThis.__vbspBudgetForce = 5;
    ctrl.update(1, 3.1, ctx);
    assert.equal(ctrl.level, 2, 'force 超过 2 钳到 2');
    assert.equal(globalThis.__vbspBudget.level, 2);
    delete globalThis.__vbspBudgetForce;
    ctrl.reset();
    assert.equal(ctrl.level, 0);
    assert.equal(ctrl.lastStart, 0);
    assert.equal(globalThis.__vbspBudgetLevel, 0, 'reset 把诊断档位镜像归零');
    globalThis.__vbspBudgetLevel = 2;
    ctrl.update(1, 3.1, ctx);
    assert.equal(globalThis.__vbspBudgetLevel, 2, 'update 只写帧上下文，不碰镜像键');
    assert.equal(ctx.budgetLevel, 0, '硬重置后窗口为空，不升档');
  } finally {
    restoreBudgetGlobals(saved);
  }
});


// ── 低刷预算、镜像零分配、tick 状态复用、诊断事件摊还截断 ──

test('frame-budget: lowRefresh 立即回 L0、本帧不评估升档，诊断对象跨帧原地复用', () => {
  const saved = saveBudgetGlobals();
  try {
    // 构造 L1：30 帧里 2 次双槽 + 28 次单槽（320Hz 丢槽流）
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    for (let i = 0; i < 30; i++) ctrl.update(i < 2 ? 5 : 2, i < 2 ? 6.2 : 3.1, ctx);
    assert.equal(ctrl.level, 1, '前置：应已升到 L1');
    const diag = globalThis.__vbspBudget;
    assert.equal(typeof diag, 'object');

    // 低刷帧：即使 dt=16.7ms 属双槽，也不得升档；从 L1 立即回 L0
    const lowCtx = { budgetLevel: 0 };
    ctrl.update(2, 16.7, lowCtx, true);
    assert.equal(ctrl.level, 0, '低刷帧立即回 L0');
    assert.equal(lowCtx.budgetLevel, 0, '档位写回帧上下文');
    assert.strictEqual(globalThis.__vbspBudget, diag, '__vbspBudget 必须跨帧复用同一对象');
    assert.equal(diag.level, 0);
    assert.equal(diag.down, 1);
    assert.equal(diag.hold, 0, '低刷回 L0 清粘滞');
    assert.equal(diag.cleanMs, 0, '低刷回 L0 清干净时长');
    // 继续低刷 30 帧全双槽：本帧不评估升档 → 不得重新升 L1/L2
    for (let i = 0; i < 30; i++) ctrl.update(5, 16.7, lowCtx, true);
    assert.equal(ctrl.level, 0, '低刷期间不评估升档');
    assert.strictEqual(globalThis.__vbspBudget, diag);
    assert.equal(diag.up, 1, '低刷期间不新增升档计数');

    // frameCtx.lowRefresh（第 4 参缺省）同口径
    const ctx2 = { budgetLevel: 0, lowRefresh: true };
    for (let i = 0; i < 30; i++) ctrl.update(i < 2 ? 5 : 2, i < 2 ? 6.2 : 3.1, ctx2);
    assert.equal(ctrl.level, 0, 'frameCtx.lowRefresh=true 时同样不升档');
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: 低刷从 L2 直接回 L0，并清粘滞/干净时长', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    for (let i = 0; i < 30; i++) ctrl.update(i < 2 ? 5 : 2, i < 2 ? 6.2 : 3.1, ctx);
    assert.equal(ctrl.level, 1);
    for (let i = 0; i < 10; i++) ctrl.update(5, 6.2, ctx);
    assert.equal(ctrl.level, 2, '前置：L1 后双槽 ≥5 → L2');
    assert.ok(globalThis.__vbspBudget.hold > 0, '前置：升档后有粘滞');
    ctrl.update(2, 16.7, ctx, true);
    assert.equal(ctrl.level, 0, '低刷帧跨两级直接回 L0');
    assert.equal(ctx.budgetLevel, 0);
    assert.equal(globalThis.__vbspBudget.down, 1);
    assert.equal(globalThis.__vbspBudget.hold, 0);
    assert.equal(globalThis.__vbspBudget.cleanMs, 0);
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('frame-budget: L1→L2 需要当前窗口仍有单槽证据，单槽滚出后不盲升', () => {
  const saved = saveBudgetGlobals();
  try {
    const ctrl = new FrameBudgetController();
    const ctx = { budgetLevel: 0 };
    for (let i = 0; i < 30; i++) ctrl.update(i < 2 ? 5 : 2, i < 2 ? 6.2 : 3.1, ctx);
    assert.equal(ctrl.level, 1);
    // 60 帧中性 dt（4.0ms：>单槽阈值 3.6 且 <双槽阈值 4.8）→ 单槽样本滚出 60 帧窗口，且不满足升 L2 判据
    for (let i = 0; i < 60; i++) ctrl.update(2, 4.0, ctx);
    assert.equal(ctrl.level, 1, '中性帧不触发升档');
    // 再给 10 帧双槽：doubles30=10 已过 L2 数量线，但窗口内已无单槽帧 → 守卫阻止盲升 L2
    for (let i = 0; i < 10; i++) ctrl.update(5, 6.2, ctx);
    assert.equal(ctrl.level, 1, '无单槽证据时 L1 不得升 L2');
    assert.equal(globalThis.__vbspBudget.up, 1, '升档计数不增加');
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('render-context: mirrorFrameContext 原地更新 __vbspDebug 且 lowRefresh 不进镜像', () => {
  const savedDebug = globalThis.__vbspDebug;
  const savedLevel = globalThis.__vbspBudgetLevel;
  const savedDt = globalThis.__vbspLastFrameDtMs;
  const savedForce = globalThis.__vbspWaterForcePass;
  try {
    globalThis.__vbspDebug = undefined;
    const ctx = createRenderFrameContext();
    assert.equal(ctx.lowRefresh, false, '新上下文默认非低刷');
    ctx.budgetLevel = 1;
    ctx.lastFrameDtMs = 7.5;
    ctx.lowRefresh = true;
    mirrorFrameContext(ctx);
    const first = globalThis.__vbspDebug;
    assert.deepEqual(first, { budgetLevel: 1, lastFrameDtMs: 7.5 }, '低刷瞬态字段不得进镜像');
    assert.equal(Object.prototype.hasOwnProperty.call(first, 'lowRefresh'), false);
    assert.equal(globalThis.__vbspBudgetLevel, 1);
    assert.equal(globalThis.__vbspLastFrameDtMs, 7.5);
    // 连续帧：复用同一镜像对象（零分配），字段随上下文更新
    ctx.budgetLevel = 2;
    ctx.lastFrameDtMs = 4.2;
    mirrorFrameContext(ctx);
    assert.strictEqual(globalThis.__vbspDebug, first, '连续调用必须复用同一 __vbspDebug 对象');
    assert.deepEqual(first, { budgetLevel: 2, lastFrameDtMs: 4.2 });
    assert.equal(globalThis.__vbspBudgetLevel, 2);
    // waterForcePass：预热有值才写，回到运行期清一次键
    ctx.waterForcePass = 'mirror';
    mirrorFrameContext(ctx);
    assert.equal(globalThis.__vbspWaterForcePass, 'mirror');
    ctx.waterForcePass = undefined;
    mirrorFrameContext(ctx);
    assert.equal('__vbspWaterForcePass' in globalThis, false, '运行期无值时应清掉预热键');
  } finally {
    if (savedDebug === undefined) delete globalThis.__vbspDebug;
    else globalThis.__vbspDebug = savedDebug;
    if (savedLevel === undefined) delete globalThis.__vbspBudgetLevel;
    else globalThis.__vbspBudgetLevel = savedLevel;
    if (savedDt === undefined) delete globalThis.__vbspLastFrameDtMs;
    else globalThis.__vbspLastFrameDtMs = savedDt;
    if (savedForce === undefined) delete globalThis.__vbspWaterForcePass;
    else globalThis.__vbspWaterForcePass = savedForce;
  }
});

test('player-presentation: tick 快照有效时复用 state()，afterTick 改写/take_event 时回退', () => {
  const state = {
    posX: 1, posY: 2, posZ: 3, yaw: 0, pitch: 0,
    eyeHeight: 64, velX: 0, velY: 0, velZ: 0, onGround: true,
  };
  const input = { keys: 0, dx: 0, dy: 0 };
  const makePhys = (counters, tickImpl) => ({
    tick: tickImpl ?? (() => { counters.tickCalls++; return state; }),
    state: () => { counters.stateCalls++; return state; },
  });
  const makePres = (phys, hooks) => createPlayerPresentation({
    phys: () => phys,
    gameplay: () => null,
    input: () => input,
    clearInputDeltas: () => {},
    hooks,
  });

  // ① tick 返回有效快照、afterTick 未改写 → 复用快照，不再调 state()
  const c1 = { tickCalls: 0, stateCalls: 0 };
  let camState = null;
  const pres1 = makePres(makePhys(c1), { afterTick: () => false, applyCamera: (s) => { camState = s; } });
  assert.equal(pres1.step(1 / 64, 1000), true);
  assert.equal(c1.tickCalls, 1);
  assert.equal(c1.stateCalls, 0, '复用 tick 快照应省掉第二次 WASM state()');
  assert.strictEqual(camState, state, '相机拿到的就是 tick 返回的同一对象');

  // ② afterTick 返回 true（钩子改写物理）→ 快照失效，回退 state()
  const c2 = { tickCalls: 0, stateCalls: 0 };
  makePres(makePhys(c2), { afterTick: () => true }).step(1 / 64, 1000);
  assert.equal(c2.stateCalls, 1, 'afterTick 改写后必须重新读 state()');

  // ③ take_event 取到事件 → 事件回调可能改写物理，同样回退 state()
  const c3 = { tickCalls: 0, stateCalls: 0 };
  let pending = 1;
  const phys3 = {
    tick: () => { c3.tickCalls++; return state; },
    state: () => { c3.stateCalls++; return state; },
    take_event: () => (pending-- > 0 ? { kind: 'teleport' } : null),
  };
  makePres(phys3, { onPhysEvent: () => {} }).step(1 / 64, 2000);
  assert.equal(c3.stateCalls, 1, '取到事件后必须重新读 state()');

  // ④ tick 返回 void（没有快照可用）→ 回退 state()
  const c4 = { tickCalls: 0, stateCalls: 0 };
  makePres(makePhys(c4, () => { c4.tickCalls++; })).step(1 / 64, 3000);
  assert.equal(c4.stateCalls, 1, 'tick 无返回值时回退 state()');
});

test('entity-system: 高频 emit 摊还截断，保留最新事件且不无限增长', () => {
  const { host } = createRecordingHost();
  const sys = new EntitySystem({ host });
  try {
    for (let i = 0; i < 5000; i++) sys.emit({ kind: 'diag', detail: String(i) });
    assert.ok(sys.events.length <= 2048, '事件缓冲不得超过 2× 上限，实际 ' + sys.events.length);
    assert.ok(sys.events.length >= 1024, '至少保留最近一整窗（1024）');
    assert.equal(sys.events[sys.events.length - 1].detail, '4999', '必须保留最新一条');
    assert.equal(sys.events[0].detail, String(5000 - sys.events.length), '截断后首条为窗口内最旧事件');
  } finally {
    sys.dispose();
  }
});

// ── 实体系统：Variant / entity-io / point_template 纯逻辑单测 ──
const {
  Variant,
  FIELD_VOID,
  FIELD_STRING,
  FIELD_INTEGER,
  FIELD_FLOAT,
  FIELD_BOOLEAN,
  FIELD_VECTOR,
  FIELD_POSITION_VECTOR,
  FIELD_COLOR32,
  FIELD_EHANDLE,
  FIELD_INPUT,
  atoi,
  atof,
} = await loadTsBundle('src/ts-shared/entity/variant.ts', 'entity-variant-unit');

const {
  EventAction,
  EntityOutput,
  OutputEvent,
  OutputTyped,
  makeOutput,
  fireTyped,
  EVENT_FIRE_ALWAYS,
  VMF_IOPARAM_STRING_DELIMITER,
} = await loadTsBundle('src/ts-shared/entity/entity-io.ts', 'entity-io-unit');

/** 把扁平 [key, value, ...] 摆成 VMF 实体块。 */
function s6Block(flat) {
  const lines = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    lines.push('"' + flat[i] + '" "' + flat[i + 1] + '"');
  }
  return '{\n' + lines.join('\n') + '\n}';
}

/** 用 entities_text 直接加载一个 EntitySystem（块顺序即实体下标）。 */
function s6Load(blocks) {
  const { host, calls } = createRecordingHost();
  const sys = new EntitySystem({ host });
  sys.load({ entities_text: blocks.map(s6Block).join('\n'), volumes: [] });
  return { sys, calls };
}

test('entity-variant: atoi/atof 只取数字前缀（0x 不当 16 进制）', () => {
  assert.equal(atoi('42'), 42);
  assert.equal(atoi('  -7abc'), -7);
  assert.equal(atoi('+3'), 3);
  assert.equal(atoi('12.9'), 12);
  assert.equal(atoi('0x10'), 0, 'atoi 不认 16 进制前缀（parseInt 会得 16）');
  assert.equal(atoi('abc'), 0);
  assert.equal(atoi(''), 0);

  assert.equal(atof('3.5e2'), 350);
  assert.equal(atof('  -1.25xyz'), -1.25);
  assert.equal(atof('.5'), 0.5);
  assert.equal(atof('1e'), 1, '指数缺数字时只取整数前缀');
  assert.equal(atof('abc'), 0);
  assert.equal(atof(''), 0);
});

test('entity-variant: getter 类型严格，String() 是唯一回退 ToString 的通道', () => {
  const v = Variant.void();
  assert.equal(v.fieldType(), FIELD_VOID);
  assert.equal(v.int(), 0);
  assert.equal(v.bool(), false);
  assert.equal(v.float(), 0);
  assert.equal(v.string(), '');
  assert.deepEqual(v.vector3D(), [0, 0, 0]);
  assert.equal(v.entity(), null);
  assert.equal(v.toString(), '');

  const s = Variant.fromString('5');
  assert.equal(s.fieldType(), FIELD_STRING);
  assert.equal(s.string(), '5');
  assert.equal(s.stringID(), '5');
  assert.equal(s.int(), 0, 'getter 不隐式转换');
  assert.equal(s.float(), 0);
  assert.equal(s.bool(), false);
  assert.equal(s.toString(), '5');

  const nullString = Variant.fromString(null);
  assert.equal(nullString.fieldType(), FIELD_STRING);
  assert.equal(nullString.stringID(), null, 'NULL_STRING 与空串不同');
  assert.equal(nullString.string(), '');

  assert.equal(Variant.fromInt(5).string(), '5', '非 STRING 类型 String() 回退 ToString');
  assert.equal(Variant.fromFloat(2.5).toString(), '2.5');
  assert.equal(Variant.fromFloat(2.5).int(), 0);
  assert.equal(Variant.fromBool(true).toString(), 'true');
  assert.equal(Variant.fromBool(true).int(), 0);
  assert.equal(Variant.fromInt(3.9).int(), 3, 'setInt 用 |0 截断');
  assert.equal(Variant.fromInt(-3.9).int(), -3);

  const vec = new Variant().setVector3D([1, 2, 3]);
  assert.equal(vec.toString(), '[1 2 3]');
  const vecCopy = vec.vector3D();
  vecCopy[0] = 99;
  assert.deepEqual(vec.vector3D(), [1, 2, 3], 'vector3D() 返回拷贝');

  const col = new Variant().setColor32(1, 2, 3);
  assert.equal(col.toString(), '1 2 3 255');
  assert.deepEqual(col.color32(), { r: 1, g: 2, b: 3, a: 255 });
  col.color32().r = 99;
  assert.equal(col.color32().r, 1, 'color32() 返回拷贝');
});

test('entity-variant: STRING 转换矩阵覆盖 INT/FLOAT/BOOL/VECTOR/COLOR32/EHANDLE', () => {
  const vec = Variant.fromString('10 20 30');
  assert.equal(vec.convert(FIELD_VECTOR), true);
  assert.equal(vec.fieldType(), FIELD_VECTOR);
  assert.deepEqual(vec.vector3D(), [10, 20, 30]);

  const pos = Variant.fromString('-1.5 .5 3e2');
  assert.equal(pos.convert(FIELD_POSITION_VECTOR), true);
  assert.deepEqual(pos.vector3D(), [-1.5, 0.5, 300]);

  const partial = Variant.fromString('10 20');
  partial.convert(FIELD_VECTOR);
  assert.deepEqual(partial.vector3D(), [10, 20, 0], '缺分量补 0');

  const garbage = Variant.fromString('a b c');
  garbage.convert(FIELD_VECTOR);
  assert.deepEqual(garbage.vector3D(), [0, 0, 0], '无数字前缀得零向量');

  const intV = Variant.fromString('42');
  assert.equal(intV.convert(FIELD_INTEGER), true);
  assert.equal(intV.int(), 42);
  const flt = Variant.fromString('3.9');
  assert.equal(flt.convert(FIELD_FLOAT), true);
  assert.equal(flt.float(), 3.9);
  const fltToInt = Variant.fromString('3.9');
  fltToInt.convert(FIELD_INTEGER);
  assert.equal(fltToInt.int(), 3, '字符串转整数走 atoi，不是四舍五入');

  const falsy = Variant.fromString('0');
  falsy.convert(FIELD_BOOLEAN);
  assert.equal(falsy.bool(), false);
  const truthy = Variant.fromString('2');
  truthy.convert(FIELD_BOOLEAN);
  assert.equal(truthy.bool(), true);

  const color = Variant.fromString('10 20 30 40');
  assert.equal(color.convert(FIELD_COLOR32), true);
  assert.deepEqual(color.color32(), { r: 10, g: 20, b: 30, a: 40 });
  const colorNoAlpha = Variant.fromString('10 20 30');
  colorNoAlpha.convert(FIELD_COLOR32);
  assert.deepEqual(colorNoAlpha.color32(), { r: 10, g: 20, b: 30, a: 255 });

  const eh = Variant.fromString('no_such_entity');
  assert.equal(eh.convert(FIELD_EHANDLE), true);
  assert.equal(eh.entity(), null, '字符串句柄无对应实体时解析为 null（不抛）');
});

test('entity-variant: 未列组合转换返回 false，FIELD_INPUT 接受但不改类型', () => {
  const i = Variant.fromInt(1);
  assert.equal(i.convert(FIELD_STRING), false, 'INTEGER → STRING 不在转换矩阵');
  assert.equal(i.fieldType(), FIELD_INTEGER);
  assert.equal(i.int(), 1);
  assert.equal(Variant.fromBool(true).convert(FIELD_INTEGER), false);
  assert.equal(Variant.fromFloat(2.5).convert(FIELD_STRING), false);
  assert.equal(new Variant().setVector3D([1, 2, 3]).convert(FIELD_FLOAT), false);

  const same = Variant.fromString('x');
  assert.equal(same.convert(FIELD_STRING), true, '同类型转换恒 true');
  const toVoid = Variant.fromString('x');
  assert.equal(toVoid.convert(FIELD_VOID), true);
  assert.equal(toVoid.fieldType(), FIELD_VOID);

  const toInput = Variant.fromInt(7);
  assert.equal(toInput.convert(FIELD_INPUT), true, 'FIELD_INPUT 直接接受');
  assert.equal(toInput.fieldType(), FIELD_INTEGER, '接受但不改当前类型（SDK 行为）');
  assert.equal(toInput.int(), 7);
});

test('entity-variant: INTEGER/FLOAT/BOOLEAN 互转与截断方向', () => {
  const toFloat = Variant.fromInt(5);
  assert.equal(toFloat.convert(FIELD_FLOAT), true);
  assert.equal(toFloat.float(), 5);
  const toBool = Variant.fromInt(5);
  assert.equal(toBool.convert(FIELD_BOOLEAN), true);
  assert.equal(toBool.bool(), true);
  const zero = Variant.fromInt(0);
  zero.convert(FIELD_BOOLEAN);
  assert.equal(zero.bool(), false);

  const neg = Variant.fromFloat(-2.7);
  assert.equal(neg.convert(FIELD_INTEGER), true);
  assert.equal(neg.int(), -2, 'Math.trunc 向零截断');
  const pos = Variant.fromFloat(2.9);
  pos.convert(FIELD_INTEGER);
  assert.equal(pos.int(), 2);
  const half = Variant.fromFloat(-0.5);
  half.convert(FIELD_BOOLEAN);
  assert.equal(half.bool(), true, '非零浮点转 boolean 为 true');
  assert.equal(Variant.fromBool(true).convert(FIELD_FLOAT), false);
});

test('entity-variant: setFromField 按声明类型写入，INPUT/VOID 落 void', () => {
  assert.equal(new Variant().setFromField(FIELD_INTEGER, '7abc').int(), 7);
  assert.equal(new Variant().setFromField(FIELD_FLOAT, '2.5x').float(), 2.5);
  assert.equal(new Variant().setFromField(FIELD_BOOLEAN, 0).bool(), false);
  assert.equal(new Variant().setFromField(FIELD_BOOLEAN, 1).bool(), true);
  assert.equal(new Variant().setFromField(FIELD_STRING, null).stringID(), null);
  assert.equal(new Variant().setFromField(FIELD_STRING, 42).string(), '42');
  assert.deepEqual(
    new Variant().setFromField(FIELD_COLOR32, { r: 1, g: 2, b: 3 }).color32(),
    { r: 1, g: 2, b: 3, a: 255 },
    'COLOR32 缺省 alpha 补 255',
  );
  assert.deepEqual(
    new Variant().setFromField(FIELD_COLOR32, undefined).color32(),
    { r: 0, g: 0, b: 0, a: 255 },
  );
  assert.equal(new Variant().setFromField(FIELD_EHANDLE, null).entity(), null);
  assert.equal(
    new Variant().setFromField(FIELD_INPUT, 'x').fieldType(),
    FIELD_VOID,
    'FIELD_INPUT 没有 Set 分支',
  );
  assert.equal(new Variant().setFromField(FIELD_VOID, 'x').fieldType(), FIELD_VOID);
  const ch = new Variant().setFromField('character', '65');
  assert.equal(ch.fieldType(), FIELD_INTEGER);
  assert.equal(ch.int(), 65);
});

test('entity-variant: clone 深拷贝 vector/color，EHANDLE 仍共享引用', () => {
  const src = Variant.fromFloat(1.5);
  const clone = src.clone();
  assert.notEqual(clone, src);
  assert.equal(clone.fieldType(), FIELD_FLOAT);
  clone.setFloat(9.5);
  assert.equal(src.float(), 1.5);

  const vec = new Variant().setVector3D([1, 2, 3]);
  const vecClone = vec.clone();
  vec.setVector3D([9, 9, 9]);
  assert.deepEqual(vecClone.vector3D(), [1, 2, 3]);

  const col = new Variant().setColor32(1, 2, 3, 4);
  const colClone = col.clone();
  col.setColor32(9, 9, 9, 9);
  assert.deepEqual(colClone.color32(), { r: 1, g: 2, b: 3, a: 4 });

  const ref = { targetname: 'ent_a', classname: 'info_target' };
  const ent = new Variant().setEntity(ref);
  assert.equal(ent.clone().entity(), ref, 'EHANDLE 是浅拷贝');
});

test('scenario: 原图直接入出边保留重复输出、同名候选、上下文和动态改写', async () => {
  const { inspectScenario } = await loadTsBundle('src/debug-tools/scenario/inspect.ts', 'scenario-inspect');
  const text = `{
    "classname" "logic_relay"
    "targetname" "gate"
    "OnTrigger" "door*,Open,,2,1"
    "OnTrigger#2" "door*,Open,,2,1"
    "OnUser1" "!self\x1bAddOutput\x1bOnTrigger door:Close:a,b:0:1\x1b0\x1b-1"
    "OnUser2" "!activator,FireUser1,,0,-1"
    "OnUser3" "absent,Kill,,0,-1"
    "OnUser4" "func_door,Close,,0,-1"
  }
  { "classname" "func_door" "targetname" "Door" }
  { "classname" "func_door" "targetname" "door" }`;
  const { outgoing, incoming } = inspectScenario(text, 0);
  assert.equal(outgoing.length, 6);
  assert.equal(incoming.length, 1);
  assert.deepEqual(outgoing[0].candidates, [1, 2]);
  assert.notEqual(outgoing[0].ordinal, outgoing[1].ordinal);
  assert.equal(outgoing[1].delay, 2);
  assert.equal(outgoing[1].timesToFire, 1);
  assert.equal(incoming[0].dynamic, true);
  assert.equal(incoming[0].parameter, 'OnTrigger door:Close:a,b:0:1');
  assert.deepEqual(outgoing.slice(2).map(e => e.resolution), ['self', 'context', 'unresolved', 'classname']);
  assert.equal(inspectScenario(text, 'DOOR').roots.length, 2);
  assert.equal(inspectScenario(text, 1).incoming.length, 3);
  assert.equal(inspectScenario(text, 3).roots.length, 0);
});

test('entity-io: EventAction 逗号/ESC 双分隔符、默认值与负延迟原样保留', () => {
  assert.equal(VMF_IOPARAM_STRING_DELIMITER, '\x1b');
  EventAction.resetIdStamp();
  const a = new EventAction('btn,Press,hello,1.5,2');
  assert.equal(a.target, 'btn');
  assert.equal(a.targetInput, 'Press');
  assert.equal(a.parameter, 'hello');
  assert.equal(a.delay, 1.5);
  assert.equal(a.timesToFire, 2);
  assert.equal(a.idStamp, 1, 'idStamp 从 1 递增');
  assert.equal(new EventAction('btn,Press,,2,-1').idStamp, 2);

  const noParam = new EventAction('btn,Press,,2,-1');
  assert.equal(noParam.parameter, null, '空参数是 NULL_STRING，不是空串');
  assert.equal(noParam.delay, 2);
  assert.equal(noParam.timesToFire, -1);
  assert.equal(new EventAction('btn,Press,,2,0').timesToFire, EVENT_FIRE_ALWAYS, 'times=0 退化为无限');

  const minimal = new EventAction('btn');
  assert.equal(minimal.target, 'btn');
  assert.equal(minimal.targetInput, 'Use', '空 input 默认 Use');
  assert.equal(minimal.parameter, null);
  assert.equal(minimal.delay, 0);
  assert.equal(minimal.timesToFire, -1);
  assert.equal(new EventAction('').target, null);
  const nullAction = new EventAction(null);
  assert.equal(nullAction.target, null);
  assert.equal(nullAction.targetInput, null, 'null 构造不补默认 input');

  const esc = new EventAction(
    'btn' + VMF_IOPARAM_STRING_DELIMITER + 'Press' + VMF_IOPARAM_STRING_DELIMITER +
      'hello, world' + VMF_IOPARAM_STRING_DELIMITER + '0.5' + VMF_IOPARAM_STRING_DELIMITER + '3',
  );
  assert.equal(esc.parameter, 'hello, world', 'ESC 分隔时参数内逗号保留');
  assert.equal(esc.delay, 0.5);
  assert.equal(esc.timesToFire, 3);

  const badDelay = new EventAction('btn,Press,,abc,abc');
  assert.equal(badDelay.delay, 0, '非数字延迟按 atof 得 0');
  assert.equal(badDelay.timesToFire, EVENT_FIRE_ALWAYS, '非数字次数 atoi=0 ⇒ 无限');
  assert.equal(new EventAction('btn,Press,,-2,1').delay, -2, '负延迟原样保留，不在解析层钳 0');
});

test('entity-io: EntityOutput 头插顺序、最大延迟与受控删除', () => {
  const out = new EntityOutput();
  assert.equal(out.numberOfElements(), 0);
  assert.equal(out.getFirstAction(), null);
  assert.equal(out.getMaxDelay(), 0);

  out.parseEventAction('a,Use,,1,-1');
  out.parseEventAction('b,Use,,2.5,-1');
  assert.equal(out.numberOfElements(), 2);
  assert.equal(out.getFirstAction().target, 'b', 'AddEventAction 头插：后解析的排前面');
  assert.deepEqual(out.getActionList().map((action) => action.target), ['b', 'a']);
  assert.equal(out.getMaxDelay(), 2.5);

  const first = out.getFirstAction();
  out.removeEventAction(first);
  assert.equal(out.numberOfElements(), 1);
  assert.equal(out.getFirstAction().target, 'a');
  out.removeEventAction(new EventAction('x,Use,,0,-1'));
  assert.equal(out.numberOfElements(), 1, '移除未登记 action 不误删');

  assert.equal(out.currentValue().fieldType(), FIELD_VOID, '输出默认参数是 VOID');
  out.addEventAction(new EventAction('c,Use,,0,-1'));
  assert.equal(out.getFirstAction().target, 'c');
  out.deleteAllElements();
  assert.equal(out.numberOfElements(), 0);
});

test('entity-io: FireOutput 按 timesToFire 递减并当场删除，-1 永不删除', () => {
  const once = new EntityOutput();
  once.parseEventAction('dst,Use,,0,2');
  assert.equal(once.getFirstAction().timesToFire, 2);
  once.fireOutput(Variant.void(), null, null);
  assert.equal(once.numberOfElements(), 1);
  assert.equal(once.getFirstAction().timesToFire, 1);
  once.fireOutput(Variant.void(), null, null);
  assert.equal(once.numberOfElements(), 0, '次数用尽的动作在 fire 当场移除');

  const forever = new EntityOutput();
  forever.parseEventAction('dst,Use,,0,-1');
  for (let i = 0; i < 3; i += 1) forever.fireOutput(Variant.void(), null, null);
  assert.equal(forever.numberOfElements(), 1);
  assert.equal(forever.getFirstAction().timesToFire, -1);

  const mixed = new EntityOutput();
  mixed.parseEventAction('finite,Use,,0,1');
  mixed.parseEventAction('infinite,Use,,0,-1');
  mixed.fireOutput(Variant.void(), null, null);
  assert.equal(mixed.numberOfElements(), 1, '只删除有次数的那条');
  assert.equal(mixed.getFirstAction().target, 'infinite');
});

test('entity-io: OutputTyped/makeOutput/fireTyped 按声明类型读写', () => {
  assert.ok(makeOutput('event') instanceof OutputEvent);
  assert.ok(makeOutput('nonsense') instanceof OutputEvent, '未知 kind 落 OutputEvent');
  assert.ok(makeOutput('float') instanceof OutputTyped);

  const floatOut = makeOutput('float');
  floatOut.init('2.5');
  assert.equal(floatOut.get(), 2.5);
  fireTyped(floatOut, 7, null, null);
  assert.equal(floatOut.get(), 7, 'fireTyped 对 OutputTyped 走 set');

  const intOut = makeOutput('int');
  intOut.init('7abc');
  assert.equal(intOut.get(), 7, 'int 输出 init 走 atoi');
  const stringOut = makeOutput('string');
  stringOut.init(42);
  assert.equal(stringOut.get(), '42');
  const vectorOut = makeOutput('vector');
  vectorOut.init([1, 2, 3]);
  assert.deepEqual(vectorOut.get(), [1, 2, 3]);
  const colorOut = makeOutput('color32');
  colorOut.init({ r: 1, g: 2, b: 3 });
  assert.deepEqual(colorOut.get(), { r: 1, g: 2, b: 3, a: 255 });
  const ref = { targetname: 'ent_a', classname: 'info_target' };
  const handleOut = makeOutput('ehandle');
  handleOut.init(ref);
  assert.equal(handleOut.get(), ref);
  const boolOut = new OutputTyped(FIELD_BOOLEAN);
  boolOut.init(1);
  assert.equal(boolOut.get(), true);

  const variantOut = makeOutput('variant');
  variantOut.init('hello');
  assert.equal(variantOut.get().fieldType(), FIELD_VOID, 'variant 输出没有 Set 分支，落 VOID');

  const plainOut = new EntityOutput();
  plainOut.parseEventAction('dst,Use,,0,-1');
  fireTyped(plainOut, 'whatever', null, null);
  assert.ok(plainOut.getFirstAction(), 'fireTyped 派发不清空动作列表');
});

test('entity-io: FireOutput 延迟不对称——参数覆盖只取 ev.delay，无覆盖叠加 fDelay', () => {
  const { sys } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src', 'OnTrigger#1', 'dst,Kill,hello,1.5,1', 'OnTrigger#2', 'dst,Kill,,1.5,-1'],
    ['classname', 'info_target', 'targetname', 'dst'],
  ]);
  try {
    const relay = sys.getEntity(0);
    assert.ok(relay);
    const out = relay.output('OnTrigger');
    assert.ok(out);
    assert.equal(out.numberOfElements(), 2);
    const pending = out.getActionList().map((action) => ({
      idStamp: action.idStamp,
      parameter: action.parameter,
    }));
    assert.deepEqual(pending.map((entry) => entry.parameter), [null, 'hello'], '头插后 #2 在前');

    relay.fire('OnTrigger', null, null, 2);
    const queued = sys.eventQueue.snapshot();
    assert.equal(queued.length, 2);
    const override = queued.find((event) => event.value.fieldType() === FIELD_STRING);
    const inherit = queued.find((event) => event.value.fieldType() === FIELD_VOID);
    assert.ok(override, '参数覆盖事件的值类型是 FIELD_STRING');
    assert.ok(inherit, '无参数事件沿用 FIELD_VOID');
    assert.equal(override.targetName, 'dst');
    assert.equal(override.targetInput, 'Kill');
    assert.equal(override.value.string(), 'hello');
    assert.equal(override.fireTime, 1.5, '参数覆盖分支只取 ev.delay，丢弃 fDelay=2');
    assert.equal(override.outputID, pending[1].idStamp);
    assert.equal(inherit.fireTime, 3.5, '无参数分支 = ev.delay + fDelay');
    assert.equal(inherit.outputID, pending[0].idStamp);
    assert.equal(out.numberOfElements(), 1, 'times=1 的动作触发后立即删除');
    assert.equal(out.getFirstAction().timesToFire, EVENT_FIRE_ALWAYS);
  } finally {
    sys.dispose();
  }
});

test('entity-io: 通配符 targetname 由事件队列遍历全部同名匹配', () => {
  const { sys } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src', 'OnTrigger', 'foo*,Kill,,0,-1'],
    ['classname', 'info_target', 'targetname', 'foo1'],
    ['classname', 'info_target', 'targetname', 'foo2'],
    ['classname', 'info_target', 'targetname', 'bar'],
  ]);
  try {
    sys.getEntity(0).fire('OnTrigger', null, null);
    assert.equal(sys.eventQueue.pendingCount, 1);
    const event = sys.eventQueue.snapshot()[0];
    assert.equal(event.targetName, 'foo*', '通配符原样入队，展开在 ServiceEvents');
    assert.equal(event.targetInput, 'Kill');
    const processed = sys.frame(0.01);
    assert.equal(processed, 1);
    assert.equal(sys.eventQueue.pendingCount, 0);
    assert.equal(sys.getEntity(1), undefined, 'foo1 被 Kill');
    assert.equal(sys.getEntity(2), undefined, 'foo2 被 Kill');
    assert.ok(sys.getEntity(3), 'bar 不匹配 foo* 不受影响');
  } finally {
    sys.dispose();
  }
});

test('entity-io: 负延迟原样入队并在下一次 ServiceEvents 立即派发，非数字延迟落 0', () => {
  const { sys } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src', 'OnTrigger#1', 'dst,Kill,,-2,-1', 'OnTrigger#2', 'dst,Kill,,abc,-1'],
    ['classname', 'info_target', 'targetname', 'dst'],
  ]);
  try {
    const out = sys.getEntity(0).output('OnTrigger');
    assert.ok(out);
    const delays = out.getActionList().map((action) => action.delay);
    assert.deepEqual(delays, [0, -2], '头插后 [#2 delay=atof(abc)=0, #1 delay=-2]');
    sys.getEntity(0).fire('OnTrigger', null, null);
    const queued = sys.eventQueue.snapshot();
    assert.deepEqual(queued.map((event) => event.fireTime), [-2, 0]);
    sys.frame(0);
    assert.equal(sys.eventQueue.pendingCount, 0);
    assert.equal(sys.getEntity(1), undefined, '负延迟事件在下一次 ServiceEvents 立即派发');
  } finally {
    sys.dispose();
  }
});

test('point-template: preserved names keep buttons and particles on their own instance', () => {
  const { sys } = s6Load([
    ['classname', 'point_template', 'targetname', 'kit', 'spawnflags', '2',
      'Template01', 'button', 'Template02', 'glow', 'Template03', 'carrier'],
    ['classname', 'func_button', 'targetname', 'button', 'parentname', 'carrier'],
    ['classname', 'info_particle_system', 'targetname', 'glow', 'parentname', 'button'],
    ['classname', 'weapon_elite', 'targetname', 'carrier'],
  ]);
  try {
    sys.acceptInputOn('kit', 'ForceSpawn');
    sys.acceptInputOn('kit', 'ForceSpawn');
    const instances = name => sys.entList.entities.filter(e => e.targetname === name && !e.markedForDeletion);
    const carriers = instances('carrier'), buttons = instances('button'), glows = instances('glow');
    assert.equal(carriers.length, 2);
    assert.equal(buttons[1].moveParent()?.index, carriers[1].index);
    assert.equal(glows[1].moveParent()?.index, buttons[1].index);
    carriers[0].acceptInput('KillHierarchy', null, null, Variant.void(), 0);
    assert.ok(glows[0].markedForDeletion && !glows[1].markedForDeletion);
  } finally {
    sys.dispose();
  }
});

test('point-template: ForceSpawnAtEntityOrigin 按本次触发上下文解析锚点', () => {
  const { sys } = s6Load([
    ['classname', 'point_template', 'targetname', 'template', 'Template01', 'field'],
    ['classname', 'trigger_hurt', 'targetname', 'field', 'origin', '0 0 36'],
    ['classname', 'env_entity_maker', 'targetname', 'maker', 'EntityTemplate', 'template'],
    ['classname', 'info_target', 'targetname', 'actor', 'origin', '5 12 100'],
    ['classname', 'logic_relay', 'targetname', 'source', 'origin', '29 40 150'],
  ]);
  try {
    for (const [anchor, suffix, pos] of [['!activator', '0001', [12, 136, 5]], ['!caller', '0002', [40, 186, 29]]]) {
      sys.acceptInputOn('maker', 'ForceSpawnAtEntityOrigin', Variant.fromString(anchor), sys.getEntity(3), sys.getEntity(4));
      assert.deepEqual(sys.entList.findFirstByName('field&' + suffix).origin, pos);
    }
  } finally {
    sys.dispose();
  }
});

test('point-template: Template01..16 蓝图登记，母版摘除与 ForceSpawn 动态克隆', () => {
  const { sys, calls } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src', 'OnTrigger', 'tmpl,ForceSpawn,,0,-1'],
    ['classname', 'point_template', 'targetname', 'tmpl', 'Template01', 'grp*', 'Template16', 'tri'],
    ['classname', 'func_brush', 'targetname', 'grp_a'],
    ['classname', 'func_brush', 'targetname', 'grp_b'],
    ['classname', 'trigger_multiple', 'targetname', 'tri'],
  ]);
  try {
    const stats = sys.templateStats();
    assert.deepEqual(stats.managed, ['tmpl']);
    assert.deepEqual(stats.skippedMultiSite, []);
    assert.deepEqual(stats.skippedKeepMembers, []);
    assert.equal(stats.managedMembers, 3);
    assert.equal(stats.suppressedBrushes, 2);
    assert.equal(stats.suppressedMembers, 3);
    assert.deepEqual(sys.suppressedBrushIndices(), [2, 3]);
    assert.equal(sys.entList.findFirstByName('grp_a'), null, '母版已从 entList 摘除');
    assert.deepEqual(calls.brushEnabled, [[2, false], [3, false]]);

    assert.equal(sys.acceptInputOn('tmpl', 'ForceSpawn'), 1);
    const cA = sys.entList.findFirstByName('grp_a&0001');
    const cB = sys.entList.findFirstByName('grp_b&0001');
    const cTri = sys.entList.findFirstByName('tri&0001');
    assert.ok(cA && !cA.disabled && cA.getBool('brushOn', true));
    assert.ok(cB && !cB.disabled && cB.getBool('brushOn', true));
    assert.ok(cTri && !cTri.disabled && cTri.triggerSolidFlag);
    assert.equal(calls.brushCloned.length, 2);
  } finally {
    sys.dispose();
  }
});

test('point_template: 外部层级清理只回退到唯一克隆，普通输入和多实例不串联', () => {
  const raw = { posX: 500, posY: 500, posZ: 500, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({
      entities_text: [
        ['classname', 'worldspawn'],
        ['classname', 'point_template', 'targetname', 'tpl', 'Template01', 'base', 'Template02', 'fire'],
        ['classname', 'info_target', 'targetname', 'base'],
        ['classname', 'info_particle_system', 'targetname', 'fire', 'parentname', 'base',
          'OnUser1', '!self,Start,,0,-1', 'OnUser1', '!self,Stop,,0.15,-1'],
        ['classname', 'logic_relay', 'targetname', 'cleanup', 'OnTrigger', 'base,KillHierarchy,,0,-1'],
        ['classname', 'info_target', 'targetname', 'literal&0001'],
      ].map(s6Block).join('\n'),
    }), null, 'cleanup');
    const s = gp.system;
    const tick = () => gp.update(0.05, raw);
    s.acceptInputOn('tpl', 'ForceSpawn');
    assert.equal(s.acceptInputOn('literal', 'KillHierarchy'), 0);
    assert.equal(s.acceptInputOn('base', 'Kill'), 0);
    assert.ok(s.entList.findFirstByName('base&0001'));
    s.acceptInputOn('tpl', 'ForceSpawn');
    s.acceptInputOn('cleanup', 'Trigger');
    tick();
    assert.ok(s.entList.findFirstByName('base&0001'));
    assert.ok(s.entList.findFirstByName('base&0002'));
    s.acceptInputOn('fire&0001', 'FireUser1');
    s.acceptInputOn('base&0001', 'KillHierarchy');
    tick();
    assert.equal(s.entList.findFirstByName('fire&0001'), null);
    assert.ok(s.entList.findFirstByName('fire&0002'));
    s.acceptInputOn('fire&0002', 'FireUser1');
    s.queueInput('BASE', 'KillHierarchy');
    tick();
    assert.ok(s.entList.findFirstByName('fire&0002')?.getBool('particleactive', false));
    for (let i = 0; i < 4; i++) tick();
    assert.equal(s.entList.findFirstByName('base&0002'), null);
    assert.equal(s.entList.findFirstByName('fire&0002'), null);
  } finally { gp.dispose(); }
});

test('point_template: 两组测量装置分别移动自己的伤害体，外部参照保持共享', () => {
  const raw = { posX: 500, posY: 500, posZ: 500, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({
      entities_text: [
        ['classname', 'worldspawn'],
        ['classname', 'point_template', 'targetname', 'tpl', 'Template01', 'tip', 'Template02', 'hurt', 'Template03', 'measure'],
        ['classname', 'info_target', 'targetname', 'tip', 'origin', '0 0 0'],
        ['classname', 'trigger_hurt', 'targetname', 'hurt', 'model', '*1', 'origin', '0 0 0'],
        ['classname', 'logic_measure_movement', 'targetname', 'measure', 'MeasureTarget', 'tip', 'MeasureReference', 'measure', 'Target', 'hurt', 'TargetReference', 'external', 'origin', '0 0 0'],
        ['classname', 'info_target', 'targetname', 'external', 'origin', '0 0 10'],
      ].map(s6Block).join('\n'),
      volumes: [{ index: 3, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-1,-1,-1], maxs: [1,1,1], planes: [] }] }],
    }), null, 'measure');
    for (const suffix of ['&0001', '&0002']) {
      gp.system.acceptInputOn('tpl', 'ForceSpawn');
      const m = gp.system.entList.findFirstByName('measure' + suffix);
      assert.equal(m.getString('MeasureTarget'), 'tip' + suffix);
      assert.equal(m.getString('MeasureReference'), 'measure' + suffix);
      assert.equal(m.getString('TargetReference'), 'external');
      gp.system.entList.findFirstByName('tip' + suffix).origin[1] = suffix === '&0001' ? 20 : 50;
    }
    for (let i = 0; i < 5; i++) gp.update(0.025, raw);
    for (const [suffix, y] of [['&0001', 30], ['&0002', 60]]) {
      const hurt = gp.system.entList.findFirstByName('hurt' + suffix);
      assert.equal(hurt.origin[1], y);
      assert.equal(hurt.volumes[0].mins[1], y - 1);
    }
  } finally { gp.dispose(); }
});

test('point-template: CreateInstance 刚体变换（env_entity_maker 的角度 + anchor 动态旋转，含 volume）', () => {
  const { host } = createRecordingHost();
  const sys = new EntitySystem({ host });
  const io = {
    entities_text: [
      ['classname', 'point_template', 'targetname', 'tpl_rot', 'origin', '0 0 0', 'Template01', 'm_rot'],
      ['classname', 'func_brush', 'targetname', 'm_rot', 'origin', '10 0 0', 'angles', '0 0 0'],
      ['classname', 'env_entity_maker', 'targetname', 'mk_rot', 'EntityTemplate', 'tpl_rot', 'origin', '0 0 0', 'angles', '0 90 0'],
      ['classname', 'info_target', 'targetname', 'anchor_rot', 'origin', '0 0 0', 'angles', '0 90 0'],
      ['classname', 'env_entity_maker', 'targetname', 'mk_anchor', 'EntityTemplate', 'tpl_rot', 'origin', '0 0 0'],
    ].map(s6Block).join('\n'),
    volumes: [{ index: 1, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-1, -1, 9], maxs: [1, 1, 12], planes: [] }] }],
  };
  try {
    sys.load(io);
    // Source env_entity_maker::SpawnEntity：maker 的绝对 angles 是 spawnAngles；模板角度为 0。
    assert.equal(sys.acceptInputOn('mk_rot', 'ForceSpawn'), 1);
    const c = sys.entList.findFirstByName('m_rot&0001');
    assert.ok(c);
    assert.deepEqual(c.origin.map((n) => (Math.round(n * 1000) / 1000) || 0), [10, 0, 0], 'yaw 90：源 X 转到 world X');
    assert.deepEqual(c.angles.map((n) => (Math.round(n * 1000) / 1000) || 0), [0, 90, 0], '克隆体 angles = Qdelta * Qmember');
    assert.deepEqual(c.volumes[0].mins.map((n) => (Math.round(n * 1000) / 1000) || 0), [9, -1, -1], 'volume 随刚体变换');
    assert.deepEqual(c.volumes[0].maxs.map((n) => (Math.round(n * 1000) / 1000) || 0), [12, 1, 1], 'volume 随刚体变换');

    // ForceSpawnAtEntityOrigin 用 anchor 的有效角度；再叠加实体上由 func_rotating 传播的动态增量。
    assert.equal(sys.acceptInputOn('mk_anchor', 'ForceSpawnAtEntityOrigin', Variant.fromString('anchor_rot')), 1);
    const c2 = sys.entList.findFirstByName('m_rot&0002');
    assert.ok(c2);
    assert.deepEqual(c2.origin.map((n) => Math.round(n)), [10, 0, 0]);
    sys.getEntity(sys.entList.findFirstByName('anchor_rot').index).set('brushRotationRad', [0, Math.PI / 2, 0]);
    assert.equal(sys.acceptInputOn('mk_anchor', 'ForceSpawnAtEntityOrigin', Variant.fromString('anchor_rot')), 1);
    const c3 = sys.entList.findFirstByName('m_rot&0003');
    assert.ok(c3);
    assert.deepEqual(c3.origin.map((n) => (Math.round(n * 1000) / 1000) || 0), [0, 0, -10], 'anchor yaw 90 + 动态 yaw 90 -> 总 yaw 180');
  } finally {
    sys.dispose();
  }
});

test('coords: brush rotation stays on the short arc across XYZ branch changes', async () => {
  const { interpolateBrushEuler, threeEulerToWorldQuat, worldQuatRotate, worldQuatToThreeEuler } = await loadTsBundle('src/ts-shared/coords.ts', 'coords-branch');
  for (const yaw of [Math.PI / 2, -Math.PI / 2, Math.PI]) {
    const pose = y => worldQuatToThreeEuler(threeEulerToWorldQuat([0, y, 0]));
    const mid = interpolateBrushEuler(pose(yaw - 0.02), pose(yaw + 0.02), 0.5);
    const [x,y,z] = worldQuatRotate(threeEulerToWorldQuat(mid), [0, 0, 1]);
    assert.ok(Math.hypot(x - Math.sin(yaw), y, z - Math.cos(yaw)) < 1e-6);
  }
  assert.ok(Math.abs(interpolateBrushEuler([3.13, 0, 0], [-3.13, 0, 0], 0.5)[0]) > 3.14);
});
test('coords: Source angles ↔ world quaternion ↔ three XYZ 欧拉的刚体等式', async () => {
  const { sourceAnglesToWorldQuat, worldQuatRotate, worldQuatToSourceAngles, threeEulerToWorldQuat, worldQuatToThreeEuler } = await loadTsBundle('src/ts-shared/coords.ts', 'coords-rigid');
  const forward = worldQuatRotate(sourceAnglesToWorldQuat([0, 90, 0]), [0, 0, 1]);
  assert.ok(Math.abs(forward[0] - 1) < 1e-6 && Math.abs(forward[1]) < 1e-6 && Math.abs(forward[2]) < 1e-6, 'yaw+90 将 Source +X 转到 world +X');
  for (const a of [[0, 90, 0], [10, 20, 30], [0, -135, 0], [-45, 170, 20]]) {
    const back = worldQuatToSourceAngles(sourceAnglesToWorldQuat(a));
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(back[i] - a[i]) < 1e-5, `Source angles 往返: ${a} → ${back}`);
  }
  const q = threeEulerToWorldQuat([0.3, -0.8, 0.2]);
  const v = worldQuatRotate(q, [2, 3, 4]);
  const e = worldQuatToThreeEuler(q);
  const v2 = worldQuatRotate(threeEulerToWorldQuat(e), [2, 3, 4]);
  assert.ok(Math.hypot(v[0] - v2[0], v[1] - v2[1], v[2] - v2[2]) < 1e-5, 'three XYZ 欧拉 ↔ 四元数同一旋转');
});
test('point-template: spawnflags bit0 保留原件且可克隆，多站点与无站点模板按蓝图处理', () => {
  const { sys, calls } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src_keep', 'OnTrigger', 'tmpl_keep,ForceSpawn,,0,-1'],
    ['classname', 'point_template', 'targetname', 'tmpl_keep', 'Template01', 'm1', 'spawnflags', '1'],
    ['classname', 'func_brush', 'targetname', 'm1'],
    ['classname', 'logic_relay', 'targetname', 'src_multi_a', 'OnTrigger', 'tmpl_multi,ForceSpawn,,0,-1'],
    ['classname', 'logic_relay', 'targetname', 'src_multi_b', 'OnTrigger', 'tmpl_multi,ForceSpawn,,0,-1'],
    ['classname', 'point_template', 'targetname', 'tmpl_multi', 'Template01', 'm2'],
    ['classname', 'func_brush', 'targetname', 'm2'],
    ['classname', 'point_template', 'targetname', 'tmpl_none', 'Template01', 'm3'],
    ['classname', 'func_brush', 'targetname', 'm3'],
  ]);
  try {
    const stats = sys.templateStats();
    assert.deepEqual(stats.managed, ['tmpl_keep', 'tmpl_multi', 'tmpl_none']);
    assert.deepEqual(stats.skippedKeepMembers, ['tmpl_keep']);
    assert.deepEqual(stats.skippedMultiSite, []);
    assert.equal(stats.managedMembers, 3);
    assert.equal(stats.suppressedBrushes, 2);
    assert.deepEqual(calls.brushEnabled, [[6, false], [8, false]]);
    assert.equal(sys.getEntity(2).disabled, false, 'bit0 原件保持在世界且可见');
    assert.equal(sys.acceptInputOn('tmpl_keep', 'ForceSpawn'), 1);
    assert.ok(sys.entList.findFirstByName('m1&0001'), 'bit0 模板也可克隆');
  } finally {
    sys.dispose();
  }
});

test('point-template: 克隆体继承 StartDisabled 出生状态', () => {
  const { sys, calls } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src', 'OnTrigger', 'tmpl,ForceSpawn,,0,-1'],
    ['classname', 'point_template', 'targetname', 'tmpl', 'Template01', 'b1', 'Template02', 't1'],
    ['classname', 'func_brush', 'targetname', 'b1', 'StartDisabled', '1'],
    ['classname', 'trigger_multiple', 'targetname', 't1', 'StartDisabled', '1'],
  ]);
  try {
    assert.equal(sys.acceptInputOn('tmpl', 'ForceSpawn'), 1);
    const brush = sys.entList.findFirstByName('b1&0001');
    const trigger = sys.entList.findFirstByName('t1&0001');
    assert.ok(brush && brush.disabled === true, 'StartDisabled 克隆体出生即关');
    assert.equal(brush.getBool('brushOn'), false);
    assert.ok(trigger && trigger.disabled === true);
    assert.equal(trigger.triggerSolidFlag, false);
    assert.ok(calls.brushEnabled.some((c) => c[0] === brush.index && c[1] === false));
  } finally {
    sys.dispose();
  }
});

test('point-template: 循环引用的模板互相登记蓝图，ForceSpawn 不死循环', () => {
  const { sys } = s6Load([
    ['classname', 'point_template', 'targetname', 'self_tpl', 'Template01', 'self_*'],
    ['classname', 'func_brush', 'targetname', 'self_child'],
    ['classname', 'point_template', 'targetname', 'tmpl_a', 'spawnflags', '1', 'Template01', 'tmpl_b'],
    ['classname', 'point_template', 'targetname', 'tmpl_b', 'spawnflags', '1', 'Template01', 'tmpl_a'],
  ]);
  try {
    const stats = sys.templateStats();
    assert.deepEqual(stats.managed, ['self_tpl', 'tmpl_a', 'tmpl_b']);
    assert.ok(sys.entList.findFirstByName('self_tpl'), '自身不被通配符误摘除');
    assert.equal(sys.acceptInputOn('self_tpl', 'ForceSpawn'), 1);
    assert.ok(sys.entList.findFirstByName('self_child&0001'));

    assert.equal(sys.acceptInputOn('tmpl_a', 'ForceSpawn'), 1);
    const clonedB = sys.entList.findFirstByName('tmpl_b&0002');
    assert.ok(clonedB);
    clonedB.acceptInput('ForceSpawn', null, null, Variant.void(), 0);
    assert.ok(sys.entList.findFirstByName('tmpl_a&0003'));
  } finally {
    sys.dispose();
  }
});

test('point-template: 同名多实体全部登记，env_entity_maker AUTOSPAWN 立即克隆', () => {
  const { sys, calls } = s6Load([
    ['classname', 'logic_relay', 'targetname', 'src_dup', 'OnTrigger', 'tmpl_dup,ForceSpawn,,0,-1'],
    ['classname', 'point_template', 'targetname', 'tmpl_dup', 'Template01', 'dup'],
    ['classname', 'func_brush', 'targetname', 'dup'],
    ['classname', 'func_brush', 'targetname', 'dup'],
    ['classname', 'logic_relay', 'targetname', 'src_maker', 'OnTrigger', 'maker,ForceSpawn,,0,-1'],
    ['classname', 'env_entity_maker', 'targetname', 'maker', 'EntityTemplate', 'tmpl_maker'],
    ['classname', 'point_template', 'targetname', 'tmpl_maker', 'Template01', 'mm'],
    ['classname', 'func_brush', 'targetname', 'mm'],
    ['classname', 'logic_relay', 'targetname', 'src_auto', 'OnTrigger', 'maker_auto,ForceSpawn,,0,-1'],
    ['classname', 'env_entity_maker', 'targetname', 'maker_auto', 'EntityTemplate', 'tmpl_auto', 'spawnflags', '1'],
    ['classname', 'point_template', 'targetname', 'tmpl_auto', 'Template01', 'am'],
    ['classname', 'func_brush', 'targetname', 'am'],
  ]);
  try {
    const stats = sys.templateStats();
    assert.deepEqual(stats.managed, ['tmpl_dup', 'tmpl_maker', 'tmpl_auto']);
    assert.equal(stats.managedMembers, 4, '同名两个 dup 都被登记');
    assert.equal(stats.spawnedInstances, 1, 'AUTOSPAWN 在 load 期已克隆 1 批');
    assert.ok(sys.entList.findFirstByName('am&0001'), 'AUTOSPAWN 克隆体已生成');
    assert.equal(calls.brushCloned.length, 1);

    assert.equal(sys.acceptInputOn('tmpl_dup', 'ForceSpawn'), 1);
    assert.equal(calls.brushCloned.length, 3);
  } finally {
    sys.dispose();
  }
});

test('dynamic-entities: parseDynamicEntityIndices 自动纳入 point_template 精确与通配成员', async () => {
  const { parseDynamicEntityIndices } = await loadTsBundle(
    'src/renderer-shared/scene/dynamic-entities.ts',
    { external: ['three'] },
  );
  const blocks = [
    { classname: 'worldspawn' },
    { classname: 'point_template', targetname: 'tpl', template01: 'boss_phys', template02: 'btn_*' },
    { classname: 'func_physbox', targetname: 'boss_phys' },
    { classname: 'func_button', targetname: 'btn_01' },
    { classname: 'func_detail', targetname: 'btn_static' },
  ];
  const indices = parseDynamicEntityIndices(blocks);
  assert.equal(indices.has(0), false);
  assert.equal(indices.has(2), true);
  assert.equal(indices.has(3), true);
  assert.equal(indices.has(4), false, 'func_detail 绝不脱合并');
});

test('brush-entity-visibility: cloneEntityGroup / removeEntityGroup 与 refresh 重放', async () => {
  const { BrushEntityVisibility } = await loadTsBundle(
    'src/renderer-shared/scene/brush-entity-visibility.ts',
  );
  function makeGroup(entityIndex, pos) {
    const children = [];
    const group = {
      name: `vbsp_dyn_ent_${entityIndex}`,
      visible: true,
      parent: null,
      userData: { vbspDynamicEntityGroup: entityIndex },
      position: {
        x: pos[0], y: pos[1], z: pos[2],
        set(x, y, z) { this.x = x; this.y = y; this.z = z; },
      },
      rotation: { x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; } },
      add(c) { c.parent = this; children.push(c); },
      remove(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); },
      traverse(cb) { cb(this); for (const c of children) c.traverse?.(cb) ?? cb(c); },
      clone() {
        return makeGroup(entityIndex, [this.position.x, this.position.y, this.position.z]);
      },
    };
    return group;
  }
  const root = makeGroup(-1, [0, 0, 0]);
  const srcGroup = makeGroup(5, [10, 20, 30]);
  root.add(srcGroup);
  const vis = new BrushEntityVisibility();
  const observed = [];
  vis.setCloneObserver((idx, grp) => observed.push({ idx, grp }));
  vis.build(root);
  vis.setEntityHidden(5, true);
  assert.equal(srcGroup.visible, false);

  const cloned = vis.cloneEntityGroup(5, 100, [100, 0, -10]);
  assert.ok(cloned);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].idx, 100);
  assert.equal(cloned.visible, true, '母版隐藏不影响克隆体');
  assert.equal(cloned.position.x, 110);
  assert.equal(cloned.position.y, 20);
  assert.equal(cloned.position.z, 20);

  vis.setEntityHidden(100, true);
  assert.equal(cloned.visible, false);
  vis.setEntityHidden(100, false);
  assert.equal(cloned.visible, true);

  assert.equal(vis.removeEntityGroup(100), true);
  assert.equal(vis.removeEntityGroup(5), false, '绝不移除原生母版组');
  vis.dispose();
});

test('移动父级同步时保留子转轴的独立角度和孙级公转', () => {
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }),
    getPhys: () => null,
  });
  gp.load(JSON.stringify({ entities_text: [
    '{"classname" "func_movelinear" "targetname" "lift" "origin" "0 0 0" "movedir" "-90 0 0" "speed" "100" "movedistance" "200"}',
    '{"classname" "func_rotating" "targetname" "axis" "origin" "0 0 0" "parentname" "lift" "maxspeed" "90"}',
    '{"classname" "env_smoketrail" "targetname" "tip" "origin" "100 0 0" "parentname" "axis"}',
  ].join('\n'), volumes: [] }));
  gp.system.acceptInputOn('lift', 'Open');
  gp.system.acceptInputOn('axis', 'StartForward');
  for (let i = 0; i < 50; i++) gp.update(0.02);
  const [x, y, z] = gp.system.entList.findFirstByName('tip').origin;
  assert.ok(Math.abs(x) > 98 && y > 95 && Math.abs(z) < 6, JSON.stringify([x, y, z]));
  gp.dispose();
});

test('保留同名的模板实例分别沿自己的轨道运动，行程按模拟时间计算', () => {
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }),
    getPhys: () => null,
  });
  gp.load(JSON.stringify({ entities_text: [
    '{"classname" "point_template" "targetname" "tpl" "spawnflags" "2" "Template01" "start" "Template02" "end" "Template03" "train"}',
    '{"classname" "path_track" "targetname" "start" "origin" "0 0 0" "target" "end"}',
    '{"classname" "path_track" "targetname" "end" "origin" "0 0 200"}',
    '{"classname" "func_tracktrain" "targetname" "train" "target" "start" "speed" "100"}',
    '{"classname" "env_entity_maker" "targetname" "left" "EntityTemplate" "tpl" "origin" "0 50 0"}',
    '{"classname" "env_entity_maker" "targetname" "right" "EntityTemplate" "tpl" "origin" "0 150 0"}',
  ].join('\n'), volumes: [] }));
  for (const name of ['left', 'right']) gp.system.acceptInputOn(name, 'ForceSpawn');
  gp.system.acceptInputOn('train', 'StartForward');
  for (let i = 0; i < 10; i++) gp.update(0.05);
  const trains = gp.system.entList.entities.filter(e => e.targetname === 'train' && !e.markedForDeletion);
  assert.deepEqual(trains.map(e => e.origin.map(Math.round)), [[50, 50, 0], [150, 50, 0]]);
  gp.dispose();
});

test('entity-gameplay: brush:clone / brush:remove 与物理实例重建重放顺序', async () => {
  const ops = [];
  const removed = [];
  let phys = {
    clone_brush_entity: (src, dst, x, y, z) => { ops.push(`clone:${src}->${dst}:${x},${y},${z}`); return 1; },
    remove_brush_entity: (e) => { ops.push(`remove:${e}`); return 1; },
    set_brush_solid: (e, s) => { ops.push(`solid:${e}:${s}`); return true; },
    set_brush_offset: (e, x, y, z) => { ops.push(`offset:${e}:${x},${y},${z}`); return 1; },
  };
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }),
    getPhys: () => phys,
    onBrushRemove: index => removed.push(index),
  });
  const io = JSON.stringify({
    entities_text: [
      '{"classname" "point_template" "targetname" "tpl" "origin" "0 0 0" "Template01" "b1"}',
      '{"classname" "func_brush" "targetname" "b1" "origin" "0 0 0"}',
      '{"classname" "env_entity_maker" "targetname" "mk" "EntityTemplate" "tpl" "origin" "50 0 0"}',
    ].join('\n'),
    volumes: [],
  });
  gp.load(io);
  gp.system.acceptInputOn('mk', 'ForceSpawn');
  gp.update(0.016);
  const cloneIdx = ops.findIndex((s) => s.startsWith('clone:'));
  assert.ok(cloneIdx >= 0, '已触发 clone_brush_entity');

  // 模拟物理实例重建：先重放 clone，再重放 solid/offset
  ops.length = 0;
  phys = { ...phys };
  gp.update(0.016);
  const replayCloneIdx = ops.findIndex((s) => s.startsWith('clone:'));
  assert.ok(replayCloneIdx >= 0, '物理重建时重放 clone_brush_entity');
  for (const action of ['resetCurrentStage', 'startNextRound', 'restartMap']) {
    if (!gp.brushClones.size) gp.system.acceptInputOn('mk', 'ForceSpawn');
    const ids = [...gp.brushClones.keys()];
    assert.ok(ids.length > 0);
    ops.length = 0;
    removed.length = 0;
    assert.equal(gp[action](), true);
    assert.deepEqual(removed, ids, action);
    assert.deepEqual(ops.filter(op => op.startsWith('remove:')), ids.map(id => 'remove:' + id), action);
    assert.equal(gp.brushClones.size, 0);
  }
  gp.dispose();
});


// ── brush 实体显隐/位移 与 lasers 收集/裁剪/射线 ──
const { BrushEntityVisibility } = await loadTsBundle(
  'src/renderer-shared/scene/brush-entity-visibility.ts',
  'brush-entity-visibility-unit',
);
const { collectLaserBeams, raycastSolidFraction, LaserBeams } = await loadTsBundle(
  'src/renderer-shared/scene/lasers.ts',
  'renderer-lasers-unit',
);

/** 造一张 12 个顶点 / 12 个 index 的合并几何：前 6 个 index 属实体 10，后 6 个属实体 20。 */
function s7BrushScene() {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      10, 10, 10, 11, 10, 10, 10, 11, 10,
      20, 20, 20, 21, 20, 20, 20, 21, 20,
      30, 30, 30, 31, 30, 30, 30, 31, 30,
    ]), 3),
  );
  geometry.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  geometry.userData.websurfMergeSourceTable = {
    ranges: [
      { start: 0, count: 6, meshName: 'brush_10' },
      { start: 6, count: 6, meshName: 'brush_20' },
    ],
  };
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  const root = new THREE.Group();
  root.add(mesh);
  return { root, geometry, mesh };
}

/** 交错顶点缓冲（stride=5：xyz + uv）：用于验证隐藏/位移不能把 `.array` 当平铺 xyz。 */
function s7InterleavedBrushScene(indexed = false) {
  const values = [];
  for (let i = 0; i < 12; i += 1) {
    values.push(i * 10, i * 10 + 1, i * 10 + 2, i / 100, i / 50);
  }
  const buffer = new THREE.InterleavedBuffer(new Float32Array(values), 5);
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.InterleavedBufferAttribute(buffer, 3, 0);
  const uv = new THREE.InterleavedBufferAttribute(buffer, 2, 3);
  geometry.setAttribute('position', position);
  geometry.setAttribute('uv', uv);
  geometry.userData.websurfMergeSourceTable = {
    ranges: [
      { start: 0, count: 6, meshName: 'brush_10' },
      { start: 6, count: 6, meshName: 'brush_20' },
    ],
  };
  if (indexed) {
    geometry.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  }
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
  const root = new THREE.Group();
  root.add(mesh);
  return { root, geometry, mesh, buffer, position, uv };
}

/** 读取交错 position 的 [x,y,z] 元组，绕过 `.array` 平铺布局。 */
function s7ReadPositions(attribute, count) {
  const positions = [];
  for (let i = 0; i < count; i += 1) {
    positions.push([attribute.getX(i), attribute.getY(i), attribute.getZ(i)]);
  }
  return positions;
}

function s7AssertUvUntouched(uv, originalValues) {
  for (let i = 0; i < 12; i += 1) {
    assert.equal(uv.getX(i), originalValues[i * 5 + 3]);
    assert.equal(uv.getY(i), originalValues[i * 5 + 4]);
  }
}

/** 由 [键, 值] 对数组拼 VMF 实体文本（每行一对 "k" "v"）。 */
function s7EntityText(blocks) {
  const nl = String.fromCharCode(10);
  return blocks
    .map((pairs) => '{' + nl + pairs.map(([k, v]) => '"' + k + '" "' + v + '"').join(nl) + nl + '}')
    .join(nl);
}

test('brush-entity-visibility: 来源表登记、逐实体隐藏与精确恢复', () => {
  const { root, geometry, mesh } = s7BrushScene();
  const mod = new BrushEntityVisibility();
  const originalIndex = Array.from(geometry.index.array);
  const originalPosition = Array.from(geometry.attributes.position.array);
  try {
    mod.build(root);
    const stats = mod.stats();
    assert.equal(stats.sceneLoaded, true);
    assert.equal(stats.entities, 2);
    assert.equal(stats.groupEntities, 0);
    assert.equal(stats.slots, 2);
    assert.equal(stats.triangles, 4);
    assert.equal(stats.indexSlots, 2, "有 index 缓冲时按 index 区间登记");
    assert.equal(stats.vertexSlots, 0);
    assert.equal(stats.tablesAccepted, 1);
    assert.equal(stats.skippedGeometries, 0);
    assert.deepEqual(stats.limitations, []);

    // 实体 10：只折叠自己区间（前 6 个 index），实体 20 的区间必须原样。
    assert.deepEqual(mod.setEntityHidden(10, true), { status: "changed", rebuilt: false, triangles: 2, slots: 1 });
    assert.deepEqual(Array.from(geometry.index.array), [0, 0, 0, 0, 0, 0, 6, 7, 8, 9, 10, 11]);
    assert.deepEqual(Array.from(geometry.attributes.position.array), originalPosition, "隐藏只写 index，不动 position");
    assert.equal(mesh.visible, true, "逐区间路径不切 mesh.visible");
    let after = mod.stats();
    assert.equal(after.hiddenEntities, 1);
    assert.equal(after.hiddenSlots, 1);
    assert.equal(after.hiddenTriangles, 2);
    assert.equal(after.hiddenIndexSlots, 1);
    assert.equal(after.hiddenVertexSlots, 0);
    assert.equal(after.desiredHidden, 1);

    // 重复隐藏同态 → unchanged，不重复备份。
    assert.deepEqual(mod.setEntityHidden(10, true), { status: "unchanged", rebuilt: false });

    // 实体 20：后 6 个 index 归零，实体 10 的区间保持折叠。
    assert.deepEqual(mod.setEntityHidden(20, true), { status: "changed", rebuilt: false, triangles: 2, slots: 1 });
    assert.deepEqual(Array.from(geometry.index.array), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(mod.stats().hiddenEntities, 2);

    // 恢复实体 10：逐元素写回备份，实体 20 仍折叠。
    assert.deepEqual(mod.setEntityHidden(10, false), { status: "changed", rebuilt: false, triangles: 2, slots: 1 });
    assert.deepEqual(Array.from(geometry.index.array), [0, 1, 2, 3, 4, 5, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(Array.from(geometry.attributes.position.array), originalPosition);

    assert.deepEqual(mod.setEntityHidden(20, false), { status: "changed", rebuilt: false, triangles: 2, slots: 1 });
    assert.deepEqual(Array.from(geometry.index.array), originalIndex);
    after = mod.stats();
    assert.equal(after.hiddenEntities, 0);
    assert.equal(after.hiddenSlots, 0);
    assert.equal(after.hiddenTriangles, 0);
  } finally {
    mod.dispose();
  }
});

test('brush-entity-visibility: 位移按基准累加，归零无漂移', () => {
  const { root, geometry } = s7BrushScene();
  const mod = new BrushEntityVisibility();
  const originalPosition = Array.from(geometry.attributes.position.array);
  try {
    mod.build(root);
    assert.deepEqual(mod.setEntityOffset(10, [10, 20, 30]), { status: "changed", rebuilt: false, triangles: 2, slots: 1 });
    const moved = Array.from(geometry.attributes.position.array);
    for (let i = 0; i < 18; i += 3) {
      assert.equal(moved[i], originalPosition[i] + 10);
      assert.equal(moved[i + 1], originalPosition[i + 1] + 20);
      assert.equal(moved[i + 2], originalPosition[i + 2] + 30);
    }
    // 实体 20 的顶点不受影响。
    for (let i = 18; i < 36; i += 1) assert.equal(moved[i], originalPosition[i]);

    // 同值再设置 → unchanged，且不重复叠加。
    assert.deepEqual(mod.setEntityOffset(10, [10, 20, 30]), { status: "unchanged", rebuilt: false });
    assert.deepEqual(Array.from(geometry.attributes.position.array), moved);

    // 归零：基准 + 0 逐分量精确等于原值（无累积误差）。
    assert.deepEqual(mod.setEntityOffset(10, [0, 0, 0]), { status: "changed", rebuilt: false, triangles: 2, slots: 1 });
    assert.deepEqual(Array.from(geometry.attributes.position.array), originalPosition);
  } finally {
    mod.dispose();
  }
});

test('brush-entity-visibility: 未知实体 no-op，dispose 还原全部缓冲', () => {
  const { root, geometry } = s7BrushScene();
  const mod = new BrushEntityVisibility();
  const originalIndex = Array.from(geometry.index.array);
  const originalPosition = Array.from(geometry.attributes.position.array);
  try {
    mod.build(root);
    assert.deepEqual(mod.setEntityHidden(99, true), { status: "unresolved", rebuilt: false });
    assert.deepEqual(mod.setEntityOffset(99, [1, 2, 3]), { status: "unresolved", rebuilt: false });
    assert.equal(mod.stats().unresolvedEvents, 1, "隐藏未命中计数；位移未命中不计数");
    assert.deepEqual(Array.from(geometry.index.array), originalIndex);
    assert.deepEqual(Array.from(geometry.attributes.position.array), originalPosition);

    // 隐藏 + 位移叠在一起后 dispose：index 备份还原，顶点回到基准。
    mod.setEntityHidden(10, true);
    mod.setEntityOffset(10, [5, 6, 7]);
    mod.setEntityHidden(20, true);
    mod.dispose();
    assert.deepEqual(Array.from(geometry.index.array), originalIndex);
    assert.deepEqual(Array.from(geometry.attributes.position.array), originalPosition);
    const stats = mod.stats();
    assert.equal(stats.sceneLoaded, false);
    assert.equal(stats.entities, 0);
    assert.equal(stats.hiddenEntities, 0);
    assert.equal(stats.unresolvedEvents, 0);
  } finally {
    mod.dispose();
  }
});

test('brush-entity-visibility: 缺 sceneRoot 只记录限制不抛错', () => {
  const mod = new BrushEntityVisibility();
  try {
    mod.build(undefined);
    const stats = mod.stats();
    assert.equal(stats.sceneLoaded, false);
    assert.equal(stats.entities, 0);
    assert.equal(stats.limitations.length, 1);
    assert.match(stats.limitations[0], /sceneRoot/);
    assert.deepEqual(mod.setEntityHidden(1, true), { status: "unresolved", rebuilt: false });
  } finally {
    mod.dispose();
  }
});

test('brush-entity-visibility: 非索引交错 position 按 stride 隐藏/恢复/位移，uv 不被破坏', () => {
  const { root, buffer, position, uv } = s7InterleavedBrushScene();
  const originalValues = Array.from(buffer.array);
  const originalPositions = s7ReadPositions(position, 12);
  const mod = new BrushEntityVisibility();
  try {
    mod.build(root);
    assert.equal(mod.stats().vertexSlots, 2);
    assert.equal(mod.stats().indexSlots, 0);

    assert.equal(mod.setEntityHidden(10, true).status, 'changed');
    const hidden = s7ReadPositions(position, 12);
    for (let i = 0; i < 6; i += 1) assert.deepEqual(hidden[i], originalPositions[0]);
    for (let i = 6; i < 12; i += 1) assert.deepEqual(hidden[i], originalPositions[i]);
    s7AssertUvUntouched(uv, originalValues);

    mod.setEntityOffset(10, [10, 20, 30]);
    assert.deepEqual(position.getX(0), originalPositions[0][0], '隐藏时位移不写缓冲区');
    mod.setEntityHidden(10, false);
    const restoredWithOffset = s7ReadPositions(position, 12);
    for (let i = 0; i < 6; i += 1) {
      assert.deepEqual(restoredWithOffset[i], [
        originalPositions[i][0] + 10,
        originalPositions[i][1] + 20,
        originalPositions[i][2] + 30,
      ]);
    }
    for (let i = 6; i < 12; i += 1) assert.deepEqual(restoredWithOffset[i], originalPositions[i]);
    s7AssertUvUntouched(uv, originalValues);

    mod.setEntityOffset(10, [0, 0, 0]);
    assert.deepEqual(s7ReadPositions(position, 12), originalPositions);

    assert.equal(mod.setEntityHidden(20, true).status, 'changed');
    mod.setEntityOffset(20, [1, 2, 3]);
    mod.dispose();
    assert.deepEqual(Array.from(buffer.array), originalValues, 'dispose 后交错缓冲整体回到原样');
  } finally {
    mod.dispose();
  }
});

test('brush-entity-visibility: PVS vertex 模式交错 position 按原索引顶点隐藏/位移', () => {
  const { root, geometry, mesh, buffer, position, uv } = s7InterleavedBrushScene(true);
  mesh.userData.clusterIndex = { origIndex: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) };
  const originalValues = Array.from(buffer.array);
  const originalPositions = s7ReadPositions(position, 12);
  const mod = new BrushEntityVisibility();
  try {
    mod.build(root);
    assert.equal(mod.stats().vertexSlots, 2);
    assert.equal(mod.stats().indexSlots, 0);
    assert.deepEqual(Array.from(geometry.index.array), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], '隐藏只写 position，不动 index');

    assert.equal(mod.setEntityHidden(10, true).status, 'changed');
    const hidden = s7ReadPositions(position, 12);
    for (let i = 0; i < 6; i += 1) assert.deepEqual(hidden[i], originalPositions[0]);
    for (let i = 6; i < 12; i += 1) assert.deepEqual(hidden[i], originalPositions[i]);
    s7AssertUvUntouched(uv, originalValues);

    mod.setEntityHidden(10, false);
    assert.deepEqual(s7ReadPositions(position, 12), originalPositions);
    mod.setEntityOffset(20, [5, 6, 7]);
    const moved = s7ReadPositions(position, 12);
    for (let i = 0; i < 6; i += 1) assert.deepEqual(moved[i], originalPositions[i]);
    for (let i = 6; i < 12; i += 1) {
      assert.deepEqual(moved[i], [
        originalPositions[i][0] + 5,
        originalPositions[i][1] + 6,
        originalPositions[i][2] + 7,
      ]);
    }
    s7AssertUvUntouched(uv, originalValues);
    mod.setEntityOffset(20, [0, 0, 0]);
    assert.deepEqual(s7ReadPositions(position, 12), originalPositions);
    assert.deepEqual(Array.from(buffer.array), originalValues);
  } finally {
    mod.dispose();
  }
});

test('lasers: collectLaserBeams 过滤、轴映射与宽度/颜色解析', () => {
  const blocks = [
    [
      ["classname", "info_target"],
      ["targetname", "laser_end"],
      ["origin", "100 200 300"],
    ],
    [
      ["classname", "env_laser"],
      ["spawnflags", "1"],
      ["origin", "0 10 20"],
      ["LaserTarget", "laser_end"],
      ["width", "0.5"],
      ["rendercolor", "203 249 254"],
      ["renderamt", "100"],
      ["TextureScroll", "2"],
    ],
    // spawnflags 没有 bit0 → 不发光。
    [["classname", "env_laser"], ["spawnflags", "0"], ["origin", "0 0 0"], ["LaserTarget", "laser_end"]],
    // bit0 以外（bit1）不算开启。
    [["classname", "env_laser"], ["spawnflags", "2"], ["origin", "0 0 0"], ["LaserTarget", "laser_end"]],
    // 缺 LaserTarget、或目标名不存在 → 过滤。
    [["classname", "env_laser"], ["spawnflags", "1"], ["origin", "0 0 0"]],
    [["classname", "env_laser"], ["spawnflags", "1"], ["origin", "0 0 0"], ["LaserTarget", "not_there"]],
  ];
  const beams = collectLaserBeams(JSON.stringify({ entities_text: s7EntityText(blocks) }));
  assert.equal(beams.length, 1);
  const beam = beams[0];
  // Source Z-up (0,10,20) → Y-up 置换 (y,z,x) = (10,20,0)。
  assert.deepEqual([beam.start.x, beam.start.y, beam.start.z], [10, 20, 0]);
  assert.deepEqual([beam.end.x, beam.end.y, beam.end.z], [200, 300, 100]);
  assert.deepEqual([beam.clippedEnd.x, beam.clippedEnd.y, beam.clippedEnd.z], [200, 300, 100], "初始裁剪终点=终点");
  assert.equal(beam.width, 0.5);
  assert.equal(beam.scrollRate, 2);
  const k = 100 / 255;
  const expected = new THREE.Color().setRGB((203 / 255) * k, (249 / 255) * k, (254 / 255) * k, THREE.SRGBColorSpace);
  assert.ok(Math.abs(beam.color.r - expected.r) < 1e-12);
  assert.ok(Math.abs(beam.color.g - expected.g) < 1e-12);
  assert.ok(Math.abs(beam.color.b - expected.b) < 1e-12);

  // 非法 JSON 静默回退空数组；已解析块数组与 JSON 路径同构。
  assert.deepEqual(collectLaserBeams("{oops"), []);
  assert.deepEqual(collectLaserBeams(null), []);
  const parsed = collectLaserBeams([
    { classname: "info_target", targetname: "t", origin: "1 2 3" },
    { classname: "env_laser", spawnflags: "1", origin: "4 5 6", LaserTarget: "t" },
  ]);
  assert.equal(parsed.length, 1);
  assert.deepEqual([parsed[0].start.x, parsed[0].start.y, parsed[0].start.z], [5, 6, 4]);
  assert.deepEqual([parsed[0].end.x, parsed[0].end.y, parsed[0].end.z], [2, 3, 1]);
  assert.equal(parsed[0].width, 1, "缺 width 默认 1");
  assert.equal(parsed[0].scrollRate, 0, "缺 TextureScroll 默认 0");
  assert.ok(Math.abs(parsed[0].color.r - 1) < 1e-12, "缺 rendercolor/renderamt 时按白色满亮");
});

test('lasers: applyClipFractions 按分数截断终点并标记命中材质', () => {
  const makeBeam = (x, length) => {
    const start = new THREE.Vector3(x, 0, 0);
    const end = new THREE.Vector3(x + length, 0, 0);
    return { start, end, clippedEnd: end.clone(), width: 1, scrollRate: 0, color: new THREE.Color(1, 1, 1) };
  };
  const inst = Object.create(LaserBeams.prototype);
  inst.beams = [makeBeam(0, 100), makeBeam(10, 100), makeBeam(20, 100), makeBeam(0, 100)];
  inst.applyClipFractions([0.5, 1.0, 0]);
  assert.equal(inst.beams[0].clippedEnd.x, 49.5, "0.5 → start + dir*(100*0.5-0.5)");
  assert.equal(inst.beams[0].hitMaterial, "(phys)");
  assert.equal(inst.beams[1].clippedEnd.x, 110, "1.0 → 终点原样");
  assert.equal(inst.beams[1].hitMaterial, undefined);
  assert.equal(inst.beams[2].clippedEnd.x, 20, "0 → 起点");
  assert.equal(inst.beams[2].hitMaterial, "(phys)", "frac=0 仍属截断分支（命中面贴着起点）");
  assert.equal(inst.beams[3].clippedEnd.x, 100, "fractions 短于 beams 时多余束保持原终点");

  // 负分数（未命中）走放行分支：终点原样、不标材质。
  const neg = makeBeam(0, 100);
  const instNeg = Object.create(LaserBeams.prototype);
  instNeg.beams = [neg];
  instNeg.applyClipFractions([-0.25]);
  assert.equal(neg.clippedEnd.x, 100);
  assert.equal(neg.hitMaterial, undefined);

  // 极短束（<0.1）不进入分数路径：终点=end，且不标命中。
  const short = makeBeam(0, 0.05);
  const instShort = Object.create(LaserBeams.prototype);
  instShort.beams = [short];
  instShort.applyClipFractions([0.5]);
  assert.equal(short.clippedEnd.x, 0.05);
  assert.equal(short.hitMaterial, undefined);
});

test('lasers: raycastSolidFraction 命中比例与非实心/不可见/掠射放行', () => {
  const start = new THREE.Vector3(0, 0, 100);
  const end = new THREE.Vector3(0, 0, -100);
  const makeBox = (material) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), material);
    const root = new THREE.Group();
    root.add(mesh);
    root.updateMatrixWorld(true);
    return { root, mesh };
  };
  const solidMat = new THREE.MeshBasicMaterial();
  solidMat.name = "concrete";
  const solid = makeBox(solidMat);
  // box 前表面 z=5：ray.near=0.5 命中 distance=95，总长 200 → 0.475。
  assert.ok(Math.abs(raycastSolidFraction(solid.root, start, end) - 0.475) < 1e-9);
  assert.equal(raycastSolidFraction(solid.root, new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 0.2)), 1, "极短射线直接放行");

  const waterMat = new THREE.MeshBasicMaterial();
  waterMat.name = "water";
  assert.equal(raycastSolidFraction(makeBox(waterMat).root, start, end), 1, "非实心材质放行");

  const hidden = makeBox(solidMat);
  hidden.mesh.visible = false;
  assert.equal(raycastSolidFraction(hidden.root, start, end), 1, "不可见网格放行");

  // 法线几乎垂直于射线（掠射）的面不当作实心命中。
  const planeMat = new THREE.MeshBasicMaterial();
  planeMat.name = "concrete";
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), planeMat);
  plane.rotation.y = Math.PI / 2 - 0.001;
  const planeRoot = new THREE.Group();
  planeRoot.add(plane);
  planeRoot.updateMatrixWorld(true);
  assert.equal(raycastSolidFraction(planeRoot, start, end), 1, "掠射面放行");
});


// ── viewer 二进制回放：文件类型嗅探、位姿角度与 Shavit .replay 合成解析 ──
// 合成缓冲区全部在测试内按格式规范手工写字节：FINAL 头行 "<版本>:<标签>\n" + 按版本门槛的
// 小端二进制头 + 定长帧区（每 cell 4 B）；V2 头行 "<帧数>:<标签>\n" + 6-cell 定长帧区。
const filekindMod = await loadTsBundle('src/replay/support/filekind.ts', 'viewer-filekind');
const poseMod = await loadTsBundle('src/replay/types.ts', 'viewer-pose');

const S12_SHAVIT_MAGIC_TEXT = '{SHAVITREPLAYFORMAT}';
const S12_FINAL_TAG = S12_SHAVIT_MAGIC_TEXT + '{FINAL}';
const S12_V2_TAG = S12_SHAVIT_MAGIC_TEXT + '{V2}';

function s12U8(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function s12Concat(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

function s12PadTo(bytes, len) {
  const out = new Uint8Array(len);
  out.set(bytes, 0);
  return out;
}

// 帧内前 7 个字段：x/y/z/pitch/yaw（f32）、buttons（i32）、flags（u32，仅 cells>=8 的版本写入）。
function s12FrameBytes(version, frames) {
  const cells = version >= 10 ? 11 : version >= 6 ? 10 : version >= 2 ? 8 : 6;
  const bytes = new Uint8Array(frames.length * cells * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const base = i * cells * 4;
    dv.setFloat32(base + 0, f.x, true);
    dv.setFloat32(base + 4, f.y, true);
    dv.setFloat32(base + 8, f.z, true);
    dv.setFloat32(base + 12, f.pitch, true);
    dv.setFloat32(base + 16, f.yaw, true);
    dv.setInt32(base + 20, f.buttons | 0, true);
    if (cells >= 8) dv.setUint32(base + 24, (f.flags | 0) >>> 0, true);
  }
  return bytes;
}

// FINAL 合成：头行 + 按版本门槛写的小端二进制头 +（可选 offsets 占位区）+ 帧区。
function s12ShavitFinal(opts = {}) {
  const version = opts.version ?? 12;
  const frames = opts.frames ?? [];
  const headerBytes = [];
  const pushU8 = (v) => headerBytes.push(v & 0xff);
  const pushI32 = (v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v, true);
    headerBytes.push(b[0], b[1], b[2], b[3]);
  };
  const pushF32 = (v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    headerBytes.push(b[0], b[1], b[2], b[3]);
  };
  const pushNt = (s) => {
    for (let i = 0; i < s.length; i++) pushU8(s.charCodeAt(i));
    pushU8(0);
  };
  const has = (min) => version >= min;
  if (has(3)) pushNt(opts.map ?? 'ze_test');
  if (has(3)) pushU8(opts.style ?? 3);
  if (has(3)) pushU8(opts.track ?? 1);
  if (has(3)) pushI32(opts.preFrames ?? 0);
  pushI32(opts.frameCount ?? frames.length);
  pushF32(opts.time ?? 12.5);
  if (has(4)) pushI32(opts.steamId ?? 123456);
  if (has(5)) pushI32(opts.postFrames ?? 0);
  if (has(5)) pushF32(opts.tickrate ?? 100);
  if (has(8)) {
    const zone = opts.zone ?? [0.5, -0.25];
    pushF32(zone[0]);
    pushF32(zone[1]);
  }
  if (has(10)) pushU8(opts.stage ?? 2);
  if (has(12)) pushI32(opts.timestamp ?? 1700000000);
  if (has(11)) pushU8(opts.offsetsLength ?? 0);
  return s12Concat([
    s12U8(String(version) + ':' + S12_FINAL_TAG + '\n'),
    Uint8Array.from(headerBytes),
    new Uint8Array(opts.offsetsBytesLength ?? 0),
    s12FrameBytes(version, frames),
  ]);
}

// V2 合成：头行数字即帧数，无二进制头；每帧 6 cell（24 B）。
function s12ShavitV2(frames) {
  const bytes = new Uint8Array(frames.length * 24);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const base = i * 24;
    dv.setFloat32(base + 0, f.x, true);
    dv.setFloat32(base + 4, f.y, true);
    dv.setFloat32(base + 8, f.z, true);
    dv.setFloat32(base + 12, f.pitch, true);
    dv.setFloat32(base + 16, f.yaw, true);
    dv.setInt32(base + 20, f.buttons | 0, true);
  }
  return s12Concat([s12U8(String(frames.length) + ':' + S12_V2_TAG + '\n'), bytes]);
}

// KSF .rec 头部（24 B）：i32 魔数 / 保留 / tick 数 / bookmark 数（v3 再加帧宽与扩展块 cell 数）。
function s12RecHead(magic) {
  const bytes = new Uint8Array(24);
  const dv = new DataView(bytes.buffer);
  dv.setInt32(0, magic, true);
  dv.setInt32(4, 0, true);
  dv.setInt32(8, 1000, true);
  dv.setInt32(12, 3, true);
  if (magic === 3) {
    dv.setInt32(16, 10, true);
    dv.setInt32(20, 0, true);
  }
  return bytes;
}

// 假 File：记录 slice 参数，arrayBuffer 返回被切下的字节。
function s12FakeFile(bytes) {
  const calls = [];
  return {
    calls,
    slice(start, end) {
      calls.push([start, end]);
      return { arrayBuffer: async () => bytes.slice(start, end).buffer };
    },
  };
}

test('viewer filekind: kindOfHead 只按文件头魔数区分 bsp/demo/replay/rec/unknown', () => {
  const { kindOfHead, FILE_KIND_LABEL, BSP_MAGIC } = filekindMod;
  assert.equal(BSP_MAGIC, 'VBSP');
  assert.equal(kindOfHead(s12U8('VBSP')), 'bsp');
  assert.equal(kindOfHead(s12PadTo(s12U8('VBSPMAP'), 64)), 'bsp');
  assert.equal(kindOfHead(s12U8('vbsp map')), 'unknown', 'BSP 魔数大小写敏感');
  assert.equal(kindOfHead(s12U8('HL2DEMO\0demo payload')), 'demo');
  assert.equal(kindOfHead(s12U8('HL2DEMO')), 'unknown', 'demo 魔数必须含结尾 NUL');
  const oneFrame = [{ x: 1, y: 2, z: 3, pitch: 0, yaw: 0, buttons: 0, flags: 0 }];
  assert.equal(kindOfHead(s12ShavitFinal({ frames: oneFrame }).subarray(0, 64)), 'replay');
  assert.equal(kindOfHead(s12U8(S12_SHAVIT_MAGIC_TEXT)), 'replay', '魔数出现在前 64 字节内即可');
  assert.equal(kindOfHead(s12RecHead(2)), 'rec');
  assert.equal(kindOfHead(s12RecHead(3)), 'rec');
  assert.equal(kindOfHead(new Uint8Array(64)), 'unknown', '全零头不属于任何类型');
  assert.equal(kindOfHead(new Uint8Array(0)), 'unknown', '空头不抛异常');
  assert.deepEqual(
    ['bsp', 'replay', 'demo', 'rec', 'unknown'].map((kind) => FILE_KIND_LABEL[kind]),
    ['.bsp 地图', '.replay 记录', '.dem 录像', '.rec 记录（KSF）', '未知类型'],
  );
});

test('viewer filekind: sniffFileKind 只切片读前 64 字节且异常回落 unknown', async () => {
  const { sniffFileKind } = filekindMod;
  const bspFile = s12FakeFile(s12PadTo(s12U8('VBSP'), 128));
  assert.equal(await sniffFileKind(bspFile), 'bsp');
  assert.deepEqual(bspFile.calls, [[0, 64]], '只请求前 64 字节');
  assert.equal(await sniffFileKind(s12FakeFile(s12PadTo(s12RecHead(2), 80))), 'rec');
  assert.equal(await sniffFileKind(s12FakeFile(s12PadTo(s12U8('HL2DEMO\0'), 32))), 'demo');
  const oneFrame = [{ x: 1, y: 2, z: 3, pitch: 5, yaw: 10, buttons: 0, flags: 0 }];
  assert.equal(await sniffFileKind(s12FakeFile(s12ShavitFinal({ frames: oneFrame }))), 'replay');
  const sliceBoom = {
    slice() {
      throw new Error('slice failed');
    },
  };
  assert.equal(await sniffFileKind(sliceBoom), 'unknown', '切片抛错按未知类型返回');
  const readBoom = {
    slice: () => ({
      arrayBuffer: async () => {
        throw new Error('read failed');
      },
    }),
  };
  assert.equal(await sniffFileKind(readBoom), 'unknown', '读取抛错按未知类型返回');
});

test('viewer pose: wrapDeg 归一与 bspYawToCsYaw 的 +180 语义', () => {
  const { wrapDeg, bspYawToCsYaw } = poseMod;
  assert.equal(wrapDeg(0), 0);
  assert.equal(wrapDeg(360), 0);
  assert.equal(wrapDeg(725), 5);
  assert.equal(wrapDeg(-90), 270);
  assert.equal(wrapDeg(540), 180);
  assert.equal(wrapDeg(-0), 0);
  assert.ok(Object.is(wrapDeg(-0), 0), '-0 归一为 +0');
  assert.equal(bspYawToCsYaw(0), 180);
  assert.equal(bspYawToCsYaw(180), 0);
  assert.equal(bspYawToCsYaw(-90), 90);
  assert.equal(bspYawToCsYaw(90), 270);
  assert.equal(bspYawToCsYaw(725), 185);
  assert.equal(bspYawToCsYaw(360), 180);
});

test('viewer shavit: v12 FINAL 合成回放解析出头部、坐标映射、时间轴与速度', () => {
  const { parseShavitReplay, SHAVIT_MAX_VERSION } = shavitMod;
  assert.equal(SHAVIT_MAX_VERSION, 12);
  const buf = s12ShavitFinal({
    frames: [
      { x: 100, y: 200, z: 300, pitch: 10, yaw: 90, buttons: 5, flags: 1 },
      { x: 110, y: 220, z: 330, pitch: -5, yaw: 180, buttons: 0, flags: 0 },
    ],
  });
  assert.equal(buf.length, 167, '31 B 头行 + 48 B 二进制头 + 2 × 44 B 帧');
  const parsed = parseShavitReplay(buf);
  assert.equal(parsed.header.version, 12);
  assert.equal(parsed.header.format, 'final');
  assert.equal(parsed.header.map, 'ze_test');
  assert.equal(parsed.header.style, 3);
  assert.equal(parsed.header.track, 1);
  assert.equal(parsed.header.preFrames, 0);
  assert.equal(parsed.header.frameCount, 2);
  assert.equal(parsed.header.postFrames, 0);
  assert.equal(parsed.header.totalFrames, 2);
  assert.equal(parsed.header.time, 12.5);
  assert.equal(parsed.header.steamId, 123456);
  assert.equal(parsed.header.steamIdDisplay, '[U:1:123456]');
  assert.equal(parsed.header.tickrate, 100);
  assert.deepEqual(parsed.header.zoneOffset, [0.5, -0.25]);
  assert.equal(parsed.header.stage, 2);
  assert.equal(parsed.header.timestamp, 1700000000);
  assert.equal(parsed.header.offsetsLength, 0);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.frameStart, 79);
  assert.deepEqual(Array.from(parsed.pos), [200, 300, 100, 220, 330, 110], 'Source [x,y,z] -> viewer [y,z,x]');
  assert.deepEqual(Array.from(parsed.ang), [270, -10, 0, 0, 5, 0], 'yaw+180 归一、pitch 取反');
  assert.equal(parsed.t[0], 0);
  assert.equal(parsed.t[1], 0.01);
  assert.deepEqual(Array.from(parsed.buttons), [5, 0]);
  assert.deepEqual(Array.from(parsed.flags), [1, 0]);
  assert.equal(parsed.hasFlags, true);
  assert.deepEqual(parsed.warnings, []);
  assert.ok(parsed.vel instanceof Float32Array);
  assert.deepEqual(Array.from(parsed.vel), [2000, 3000, 1000, 2000, 3000, 1000]);
  const raw = parseShavitReplay(buf, { mapping: { axesMode: 'raw', yawMode: 'raw' } });
  assert.deepEqual(Array.from(raw.pos), [100, 200, 300, 110, 220, 330]);
  assert.deepEqual(Array.from(raw.ang), [90, 10, 0, 180, -5, 0]);
  assert.deepEqual(Array.from(raw.vel), [1000, 2000, 3000, 1000, 2000, 3000]);
});

test('viewer shavit: v4 旧版头兼容 preFrames 扣减、tickrate 兜底与 timestamp 回退', () => {
  const { parseShavitReplay } = shavitMod;
  const frames = [
    { x: 1, y: 2, z: 3, pitch: 0, yaw: 0, buttons: 0, flags: 0 },
    { x: 4, y: 5, z: 6, pitch: 0, yaw: 0, buttons: 0, flags: 0 },
    { x: 7, y: 8, z: 9, pitch: 0, yaw: 0, buttons: 0, flags: 0 },
    { x: 10, y: 11, z: 12, pitch: 0, yaw: 0, buttons: 0, flags: 0 },
  ];
  const buf = s12ShavitFinal({ version: 4, preFrames: 2, frameCount: 4, frames });
  const parsed = parseShavitReplay(buf);
  assert.equal(parsed.header.version, 4);
  assert.equal(parsed.header.format, 'final');
  assert.equal(parsed.header.map, 'ze_test');
  assert.equal(parsed.header.preFrames, 2);
  assert.equal(parsed.header.frameCount, 2, 'v4 头部 frameCount 已含 prerun，读侧要扣掉');
  assert.equal(parsed.header.postFrames, 0);
  assert.equal(parsed.header.totalFrames, 4);
  assert.equal(parsed.header.steamId, 123456);
  assert.equal(parsed.header.tickrate, 128, '无 tickrate 字段时按兜底值');
  assert.equal(parsed.header.timestamp, null);
  assert.equal(parsed.hasFlags, true, 'v4 cells=8 含 flags');
  assert.deepEqual(Array.from(parsed.flags), [0, 0, 0, 0]);
  assert.equal(parsed.count, 4);
  assert.equal(parsed.t[0], -2 / 128, 'prerun 段时间为负');
  assert.equal(parsed.t[3], 1 / 128);
  assert.deepEqual(Array.from(parsed.pos.subarray(0, 3)), [2, 3, 1]);
  assert.ok(
    parsed.warnings.some((w) => w.includes('头部没有 tickrate 字段')),
    parsed.warnings.join(' | '),
  );
  const withFallback = parseShavitReplay(buf, { timestampFallback: 1700000000 });
  assert.equal(withFallback.header.timestamp, 1700000000, 'timestamp 缺失时用调用方兜底');
  assert.equal(withFallback.header.version, 4);
});

test('viewer shavit: V2 合成回放映射与帧区截断', () => {
  const { parseShavitReplay } = shavitMod;
  const buf = s12ShavitV2([
    { x: 10, y: 20, z: 30, pitch: 10, yaw: 0, buttons: 7 },
    { x: 40, y: 50, z: 60, pitch: -5, yaw: 90, buttons: 8 },
  ]);
  assert.equal(buf.length, 27 + 48, '27 B 头行（2 位帧数）+ 2 × 24 B 帧');
  const parsed = parseShavitReplay(buf);
  assert.equal(parsed.header.format, 'v2');
  assert.equal(parsed.header.version, 0);
  assert.equal(parsed.header.map, '');
  assert.equal(parsed.header.preFrames, 0);
  assert.equal(parsed.header.frameCount, 2);
  assert.equal(parsed.header.totalFrames, 2);
  assert.equal(parsed.header.time, null);
  assert.equal(parsed.header.steamId, null);
  assert.equal(parsed.header.steamIdDisplay, null);
  assert.equal(parsed.header.tickrate, 128);
  assert.deepEqual(parsed.header.zoneOffset, [0, 0]);
  assert.equal(parsed.header.stage, 0);
  assert.equal(parsed.header.offsetsLength, 0);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.hasFlags, false);
  assert.deepEqual(Array.from(parsed.flags), [0, 0]);
  assert.deepEqual(Array.from(parsed.buttons), [7, 8]);
  assert.deepEqual(Array.from(parsed.pos), [20, 30, 10, 50, 60, 40]);
  assert.deepEqual(Array.from(parsed.ang), [180, -10, 0, 270, 5, 0]);
  assert.equal(parsed.t[0], 0);
  assert.equal(parsed.t[1], 1 / 128);
  assert.ok(parsed.warnings.some((w) => w.includes('V2 格式头部没有 tickrate')), parsed.warnings.join(' | '));
  assert.deepEqual(Array.from(parsed.vel), [3840, 3840, 3840, 3840, 3840, 3840]);
  assert.throws(() => parseShavitReplay(buf.slice(0, buf.length - 1)), /文件被截断/);
});

test('viewer shavit: 头行/版本/帧数/tickrate 非法输入被拒绝', () => {
  const { parseShavitReplay } = shavitMod;
  assert.throws(() => parseShavitReplay(s12U8('12:{SHAVITREPLAYFORMAT}{FINAL}')), /前 64 字节内没有换行符/);
  assert.throws(() => parseShavitReplay(s12U8('12 {SHAVITREPLAYFORMAT}{FINAL}\n')), /缺少「<数字>:」前缀/);
  assert.throws(() => parseShavitReplay(s12U8('abc:{SHAVITREPLAYFORMAT}{FINAL}\n')), /不是非负整数/);
  assert.throws(() => parseShavitReplay(s12U8('-1:{SHAVITREPLAYFORMAT}{FINAL}\n')), /不是非负整数/);
  assert.throws(() => parseShavitReplay(s12U8('12:{SHAVITREPLAYFORMAT}{OLD}\n')), /不支持的 Shavit 回放格式/);
  assert.throws(() => parseShavitReplay(s12U8('not a replay at all')), /缺少 \{SHAVITREPLAYFORMAT\} 魔数/);
  assert.throws(
    () => parseShavitReplay(s12U8('13:{SHAVITREPLAYFORMAT}{FINAL}\n')),
    /高于 viewer 支持的最高版本 12/,
  );
  assert.throws(
    () => parseShavitReplay(s12ShavitFinal({ version: 12, frameCount: 0, frames: [] })),
    /无有效 run 帧/,
  );
  const oneFrame = [{ x: 1, y: 2, z: 3, pitch: 0, yaw: 0, buttons: 0, flags: 0 }];
  assert.throws(
    () => parseShavitReplay(s12ShavitFinal({ version: 12, tickrate: NaN, frames: oneFrame })),
    /tickrate 无效/,
  );
  const ok = s12ShavitFinal({ version: 12, frames: oneFrame });
  assert.throws(() => parseShavitReplay(ok.slice(0, ok.length - 4)), /文件被截断/);
});

test('viewer shavit: NaN 帧沿用上一帧、末尾多余字节与 offsets 区跳过', () => {
  const { parseShavitReplay } = shavitMod;
  const nanish = parseShavitReplay(
    s12ShavitFinal({
      frames: [
        { x: 1, y: 2, z: 3, pitch: 10, yaw: 90, buttons: 0, flags: 0 },
        { x: NaN, y: 200, z: 300, pitch: NaN, yaw: 90, buttons: 0, flags: 0 },
      ],
    }),
  );
  assert.deepEqual(Array.from(nanish.pos), [2, 3, 1, 2, 3, 1], '非有限位置沿用上一帧');
  assert.deepEqual(Array.from(nanish.ang), [270, -10, 0, 270, -10, 0], '非有限视角沿用上一帧');
  assert.ok(nanish.warnings.some((w) => w.includes('1 帧位置数值无效')), nanish.warnings.join(' | '));
  assert.ok(nanish.warnings.some((w) => w.includes('1 帧视角数值无效')), nanish.warnings.join(' | '));

  const extra = s12Concat([
    s12ShavitFinal({ frames: [{ x: 1, y: 2, z: 3, pitch: 0, yaw: 0, buttons: 0, flags: 0 }] }),
    s12U8('!!'),
  ]);
  const extraParsed = parseShavitReplay(extra);
  assert.equal(extraParsed.count, 1);
  assert.ok(
    extraParsed.warnings.some((w) => w.includes('文件末尾多出 2 字节')),
    extraParsed.warnings.join(' | '),
  );

  const withOffsets = parseShavitReplay(
    s12ShavitFinal({
      offsetsLength: 2,
      offsetsBytesLength: 12,
      frames: [{ x: 1, y: 2, z: 3, pitch: 10, yaw: 90, buttons: 0, flags: 0 }],
    }),
  );
  assert.equal(withOffsets.header.offsetsLength, 2);
  assert.equal(withOffsets.frameStart, 79 + 12, 'offsets 区按 (len-1)*12 整段跳过');
  assert.deepEqual(Array.from(withOffsets.pos), [2, 3, 1]);
  assert.deepEqual(withOffsets.warnings, []);
});

test('viewer compare: 朝向局部位置分解、动能/机械能损耗与三种对齐模式', async () => {
  const { computeReplayComparison, frameAtClockTime } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-metrics',
  );
  const makeTrack = (id, name, frames) => {
    const n = frames.length;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    let maxSpeed = 0;
    for (let i = 0; i < n; i++) {
      const f = frames[i];
      t[i] = f.t;
      pos[i * 3] = f.x;
      pos[i * 3 + 1] = f.y;
      pos[i * 3 + 2] = f.z;
      ang[i * 3] = f.yaw;
      ang[i * 3 + 1] = f.pitch ?? 0;
      ang[i * 3 + 2] = 0;
      vel[i * 3] = f.vx;
      vel[i * 3 + 1] = f.vy;
      vel[i * 3 + 2] = f.vz;
      maxSpeed = Math.max(maxSpeed, Math.hypot(f.vx, f.vy, f.vz));
    }
    return {
      id,
      name,
      color: 0xe6c35c,
      visible: true,
      offset: 0,
      clip: {
        id,
        name,
        count: n,
        t,
        pos,
        ang,
        vel,
        duration: t[n - 1],
        bbox: { min: [0, 0, -1000], max: [100, 200, 0] },
        maxSpeed,
        resolvedPath: '.replay',
        rule: { version: 2, name: '内置默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons: null,
        ducked: null,
        onGround: null,
        eyeHeight: null,
        duckProfile: null,
        meta: null,
      },
    };
  };

  // A 沿 -Z 匀速前进（yaw=0 → forward=-Z, right=+X）；B 在中段偏右 +20u、偏高 +15u、左偏航 +10° 且突然掉速产生机械能损耗
  const framesA = [];
  const framesB = [];
  for (let i = 0; i <= 20; i++) {
    const sec = i * 0.2;
    framesA.push({ t: sec, x: 0, y: 100, z: -sec * 500, yaw: 0, vx: 0, vy: 0, vz: -500 });
    const drop = i >= 10;
    const spdB = drop ? 300 : 500;
    const tB = i * 0.22;
    framesB.push({
      t: tB,
      x: 20,
      y: 115,
      z: -sec * 500,
      yaw: 10,
      vx: 0,
      vy: 0,
      vz: -spdB,
    });
  }
  const trackA = makeTrack('a', 'runA.replay', framesA);
  const trackB = makeTrack('b', 'runB.replay', framesB);

  const spatial = computeReplayComparison(trackA, trackB, 'spatial');
  assert.ok(spatial);
  assert.ok(spatial.totalTimeDelta > 0.35, 'B 总耗时更慢');
  assert.ok(Math.abs(spatial.frames[5].deltaRight - 20) < 1e-3, 'yaw=0 时 +X 投影为偏右 +20u');
  assert.ok(Math.abs(spatial.frames[5].deltaUp - 15) < 1e-3, '+Y 投影为偏高 +15u');
  assert.ok(Math.abs(spatial.frames[5].deltaYawDeg - 10) < 1e-3, '偏航角差为 +10°');
  assert.ok(Array.isArray(spatial.lineBands), '产出偏差色带数组');
  assert.ok(spatial.keyMoments.length >= 1, '应提取出关键差异时刻');
  assert.ok(frameAtClockTime(spatial.frames, 2.0) !== null);

  const byTime = computeReplayComparison(trackA, trackB, 'time');
  assert.ok(byTime && byTime.frames.length === spatial.frames.length);
});

test('viewer compare: 按 meta 正式跑段切片（不计 prerun/postrun）并附带 A/B 姿态', async () => {
  const { computeReplayComparison } = await loadTsBundle('src/replay/compare/metrics.ts', 'replay-compare-metrics-slice');
  const makeMetaTrack = (id, name, dt, color) => {
    const n = 26;
    const pre = 5;
    const frameCount = 15;
    const post = 6;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      t[i] = (i - pre) * dt;
      pos[i * 3] = i * 10;
      pos[i * 3 + 1] = 100;
      pos[i * 3 + 2] = 0;
      ang[i * 3] = i;
      vel[i * 3] = 100;
    }
    return {
      id,
      name,
      color,
      visible: true,
      offset: 0,
      clip: {
        id,
        name,
        count: n,
        t,
        pos,
        ang,
        vel,
        duration: t[n - 1],
        bbox: { min: [0, 100, 0], max: [260, 100, 0] },
        maxSpeed: 100,
        resolvedPath: '.replay',
        rule: { version: 2, name: '默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons: null,
        ducked: null,
        onGround: null,
        eyeHeight: null,
        duckProfile: null,
        meta: {
          version: 2,
          format: 'v2',
          map: '',
          style: 0,
          track: 0,
          preFrames: pre,
          frameCount,
          postFrames: post,
          totalFrames: n,
          time: (frameCount - 1) * dt,
          steamId: null,
          steamIdDisplay: null,
          tickrate: 1 / dt,
          zoneOffset: [0, 0],
          stage: 0,
          timestamp: null,
          offsetsLength: 0,
        },
      },
    };
  };

  const trackA = makeMetaTrack('a', 'runA.replay', 0.1, 0xe6c35c);
  const trackB = makeMetaTrack('b', 'runB.replay', 0.11, 0x5bc8db);
  const cmp = computeReplayComparison(trackA, trackB, 'time');
  assert.ok(cmp);
  assert.equal(cmp.frames.length, 15, '只采样正式跑段 15 帧');
  assert.equal(cmp.frames[0].indexA, 5, '首帧 = preFrames');
  assert.equal(cmp.frames[14].indexA, 19, '末帧 = preFrames + frameCount - 1');
  assert.equal(cmp.frames[0].indexB, 5);
  assert.ok(cmp.frames[14].indexB >= 17 && cmp.frames[14].indexB <= 19, 'B 末帧匹配正式跑段末段而非 prerun');
  assert.ok(Math.abs(cmp.summaryA.duration - 1.4) < 1e-9, 'A 成绩只算正式跑段');
  assert.ok(Math.abs(cmp.summaryB.duration - 1.54) < 1e-9, 'B 成绩只算正式跑段');
  assert.ok(Math.abs(cmp.totalTimeDelta - 0.14) < 1e-9);
  assert.ok(Math.abs(cmp.clockStartA) < 1e-12, '起跑帧主时钟为 0');
  assert.ok(Math.abs(cmp.clockEndA - 1.4) < 1e-5);
  assert.ok(Math.abs(cmp.frames[0].poseA.yawDeg - 5) < 1e-3, 'poseA 取 A 原始帧朝向');
  assert.ok(Math.abs(cmp.frames[0].poseB.yawDeg - 5) < 1e-3);
  assert.ok(cmp.frames[0].poseA.hullHeight > 40, 'poseA 带碰撞体高度');
  assert.ok(cmp.frames[0].poseB.eyeHeight > 0, 'poseB 带眼高');
});

test('viewer compare: 真实 .rec 与 .replay 夹具按书签/头部起止计成绩（缺夹具时跳过）', async () => {
  const recPath = path.join(root, 'test', 'replay', 'replay_css_4060_0_712551_1791246599.rec');
  const replayPath = path.join(root, 'test', 'replay', 'surf_boreas.replay');
  if (!existsSync(recPath) || !existsSync(replayPath)) return;
  const rule = { version: 2, name: 'default', axesMode: 'shavit', yawMode: 'shavit' };
  const recParsed = gokzMod.parseGokzRec(readFileSync(recPath));
  const recClip = gokzMod.clipFromGokzRec('rec', recParsed, rule).clip;
  const boreasParsed = shavitMod.parseShavitReplay(readFileSync(replayPath));
  const boreasClip = shavitMod.clipFromShavitReplay('boreas', boreasParsed, rule).clip;
  const { computeReplayComparison } = await loadTsBundle('src/replay/compare/metrics.ts', 'replay-compare-metrics-real');
  const trackA = { id: 'rec', name: 'rec.rec', color: 0x5bc8db, visible: true, offset: 0, clip: recClip };
  const trackB = { id: 'boreas', name: 'surf_boreas.replay', color: 0xe6c35c, visible: true, offset: 0, clip: boreasClip };
  const cmp = computeReplayComparison(trackA, trackB, 'time');
  assert.ok(cmp);
  assert.ok(Math.abs(cmp.summaryA.duration - (2629 * 3) / 200) < 1e-6, '.rec 成绩 = (2629 帧间隔) / tickrate');
  assert.ok(cmp.summaryA.duration < 40, '.rec 比对不含 prerun/结束后帧');
  assert.equal(cmp.frames[0].indexA, 125, 'A 切片首帧为起跑 tick 125');
  assert.ok(Math.abs(cmp.clockStartA) < 1e-9, 'A 起跑帧主时钟为 0');
  assert.ok(Math.abs(cmp.summaryB.duration - cmp.totalTimeDelta - cmp.summaryA.duration) < 1e-9);
  assert.ok(cmp.summaryB.duration > 39 && cmp.summaryB.duration < 40, 'B 也按头部起止切片');
});

test('viewer compare: 逐帧游标在长跑段不随抽样丢帧，模型位姿每帧变化（含轨道偏移）', async () => {
  const { computeReplayComparison, compareFrameAtClockTime } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-cursor',
  );
  const nA = 1200;
  const nB = 1100;
  const dtA = 0.02;
  const dtB = 0.021;
  const makeClip = (id, name, n, dt, xOffset) => {
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      t[i] = i * dt;
      pos[i * 3] = i * 5 + xOffset;
      pos[i * 3 + 1] = 100 + Math.sin(i * 0.1) * 10;
      pos[i * 3 + 2] = -i * 2;
      ang[i * 3] = i % 360;
      ang[i * 3 + 1] = 0;
      ang[i * 3 + 2] = 0;
      vel[i * 3] = 0;
      vel[i * 3 + 1] = 0;
      vel[i * 3 + 2] = -100;
    }
    return {
      id,
      name,
      count: n,
      t,
      pos,
      ang,
      vel,
      duration: t[n - 1],
      bbox: { min: [0, 0, -3000], max: [6000, 200, 0] },
      maxSpeed: 100,
      resolvedPath: '.rec',
      rule: { version: 2, name: '默认', axesMode: 'shavit', yawMode: 'shavit' },
      buttons: null,
      ducked: null,
      onGround: null,
      eyeHeight: null,
      duckProfile: null,
      meta: null,
    };
  };
  const trackA = { id: 'a', name: 'a.rec', color: 0xe6c35c, visible: true, offset: 0.1, clip: makeClip('a', 'a.rec', nA, dtA, 0) };
  const trackB = { id: 'b', name: 'b.rec', color: 0x5bc8db, visible: true, offset: 0, clip: makeClip('b', 'b.rec', nB, dtB, 10) };

  for (const mode of ['spatial', 'time']) {
    const cmp = computeReplayComparison(trackA, trackB, mode);
    assert.ok(cmp);
    assert.ok(cmp.frames.length < 600, '统计抽样帧仍受上限约束');
    const seen = new Set();
    for (let i = 0; i < nA; i++) {
      const cursor = compareFrameAtClockTime(cmp, trackA.offset + i * dtA);
      assert.ok(cursor, `${mode} 第 ${i} 帧应有读数`);
      assert.equal(cursor.indexA, i, `${mode} 游标必须落在 A 当前原始帧`);
      assert.ok(Math.abs(cursor.poseA.pos[0] - i * 5) < 1e-3, `${mode} 模型位姿取当前帧而非邻近抽样帧`);
      seen.add(cursor.indexA);
    }
    assert.equal(seen.size, nA, `${mode} 1200 帧都应得到不同 indexA`);

    const before = compareFrameAtClockTime(cmp, trackA.offset + 600 * dtA);
    const after = compareFrameAtClockTime(cmp, trackA.offset + 601 * dtA);
    assert.equal(before.indexA, 600);
    assert.equal(after.indexA, 601);
    assert.ok(Math.abs(after.poseA.pos[0] - before.poseA.pos[0] - 5) < 1e-3, '相邻两帧模型位置必须变化');
  }

  const cmp = computeReplayComparison(trackA, trackB, 'spatial');
  assert.ok(cmp);
  for (const f of cmp.frames) {
    assert.equal(compareFrameAtClockTime(cmp, f.clockTimeA), f, '抽样帧上逐帧游标与统计帧同源同值');
  }
  assert.equal(compareFrameAtClockTime(cmp, 0)?.indexA, 0, '起跑前钳到首帧');
  assert.equal(compareFrameAtClockTime(cmp, trackA.offset + nA * dtA + 10)?.indexA, nA - 1, '结束后钳到末帧');
});

test('viewer compare: 格式化统一舍入、成对数值/时长恒等式与不可用占位', async () => {
  const {
    NOT_AVAILABLE_TEXT,
    roundTo,
    formatFixed,
    formatSignedFixed,
    formatRunSeconds,
    formatMapName,
    formatDurationPair,
    formatDeltaTime,
    formatDeltaSpeed,
    formatValuePair,
  } = await loadTsBundle('src/replay/compare/format.ts', 'replay-compare-format');

  assert.equal(NOT_AVAILABLE_TEXT, '—');
  assert.equal(roundTo(1.005, 2), 1.01, '十进制半值远离零');
  assert.equal(roundTo(2.675, 2), 2.68);
  assert.equal(roundTo(-1.005, 2), -1.01);
  assert.equal(roundTo(2.5, 0), 3);
  assert.equal(roundTo(-2.5, 0), -3);
  assert.equal(roundTo(0.4996, 0), 0, '尾差清理不得提前舍入真实边界');
  assert.equal(roundTo(39.434999999999995, 2), 39.44, '累计计时尾差按显示精度吸收');
  assert.equal(roundTo(-39.434999999999995, 2), -39.44);
  assert.equal(roundTo(1.2345, 12), 1.2345);
  assert.equal(roundTo(1.23456, 2), 1.23);
  assert.equal(roundTo(NaN, 2), 0);
  assert.equal(roundTo(Infinity, 2), 0);
  assert.equal(roundTo(-Infinity, 2), 0);
  assert.ok(Object.is(roundTo(-0.004, 2), 0), '舍入得到的负零归一化');
  assert.ok(Object.is(roundTo(-0, 2), 0));

  assert.equal(formatFixed(1.005, 2), '1.01');
  assert.equal(formatFixed(39.434999999999995, 2), '39.44');
  assert.equal(formatFixed(-0.0001, 2), '0.00');
  assert.equal(formatFixed(NaN, 2), '—');
  assert.equal(formatFixed(Infinity, 2), '—');
  assert.equal(formatSignedFixed(0.22, 2), '+0.22');
  assert.equal(formatSignedFixed(-0.15, 2), '-0.15');
  assert.equal(formatSignedFixed(0.004, 2), '0.00');
  assert.equal(formatSignedFixed(-0.004, 2), '0.00');
  assert.equal(formatSignedFixed(12.5, 0, ' u/s'), '+13 u/s');
  assert.equal(formatSignedFixed(NaN, 2, ' s'), '—');

  assert.equal(formatDeltaTime(0.22), '+0.22 s');
  assert.equal(formatDeltaTime(-0.15), '-0.15 s');
  assert.equal(formatDeltaTime(0.004), '0.00 s');
  assert.equal(formatDeltaSpeed(-49.4), '-49 u/s');
  assert.equal(formatDeltaSpeed(49.6), '+50 u/s');

  assert.deepEqual(formatValuePair(4142.4, 4058.6, 0), {
    available: true,
    aValue: 4142,
    bValue: 4059,
    deltaValue: -83,
    aText: '4142',
    bText: '4059',
    deltaText: '-83',
    deltaAbsText: '83',
  });
  const roundedPair = formatValuePair(2.675, 1.005, 2);
  assert.equal(roundedPair.available, true);
  assert.equal(roundedPair.aValue, 2.68);
  assert.equal(roundedPair.bValue, 1.01);
  assert.equal(roundedPair.deltaValue, -1.67);
  assert.equal(roundedPair.aText, '2.68');
  assert.equal(roundedPair.bText, '1.01');
  assert.equal(roundedPair.deltaText, '-1.67');
  assert.equal(roundedPair.deltaAbsText, '1.67');
  for (const [a, b, decimals] of [
    [1.005, 2.005, 2],
    [39.434999999999995, 39.65999697418236, 2],
    [4142.4, 4058.6, 0],
    [2.675, 1.005, 2],
  ]) {
    const pair = formatValuePair(a, b, decimals);
    const scale = 10 ** decimals;
    assert.equal(pair.available, true);
    assert.equal(pair.aValue, roundTo(a, decimals));
    assert.equal(pair.bValue, roundTo(b, decimals));
    assert.equal(Number(pair.deltaText), pair.deltaValue);
    assert.equal(
      Math.round(pair.deltaValue * scale),
      Math.round(Number(pair.bText) * scale) - Math.round(Number(pair.aText) * scale),
      '通用成对差值与显示的 A/B 固定小数文本在同一小数位下相减一致',
    );
  }
  const zeroPair = formatValuePair(-0.004, 0.004, 2);
  assert.equal(zeroPair.available, true);
  assert.equal(zeroPair.deltaValue, 0);
  assert.ok(Object.is(zeroPair.deltaValue, 0));
  assert.equal(zeroPair.aText, '0.00');
  assert.equal(zeroPair.bText, '0.00');
  assert.equal(zeroPair.deltaText, '0.00');
  assert.equal(zeroPair.deltaAbsText, '0.00');
  assert.deepEqual(formatValuePair(NaN, 1, 2), {
    available: false,
    aValue: 0,
    bValue: 0,
    deltaValue: 0,
    aText: '—',
    bText: '—',
    deltaText: '—',
    deltaAbsText: '—',
  });
  assert.equal(formatValuePair(Infinity, 1, 0).available, false);
  const hugePair = formatValuePair(1e20, 1e20, 0);
  assert.equal(hugePair.available, false, '缩放整数超出安全范围时不伪造差值');
  assert.equal(hugePair.aText, '100000000000000000000');
  assert.equal(hugePair.deltaValue, 0);
  assert.equal(hugePair.deltaText, '—');
  assert.equal(hugePair.deltaAbsText, '—');

  assert.equal(formatRunSeconds(0), '0.00s');
  assert.equal(formatRunSeconds(39.434999999999995), '39.44s');
  assert.equal(formatRunSeconds(39.434999999999995, 3), '39.435s');
  assert.equal(formatRunSeconds(12.345, 1, false), '12.3');
  assert.equal(formatRunSeconds(NaN), '—');
  assert.equal(formatMapName('  Surf_Boreas  '), 'Surf_Boreas');
  assert.equal(formatMapName(''), '未记录');
  assert.equal(formatMapName('   '), '未记录');
  assert.equal(formatMapName(null), '未记录');
  assert.equal(formatMapName(undefined), '未记录');

  const fixture = formatDurationPair(39.434999999999995, 39.65999697418236);
  assert.equal(fixture.aSec, 39.44);
  assert.equal(fixture.bSec, 39.66);
  assert.equal(fixture.aText, '39.44');
  assert.equal(fixture.bText, '39.66');
  assert.equal(fixture.deltaSec, 0.22);
  assert.equal(fixture.deltaText, '+0.22');
  assert.equal(fixture.verdict, 'slower');
  assert.equal(fixture.verdictText, 'B 比 A 慢 0.22 s');

  const literal = formatDurationPair(39.435, 39.66);
  assert.equal(literal.aText, '39.44');
  assert.equal(literal.bText, '39.66');
  assert.equal(literal.deltaSec, 0.22);
  assert.equal(literal.verdictText, 'B 比 A 慢 0.22 s');

  const faster = formatDurationPair(39.66, 39.434999999999995);
  assert.equal(faster.aText, '39.66');
  assert.equal(faster.bText, '39.44');
  assert.equal(faster.deltaSec, -0.22);
  assert.equal(faster.deltaText, '-0.22');
  assert.equal(faster.verdict, 'faster');
  assert.equal(faster.verdictText, 'B 比 A 快 0.22 s');

  const even = formatDurationPair(1.004, 1.001);
  assert.equal(even.aText, '1.00');
  assert.equal(even.bText, '1.00');
  assert.equal(even.deltaSec, 0);
  assert.equal(even.deltaText, '0.00');
  assert.equal(even.verdict, 'even');
  assert.equal(even.verdictText, 'B 与 A 总耗时持平');

  const three = formatDurationPair(39.434999999999995, 39.65999697418236, 3);
  assert.equal(three.aText, '39.435');
  assert.equal(three.bText, '39.660');
  assert.equal(three.deltaSec, 0.225);
  assert.equal(three.deltaText, '+0.225');
  assert.equal(three.verdictText, 'B 比 A 慢 0.225 s');

  const unknown = formatDurationPair(NaN, 39.66);
  assert.equal(unknown.aText, '—');
  assert.equal(unknown.bText, '—');
  assert.equal(unknown.deltaText, '—');
  assert.equal(unknown.verdict, 'unknown');
  assert.equal(unknown.verdictText, '用时数据不可用');
  assert.equal(formatDurationPair(Infinity, 39.66).verdict, 'unknown');

  for (const pair of [fixture, literal, faster, even]) {
    const aHundredths = Math.round(Number(pair.aText) * 100);
    const bHundredths = Math.round(Number(pair.bText) * 100);
    assert.equal(aHundredths, Math.round(pair.aSec * 100));
    assert.equal(bHundredths, Math.round(pair.bSec * 100));
    assert.equal(bHundredths - aHundredths, Math.round(pair.deltaSec * 100), '差值由显示的 A/B 秒数相减得到');
    assert.equal(Number(pair.deltaText), pair.deltaSec);
  }
  const threeA = Math.round(Number(three.aText) * 1000);
  const threeB = Math.round(Number(three.bText) * 1000);
  assert.equal(threeB - threeA, Math.round(three.deltaSec * 1000));
  for (let i = 0; i < 100; i++) {
    const pair = formatDurationPair(10 + i * 0.137, 15 - i * 0.073, 2);
    const diff = Math.round(Number(pair.bText) * 100) - Math.round(Number(pair.aText) * 100);
    assert.equal(diff, Math.round(pair.deltaSec * 100), '成对时长恒等式在扫描样本中成立');
    assert.equal(pair.verdict, pair.deltaSec > 0 ? 'slower' : pair.deltaSec < 0 ? 'faster' : 'even');
  }
});

test('viewer compare: 徽章悬停差值按 A/B 取反、两种对齐口径、按键格式化与未知地图注释', async () => {
  const { formatCompareHover, formatButtonsText, inkFor } = await loadTsBundle('src/replay/compare/hover.ts', 'replay-compare-hover');
  const frame = {
    speedA: 120,
    speedB: 150,
    horizSpeedA: 100,
    horizSpeedB: 130,
    relTimeA: 1.25,
    deltaTime: 0.5,
    deltaUp: 24.4,
    buttonsA: (1 << 3) | (1 << 1),
    buttonsB: 0,
  };
  const row = (model, key) => model.rows.find((r) => r.key === key);

  const bSpatial = formatCompareHover('B', frame, 'spatial', true);
  assert.equal(bSpatial.side, 'B');
  assert.equal(bSpatial.other, 'A');
  assert.equal(bSpatial.alignLabel, '同处对照');
  assert.equal(bSpatial.currentHorizSpeed, '130 u/s', '悬停 B 显示 B 自己的水平速度');
  assert.equal(bSpatial.currentSpeed, '150 u/s', '悬停 B 同时保留 B 自己的综合速度');
  assert.deepEqual(row(bSpatial, 'speed'), { key: 'speed', label: '速度差', value: '快 30 u/s', tone: 'ok' });
  assert.deepEqual(row(bSpatial, 'time'), { key: 'time', label: '用时差', value: '慢 0.50 s', tone: 'err' });
  assert.deepEqual(row(bSpatial, 'height'), { key: 'height', label: '高度差', value: '高 24 u', tone: 'neutral' });
  assert.deepEqual(row(bSpatial, 'keys'), { key: 'keys', label: '按键', value: '无按键', tone: 'muted' });
  assert.equal(bSpatial.rows.length, 4);
  assert.equal(bSpatial.note, null);

  const aSpatial = formatCompareHover('A', frame, 'spatial', true);
  assert.equal(aSpatial.other, 'B');
  assert.equal(aSpatial.currentHorizSpeed, '100 u/s', '悬停 A 显示 A 自己的水平速度');
  assert.equal(aSpatial.currentSpeed, '120 u/s', '悬停 A 同时保留 A 自己的综合速度');
  assert.deepEqual(row(aSpatial, 'speed'), { key: 'speed', label: '速度差', value: '慢 30 u/s', tone: 'err' });
  assert.deepEqual(row(aSpatial, 'time'), { key: 'time', label: '用时差', value: '快 0.50 s', tone: 'ok' });
  assert.deepEqual(row(aSpatial, 'height'), { key: 'height', label: '高度差', value: '低 24 u', tone: 'neutral' });
  assert.deepEqual(row(aSpatial, 'keys'), { key: 'keys', label: '按键', value: 'W · 跳', tone: 'neutral' });

  const bTime = formatCompareHover('B', { ...frame, deltaTime: 50 }, 'time', true);
  assert.deepEqual(row(bTime, 'time'), { key: 'time', label: '用时差', value: '同时起跑', tone: 'neutral' });
  assert.equal(bTime.alignLabel, '同时起跑');
  assert.equal(bTime.note, '按同时起跑对齐 · 不比较同点先后');

  const aUntrusted = formatCompareHover('A', { ...frame, buttonsA: null, buttonsB: null }, 'time', false);
  assert.equal(aUntrusted.alignLabel, '同时起跑');
  assert.equal(row(aUntrusted, 'speed').value, '慢 30 u/s');
  assert.equal(row(aUntrusted, 'time').value, '同时起跑');
  assert.equal(row(aUntrusted, 'height'), undefined);
  assert.equal(row(aUntrusted, 'keys'), undefined);
  assert.equal(aUntrusted.rows.length, 2);
  assert.equal(aUntrusted.note, '按同时起跑对齐 · 不比较同点先后 · 地图不可信 · 仅显示速度与用时差');

  const even = formatCompareHover('B', { speedA: 100, speedB: 100, horizSpeedA: 100, horizSpeedB: 100, relTimeA: 1, deltaTime: 0, deltaUp: 0.2, buttonsA: null, buttonsB: null }, 'spatial', true);
  assert.deepEqual(row(even, 'speed'), { key: 'speed', label: '速度差', value: '持平', tone: 'neutral' });
  assert.deepEqual(row(even, 'time'), { key: 'time', label: '用时差', value: '同时', tone: 'neutral' });
  assert.deepEqual(row(even, 'height'), { key: 'height', label: '高度差', value: '同高', tone: 'neutral' });

  const missing = formatCompareHover('B', { speedA: NaN, speedB: 1, horizSpeedA: NaN, horizSpeedB: 1, relTimeA: NaN, deltaTime: 0, deltaUp: Infinity, buttonsA: null, buttonsB: null }, 'spatial', true);
  assert.equal(missing.currentHorizSpeed, '1 u/s', '另一轨水平速度缺失不影响当前轨水平速度读数');
  assert.deepEqual(row(missing, 'speed'), { key: 'speed', label: '速度差', value: '—', tone: 'muted' });
  assert.deepEqual(row(missing, 'time'), { key: 'time', label: '用时差', value: '—', tone: 'muted' });
  assert.deepEqual(row(missing, 'height'), { key: 'height', label: '高度差', value: '—', tone: 'muted' });
  const noSpeed = formatCompareHover('A', { speedA: NaN, speedB: 1, horizSpeedA: NaN, horizSpeedB: 1, buttonsA: null, buttonsB: null }, 'spatial', false);
  assert.equal(noSpeed.currentHorizSpeed, '—', '当前轨水平速度也为空时显示占位');

  assert.equal(formatButtonsText(null), '—');
  assert.equal(formatButtonsText(0), '无按键');
  assert.equal(formatButtonsText((1 << 25) | (1 << 10) | (1 << 2)), 'Q · D · 蹲');

  assert.equal(inkFor('#ffffff'), '#101012', '浅色轨道用深色字母');
  assert.equal(inkFor('#000000'), '#ffffff', '深色轨道用浅色字母');
});

test('viewer compare: 地图三态判定忽略空白与大小写，缺失或空地图为 unknown', async () => {
  const { resolveReplayMapInfo } = await loadTsBundle('src/replay/compare/metrics.ts', 'replay-compare-maps');
  const mapTrack = (id, meta) => ({
    id,
    name: id + '.replay',
    color: 0xffffff,
    visible: true,
    offset: 0,
    clip: { meta },
  });
  const track = (id, map) => mapTrack(id, { map });

  assert.deepEqual(
    resolveReplayMapInfo(track('a', ' Surf_Boreas '), track('b', 'SURF_BOREAS')),
    { mapA: 'Surf_Boreas', mapB: 'SURF_BOREAS', mapStatus: 'same' },
  );
  assert.deepEqual(
    resolveReplayMapInfo(track('a', ' surf_boreas '), track('b', 'surf_null')),
    { mapA: 'surf_boreas', mapB: 'surf_null', mapStatus: 'different' },
  );
  assert.deepEqual(
    resolveReplayMapInfo(track('a', 'surf_boreas'), track('b', '')),
    { mapA: 'surf_boreas', mapB: '', mapStatus: 'unknown' },
  );
  assert.deepEqual(
    resolveReplayMapInfo(track('a', '   '), track('b', 'surf_boreas')),
    { mapA: '', mapB: 'surf_boreas', mapStatus: 'unknown' },
  );
  assert.deepEqual(
    resolveReplayMapInfo(track('a', 'surf_boreas'), mapTrack('b', null)),
    { mapA: 'surf_boreas', mapB: '', mapStatus: 'unknown' },
  );
  assert.deepEqual(
    resolveReplayMapInfo({ clip: {} }, track('b', 'surf_boreas')),
    { mapA: '', mapB: 'surf_boreas', mapStatus: 'unknown' },
  );
  assert.deepEqual(
    resolveReplayMapInfo(track('a', ''), track('b', '  ')),
    { mapA: '', mapB: '', mapStatus: 'unknown' },
    '两侧都没有地图名不能视为 same',
  );
});

test('viewer compare: spatialAllowed=false 回退时间对齐且不产出能量与空间关键点', async () => {
  const { computeReplayComparison, compareFrameAtClockTime } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-gating',
  );
  const makeTrack = (id, name, frames, map) => {
    const n = frames.length;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    let maxSpeed = 0;
    for (let i = 0; i < n; i++) {
      const f = frames[i];
      t[i] = f.t;
      pos[i * 3] = f.x;
      pos[i * 3 + 1] = f.y;
      pos[i * 3 + 2] = f.z;
      ang[i * 3] = f.yaw;
      ang[i * 3 + 1] = f.pitch ?? 0;
      ang[i * 3 + 2] = 0;
      vel[i * 3] = f.vx;
      vel[i * 3 + 1] = f.vy;
      vel[i * 3 + 2] = f.vz;
      maxSpeed = Math.max(maxSpeed, Math.hypot(f.vx, f.vy, f.vz));
    }
    return {
      id,
      name,
      color: 0xe6c35c,
      visible: true,
      offset: 0,
      clip: {
        id,
        name,
        count: n,
        t,
        pos,
        ang,
        vel,
        duration: t[n - 1],
        bbox: { min: [0, 0, -1000], max: [100, 200, 0] },
        maxSpeed,
        resolvedPath: '.replay',
        rule: { version: 2, name: '默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons: null,
        ducked: null,
        onGround: null,
        eyeHeight: null,
        duckProfile: null,
        meta: { map },
      },
    };
  };

  const framesA = [];
  const framesB = [];
  for (let i = 0; i <= 20; i++) {
    const sec = i * 0.2;
    framesA.push({ t: sec, x: 0, y: 100, z: -sec * 500, yaw: 0, vx: 0, vy: 0, vz: -500 });
    const drop = i >= 10;
    framesB.push({
      t: i * 0.22,
      x: 20,
      y: 115,
      z: -sec * 500,
      yaw: 10,
      vx: 0,
      vy: 0,
      vz: drop ? 300 : 500,
    });
  }
  const trackA = makeTrack('a', 'runA.replay', framesA, ' Surf_Boreas ');
  const trackB = makeTrack('b', 'runB.replay', framesB, 'surf_boreas');

  const trusted = computeReplayComparison(trackA, trackB, 'spatial');
  assert.ok(trusted);
  assert.equal(trusted.alignMode, 'spatial');
  assert.equal(trusted.mapA, 'Surf_Boreas');
  assert.equal(trusted.mapB, 'surf_boreas');
  assert.equal(trusted.mapStatus, 'same');
  assert.equal(trusted.runFrameCountA, framesA.length, '正式跑段帧数不受抽样影响');
  assert.equal(trusted.runFrameCountB, framesB.length);
  assert.ok(Array.isArray(trusted.lineBands), '同图可信时产出偏差色带数组');
  const heightMoment = trusted.keyMoments.find((m) => m.kind === 'height');
  assert.ok(heightMoment, '同图可信时保留空间偏离关键点');
  assert.equal(heightMoment.label, 'B 相对 A 偏右 20u');
  assert.equal(heightMoment.detail, '3D 偏离 25u');

  const untrusted = computeReplayComparison(trackA, trackB, 'spatial', false);
  assert.ok(untrusted);
  assert.equal(untrusted.alignMode, 'time', '不可信且请求 spatial 时回退到 time');
  assert.equal(untrusted.mapStatus, 'same');
  assert.equal(untrusted.lineBands.length, 0, '不可信时数据层不产出偏差带');
  assert.ok(untrusted.keyMoments.length >= 1);
  assert.ok(untrusted.keyMoments.every((m) => m.kind === 'speed'), '不可信时关键点只保留速度类');
  assert.equal(untrusted.keyMoments[0].label, 'B 速度差 -200 u/s');
  assert.equal(untrusted.keyMoments[0].detail, 'A 500 · B 300 u/s');

  const byTime = computeReplayComparison(trackA, trackB, 'time');
  assert.ok(byTime);
  assert.equal(byTime.alignMode, 'time');
  assert.deepEqual(untrusted.summaryA, byTime.summaryA);
  assert.deepEqual(untrusted.summaryB, byTime.summaryB);
  assert.deepEqual(
    untrusted.frames.map((f) => [f.indexA, f.indexB, f.deltaTime, f.speedA, f.speedB]),
    byTime.frames.map((f) => [f.indexA, f.indexB, f.deltaTime, f.speedA, f.speedB]),
    '回退必须实际按时间匹配而不只是改标签',
  );




  const cursor = compareFrameAtClockTime(untrusted, trackA.offset + 1.0);
  assert.ok(cursor, '地图不可信时逐帧游标仍可用');
  assert.ok(Number.isFinite(cursor.speedA) && Number.isFinite(cursor.speedB));

  const trackDifferent = {
    ...trackB,
    id: 'b-diff',
    clip: { ...trackB.clip, meta: { map: 'surf_null' } },
  };
  const diffCmp = computeReplayComparison(trackA, trackDifferent, 'spatial', false);
  assert.ok(diffCmp);
  assert.equal(diffCmp.mapStatus, 'different');
  assert.equal(diffCmp.mapA, 'Surf_Boreas');
  assert.equal(diffCmp.mapB, 'surf_null');
  assert.equal(diffCmp.alignMode, 'time');
  assert.equal(diffCmp.lineBands.length, 0);
  assert.ok(diffCmp.keyMoments.every((m) => m.kind === 'speed'));

  const lossFramesA = [];
  const lossFramesB = [];
  for (let i = 0; i <= 10; i++) {
    const t = i * 0.1;
    lossFramesA.push({ t, x: 0, y: 100, z: -500 * t, yaw: 0, vx: 0, vy: 0, vz: -500 });
    lossFramesB.push({ t, x: 0, y: i === 10 ? 90 : 100, z: -500 * t, yaw: 0, vx: 0, vy: 0, vz: -500 });
  }
  const lossCmp = computeReplayComparison(
    makeTrack('loss-a', 'lossA.replay', lossFramesA, 'surf_loss'),
    makeTrack('loss-b', 'lossB.replay', lossFramesB, 'surf_loss'),
    'time',
  );
  assert.ok(lossCmp);
  assert.equal(lossCmp.alignMode, 'time');
  assert.equal(lossCmp.lineBands.length, 0, '重合轨迹无路线偏差');
});

test('viewer compare: 关键点方向词与主体（B 相对 A）覆盖偏航左右、俯仰上下与高低左右', async () => {
  const { computeReplayComparison, displayAngleDeltaDeg } = await loadTsBundle('src/replay/compare/metrics.ts', 'replay-compare-moment-labels');
  const makeTrack = (id, name, frames) => {
    const n = frames.length;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    let maxSpeed = 0;
    for (let i = 0; i < n; i++) {
      const f = frames[i];
      t[i] = f.t;
      pos[i * 3] = f.x;
      pos[i * 3 + 1] = f.y;
      pos[i * 3 + 2] = f.z;
      ang[i * 3] = f.yaw;
      ang[i * 3 + 1] = f.pitch ?? 0;
      ang[i * 3 + 2] = 0;
      vel[i * 3] = 0;
      vel[i * 3 + 1] = 0;
      vel[i * 3 + 2] = -500;
      maxSpeed = Math.max(maxSpeed, 500);
    }
    return {
      id,
      name,
      color: 0xe6c35c,
      visible: true,
      offset: 0,
      clip: {
        id,
        name,
        count: n,
        t,
        pos,
        ang,
        vel,
        duration: t[n - 1],
        bbox: { min: [-100, 0, -1000], max: [100, 200, 0] },
        maxSpeed,
        resolvedPath: '.replay',
        rule: { version: 2, name: '默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons: null,
        ducked: null,
        onGround: null,
        eyeHeight: null,
        duckProfile: null,
        meta: { map: 'surf_test' },
      },
    };
  };
  const straight = (id, name, opts = {}) => {
    const frames = [];
    for (let i = 0; i <= 10; i++) {
      const t = i * 0.1;
      frames.push({
        t,
        x: opts.x ?? 0,
        y: opts.y ?? 100,
        z: -(opts.forward ?? 0) - 500 * t,
        yaw: opts.yaw ?? 0,
        pitch: opts.pitch ?? 0,
      });
    }
    return makeTrack(id, name, frames);
  };
  const base = straight('a', 'a.replay');
  const momentShape = (cmp) => cmp.keyMoments.map((m) => ({ kind: m.kind, label: m.label, detail: m.detail }));

  const angleLeft = computeReplayComparison(base, straight('b', 'b.replay', { yaw: 18 }), 'spatial');
  assert.ok(angleLeft);
  assert.equal(angleLeft.lineBands.length, 0, '纯朝向差不产生偏差带');
  assert.deepEqual(momentShape(angleLeft), [
    { kind: 'angle', label: '视角差 18°', detail: 'B 相对 A 偏航左 18° · 俯仰 0°' },
  ]);

  const angleRight = computeReplayComparison(base, straight('b', 'b.replay', { yaw: -18 }), 'spatial');
  assert.ok(angleRight);
  assert.deepEqual(momentShape(angleRight), [
    { kind: 'angle', label: '视角差 18°', detail: 'B 相对 A 偏航右 18° · 俯仰 0°' },
  ]);

  const anglePitchUp = computeReplayComparison(base, straight('b', 'b.replay', { yaw: 18, pitch: 12 }), 'spatial');
  assert.ok(anglePitchUp);
  assert.deepEqual(momentShape(anglePitchUp), [
    { kind: 'angle', label: '视角差 22°', detail: 'B 相对 A 偏航左 18° · 俯仰上 12°' },
  ]);

  const anglePitchDown = computeReplayComparison(base, straight('b', 'b.replay', { yaw: -18, pitch: -12 }), 'spatial');
  assert.ok(anglePitchDown);
  assert.deepEqual(momentShape(anglePitchDown), [
    { kind: 'angle', label: '视角差 22°', detail: 'B 相对 A 偏航右 18° · 俯仰下 12°' },
  ]);

  const angleRoundedParts = computeReplayComparison(
    base,
    straight('b', 'b.replay', { yaw: 17.6, pitch: 11.6 }),
    'spatial',
  );
  assert.ok(angleRoundedParts);
  assert.deepEqual(momentShape(angleRoundedParts), [
    { kind: 'angle', label: '视角差 22°', detail: 'B 相对 A 偏航左 18° · 俯仰上 12°' },
  ], '合成角由已舍入的偏航/俯仰分量再合成，不是原始分量各自舍入');

  assert.equal(displayAngleDeltaDeg(10.4, 10.4), 14, '显示用视角差先对偏航/俯仰各取整再合成（原始 hypot 舍入为 15）');
  assert.equal(displayAngleDeltaDeg(17.6, 11.6), 22, '显示用视角差与已舍入分量的关键点口径一致');

  const anglePitchOnly = computeReplayComparison(base, straight('b', 'b.replay', { pitch: 18 }), 'spatial');
  assert.ok(anglePitchOnly);
  assert.deepEqual(momentShape(anglePitchOnly), [
    { kind: 'angle', label: '视角差 18°', detail: 'B 相对 A 偏航 0° · 俯仰上 18°' },
  ]);

  const heightCases = [
    { dx: 20, dy: 15, dir: '偏右', mag: 20 },
    { dx: -20, dy: -15, dir: '偏左', mag: 20 },
    { dx: 5, dy: 20, dir: '偏高', mag: 20 },
    { dx: -5, dy: -20, dir: '偏低', mag: 20 },
    { dx: 0, dy: 0, forward: 20, dir: '偏前', mag: 20 },
    { dx: 0, dy: 0, forward: -20, dir: '偏后', mag: 20 },
  ];
  for (const c of heightCases) {
    const cmp = computeReplayComparison(
      base,
      straight('b', 'b.replay', { x: c.dx, y: 100 + c.dy, forward: c.forward }),
      'spatial',
    );
    assert.ok(cmp);
    assert.equal(cmp.lineBands.length, 0, '固定 10u 平移低于 48u 阈值不产生偏差带');
    assert.deepEqual(momentShape(cmp), [
      {
        kind: 'height',
        label: 'B 相对 A ' + c.dir + ' ' + c.mag + 'u',
        detail: '3D 偏离 ' + Math.round(Math.hypot(c.dx, c.dy, c.forward ?? 0)) + 'u',
      },
    ]);
  }
});

test('viewer compare: 真实夹具地图三态、不可信门控与成对时长显示恒等式（缺夹具时跳过）', async () => {
  const recPath = path.join(root, 'test', 'replay', 'replay_css_4060_0_712551_1791246599.rec');
  const boreasPath = path.join(root, 'test', 'replay', 'surf_boreas.replay');
  const nullPath = path.join(root, 'test', 'replay', 'surf_null_4.replay');
  if (!existsSync(recPath) || !existsSync(boreasPath) || !existsSync(nullPath)) return;

  const rule = { version: 2, name: 'default', axesMode: 'shavit', yawMode: 'shavit' };
  const recClip = gokzMod.clipFromGokzRec('rec', gokzMod.parseGokzRec(readFileSync(recPath)), rule).clip;
  const boreasClip = shavitMod.clipFromShavitReplay(
    'boreas',
    shavitMod.parseShavitReplay(readFileSync(boreasPath)),
    rule,
  ).clip;
  const nullClip = shavitMod.clipFromShavitReplay(
    'surf_null',
    shavitMod.parseShavitReplay(readFileSync(nullPath)),
    rule,
  ).clip;
  const { computeReplayComparison, resolveReplayMapInfo } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-metrics-fixtures',
  );
  const { formatDurationPair } = await loadTsBundle(
    'src/replay/compare/format.ts',
    'replay-compare-format-fixtures',
  );
  const track = (id, name, clip) => ({ id, name, color: 0xffffff, visible: true, offset: 0, clip });
  const rec = track('rec', 'rec.rec', recClip);
  const boreas = track('boreas', 'surf_boreas.replay', boreasClip);
  const surfNull = track('surf_null', 'surf_null_4.replay', nullClip);

  assert.deepEqual(resolveReplayMapInfo(rec, boreas), { mapA: '', mapB: 'surf_boreas', mapStatus: 'unknown' });
  assert.deepEqual(resolveReplayMapInfo(boreas, surfNull), {
    mapA: 'surf_boreas',
    mapB: 'surf_null',
    mapStatus: 'different',
  });
  assert.deepEqual(resolveReplayMapInfo(boreas, { ...boreas, id: 'boreas2' }), {
    mapA: 'surf_boreas',
    mapB: 'surf_boreas',
    mapStatus: 'same',
  });

  const cmp = computeReplayComparison(rec, boreas, 'spatial', false);
  assert.ok(cmp);
  assert.equal(cmp.alignMode, 'time');
  assert.equal(cmp.mapStatus, 'unknown');
  assert.equal(cmp.mapA, '');
  assert.equal(cmp.mapB, 'surf_boreas');
  assert.equal(cmp.lineBands.length, 0);
  assert.equal(cmp.runFrameCountA, recClip.meta.frameCount, 'A 暴露正式跑段未抽样帧数');
  assert.equal(cmp.runFrameCountB, boreasClip.meta.frameCount);
  assert.ok(cmp.frames.length <= 600, '抽样帧数量有上限');
  assert.ok(cmp.runFrameCountA > cmp.frames.length, '长跑段的 frames 只是抽样');
  assert.ok(cmp.keyMoments.length >= 1);
  assert.ok(cmp.keyMoments.every((m) => m.kind === 'speed'));
  const cmpSpeedLabel = cmp.keyMoments[0].label.match(/^B 速度差 ([+-]?\d+(?:\.\d+)?) u\/s$/);
  const cmpSpeedShown = cmp.keyMoments[0].detail.match(/^A (\d+) · B (\d+) u\/s$/);
  assert.ok(cmpSpeedLabel && cmpSpeedShown);
  assert.equal(Number(cmpSpeedLabel[1]), Number(cmpSpeedShown[2]) - Number(cmpSpeedShown[1]), '水平速度差必须等于显示的 B − A');
  const pair = formatDurationPair(cmp.summaryA.duration, cmp.summaryB.duration);
  assert.equal(pair.aText, '39.44');
  assert.equal(pair.bText, '39.66');
  assert.equal(pair.deltaSec, 0.22);
  assert.equal(pair.deltaText, '+0.22');
  assert.equal(pair.verdict, 'slower');
  assert.equal(pair.verdictText, 'B 比 A 慢 0.22 s');
  assert.equal(
    Math.round(Number(pair.bText) * 100) - Math.round(Number(pair.aText) * 100),
    Math.round(pair.deltaSec * 100),
    '真实夹具显示的 A/B 用时与差值满足同一小数位减法恒等式',
  );

  const diffCmp = computeReplayComparison(boreas, surfNull, 'spatial', false);
  assert.ok(diffCmp);
  assert.equal(diffCmp.alignMode, 'time');
  assert.equal(diffCmp.mapStatus, 'different');
  assert.equal(diffCmp.mapA, 'surf_boreas');
  assert.equal(diffCmp.mapB, 'surf_null');
  assert.equal(diffCmp.lineBands.length, 0);
  assert.ok(diffCmp.keyMoments.length >= 1);
  assert.ok(diffCmp.keyMoments.every((m) => m.kind === 'speed'));
  const speedLabel = diffCmp.keyMoments[0].label.match(/^B 速度差 ([+-]?\d+(?:\.\d+)?) u\/s$/);
  const speedShown = diffCmp.keyMoments[0].detail.match(/^A (\d+) · B (\d+) u\/s$/);
  assert.ok(speedLabel && speedShown);
  assert.equal(Number(speedLabel[1]), Number(speedShown[2]) - Number(speedShown[1]), '速度差必须等于显示的 B − A');

  const sameCmp = computeReplayComparison(boreas, { ...boreas, id: 'boreas2' }, 'spatial');
  assert.ok(sameCmp);
  assert.equal(sameCmp.alignMode, 'spatial');
  assert.equal(sameCmp.mapStatus, 'same');
  assert.equal(sameCmp.mapA, 'surf_boreas');
  assert.equal(sameCmp.mapB, 'surf_boreas');
  assert.equal(sameCmp.lineBands.length, 0, '同轨对比无路线偏差带');
});

// ── 属性测试（Property-Based Tests，确定性 PRNG 驱动）─────────────────────────────────
function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('prop: FrameBudgetController 增量计数与低刷/单槽不变量（含 3.6/4.8 精确边界）', () => {
  const saved = saveBudgetGlobals();
  try {
    // 边界反例回归：120 帧精确 4.8 与 3.6 不得因 Float32 截断出现负计数
    for (const edgeDt of [4.8, 3.6]) {
      const ctrl = new FrameBudgetController();
      const ctx = createRenderFrameContext();
      for (let i = 0; i < 120; i++) ctrl.update(1, edgeDt, ctx);
      assert.equal(globalThis.__vbspBudget.doubles30, 0);
      assert.equal(globalThis.__vbspBudget.doubles120, 0);
      assert.equal(globalThis.__vbspBudget.doublePct, 0);
      assert.equal(ctrl.level, 0);
    }

    // 2000 帧随机流：对照精确滑窗 Oracle 验证所有不变量
    const rng = makePrng(0x51a7b3c9);
    const ctrl = new FrameBudgetController();
    const ctx = createRenderFrameContext();
    const dtChoices = [3.1, 3.6, 4.2, 4.8, 4.800001, 6.2, 16.67, 0, NaN];
    let win60 = [];
    let win30 = [];
    let win120 = [];
    for (let step = 0; step < 2000; step++) {
      const r = rng();
      if (r < 0.01) {
        ctrl.reset();
        win60 = [];
        win30 = [];
        win120 = [];
        continue;
      }
      if (r < 0.025) {
        ctrl.softResetWindow();
        win60 = [];
        win30 = [];
        win120 = [];
        // softResetWindow 丢弃下一帧采样
        ctrl.update(1, 200, ctx, false);
        assert.equal(globalThis.__vbspBudget.doubles120, 0);
        continue;
      }
      const dtMs = dtChoices[Math.floor(rng() * dtChoices.length)];
      const lowRefresh = rng() < 0.15;
      ctrl.update(rng() * 4, dtMs, ctx, lowRefresh);
      if (dtMs > 0) {
        const isD = dtMs > 4.8 ? 1 : 0;
        win60.push(isD);
        if (win60.length > 60) win60.shift();
        win30.push(isD);
        if (win30.length > 30) win30.shift();
        win120.push(isD);
        if (win120.length > 120) win120.shift();
      }
      const b = globalThis.__vbspBudget;
      const exp30 = win30.reduce((a, x) => a + x, 0);
      const exp120 = win120.reduce((a, x) => a + x, 0);
      const expPct = win60.length ? +(win60.reduce((a, x) => a + x, 0) / win60.length).toFixed(3) : 0;
      assert.equal(b.doubles30, exp30, `step=${step} doubles30`);
      assert.equal(b.doubles120, exp120, `step=${step} doubles120`);
      assert.equal(b.doublePct, expPct, `step=${step} doublePct`);
      assert.ok(b.doublePct >= 0 && b.doublePct <= 1, `step=${step} doublePct bounds`);
      if (lowRefresh) assert.equal(ctrl.level, 0, `step=${step} lowRefresh forces L0`);
    }
  } finally {
    restoreBudgetGlobals(saved);
  }
});

test('prop: FramePacer 高低刷分位数与滚动采样窗口', async () => {
  const { FramePacer } = await loadTsBundle('src/renderer-shared/render/frame-pacer.ts', 'frame-pacer-prop');
  const rng = makePrng(0x5994);
  for (const hz of [59.94, 144, 320]) {
    const pacer = new FramePacer({ renderMode: 'main' });
    let now = 1;
    pacer.beginRaf(now, now);
    for (let i = 0; i < 300; i++) {
      now += i === 20 ? 166 : 1000 / hz + rng() * 0.2;
      pacer.beginRaf(now, now + rng(), 1 / 66);
    }
    const { rafDt, rafCount, lowRefreshDisplay } = pacer.snapshot();
    assert.equal(lowRefreshDisplay, hz === 59.94);
    assert.equal(rafCount, 240);
    assert.ok(rafDt.p50 <= rafDt.p95 && rafDt.p95 <= rafDt.p99 && rafDt.p99 <= rafDt.max);
    assert.ok(rafDt.max < 1000 / hz + 0.21);
  }
});

test('prop: PlayerPresentation beginFrame 单次调用与 tick 快照复用不变量', async () => {
  const { createPlayerPresentation } = await loadTsBundle('src/ts-shared/app/player-presentation.ts', 'pp-prop');
  const rng = makePrng(0x77aa11cc);
  for (let i = 0; i < 300; i++) {
    let quota = Math.floor(rng() * 4);
    let beginCalls = 0;
    let stateCalls = 0;
    const returnsTickState = rng() < 0.75;
    const mutatesAfterTick = rng() < 0.3;
    const eventsToEmit = rng() < 0.25 ? 1 + Math.floor(rng() * 3) : 0;
    let pendingEv = eventsToEmit;
    const fakeState = { posX: i, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, yaw: 0, pitch: 0, eyeHeight: 64, onGround: true };
    const phys = {
      tick: () => (returnsTickState ? fakeState : undefined),
      state: () => { stateCalls++; return fakeState; },
      take_event: () => (pendingEv-- > 0 ? { kind: 'teleport' } : null),
    };
    const pp = createPlayerPresentation({
      phys: () => phys,
      gameplay: () => null,
      input: () => ({ keys: 0, dx: 0, dy: 0 }),
      clearInputDeltas: () => {},
      hooks: {
        beginFrame: () => {
          beginCalls++;
          if (quota <= 0) return { run: false };
          quota--;
          return { run: true, dtOverride: 1 / 66 };
        },
        afterTick: () => mutatesAfterTick,
        onPhysEvent: () => {},
      },
    });
    const prevQuota = quota;
    const ran = pp.update(1000 + i * 16);
    assert.equal(beginCalls, 1, `iter=${i} beginFrame 必须严格只调用 1 次`);
    assert.equal(ran, prevQuota > 0, `iter=${i} quota=${prevQuota} 不得被吞步`);
    if (ran) {
      const expectStateCall = mutatesAfterTick || eventsToEmit > 0 || !returnsTickState;
      assert.equal(stateCalls, expectStateCall ? 1 : 0, `iter=${i} state() 调用次数`);
    }
  }
});

test('prop: EntitySystem.events 高频 emit 内存上界与尾部保序', () => {
  const sys = new EntitySystem({});
  const rng = makePrng(0x9933ee11);
  const oracle = [];
  for (let i = 0; i < 6000; i++) {
    const kind = 'ev_' + Math.floor(rng() * 10);
    sys.emit({ kind, detail: String(i) });
    oracle.push(String(i));
    assert.ok(sys.events.length < 2048, `i=${i} len=${sys.events.length}`);
    const last = sys.events[sys.events.length - 1];
    assert.equal(last.detail, oracle[oracle.length - 1]);
  }
  const n = sys.events.length;
  for (let k = 0; k < n; k++) {
    assert.equal(sys.events[k].detail, oracle[oracle.length - n + k]);
  }
});

test('prop: mirrorFrameContext 瞬态字段隔离与对象原地复用', () => {
  const savedDebug = globalThis.__vbspDebug;
  const savedLevel = globalThis.__vbspBudgetLevel;
  const savedDt = globalThis.__vbspLastFrameDtMs;
  const savedForce = globalThis.__vbspWaterForcePass;
  try {
    delete globalThis.__vbspDebug;
    const rng = makePrng(0x11223344);
    const ctx = createRenderFrameContext();
    let firstRef = null;
    for (let i = 0; i < 300; i++) {
      ctx.budgetLevel = Math.floor(rng() * 3);
      ctx.lastFrameDtMs = +(rng() * 20).toFixed(2);
      ctx.lowRefresh = rng() < 0.5;
      ctx.predictiveActive = rng() < 0.5;
      ctx.predSkipWaterRt = rng() < 0.5;
      ctx.waterForcePass = rng() < 0.3;
      mirrorFrameContext(ctx);
      if (firstRef === null) firstRef = globalThis.__vbspDebug;
      assert.equal(globalThis.__vbspDebug, firstRef, '连续帧应原地复用同一 __vbspDebug 对象');
      assert.deepEqual(Object.keys(globalThis.__vbspDebug).sort(), ['budgetLevel', 'lastFrameDtMs']);
      assert.equal(globalThis.__vbspWaterForcePass === true, ctx.waterForcePass);
    }
  } finally {
    if (savedDebug === undefined) delete globalThis.__vbspDebug; else globalThis.__vbspDebug = savedDebug;
    if (savedLevel === undefined) delete globalThis.__vbspBudgetLevel; else globalThis.__vbspBudgetLevel = savedLevel;
    if (savedDt === undefined) delete globalThis.__vbspLastFrameDtMs; else globalThis.__vbspLastFrameDtMs = savedDt;
    if (savedForce === undefined) delete globalThis.__vbspWaterForcePass; else globalThis.__vbspWaterForcePass = savedForce;
  }
});

test('prop: MouseBuffer + layerMouseDelta + bindAdaptiveMouseDelta Edge 防跳变与单源锁存', () => {
  const rng = makePrng(0xdeadbeef);
  const buf = new MouseBuffer();
  const listeners = new Map();
  const target = {
    isSecureContext: true,
    onpointerrawupdate: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  let locked = false;
  let discardExpected = false;
  let rawActiveExpected = false;
  const outputs = [];
  const binding = bindAdaptiveMouseDelta({
    target,
    isActive: () => locked,
    onDelta: (mx, my) => {
      const r = buf.process(mx, my);
      if (!r) return;
      outputs.push(layerMouseDelta(r.dx, r.dy, 1.5));
    },
  });
  const emit = (type, ev) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };

  for (let i = 0; i < 1000; i++) {
    const op = rng();
    if (op < 0.05) {
      locked = !locked;
      buf.onLockChange(locked);
      binding.resetRawLatch();
      discardExpected = true;
      rawActiveExpected = false;
      continue;
    }
    const dx = rng() < 0.05 ? (rng() < 0.5 ? 1e6 : -1e6) : (rng() - 0.5) * 400;
    const dy = rng() < 0.05 ? (rng() < 0.5 ? 1e6 : -1e6) : (rng() - 0.5) * 400;
    const beforeLen = outputs.length;
    if (op < 0.55) {
      emit('pointerrawupdate', { movementX: dx, movementY: dy });
      if (locked && (dx !== 0 || dy !== 0)) {
        rawActiveExpected = true;
        if (discardExpected) {
          assert.equal(outputs.length, beforeLen, '锁定首事件必须被丢弃');
          discardExpected = false;
        } else {
          assert.equal(outputs.length, beforeLen + 1);
          const out = outputs[outputs.length - 1];
          assert.ok(Math.abs(out.dx) <= INPUT_CLAMP && Math.abs(out.dy) <= INPUT_CLAMP);
        }
      }
    } else {
      emit('mousemove', { movementX: dx, movementY: dy });
      if (locked && !rawActiveExpected) {
        if (discardExpected) {
          assert.equal(outputs.length, beforeLen, '锁定首事件必须被丢弃');
          discardExpected = false;
        } else {
          assert.equal(outputs.length, beforeLen + 1);
          const out = outputs[outputs.length - 1];
          assert.ok(Math.abs(out.dx) <= INPUT_CLAMP && Math.abs(out.dy) <= INPUT_CLAMP);
        }
      } else {
        assert.equal(outputs.length, beforeLen, '未锁定或 raw 已激活时 mousemove 不得双计');
      }
    }
  }
  binding.dispose();
});

test('prop: SimClock 欠账守恒与单调步数不变量', () => {
  const rng = makePrng(0x44556677);
  let stepped = 0;
  const clock = createSimClock({
    step: () => { stepped++; },
    getTargetHz: () => 1000,
    getCapHz: () => 1000,
  });
  let t = 1000;
  clock.pump(t);
  for (let i = 0; i < 300; i++) {
    t += 0.5 + rng() * 8;
    const prevSteps = clock.stats.steps;
    clock.pump(t);
    assert.ok(clock.stats.steps >= prevSteps);
    assert.equal(clock.stats.steps, stepped);
  }
});

// ── 确定性属性测试：非有限值 / 缓存键 / 差角 / 重触发延迟等边界不变量 ──────────
// 全部只用 node:test + 纯函数或最小宿主（鸭子类型），
// 不依赖浏览器、wasm 与 DOM。
const { EventQueue } = await loadTsBundle('src/ts-shared/entity/event-queue.ts', 'entity-event-queue-prop');
const { ChatOverlay } = await loadTs('src/ts-shared/dom/chat-overlay.ts', 'chat-overlay-prop');
const { ReplayPlayer } = await loadTsBundle('src/replay/player.ts', 'replay-player-prop');

/** 确定性 PRNG 均匀取数。 */
function w15Range(rng, lo, hi) {
  return lo + (hi - lo) * rng();
}

/** 加载一个 EntitySystem：VMF 块文本 + 实体体积，可选在 load 前给 host 打补丁。 */
function w15LoadSystem(blocks, volumes, setupHost) {
  const rec = createRecordingHost();
  if (setupHost) setupHost(rec.host, rec);
  const sys = new EntitySystem({ host: rec.host });
  sys.load({ entities_text: blocks.map(s6Block).join('\n'), volumes: volumes || [] });
  return { sys, host: rec.host, player: rec.player, calls: rec.calls };
}

/** 供触发的体积形状（EntityVolume 的最小 JSON 镜像）。 */
function w15BoxVolume(index, half) {
  return [{
    index,
    model: '*1',
    origin: [0, 0, 0],
    brushes: [{ mins: [-half, -half, -half], maxs: [half, half, half], planes: [] }],
  }];
}

test('prop: EventQueue 非有限 delay 归一，熔断只丢已到期事件、未来事件保留', () => {
  const rng = makePrng(0x51a7e001);

  // 熔断回归点：3 个已到期 + 2 个未来，maxEvents=1 时只能丢已到期的那 2 个。
  {
    const q = new EventQueue();
    const target = { fired: [], acceptInput(input) { this.fired.push(input); } };
    q.addEventForEntityVoid(target, 'due1', 0, null, null);
    q.addEventForEntityVoid(target, 'due2', -1, null, null);
    q.addEventForEntityVoid(target, 'due3', 0, null, null);
    q.addEventForEntityVoid(target, 'future1', 5, null, null);
    q.addEventForEntityVoid(target, 'future2', 6, null, null);
    assert.equal(q.serviceEvents(0, 1), 1);
    assert.equal(q.pendingCount, 2, '熔断只能丢已到期事件（旧实现 length=0 会把未来事件一起清掉）');
    assert.deepEqual(q.snapshot().map((ev) => ev.fireTime), [5, 6]);
    assert.equal(q.serviceEvents(Number.NaN, 10), 0, 'NaN now 归一为引擎时间 0，未来事件仍不派发');
    assert.equal(q.pendingCount, 2);
    assert.equal(q.serviceEvents(Number.POSITIVE_INFINITY, 10), 0, 'Inf 同样被 Number.isFinite 归一为引擎时间 0，未来事件不派发');
    assert.equal(q.pendingCount, 2);
    assert.equal(q.serviceEvents(1e6, 10), 2, '有限的超大 now 才派发全部到期事件');
    assert.equal(q.pendingCount, 0);
  }

  // 随机属性：非有限 delay 归一为 0（立即到期），插入稳定 FIFO，派发顺序 = fireTime 升序。
  for (let iter = 0; iter < 12; iter += 1) {
    const q = new EventQueue();
    const target = { fired: [], acceptInput(input) { this.fired.push(input); } };
    const total = 1 + Math.floor(rng() * 9);
    const labels = [];
    const fireTimes = [];
    for (let i = 0; i < total; i += 1) {
      const r = rng();
      let delay;
      if (r < 0.2) delay = Number.NaN;
      else if (r < 0.3) delay = Number.POSITIVE_INFINITY;
      else if (r < 0.4) delay = Number.NEGATIVE_INFINITY;
      else if (r < 0.55) delay = 0;
      else delay = w15Range(rng, -2, 20);
      const label = 'e' + i;
      labels.push(label);
      fireTimes.push(Number.isFinite(delay) ? delay : 0);
      q.addEventForEntityVoid(target, label, delay, null, null);
    }
    const entries = labels.map((label, i) => ({ label, t: fireTimes[i], i }));
    entries.sort((a, b) => (a.t - b.t) || (a.i - b.i));
    assert.deepEqual(
      q.snapshot().map((ev) => ev.targetInput),
      entries.map((entry) => entry.label),
      'fireTime 排序稳定且非有限 delay 归一为 0',
    );
    for (const ev of q.snapshot()) assert.ok(Number.isFinite(ev.fireTime));

    const now = w15Range(rng, -1, 15);
    const maxEvents = 1 + Math.floor(rng() * total);
    const dueCount = entries.filter((entry) => entry.t <= now).length;
    const expectCount = Math.min(maxEvents, dueCount);
    assert.equal(q.serviceEvents(now, maxEvents), expectCount);
    assert.deepEqual(target.fired, entries.slice(0, expectCount).map((entry) => entry.label));
    assert.equal(q.pendingCount, total - dueCount, '派发/熔断后剩余数 = 未到期事件数');
    for (const ev of q.snapshot()) {
      assert.ok(Number.isFinite(ev.fireTime) && ev.fireTime > now, '队列里只允许有限且未到期的事件');
    }
    assert.equal(q.serviceEvents(now + 1000, total + 1), total - dueCount, '熔断只丢已到期事件，未来事件必须全部派发');
    const expectedFired = entries.slice(0, expectCount).map((entry) => entry.label)
      .concat(entries.slice(dueCount).map((entry) => entry.label));
    assert.deepEqual(target.fired, expectedFired, '派发顺序 = fireTime 升序；熔断只丢 maxEvents 之外的已到期事件');
    assert.equal(q.pendingCount, 0);
  }
});

test('prop: trigger_push 接触回合登记 touchingEntities 并 fire OnStartTouch', () => {
  const baseVolume = w15BoxVolume(0, 40);
  const triggerFlat = (extra) => [
    'classname', 'trigger_push',
    'targetname', 'push1',
    'pushdir', '0 0 0',
    'speed', '100',
    'OnStartTouch#1', 'dst,Kill,,5,-1',
  ].concat(extra || []);

  // 非 PUSH_ONCE：进入当帧登记 + fire OnStartTouch，持续接触不重复施力；
  // 离开走 EndTouch 清空登记，重进再给一次。
  {
    const { sys, player: hostPlayer } = w15LoadSystem(
      [triggerFlat(), ['classname', 'info_target', 'targetname', 'dst']],
      baseVolume,
    );
    try {
      const trigger = sys.getEntity(0);
      const player = sys.getPlayer();
      assert.equal(trigger.classname, 'trigger_push');
      assert.equal(trigger.touchingEntities.length, 0);
      sys.frame(0.01);
      assert.equal(trigger.touchingEntities.length, 1, 'startTouch 必须调用基类登记 touchingEntities（ROADMAP #17）');
      assert.equal(trigger.touchingEntities[0], player);
      assert.deepEqual(hostPlayer.velocity, [0, 0, 100], 'pushdir 0 0 0 -> pushDirToYup -> +Z * speed');
      assert.equal(trigger.getBool('__pushApplied'), true);
      assert.equal(sys.eventQueue.pendingCount, 1, 'OnStartTouch 延迟 5s 入队（旧实现 startTouch 根本没有 fire）');
      assert.equal(sys.eventQueue.snapshot()[0].targetName, 'dst');

      sys.frame(0.01);
      assert.deepEqual(hostPlayer.velocity, [0, 0, 100], '同一次接触只施加一次冲量');
      assert.equal(sys.eventQueue.pendingCount, 1);

      hostPlayer.origin = [1000, 0, 0];
      sys.frame(0.01);
      assert.equal(trigger.touchingEntities.length, 0, '离开触发区必须走 EndTouch 清空登记（旧实现永远为空）');
      assert.deepEqual(hostPlayer.velocity, [0, 0, 100]);

      hostPlayer.origin = [0, 0, 0];
      sys.frame(0.01);
      assert.deepEqual(hostPlayer.velocity, [0, 0, 200], '再次进入必须重新施加一次冲量');
      assert.equal(sys.eventQueue.pendingCount, 2);
    } finally {
      sys.dispose();
    }
  }

  // PUSH_ONCE：施力后立即断 touch，避免每帧重复叠加。spawnflags = ALLOW_CLIENTS(1) | PUSH_ONCE(128)。
  {
    const { sys, player: hostPlayer } = w15LoadSystem(
      [triggerFlat(['spawnflags', '129']), ['classname', 'info_target', 'targetname', 'dst']],
      baseVolume,
    );
    try {
      const trigger = sys.getEntity(0);
      sys.frame(0.01);
      assert.deepEqual(hostPlayer.velocity, [0, 0, 100]);
      assert.equal(trigger.getBool('touchDisabled'), true, 'PUSH_ONCE 施力后必须断 touch');
      assert.equal(trigger.touchingEntities.length, 1);
    } finally {
      sys.dispose();
    }
  }

  // 属性：pushdir 经 pushDirToYup（Y-up，pitch/yaw 度）后的冲量与速度成正比。
  const rng = makePrng(0x9e3779b9);
  const pushDirToYup = (flat) => {
    const angles = flat.split(' ').map(Number);
    const pitch = angles[0] * Math.PI / 180;
    const yaw = angles[1] * Math.PI / 180;
    const cp = Math.cos(pitch);
    return [cp * Math.sin(yaw), -Math.sin(pitch), cp * Math.cos(yaw)];
  };
  const dirs = ['0 0 0', '-90 0 0', '0 90 0', '45 30 0'];
  for (let iter = 0; iter < 4; iter += 1) {
    const dir = dirs[Math.floor(rng() * dirs.length)];
    const speed = Math.round(w15Range(rng, 50, 400));
    const { sys, player: hostPlayer } = w15LoadSystem(
      [[
        'classname', 'trigger_push',
        'targetname', 'push1',
        'pushdir', dir,
        'speed', String(speed),
      ], ['classname', 'info_target', 'targetname', 'dst']],
      baseVolume,
    );
    try {
      sys.frame(0.01);
      const expected = pushDirToYup(dir).map((component) => component * speed);
      for (let k = 0; k < 3; k += 1) {
        assert.ok(Math.abs(hostPlayer.velocity[k] - expected[k]) < 1e-6, 'dir=' + dir + ' speed=' + speed);
      }
    } finally {
      sys.dispose();
    }
  }
});

test('prop: func_movelinear SetPosition 不再覆写 startposition（ROADMAP #18）', () => {
  const approxOffset = (actual, expected, message) => {
    assert.equal(actual.length, expected.length, message + ' 维度');
    for (let k = 0; k < expected.length; k += 1) {
      assert.ok(Math.abs(actual[k] - expected[k]) < 1e-9, message + ' [' + k + '] actual=' + actual[k] + ' expected=' + expected[k]);
    }
  };
  const makeLinear = (movedir, distance, startPosition) => {
    const offsets = [];
    const rec = createRecordingHost();
    rec.host.setBrushOffset = (index, offset) => offsets.push([index, Array.from(offset)]);
    const sys = new EntitySystem({ host: rec.host });
    sys.load({
      entities_text: s6Block([
        'classname', 'func_movelinear',
        'targetname', 'ml',
        'movedir', movedir,
        'movedistance', String(distance),
        'speed', '100',
        'StartPosition', String(startPosition),
      ]),
      volumes: w15BoxVolume(0, 10),
    });
    return { sys, offsets };
  };

  // 回归点：spawn 后 SetPosition 只按 (progress - startposition) 施加偏移，绝不回写 startposition。
  {
    const { sys, offsets } = makeLinear('0 0 0', 100, 0.25);
    try {
      const ml = sys.getEntity(0);
      assert.equal(offsets.length, 1, 'spawn 只施加一次偏移');
      assert.equal(offsets[0][0], 0);
      approxOffset(offsets[0][1], [0, 0, 0], 'spawn: distance*(start-start)=0');
      assert.equal(ml.getNumber('startposition'), 0.25);

      sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(0.75));
      sys.frame(0.25);
      approxOffset(offsets.at(-1)[1], [0, 0, 25], '半程按速度推进');
      sys.frame(0.25);
      assert.equal(offsets[offsets.length - 1][0], 0);
      approxOffset(offsets[offsets.length - 1][1], [0, 0, 50], 'movedir 0 0 0 -> +Z，offset=100*(0.75-0.25)');
      assert.equal(ml.getNumber('startposition'), 0.25, 'SetPosition 不得覆写 startposition（旧实现写成 0.75）');
      assert.equal(ml.getNumber('moveLinearProgress'), 0.75);
      assert.equal(ml.getNumber('toggleState'), 0);

      sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(1));
      sys.frame(3.1);
      assert.equal(offsets[offsets.length - 1][0], 0);
      approxOffset(offsets[offsets.length - 1][1], [0, 0, 75], 'SetPosition(1) 满行程');
      assert.equal(ml.getNumber('toggleState'), 2, 'value>=1 -> TS_AT_TOP=2');

      sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(-5));
      sys.frame(3.1);
      assert.equal(offsets[offsets.length - 1][0], 0);
      approxOffset(offsets[offsets.length - 1][1], [0, 0, -25], 'SetPosition 必须 clamp 到 [0,1]');
      assert.equal(ml.getNumber('toggleState'), 0);
      assert.equal(ml.getNumber('startposition'), 0.25, '越界输入也不得改写 startposition');

      sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(2));
      sys.frame(3.1);
      assert.equal(offsets[offsets.length - 1][0], 0);
      approxOffset(offsets[offsets.length - 1][1], [0, 0, 75], 'SetPosition(1) 满行程');
    } finally {
      sys.dispose();
    }
  }

  {
    const { sys, offsets } = makeLinear('-90 0 0', 1000, 0);
    sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(0.1));
    sys.frame(1);
    approxOffset(offsets.at(-1)[1], [0, 100, 0], '部分行程');
    sys.acceptInputOn('ml', 'Open');
    sys.acceptInputOn('ml', 'SetSpeed', Variant.fromFloat(200));
    sys.frame(1);
    approxOffset(offsets.at(-1)[1], [0, 300, 0], '途中改速按剩余距离重算');
    sys.dispose();
  }
  // 属性：随机 StartPosition / SetPosition 序列，偏移恒为 distance*(clamp(v)-start)，startposition 不变。
  const rng = makePrng(0x18f17e);
  for (let iter = 0; iter < 4; iter += 1) {
    const distance = Math.round(w15Range(rng, 10, 300));
    const startPosition = Math.round(rng() * 100) / 100;
    const { sys, offsets } = makeLinear('0 0 0', distance, startPosition);
    try {
      const ml = sys.getEntity(0);
      for (let k = 0; k < 5; k += 1) {
        const value = w15Range(rng, -0.5, 1.5);
        sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(value));
        sys.frame(3.1);
        const clamped = Math.max(0, Math.min(1, value));
        const expectedOffset = distance * (clamped - startPosition);
        assert.ok(Math.abs(offsets[offsets.length - 1][1][2] - expectedOffset) < 1e-9);
        assert.equal(ml.getNumber('startposition'), startPosition, '任意 SetPosition 后 startposition 必须守恒');
        assert.ok(Math.abs(ml.getNumber('moveLinearProgress') - clamped) < 1e-9);
      }
    } finally {
      sys.dispose();
    }
  }

  // movedir 度 → Y-up 方向映射：[-90,0,0] -> +Y，[0,90,0] -> +X，[45,30,0] 走同一公式。
  const dirVector = (flat) => {
    const angles = flat.split(' ').map(Number);
    const pitch = angles[0] * Math.PI / 180;
    const yaw = angles[1] * Math.PI / 180;
    const cp = Math.cos(pitch);
    const forward = [cp * Math.cos(yaw), cp * Math.sin(yaw), -Math.sin(pitch)];
    return [forward[1], forward[2], forward[0]];
  };
  for (const movedir of ['-90 0 0', '0 90 0', '45 30 0']) {
    const { sys, offsets } = makeLinear(movedir, 100, 0.25);
    try {
      sys.acceptInputOn('ml', 'SetPosition', Variant.fromFloat(0.75));
      sys.frame(3.1);
      const expected = dirVector(movedir).map((component) => component * 50);
      const actual = offsets[offsets.length - 1][1];
      for (let k = 0; k < 3; k += 1) {
        assert.ok(Math.abs(actual[k] - expected[k]) < 1e-9, 'movedir=' + movedir);
      }
    } finally {
      sys.dispose();
    }
  }
});

test('prop: logic_relay 重触发锁在 fire 前取 max delay（one-shot 连接不丢失，ROADMAP #24）', () => {
  const buildRelay = (delay, times) => w15LoadSystem(
    [[
      'classname', 'logic_relay',
      'targetname', 'src',
      'OnTrigger#1', 'dst,Kill,,' + delay + ',' + times,
    ], ['classname', 'info_target', 'targetname', 'dst']],
    [],
  );

  for (const [delay, times] of [[0.5, 1], [1.5, 1], [0.75, 2], [0.25, -1]]) {
    const { sys } = buildRelay(delay, times);
    try {
      const relay = sys.getEntity(0);
      assert.equal(sys.acceptInputOn('src', 'Trigger'), 1);
      assert.equal(relay.getBool('waitForRefire'), true);
      assert.equal(sys.eventQueue.pendingCount, 2, 'Kill + EnableRefire 各一条');
      const snap = sys.eventQueue.snapshot();
      assert.equal(snap[0].targetName, 'dst');
      assert.equal(snap[1].targetInput, 'EnableRefire');
      assert.ok(Math.abs(snap[1].fireTime - snap[0].fireTime - 0.001) < 1e-9, '+0.001 晚于最后一条输出');

      sys.frame(0.01);
      assert.equal(
        relay.getBool('waitForRefire'),
        true,
        '重触发锁必须覆盖连接的最大 delay（旧实现 fire 后 one-shot 连接被删，getMaxDelay()=0 提前解锁）',
      );
      sys.acceptInputOn('src', 'Trigger');
      assert.equal(sys.eventQueue.pendingCount, 2, '重触发锁内 Trigger 必须被忽略');

      sys.frame(delay - 0.01);
      assert.equal(relay.getBool('waitForRefire'), true, 'EnableRefire 在最后一条输出 +0.001 才解锁');
      assert.equal(sys.eventQueue.pendingCount, 1);
      sys.frame(0.01);
      assert.equal(relay.getBool('waitForRefire'), false);
      assert.equal(sys.eventQueue.pendingCount, 0);

      // 解锁后再触发：若 times=-1/2 连接仍存在，还会再排 Kill；one-shot 则只剩 EnableRefire。
      sys.acceptInputOn('src', 'Trigger');
      assert.equal(relay.getBool('waitForRefire'), true);
      const after = sys.eventQueue.snapshot();
      if (times === 1) {
        assert.equal(after.length, 1);
        assert.equal(after[0].targetInput, 'EnableRefire');
      } else {
        assert.equal(after.length, 2);
        assert.equal(after[0].targetName, 'dst', 'Kill 的 delay 小于 EnableRefire(+0.001)，先入队');
        assert.equal(after[1].targetInput, 'EnableRefire');
      }
    } finally {
      sys.dispose();
    }
  }
});

test('prop: ChatOverlay.clear 逆序 pop 清空全部行与 DOM（W1-2）', () => {
  const rng = makePrng(0xc0ffee15);
  const mkEl = () => {
    const el = {
      children: [],
      className: '',
      style: {},
      textContent: '',
      removed: false,
      parent: null,
      setAttribute() {},
      appendChild(child) {
        child.parent = el;
        el.children.push(child);
      },
      remove() {
        el.removed = true;
        if (el.parent) {
          const index = el.parent.children.indexOf(el);
          if (index >= 0) el.parent.children.splice(index, 1);
          el.parent = null;
        }
      },
    };
    return el;
  };

  for (let iter = 0; iter < 10; iter += 1) {
    const created = [];
    const doc = {
      createElement: () => {
        const el = mkEl();
        created.push(el);
        return el;
      },
      body: mkEl(),
    };
    const maxLines = 1 + Math.floor(rng() * 6);
    const ov = new ChatOverlay({ document: doc, parent: doc.body, maxLines, lifetimeMs: 0 });
    const pushes = Math.floor(rng() * 24);
    for (let i = 0; i < pushes; i += 1) ov.push('w15-' + iter + '-' + i);
    const root = doc.body.children[0];
    assert.ok(root, 'root 节点应挂在 parent 上');
    assert.equal(ov.lineCount, root.children.length);
    assert.ok(ov.lineCount <= maxLines);

    ov.clear();
    assert.equal(ov.lineCount, 0, 'clear 后行对象必须全部移除（旧 for..of+splice 会漏一半）');
    assert.equal(root.children.length, 0, 'clear 后 DOM 子节点必须全部移除');
    for (const el of created.slice(1)) assert.equal(el.removed, true, '每一行 DOM 都必须 remove()');

    // clear 也要重置重复窗口，否则紧接着的同样文本会被 2.5s 去重吞掉。
    ov.push('w15-repeat-me');
    ov.clear();
    ov.push('w15-repeat-me');
    assert.equal(ov.lineCount, 1, 'clear 后重复窗口必须重置');
  }
});

test('prop: ConfigSync 构造即深拷贝基线 + Object.is 增量（W1-2）', () => {
  // 回归点 1：构造后、首次 syncConfig 前面板直接写 config；applyPatch 仍须把该字段当变化下发。
  {
    const config = { render: { fov: 90, vsync: true }, audio: { volume: 0.8 } };
    const calls = [];
    const sync = createConfigSync({
      config,
      sections: ['render', 'audio'],
      send: (section, patch) => calls.push(['send', section, patch]),
      render: { render: (patch) => calls.push(['render', patch]) },
      afterSection: (section, patch) => calls.push(['after', section, patch]),
    });
    config.render.fov = 100;
    sync.applyPatch('render', { fov: 100 });
    assert.deepEqual(calls, [
      ['render', { fov: 100 }],
      ['send', 'render', { fov: 100 }],
      ['after', 'render', { fov: 100 }],
    ], '构造基线必须是构造时的深拷贝；旧实现基线缺失，会把面板预写当成已同步而漏发');
    const callCount = calls.length;
    sync.applyPatch('render', { fov: 100 });
    assert.equal(calls.length, callCount, '无变化不再下发');
  }

  // 回归点 2：Object.is 区分 -0 与 0（=== 会把 -0 与 0 视为相等）。
  {
    const config = { render: { level: 0 } };
    const sends = [];
    const sync = createConfigSync({ config, sections: ['render'], send: (section, patch) => sends.push(patch) });
    sync.syncConfig();
    sends.length = 0;
    sync.applyPatch('render', { level: -0 });
    assert.equal(sends.length, 1);
    assert.ok(Object.is(sends[0].level, -0), 'Object.is(-0, 0) === false，-0 变更必须下发');
  }

  // 属性：随机 applyPatch 序列的增量 = 当前 config 段相对最近一次成功下发快照的变化字段。
  const rng = makePrng(0x0ddba11);
  const deepCopy = (value) => JSON.parse(JSON.stringify(value));
  const valueEqual = (a, b) => {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  };
  const changedFields = (next, reference) => {
    const delta = {};
    for (const key of Object.keys(next)) {
      if (!valueEqual(next[key], reference[key])) delta[key] = next[key];
    }
    return delta;
  };

  const baseConfig = { render: { a: 1, b: 'x', c: [1, 2] }, audio: { d: true, e: 0.5 } };
  const config = deepCopy(baseConfig);
  const sent = [];
  const afterSections = [];
  const sync = createConfigSync({
    config,
    sections: ['render', 'audio'],
    send: (section, patch) => sent.push([section, deepCopy(patch)]),
    afterSection: (section) => afterSections.push(section),
  });
  const reference = deepCopy(baseConfig);
  const values = {
    render: { a: [1, 2, 3, 7], b: ['x', 'y', 'z'], c: [[1, 2], [2, 1], [], [1, 2, 3]] },
    audio: { d: [true, false], e: [0.5, 0.25, 0.8] },
  };
  const sections = ['render', 'audio'];
  for (let iter = 0; iter < 40; iter += 1) {
    const section = sections[Math.floor(rng() * sections.length)];
    const keys = Object.keys(values[section]);
    const patch = {};
    const keyCount = 1 + Math.floor(rng() * keys.length);
    for (let k = 0; k < keyCount; k += 1) {
      const key = keys[Math.floor(rng() * keys.length)];
      const pool = values[section][key];
      patch[key] = typeof pool[0] === 'object' ? deepCopy(pool[Math.floor(rng() * pool.length)]) : pool[Math.floor(rng() * pool.length)];
    }
    const next = Object.assign({}, config[section], patch);
    const delta = changedFields(next, reference[section]);
    const sentBefore = sent.length;
    const afterBefore = afterSections.length;
    sync.applyPatch(section, patch);
    assert.deepEqual(config[section], next, 'patch 必须合并进 config');
    if (Object.keys(delta).length > 0) {
      assert.equal(sent.length, sentBefore + 1, '有变化必须恰好下发一次');
      assert.deepEqual(sent[sent.length - 1], [section, delta], '下发内容必须等于相对快照的变化字段');
      assert.equal(afterSections.length, afterBefore + 1);
      reference[section] = deepCopy(next);
    } else {
      assert.equal(sent.length, sentBefore, '无变化不下发');
      assert.equal(afterSections.length, afterBefore);
    }
  }
  assert.deepEqual(sync.snapshot(), reference, 'snapshot 必须等于最近一次成功下发的深拷贝');
});

test('prop: water resetWaterShaders 清空登记后不再触发 RT 渲染', () => {
  resetWaterShaders();
  const scene = new THREE.Scene();
  const mat = new THREE.MeshBasicMaterial({ name: 'water_reset_prop' });
  mat.userData.vbsp_water = { fog: [0.1, 0.2, 0.3], aboveWater: true };
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(400, 2, 400), mat);
  mesh.position.set(0, 0, -200);
  mesh.updateMatrixWorld(true);
  scene.add(mesh);
  assert.equal(applyWaterShaders(scene), 1);

  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 1, 8000);
  camera.position.set(0, 120, 100);
  camera.lookAt(0, 0, -200);
  camera.updateMatrixWorld(true);

  let renders = 0;
  const mockRenderer = {
    capabilities: { isWebGL2: true },
    extensions: { has: () => true },
    getDrawingBufferSize: (v) => v.set(640, 360),
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (c) => c,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => { renders += 1; },
    xr: { enabled: false },
    shadowMap: { autoUpdate: false },
  };

  try {
    renders = 0;
    renderWaterFramePasses(mockRenderer, scene, camera);
    assert.equal(renders, 3, '视野内有水面时应渲染折射（颜色+深度回退）与镜像 RT');

    resetWaterShaders();
    renders = 0;
    renderWaterFramePasses(mockRenderer, scene, camera);
    assert.equal(renders, 0, 'resetWaterShaders 清空登记后不应再渲染 RT');
  } finally {
    resetWaterShaders();
  }
});

test('prop: NearPlane TriGrid 按 uuid + index 身份 + index.version 失效（W1-3）', () => {
  const rng = makePrng(0x7ea5e1);
  const ctrl = new NearPlaneController();
  const root = new THREE.Group();
  root.userData.isBspModel = true;
  const geom = new THREE.PlaneGeometry(100, 100, 30, 30);
  assert.equal(geom.index.count / 3, 1800);
  const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
  mesh.updateMatrixWorld(true);
  root.add(mesh);

  assert.equal(ctrl.prewarmGrids(root), 1, '>=512 三角形的块必须建三角形网格');
  const grid = mesh.userData.__nearGrid;
  assert.ok(grid);
  assert.equal(grid.id, geom.uuid);
  assert.equal(grid.ix, geom.index);
  assert.equal(grid.v, geom.index.version);
  assert.equal(ctrl.prewarmGrids(root), 0, '缓存命中不重建');
  assert.equal(mesh.userData.__nearGrid, grid);

  geom.index.needsUpdate = true;
  assert.equal(geom.index.version, grid.v + 1);
  assert.equal(ctrl.prewarmGrids(root), 1, 'index.version 变化必须重建网格');
  const bumped = mesh.userData.__nearGrid;
  assert.notEqual(bumped, grid);
  assert.equal(bumped.v, geom.index.version);
  assert.equal(bumped.ix, geom.index);

  const replaced = geom.index.clone();
  geom.setIndex(replaced);
  assert.equal(ctrl.prewarmGrids(root), 1, '索引缓冲身份变化必须重建网格');
  assert.equal(mesh.userData.__nearGrid.ix, replaced);
  assert.equal(mesh.userData.__nearGrid.v, replaced.version);

  // 属性：随机「无变化 / 版本 bump / 换索引」序列，重建计数与缓存键必须严格对应。
  let gridAt = mesh.userData.__nearGrid;
  let rebuilt = 0;
  for (let iter = 0; iter < 20; iter += 1) {
    const action = rng();
    let expectBuild = 0;
    if (action < 0.5) {
      expectBuild = 0;
    } else if (action < 0.75) {
      geom.index.needsUpdate = true;
      expectBuild = 1;
    } else {
      geom.setIndex(geom.index.clone());
      expectBuild = 1;
    }
    assert.equal(ctrl.prewarmGrids(root), expectBuild);
    const current = mesh.userData.__nearGrid;
    if (expectBuild === 1) {
      rebuilt += 1;
      assert.notEqual(current, gridAt);
    } else {
      assert.equal(current, gridAt);
    }
    assert.equal(current.id, geom.uuid);
    assert.equal(current.ix, geom.index, '缓存键必须持有当前索引缓冲身份');
    assert.equal(current.v, geom.index.version, '缓存键必须持有当前索引版本');
    gridAt = current;
  }
  assert.ok(rebuilt > 0);

  // 小网格（< NEAR_GRID_MIN_TRIS 个三角形）不建网格。
  const smallRoot = new THREE.Group();
  const smallMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  smallMesh.updateMatrixWorld(true);
  smallRoot.add(smallMesh);
  assert.equal(ctrl.prewarmGrids(smallRoot), 0);
  assert.equal(smallMesh.userData.__nearGrid, undefined);
  assert.equal(ctrl.prewarmGrids(null), 0);
});

test('prop: lerpAngle 差角先归一化到 [-180,180)（W1-4）', () => {
  const rng = makePrng(0x1e4a5);
  const lerpAngle = samplingMod.lerpAngle;
  assert.equal(typeof lerpAngle, 'function');
  const shortDelta = (diff) => {
    const normalized = ((diff % 360) + 360) % 360;
    return normalized >= 180 ? normalized - 360 : normalized;
  };

  // 回归点：b-a=-700 时差角应取 +20 短弧，而不是 -340。
  assert.ok(Math.abs(lerpAngle(0, -700, 0.5) - 10) < 1e-9, 'b-a=-700 时 t=0.5 应走 +20 短弧');
  assert.ok(Math.abs(lerpAngle(0, -700, 1) - 20) < 1e-9);
  assert.ok(Math.abs(lerpAngle(0, -700, 2) - 40) < 1e-9, 't 不夹紧，按差角线性外推');

  for (let iter = 0; iter < 400; iter += 1) {
    const a = w15Range(rng, -2000, 2000);
    const b = w15Range(rng, -3000, 3000);
    const t = w15Range(rng, -1, 2);
    const expected = a + shortDelta(b - a) * t;
    assert.ok(Math.abs(lerpAngle(a, b, t) - expected) < 1e-9, 'a=' + a + ' b=' + b + ' t=' + t);
    // 周期不变：两端各加 360 的整数倍，差角不变，插值结果同步平移 360*ka。
    const ka = Math.round(w15Range(rng, -3, 3));
    const kb = Math.round(w15Range(rng, -3, 3));
    const base = lerpAngle(a, b, t);
    assert.ok(
      Math.abs(lerpAngle(a + 360 * ka, b + 360 * kb, t) - (base + 360 * ka)) < 1e-9,
      'a=' + a + ' b=' + b + ' t=' + t + ' ka=' + ka + ' kb=' + kb,
    );
  }
});

test('prop: ReplayPlayer.seek(NaN) 拦截且区间夹取不变（W1-4）', () => {
  const rng = makePrng(0x5eec);
  const player = new ReplayPlayer();
  player.sessionLength = 10;
  player.rangeStart = 2;
  player.rangeEnd = 8;
  assert.equal(player.rangeStop, 8);
  let notified = 0;
  player.onChange = () => { notified += 1; };

  const time0 = player.time;
  player.seek(Number.NaN);
  assert.ok(Object.is(player.time, time0), 'seek(NaN) 必须原样返回（旧实现把 time 写成 NaN）');
  assert.equal(notified, 0, 'seek(NaN) 不应触发 onChange');
  player.seekRatio(Number.NaN);
  assert.ok(Object.is(player.time, time0));
  assert.equal(notified, 0, 'seekRatio(NaN) 最终也走 seek(NaN) 拦截');

  for (let iter = 0; iter < 200; iter += 1) {
    const t = w15Range(rng, -20, 30);
    const beforeSeek = notified;
    player.seek(t);
    assert.ok(Object.is(player.time, Math.max(2, Math.min(8, t))), 'seek 必须夹到 [rangeStart, rangeStop]');
    assert.equal(notified, beforeSeek + 1);

    const ratio = w15Range(rng, -0.5, 1.5);
    const beforeRatio = notified;
    player.seekRatio(ratio);
    const clamped = Math.max(0, Math.min(1, ratio));
    assert.ok(Math.abs(player.time - (2 + 6 * clamped)) < 1e-12);
    assert.equal(notified, beforeRatio + 1);
  }

  player.seek(Number.POSITIVE_INFINITY);
  assert.equal(player.time, 8, 'Inf 不是 NaN，仍按区间夹取到末端');
  player.seek(Number.NEGATIVE_INFINITY);
  assert.equal(player.time, 2);
});

test('viewer replay: 轨道有偏移时逐帧步进不因浮点误差原地退格', () => {
  const player = new ReplayPlayer();
  player.load({
    id: 'clip',
    name: 'clip',
    count: 3,
    t: Float64Array.from([0, 0.015, 0.03]),
    pos: new Float32Array(9),
    ang: new Float32Array(9),
    duration: 0.03,
  });
  for (const offset of [0, 0.05, 0.1, 0.3, 0.7, 1.1, 2.3]) {
    const track = player.tracks.tracks[0];
    track.offset = offset;
    player.clearRange();
    player.seek(0.015 + offset);
    assert.equal(player.indexAt(player.time), 1, `offset=${offset} 起点应落在第 2 帧`);
    player.stepFrames(1);
    assert.equal(player.indexAt(player.time), 2, `offset=${offset} 前进一帧必须到末帧`);
    player.stepFrames(-1);
    assert.equal(player.indexAt(player.time), 1, `offset=${offset} 后退一帧必须回中帧`);
  }
});

test('prop: entity-io timesToFire 非正值永不下溢，正值按次删除（W1-1）', () => {
  const rng = makePrng(0x7c057);
  for (let iter = 0; iter < 60; iter += 1) {
    const n = Math.floor(w15Range(rng, -5, 9));
    const fires = Math.floor(w15Range(rng, 0, 13));
    const out = new EntityOutput();
    out.parseEventAction('dst,Use,,0,' + n);
    const action = out.getFirstAction();
    const expectedTimes = n === 0 ? EVENT_FIRE_ALWAYS : n;
    assert.equal(action.timesToFire, expectedTimes);
    for (let k = 0; k < fires; k += 1) out.fireOutput(Variant.void(), null, null);
    if (n > 0 && fires >= n) {
      assert.equal(out.numberOfElements(), 0, '次数用尽的 action 必须当场删除');
    } else {
      assert.equal(out.numberOfElements(), 1);
      const left = out.getFirstAction().timesToFire;
      if (n > 0) assert.equal(left, n - fires);
      else assert.equal(left, expectedTimes, '非正 timesToFire 不得递减/下溢');
    }
  }

  // 损坏负值回归：-2/-3/-7 多次 fire 后仍保持原值（不得下溢或删除条目）。
  for (const n of [-2, -3, -7]) {
    const out = new EntityOutput();
    out.parseEventAction('dst,Use,,' + 0 + ',' + n);
    for (let k = 0; k < 10; k += 1) out.fireOutput(Variant.void(), null, null);
    assert.equal(out.numberOfElements(), 1);
    assert.equal(out.getFirstAction().timesToFire, n);
  }
});


test('prop: NearPlane TriGrid 走不可变 origIndex 时 PVS/透明排序重排索引零重建且探测准确', () => {
  const rng = makePrng(0x71e91d01);
  const ctrl = new NearPlaneController();

  for (const key of ['clusterIndex', '__vbspFaceSort']) {
    const root = new THREE.Group();
    root.userData.isBspModel = true;
    const geom = new THREE.PlaneGeometry(100, 100, 30, 30);
    const origIndex = new Uint32Array(geom.index.array);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.userData[key] = { origIndex };
    mesh.updateMatrixWorld(true);
    root.add(mesh);

    assert.equal(ctrl.prewarmGrids(root), 1, key + ': 首次预热建 1 份 TriGrid');
    const grid = mesh.userData.__nearGrid;
    assert.ok(grid);
    assert.equal(grid.src, origIndex, key + ': 应绑定不可变 origIndex');

    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 8000);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    // 模拟 PVS 切簇 / 透明排序每帧原地打乱 geom.index.array 并 bump version：
    // TriGrid 不得重建（prewarmGrids 返回 0，引用严格不变），且探测距离不受打乱索引影响。
    const idxArr = geom.index.array;
    for (let iter = 0; iter < 30; iter += 1) {
      for (let i = 0; i < 60; i += 3) {
        const a = Math.floor(rng() * (idxArr.length / 3)) * 3;
        const b = Math.floor(rng() * (idxArr.length / 3)) * 3;
        const t0 = idxArr[a], t1 = idxArr[a + 1], t2 = idxArr[a + 2];
        idxArr[a] = idxArr[b]; idxArr[a + 1] = idxArr[b + 1]; idxArr[a + 2] = idxArr[b + 2];
        idxArr[b] = t0; idxArr[b + 1] = t1; idxArr[b + 2] = t2;
      }
      geom.index.needsUpdate = true;
      assert.equal(ctrl.prewarmGrids(root), 0, key + ': 原地重排索引不得触发 TriGrid 重建');
      assert.equal(mesh.userData.__nearGrid, grid);
      ctrl.invalidateCache();
      ctrl.update(camera, root, 0, 0, 10, { roots: [root] });
      assert.ok(camera.near < 10, key + ': 探测仍命中 z=0 平面并收缩 near');
    }
  }
});

test('prop: AddOutput 动态修改 targetname/classname 实时同步 EntityList 哈希索引', () => {
  const rng = makePrng(0xadd007);
  const { sys } = w15LoadSystem(
    [
      ['classname', 'info_target', 'targetname', 'old_a'],
      ['classname', 'info_target', 'targetname', 'keep_b'],
    ],
    [],
  );
  try {
    const ent = sys.getEntity(0);
    const player = sys.getPlayer();
    assert.equal(sys.entList.findFirstByName('old_a'), ent);

    sys.acceptInputOn('old_a', 'AddOutput', Variant.fromString('targetname new_a'));
    assert.equal(sys.entList.findFirstByName('old_a'), null, '旧名必须从索引摘除');
    assert.equal(sys.entList.findFirstByName('new_a'), ent, '新名必须立即可查');

    sys.acceptInputOn('!player', 'AddOutput', Variant.fromString('targetname vip_player'));
    assert.equal(sys.entList.findFirstByName('vip_player'), player, '玩家伪实体 AddOutput targetname 同步入索引');

    let curName = 'new_a';
    for (let iter = 0; iter < 20; iter += 1) {
      const nextName = 'dyn_' + iter + '_' + Math.floor(rng() * 10000);
      sys.acceptInputOn(curName, 'AddOutput', Variant.fromString('targetname ' + nextName));
      assert.equal(sys.entList.findFirstByName(curName), null);
      assert.equal(sys.entList.findFirstByName(nextName), ent);
      curName = nextName;
    }
  } finally {
    sys.dispose();
  }
});


const { computeCameraPhaseAlpha, RendererMainBase } = await loadTsBundle('src/ts-shared/app/renderer-main-base.ts', 'renderer-main-base-prop');

test('物理世界只在构建成功后发布，换图不继承死亡阈值或积压输入', () => {
  const host = new RendererMainBase();
  const calls = [];
  const world = { spawn: { x: 0, y: 0, z: 0, yawDeg: 0 } };
  const phys = { build_world() {}, set_death_y: y => calls.push(y), free: () => calls.push('free') };
  host.setDeathY(-20);
  assert.throws(() => host.bindPredictionWorld({
    ...phys, build_world() { throw new Error('failed'); },
  }, world), /failed/);
  assert.equal(host.predReady, false);
  host.bindPredictionWorld(phys, world);
  assert.equal(host.getPredictionPhys(), phys);
  assert.deepEqual(calls, ['free', -20]);
  host.pendingKeys = 7;
  host.physicsAccumulator = 0.5;
  host.releasePredictionWorld();
  host.releasePredictionWorld();
  assert.equal(host.pendingKeys, 0);
  assert.equal(host.physicsAccumulator, 0);
  host.bindPredictionWorld({ ...phys }, world);
  assert.deepEqual(calls, ['free', -20, 'free']);
  host.setDeathY(-40);
  assert.equal(calls.at(-1), -40);
  host.releasePredictionWorld();
});


test('地图重力和移速倍率按面板基准计算，重开后复用的物理世界不保留倍率', () => {
  const renderer = new RendererMainBase();
  const state = {};
  const phys = { set_params: json => Object.assign(state, JSON.parse(json)), state: () => ({}) };
  renderer.getPredictionPhys = () => phys;
  const base = { gravity: 600, run_speed: 300, walk_speed: 150, crouch_speed: 90 };
  renderer.setPredictionParams(base);
  renderer.setupGameplayHost(JSON.stringify({ entities_text: '{"classname" "worldspawn"}' }), {});
  const gp = renderer.gameplay;
  for (const action of ['resetCurrentStage', 'startNextRound', 'restartMap']) {
    gp.system.host.setPlayerGravity(0.5);
    gp.system.host.setPlayerSpeedMod(0.5, false);
    assert.deepEqual(state, { gravity: 300, run_speed: 150, walk_speed: 75, crouch_speed: 45 });
    renderer.setPredictionParams({ run_speed: 320, gravity: 700 });
    assert.equal(state.run_speed, 160);
    assert.equal(state.gravity, 350);
    assert.equal(gp[action](), true);
    assert.deepEqual(state, { ...base, run_speed: 320, gravity: 700 });
    renderer.setPredictionParams(base);
  }
  gp.dispose();
  renderer.disposeCoreFeatures();
});

test('回合切换立即同步复原位姿，Worker 不接收跨回合插值', () => {
  const renderer = new RendererMainBase();
  renderer.getPredictionPhys = () => null;
  renderer.simClock = { running: true, pendingMs: 0 };
  const commands = [];
  renderer.setupGameplayHost(JSON.stringify({
    entities_text: '{\n"classname" "worldspawn"\n}\n{\n"classname" "func_brush"\n"targetname" "platform"\n}',
  }), { onRenderEntityCmd: cmd => commands.push(cmd) });
  for (const action of ['resetCurrentStage', 'startNextRound', 'restartMap']) {
    renderer.gameplay.applyBrushOffset(1, [100, 0, 0]);
    renderer.gameplay.applyBrushRotation(1, [0, 1, 0]);
    renderer.commitBrushInterpStep(false);
    renderer.interpolateBrushTransforms(1);
    commands.length = 0;
    assert.equal(renderer.gameplay[action](), true);
    renderer.commitBrushInterpStep(false);
    renderer.interpolateBrushTransforms(0.5);
    const transforms = commands.filter(c => c.entity === 1 && (c.offset || c.angles));
    assert.deepEqual(transforms.map(c => c.offset ?? c.angles), [[0, 0, 0], [0, 0, 0]], action);
    assert.ok(commands.findIndex(c => c.kind === 'round-reset') >= 0);
  }
  renderer.gameplay.dispose();
  renderer.disposeCoreFeatures();
});
const { vFovToHFov, hFovToVFov, formatAspectRatio } = await loadTsBundle('src/renderer-shared/config/render-panel-ui.ts', 'render-panel-ui-fov');

test('render-panel-ui: 水平/垂直 FOV 按画布比例双向换算与比例格式化', () => {
  assert.ok(Math.abs(vFovToHFov(73.74, 4 / 3) - 90) < 0.02);
  assert.ok(Math.abs(vFovToHFov(73.74, 16 / 9) - 106.26) < 0.02);
  assert.ok(Math.abs(hFovToVFov(90, 4 / 3) - 73.74) < 0.02);
  assert.ok(Math.abs(hFovToVFov(106.26, 16 / 9) - 73.74) < 0.02);
  assert.ok(Math.abs(hFovToVFov(vFovToHFov(82.5, 21 / 9), 21 / 9) - 82.5) < 1e-9);
  assert.equal(formatAspectRatio(16 / 9), '16:9');
  assert.equal(formatAspectRatio(4 / 3), '4:3');
  assert.equal(formatAspectRatio(21 / 9), '21:9');
  assert.equal(formatAspectRatio(1.5), '3:2');
  assert.equal(formatAspectRatio(1.85), '1.85:1');
});

const { flattenSendTable, PropType, SPROP } = await loadTsBundle('src/replay/demo/tables.ts', 'demo-tables');

test('demo/tables: buildExcludes 预扫记录表名与属性名，后声明的 EXCLUDE 可排除前序子表属性', () => {
  const mkProp = (name, type, flags = 0, extra = {}) => ({
    name,
    type,
    flags,
    bits: 0,
    lowValue: 0,
    highValue: 0,
    numElements: 0,
    priority: 128,
    ...extra,
  });
  const tables = new Map([
    ['DT_Root', {
      name: 'DT_Root',
      needsDecoder: false,
      props: [
        mkProp('early_sub', PropType.DataTable, 0, { dtName: 'DT_Target' }),
        mkProp('late_sub', PropType.DataTable, 0, { dtName: 'DT_Excluder' }),
      ],
    }],
    ['DT_Target', {
      name: 'DT_Target',
      needsDecoder: false,
      props: [
        mkProp('m_keep', PropType.Int),
        mkProp('m_drop', PropType.Int),
      ],
    }],
    ['DT_Excluder', {
      name: 'DT_Excluder',
      needsDecoder: false,
      props: [
        mkProp('m_drop', PropType.Int, SPROP.EXCLUDE, { excludeDTName: 'DT_Target' }),
      ],
    }],
  ]);
  const flat = flattenSendTable('DT_Root', tables);
  assert.deepEqual(flat.map((p) => p.prop.name), ['m_keep']);
});

test('相机回溯只影响眼位，物理旧角度不覆盖最新转向，传送时贴齐', () => {
  const camera = new RendererMainBase();
  camera.simClock = { running: true, pendingMs: 0 };
  const sample = (posX, now) => camera.recordCameraSample({ posX, posY: 8, posZ: 0, eyeHeight: 64, yaw: 0, pitch: 0 }, now);
  sample(0, 0);
  sample(10, 16);
  camera.viewYaw = 90;
  camera.viewPitch = -45;
  sample(20, 32);
  camera.physicsAccumulator = 1 / 128;
  assert.ok(camera.sampleCameraPose(64, 0));
  assert.deepEqual(camera.lastCamPose, { x: 15, y: 72, z: 0, yaw: Math.PI / 2, pitch: -Math.PI / 4 });
  assert.ok(camera.sampleCameraPose(64, 1 / 64));
  assert.equal(camera.lastCamPose.x, 5);
  assert.equal(camera.lastCamPose.yaw, Math.PI / 2);
  sample(500, 48);
  camera.sampleCameraPose(64, 1 / 64);
  assert.equal(camera.lastCamPose.x, 500);
  assert.equal(camera.lastCamPose.yaw, 0);
});

test('相机回溯跨物理步时位移连续，唤醒抖动不改变匀速运动', () => {
  const step = 1 / 66;
  assert.equal(computeCameraPhaseAlpha(-2 * step, step), -1);
  assert.equal(computeCameraPhaseAlpha(2 * step, step), 1);
  const rng = makePrng(0x5994c1);
  for (const hz of [59.94, 144, 320]) {
    const speed = 850;
    let prev;
    for (let i = 1; i <= 200; i++) {
      const raf = i / hz;
      const wake = raf + rng() * 0.008;
      const tick = Math.floor(wake / step);
      const phase = computeCameraPhaseAlpha(wake - tick * step - (wake - raf), step);
      const pos = (tick - 1 + phase) * step * speed;
      if (prev !== undefined) assert.ok(Math.abs(pos - prev - speed / hz) < 1e-9);
      prev = pos;
    }
  }
});

test('空中蹲起时相机眼高同步插值，反算脚底高度无 +17 HU 尖峰', () => {
  const camera = new RendererMainBase();
  camera.simClock = { running: true, pendingMs: 0 };
  camera.recordCameraSample({ posX: 0, posY: 100, posZ: 0, eyeHeight: 64, yaw: 0, pitch: 0 }, 0);
  camera.recordCameraSample({ posX: 0, posY: 108.5, posZ: 0, eyeHeight: 47, yaw: 0, pitch: 0 }, 16);
  camera.physicsAccumulator = 1 / 128;
  camera.sampleCameraPose(64, 0);
  assert.ok(Math.abs((camera.lastCamPose.y - camera.lastCamEyeHeight) - 104.25) < 1e-9);
});

test('clearPendingInput 清空未消费增量并将 viewYaw/viewPitch 重新对齐到权威物理', () => {
  const camera = new RendererMainBase();
  camera.getPredictionPhys = () => ({
    state: () => ({ yaw: 12, pitch: -4 }),
  });
  camera.recordCameraSample({ posX: 0, posY: 0, posZ: 0, eyeHeight: 64, yaw: 12, pitch: -4 }, 0);
  camera.viewYaw = 27.5;
  camera.viewPitch = -11;
  camera.pendingDx = 100;
  camera.pendingDy = 50;
  camera.clearPendingInput();
  assert.equal(camera.pendingDx, 0);
  assert.equal(camera.pendingDy, 0);
  assert.equal(camera.viewYaw, 12);
  assert.equal(camera.viewPitch, -4);
  camera.sampleCameraPose(64, 0);
  assert.ok(Math.abs(camera.lastCamPose.yaw - (12 * Math.PI) / 180) < 1e-12);
});

test('player-presentation: tick_into 解包 buf[10] 为 ducked', async () => {
  const { createPlayerPresentation } = await loadTsBundle('src/ts-shared/app/player-presentation.ts', 'player-presentation');
  let captured = null;
  const pres = createPlayerPresentation({
    phys: () => ({
      tick: () => {},
      state: () => ({}),
      tick_into(_dt, _keys, _dx, _dy, out) {
        out[0] = 1;
        out[8] = 1;
        out[10] = 1;
        out[12] = 47;
        return 13;
      },
    }),
    gameplay: () => null,
    input: () => ({ keys: 0, dx: 0, dy: 0 }),
    clearInputDeltas: () => {},
    hooks: {
      afterState: (st) => {
        captured = st;
      },
    },
  });
  pres.step(1 / 64, 100);
  assert.equal(captured?.ducked, true);
  assert.equal(captured?.eyeHeight, 47);
});

{
  const { evalPlayerVScriptVelocity } = await import(new URL('../ts-shared/gameplay/vscript-velocity.ts', import.meta.url).href);

  // VScript 速度子集（surf_pride 四种写法 + 坐标系转换）
  assert.deepEqual(evalPlayerVScriptVelocity('self.SetAbsVelocity(Vector(1500, 0, 0))', [10, 20, 30]), [0, 0, 1500]);
  assert.deepEqual(evalPlayerVScriptVelocity('self.SetAbsVelocity(Vector(0 0 0))', [10, 20, 30]), [0, 0, 0]);
  assert.deepEqual(
    evalPlayerVScriptVelocity('self.SetAbsVelocity(Vector(0 0 self.GetAbsVelocity().z))', [120, -340, 560]),
    [0, -340, 0],
  );
  assert.deepEqual(
    evalPlayerVScriptVelocity('local flVelocity = self.GetAbsVelocity(); self.SetAbsVelocity(Vector(flVelocity.x, flVelocity.y, 2000))', [120, -50, 300]),
    [120, 2000, 300],
  );
  assert.equal(evalPlayerVScriptVelocity('self.SetScriptOverlayMaterial("chroma")', [0, 0, 0]), null);
}

{
  const { evalPlayerVScriptOverlay } = await import(new URL('../ts-shared/gameplay/vscript-velocity.ts', import.meta.url).href);
  assert.deepEqual(evalPlayerVScriptOverlay('self.SetScriptOverlayMaterial("chroma")'), { matched: true, material: 'chroma' });
  assert.deepEqual(evalPlayerVScriptOverlay('self.SetScriptOverlayMaterial(null)'), { matched: true, material: null });
  assert.equal(evalPlayerVScriptOverlay('self.SetAbsVelocity(Vector(0 0 0))'), null);
}

test('map-zones & SurfTimer: 分关/线性/Bonus/功能区/老图回退', async () => {
  const { parseMapZones } = await loadTsBundle('src/ts-shared/gameplay/map-zones.ts', 'map-zones');
  const { SurfTimer } = await loadTsBundle('src/ts-shared/gameplay/surf-timer.ts', 'surf-timer');

  const mkEnt = (index, targetname, mins = [0, 0, 0], maxs = [100, 100, 100], extra = {}) => ({
    index,
    classname: 'trigger_multiple',
    targetname,
    volumes: [{ mins, maxs }],
    getRaw: (k) => extra[k.toLowerCase()],
  });

  // 1. 分关图 + 作者命名 Bonus + 功能区 + 噪声过滤
  const stagedLayout = parseMapZones([
    mkEnt(1, 'stage 1 startzone -author-', [0, 0, 0], [100, 100, 100]),
    mkEnt(2, 'stage 2 startzone -author-', [500, 0, 0], [600, 100, 100]),
    mkEnt(3, 'endzone', [1000, 0, 0], [1100, 100, 100]),
    mkEnt(4, 'taiikii_startzone', [2000, 0, 0], [2100, 100, 100]),
    mkEnt(5, 'taiikii_endzone', [2500, 0, 0], [2600, 100, 100]),
    mkEnt(6, 'autohop_zone', [3000, 0, 0], [3100, 100, 100]),
    mkEnt(7, 'nojump_zone', [3200, 0, 0], [3300, 100, 100]),
    mkEnt(8, 'button1'),
    mkEnt(9, 'lvl_1_fail_trig'),
  ], [
    { targetname: 'stage_2_dest', origin: { x: 550, y: 10, z: 50 }, yaw: 90 },
  ], 'surf_pride');

  assert.equal(stagedLayout.mapType, 'staged');
  assert.equal(stagedLayout.stages.length, 2);
  assert.ok(stagedLayout.mainStart);
  assert.ok(stagedLayout.mainEnd);
  assert.equal(stagedLayout.bonuses.length, 1);
  assert.equal(stagedLayout.bonuses[0].name.includes('taiikii'), true);
  assert.equal(stagedLayout.functionalZones.length, 2);
  assert.equal(stagedLayout.stages[1].dest?.name, 'stage_2_dest');

  // 2. SurfTimer 状态机：进起点 → 离起点开表 → 进 S2 记分段 → 进终点结算
  const timer = new SurfTimer();
  timer.setLayout(stagedLayout);
  const s1 = stagedLayout.stages[0];
  const s2 = stagedLayout.stages[1];
  const end = stagedLayout.mainEnd;
  timer.onZoneState([s1], 1000);
  assert.equal(timer.getSnapshot(1050).phase, 'in_start');
  timer.onZoneState([], 1100);
  assert.equal(timer.getSnapshot(1200).phase, 'running');
  timer.onZoneState([s2], 2100);
  assert.equal(timer.getSnapshot(2100).currentStage, 2);
  assert.equal(timer.getSnapshot(2100).lastSplitLabel, 'S1');
  timer.onZoneState([end], 3100);
  assert.equal(timer.getSnapshot(3200).phase, 'finished');
  assert.equal(timer.getSnapshot(3200).finishTimeMs, 2000);

  // 3. 老图落点回退
  const legacyLayout = parseMapZones([], [
    { targetname: 's1', origin: { x: 0, y: 0, z: 0 }, yaw: 0 },
    { targetname: 's2', origin: { x: 100, y: 0, z: 0 }, yaw: 0 },
    { targetname: 'b1', origin: { x: 200, y: 0, z: 0 }, yaw: 0 },
  ], 'surf_hades2');
  assert.equal(legacyLayout.source, 'destinations');
  assert.equal(legacyLayout.mapType, 'staged');
  assert.equal(legacyLayout.jumpTargets.length, 3);
});

test('EntityGameplay: 负重力不截断', async () => {
  // EntityGameplay 功能区（nojump / autohop / nobhop）与负重力
  const { EntityGameplay } = await loadTsBundle('src/ts-shared/gameplay/entity-gameplay.ts', 'entity-gameplay-zones');
  const calls = [];
  let pos = { posX: 0, posY: 10, posZ: 0 };
  const phys = {
    set_jump_height: (h) => calls.push(['jump', h]),
    set_params: (json) => calls.push(['params', JSON.parse(json)]),
  };
  const gp = new EntityGameplay({
    getPlayerState: () => pos,
    getPhys: () => phys,
    defaultJumpHeight: 52.5625,
    defaultAutobhop: false,
    defaultBhopSpeedClamp: false,
  });
  const entText = [
    '{ "classname" "trigger_multiple" "targetname" "autohop_zone" "model" "*1" "mins" "0 0 0" "maxs" "50 50 50" }',
    '{ "classname" "trigger_multiple" "targetname" "nojump_zone" "model" "*2" "mins" "100 0 0" "maxs" "150 50 50" }',
  ].join('\n');
  gp.load(entText);
  // 注：EntitySystem 从 entityIoJson 解析体积，无 BSP brush 时直接验证负重力不截断
  gp['onEntityEvent']({ kind: 'entity:gravity', detail: '-1' });
  assert.deepEqual(calls.find((c) => c[0] === 'params' && c[1].gravity !== undefined), ['params', { gravity: -800 }]);
  gp.dispose();
});

test('flight-status: 准星旁状态条与轨迹旁标签文案、优先级与输入归一化', async () => {
  const { formatFlightChip, formatFlightTrailLabel } = await loadTsBundle('src/debug-tools/flight-status.ts', 'debug-flight-status');
  const base = {
    recording: false,
    count: 0,
    durationMs: 0,
    playback: null,
    preview: { ratio: 1, tMs: 0, durationMs: 0 },
  };

  // 无轨迹：两处都隐藏
  const emptyChip = formatFlightChip(base);
  const emptyLabel = formatFlightTrailLabel(base);
  assert.equal(emptyChip.visible, false);
  assert.equal(emptyChip.tone, 'none');
  assert.equal(emptyLabel.visible, false);

  // 空闲有轨迹：chip 显示点数/时长，轨迹标签次行显示预览时刻
  const ready = {
    ...base,
    count: 120,
    durationMs: 12500,
    preview: { ratio: 0.64, tMs: 8000, durationMs: 12500 },
  };
  const readyChip = formatFlightChip(ready);
  const readyLabel = formatFlightTrailLabel(ready);
  assert.equal(readyChip.visible, true);
  assert.equal(readyChip.tone, 'ready');
  assert.equal(readyChip.text, '轨迹 120 点 · 12.5s');
  assert.ok(readyChip.title.includes('已有飞行轨迹'));
  assert.equal(readyLabel.visible, true);
  assert.equal(readyLabel.line1, '飞行轨迹 · 120 点 · 12.5s');
  assert.equal(readyLabel.line2, '预览 8.0s / 12.5s');
  assert.equal(readyLabel.tone, 'ready');

  // 录制优先于复播；即使 count=0 也可见
  const recording = {
    ...base,
    recording: true,
    count: 5,
    durationMs: 3200,
    playback: { tMs: 100, durationMs: 500, speed: 1, loop: false, paused: false },
    preview: { ratio: 1, tMs: 0, durationMs: 0 },
  };
  const recChip = formatFlightChip(recording);
  const recLabel = formatFlightTrailLabel(recording);
  assert.equal(recChip.tone, 'recording');
  assert.equal(recChip.text, '● 录制中 3.2s · 5 点');
  assert.equal(recLabel.tone, 'recording');
  assert.equal(recLabel.line2, '● 录制中 3.2s · 5 点');
  const recZero = formatFlightChip({ ...recording, count: 0 });
  assert.equal(recZero.visible, true);
  assert.equal(recZero.text, '● 录制中 3.2s · 0 点');

  // 复播与暂停
  const playing = {
    ...base,
    count: 500,
    durationMs: 5000,
    playback: { tMs: 2500, durationMs: 5000, speed: 2, loop: true, paused: false },
    preview: { ratio: 0.5, tMs: 2500, durationMs: 5000 },
  };
  const playChip = formatFlightChip(playing);
  const playLabel = formatFlightTrailLabel(playing);
  assert.equal(playChip.tone, 'playing');
  assert.equal(playChip.text, '▶ 复播 2.5s / 5.0s');
  assert.ok(playChip.title.includes('2× · 循环'));
  assert.equal(playLabel.line2, '▶ 复播 2.5s / 5.0s · 2× · 循环');
  const paused = { ...playing, playback: { ...playing.playback, paused: true, speed: 0.5, loop: false } };
  const pauseChip = formatFlightChip(paused);
  const pauseLabel = formatFlightTrailLabel(paused);
  assert.equal(pauseChip.tone, 'paused');
  assert.equal(pauseChip.text, '⏸ 暂停 2.5s / 5.0s');
  assert.ok(pauseChip.title.includes('已暂停复播'));
  assert.equal(pauseLabel.tone, 'paused');
  assert.equal(pauseLabel.line2, '⏸ 复播暂停 2.5s / 5.0s · 0.5×');

  // 非法/越界输入归一化
  const weird = {
    recording: false,
    count: 3.7,
    durationMs: -50,
    playback: { tMs: -100, durationMs: 5000, speed: 0, loop: false, paused: false },
    preview: { ratio: 0, tMs: 99999, durationMs: 7500 },
  };
  assert.equal(formatFlightChip(weird).text, '▶ 复播 0.0s / 5.0s');
  const weirdLabel = formatFlightTrailLabel(weird);
  assert.equal(weirdLabel.line1, '飞行轨迹 · 3 点 · 0.0s');
  const hugePlayback = { ...playing, playback: { ...playing.playback, tMs: 99999 } };
  assert.equal(formatFlightChip(hugePlayback).text, '▶ 复播 5.0s / 5.0s');
  const clampedPreview = { ...ready, preview: { ratio: 0, tMs: 99999, durationMs: 12500 } };
  assert.equal(formatFlightTrailLabel(clampedPreview).line2, '预览 12.5s / 12.5s');
  assert.equal(formatFlightChip(weird).visible, true);
  assert.equal(formatFlightChip({ ...base, count: 0 }).visible, false);
  assert.equal(formatFlightChip({ ...base, count: Number.NaN }).visible, false);
});


// ── CompareSession：独立双轨比对会话隔离、统一时钟与显隐控制 ───────────────────

const { CompareSession } = await loadTsBundle('src/replay/compare/session.ts', 'compare-session');

function makeCompareTestClip(name, map, count = 20, pre = 4) {
  const t = new Float32Array(count);
  const pos = new Float32Array(count * 3);
  const ang = new Float32Array(count * 3);
  const vel = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    t[i] = (i - pre) * 0.1;
    pos[i * 3] = i * 40;
    pos[i * 3 + 1] = 100;
    pos[i * 3 + 2] = 0;
    vel[i * 3] = 400;
  }
  return {
    id: 'clip-' + name,
    name,
    count,
    duration: (count - 1) * 0.1,
    t,
    pos,
    ang,
    vel,
    buttons: null,
    duck: null,
    bbox: { min: [0, 100, 0], max: [(count - 1) * 40, 100, 0] },
    maxSpeed: 400,
    meta: {
      format: 'shavit',
      version: 8,
      map,
      track: 0,
      style: 0,
      stage: 0,
      preFrames: pre,
      frameCount: count - pre,
      postFrames: 0,
      totalFrames: count,
      tickrate: 10,
      time: (count - pre - 1) * 0.1,
      zoneOffset: [0, 0],
      steamId: null,
      steamIdDisplay: null,
      timestamp: null,
      offsetsLength: 0,
    },
  };
}

function makeCompareTestHost() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 1, 10000);
  const hostEl = {
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); },
    },
  };
  return {
    sceneHost: {
      scene,
      camera,
      add(obj) { scene.add(obj); },
      remove(obj) { scene.remove(obj); },
    },
    hostEl,
  };
}

test('viewer compare session: copyFromTrack 独立隔离、统一基准轴、互换与可逆同图确认', () => {
  const { sceneHost, hostEl } = makeCompareTestHost();
  const session = new CompareSession(sceneHost, hostEl);
  const clipA = makeCompareTestClip('runA', '');
  const clipB = makeCompareTestClip('runB', '');

  const srcTrackA = { id: 'r-1', name: 'runA', color: 0xe6c35c, clip: clipA, offset: 5, visible: false };
  const srcTrackB = { id: 'r-2', name: 'runB', color: 0xe6c35c, clip: clipB, offset: 9, visible: true };
  session.copyFromTrack('A', srcTrackA);
  session.copyFromTrack('B', srcTrackB);

  // 拷贝后与源轨道隔离，且 offset 归零
  srcTrackA.name = 'mutated';
  assert.equal(session.getSlot('A')?.name, 'runA');
  assert.equal(session.getSlot('A')?.offset, 0);
  assert.notEqual(session.getSlot('A')?.color, session.getSlot('B')?.color);

  // 统一基准轴：播放器窗口严格等于 comparison 的正式跑段 [clockStartA, clockEndA]
  const cmp = session.currentComparison;
  assert.ok(cmp, '双轨就绪后应产出比对结果');
  assert.equal(session.player.rangeStart, cmp.clockStartA);
  assert.equal(session.player.rangeEnd, cmp.clockEndA);

  // 未知地图可逆确认
  assert.equal(session.isSpatialTrusted, false);
  session.setMapConfirmSame(true);
  assert.equal(session.isSpatialTrusted, true);
  session.swapSlots();
  assert.equal(session.getSlot('A')?.name, 'runB');
  assert.equal(session.getSlot('B')?.name, 'runA');
  assert.equal(session.isSpatialTrusted, true, '互换同一对记录应保留同图确认');
  session.setMapConfirmSame(false);
  assert.equal(session.isSpatialTrusted, false, '应支持取消同图确认');

  // 激活与显隐控制
  session.activate();
  assert.equal(hostEl.classList.contains('active'), true);
  session.setModelsVisible(false);
  assert.equal(session.showModels, false);
  session.setSlotVisible('B', false);
  assert.equal(session.getSlot('B')?.visible, false);
  session.deactivate();
  assert.equal(hostEl.classList.contains('active'), false);
});


test('viewer compare: 默认同时起跑、传送瞬移有限差分速度不产生假尖峰与 A/B 按键透传', async () => {
  const { computeReplayComparison } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-kinematics',
  );
  const { sceneHost, hostEl } = makeCompareTestHost();
  const defSession = new CompareSession(sceneHost, hostEl);
  assert.equal(defSession.currentAlignMode, 'time', '默认对齐模式应为同时起跑 (time)');

  const makeTrack = (id, withButtons, yDropAt = -1) => {
    const n = 30;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const buttons = withButtons ? new Int32Array(n) : null;
    for (let i = 0; i < n; i++) {
      t[i] = i * 0.05;
      pos[i * 3 + 1] = yDropAt >= 0 && i >= yDropAt ? -2000 : 100;
      pos[i * 3 + 2] = -i * 25;
      if (buttons) buttons[i] = i % 2 === 0 ? (1 << 3) : (1 << 10);
    }
    return {
      id,
      name: id + '.replay',
      color: 0xe6c35c,
      visible: true,
      offset: 0,
      clip: {
        id,
        name: id + '.replay',
        count: n,
        t,
        pos,
        ang,
        vel: null,
        duration: t[n - 1],
        bbox: { min: [0, -2000, -1000], max: [0, 100, 0] },
        maxSpeed: 500,
        resolvedPath: '.replay',
        rule: { version: 2, name: '内置默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons,
        ducked: null,
        onGround: null,
        eyeHeight: null,
        duckProfile: null,
        meta: null,
      },
    };
  };

  const a = makeTrack('a', true, -1);
  const b = makeTrack('b', true, 15);
  const cmp = computeReplayComparison(a, b, 'time');
  assert.ok(cmp);
  assert.ok(cmp.summaryB.peakSpeed < 1000, '传送瞬移不得在有限差分速度中产生假尖峰');
  assert.ok(cmp.lineBands.length >= 1, '传送后高度偏差超过 320u 应产出偏差带');
  assert.equal(cmp.frames[0].buttonsA, 1 << 3);
  assert.equal(cmp.frames[1].buttonsB, 1 << 10);
  assert.ok(cmp.avgSignedUp < 0, 'B 下掉后带符号平均高度偏置应为负');
  assert.ok(cmp.summaryA.peakHorizSpeed > 0 && cmp.summaryB.peakHorizSpeed > 0);
  assert.ok(cmp.summaryA.climbPct >= 0 && cmp.summaryA.divePct >= 0);
  assert.ok(Math.abs(cmp.frames[0].deltaSpeed - (cmp.frames[0].horizSpeedB - cmp.frames[0].horizSpeedA)) < 1e-6);
});


test('viewer compare follow: pickCompareTarget 模型体命中、DirectorFollowCam 惯性跟随/滚轮缩放/传送与互换保持', async () => {
  const { pickCompareTarget } = await loadTsBundle('src/replay/compare/visuals.ts', 'compare-visuals-pick');
  const { DirectorFollowCam, DIRECTOR_MIN_DIST, DIRECTOR_MAX_DIST } = await loadTsBundle(
    'src/replay/compare/follow-cam.ts',
    'compare-follow-cam',
  );

  // 1) 命中模型矩形（在徽章圆外）应选中对应模型；重叠时近景优先
  const anchors = [
    { label: 'A', x: 100, y: 100, radius: 14, hullRect: { left: 80, top: 130, right: 120, bottom: 210 }, depth: 300 },
    { label: 'B', x: 105, y: 102, radius: 14, hullRect: { left: 85, top: 135, right: 125, bottom: 215 }, depth: 180 },
  ];
  assert.equal(pickCompareTarget(anchors, 90, 175)?.label, 'B', '重叠模型矩形应优先命中更近的 B');
  assert.equal(pickCompareTarget(anchors, 50, 50), null);

  // 2) DirectorFollowCam 惯性跟随 + 滚轮缩放 + 朝向正确 + 传送瞬移不穿墙
  const cam = new THREE.PerspectiveCamera(75, 16 / 9, 1, 10000);
  cam.position.set(0, 180, 220);
  const followCam = new DirectorFollowCam();
  const pose = {
    pos: [0, 100, 0],
    yawDeg: 0,
    pitchDeg: 0,
    hullHeight: 72,
    eyeHeight: 64,
    standTopExt: 0,
    standBottomExt: 0,
  };
  followCam.beginFollow(pose, cam, false);

  const movedPose = { ...pose, pos: [200, 100, -200] };
  const step1 = followCam.update(1 / 60, movedPose, [0, 0], 1, cam);
  const distAfter1 = cam.position.distanceTo(new THREE.Vector3(200, 144.64, -200));
  assert.ok(distAfter1 > 230, '单帧惯性跟随应平滑过渡而非瞬移到位');
  for (let i = 0; i < 60; i++) followCam.update(1 / 60, movedPose, [0, 0], 1, cam);
  const dir = new THREE.Vector3();
  cam.getWorldDirection(dir);
  const toTarget = new THREE.Vector3(200, 100 + 72 * 0.62, -200).sub(cam.position).normalize();
  assert.ok(dir.dot(toTarget) > 0.99, '相机朝向应精确对准目标中心');
  assert.ok(Number.isFinite(step1.yawRad));

  // 滚轮缩放限幅
  followCam.queueWheel(-50);
  for (let i = 0; i < 40; i++) followCam.update(1 / 60, movedPose, [0, 0], 1, cam);
  const minD = cam.position.distanceTo(new THREE.Vector3(200, 100 + 72 * 0.62, -200));
  assert.ok(minD >= DIRECTOR_MIN_DIST - 5, '拉近不应突破最小距离');

  followCam.queueWheel(80);
  for (let i = 0; i < 40; i++) followCam.update(1 / 60, movedPose, [0, 0], 1, cam);
  const maxD = cam.position.distanceTo(new THREE.Vector3(200, 100 + 72 * 0.62, -200));
  assert.ok(maxD <= DIRECTOR_MAX_DIST + 5, '拉远不应突破最大距离');

  // 传送瞬移保护
  const tpPose = { ...movedPose, pos: [200, -1900, -200] };
  followCam.update(1 / 60, tpPose, [0, 0], 1, cam);
  assert.ok(cam.position.y < -1000, '目标传送瞬移时相机应同步跟上');

  // 3) CompareSession.toggleFollowSide 与 swapSlots 保持同一人物
  const { sceneHost, hostEl } = makeCompareTestHost();
  const session = new CompareSession(sceneHost, hostEl);
  session.setSlotClip('A', makeCompareTestClip('runA', 'surf_a'));
  session.setSlotClip('B', makeCompareTestClip('runB', 'surf_a'));
  session.toggleFollowSide('A');
  assert.equal(session.followSide, 'A');
  session.swapSlots();
  assert.equal(session.followSide, 'B', '互换 A/B 后跟随侧应随原人物切换到 B');
  session.toggleFollowSide('B');
  assert.equal(session.followSide, null);
});

test('viewer compare: 亚 tick 连续插值位姿、传送保护与跟随平滑', async () => {
  const { computeReplayComparison, comparePosesAtClockTime } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-continuous-poses',
  );
  const makeLinearTrack = (id, stepZ, teleportAt = -1) => {
    const n = 10;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      t[i] = i * 0.1;
      pos[i * 3 + 1] = teleportAt >= 0 && i >= teleportAt ? -2000 : 100;
      pos[i * 3 + 2] = -i * stepZ;
    }
    return {
      id,
      name: id + '.replay',
      color: 0xe6c35c,
      visible: true,
      offset: 0,
      clip: {
        id,
        name: id + '.replay',
        count: n,
        t,
        pos,
        ang,
        vel: null,
        duration: t[n - 1],
        bbox: { min: [0, -2000, -1000], max: [0, 100, 0] },
        maxSpeed: 1000,
        resolvedPath: '.replay',
        rule: { version: 2, name: '内置默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons: null,
        ducked: null,
        onGround: null,
        eyeHeight: null,
        duckProfile: null,
        meta: null,
      },
    };
  };

  const trackA = makeLinearTrack('a', 100);
  const trackB = makeLinearTrack('b', 80);
  const cmpTime = computeReplayComparison(trackA, trackB, 'time');
  assert.ok(cmpTime);
  const midTime = comparePosesAtClockTime(cmpTime, 0.25);
  assert.ok(midTime);
  assert.ok(Math.abs(midTime.poseA.pos[2] - -250) < 1e-4, 'time 模式 A 应在中点平滑插值到 -250');
  assert.ok(Math.abs(midTime.poseB.pos[2] - -200) < 1e-4, 'time 模式 B 应在中点平滑插值到 -200');

  const cmpSpatial = computeReplayComparison(trackA, trackB, 'spatial');
  assert.ok(cmpSpatial);
  const midSpatial = comparePosesAtClockTime(cmpSpatial, 0.25);
  assert.ok(midSpatial);
  assert.ok(Math.abs(midSpatial.poseA.pos[2] - -250) < 1e-4);
  assert.ok(midSpatial.poseB.pos[2] < -200 && midSpatial.poseB.pos[2] > -300, 'spatial 模式 B 应在对应帧间连续插值');

  // 跨传送门区间不插值
  const tpB = makeLinearTrack('tpB', 80, 5);
  const cmpTp = computeReplayComparison(trackA, tpB, 'time');
  assert.ok(cmpTp);
  const preTp = comparePosesAtClockTime(cmpTp, 0.45);
  assert.ok(preTp);
  assert.equal(preTp.poseB.pos[1], 100, '跨传送门前不得向 -2000 线性插值');

  // CompareSession.getFollowPose 在亚 tick 时刻返回连续插值位姿
  const { sceneHost, hostEl } = makeCompareTestHost();
  const session = new CompareSession(sceneHost, hostEl);
  session.setSlotClip('A', trackA.clip);
  session.setSlotClip('B', trackB.clip);
  session.setFollowSide('A');
  session.seek(0.25);
  const followPose = session.getFollowPose();
  assert.ok(followPose);
  assert.ok(Math.abs(followPose.pos[2] - -250) < 1e-4, '跟随相机应拿到连续插值后的平滑位姿');
});

test('viewer compare: buildDeviationProfile 波形采样与 deviationTrendAtRatio 趋势判定', async () => {
  const {
    buildDeviationProfile,
    buildTimeDeltaProfile,
    deviationTrendAtRatio,
    timeDeltaTrendAtRatio,
  } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-deviation-wave',
  );

  const mkFrame = (i, n, dist3d, deltaTime = 0) => ({
    ratio: i / (n - 1),
    relTimeA: i * 0.1,
    clockTimeA: i * 0.1,
    dist3d,
    deltaTime,
  });

  // 1) 小偏差下限保护：maxDist3d = 20u 时，spatial scaleMax >= 96u，norm 不会虚高满格
  const smallFrames = Array.from({ length: 10 }, (_, i) => mkFrame(i, 10, i === 5 ? 20 : 10));
  const smallProf = buildDeviationProfile(smallFrames, 'spatial');
  assert.ok(smallProf);
  assert.equal(smallProf.scaleMax, 96);
  assert.equal(smallProf.maxDist3d, 20);
  assert.ok(smallProf.points.every((p) => p.norm >= 0 && p.norm < 0.25));

  // 2) 长跑段最大值池化：500 帧中的窄峰 400u 必须在 100 点抽稀后仍被保留
  const n = 500;
  const waveFrames = Array.from({ length: n }, (_, i) => {
    const r = i / (n - 1);
    const d = i < 200 ? r * 400 : i < 350 ? Math.max(0, 400 - (i - 200) * 2.5) : 10;
    return mkFrame(i, n, d);
  });
  const prof = buildDeviationProfile(waveFrames, 'time', 100);
  assert.ok(prof);
  assert.equal(prof.points.length, 100);
  assert.ok(prof.maxDist3d >= 395);
  assert.ok(prof.points.some((p) => p.dist3d >= 395), '最大值池化不得抹平窄峰');

  // 3) P95 抗单帧尖峰缩放：终点单帧 927u 尖峰不得把全程 60u 正常波动压扁
  const spikeFrames = Array.from({ length: 100 }, (_, i) => mkFrame(i, 100, i === 99 ? 927 : 60));
  const spikeProf = buildDeviationProfile(spikeFrames, 'spatial');
  assert.ok(spikeProf);
  assert.ok(spikeProf.scaleMax < 350, 'P95 缩放应防止末帧极值压扁主体波形');

  // 4) 趋势判定：上升段 rising、下降段 falling、平段 flat
  assert.equal(deviationTrendAtRatio(waveFrames, 0.2)?.trend, 'rising');
  assert.equal(deviationTrendAtRatio(waveFrames, 0.55)?.trend, 'falling');
  assert.equal(deviationTrendAtRatio(waveFrames, 0.9)?.trend, 'flat');

  // 5) 同处对照双极时差曲线：B 领先 (deltaTime < 0) 向上为正，B 落后 (deltaTime > 0) 向下为负
  const tdFrames = Array.from({ length: 100 }, (_, i) => {
    const dt = i < 35 ? -0.15 * (i / 34) : i < 70 ? -0.15 + 0.4 * ((i - 35) / 34) : 0.25;
    return mkFrame(i, 100, 30, dt);
  });
  const tdProf = buildTimeDeltaProfile(tdFrames);
  assert.ok(tdProf);
  assert.ok(tdProf.points[20].signedNorm > 0, 'B 领先段应向上');
  assert.ok(tdProf.points[85].signedNorm < 0, 'B 落后段应向下');
  assert.ok(Math.abs(tdProf.maxAbsDeltaSec - 0.25) < 1e-6);
  assert.equal(timeDeltaTrendAtRatio(tdFrames, 0.15)?.trend, 'gaining');
  assert.equal(timeDeltaTrendAtRatio(tdFrames, 0.5)?.trend, 'losing');
  assert.equal(timeDeltaTrendAtRatio(tdFrames, 0.85)?.trend, 'even');

  // 6) 自适应满高纵轴与变化率热力块
  assert.ok(tdProf.zeroY > 35 && tdProf.zeroY < 65, '对称领先/落后时 0s 线居中');
  assert.ok(tdProf.heatCells.some((c) => c.dir === 'better'), '追时间段应产出绿底热力');
  assert.ok(tdProf.heatCells.some((c) => c.dir === 'worse'), '丢时间段应产出红底热力');

  const allLagFrames = Array.from({ length: 100 }, (_, i) => mkFrame(i, 100, 20, 0.22 * (i / 99)));
  const allLagProf = buildTimeDeltaProfile(allLagFrames);
  assert.ok(allLagProf && allLagProf.zeroY < 25, '全程落后时 0s 线应贴顶以吃满高度');
  assert.ok(prof.heatCells.some((c) => c.dir === 'worse') && prof.heatCells.some((c) => c.dir === 'better'));
});

test('viewer compare: leadDist 互换 A↔B 严格反号与 buildLeadDistProfile 红绿对称翻转', async () => {
  const {
    computeReplayComparison,
    buildLeadDistProfile,
    leadDistTrendAtRatio,
  } = await loadTsBundle(
    'src/replay/compare/metrics.ts',
    'replay-compare-lead-dist',
  );

  const mkRun = (id, speedZ) => {
    const n = 40;
    const t = new Float64Array(n);
    const pos = new Float32Array(n * 3);
    const ang = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const sec = i * 0.1;
      t[i] = sec;
      pos[i * 3 + 1] = 100;
      pos[i * 3 + 2] = -sec * speedZ;
      vel[i * 3 + 2] = -speedZ;
    }
    return {
      id,
      name: id + '.replay',
      color: 0xe6c35c,
      visible: true,
      offset: 0,
      clip: {
        id, name: id + '.replay', count: n, t, pos, ang, vel,
        duration: t[n - 1], bbox: { min: [0, 100, -5000], max: [0, 100, 0] },
        maxSpeed: speedZ, resolvedPath: '.replay',
        rule: { version: 2, name: '内置默认', axesMode: 'shavit', yawMode: 'shavit' },
        buttons: null, ducked: null, onGround: null, eyeHeight: null, duckProfile: null, meta: null,
      },
    };
  };

  const slow = mkRun('slow', 500);
  const fast = mkRun('fast', 600);

  // B = fast 领先且不断甩开 A = slow → 绿底 ('better')、zeroY 贴底 (>75)
  const cmpLead = computeReplayComparison(slow, fast, 'time');
  assert.ok(cmpLead);
  const profLead = buildLeadDistProfile(cmpLead.frames);
  assert.ok(profLead);
  assert.ok(cmpLead.frames[30].leadDist > 250, 'B 速度更快应在前 (+leadDist)');
  assert.ok(profLead.zeroY > 75, 'B 全程领先时 0u 线应贴底');
  assert.ok(profLead.heatCells.some((c) => c.dir === 'better'), 'B 甩开 A 应产出绿底');
  assert.equal(leadDistTrendAtRatio(cmpLead.frames, 0.5)?.trend, 'gaining');

  // 互换 A↔B：B = slow 落后且被甩开 → 严格反号、红底 ('worse')、zeroY 贴顶 (<25)
  const cmpLag = computeReplayComparison(fast, slow, 'time');
  assert.ok(cmpLag);
  const profLag = buildLeadDistProfile(cmpLag.frames);
  assert.ok(profLag);
  assert.ok(Math.abs(cmpLag.frames[30].leadDist + cmpLead.frames[30].leadDist) < 1e-3, '互换 A↔B 时 leadDist 必须严格反号');
  assert.ok(profLag.zeroY < 25, 'B 全程落后时 0u 线应贴顶');
  assert.ok(profLag.heatCells.some((c) => c.dir === 'worse'), 'B 被甩开应产出红底');
  assert.equal(leadDistTrendAtRatio(cmpLag.frames, 0.5)?.trend, 'losing');
});

test('viewer topbar-contrast: sRGB 切片亮度计算与滞回防抖判定', async () => {
  const { sampleSliceLuminance, resolveButtonLightState } = await loadTsBundle(
    'src/replay/observer/ui/topbar-contrast.ts',
    'viewer-topbar-contrast',
  );
  // 左侧 2 像素全黑、右侧 2 像素全白
  const rgba = new Uint8Array([
    0, 0, 0, 255,
    0, 0, 0, 255,
    255, 255, 255, 255,
    255, 255, 255, 255,
  ]);
  assert.equal(sampleSliceLuminance(rgba, 0, 2), 0);
  assert.ok(Math.abs(sampleSliceLuminance(rgba, 2, 4) - 1) < 1e-6);
  assert.ok(Math.abs(sampleSliceLuminance(rgba, 1, 3) - 0.5) < 1e-6);

  // 滞回：暗→亮门槛 0.56，亮→暗门槛 0.44
  assert.equal(resolveButtonLightState(false, 0.5), false);
  assert.equal(resolveButtonLightState(false, 0.6), true);
  assert.equal(resolveButtonLightState(true, 0.5), true);
  assert.equal(resolveButtonLightState(true, 0.4), false);
});

// ── ZE 实体核心：过滤、玩家生命/队伍、回合、预步触摸、脚本宿主与透传事件 ──
const { RoundController: CoreRoundController, roundEndNotice } = await loadTsBundle('src/ts-shared/gameplay/round-controller.ts', 'round-controller-core');
const { PlayerLifecycle: CorePlayerLifecycle } = await loadTsBundle('src/ts-shared/gameplay/player-lifecycle.ts', 'player-lifecycle-core');

test('filters: spawn 保留名称/类别/队伍派生判定及 Negated', () => {
  const { sys } = w15LoadSystem([
    ['classname', 'filter_activator_name', 'targetname', 'f_name', 'filtername', 'tester',
      'OnPass', 'pass,Toggle,,0,-1', 'OnFail', 'fail,Toggle,,0,-1'],
    ['classname', 'filter_activator_name', 'targetname', 'f_name_neg', 'filtername', 'other', 'Negated', '1',
      'OnPass', 'pass,Toggle,,0,-1', 'OnFail', 'fail,Toggle,,0,-1'],
    ['classname', 'filter_activator_class', 'targetname', 'f_class', 'filterclass', 'info_target',
      'OnPass', 'pass,Toggle,,0,-1', 'OnFail', 'fail,Toggle,,0,-1'],
    ['classname', 'filter_activator_team', 'targetname', 'f_team', 'filterteam', '3',
      'OnPass', 'pass,Toggle,,0,-1', 'OnFail', 'fail,Toggle,,0,-1'],
    ['classname', 'filter_activator_speed', 'targetname', 'f_plain',
      'OnPass', 'pass,Toggle,,0,-1', 'OnFail', 'fail,Toggle,,0,-1'],
    ['classname', 'info_target', 'targetname', 'tester', 'teamnum', '3'],
    ['classname', 'logic_relay', 'targetname', 'pass'],
    ['classname', 'logic_relay', 'targetname', 'fail'],
  ], []);
  try {
    const tested = sys.getEntity(5);
    const passed = sys.getEntity(6);
    const failed = sys.getEntity(7);
    const verdict = (index, subject = tested) => {
      passed.set('disabled', false);
      failed.set('disabled', false);
      const filter = sys.getEntity(index);
      filter.acceptInput('TestActivator', subject, tested, Variant.void(), 0);
      sys.serviceEventsNow();
      return { pass: passed.getBool('disabled', false), fail: failed.getBool('disabled', false) };
    };
    assert.deepEqual(verdict(0), { pass: true, fail: false }, '名称相等必须通过，派生 spawn 不能被基类覆盖');
    assert.deepEqual(verdict(1), { pass: true, fail: false }, '名称不等但 Negated 必须反转失败为通过');
    assert.deepEqual(verdict(2), { pass: true, fail: false }, '类别过滤按 filterclass 与实体 classname 匹配');
    assert.deepEqual(verdict(3, sys.getPlayer()), { pass: true, fail: false }, '队伍过滤读取玩家队伍 3');
    assert.deepEqual(verdict(4), { pass: true, fail: false }, '无专用 impl 的 filter 仍沿用基类默认通过');

    sys.acceptInputOn('!player', 'SetTeam', Variant.fromInt(2));
    assert.deepEqual(verdict(3, sys.getPlayer()), { pass: false, fail: true }, 'SetTeam 改变玩家 teamnum 后队伍过滤必须失败');
    sys.acceptInputOn('!player', 'SetTeam', Variant.fromInt(3));
    assert.deepEqual(verdict(3, sys.getPlayer()), { pass: true, fail: false });

    sys.getEntity(1).set('filtername', 'tester');
    assert.deepEqual(verdict(1), { pass: false, fail: true }, 'Negated 命中真实匹配时输出 OnFail');
    sys.getEntity(2).set('filterclass', 'func_brush');
    assert.deepEqual(verdict(2), { pass: false, fail: true });
  } finally {
    sys.dispose();
  }
});

test('entity-system: 玩家伪实体默认 health/teamnum、AddOutput 与 load 选项/scripts 保留', () => {
  const rec = createRecordingHost();
  const sys = new EntitySystem({
    host: rec.host,
    loadType: 'transition',
    multiplayer: false,
    roundRestart: true,
  });
  try {
    const payload = {
      entities_text: s6Block(['classname', 'info_target', 'targetname', 'dummy']),
      volumes: [],
      scripts: { 'scripts/vscripts/boss_hp.nut': 'function Boss() {}', invalid: 12 },
    };
    sys.load(payload);
    const player = sys.getPlayer();
    assert.equal(player.getNumber('health', -1), 100);
    assert.equal(player.getNumber('teamnum', -1), 3);
    assert.deepEqual(sys.loadOptions, { loadType: 'transition', multiplayer: false, roundRestart: true });
    assert.deepEqual(sys.scripts, { 'scripts/vscripts/boss_hp.nut': 'function Boss() {}' });

    sys.acceptInputOn('!player', 'AddOutput', Variant.fromString('health 37'));
    assert.equal(player.getNumber('health', -1), 37, 'AddOutput 必须更新伪实体 health');
    sys.acceptInputOn('!player', 'AddOutput', Variant.fromString('teamnum 2'));
    assert.equal(player.getNumber('teamnum', -1), 2, 'AddOutput 必须更新伪实体 teamnum');
    sys.acceptInputOn('!player', 'SetTeam', Variant.fromInt(4));
    assert.equal(player.getNumber('teamnum', -1), 4, 'SetTeam 输入写入伪实体 teamnum');

    sys.load(payload);
    assert.equal(sys.getPlayer().getNumber('health', -1), 100, '重载回到默认满血');
    assert.equal(sys.getPlayer().getNumber('teamnum', -1), 3, '重载回到默认队伍');
    sys.setLoadOptions({ loadType: 'loadgame', multiplayer: true, roundRestart: false });
    assert.deepEqual(sys.loadOptions, { loadType: 'loadgame', multiplayer: true, roundRestart: false });
  } finally {
    sys.dispose();
  }
});

test('EntitySystem/EntityGameplay: 触摸用 pre-tick AABB，同帧事件恢复 post-tick origin', () => {
  const blocks = [
    ['classname', 'trigger_multiple', 'targetname', 'old_zone', 'model', '*1', 'spawnflags', '1',
      'OnStartTouch', 'zone_relay,Toggle,,0,-1'],
    ['classname', 'logic_relay', 'targetname', 'zone_relay'],
  ];
  const volumes = [{ index: 0, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-12, -12, -12], maxs: [12, 12, 12], planes: [] }] }];
  const { sys, player: hostPlayer } = w15LoadSystem(blocks, volumes);
  try {
    hostPlayer.origin = [100, 0, 0];
    const pre = {
      origin: [0, 0, 0], velocity: [0, 0, 0], angles: [0, 0, 0],
      hullMins: [-16, 0, -16], hullMaxs: [16, 72, 16], onGround: true, alive: true,
    };
    sys.frame(0.016, pre);
    assert.equal(sys.getEntity(1).getBool('disabled', false), true, '命中应取 pre-tick origin');
    assert.deepEqual(sys.getPlayer().origin, [100, 0, 0], '触摸结束必须把伪实体 origin 恢复为 post-tick');
  } finally {
    sys.dispose();
  }

  const postRaw = { posX: 100, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const preRaw = { ...postRaw, posX: 0 };
  const phys = {};
  const gp = new EntityGameplay({ getPlayerState: () => postRaw, getPhys: () => phys });
  try {
    assert.equal(gp.requiresPreTickState, true);
    gp.load(JSON.stringify({ entities_text: blocks.map(s6Block).join('\n'), volumes }));
    gp.update(0.016, postRaw, preRaw);
    assert.equal(gp.system.getEntity(1).getBool('disabled', false), true, 'EntityGameplay.update 第三参进入 serviceTouch');
    assert.deepEqual(gp.system.getPlayer().origin, [100, 0, 0]);
  } finally {
    gp.dispose();
  }

  const gpOld = new EntityGameplay({ getPlayerState: () => postRaw, getPhys: () => phys });
  try {
    gpOld.load(JSON.stringify({ entities_text: blocks.map(s6Block).join('\n'), volumes }));
    gpOld.update(0.016, postRaw);
    assert.equal(gpOld.system.getEntity(1).getBool('disabled', false), false, '旧两参调用只用 post-tick 状态，不能误触发');
  } finally {
    gpOld.dispose();
  }
});

test('player-presentation: 无刷体移动时同拍发布传送与速度，普通步不多读状态', () => {
  let state = { posX: 0, posY: 0, posZ: 0, yaw: 0, pitch: 0, velX: 0, velY: 0, velZ: 0, onGround: true };
  let reads = 0;
  const phys = {
    tick: () => ({ ...state }),
    state() { reads++; return { ...state }; },
    teleport_to(posX, posY, posZ, yaw) { state = { ...state, posX, posY, posZ, yaw }; },
    add_velocity(x) { state = { ...state, velX: state.velX + x }; },
  };
  const host = new RendererMainBase();
  host.getPredictionPhys = () => phys;
  host.snapCamera = () => {};
  host.clearPendingInput = () => {};
  host.setupGameplayHost(JSON.stringify({ entities_text: '{"classname" "worldspawn"}' }), {});
  const gp = host.gameplay;
  let recorded, camera, action;
  const update = gp.update.bind(gp);
  gp.update = (...args) => { update(...args); reads = 0; action?.(); };
  const pres = createPlayerPresentation({
    phys: () => phys, gameplay: () => gp,
    input: () => ({ keys: 0, dx: 0, dy: 0 }), clearInputDeltas() {},
    hooks: { afterState(s) { recorded = s; }, applyCamera(s) { camera = s; } },
  });
  try {
    action = () => gp.onEntityEvent({ kind: 'entity:teleport', detail: JSON.stringify({ origin: [512, 0, 0], angles: [0, 90, 0] }) });
    pres.step(0.01);
    assert.deepEqual([recorded.posX, recorded.yaw], [512, 90]);
    assert.strictEqual(camera, recorded);
    action = () => {
      for (const x of [20, 30]) gp.onEntityEvent({ kind: 'entity:addVelocity', data: { x, y: 0, z: 0 } });
    };
    pres.step(0.01);
    assert.equal(camera.velX, 50);
    assert.strictEqual(camera, recorded);
    assert.equal(reads, 1);
    action = null;
    pres.step(0.01);
    assert.equal(reads, 0);
  } finally { gp.dispose(); host.disposeCoreFeatures(); }
});

test('player-presentation: 仅 requiresPreTickState 的游戏层在 tick 前抓 preState 并传给 update', () => {
  let state = { posX: 0, posY: 0, posZ: 0, yaw: 0, pitch: 0, eyeHeight: 64, velX: 0, velY: 0, velZ: 0, onGround: true };
  let stateReads = 0;
  const calls = [];
  const phys = {
    tick() { state = { ...state, posX: state.posX + 1 }; return state; },
    state() { stateReads++; return { ...state }; },
  };
  const gameplay = {
    requiresPreTickState: true,
    update(dt, post, pre) { calls.push({ dt, post, pre }); },
  };
  const pres = createPlayerPresentation({
    phys: () => phys,
    gameplay: () => gameplay,
    input: () => ({ keys: 0, dx: 0, dy: 0 }),
    clearInputDeltas: () => {},
  });
  assert.equal(pres.step(0.016, 1000), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pre.posX, 0, '第三个参数是 tick 前状态');
  assert.equal(calls[0].post.posX, 1, '第二个参数是 tick 后状态');
  assert.ok(stateReads >= 1, '无 state_into 时回退 state() 抓取独立快照');
  assert.notEqual(calls[0].pre, calls[0].post, 'preState 必须是独立快照，不能被 tick 原地改写');
});

test('PlayerLifecycle: 无敌拦截致死、移除和脚本扣血，允许治疗并保持回合重生', () => {
  const life = new CorePlayerLifecycle({ health: 30 });
  const fields = { health: 30, teamnum: 3 };
  const entity = { get: k => fields[k], set: (k, v) => { fields[k] = v; } };
  life.invulnerable = true;
  life.syncFromEntity(entity);
  assert.equal(life.damage(999999), false);
  assert.equal(life.removePlayer(), false);
  assert.ok(life.heal(70));
  fields.health = 0;
  life.syncFromEntity(entity);
  assert.equal(fields.health, 100);
  fields.health = 250;
  life.syncFromEntity(entity);
  assert.equal(life.health, 250);
  life.respawn();
  assert.equal(life.damage(101), false);
  life.invulnerable = false;
  assert.ok(life.damage(101));
  assert.equal(life.alive, false);
});
test('PlayerLifecycle: 扣血/治疗/死亡/移除/重生及 AddOutput 外部写入', () => {
  const life = new CorePlayerLifecycle();
  assert.deepEqual(life.snapshot(), { health: 100, maxHealth: 100, team: 3, alive: true });
  assert.equal(life.damage(25), true);
  assert.equal(life.damage(-10), true, '负伤害是治疗');
  assert.equal(life.health, 85);
  assert.equal(life.damage(0), false);
  assert.equal(life.damage(Number.NaN), false);
  assert.equal(life.setTeam(2), true);
  assert.equal(life.setTeam(2), false);
  assert.equal(life.removePlayer(), true);
  assert.deepEqual(life.snapshot(), { health: 0, maxHealth: 100, team: 2, alive: false });
  assert.equal(life.damage(-50), false, '死亡后治疗无效');
  life.respawn();
  assert.deepEqual(life.snapshot(), { health: 100, maxHealth: 100, team: 3, alive: true });
  const fields = { health: 100, teamnum: 3 };
  const fakeEntity = { get: (k) => fields[k], set: (k, v) => { fields[k] = v; } };
  life.syncFromEntity(fakeEntity);
  fields.health = 40;
  fields.teamnum = 4;
  const changed = life.syncFromEntity(fakeEntity);
  assert.deepEqual(changed, { healthChanged: true, teamChanged: true, aliveChanged: false });
  assert.deepEqual(life.snapshot(), { health: 40, maxHealth: 100, team: 4, alive: true });
  life.damage(40);
  life.syncFromEntity(fakeEntity);
  assert.equal(fields.health, 0, '内部伤害必须写回伪实体字段');
  assert.equal(life.alive, false);
});

test('RoundController: cvar 单位、冻结/进行/结束、到点重开并保留设置', () => {
  const rounds = new CoreRoundController();
  assert.deepEqual(rounds.state, {
    phase: 'freeze', paused: false, roundNumber: 1, freezeTime: 6, roundTime: 300, roundEndDelay: 3,
    fallDamageScale: 1, freezeRemaining: 6, roundRemaining: 300, roundEndRemaining: 0,
  });
  assert.equal(rounds.applyServerCommand('mp_freezetime 1; mp_roundtime 0.1; sv_falldamage_scale 0.25'), true);
  assert.equal(rounds.freezeTime, 1);
  assert.equal(rounds.freezeRemaining, 1);
  assert.equal(rounds.roundTime, 6, 'mp_roundtime 单位是分钟');
  assert.equal(rounds.fallDamageScale, 0.25);
  assert.equal(rounds.applyCvar('mp_roundtime', '-1'), false);
  assert.equal(rounds.applyServerCommand('say hello'), false);
  assert.deepEqual(rounds.tick(0.25), { started: false, ended: false, restarted: false });
  assert.equal(rounds.phase, 'freeze');
  assert.deepEqual(rounds.tick(0.75), { started: true, ended: false, restarted: false });
  assert.equal(rounds.phase, 'active');
  assert.equal(rounds.roundRemaining, 6);
  assert.deepEqual(rounds.tick(5), { started: false, ended: false, restarted: false });
  assert.deepEqual(rounds.tick(1), { started: false, ended: true, restarted: false });
  assert.equal(rounds.phase, 'ended');
  assert.equal(rounds.roundEndRemaining, 3);
  assert.deepEqual(rounds.tick(3), { started: false, ended: false, restarted: true });
  assert.equal(rounds.phase, 'freeze');
  assert.equal(rounds.roundNumber, 2);
  assert.equal(rounds.freezeTime, 1);
  assert.equal(rounds.roundTime, 6);
  assert.equal(rounds.fallDamageScale, 0.25);
  assert.equal(rounds.applyCvar('mp_roundtime', 0), true);
  rounds.reset();
  assert.equal(rounds.roundNumber, 1);
  assert.equal(rounds.phase, 'freeze');
  assert.deepEqual(rounds.tick(100), { started: true, ended: false, restarted: false }, 'mp_roundtime 0 表示不限时');
  assert.equal(rounds.phase, 'active');
});

test('RoundController: 手动控制（暂停/跳过冻结/加减时间/重开延时 cvar）', () => {
  const rounds = new CoreRoundController({ freezeTime: 5, roundTime: 60, roundEndDelay: 3 });
  assert.equal(rounds.addRoundTime(10), false, '冻结期不能改回合剩余时间');
  rounds.setPaused(true);
  assert.deepEqual(rounds.tick(100), { started: false, ended: false, restarted: false });
  assert.equal(rounds.freezeRemaining, 5, '暂停期间计时不推进');
  assert.equal(rounds.state.paused, true);
  rounds.setPaused(false);
  assert.equal(rounds.skipFreeze(), true);
  assert.equal(rounds.phase, 'active');
  assert.equal(rounds.skipFreeze(), false, '非冻结期跳过无效');
  assert.equal(rounds.addRoundTime(30), true);
  assert.equal(rounds.roundRemaining, 90);
  assert.equal(rounds.addRoundTime(-1000), true);
  assert.equal(rounds.roundRemaining, 0, '剩余时间下限为 0');
  assert.deepEqual(rounds.tick(0), { started: false, ended: true, restarted: false }, '减到 0 后下一步按超时结束');
  assert.equal(rounds.addRoundTime(5), false, '结束阶段不能加时');
  assert.equal(rounds.endRound(), false, '已结束不可重复结束');
  assert.equal(rounds.applyCvar('mp_round_restart_delay', 7), true);
  assert.equal(rounds.roundEndDelay, 7);
  rounds.startNextRound();
  rounds.skipFreeze();
  assert.equal(rounds.endRound(), true);
  assert.equal(rounds.roundEndRemaining, 7);
  rounds.setPaused(true);
  rounds.reset();
  assert.equal(rounds.paused, false, 'reset 清除暂停');
});

test('EntityGameplay: 伤害事件同步生命/alive/team，到点重开重置实体并触发 OnMultiNewRound', () => {
  const entities = [
    ['classname', 'info_target', 'targetname', 'dummy'],
    ['classname', 'logic_relay', 'targetname', 'r_map'],
    ['classname', 'logic_relay', 'targetname', 'r_round'],
    ['classname', 'logic_auto', 'targetname', 'auto', 'spawnflags', '1',
      'OnMultiNewMap', 'r_map,Toggle,,0,-1', 'OnMultiNewRound', 'r_round,Toggle,,0,-1'],
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const phys = {
    teams: [], respawns: 0,
    set_player_team(team) { this.teams.push(team); },
    respawn() { this.respawns++; },
  };
  const healthEvents = [];
  const teamEvents = [];
  const roundEvents = [];
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => phys,
    onPlayerHealthChange: (health, alive) => healthEvents.push([health, alive]),
    onPlayerTeamChange: (team) => teamEvents.push(team),
    onRoundStateChange: (state) => roundEvents.push(state),
  });
  try {
    assert.equal(gp.requiresPreTickState, true);
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    assert.equal(gp.playerHealth, 100);
    assert.equal(gp.playerAlive, true);
    assert.equal(gp.playerTeam, 3);
    assert.deepEqual(phys.teams, [3], '加载即向支持 set_player_team 的物理推送队伍');
    assert.deepEqual(healthEvents[0], [100, true]);

    gp['onEntityEvent']({ kind: 'servercommand', detail: 'mp_freezetime 0.1;mp_roundtime 0.01;sv_falldamage_scale 0.5', entityIndex: -1, classname: '', targetname: '', time: 0 });
    assert.equal(gp.roundState.freezeTime, 0.1);
    assert.equal(gp.roundState.roundTime, 0.6);
    assert.equal(gp.fallDamageScale, 0.5);
    assert.equal(gp.roundState.phase, 'freeze');
    gp.update(0.001, raw);

    gp['onEntityEvent']({ kind: 'entity:damage', detail: '25/1', data: { amount: 25, damageType: 1 }, entityIndex: -1, classname: '', targetname: '', time: 0 });
    assert.equal(gp.playerHealth, 75);
    assert.equal(gp.system.getPlayer().getNumber('health', -1), 75, '真实扣血同步伪实体');
    assert.deepEqual(healthEvents[healthEvents.length - 1], [75, true]);
    gp['onEntityEvent']({ kind: 'entity:damage', detail: '-10/1', data: { amount: -10, damageType: 1 }, entityIndex: -1, classname: '', targetname: '', time: 0 });
    assert.equal(gp.playerHealth, 85, '负数伤害治疗');
    assert.equal(gp.system.getPlayer().getNumber('health', -1), 85);

    gp.system.acceptInputOn('!player', 'AddOutput', Variant.fromString('health 40'));
    gp.update(0.001, raw);
    assert.equal(gp.playerHealth, 40, 'AddOutput 外部写入在 update 同步入生命模型');
    gp.system.getPlayer().set('health', 66);
    gp.update(0.001, raw);
    assert.equal(gp.playerHealth, 66, '脚本写伪实体 health 同样被吸收');
    gp.system.acceptInputOn('!player', 'SetTeam', Variant.fromInt(4));
    gp.update(0.001, raw);
    assert.equal(gp.playerTeam, 4);
    assert.equal(phys.teams[phys.teams.length - 1], 4, '脚本改队伍后重新推送 set_player_team');
    assert.equal(teamEvents[teamEvents.length - 1], 4);

    gp['onEntityEvent']({ kind: 'entity:damage', detail: '999/1', data: { amount: 999, damageType: 1 }, entityIndex: -1, classname: '', targetname: '', time: 0 });
    assert.equal(gp.playerHealth, 0);
    assert.equal(gp.playerAlive, false);
    assert.equal(gp.system.getPlayer().getNumber('health', -1), 0);
    assert.equal(gp.system.getPlayer().isAlive(), false);
    gp.update(0.001, raw);
    assert.equal(gp.system.host.getPlayerState().alive, false, '死亡后宿主观测状态 alive=false');
    gp['onEntityEvent']({ kind: 'entity:damage', detail: '-80/1', data: { amount: -80, damageType: 1 }, entityIndex: -1, classname: '', targetname: '', time: 0 });
    assert.equal(gp.playerHealth, 0, '死亡后不接受治疗');
    gp['onEntityEvent']({ kind: 'entity:removePlayer', detail: '', entityIndex: -1, classname: '', targetname: '', time: 0 });
    assert.equal(gp.playerAlive, false);

    let firstMapRound = null;
    for (let i = 0; i < 110; i++) {
      gp.update(0.05, raw);
      if (i > 4 && i < 10 && gp.roundController.roundNumber === 1) {
        firstMapRound = {
          map: gp.system.getEntity(1).getBool('disabled', false),
          round: gp.system.getEntity(2).getBool('disabled', false),
        };
      }
    }
    assert.deepEqual(firstMapRound, { map: true, round: false }, '首轮 logic_auto 只触发 OnMultiNewMap');
    assert.equal(gp.roundController.roundNumber, 2, '计时归零并经过结束延时后重开');
    assert.equal(phys.respawns, 1, '重开时调用物理 respawn');
    assert.equal(gp.playerHealth, 100);
    assert.equal(gp.playerAlive, true);
    assert.equal(gp.playerTeam, 3, '重开恢复默认队伍 3');
    assert.deepEqual(healthEvents[healthEvents.length - 1], [100, true]);
    assert.equal(gp.system.getPlayer().getNumber('health', -1), 100);
    assert.equal(gp.system.getEntity(1).getBool('disabled', false), false, 'roundRestart 的新实例不再触发 OnMultiNewMap');
    assert.equal(gp.system.getEntity(2).getBool('disabled', false), true, 'roundRestart 时 logic_auto 触发 OnMultiNewRound');
    assert.equal(phys.teams[phys.teams.length - 1], 3);
    assert.ok(roundEvents.some((r) => r.phase === 'active'));
    assert.ok(roundEvents.some((r) => r.phase === 'ended'));
    const phases = roundEvents.map((r) => r.phase);
    assert.ok(phases.lastIndexOf('freeze') > phases.indexOf('ended'), '结束后再次发布冻结阶段');
    assert.ok(phases.lastIndexOf('active') > phases.indexOf('ended'), '新回合继续进入 active');
  } finally {
    gp.dispose();
  }
});
const { DamageTargetLines } = await loadTsBundle('src/debug-tools/damage-target-lines.ts', 'damage-targets');
const { damageTargetLabel } = await loadTsBundle('src/debug-tools/damage-target-health.ts', 'target-health');
test('受击提示只读当前击数与分段计数，忽略并行的技能计数', () => {
  const { sys } = s6Load([
    ['classname', 'func_breakable', 'targetname', 'hitbox', 'health', '999999', 'OnHealthChanged', 'hits,Subtract,1,0,-1'],
    ['classname', 'math_counter', 'targetname', 'hits', 'max', '1000', 'startvalue', '50',
      'OnHitMin', 'bars,Subtract,1,0,-1', 'OnHitMin', 'phase,Subtract,1,0,-1'],
    ['classname', 'math_counter', 'targetname', 'bars', 'max', '10', 'startvalue', '10', 'OnHitMin', 'hits,Kill,,0,-1'],
    ['classname', 'math_counter', 'targetname', 'phase', 'max', '3', 'startvalue', '3'],
  ]);
  try {
    const target = sys.entList.findFirstByName('hitbox');
    assert.equal(damageTargetLabel(sys, target), '剩 50 击 · 10 段');
    sys.acceptInputOn('hitbox', 'RemoveHealth', Variant.fromFloat(1000));
    sys.serviceEventsNow();
    assert.equal(target.getNumber('health'), 998999);
    assert.equal(damageTargetLabel(sys, target), '剩 49 击 · 10 段');
  } finally { sys.unload(); }
});
test('point-template 外部点火保留入口名，内部移动体到位后由自身挂接反向转轴', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname', 'func_rotating', 'targetname', 'axis', 'spawnflags', '66', 'maxspeed', '90'],
      ['classname', 'logic_relay', 'targetname', 'bind', 'OnTrigger', '!activator,SetParent,axis,0,-1'],
      ['classname', 'logic_relay', 'targetname', 'fire', 'OnTrigger', 'entry,Trigger,,0,-1'],
      ['classname', 'point_template', 'targetname', 'spawn', 'Template01', 'entry', 'Template02', 'gun'],
      ['classname', 'logic_relay', 'targetname', 'entry', 'OnTrigger', 'gun,Open,,0,-1'],
      ['classname', 'func_movelinear', 'targetname', 'gun', 'movedistance', '100', 'speed', '500',
        'movedir', '0 0 0', 'OnFullyOpen', 'bind,Trigger,,0,-1'],
    ].map(s6Block).join('\n'), volumes: [] }));
    gp.fireEntityInput('spawn', 'ForceSpawn');
    gp.fireEntityInput('fire', 'Trigger');
    for (let i = 0; i < 20; i++) gp.update(0.02, raw);
    const gun = gp.system.entList.findFirstByName('gun&0001');
    assert.equal(gun.getString('parentname'), 'axis');
    gp.fireEntityInput('axis', 'SetSpeed', '1');
    for (let i = 0; i < 50; i++) gp.update(0.02, raw);
    assert.ok(gun.origin[0] < -99);
    gp.fireEntityInput('axis', 'SetSpeed', '0');
    gp.fireEntityInput(gun.targetname, 'ClearParent');
    gp.fireEntityInput(gun.targetname, 'Close');
    for (let i = 0; i < 5; i++) gp.update(0.02, raw);
    assert.ok(gun.origin[0] < -40 && gun.origin[0] > -90 && Math.abs(gun.origin[2]) < 6);
  } finally {
    gp.dispose();
  }
});

test('SetParent 保留同名触发者身份，拒绝循环与无效重挂', async () => {
  const { Variant } = await loadTsBundle('src/ts-shared/entity/variant.ts', 'parent-selector-variant');
  const raw = { posX: 0, posY: 0, posZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname', 'func_brush', 'targetname', 'axis'],
      ['classname', 'func_brush', 'targetname', 'axis'],
      ['classname', 'func_brush', 'targetname', 'tip', 'origin', '10 0 0'],
    ].map(s6Block).join('\n'), volumes: [] }));
    const axis = gp.system.getEntity(1), tip = gp.system.getEntity(2);
    tip.acceptInput('SetParent', axis, null, Variant.fromString('!activator'), 0);
    gp.update(0.02, raw);
    assert.deepEqual(gp.entityChildren(1), [2]);
    axis.acceptInput('SetParent', null, null, Variant.fromString('tip'), 0);
    gp.fireEntityInput('tip', 'SetParent', 'missing');
    axis.acceptInput('AddOutput', null, null, Variant.fromString('targetname renamed'), 0);
    gp.update(0.02, raw);
    assert.deepEqual(gp.entityChildren(2), []);
    assert.deepEqual(gp.entityChildren(1), [2]);
    gp.system.host.setBrushOffset(1, [0, 40, 0]);
    assert.equal(tip.origin[1], 40);
    gp.fireEntityInput('axis', 'KillHierarchy');
    gp.update(0.02, raw);
    assert.equal(gp.system.getEntity(2), tip);
  } finally { gp.dispose(); }
});

test('运行期 SetParent 保留升降高度与光炮朝向，后代随新轴旋转', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname', 'func_brush', 'targetname', 'axis', 'origin', '0 0 0'],
      ['classname', 'func_movelinear', 'targetname', 'gun', 'origin', '10 0 0'],
      ['classname', 'env_beam', 'parentname', 'gun', 'origin', '40 0 0'],
    ].map(s6Block).join('\n'), volumes: [] }));
    const { host } = gp.system;
    const position = i => gp.system.getEntity(i).origin.map(v => Math.round(v) || 0);
    host.setBrushOffset(1, [0, 160, 0]);
    host.setBrushRotation(0, [0, Math.PI / 4, 0]);
    gp.fireEntityInput('gun', 'SetParent', 'axis');
    gp.update(0.02, raw);
    assert.deepEqual(gp.entityChildren(0), [1]);
    assert.deepEqual(position(1), [0, 160, 10]);
    assert.deepEqual(position(2), [0, 160, 40]);
    host.setBrushRotation(0, [0, 3 * Math.PI / 4, 0]);
    gp.update(0.02, raw);
    assert.deepEqual(position(1), [10, 160, 0]);
    assert.deepEqual(position(2), [40, 160, 0]);
    gp.fireEntityInput('gun', 'ClearParent');
    gp.update(0.02, raw);
    assert.deepEqual(gp.entityChildren(0), []);
    host.setBrushRotation(0, [0, 0, 0]);
    gp.update(0.02, raw);
    assert.deepEqual(position(2), [40, 160, 0]);
  } finally { gp.dispose(); }
});
test('高速偏心转轴一拍整圈仍扫过两侧，反转保持方向', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, onGround: true, alive: true };
  for (const flags of [0, 2]) {
    const path = [];
    const phys = { move_brush_pose: (...args) => path.push(args[7]) };
    const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => phys });
    try {
      gp.load(JSON.stringify({ entities_text: [
        ['classname','func_rotating','targetname','axis','maxspeed','18000','spawnflags',String(flags)],
        ['classname','func_brush','targetname','tip','model','*1','parentname','axis','origin','1024 0 0'],
      ].map(s6Block).join('\n'), volumes: [] }));
      gp.fireEntityInput('axis','Start');
      gp.update(0.02, raw);
      assert.ok(Math.max(...path) > 1023 && Math.min(...path) < -1023);
      assert.equal(Math.sign(path.find(v => Math.abs(v) > 1)), flags ? -1 : 1);
      assert.ok(Math.abs(path.at(-1)) < 1e-5);
    } finally { gp.dispose(); }
  }
});

test('动态传送同名非标准落点优先，删除后恢复原生目标，重开恢复初始选择', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, onGround: true, alive: true };
  let target;
  const phys = { set_teleport_target: (_, name) => { target = name; }, respawn() {} };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => phys });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname','trigger_teleport','targetname','portal','target','exit','spawnflags','1'],
      ['classname','point_spotlight','targetname','alternate','origin','50 0 0'],
      ['classname','info_teleport_destination','targetname','exit','origin','100 0 0'],
    ].map(s6Block).join('\n'), volumes: [] }), JSON.stringify({
      teleports: [{ index: 2, targetname: 'exit', origin: [0,0,100], angles: [0,0,0] }],
      triggers: [{ index: 0, target: 'exit' }],
    }));
    const step = () => gp.update(0.02, raw);
    step();
    assert.equal(target, 'exit');
    gp.fireEntityInput('portal','SetRemoteDestination','alternate');
    step();
    assert.equal(target, '');
    gp.system.getEntity(1).keyValue('targetname','exit');
    gp.fireEntityInput('portal','SetRemoteDestination','exit');
    step();
    assert.equal(target, '');
    gp.system.getEntity(1).kill();
    step();
    assert.equal(target, 'exit');
    assert.equal(gp.resetCurrentStage(), true);
    step();
    assert.equal(target, 'exit');
  } finally { gp.dispose(); }
});

test('公转子孙围绕平移后的根轴扫过圆弧，局部行程只计算一次', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, onGround: true, alive: true };
  const poses = [], offsets = [];
  const phys = {
    move_brush_pose: (...args) => poses.push(args),
    set_brush_offset: (...args) => offsets.push(args),
  };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => phys });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname','func_brush','targetname','root'],
      ['classname','func_movelinear','targetname','arm','parentname','root','origin','500 0 0'],
      ['classname','func_brush','targetname','tip','parentname','arm','origin','900 0 0'],
    ].map(s6Block).join('\n'), volumes: [] }));
    const { host } = gp.system;
    host.setBrushOffset(0, [123, 40, -90]);
    host.setBrushOffset(1, [0, 0, 100]);
    poses.length = offsets.length = 0;
    host.setBrushRotation(0, [0, Math.PI/2, 0]);
    const path = poses.filter(a => a[0] === 2);
    assert.ok(path.length > 50);
    for (const [, , , , , , , dx, dy, dz] of path) {
      assert.ok(Math.abs(Math.hypot(dx - 123, 900 + dz + 90) - 1000) < 1e-5);
      assert.equal(dy, 40);
    }
    assert.equal(offsets.filter(a => a[0] === 2).length, 0);
    assert.deepEqual(gp.system.getEntity(2).origin.map(Math.round), [1123, 40, -90]);
  } finally { gp.dispose(); }
});

test('动态传送入口与落点同时克隆，移动、改名、删除后不再使用旧落点', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, alive: true };
  const calls = [];
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null,
    onEntityEvent: e => { if (e.kind === 'entity:teleport') calls.push(JSON.parse(e.detail)); } });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname','point_template','targetname','spawn','Template01','portal','Template02','exit'],
      ['classname','trigger_teleport','targetname','portal','target','exit','spawnflags','1','model','*1'],
      ['classname','info_target','targetname','exit','origin','30 50 80','angles','0 90 0'],
    ].map(s6Block).join('\n'), volumes: [{ index: 1, model: '*1', origin: [0,0,0],
      brushes: [{ mins: [-16,-16,-16], maxs: [16,16,16], planes: [] }] }] }));
    const step = () => gp.update(0.02, raw);
    gp.fireEntityInput('spawn','ForceSpawn');
    step();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].origin, [50,80,30]);
    const exit = gp.system.entList.findFirstByName('exit&0001');
    gp.system.host.setBrushOffset(exit.index, [5,10,15]);
    step();
    assert.deepEqual(calls.at(-1).origin, [55,90,45]);
    exit.keyValue('targetname','new_exit');
    step();
    assert.equal(calls.length, 2);
    gp.fireEntityInput('portal&0001','SetRemoteDestination','new_exit');
    step();
    assert.equal(calls.length, 3);
    exit.kill();
    step();
    assert.equal(calls.length, 3);
  } finally { gp.dispose(); }
});

test('动态传送克隆相对偏移、删除及重开不残留，短距触碰走物理冷却', async () => {
  const { RuntimeTeleport } = await loadTsBundle('src/ts-shared/gameplay/movement/runtime-teleport.ts', 'clone-touch-runtime');
  const raw = { posX: 2, posY: 1, posZ: 3, onGround: true, alive: true };
  const calls = [];
  const runtime = new RuntimeTeleport({
    getPlayerState: () => raw, teleport: () => assert.fail('legacy teleport'), log() {},
    applyTrigger: (pos, yaw, relative) => { calls.push([pos, yaw, relative]); return true; },
  });
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null,
    onEntityEvent: e => runtime.onEntityEvent(e) });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname','point_template','targetname','spawn','Template01','portal'],
      ['classname','trigger_teleport_relative','targetname','portal','teleportoffset','5 7 11','spawnflags','1','model','*1'],
    ].map(s6Block).join('\n'), volumes: [{ index: 1, model: '*1', origin: [0,0,0],
      brushes: [{ mins: [-16,-16,-16], maxs: [16,16,16], planes: [] }] }] }));
    const step = () => gp.update(0.02, raw);
    step();
    assert.equal(calls.length, 0);
    gp.fireEntityInput('spawn','ForceSpawn');
    step();
    assert.deepEqual(calls, [[[9,12,8], undefined, true]]);
    gp.fireEntityInput('portal&0001','Kill');
    step();
    assert.equal(calls.length, 1);
    assert.equal(gp.resetCurrentStage(), true);
    step();
    assert.equal(calls.length, 1);
    gp.fireEntityInput('spawn','ForceSpawn');
    step();
    assert.equal(calls.length, 2);
  } finally { gp.dispose(); }
});

test('旋转父体解绑后自转只叠加本地角增量', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname', 'func_brush', 'targetname', 'rotor'],
      ['classname', 'func_rotating', 'targetname', 'arm', 'parentname', 'rotor'],
      ['classname', 'env_entity_maker', 'parentname', 'arm', 'origin', '10 0 0'],
    ].map(s6Block).join('\n'), volumes: [] }));
    const { host } = gp.system;
    host.setBrushRotation(1, [0, Math.PI / 6, 0]);
    host.setBrushRotation(0, [0, Math.PI / 3, 0]);
    gp.fireEntityInput('arm', 'ClearParent');
    gp.update(0.02, raw);
    host.setBrushRotation(1, [0, 2 * Math.PI / 3, 0]);
    assert.deepEqual(gp.system.getEntity(2).origin.map(v => Math.round(v) || 0), [0, 0, -10]);
  } finally { gp.dispose(); }
});

test('旋转父体与移动门的行程先合成再传递给发射器，更新顺序不影响位置', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: [
      ['classname', 'func_brush', 'targetname', 'rotor', 'origin', '0 0 0'],
      ['classname', 'func_door', 'targetname', 'arm', 'parentname', 'rotor', 'origin', '10 0 0'],
      ['classname', 'env_entity_maker', 'parentname', 'arm', 'origin', '12 0 0'],
    ].map(s6Block).join('\n'), volumes: [] }));
    const { host } = gp.system;
    const position = () => gp.system.getEntity(2).origin.map(v => Math.round(v) || 0);
    host.setBrushRotation(0, [0, Math.PI / 2, 0]);
    host.setBrushOffset(1, [0, 0, 100]);
    assert.deepEqual(position(), [112, 0, 0]);
    host.setBrushRotation(0, [0, Math.PI, 0]);
    assert.deepEqual(position(), [0, 0, -112]);
    host.setBrushOffset(1, [0, 0, 50]);
    assert.deepEqual(position(), [0, 0, -62]);
  } finally { gp.dispose(); }
});
test('EntityGameplay: 零血或 trigger-only 破坏物不可被普通射击摧毁，AddHealth 后恢复受伤', () => {
  const entities = [
    ['classname', 'info_target', 'targetname', 'dummy'],
    ['classname', 'func_physbox', 'targetname', 'zero_box', 'model', '*1', 'origin', '0 0 0', 'health', '0'],
    ['classname', 'func_physbox', 'targetname', 'trigger_box', 'model', '*2', 'origin', '200 0 0', 'health', '100', 'spawnflags', '1'],
    ['classname', 'func_breakable', 'targetname', 'glass_box', 'model', '*3', 'origin', '400 0 0', 'health', '10'],
    ['classname', 'func_button', 'targetname', 'shoot_btn', 'model', '*4', 'origin', '600 0 0', 'spawnflags', '512'],
  ];
  const volumes = [
    { index: 1, origin: [0, 0, 0], brushes: [{ mins: [-10, -10, -10], maxs: [10, 10, 10], planes: [] }] },
    { index: 2, origin: [200, 0, 0], brushes: [{ mins: [190, -10, -10], maxs: [210, 10, 10], planes: [] }] },
    { index: 3, origin: [400, 0, 0], brushes: [{ mins: [390, -10, -10], maxs: [410, 10, 10], planes: [] }] },
    { index: 4, origin: [600, 0, 0], brushes: [{ mins: [590, -10, -10], maxs: [610, 10, 10], planes: [] }] },
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes }));
    const sys = gp.system;
    const zero = sys.getEntity(1);
    assert.equal(zero.getNumber('health', -1), 0);
    assert.equal(sys.pickDamageableFromView([0, 0, 60], [0, 0, -1], 100), null, '零血 physbox 是事件型实体，不能被普通射击选中');
    assert.equal(sys.damageFromView([0, 0, 60], [0, 0, -1], 25, 100), 0);
    assert.equal(zero.getBool('broken', false), false, '零血 physbox 不能被一枪打碎');
    assert.equal(sys.pickDamageableFromView([200, 0, 60], [0, 0, -1], 100), null, 'SF_BREAK_TRIGGER_ONLY 实体同样不可被普通射击选中');
    assert.equal(sys.pickDamageableFromView([400, 0, 60], [0, 0, -1], 100), sys.getEntity(3));
    assert.equal(sys.pickDamageableFromView([600, 0, 60], [0, 0, -1], 100), sys.getEntity(4));
    const lines = new DamageTargetLines(), scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
    camera.position.set(400, 0, 60);
    lines.enabled = true;
    lines.update(scene, camera, sys);
    assert.deepEqual(scene.children.map(o => o.name), ['damage-target-3', 'damage-target-4']);
    assert.equal(scene.children[0].material.color.getHex(), 0x36ff68);
    assert.equal(scene.children[1].material.color.getHex(), 0xff3895);

    sys.acceptInputOn('zero_box', 'AddHealth', Variant.fromFloat(100), null, null);
    assert.equal(zero.getNumber('health', 0), 100);
    assert.equal(sys.damageFromView([0, 0, 60], [0, 0, -1], 25, 100), 1, 'AddHealth 回到正血后可被普通射击命中');
    assert.equal(zero.getNumber('health', 0), 75);
    lines.update(scene, camera, sys);
    assert.equal(scene.children.length, 3);
    lines.enabled = false;
    lines.update(scene, camera, sys);
    assert.equal(scene.children.length, 0);
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: 冻结期玩家死亡也会进入回合结束倒计时', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const roundEvents = [];
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => null,
    onRoundStateChange: (state) => roundEvents.push(state),
  });
  try {
    gp.load(JSON.stringify({ entities_text: s6Block(['classname', 'info_target', 'targetname', 'dummy']), volumes: [] }));
    assert.equal(gp.roundState.phase, 'freeze');
    gp['onEntityEvent']({ kind: 'entity:damage', detail: '999/1', data: { amount: 999, damageType: 1 }, entityIndex: -1, classname: '', targetname: '', time: 0 });
    gp.update(0.01, raw);
    assert.equal(gp.playerAlive, false);
    assert.equal(gp.roundState.phase, 'ended', '冻结期死亡不能等整轮计时结束');
    assert.ok(gp.roundState.roundEndRemaining > 2.9 && gp.roundState.roundEndRemaining <= 3, '进入结束倒计时');
    assert.ok(roundEvents.some((state) => state.phase === 'ended'));
    for (let i = 0; i < 62; i++) gp.update(0.05, raw);
    assert.equal(gp.roundController.roundNumber, 2, '结束延时到期后进入下一回合');
    assert.equal(gp.playerHealth, 100);
    assert.equal(gp.playerAlive, true);
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: phys_thruster 的 FORCE 位按 force/angles 驱动依附 brush 并在关闭后阻尼滑停', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const offsets = [];
  const callbacks = [];
  const phys = {
    set_brush_offset(entity, x, y, z) { offsets.push([entity, x, y, z]); return 1; },
  };
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => phys,
    onBrushOffsetChange: (entity, offset) => callbacks.push([entity, [...offset]]),
  });
  try {
    const entities = [
      ['classname', 'func_physbox', 'targetname', 'drive_box_off'],
      ['classname', 'phys_thruster', 'targetname', 'drive_thruster_off', 'attach1', 'drive_box_off', 'force', '1000', 'angles', '0 0 0', 'spawnflags', '2'],
      ['classname', 'func_physbox', 'targetname', 'drive_box_on'],
      ['classname', 'phys_thruster', 'targetname', 'drive_thruster_on', 'attach1', 'drive_box_on', 'force', '1000', 'angles', '0 0 0', 'spawnflags', '3'],
    ];
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    const offBox = gp.system.entList.findFirstByName('drive_box_off');
    const onBox = gp.system.entList.findFirstByName('drive_box_on');
    assert.ok(offBox && onBox, '两个依附 brush 已装载');
    gp.update(0.1, raw);
    const idle = gp.brushOffsetOf(offBox.index);
    assert.ok(!idle || Math.abs(idle[2]) < 1e-9, 'spawnflags 0 的推进器初始不产生推力');
    const startOn = gp.brushOffsetOf(onBox.index);
    assert.ok(startOn && startOn[2] > 0 && Math.abs(startOn[0]) < 1e-9 && Math.abs(startOn[1]) < 1e-9, 'Start On 推进器在装配期发布的状态到首个更新帧仍生效，并沿本地 +Z 推出');
    gp.system.acceptInputOn('drive_thruster_off', 'Activate');
    gp.update(0.1, raw);
    const moved = gp.brushOffsetOf(offBox.index);
    assert.ok(moved && moved[2] > 0, 'Activate 后按 force/angles 推动 brush');
    gp.update(0.1, raw);
    const accelerated = gp.brushOffsetOf(offBox.index);
    assert.ok(accelerated[2] > moved[2], '持续激活时位移累积');
    assert.ok(Math.abs(accelerated[2] - moved[2]) > moved[2], '激活期间速度随积分增长（第二段位移大于首段）');
    assert.ok(offsets.some((o) => o[0] === offBox.index && Math.abs(o[3] - accelerated[2]) < 1e-9), '物理 set_brush_offset 与镜像同步');
    assert.deepEqual(callbacks[callbacks.length - 1], [offBox.index, accelerated], '宿主渲染回调同步最新位移');
    gp.system.acceptInputOn('drive_thruster_off', 'Deactivate');
    let last = accelerated[2];
    let lastDelta = 0;
    for (let i = 0; i < 80; i++) {
      gp.update(0.1, raw);
      const cur = gp.brushOffsetOf(offBox.index);
      lastDelta = cur[2] - last;
      last = cur[2];
      if (lastDelta < 1e-6) break;
    }
    assert.ok(lastDelta >= 0 && lastDelta < 1e-3, `Deactivate 后速度阻尼衰减到停止，末段位移 ${lastDelta}`);
    const settled = gp.brushOffsetOf(offBox.index);
    gp.update(0.1, raw);
    const afterSettled = gp.brushOffsetOf(offBox.index);
    assert.ok(afterSettled && settled && Math.abs(afterSettled[2] - settled[2]) < 1e-5, '滑停后不再漂移');
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: phys_thruster 的 TORQUE/LOCAL_ORIENTATION/IGNORE_POS 位控制 yaw 与局部方向', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const rotations = [];
  const thrusterStates = [];
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => null,
    onBrushRotationChange: (entity, angles) => rotations.push([entity, [...angles]]),
    onThrusterChange: (entity, state) => thrusterStates.push([entity, state]),
  });
  try {
    const entities = [
      ['classname', 'func_physbox', 'targetname', 'force_world'],
      ['classname', 'phys_thruster', 'targetname', 'force_world_t', 'attach1', 'force_world', 'force', '1000', 'angles', '0 0 0', 'spawnflags', '3'],
      ['classname', 'func_physbox', 'targetname', 'force_local', 'angles', '0 90 0'],
      ['classname', 'phys_thruster', 'targetname', 'force_local_t', 'attach1', 'force_local', 'force', '1000', 'angles', '0 0 0', 'spawnflags', '11'],
      ['classname', 'func_physbox', 'targetname', 'torque_pos'],
      ['classname', 'phys_thruster', 'targetname', 'torque_pos_t', 'attach1', 'torque_pos', 'origin', '48 0 0', 'force', '500', 'angles', '0 90 0', 'spawnflags', '29'],
      ['classname', 'func_physbox', 'targetname', 'torque_neg'],
      ['classname', 'phys_thruster', 'targetname', 'torque_neg_t', 'attach1', 'torque_neg', 'origin', '48 0 0', 'force', '500', 'angles', '0 270 0', 'spawnflags', '29'],
      ['classname', 'func_physbox', 'targetname', 'torque_ignored'],
      ['classname', 'phys_thruster', 'targetname', 'torque_ignored_t', 'attach1', 'torque_ignored', 'origin', '48 0 0', 'force', '500', 'angles', '0 90 0', 'spawnflags', '61'],
    ];
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    const byName = (name) => gp.system.entList.findFirstByName(name);
    const forceWorld = byName('force_world');
    const forceLocal = byName('force_local');
    const torquePos = byName('torque_pos');
    const torqueNeg = byName('torque_neg');
    const torqueIgnored = byName('torque_ignored');
    const torquePosThruster = byName('torque_pos_t');
    assert.ok(forceWorld && forceLocal && torquePos && torqueNeg && torqueIgnored && torquePosThruster);
    assert.equal(thrusterStates.find(([entity]) => entity === torquePosThruster.index)?.[1].flags, 29, '推力状态携带 Source spawnflags');

    gp.update(0.05, raw);
    const world = gp.brushOffsetOf(forceWorld.index);
    assert.ok(world && world[2] > 0 && Math.abs(world[0]) < 1e-9, 'FORCE 沿本地 +Z 推出');
    const local = gp.brushOffsetOf(forceLocal.index);
    assert.ok(local && local[0] > 0 && Math.abs(local[2]) < 1e-9, 'LOCAL_ORIENTATION 随目标 yaw=90° 转向项目 +X');

    const posAngle = gp.system.getEntity(torquePos.index).angles[1];
    const negAngle = gp.system.getEntity(torqueNeg.index).angles[1];
    assert.ok(posAngle > 0.1 && posAngle < 10, `正扭矩 yaw 增加（${posAngle}）`);
    assert.ok(negAngle > 350 && negAngle <= 360, `负扭矩 yaw 向 0° 回绕（${negAngle}）`);
    const posRotation = rotations.find(([entity]) => entity === torquePos.index);
    assert.ok(posRotation && posRotation[1][1] > 0, 'yaw 变化同步到渲染旋转回调');
    assert.ok(Math.abs((posRotation[1][1] * 180) / Math.PI - posAngle) < 1e-6, '渲染用的弧度与实体角度一致');
    assert.equal(gp.brushOffsetOf(torquePos.index), undefined, '纯 TORQUE 不产生线性位移');
    assert.equal(gp.brushOffsetOf(torqueIgnored.index), undefined, 'IGNORE_POS 屏蔽偏移扭矩');
    assert.ok(!rotations.some(([entity]) => entity === torqueIgnored.index), 'IGNORE_POS 不产生旋转回调');

    gp.update(0.05, raw);
    assert.ok(gp.system.getEntity(torquePos.index).angles[1] > posAngle, '正扭矩继续增加 yaw');
    assert.ok(gp.system.getEntity(torqueNeg.index).angles[1] < negAngle, '负扭矩继续向 0° 回绕');
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: phys_thruster 按 overridescript 的 damping/rotdamping 调整平移与转向阻尼', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => null,
  });
  try {
    const entities = [
      ['classname', 'func_physbox', 'targetname', 'plain_force'],
      ['classname', 'phys_thruster', 'targetname', 'plain_force_t', 'attach1', 'plain_force', 'force', '1000', 'angles', '0 0 0', 'spawnflags', '3'],
      ['classname', 'func_physbox', 'targetname', 'damped_force', 'overridescript', 'damping,5,rotdamping,5'],
      ['classname', 'phys_thruster', 'targetname', 'damped_force_t', 'attach1', 'damped_force', 'force', '1000', 'angles', '0 0 0', 'spawnflags', '3'],
      ['classname', 'func_physbox', 'targetname', 'plain_torque'],
      ['classname', 'phys_thruster', 'targetname', 'plain_torque_t', 'attach1', 'plain_torque', 'origin', '48 0 0', 'force', '500', 'angles', '0 90 0', 'spawnflags', '29'],
      ['classname', 'func_physbox', 'targetname', 'damped_torque', 'overridescript', ' damping, 5, rotdamping, 5 '],
      ['classname', 'phys_thruster', 'targetname', 'damped_torque_t', 'attach1', 'damped_torque', 'origin', '48 0 0', 'force', '500', 'angles', '0 90 0', 'spawnflags', '29'],
    ];
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    const byName = (name) => gp.system.entList.findFirstByName(name);
    const plainForce = byName('plain_force');
    const dampedForce = byName('damped_force');
    const plainTorque = byName('plain_torque');
    const dampedTorque = byName('damped_torque');
    assert.ok(plainForce && dampedForce && plainTorque && dampedTorque);

    gp.update(0.05, raw);
    const plainForce1 = gp.brushOffsetOf(plainForce.index)?.[2] ?? 0;
    const dampedForce1 = gp.brushOffsetOf(dampedForce.index)?.[2] ?? 0;
    const plainYaw1 = gp.system.getEntity(plainTorque.index).angles[1];
    const dampedYaw1 = gp.system.getEntity(dampedTorque.index).angles[1];
    assert.ok(plainForce1 > 0 && Math.abs(plainForce1 - dampedForce1) < 1e-9, '首帧从静止起步，线性阻尼尚未拉出差异');
    assert.ok(plainYaw1 > 0 && Math.abs(plainYaw1 - dampedYaw1) < 1e-9, '首帧从静止起步，旋转阻尼尚未拉出差异');

    gp.update(0.05, raw);
    const plainForce2 = gp.brushOffsetOf(plainForce.index)?.[2] ?? 0;
    const dampedForce2 = gp.brushOffsetOf(dampedForce.index)?.[2] ?? 0;
    const plainYaw2 = gp.system.getEntity(plainTorque.index).angles[1];
    const dampedYaw2 = gp.system.getEntity(dampedTorque.index).angles[1];
    assert.ok(dampedForce2 > dampedForce1 && dampedForce2 < plainForce2, 'damping=5 降低持续加速下的速度');
    assert.ok(dampedYaw2 > dampedYaw1 && dampedYaw2 < plainYaw2, 'rotdamping=5 降低持续转向下的角速度');
  } finally {
    gp.dispose();
  }
});


test('EntityGameplay: 注入 VScript 运行时装载并路由非玩家脚本，玩家速度/overlay 分支保留', () => {
  const entities = [
    ['classname', 'logic_timer', 'targetname', 'timer1', 'vscripts', 'boss_hp.nut'],
    ['classname', 'func_physbox', 'targetname', 'box1', 'vscripts', 'moving_npc.nut'],
    ['classname', 'info_target', 'targetname', 'dummy'],
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 1, velY: 2, velZ: 3, onGround: true, alive: true };
  const calls = { load: [], code: [], fn: [], term: [], reset: 0 };
  const events = { world: [], thruster: [], overlays: [], velocity: [] };
  const phys = {
    set_velocity(x, y, z) { events.velocity.push([x, y, z]); },
  };
  let gp = null;
  const runtime = {
    loadScript(index, source, options) { calls.load.push([index, source, options]); return { ok: true }; },
    runScriptCode(index, code, context) {
      calls.code.push([index, code, context]);
      if (code === 'SetHealth') gp.system.getPlayer().set('health', 55);
      return { ok: true };
    },
    callFunction(index, name, args, context) { calls.fn.push([index, name, args, context]); return { ok: true }; },
    terminateScope(index) { calls.term.push(index); return true; },
    hasScope() { return true; },
    reset() { calls.reset++; },
  };
  gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => phys,
    vscriptRuntime: runtime,
    onWorldTextChange: (entity, update) => events.world.push([entity, update]),
    onThrusterChange: (entity, state) => events.thruster.push([entity, state]),
    onScriptOverlayChange: (material) => events.overlays.push(material),
  });
  try {
    gp.load(JSON.stringify({
      entities_text: entities.map(s6Block).join('\n'),
      volumes: [],
      scripts: {
        'scripts/vscripts/boss_hp.nut': '// boss source',
        'scripts/vscripts/moving_npc.nut': '// npc source',
        'scripts/vscripts/precache.nut': '// precache source',
      },
    }));
    assert.equal(calls.reset, 1, '注入的运行时在 load 时 reset');
    assert.deepEqual(calls.load.map((c) => [c[0], c[1], c[2].filename]), [
      [0, '// boss source', 'boss_hp.nut'],
      [1, '// npc source', 'moving_npc.nut'],
    ], '按 vscripts 原始键在 pak scripts 中按 basename 解析并预载');
    assert.deepEqual(gp.scripts, {
      'scripts/vscripts/boss_hp.nut': '// boss source',
      'scripts/vscripts/moving_npc.nut': '// npc source',
      'scripts/vscripts/precache.nut': '// precache source',
    });

    const player = gp.system.getPlayer();
    const dummy = gp.system.getEntity(2);
    gp.system.acceptInputOn('timer1', 'RunScriptCode', Variant.fromString('SetHealth'), player, dummy);
    assert.deepEqual(calls.code[0], [0, 'SetHealth', { activatorIndex: -1, callerIndex: 2 }], 'RunScriptCode 携带实体下标与 activator/caller 上下文');
    gp.update(0.001, raw);
    assert.equal(gp.playerHealth, 55, '非玩家脚本经实体层事件路由到注入 runtime');

    gp.system.acceptInputOn('timer1', 'CallScriptFunction', Variant.fromString('OnHit'));
    assert.deepEqual(calls.fn[0], [0, 'OnHit', [], { activatorIndex: null, callerIndex: null }]);
    gp.system.acceptInputOn('box1', 'RunScriptFile', Variant.fromString('scripts/vscripts/moving_npc.nut'));
    assert.deepEqual(calls.load[calls.load.length - 1], [1, '// npc source', { filename: 'scripts/vscripts/moving_npc.nut' }]);
    gp.system.acceptInputOn('timer1', 'TerminateScriptScope');
    assert.deepEqual(calls.term, [0]);

    const textUpdate = { message: 'hello', textsize: 0.5, textSpacingX: 1, textSpacingY: 1, orientation: 0, font: 0, rainbow: false, color: '255 255 255' };
    gp.system.host.setWorldText?.(0, textUpdate);
    assert.deepEqual(events.world, [[0, textUpdate]], 'host.setWorldText 经 sink/attach 进入 onWorldTextChange');
    const thruster = { active: true, force: 120, angles: [0, 0, 0] };
    gp.system.host.setThruster?.(1, thruster);
    assert.deepEqual(events.thruster, [[1, thruster]], 'host.setThruster 经 sink/attach 进入 onThrusterChange');

    gp.system.host.evalScript?.('self.SetAbsVelocity(Vector(100, 0, 0))', {
      kind: 'code', entity: { targetname: 'player', classname: 'player', index: -1 }, activator: null, caller: null,
    });
    assert.equal(calls.code.length, 1, '玩家脚本不走非玩家 runtime');
    assert.equal(events.velocity.length, 1, '玩家速度脚本仍直接落到物理 set_velocity');
    gp.system.host.evalScript?.('self.SetScriptOverlayMaterial("core-overlay")', {
      kind: 'code', entity: { targetname: 'player', classname: 'player', index: -1 }, activator: null, caller: null,
    });
    assert.deepEqual(events.overlays, ['core-overlay']);

    const other = { ...calls, load: [], code: [], fn: [], term: [], reset: 0 };
    const runtime2 = { ...runtime, reset() { other.reset++; }, loadScript(...a) { other.load.push(a); return { ok: true }; } };
    gp.setVScriptRuntime(runtime2);
    assert.equal(other.reset, 1);
    assert.equal(other.load.length, 2, '替换 runtime 后重载脚本作用域');
    gp.setVScriptRuntime(null);
    gp.system.acceptInputOn('timer1', 'RunScriptCode', Variant.fromString('Noop'));
    assert.equal(other.code.length, 0, '无 runtime 时非玩家脚本安全忽略');
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: spawn 钩子在模板克隆出生时装载 VScript 作用域，后续出生输入不落入空 scope', () => {
  const entities = [
    ['classname', 'point_template', 'targetname', 'tmpl', 'Template01', 'spawn_npc'],
    ['classname', 'logic_relay', 'targetname', 'spawn_npc', 'vscripts', 'moving_npc.nut'],
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const calls = [];
  const results = [];
  const runtime = {
    loadScript(index, source, options) {
      calls.push(`load:${index}:${options.filename}:${source.length}`);
      return { ok: true, kind: 'loadScript', entityIndex: index, value: undefined, steps: 1, error: null, diagnostics: [] };
    },
    runScriptCode(index, code) {
      calls.push(`code:${index}:${code}`);
      return { ok: true, kind: 'runScriptCode', entityIndex: index, value: true, steps: 1, error: null, diagnostics: [] };
    },
    callFunction() { return { ok: true, kind: 'callFunction', entityIndex: null, value: undefined, steps: 0, error: null, diagnostics: [] }; },
    terminateScope(index) { calls.push(`release:${index}`); return true; },
    hasScope() { return true; },
    reset() {},
  };
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => null,
    vscriptRuntime: runtime,
    onVScriptResult: (result) => results.push(result),
  });
  try {
    gp.load(JSON.stringify({
      entities_text: entities.map(s6Block).join('\n'),
      volumes: [],
      scripts: { 'scripts/vscripts/moving_npc.nut': 'function Start() { return TICKRATE; }' },
    }));
    assert.ok(calls.some((c) => c.startsWith('load:1:moving_npc.nut:')), '装载时先建立现有成员的作用域');
    assert.equal(results.length, 1, '装载结果经 onVScriptResult 上报');
    assert.ok(calls.includes('release:1'));
    calls.length = 0;
    assert.equal(gp.system.acceptInputOn('tmpl', 'ForceSpawn'), 1);
    const clone = gp.system.entList.findFirstByName('spawn_npc&0001');
    assert.ok(clone && clone.index > 1, 'point_template 动态克隆出新下标实体');
    assert.deepEqual(calls, [`load:${clone.index}:moving_npc.nut:37`], '克隆体在 spawn 阶段即装载脚本，不是等到首次输入才创建空作用域');
    gp.system.acceptInputOn('spawn_npc&0001', 'RunScriptCode', Variant.fromString('SetThruster(true)'));
    assert.deepEqual(calls.slice(1), [`code:${clone.index}:SetThruster(true)`], '出生后的脚本输入落到刚装载的作用域');
    gp.update(0.02, raw);
    assert.equal(calls.filter((c) => c.startsWith('load:')).length, 1, '同一实体更新帧不重复执行顶层脚本');
    gp.system.acceptInputOn('spawn_npc&0001', 'Kill');
    gp.update(0.02, raw);
    assert.ok(calls.includes(`release:${clone.index}`));
  } finally {
    gp.dispose();
  }
});

test('VScript TraceLine ignore: 从被忽略实体内部出发时把起点推进到其包围盒外', async () => {
  const { advanceTraceStartIgnoringVolumes } = await loadTsBundle(
    'src/ts-shared/gameplay/vscript-entity-adapter.ts',
    'vscript-trace-ignore',
  );
  const volumes = [{ mins: [0, 0, 0], maxs: [10, 10, 10] }];
  const forward = advanceTraceStartIgnoringVolumes([5, 5, 5], [25, 5, 5], volumes);
  assert.ok(forward);
  assert.ok(Math.abs(forward.fraction - 0.2501) < 1e-9, '从中心到 x=25 的线上 x=10 处退出包围盒');
  assert.ok(forward.start[0] > 10 && forward.start[0] < 10.01, '推进后的起点在包围盒外');
  const backward = advanceTraceStartIgnoringVolumes([5, 5, 5], [-15, 5, 5], volumes);
  assert.ok(backward);
  assert.ok(backward.start[0] < 0 && backward.start[0] > -0.01, '反向穿过最近的面退出包围盒');
  assert.equal(advanceTraceStartIgnoringVolumes([15, 5, 5], [25, 5, 5], volumes), null, '起点不在忽略实体内部时保持原样');
  const contained = advanceTraceStartIgnoringVolumes([5, 5, 5], [7, 5, 5], volumes);
  assert.equal(contained?.fraction, 1, '终点仍在内部时整段都在忽略体内');
});

test('math_counter: SetValue 只更新值，OnGetValue 只由 GetValue 触发', () => {
  const entities = [
    ['classname', 'logic_relay', 'targetname', 'after_get'],
    ['classname', 'math_counter', 'targetname', 'counter', 'startvalue', '0', 'min', '0', 'max', '10',
      'OnGetValue', 'after_get,Toggle,,0,-1'],
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    const relay = gp.system.getEntity(0);
    assert.equal(relay.getBool('disabled', false), false);
    gp.system.acceptInputOn('counter', 'SetValue', Variant.fromFloat(2));
    assert.equal(gp.system.getEntity(1).output('OutValue').get(), 2);
    gp.update(0.01, raw);
    assert.equal(relay.getBool('disabled', false), false, 'SetValue 不得触发 OnGetValue');
    gp.system.acceptInputOn('counter', 'GetValue');
    gp.update(0.01, raw);
    assert.equal(relay.getBool('disabled', false), true, 'GetValue 才触发 OnGetValue');
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: 致命 trigger_hurt 的 Enable 结束回合并跨回合恢复 Level_Counter', () => {
  const entities = [
    ['classname', 'point_template', 'targetname', 'tmpl_counter', 'Template01', 'Level_Counter'],
    ['classname', 'math_counter', 'targetname', 'Level_Counter', 'startvalue', '1', 'min', '1', 'max', '4'],
    ['classname', 'trigger_hurt', 'targetname', 'hurt_small', 'damage', '5000', 'StartDisabled', '1'],
    ['classname', 'trigger_hurt', 'targetname', 'hurt_big', 'damage', '1000000', 'StartDisabled', '1'],
    ['classname', 'trigger_hurt', 'targetname', 'hurt_inside', 'damage', '1000000', 'StartDisabled', '1'],
  ];
  const volumes = [{
    index: 4,
    origin: [0, 0, 0],
    brushes: [{ mins: [-20, -20, -20], maxs: [20, 80, 20], planes: [] }],
  }];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes }));
    gp.system.acceptInputOn('tmpl_counter', 'ForceSpawn');
    gp.update(0.01, raw);
    const counter = gp.system.entList.findFirstByName('Level_Counter&0001');
    assert.ok(counter, '第一回合的关卡计数器由模板克隆');
    gp.system.acceptInputOn('Level_Counter&0001', 'SetValue', Variant.fromFloat(9));
    assert.equal(counter.output('OutValue').get(), 4, 'SetValue 按 max 夹取');
    assert.equal(counter.getBool('hitMax', false), true, '超过 max 时锁存 hitMax');

    gp.system.acceptInputOn('hurt_small', 'Enable');
    assert.equal(gp.roundState.phase, 'freeze', '非致命 hurt 陷阱不能结束回合');
    gp.system.acceptInputOn('hurt_inside', 'Enable');
    assert.equal(gp.roundState.phase, 'freeze', '玩家就在其中的致命 hurt 区域是伤害陷阱，不能提前结束回合');
    gp.system.acceptInputOn('hurt_big', 'Enable');
    assert.equal(gp.roundState.phase, 'ended', 'Enable 致命 trigger_hurt 视为清场并进入结束倒计时');
    assert.ok(gp.roundState.roundEndRemaining > 2.9 && gp.roundState.roundEndRemaining <= 3);
    for (let i = 0; i < 61; i++) gp.update(0.05, raw);
    assert.equal(gp.roundController.roundNumber, 2, '结束延时后进入下一回合');

    gp.system.acceptInputOn('tmpl_counter', 'ForceSpawn');
    const next = gp.system.entList.findFirstByName('Level_Counter&0001');
    assert.ok(next, '新回合的关卡计数器重新克隆');
    assert.equal(next.output('OutValue').get(), 4, 'spawn 后、activate 前同步恢复上一回合的关卡值而不是 startvalue=1');
    assert.equal(next.getBool('hitMax', false), true, 'hitMax 锁存状态同步跨回合保留');
    gp.system.acceptInputOn('tmpl_counter', 'ForceSpawn');
    const later = gp.system.entList.findFirstByName('Level_Counter&0002');
    assert.ok(later, '同回合随后仍可再克隆一个关卡计数器');
    assert.equal(later.output('OutValue').get(), 1, '旧回合快照只消费一次，后续克隆回到 startvalue');
  } finally {
    gp.dispose();
  }
});

test('EntityGameplay: Toggle 关闭的致命 trigger_hurt 再 Enable 也结束回合', () => {
  const entities = [
    ['classname', 'trigger_hurt', 'targetname', 'hurt_toggle', 'damage', '1000000'],
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => null });
  try {
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    assert.equal(gp.roundState.phase, 'freeze');
    gp.system.acceptInputOn('hurt_toggle', 'Toggle');
    gp.system.acceptInputOn('hurt_toggle', 'Enable');
    assert.equal(gp.roundState.phase, 'ended', 'Toggle 把已开启的 trigger 关了后再 Enable 仍须视为清场');
  } finally {
    gp.dispose();
  }
});

test('EntitySystem: 回合重开保留 func_brush 与 func_wall_toggle 的启停态', () => {
  const rec = createRecordingHost();
  const sys = new EntitySystem({ host: rec.host });
  try {
    const entities = [
      ['classname', 'info_target', 'targetname', 'dummy'],
      ['classname', 'func_wall_toggle', 'targetname', 'toggle_wall', 'spawnflags', '1', 'model', '*1'],
      ['classname', 'func_brush', 'targetname', 'plain_brush', 'StartDisabled', '1', 'model', '*2'],
    ];
    const payload = { entities_text: entities.map(s6Block).join('\n'), volumes: [] };
    sys.load(payload);
    assert.equal(sys.getEntity(1).getBool('brushOn', true), false, 'START_OFF 的 func_wall_toggle 出生关闭');
    sys.acceptInputOn('toggle_wall', 'Toggle');
    assert.equal(sys.getEntity(1).getBool('brushOn', true), true);
    sys.acceptInputOn('plain_brush', 'Enable');
    assert.equal(sys.getEntity(2).getBool('brushOn', true), true);

    sys.setLoadOptions({ loadType: 'transition', multiplayer: false, roundRestart: true });
    sys.load(payload);
    assert.equal(sys.getEntity(1).getBool('brushOn', false), true, 'func_wall_toggle 也按子类保留打开态');
    assert.equal(sys.getEntity(1).disabled, false);
    assert.equal(sys.getEntity(2).getBool('brushOn', false), true, 'func_brush 原有持久化不回归');
  } finally {
    sys.dispose();
  }
});

test('EntityGameplay: VScript 脚本解析优先完整路径，同名 basename 仅作回退', () => {
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true }),
    getPhys: () => null,
  });
  try {
    const scripts = { 'scripts/a/foo.nut': 'A', 'scripts/vscripts/foo.nut': 'B' };
    assert.equal(gp['resolveScriptSource']('scripts/vscripts/foo.nut', scripts), 'B');
    assert.equal(gp['resolveScriptSource']('foo.nut', scripts), 'A', '仅给 basename 时仍按第一个同名脚本回退');
  } finally {
    gp.dispose();
  }
});

test('EntitySystem: 可拾取武器共享 50ms 扫描，禁用或死亡时不拾取', () => {
  const entities = [
    ['classname', 'weapon_elite', 'targetname', 'wep', 'OnPlayerPickup', 'picked_relay,Toggle,,0,-1'],
    ['classname', 'logic_relay', 'targetname', 'picked_relay'],
  ];
  let raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const events = [];
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => null,
    onEntityEvent: (event) => events.push(event),
  });
  try {
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }));
    const weapon = gp.system.getEntity(0);
    const relay = gp.system.getEntity(1);
    assert.equal(weapon.thinkFn, null, '武器不再各自挂 50ms think');
    gp.update(0.02, raw);
    assert.equal(relay.getBool('disabled', false), false, '未到轮询间隔不拾取');
    gp.update(0.05, raw);
    assert.equal(weapon.getBool('picked', false), true, '进入半径后由玩家锚点的共享扫描拾取');
    assert.equal(relay.getBool('disabled', false), true, 'OnPlayerPickup 输出触发');
    const picked = events.filter((event) => event.kind === 'weapon:picked');
    assert.equal(picked.length, 1, '拾取只上报一次事件');
    assert.equal(picked[0].classname, 'weapon_elite');
    assert.equal(picked[0].entityIndex, weapon.index);

    weapon.set('picked', false);
    relay.set('disabled', false);
    weapon.disabled = true;
    raw = { ...raw, posX: 0 };
    gp.update(0.1, raw);
    assert.equal(weapon.getBool('picked', false), false, '禁用的武器不被拾取');
    weapon.disabled = false;
    raw = { ...raw, alive: false };
    gp.update(0.1, raw);
    assert.equal(weapon.getBool('picked', false), false, '死亡玩家不拾取武器');
    raw = { ...raw, alive: true };
    gp.update(0.1, raw);
    assert.equal(weapon.getBool('picked', false), true, '恢复可用的玩家由仍在运行的共享扫描拾取');

    // 验证玩家主 thinkFn 与武器拾取的命名 contextThink 互不覆盖
    weapon.set('picked', false);
    const playerEnt = gp.system.getPlayer();
    let playerThinkCount = 0;
    playerEnt.setThink(() => { playerThinkCount += 1; }, 0.02);
    gp.update(0.06, raw);
    assert.equal(playerThinkCount, 1, '玩家主 thinkFn 不被武器拾取轮询覆盖');
    assert.equal(weapon.getBool('picked', false), true, '武器拾取轮询也不被玩家主 thinkFn 覆盖');
  } finally {
    gp.dispose();
  }
});

test('枪械核心: 只装备 weapon_elite，受射速限制，打空后自动补弹', async () => {
  const { WeaponAmmoState, WEAPON_ELITE } = await loadTsBundle(
    'src/ts-shared/gameplay/weapons/weapon-state.ts',
    'core-weapon-state',
  );
  const state = new WeaponAmmoState();
  assert.equal(state.equip('weapon_deagle'), false, '未臆造本图不存在枪械的数值');
  assert.equal(state.isEquipped, false);
  assert.equal(state.consumeShot(), false);
  assert.equal(state.reload(), false, '未装备时不能主动换弹');

  assert.equal(state.equip(WEAPON_ELITE.classname), true);
  assert.equal(state.reload(), false, '满弹时不能主动换弹');
  assert.equal(state.magazine, WEAPON_ELITE.magazineSize);
  assert.equal(state.canFire(), true);
  assert.equal(state.consumeShot(), true);
  assert.equal(state.magazine, WEAPON_ELITE.magazineSize - 1);
  assert.equal(state.consumeShot(), false, '射速冷却内不能再开火');
  assert.equal(state.canFire(), false);
  state.update(WEAPON_ELITE.fireInterval);
  assert.equal(state.consumeShot(), true);

  for (let i = 0; i < WEAPON_ELITE.magazineSize - 2; i += 1) {
    state.update(1);
    assert.equal(state.consumeShot(), true);
  }
  assert.equal(state.magazine, 0);
  assert.equal(state.reloading, true);
  assert.equal(state.consumeShot(), false, '自动换弹期间不能开火');
  state.update(WEAPON_ELITE.reloadTime - 0.01);
  assert.equal(state.reloading, true);
  state.update(0.02);
  assert.equal(state.reloading, false);
  assert.equal(state.magazine, WEAPON_ELITE.magazineSize);

  state.update(1);
  assert.equal(state.consumeShot(), true);
  state.update(Number.NaN);
  state.update(Number.POSITIVE_INFINITY);
  state.update(-1);
  assert.equal(state.magazine, WEAPON_ELITE.magazineSize - 1, '非正或非有限 dt 不改状态');
  assert.equal(state.reload(), true, '未满弹时支持主动换弹');
  assert.equal(state.reloading, true);
  assert.equal(state.reload(), false, '换弹中重复调用不重置计时');
  state.update(WEAPON_ELITE.reloadTime);
  assert.equal(state.reloading, false);
  assert.equal(state.magazine, WEAPON_ELITE.magazineSize, '主动换弹完成后补满弹匣');

  const { WeaponController } = await loadTsBundle(
    'src/ts-shared/app/weapon-controller.ts',
    'core-weapon-controller-state',
  );
  const controller = new WeaponController({
    host: {
      attack: () => ({ fired: true, hit: 0 }),
      viewRay: () => null,
      raycastView: () => null,
      setFrameOverlay() {},
      log() {},
    },
  });
  assert.equal(controller.statusText(), '', '未载入地图不报告状态');
  assert.equal(controller.canUsePrimaryAttack(), false, '未载入地图不接管主攻击');
  controller.onMapLoad();
  assert.match(controller.statusText(), /未装备枪械/);
  controller.onEntityEvent({
    kind: 'weapon:picked',
    entityIndex: 0,
    classname: 'weapon_elite',
    targetname: 'item_dual01',
    time: 0,
  });
  assert.match(controller.statusText(), /双持贝瑞塔/);
  controller.onEntityEvent({
    kind: 'weapon:picked',
    entityIndex: 1,
    classname: 'weapon_deagle',
    targetname: 'other',
    time: 0,
  });
  assert.match(controller.statusText(), /双持贝瑞塔/, '只装备本图实际存在的武器');
  assert.equal(controller.canUsePrimaryAttack(), true);
  controller.dispose();
});

function createWeaponPluginDom() {
  const winListeners = new Map();
  const docListeners = new Map();
  const byId = new Map();
  let rafSeq = 1;
  const raf = new Map();

  const addListener = (store, type, fn) => {
    if (!store.has(type)) store.set(type, new Set());
    store.get(type).add(fn);
  };
  const removeListener = (store, type, fn) => {
    store.get(type)?.delete(fn);
  };
  const dispatch = (store, type, event) => {
    for (const fn of [...(store.get(type) ?? [])]) fn(event);
  };
  const makeClassList = () => {
    const names = new Set();
    return {
      add(...next) { for (const name of next) names.add(name); },
      remove(...next) { for (const name of next) names.delete(name); },
      contains(name) { return names.has(name); },
    };
  };
  const makeElement = () => {
    let ownText = '';
    const element = {
      id: '',
      className: '',
      get textContent() {
        if (element.children.length > 0) {
          return element.children.map((c) => c.textContent).join('');
        }
        return ownText;
      },
      set textContent(value) {
        element.children.length = 0;
        ownText = String(value ?? '');
      },
      style: {},
      children: [],
      parent: null,
      classList: makeClassList(),
      offsetWidth: 1,
      setAttribute() {},
      appendChild(child) {
        element.children.push(child);
        child.parent = element;
        if (child.id) byId.set(child.id, child);
        return child;
      },
      remove() {
        if (element.parent) {
          const at = element.parent.children.indexOf(element);
          if (at >= 0) element.parent.children.splice(at, 1);
          element.parent = null;
        }
        if (element.id && byId.get(element.id) === element) byId.delete(element.id);
      },
    };
    return element;
  };

  const head = makeElement();
  const body = makeElement();
  const crosshair = makeElement();
  crosshair.id = 'crosshair';
  body.appendChild(crosshair);
  const document = {
    pointerLockElement: null,
    head,
    body,
    createElement: () => makeElement(),
    getElementById: (id) => byId.get(id) ?? null,
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(docListeners, type, fn),
  };
  const window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => addListener(winListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(winListeners, type, fn),
  };
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
  };
  globalThis.document = document;
  globalThis.window = window;
  globalThis.requestAnimationFrame = (fn) => {
    const id = rafSeq;
    rafSeq += 1;
    raf.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { raf.delete(id); };
  return {
    document,
    window,
    crosshair,
    dispatchWindow: (type, event) => dispatch(winListeners, type, event),
    dispatchDocument: (type, event) => dispatch(docListeners, type, event),
    advanceFrame(now) {
      const callbacks = [...raf.values()];
      raf.clear();
      for (const fn of callbacks) fn(now);
    },
    listenerCount() {
      let count = 0;
      for (const set of winListeners.values()) count += set.size;
      for (const set of docListeners.values()) count += set.size;
      return count;
    },
    pendingFrames: () => raf.size,
    restore() {
      if (prev.document === undefined) delete globalThis.document;
      else globalThis.document = prev.document;
      if (prev.window === undefined) delete globalThis.window;
      else globalThis.window = prev.window;
      if (prev.raf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prev.raf;
      if (prev.caf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = prev.caf;
    },
  };
}

test('枪械核心: 固定步连射不依赖绘制频率，短按、失焦和回合清理', async () => {
  const { WeaponSimulation } = await loadTsBundle('src/ts-shared/gameplay/weapons/weapon-simulation.ts', 'weapon-simulation');
  const run = (hz) => {
    const shots = [];
    let tick = 0;
    const sim = new WeaponSimulation((damage, reach) => {
      shots.push([tick, damage, reach]);
      return { fired: true, hit: 1 };
    });
    sim.inventory.pickup('weapon_elite');
    sim.state.equip('weapon_elite');
    for (let frame = 1; frame <= hz; frame++) {
      while (tick < Math.floor(1000 * frame / hz)) {
        if (tick === 0) { sim.trigger(true); sim.trigger(false); }
        if (tick === 200) sim.trigger(true);
        if (tick === 500) sim.cancelInput();
        sim.step(0.001, true);
        tick++;
      }
    }
    assert.equal(sim.state.magazine, 26);
    assert.equal(sim.requestReload(), true);
    assert.equal(sim.state.reloading, false);
    sim.step(0.001, true);
    assert.equal(sim.state.reloading, true);
    sim.step(10, true);
    assert.equal(sim.state.magazine, 30);
    sim.trigger(true);
    sim.transition('next-round', true);
    sim.step(0.001, true);
    assert.equal(shots.length, 4);
    return shots;
  };
  assert.deepEqual(run(30), run(144));
});

test('枪械核心: 未装备不接管主攻击，B 测试枪，fired 门控扣弹与 DOM 反馈', async () => {
  const { WeaponController } = await loadTsBundle(
    'src/ts-shared/app/weapon-controller.ts',
    'core-weapon-controller-dom',
  );
  const { WeaponVisuals } = await loadTsBundle(
    'src/renderer-shared/weapon/weapon-visuals.ts',
    'core-weapon-visuals',
  );
  const dom = createWeaponPluginDom();
  const calls = [];
  let nextResult = { fired: true, hit: 0 };
  let throwNext = false;
  let overlay = null;
  let overlayClears = 0;
  let renderedScene = null;
  let renderCalls = 0;
  const renderer = {
    getSize(target) {
      target.x = 1280;
      target.y = 720;
      return target;
    },
    render(scene) {
      renderCalls += 1;
      renderedScene = scene;
    },
  };
  const countMeshes = (scene) => {
    let count = 0;
    scene?.traverse((object) => {
      if (object.isMesh) count += 1;
    });
    return count;
  };
  const host = {
    log() {},
    viewRay: () => null,
    raycastView: () => null,
    setFrameOverlay(callback) {
      overlay = callback;
      if (!callback) overlayClears += 1;
    },
    attack(damage, reach) {
      calls.push([damage, reach]);
      if (throwNext) {
        throwNext = false;
        throw new Error('offline');
      }
      return nextResult;
    },
  };
  const controller = new WeaponController({ host, visuals: new WeaponVisuals(), debugGrant: true });
  const mouseDown = (button = 0) => {
    const event = { button, prevented: false, preventDefault() { this.prevented = true; } };
    const before = calls.length;
    dom.dispatchWindow('mousedown', event);
    assert.equal(calls.length, before, '输入回调只入队');
    controller.step(0.001);
    return event;
  };
  try {
    controller.onMapLoad();
    controller.step(0);
    const hud = dom.document.getElementById('weapons-hud');
    assert.ok(hud, '地图载入后立即创建武器 HUD');
    assert.equal(hud.style.display, 'none');
    assert.equal(controller.canUsePrimaryAttack(), false);

    const idle = mouseDown();
    assert.equal(idle.prevented, false, '未装备时把左键还给默认攻击');
    assert.equal(calls.length, 0, '未装备时不调用枪械攻击');
    dom.dispatchWindow('keydown', { code: 'KeyB', repeat: false, target: null });
    assert.equal(controller.canUsePrimaryAttack(), true);
    assert.equal(hud.style.display, 'block');
    assert.match(hud.textContent, /双持贝瑞塔.*30 \/ 30/);
    assert.equal(typeof overlay, 'function', '装备后注册 debug 第一人称 3D 叠加层');
    overlay(renderer);
    assert.equal(renderCalls, 1, '叠加层通过自省接口绘制');
    assert.ok(countMeshes(renderedScene) >= 20, '3D 叠加层包含双枪几何');
    const idleMeshes = countMeshes(renderedScene);

    const lockedDown = mouseDown();
    assert.equal(lockedDown.prevented, false, '未锁定时不拦截鼠标');
    assert.equal(calls.length, 0);
    dom.document.pointerLockElement = {};

    nextResult = { fired: false, hit: 0 };
    const missReady = mouseDown();
    assert.equal(missReady.prevented, true, '已装备由核心控制器接管左键');
    assert.equal(calls.length, 1);
    assert.match(hud.textContent, /30 \/ 30/, '宿主未确认发射不扣弹');
    assert.equal(dom.crosshair.classList.contains('firing'), false);
    dom.dispatchWindow('mouseup', { button: 0 });

    nextResult = { fired: true, hit: 0 };
    mouseDown();
    assert.deepEqual(calls.at(-1), [24, 4096]);
    assert.match(hud.textContent, /29 \/ 30/);
    assert.equal(dom.crosshair.classList.contains('firing'), true);
    assert.equal(dom.crosshair.classList.contains('hit'), false);
    assert.equal(dom.document.getElementById('enhance-weapons-fx'), null, '不创建 DOM 假枪口层');
    overlay(renderer);
    assert.equal(renderCalls, 2);
    assert.ok(countMeshes(renderedScene) > idleMeshes, '有效开火生成三维曳光效果');
    dom.dispatchWindow('mouseup', { button: 0 });

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(dom.crosshair.classList.contains('firing'), false, '准星亮斑会自动清理');
    controller.step(0.12);
    nextResult = { fired: true, hit: 1 };
    mouseDown();
    assert.match(hud.textContent, /28 \/ 30/);
    assert.equal(dom.crosshair.classList.contains('hit'), true, '命中叠加 hit 反馈');
    overlay(renderer);
    assert.ok(countMeshes(renderedScene) > idleMeshes + 1, '命中额外生成三维火花');
    dom.dispatchWindow('mouseup', { button: 0 });

    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.step(0.14);
    nextResult = { fired: false, hit: 0 };
    mouseDown();
    assert.match(hud.textContent, /28 \/ 30/, '死亡/未就绪返回未发射时不扣弹');
    assert.equal(dom.crosshair.classList.contains('firing'), false);
    dom.dispatchWindow('mouseup', { button: 0 });

    controller.step(0.14);
    throwNext = true;
    mouseDown();
    assert.match(hud.textContent, /28 \/ 30/, '攻击抛异常不扣弹');
    assert.equal(dom.crosshair.classList.contains('firing'), false);
    dom.dispatchWindow('mouseup', { button: 0 });

    controller.step(0.14);
    nextResult = { fired: true, hit: 0 };
    mouseDown();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.step(0.01);
    controller.step(0.13);
    dom.dispatchWindow('mouseup', { button: 0 });
    assert.match(hud.textContent, /26 \/ 30/, '按住期间下一帧间隔后再次开火');

    assert.equal(controller.reloadWeapon(), true);
    controller.step(0.25);
    assert.match(hud.textContent, /换弹中/);
    controller.onMapLoad();
    assert.equal(controller.canUsePrimaryAttack(), false, '换图后收起测试枪');
    assert.equal(hud.style.display, 'none');
    assert.equal(overlay, null, '换图卸载上一场景的 3D 叠加');
    assert.equal(overlayClears, 1);
    dom.dispatchWindow('keydown', { code: 'KeyB', repeat: false, target: null });
    assert.equal(typeof overlay, 'function', '换图后重新领枪再次注册 3D 叠加');
    assert.equal(controller.unequipWeapon(), true);
    assert.equal(hud.style.display, 'none');
    controller.grantDebugWeapon();
    controller.dispose();
    assert.equal(overlay, null, '控制器卸载注销 3D 叠加');
    assert.equal(dom.document.getElementById('weapons-hud'), null, '卸载后移除 HUD');
    assert.equal(dom.listenerCount(), 0, '卸载后清空全部输入监听');
    assert.equal(dom.pendingFrames(), 0, '卸载后取消 rAF');
  } finally {
    controller.dispose();
    dom.restore();
  }
});

test('枪械核心: 视觉射线异常不打断扣弹', async () => {
  const { WeaponController } = await loadTsBundle(
    'src/ts-shared/app/weapon-controller.ts',
    'core-weapon-controller-visual-error',
  );
  const dom = createWeaponPluginDom();
  const logs = [];
  let controller = null;
  try {
    controller = new WeaponController({
      debugGrant: true,
      visuals: {
        setActive() {},
        reset() {},
        fire() {},
        render() {},
        dispose() {},
      },
      host: {
        log(message) { logs.push(String(message)); },
        viewRay() { throw new Error('view offline'); },
        raycastView: () => null,
        setFrameOverlay() {},
        attack: () => ({ fired: true, hit: 0 }),
      },
    });
    controller.onMapLoad();
    dom.dispatchWindow('keydown', { code: 'KeyB', repeat: false, target: null });
    dom.document.pointerLockElement = {};
    dom.dispatchWindow('mousedown', {
      button: 0,
      prevented: false,
      preventDefault() { this.prevented = true; },
    });
    controller.step(0.001);
    assert.match(dom.document.getElementById('weapons-hud').textContent, /29 \/ 30/);
    assert.ok(logs.some((message) => message.includes('枪械视觉反馈异常')));
    dom.dispatchWindow('mouseup', { button: 0 });
  } finally {
    controller?.dispose();
    dom.restore();
  }
});

test('VScript 实体适配层: 拒绝 NaN/Infinity 写回实体坐标、角度与速度', () => {
  const entities = [
    ['classname', 'func_physbox', 'targetname', 'guard_box', 'model', '*1', 'vscripts', 'guard.nut',
      'origin', '16 32 64', 'angles', '10 20 30', 'velocity', '1 2 3'],
  ];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const traceCalls = [];
  const fakeWorld = { debug_line_trace: (...args) => { traceCalls.push(args); return [0.5, 0, 0, 0]; } };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => fakeWorld });
  try {
    gp.load(JSON.stringify({
      entities_text: entities.map(s6Block).join('\n'),
      volumes: [],
      scripts: {
        'scripts/vscripts/guard.nut':
          'function poison() { local bad = Vector(0 / 0, 1 / 0, -1 / 0); self.SetOrigin(bad); self.SetAngles(bad); self.SetAbsVelocity(bad); TraceLine(bad, Vector(1, 2, 3), null); }',
      },
    }));
    const box = gp.system.getEntity(0);
    const beforeOrigin = [...box.origin];
    const beforeAngles = [...box.angles];
    const beforeVelocity = box.getRaw('velocity');
    const result = gp['vscriptRuntime'].runScriptCode(0, 'poison()');
    assert.equal(result.ok, true, '脚本本身正常结束，非有限值在宿主边界被忽略');
    assert.deepEqual(box.origin, beforeOrigin, 'SetOrigin 不接受 NaN/Infinity');
    assert.deepEqual(box.angles, beforeAngles, 'SetAngles 不接受 NaN/Infinity');
    assert.equal(box.getRaw('velocity'), beforeVelocity, 'SetAbsVelocity 不接受 NaN/Infinity');
    assert.equal(traceCalls.length, 0, 'TraceLine 不接受 NaN/Infinity 起终点');
    gp['vscriptRuntime'].runScriptCode(0, 'TraceLine(Vector(1, 2, 3), Vector(4, 5, 6), null)');
    assert.equal(traceCalls.length, 1, '有限起终点的 TraceLine 仍调用物理');
  } finally {
    gp.dispose();
  }
});

test('filter_multi: 自引用过滤器不会无限递归，按失败判定', () => {
  const { sys } = w15LoadSystem([
    ['classname', 'filter_multi', 'targetname', 'f_self', 'FilterType', '1', 'Filter01', 'f_self',
      'OnPass', 'pass,Toggle,,0,-1', 'OnFail', 'fail,Toggle,,0,-1'],
    ['classname', 'info_target', 'targetname', 'tester'],
    ['classname', 'logic_relay', 'targetname', 'pass'],
    ['classname', 'logic_relay', 'targetname', 'fail'],
  ], []);
  try {
    const tested = sys.getEntity(1);
    const passed = sys.getEntity(2);
    const failed = sys.getEntity(3);
    const filter = sys.getEntity(0);
    filter.acceptInput('TestActivator', tested, tested, Variant.void(), 0);
    sys.serviceEventsNow();
    assert.equal(passed.getBool('disabled', false), false, '递归保护触发时 OR 不得产生虚假通过');
    assert.equal(failed.getBool('disabled', false), true, '自引用 filter_multi 按 OnFail 输出');
  } finally {
    sys.dispose();
  }
});

test('template anchors: 同名并发和重命名的采光点与光束端点优先绑定本批次', () => {
  const { sys } = w15LoadSystem([['classname', 'info_target', 'targetname', 'probe']]);
  const spec = (classname, props, suffix) => ({
    classname, srcIndex: 0, origin: [10, 20, 30], delta: [1, 2, 3], volumes: [],
    props: Object.entries({ classname, ...props }).map(([key, value]) => ({ key, value })),
    memberNames: new Set(['probe']), suffix, hasVisualOrPhys: false,
  });
  try {
    for (const suffix of ['', '', '&0002']) {
      const [model, beam, probe] = sys.spawnClonedEntities([
        spec('prop_dynamic', { lightingorigin: 'PROBE' }, suffix),
        spec('env_beam', { LightningStart: 'Probe', LightningEnd: 'other' }, suffix),
        spec('info_target', { targetname: 'probe' }, suffix),
      ]);
      assert.equal(model.get('instance:lightingorigin'), probe.index);
      assert.equal(beam.get('instance:lightningstart'), probe.index);
      assert.equal(beam.get('instance:lightningend'), undefined);
    }
  } finally { sys.dispose(); }
});

test('spotlight: 开关、克隆、复合旋转和回合复原同步光柱与光斑', async () => {
  const { buildSpotBeams, collectBeamSpotlightsFromBlocks } = await loadTsBundle(
    'src/renderer-shared/scene/spot-beams.ts', 'spotlight-rig');
  const blocks = [
    { classname: 'beam_spotlight', origin: '10 20 30', angles: '0 90 0', spawnflags: '0' },
    { classname: 'point_spotlight', origin: '11 21 31', angles: '0 0 0', spawnflags: '3' },
  ];
  const data = collectBeamSpotlightsFromBlocks(blocks.map(b => ({ ...b, classname: 'beam_spotlight' })));
  const group = buildSpotBeams(data);
  const rig = group.userData.rig;
  rig.attachEntityHierarchy(blocks);
  const ids = () => group.userData.spots.map(s => s.entityIndex);
  const { sys } = w15LoadSystem(blocks.map(b => Object.entries(b).flat()), [], host => {
    host.setBeamVisible = (id, on) => rig.setEntityVisible(id, on);
  });
  const fire = (id, input) => sys.getEntity(id).acceptInput(input, null, null, Variant.void(), 0);
  try {
    assert.deepEqual(ids(), [1]);
    fire(0, 'LightOn');
    assert.deepEqual(ids(), [0, 1]);
    assert.equal(group.userData.dlights.length, 2);
    assert.ok(data[0].intensity > 0);
    fire(0, 'Toggle');
    fire(1, 'LightOff');
    assert.deepEqual(ids(), []);
    assert.equal(group.userData.dlights.length, 0);
    assert.ok(rig.cloneEntity(0, 9, [1, 2, 3], [0, Math.PI / 2, 0]));
    rig.setEntityVisible(9, true);
    const clone = group.userData.spots[0];
    assert.deepEqual(clone.position, [21, 32, 13]);
    assert.ok(Math.abs(clone.direction[2] + 1) < 1e-6);
    rig.setEntityRotation(9, [0, Math.PI, 0]);
    rig.setEntityOffset(9, [4, 7, 8]);
    assert.deepEqual(clone.position, [25, 39, 21]);
    assert.ok(Math.abs(clone.direction[0] + 1) < 1e-6);
    assert.equal(group.userData.dlights[0].position[0], 25 - clone.beamLength);
    assert.deepEqual(group.children.at(-1).position.toArray(), clone.position);
    assert.deepEqual(data[0].position, [20, 30, 10]);
    assert.ok(rig.cloneEntity(1, 10, [5, 1, 0]));
    assert.deepEqual(ids(), [9, 10]);
    assert.ok(rig.removeEntity(9));
    assert.deepEqual(ids(), [10]);
    assert.equal(group.userData.dlights.length, 0);
    rig.resetRound();
    assert.deepEqual(ids(), [1]);
    assert.equal(group.children.length, 4);
    assert.equal(rig.isEntityVisible(10), null);
  } finally { sys.dispose(); }
});

test('env_laser: 初始熄灭项保留，TurnOn/TurnOff/Toggle 经共享 beam 通道切换 LaserBeams 显隐', async () => {
  const { SceneExtrasManager } = await loadTsBundle(
    'src/renderer-shared/scene/scene-extras.ts',
    'scene-extras-laser-toggle-unit',
  );
  const blocks = [
    [['classname', 'info_target'], ['targetname', 'laser_end'], ['origin', '100 200 300']],
    [['classname', 'env_laser'], ['spawnflags', '1'], ['origin', '0 10 20'], ['LaserTarget', 'laser_end']],
    [['classname', 'env_laser'], ['spawnflags', '0'], ['origin', '0 20 30'], ['LaserTarget', 'laser_end']],
    [['classname', 'env_laser'], ['spawnflags', '2'], ['origin', '0 30 40'], ['LaserTarget', 'laser_end']],
  ];
  const entityText = JSON.stringify({ entities_text: s7EntityText(blocks) });
  assert.equal(collectLaserBeams(entityText).length, 1, '默认仅收集初始点亮的束');
  const all = collectLaserBeams(entityText, true);
  assert.equal(all.length, 3, 'includeInactive 保留 TurnOn 后才可见的束');
  assert.deepEqual(all.map((beam) => [beam.entityIndex, beam.startOn]), [[1, true], [2, false], [3, false]]);

  const inst = Object.create(LaserBeams.prototype);
  inst.beams = all;
  inst.visibleByEntity = new Map(all.map((beam) => [beam.entityIndex, beam.startOn]));
  inst._lastKeyValid = true;
  const manager = new SceneExtrasManager();
  manager.laserBeams = inst;
  assert.equal(manager.setBeamVisible(2, true), true, 'SceneExtrasManager 回退到 LaserBeams');
  assert.equal(inst.isEntityVisible(2), true);
  assert.equal(inst._lastKeyValid, false, '切换可见性必须使静态帧缓存失效');
  assert.equal(manager.setBeamVisible(999, true), false, '未知实体不得被误记为可见');
  assert.equal(inst.isEntityVisible(999), null);
  manager.resetRoundState();
  assert.equal(inst.isEntityVisible(2), false);

  const calls = [];
  const { sys } = w15LoadSystem(
    [
      ['classname', 'env_laser', 'spawnflags', '0'],
      ['classname', 'env_laser', 'spawnflags', '1'],
    ],
    [],
    (host) => {
      host.setBeamVisible = (entityIndex, visible) => calls.push([entityIndex, visible]);
    },
  );
  try {
    const hidden = sys.getEntity(0);
    const lit = sys.getEntity(1);
    hidden.acceptInput('TurnOn', null, null, Variant.void(), 0);
    hidden.acceptInput('TurnOff', null, null, Variant.void(), 0);
    lit.acceptInput('Toggle', null, null, Variant.void(), 0);
    assert.deepEqual(calls, [[0, true], [0, false], [1, false]], 'env_laser 复用 env_beam 的显隐回调语义');
  } finally {
    sys.dispose();
  }
});

test('RoundController: 回合结束提示只在刚进入 ended 时产生', () => {
  const round = new CoreRoundController();
  assert.equal(roundEndNotice(null, round.state), null, '非结束阶段不提示');
  const ended = { ...round.state, phase: 'ended', roundEndRemaining: 2.01 };
  assert.equal(roundEndNotice('active', ended), '*** 回合结束 *** 3 秒后开始下一回合');
  assert.equal(roundEndNotice('ended', ended), null, '同一结束阶段不重复提示');
});

test('EntitySystem: Kill 静态 brush 同时关闭碰撞与显示，trigger 不受影响', () => {
  const rec = createRecordingHost();
  const sys = new EntitySystem({ host: rec.host });
  try {
    const entities = [
      ['classname', 'func_wall_toggle', 'targetname', 'air_wall', 'model', '*1'],
      ['classname', 'trigger_multiple', 'targetname', 'touch_trigger', 'model', '*2'],
    ];
    sys.load({
      entities_text: entities.map(s6Block).join('\n'),
      volumes: [
        { index: 0, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-10, -10, -10], maxs: [10, 10, 10], planes: [] }] },
        { index: 1, model: '*2', origin: [0, 0, 0], brushes: [{ mins: [-10, -10, -10], maxs: [10, 10, 10], planes: [] }] },
      ],
    });
    rec.calls.brushEnabled.length = 0;
    rec.calls.brushRemoved.length = 0;
    sys.acceptInputOn('air_wall', 'Kill');
    sys.acceptInputOn('touch_trigger', 'Kill');
    sys.frame(0.016);
    assert.deepEqual(rec.calls.brushEnabled, [[0, false]], '静态实体 Kill 后必须关闭碰撞与显示');
    assert.deepEqual(rec.calls.brushRemoved, [], '静态母版组不可按动态克隆移除');
    assert.equal(sys.getEntity(0), undefined);
    assert.equal(sys.getEntity(1), undefined);
  } finally {
    sys.dispose();
  }
});

test('EntityGameplay: prop_dynamic 隐藏保留 PHY，Kill 移除碰撞，复原后可站立', () => {
  const calls = [];
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const phys = { respawn() {}, set_brush_solid: (id, solid) => calls.push([id, solid]) };
  const gp = new EntityGameplay({ getPlayerState: () => raw, getPhys: () => phys });
  try {
    const entities = [
      ['classname', 'info_target'],
      ['classname', 'prop_dynamic', 'targetname', 'floor', 'model', 'models/floor.mdl', 'solid', '6'],
      ['classname', 'prop_dynamic', 'targetname', 'floor', 'model', 'models/decor.mdl', 'solid', '0'],
    ];
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes: [] }), null, 'floor');
    gp.system.acceptInputOn('floor', 'TurnOff');
    gp.update(0.01, raw);
    assert.equal(gp.brushSolidOf(1), undefined);
    gp.system.acceptInputOn('floor', 'Kill');
    gp.update(0.01, raw);
    assert.equal(gp.brushSolidOf(1), false);
    assert.equal(gp.brushSolidOf(2), undefined);
    assert.ok(calls.some(([id, solid]) => id === 1 && !solid));
    gp.resetCurrentStage();
    assert.equal(gp.brushSolidOf(1), true);
  } finally { gp.dispose(); }
});

test('EntityGameplay: 重开首拍区分刷体启停、穿透和跨回合开关', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  for (const action of ['resetCurrentStage', 'startNextRound', 'restartMap']) {
    const solid = new Map(), visible = new Map();
    const phys = { respawn() {}, set_brush_solid(id, value) { solid.set(id, value); } };
    const gp = new EntityGameplay({
      getPlayerState: () => raw, getPhys: () => phys,
      onBrushVisibleChange: (id, value) => visible.set(id, value),
    });
    try {
      const entities = [
        ['classname', 'worldspawn'],
        ['classname', 'func_brush', 'targetname', 'decor', 'model', '*1', 'solidity', '1'],
        ['classname', 'func_brush', 'targetname', 'gate', 'model', '*2', 'StartDisabled', '1'],
        ['classname', 'func_tracktrain', 'targetname', 'train', 'model', '*3', 'spawnflags', '8'],
      ];
      const volumes = [1, 2, 3].map(index => ({ index, model: '*' + index, origin: [0, 0, 0],
        brushes: [{ mins: [-10, -10, -10], maxs: [10, 10, 10], planes: [] }] }));
      gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes }), null, 'brush-reset');
      gp.update(0.01, raw);
      gp.system.acceptInputOn('decor', 'Kill');
      gp.system.acceptInputOn('train', 'Kill');
      gp.system.acceptInputOn('gate', 'Enable');
      gp.update(0.01, raw);
      assert.deepEqual([visible.get(1), solid.get(1), visible.get(2), solid.get(2)], [false, false, true, true]);
      assert.equal(gp[action](), true);
      const gateOn = action !== 'restartMap';
      const check = () => {
        assert.equal(gp.brushSolidOf(1), false);
        assert.deepEqual([visible.get(1), solid.get(1)], [true, false], action + ' decor');
        assert.deepEqual([visible.get(2), solid.get(2)], [gateOn, gateOn], action + ' gate');
        assert.deepEqual([visible.get(3), solid.get(3)], [true, false], action + ' non-solid train');
      };
      check();
      gp.update(0.01, raw);
      check();
      gp.system.acceptInputOn('gate', 'Disable');
      gp['onEntityEvent']({ kind: 'prop', data: { entity: 2, on: true } });
      assert.equal(visible.get(2), false, '显示事件不能重新显示被禁用的刷体');
    } finally { gp.dispose(); }
  }
});

test('EntityGameplay: 回合重开恢复被 Kill 的静态 brush 碰撞与显示', () => {
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true, alive: true };
  const solidCalls = [];
  const hidden = [];
  const phys = {
    respawns: 0,
    respawn() { this.respawns++; },
    set_brush_solid(entity, solid) { solidCalls.push([entity, solid]); },
  };
  const gp = new EntityGameplay({
    getPlayerState: () => raw,
    getPhys: () => phys,
    onBrushVisibleChange: (entity, solid) => hidden.push([entity, solid]),
  });
  try {
    const entities = [
      ['classname', 'info_target', 'targetname', 'dummy'],
      ['classname', 'func_wall_toggle', 'targetname', 'air_wall', 'model', '*1', 'spawnflags', '0'],
      ['classname', 'func_wall_toggle', 'targetname', 'start_off_wall', 'model', '*2', 'spawnflags', '1'],
    ];
    const volumes = [
      { index: 1, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-10, -10, -10], maxs: [10, 10, 10], planes: [] }] },
      { index: 2, model: '*2', origin: [100, 0, 0], brushes: [{ mins: [90, -10, -10], maxs: [110, 10, 10], planes: [] }] },
    ];
    gp.load(JSON.stringify({ entities_text: entities.map(s6Block).join('\n'), volumes }), null, 'round-brush');
    assert.equal(gp.brushSolidOf(1), undefined, '默认实心墙初始无运行期覆盖');
    assert.equal(gp.brushSolidOf(2), false, 'START_OFF 墙初始非实心');

    gp.system.acceptInputOn('air_wall', 'Kill');
    gp.update(0.01, raw);
    assert.equal(gp.system.getEntity(1), undefined);
    assert.equal(gp.brushSolidOf(1), false, 'Kill 后镜像为非实心');

    gp['onEntityEvent']({ kind: 'entity:damage', detail: '999/1', data: { amount: 999, damageType: 1 }, entityIndex: -1, classname: '', targetname: '', time: 0 });
    gp.update(0.01, raw);
    assert.equal(gp.roundState.phase, 'ended');
    for (let i = 0; i < 62; i++) gp.update(0.05, raw);
    assert.equal(gp.roundController.roundNumber, 2);
    assert.equal(gp.brushSolidOf(1), true, '重开后的静态墙恢复为实心');
    assert.equal(gp.brushSolidOf(2), false, 'START_OFF 墙沿用本回合初始非实心状态');
    assert.ok(solidCalls.some(([entity, solid]) => entity === 1 && solid === true), '物理碰撞恢复');
    assert.deepEqual(hidden[hidden.length - 1], [1, true], '渲染可见性恢复');
    assert.equal(gp.system.getEntity(1)?.getBool('brushOn', true), true);
  } finally {
    gp.dispose();
  }
});

test('PluginHost: 挂载失败隔离、监听器异常隔离与逆序清理', async () => {
  const { PluginHost } = await loadTsBundle('src/ts-shared/plugin/plugin-host.ts', 'plugin-host-core');
  const trace = [];
  const failures = [];
  const capabilities = { tag: 'core' };
  const host = new PluginHost({
    capabilities,
    reportError: (failure) => { failures.push(`${failure.pluginId}:${failure.phase}`); },
    plugins: [
      {
        id: 'a',
        mount(ctx) {
          assert.equal(ctx.capabilities, capabilities, '能力对象按引用共享');
          ctx.on('ping', (value) => { trace.push(`a:${value}`); });
          ctx.onDispose(() => { trace.push('cleanup:a1'); });
          ctx.onDispose(() => { trace.push('cleanup:a2'); });
        },
      },
      { id: 'broken', mount() { throw new Error('boom'); } },
      {
        id: 'b',
        mount(ctx) {
          ctx.on('ping', () => { throw new Error('listener'); });
          ctx.on('ping', (value) => { trace.push(`b:${value}`); });
          ctx.onDispose(async () => {
            await Promise.resolve();
            trace.push('cleanup:b');
          });
        },
      },
    ],
  });
  await host.start();
  host.emit('ping', 7);
  assert.deepEqual(trace, ['a:7', 'b:7'], '坏插件的 mount 失败不阻断后续插件，单监听器异常不阻断同插件其它监听器');
  assert.deepEqual(failures, ['broken:mount', 'b:event']);
  await host.dispose();
  assert.deepEqual(trace, ['a:7', 'b:7', 'cleanup:b', 'cleanup:a2', 'cleanup:a1'], '插件逆序、同插件清理函数逆序');
  host.emit('ping', 8);
  await host.dispose();
  assert.equal(trace.length, 5, 'dispose 幂等且卸载后不再分发');
});

test('screen-fade: 重负载推迟首帧时保留完整的白闪时长', async t => {
  const { createScreenFade } = await loadTsBundle('src/renderer-shared/render/screen-fade.ts', 'screen-fade-paint');
  const saved = { document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame };
  let now = 0, frame;
  const element = { style: {}, remove() {} };
  const clock = t.mock.method(performance, 'now', () => now);
  globalThis.document = { createElement: () => element, body: { appendChild() {} } };
  globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  const fade = createScreenFade();
  try {
    fade.onEvent({ kind: 'env_fade', detail: JSON.stringify({
      color: { r: 255, g: 255, b: 255, a: 35 }, duration: 1, hold: 0, flags: 17,
    }) });
    now = 1300;
    frame();
    assert.equal(Number(element.style.opacity), 35 / 255);
    now += 500;
    frame();
    assert.equal(Number(element.style.opacity), 17.5 / 255);
    now += 500;
    frame();
    assert.equal(Number(element.style.opacity), 0);
  } finally {
    fade.dispose();
    clock.mock.restore();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
test('screen-fade: env_fade 时间线采样与结束判定', async () => {
  const { parseFadeDetail, buildTimeline, sampleTimeline, isTimelineFinished } = await loadTsBundle(
    'src/renderer-shared/render/screen-fade.ts',
    'screen-fade-core',
  );
  const legacyIn = parseFadeDetail('2/1/1');
  assert.ok(legacyIn, '兼容 duration/hold/flags 三元组');
  assert.deepEqual(legacyIn.color, { r: 0, g: 0, b: 0, a: 255 });
  const fadeIn = buildTimeline(legacyIn, 0);
  assert.equal(sampleTimeline(fadeIn, 0), 1, 'FADE_IN 从目标色开始');
  assert.equal(sampleTimeline(fadeIn, 1000), 0.5);
  assert.equal(sampleTimeline(fadeIn, 2000), 0);
  assert.equal(sampleTimeline(fadeIn, 3500), 0, 'hold 结束后保持透明');
  assert.equal(isTimelineFinished(fadeIn, 2999), false);
  assert.equal(isTimelineFinished(fadeIn, 3000), true);

  const fadeOut = buildTimeline(parseFadeDetail('2/0/0'), 0);
  assert.equal(sampleTimeline(fadeOut, 1000), 0.5);
  assert.equal(sampleTimeline(fadeOut, 2500), 0.75, '无 STAYOUT 的淡出在到达全黑后淡回');
  assert.equal(sampleTimeline(fadeOut, 4000), 0);
  assert.equal(isTimelineFinished(fadeOut, 3999), false);
  assert.equal(isTimelineFinished(fadeOut, 4000), true);

  const hold = buildTimeline(parseFadeDetail('1/1/8'), 0);
  assert.equal(sampleTimeline(hold, 2500), 1, 'STAYOUT 保持目标色');
  assert.equal(isTimelineFinished(hold, 2000), true);
  assert.equal(parseFadeDetail('bad'), null);
  const structured = parseFadeDetail(JSON.stringify({ color: { r: 300, g: -4, b: 12.6, a: 128 }, duration: 1, hold: 0, flags: 5 }));
  assert.deepEqual(structured.color, { r: 255, g: 0, b: 13, a: 128 }, '结构化载荷夹取并取整颜色');
});

test('RuntimeTeleport: 显式转向保留物理位置和速度，短移与重开不被触碰去重吞掉', () => {
  const host = new RendererMainBase();
  const state = { posX: 4, posY: 0, posZ: 2, yaw: 0, pitch: 0, velX: 225, velY: 0, velZ: 40, onGround: true };
  let writes = 0, touches = 0;
  const phys = {
    state: () => ({ ...state }),
    set_state(posX, posY, posZ, yaw, pitch, velX, velY, velZ, onGround) {
      Object.assign(state, { posX, posY, posZ, yaw, pitch, velX, velY, velZ, onGround });
      writes++;
    },
    teleport_to() { touches++; },
    respawn() {},
  };
  host.getPredictionPhys = () => phys;
  host.snapCamera = () => {};
  host.clearPendingInput = () => {};
  host.setupGameplayHost(JSON.stringify({ entities_text: '{"classname" "worldspawn"}' }), {});
  const gp = host.gameplay;
  try {
    const send = (...args) => gp.system.host.teleportPlayer(...args);
    send([0, 0, 0], [20, 150, 0], null, 'angles');
    assert.deepEqual(host.getFullState(), { x: 4, y: 0, z: 2, yaw: 150, pitch: -20, vx: 225, vy: 0, vz: 40, onGround: true });
    for (const x of [8, 9, 8]) send([x, 0, 2], null, null, 'origin');
    assert.equal(writes, 4);
    assert.equal(state.posX, 8);
    assert.equal(state.velX, 225);
    const touch = () => send([512, 0, 2], null, null);
    touch(); touch();
    assert.equal(touches, 1);
    for (const action of ['resetCurrentStage', 'startNextRound', 'restartMap']) {
      gp[action]();
      touch(); touch();
    }
    assert.equal(touches, 4);
  } finally { gp.dispose(); host.disposeCoreFeatures(); }
});

test('RuntimeTeleport: 跳过已由静态链处理的位置，去重同落点并按图重置', async () => {
  const { RuntimeTeleport } = await loadTsBundle('src/ts-shared/gameplay/movement/runtime-teleport.ts', 'runtime-teleport-core');
  const calls = [];
  const logs = [];
  let clock = 1000;
  let state = { posX: 0, posY: 0, posZ: 0 };
  const teleport = new RuntimeTeleport({
    getPlayerState: () => state,
    teleport: (pos, yawDeg) => { calls.push([pos, yawDeg]); },
    log: (message) => { logs.push(message); },
    now: () => clock,
  });
  const event = (detail) => teleport.onEntityEvent({ kind: 'entity:teleport', detail });
  event(JSON.stringify({ origin: [100, 20, 0], angles: [0, 90, 0], velocity: [0, 0, 0] }));
  clock = 1100;
  event(JSON.stringify({ origin: [100, 20, 0], angles: [0, 90, 0] }));
  assert.equal(calls.length, 1, '同一落点 250ms 内只施加一次');
  clock = 1400;
  event(JSON.stringify({ origin: [100, 20, 0], angles: [0, 90, 0] }));
  assert.equal(calls.length, 2, '去重窗口结束后可再次传送同一落点');
  state = { posX: 100, posY: 20, posZ: 0 };
  clock = 2000;
  event(JSON.stringify({ origin: [100, 20, 0] }));
  assert.equal(calls.length, 2, '玩家已在落点附近时跳过，避免覆盖静态链结果');
  state = { posX: 0, posY: 0, posZ: 0 };
  event('[105,20,0]');
  event('not-json');
  assert.deepEqual(calls, [[[100, 20, 0], 90], [[100, 20, 0], 90], [[105, 20, 0], undefined]], '兼容裸三元组且无 yaw');
  assert.equal(teleport.statusText(), '已施加 3 次，跳过 1（另一链已处理），去重 1');
  assert.equal(logs.length, 3);
  assert.ok(logs[0].includes('yaw=90.0°'));
  teleport.onMapLoad();
  assert.equal(teleport.statusText(), '已施加 0 次，跳过 0（另一链已处理），去重 0');
});

// ── tonemap-exposure：自动曝光区间是唯一来源，显式窄区间不得再被旧 scale 双乘 ──────
const tonemapExposureMod = await loadTsBundle(
  'src/renderer-shared/environment/tonemap-exposure.ts',
  'tonemap-exposure',
);

test('tonemap-exposure: 显式 maxExposure<1 仍只暴露单一曝光区间', () => {
  const { tonemapExposureFromEntityIo, tonemapExposureScaleFromEntityIo } = tonemapExposureMod;
  const map = (outputs) => JSON.stringify({
    entities_text: [
      '{',
      '"classname" "env_tonemap_controller"',
      '"targetname" "@tonemap"',
      '}',
      '{',
      '"classname" "logic_auto"',
      '"spawnflags" "0"',
      ...outputs.map((line) => `"OnMapSpawn" "${line}"`),
      '}',
    ].join('\n'),
    volumes: [],
  });

  // 只显式设 Max=0.4：默认下限 0.55 不能把上限撑破，也不能产生 0 曝光；结果只有 [0.4,0.4]。
  const narrow = tonemapExposureFromEntityIo(map(['@tonemap,SetAutoExposureMax,0.4,0,-1']));
  assert.deepEqual(narrow, { minExposure: 0.4, maxExposure: 0.4, bloomScale: 1.0 });
  assert.equal('scale' in narrow, false, '唯一来源结果不携带旧 map scale，调用方无从再乘一次');
  assert.equal(tonemapExposureScaleFromEntityIo(map(['@tonemap,SetBloomScale,1,0,-1'])).authoredBloom, true);
  assert.equal(tonemapExposureScaleFromEntityIo(map([])).authoredBloom, false);
  assert.deepEqual(tonemapExposureFromEntityIo(map(['@tonemap,SetBloomScale,3,9,-1'])), tonemapExposureFromEntityIo(map([])));
  assert.deepEqual(tonemapExposureFromEntityIo(map(['@tonemap,SetAutoExposureMin,3,0,-1'])
    .replace('logic_auto', 'logic_relay').replace('OnMapSpawn', 'OnTrigger')), tonemapExposureFromEntityIo(map([])));
  assert.deepEqual(tonemapExposureMod.resolveExposureRange(3, null), { minExposure: 3, maxExposure: 3 });
  assert.deepEqual(tonemapExposureMod.resolveExposureRange(3, 4), { minExposure: 3, maxExposure: 4 });
  assert.equal(tonemapExposureScaleFromEntityIo(map(['@tonemap,SetBloomScale,2,0,-1'])
    .replace('logic_auto', 'logic_relay').replace('OnMapSpawn', 'OnTrigger')).authoredBloom, false);

  // 显式 0.2..0.8 原样保留（不乘旧 scale=0.4），兼容字段仍为旧调用方保留。
  const low = tonemapExposureScaleFromEntityIo(map([
    '@tonemap,SetAutoExposureMin,0.2,0,-1',
    '@tonemap,SetAutoExposureMax,0.8,0,-1',
  ]));
  assert.deepEqual(
    { minExposure: low.minExposure, maxExposure: low.maxExposure, bloomScale: low.bloomScale },
    { minExposure: 0.2, maxExposure: 0.8, bloomScale: 1.0 },
  );
  assert.equal(low.scale, 0.4, '兼容 scale 保留旧折算式结果，但 CinematicPostFx 路径必须固定 scale=1.0');

  // 显式 Min>Max 规整为升序区间；显式 bloom=0 合法关闭，最终参数本身即完整范围。
  const reversed = tonemapExposureFromEntityIo(map([
    '@tonemap,SetAutoExposureMin,1.4,0,-1',
    '@tonemap,SetAutoExposureMax,0.8,0,-1',
    '@tonemap,SetBloomScale,0,0,-1',
  ]));
  assert.deepEqual(reversed, { minExposure: 0.8, maxExposure: 1.4, bloomScale: 0 });

  // 0/非法值回落默认，绝不产出 0 曝光；UseDefault 真值清空本逻辑自动机此前的显式区间。
  assert.deepEqual(
    tonemapExposureFromEntityIo(map([
      '@tonemap,SetAutoExposureMin,0,0,-1',
      '@tonemap,SetAutoExposureMax,0,0,-1',
    ])),
    { minExposure: 0.55, maxExposure: 2.0, bloomScale: 1.0 },
  );
  assert.deepEqual(
    tonemapExposureFromEntityIo(map([
      '@tonemap,UseDefaultAutoExposure,,0,-1',
      '@tonemap,SetAutoExposureMin,0.3,0,-1',
      '@tonemap,SetAutoExposureMax,1.2,0,-1',
    ])),
    { minExposure: 0.55, maxExposure: 2.0, bloomScale: 1.0 },
  );

  // 复用共享 parseEntityBlocks：Hammer 重复键后缀按首次出现截断（SetAutoExposureMax#1）。
  const duplicateRaw = [
    '{ "classname" "env_tonemap_controller" "targetname" "tonemap" }',
    '{ "classname" "logic_auto"',
    '  "OnMapSpawn#1" "tonemap,SetAutoExposureMax,0.4,0,-1"',
    '  "OnMapSpawn#2" "tonemap,SetBloomScale,2,0,-1" }',
  ].join('\n');
  assert.deepEqual(
    tonemapExposureFromEntityIo(duplicateRaw),
    { minExposure: 0.4, maxExposure: 0.4, bloomScale: 2 },
  );

  // 畸形孤立 `{`（含尾部未闭合 logic_auto）必须终止并回落默认，不得挂死。
  const malformed = JSON.stringify({
    entities_text: [
      '{ "classname" "env_tonemap_controller" "targetname" "tonemap" }',
      '{ "classname" "logic_auto" "OnMapSpawn" "tonemap,SetAutoExposureMax,0.1,0,-1"',
      '{',
    ].join('\n'),
  });
  assert.deepEqual(
    tonemapExposureFromEntityIo(malformed),
    { minExposure: 0.55, maxExposure: 2.0, bloomScale: 1.0 },
  );
  assert.deepEqual(
    tonemapExposureFromEntityIo('{'),
    { minExposure: 0.55, maxExposure: 2.0, bloomScale: 1.0 },
  );
});

const gameTextOverlayMod = await loadTsBundle(
  'src/renderer-shared/render/game-text-overlay.ts',
  'game-text-overlay',
);

test('game-text-overlay: 解析 JSON（保留前导空格与通道）与纯文本回退', () => {
  const { parseGameTextDetail } = gameTextOverlayMod;
  const parsed = parseGameTextDetail(JSON.stringify({
    message: '     seconds left',
    channel: 2,
    x: 0.45,
    y: 0.2,
    color: '255 64 128',
    holdtime: 0.95,
    fadein: 0,
    fadeout: 1,
  }));
  assert.deepEqual(parsed, {
    message: '     seconds left',
    channel: 2,
    x: 0.45,
    y: 0.2,
    color: 'rgb(255, 64, 128)',
    holdtime: 0.95,
    fadein: 0,
    fadeout: 1,
  });
  const fallback = parseGameTextDetail('LEVEL 1');
  assert.equal(fallback?.message, 'LEVEL 1');
  assert.equal(fallback?.channel, 0);
  assert.equal(fallback?.x, -1);
  assert.equal(parseGameTextDetail(''), null);
});

test('env_tonemap_controller: 运行期曝光区间与 bloom 倍率输入转发到宿主', async () => {
  const { EntitySystem } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'tonemap-ent');
  const { createObservingHost } = await loadTsBundle('src/ts-shared/entity/host.ts', 'tonemap-host');
  const changes = [];
  const ps = { origin: [0, 0, 0], hullMins: [-16, -16, 0], hullMaxs: [16, 16, 72], angles: [0, 0, 0], velocity: [0, 0, 0], onGround: true };
  const sys = new EntitySystem({
    host: createObservingHost(() => ps, { tonemap: (c) => changes.push(c) }),
  });
  sys.load(JSON.stringify({
    entities_text: [
      '{ "classname" "env_tonemap_controller" "targetname" "tm" }',
      '{ "classname" "logic_auto"',
      '  "OnMapSpawn" "tm,SetAutoExposureMin,0.75,0,-1"',
      '  "OnMapSpawn" "tm,SetAutoExposureMax,1.5,0,-1"',
      '  "OnMapSpawn" "tm,SetBloomScale,2.5,0,-1"',
      '  "OnMapSpawn" "tm,UseDefaultAutoExposure,,0,-1"',
      '  "OnMapSpawn" "tm,UseDefaultBloomScale,,0,-1"',
      '}',
    ].join('\n'),
  }));
  sys.frame(0.2, ps);
  sys.frame(0.2, ps);
  assert.equal(changes.length, 5);
  assert.deepEqual(changes.map((c) => Object.keys(c)[0]).sort(), [
    'bloomScale', 'maxExposure', 'minExposure', 'resetBloom', 'resetExposure',
  ]);
});

test('func_tracktrain: 段中反向、负调速、分支、禁用和跨节点限速', () => {
  const { sys, player } = w15LoadSystem([
    ['classname', 'path_track', 'targetname', 'a', 'target', 'b', 'altpath', 'c', 'origin', '0 0 0'],
    ['classname', 'path_track', 'targetname', 'b', 'target', 'd', 'origin', '10 0 0', 'speed', '50'],
    ['classname', 'path_track', 'targetname', 'c', 'origin', '0 100 0'],
    ['classname', 'path_track', 'targetname', 'd', 'origin', '100 0 0'],
    ['classname', 'func_tracktrain', 'targetname', 'tr', 'target', 'a', 'height', '4', 'speed', '100', 'spawnflags', '18'],
  ]);
  const train = sys.getEntity(4);
  const command = (name, param = '') => sys.acceptInputOn('tr', name, Variant.fromString(param));
  const move = (dt, expected) => {
    sys.frame(dt, player);
    assert.deepEqual(train.origin.map(n => +n.toFixed(5)), expected);
  };
  try {
    command('StartForward');
    move(0.2, [0, 4, 15]);
    command('SetSpeed', '-1');
    move(0.1, [0, 4, 15]);
    command('SetSpeedDir', '-0.5');
    move(0.05, [0, 4, 12.5]);
    command('Reverse');
    move(0.05, [0, 4, 15]);
    command('StartBackward');
    move(0.25, [0, 4, 0]);
    sys.acceptInputOn('a', 'EnableAlternatePath');
    sys.acceptInputOn('c', 'DisablePath');
    command('StartForward');
    move(0.1, [0, 4, 0]);
    sys.acceptInputOn('c', 'EnablePath');
    command('Resume');
    move(0.1, [10, 4, 0]);
    command('Stop');
    command('TeleportToPathTrack', 'd');
    move(0.1, [0, 0, 100]);
  } finally { sys.dispose(); }
});

test('point-template: 列车吸附轨道时粒子与伤害体一起升高，母版不触发 OnPass', () => {
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 900, posY: 900, posZ: 900 }),
    getPhys: () => null,
  });
  try {
    gp.load(JSON.stringify({ entities_text: [
      '{"classname" "point_template" "targetname" "tpl" "Template01" "fx" "Template02" "train" "Template03" "a" "Template04" "b" "Template05" "hurt"}',
      '{"classname" "info_particle_system" "targetname" "fx" "parentname" "train" "origin" "0 0 0"}',
      '{"classname" "func_tracktrain" "targetname" "train" "target" "a" "height" "4" "startspeed" "150" "spawnflags" "27" "origin" "0 0 0"}',
      '{"classname" "path_track" "targetname" "a" "origin" "0 0 0" "target" "b" "OnPass" "counter,Add,1,0,-1"}',
      '{"classname" "path_track" "targetname" "b" "origin" "100 0 0"}',
      '{"classname" "trigger_multiple" "targetname" "hurt" "model" "*1" "parentname" "train" "origin" "0 0 0"}',
      '{"classname" "math_counter" "targetname" "counter" "max" "10"}',
    ].join('\n'), volumes: [{index: 5, model: '*1', origin: [0, 0, 0],
      brushes: [{ mins: [-1, -1, -1], maxs: [1, 1, 1], planes: [] }] }] }));
    gp.update(0.01);
    const counter = gp.system.getEntity(6);
    assert.equal(counter.output('OutValue').get(), 0);
    gp.system.acceptInputOn('tpl', 'ForceSpawn');
    const members = gp.system.entList.entities.filter(e => ['info_particle_system', 'func_tracktrain', 'trigger_multiple'].includes(e.classname));
    assert.equal(members.length, 3);
    for (const e of members) assert.deepEqual(e.origin, [0, 4, 0]);
    gp.update(0.1);
    assert.equal(counter.output('OutValue').get(), 1);
    for (const e of members) assert.deepEqual(e.origin.map(Math.round), [0, 4, 15]);
    assert.equal(members.find(e => e.classname === 'trigger_multiple').volumes[0].mins[1], 3);
  } finally { gp.dispose(); }
});

test('func_tracktrain: 两批同名轨道汇入公共终点，倒车各回本批起点', () => {
  const gp = new EntityGameplay({
    getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0 }),
    getPhys: () => null,
  });
  try {
    gp.load(JSON.stringify({ entities_text: [
      '{"classname" "point_template" "targetname" "tpl" "spawnflags" "2" "Template01" "start" "Template02" "train"}',
      '{"classname" "path_track" "targetname" "start" "target" "end" "origin" "0 0 0"}',
      '{"classname" "path_track" "targetname" "end" "origin" "0 100 0"}',
      '{"classname" "func_tracktrain" "targetname" "train" "target" "start" "speed" "500"}',
      '{"classname" "env_entity_maker" "targetname" "left" "EntityTemplate" "tpl" "origin" "0 50 0"}',
      '{"classname" "env_entity_maker" "targetname" "right" "EntityTemplate" "tpl" "origin" "0 150 0"}',
    ].join('\n'), volumes: [] }));
    for (const name of ['left', 'right']) gp.system.acceptInputOn(name, 'ForceSpawn');
    const positions = () => gp.system.entList.entities.filter(e => e.targetname === 'train' && !e.markedForDeletion)
      .map(e => e.origin[0]);
    gp.system.acceptInputOn('train', 'StartForward');
    gp.update(0.1);
    assert.deepEqual(positions(), [100, 100]);
    gp.system.acceptInputOn('train', 'StartBackward');
    gp.update(0.1);
    assert.deepEqual(positions(), [50, 150]);
  } finally { gp.dispose(); }
});

test('func_tracktrain: 轮距跨弯道，固定朝向不旋转，路径指定角度按四元数插值', () => {
  const angles = new Map();
  const train = (name, mode, flags) => ['classname', 'func_tracktrain', 'targetname', name,
    'target', 'a', 'orientationtype', mode, 'spawnflags', flags, 'wheels', '20', 'startspeed', '100'];
  const { sys, player } = w15LoadSystem([
    ['classname', 'path_track', 'targetname', 'a', 'target', 'b', 'origin', '0 0 0', 'orientationtype', '2'],
    ['classname', 'path_track', 'targetname', 'b', 'target', 'c', 'origin', '100 0 0', 'orientationtype', '2', 'angles', '0 90 0'],
    ['classname', 'path_track', 'targetname', 'c', 'origin', '100 100 0'],
    train('wheels', '1', '0'), train('fixed', '1', '27'), train('blend', '2', '0'),
  ], [], host => { host.setBrushRotation = (id, rot) => angles.set(id, rot); });
  try {
    for (let i = 0; i < 5; i++) sys.frame(0.1, player);
    assert.ok(Math.abs(angles.get(5)[1] - Math.PI / 4) < 1e-6);
    for (let i = 0; i < 4; i++) sys.frame(0.1, player);
    assert.ok(Math.abs(angles.get(3)[1] - Math.PI / 4) < 1e-6);
    assert.equal(angles.has(4), false);
  } finally { sys.dispose(); }
});

test('func_tracktrain + path_track: StartForward 后沿轨道推进并触发终点 OnPass', async () => {
  const { EntitySystem } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'tracktrain-ent');
  const { createObservingHost } = await loadTsBundle('src/ts-shared/entity/host.ts', 'tracktrain-host');
  const offsets = [];
  const ps = { origin: [0, 0, 0], hullMins: [-16, -16, 0], hullMaxs: [16, 16, 72], angles: [0, 0, 0], velocity: [0, 0, 0], onGround: true };
  const sys = new EntitySystem({
    host: createObservingHost(() => ps, { brushOffset: (idx, o) => offsets.push({ idx, o }) }),
  });
  sys.load(JSON.stringify({
    entities_text: [
      '{ "classname" "path_track" "targetname" "p1" "origin" "0 0 0" "target" "p2" "OnPass" "!activator,StartForward,,0,-1" }',
      '{ "classname" "path_track" "targetname" "p2" "origin" "0 0 100" "OnPass" "tr,Stop,,0,-1" }',
      '{ "classname" "func_tracktrain" "targetname" "tr" "origin" "0 0 0" "target" "p1" "speed" "200" "startspeed" "200" }',
    ].join('\n'),
  }));
  for (let i = 0; i < 64; i++) sys.frame(1 / 64, ps);
  assert.ok(offsets.length > 0, '应该发出 brush:offset 位移');
  const last = offsets[offsets.length - 1];
  // Source Z=100 -> 引擎 Y-up=[dy=0, dz=100, dx=0]
  assert.ok(Math.abs(last.o[1] - 100) < 1e-3, `终点 Y 位移应为 100，实际 ${last.o[1]}`);
});

test('style-lightmap: WSLS v1 解析、10Hz 权重求值与 1px 扩边合成', async () => {
  const {
    parseWslsBuffer,
    evaluateLightStylePattern,
    compositeFaceStyleGroup,
  } = await loadTsBundle('src/renderer-shared/shader/lightmap/style-lightmap.ts', 'style-lightmap-test');

  assert.equal(evaluateLightStylePattern('a', 0), 0);
  assert.equal(evaluateLightStylePattern('m', 0), 1);
  assert.ok(Math.abs(evaluateLightStylePattern('z', 0) - 25 / 12) < 1e-5);
  assert.equal(evaluateLightStylePattern('am', 0), 0);
  assert.equal(evaluateLightStylePattern('am', 0.1), 1);
  assert.equal(evaluateLightStylePattern('am', 0.2), 0);

  // Build WSLS v1 with style 32 and style 34 overlapping at (1, 1, 1x1) in a 3x3 atlas.
  const buf = new Uint8Array(12 + (8 + 8 + 4) * 2);
  const dv = new DataView(buf.buffer);
  buf.set([0x57, 0x53, 0x4c, 0x53], 0);
  dv.setUint16(4, 1, true); // version
  dv.setUint16(6, 2, true); // styleCount
  dv.setUint32(8, 2, true); // totalPatches
  // Entry 1: style 32 -> R=255, G=0, B=0, E=0 (1.0)
  let o = 12;
  buf[o] = 32;
  dv.setUint32(o + 4, 1, true);
  o += 8;
  dv.setUint16(o, 1, true);
  dv.setUint16(o + 2, 1, true);
  dv.setUint16(o + 4, 1, true);
  dv.setUint16(o + 6, 1, true);
  o += 8;
  buf.set([255, 0, 0, 0], o);
  o += 4;
  // Entry 2: style 34 -> R=0, G=255, B=0, E=0 (1.0)
  buf[o] = 34;
  dv.setUint32(o + 4, 1, true);
  o += 8;
  dv.setUint16(o, 1, true);
  dv.setUint16(o + 2, 1, true);
  dv.setUint16(o + 4, 1, true);
  dv.setUint16(o + 6, 1, true);
  o += 8;
  buf.set([0, 255, 0, 0], o);

  const parsed = parseWslsBuffer(buf);
  assert.ok(parsed);
  assert.equal(parsed.styleCount, 2);
  assert.equal(parsed.totalPatches, 2);
  assert.equal(parseWslsBuffer(buf.subarray(0, 8)), null);

  const group = {
    x: 1,
    y: 1,
    width: 1,
    height: 1,
    layers: [
      { style: 32, data: parsed.patchesByStyle.get(32)[0].data },
      { style: 34, data: parsed.patchesByStyle.get(34)[0].data },
    ],
  };
  const halfData = new Uint16Array(3 * 3 * 4);
  const weights = new Float32Array(64);
  weights[32] = 1;
  weights[34] = 0.5;
  compositeFaceStyleGroup(group, weights, halfData, 3, 3);
  const THREE = await import('three');
  const centerOff = (1 * 3 + 1) * 4;
  assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(halfData[centerOff]) - 1.0) < 1e-2);
  assert.ok(Math.abs(THREE.DataUtils.fromHalfFloat(halfData[centerOff + 1]) - 0.5) < 1e-2);
  // Corner (0,0) must match clamped center pixel.
  assert.equal(halfData[0], halfData[centerOff]);
  assert.equal(halfData[1], halfData[centerOff + 1]);
});

test('CLight: SF_LIGHT_START_OFF / TurnOn / TurnOff / Toggle / SetPattern / FadeToPattern', async () => {
  const { EntitySystem } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'clight-ent');
  const { createObservingHost } = await loadTsBundle('src/ts-shared/entity/host.ts', 'clight-host');
  const events = [];
  const ps = { origin: [0, 0, 0], hullMins: [-16, -16, 0], hullMaxs: [16, 16, 72], angles: [0, 0, 0], velocity: [0, 0, 0], onGround: true };
  const sys = new EntitySystem({
    host: createObservingHost(() => ps, { lightStyle: (style, pattern) => events.push({ style, pattern }) }),
  });
  sys.load(JSON.stringify({
    entities_text: [
      '{ "classname" "light" "targetname" "l32" "style" "32" "spawnflags" "1" }',
      '{ "classname" "logic_relay" "targetname" "r_on" "OnTrigger" "l32,TurnOn,,0,-1" }',
      '{ "classname" "logic_relay" "targetname" "r_off" "OnTrigger" "l32,TurnOff,,0,-1" }',
      '{ "classname" "logic_relay" "targetname" "r_tog" "OnTrigger" "l32,Toggle,,0,-1" }',
      '{ "classname" "logic_relay" "targetname" "r_pat" "OnTrigger" "l32,SetPattern,am,0,-1" }',
      '{ "classname" "logic_relay" "targetname" "r_fade" "OnTrigger" "l32,FadeToPattern,d,0,-1" }',
    ].join('\n'),
  }));
  // Initial spawn with SF_LIGHT_START_OFF emits 'a'.
  assert.deepEqual(events[events.length - 1], { style: 32, pattern: 'a' });

  sys.acceptInputOn('r_on', 'Trigger');
  sys.frame(0.05, ps);
  assert.deepEqual(events[events.length - 1], { style: 32, pattern: 'm' });

  sys.acceptInputOn('r_off', 'Trigger');
  sys.frame(0.05, ps);
  assert.deepEqual(events[events.length - 1], { style: 32, pattern: 'a' });

  sys.acceptInputOn('r_tog', 'Trigger');
  sys.frame(0.05, ps);
  assert.deepEqual(events[events.length - 1], { style: 32, pattern: 'm' });

  sys.acceptInputOn('r_pat', 'Trigger');
  sys.frame(0.05, ps);
  assert.deepEqual(events[events.length - 1], { style: 32, pattern: 'am' });

  sys.acceptInputOn('r_fade', 'Trigger');
  for (let i = 0; i < 6; i++) sys.frame(0.11, ps);
  assert.deepEqual(events[events.length - 1], { style: 32, pattern: 'd' });
});

test('style-lightmap: extractInitialStylePatterns 兼容真实 parseEntityIoBlocks 扁平记录', async () => {
  const { parseEntityIoBlocks } = await loadTsBundle('src/renderer-shared/scene/particles.ts', 'style-ent-blocks');
  const {
    extractInitialStylePatterns,
    DEFAULT_LIGHTSTYLE_PATTERNS,
  } = await loadTsBundle('src/renderer-shared/shader/lightmap/style-lightmap.ts', 'style-lightmap-extract');

  const blocks = parseEntityIoBlocks(JSON.stringify({
    entities_text: [
      '{ "classname" "light" "style" "32" "spawnflags" "1" }',
      '{ "classname" "light_spot" "style" "33" "defaultstyle" "10" }',
      '{ "ClassName" "light_environment" "Style" "34" "Pattern" "xyz" }',
      '{ "classname" "light" "style" "0" "pattern" "abc" }',
      '{ "classname" "info_target" "style" "35" "pattern" "aaa" }',
    ].join('\n'),
  }));
  const map = extractInitialStylePatterns(blocks);
  assert.equal(map.get(32), 'a');
  assert.equal(map.get(33), DEFAULT_LIGHTSTYLE_PATTERNS[10]);
  assert.equal(map.get(34), 'xyz');
  assert.equal(map.has(0), false);
  assert.equal(map.has(35), false);
});

test('lightmap-seam: RGBA16F 直接硬件双线性采样且不含 B 样条或 WebGPU 重烘', async () => {
  const { VBSP_APPLY_LIGHTMAP } = await loadTsBundle(
    'src/renderer-shared/shader/lightmap/glsl-chunks.ts',
    'lightmap-glsl-seam-test',
  );
  assert.equal(VBSP_APPLY_LIGHTMAP.includes('vbsp_FilterLightmap'), false);
  assert.equal(VBSP_APPLY_LIGHTMAP.includes('vbspHybridBakeMap'), false);
  assert.ok(VBSP_APPLY_LIGHTMAP.includes('decoded = texture2D(atlas, uv).rgb;'));
});

test('tonemap-exposure + render-prefs: 默认开启起源原生 HDR 管线并关闭非起源电影特效', async () => {
  const { computeDirectMapExposureScale } = await loadTsBundle(
    'src/renderer-shared/environment/tonemap-exposure.ts',
    'tonemap-direct-scale-test',
  );
  const { RENDER_POST_FX_DEFAULTS } = await loadTsBundle(
    'src/renderer-shared/config/render-prefs.ts',
    'render-prefs-postfx-defaults-test',
  );
  assert.equal(computeDirectMapExposureScale(null, null), 1.0);
  assert.equal(computeDirectMapExposureScale(0.55, 2.0), 1.0);
  assert.ok(Math.abs(computeDirectMapExposureScale(0.25, 0.5) - Math.sqrt(0.125)) < 1e-6);
  assert.equal(computeDirectMapExposureScale(1.5, 2.0), Math.sqrt(3.0));
  assert.equal(RENDER_POST_FX_DEFAULTS.enabled, true);
  assert.equal(RENDER_POST_FX_DEFAULTS.autoExposure, true);
  assert.equal(RENDER_POST_FX_DEFAULTS.colorCorrection, true);
  assert.equal(RENDER_POST_FX_DEFAULTS.bloomGain, 1);
  assert.equal(RENDER_POST_FX_DEFAULTS.ssao, 0);
  assert.equal(RENDER_POST_FX_DEFAULTS.vignette, 0);
  assert.equal(RENDER_POST_FX_DEFAULTS.godRays, 0);
  assert.equal(RENDER_POST_FX_DEFAULTS.mie, 0);
  assert.equal(RENDER_POST_FX_DEFAULTS.agx, false);
});

test('admin-stage-persistence: worldspawn OnUser1 与 func_physbox 物理触发跨回合保留', async () => {
  const { EntitySystem } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'admin-stage-ent');
  const { createObservingHost } = await loadTsBundle('src/ts-shared/entity/host.ts', 'admin-stage-host');
  const ps = { origin: [0, 0, 0], hullMins: [-16, -16, 0], hullMaxs: [16, 16, 72], angles: [0, 0, 0], velocity: [0, 0, 0], onGround: true, alive: true };
  const sys = new EntitySystem({ host: createObservingHost(() => ps) });
  const payload = {
    entities_text: [
      '{ "classname" "worldspawn" }',
      '{ "classname" "math_counter" "targetname" "lvl_counter" "startvalue" "0" "OutValue" "hit_relay,Trigger,,0,-1" }',
      '{ "classname" "logic_relay" "targetname" "hit_relay" }',
      '{ "classname" "func_physbox" "targetname" "physbox_rtv" }',
      '{ "classname" "trigger_once" "targetname" "trigger_rtv_physbox" "spawnflags" "4104" "OnTrigger" "worldspawn,FireUser1,,0,-1" }',
      '{ "classname" "func_button" "targetname" "admin_rtv" "OnPressed" "worldspawn,AddOutput,OnUser1 lvl_counter:SetValue:1:0.00:1,0,-1" }',
    ].join('\n'),
    volumes: [
      { index: 3, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-16, -16, -16], maxs: [16, 16, 16], planes: [] }] },
      { index: 4, model: '*2', origin: [0, 0, 0], brushes: [{ mins: [-16, -16, -16], maxs: [16, 16, 16], planes: [] }] },
    ],
  };
  sys.load(JSON.stringify(payload));
  // 先只触发 admin_rtv（不推进 trigger_once）——确保 AddOutput 写入 worldspawn.OnUser1。
  sys.acceptInputOn('admin_rtv', 'Press');
  sys.eventQueue.serviceEvents();

  // 模拟回合重开：worldspawn OnUser1 必须跨回合保留并由 func_physbox 触碰触发。
  sys.setLoadOptions({ roundRestart: true });
  sys.load(JSON.stringify(payload));
  const world = sys.entityByIndex.get(0);
  const onUser1 = world?.outputs.get('onuser1');
  assert.ok(onUser1 && onUser1.getActionList().length === 1, 'worldspawn OnUser1 必须跨回合保留');
  sys.frame(0.05, ps);
  sys.frame(0.05, ps);
  assert.equal(onUser1.getActionList().length, 0, '一次性 OnUser1 应被 physbox_rtv 触发并消费');
});
test('roundRestart: 旧待处理延迟 Kill/AddOutput targetname 不跨回合命中复用编号的新实体', async () => {
  const { EntitySystem } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'round-delayed-ent');
  const { createObservingHost } = await loadTsBundle('src/ts-shared/entity/host.ts', 'round-delayed-host');
  const { Variant } = await loadTsBundle('src/ts-shared/entity/variant.ts', 'round-delayed-variant');
  const ps = { origin: [0, 0, 0], hullMins: [-16, -16, 0], hullMaxs: [16, 16, 72], angles: [0, 0, 0], velocity: [0, 0, 0], onGround: true, alive: true };
  const sys = new EntitySystem({ host: createObservingHost(() => ps) });
  const payload = {
    entities_text: [
      '{ "classname" "worldspawn" }',
      '{ "classname" "info_target" "targetname" "victim" "origin" "0 0 0" }',
      '{ "classname" "logic_relay" "targetname" "src_relay" }',
    ].join('\n'),
    volumes: [],
  };
  sys.load(JSON.stringify(payload));
  const victimIndex = sys.entList.findFirstByName('victim').index;
  const oldRelay = sys.entList.findFirstByName('src_relay');
  sys.eventQueue.addEventByName('victim', 'AddOutput', Variant.fromString('targetname renamed_by_old'), 0.25, oldRelay, oldRelay);
  sys.eventQueue.addEventByName('victim', 'Kill', Variant.void(), 0.4, oldRelay, oldRelay);
  assert.equal(sys.eventQueue.pendingCount, 2, '旧回合延迟改名与 Kill 应已入队');
  sys.setLoadOptions({ roundRestart: true });
  sys.load(JSON.stringify(payload));
  assert.equal(sys.eventQueue.pendingCount, 0, '回合重开必须清空旧回合的延迟事件与旧实体引用');
  const newVictim = sys.getEntity(victimIndex);
  assert.ok(newVictim && !newVictim.markedForDeletion, '同编号新实例应存在');
  assert.equal(newVictim.targetname, 'victim', '新实例按地图初始数据恢复名字');
  for (let i = 0; i < 12; i++) sys.frame(0.05, ps);
  assert.equal(sys.getEntity(victimIndex)?.markedForDeletion, false, '旧 Kill 不得命中复用编号的新实体');
  assert.equal(sys.getEntity(victimIndex)?.targetname, 'victim', '旧 AddOutput targetname 不得改新实体名');
  sys.eventQueue.addEventByName('victim', 'AddOutput', Variant.fromString('targetname renamed_new'), 0.1, newVictim, newVictim);
  sys.frame(0.2, ps);
  assert.equal(sys.getEntity(victimIndex)?.targetname, 'renamed_new', '重开后的新延迟事件应正常执行');
});
test('game/debug 接线：loadScene 载荷与 setupGameplayHost 都必须传递 teleportJson（防目的地同步空转）', () => {
  const gameApp = readFileSync(path.join(root, 'apps/game/src/app.ts'), 'utf8');
  const gameMain = readFileSync(path.join(root, 'apps/game/src/renderer/renderer-main.ts'), 'utf8');
  const debugMain = readFileSync(path.join(root, 'apps/debug/src/renderer/renderer-main.ts'), 'utf8');
  assert.match(gameApp, /teleportJson:\s*bundle\.teleportJson/, 'game 载图载荷必须带 teleportJson');
  assert.match(gameApp, /mapName:\s*currentMapName/, 'game 载图载荷必须带地图名');
  const gameWired = gameMain.match(/this\.setupGameplay\(\s*data\.entityIoJson,\s*data\.teleportJson/g) ?? [];
  assert.ok(gameWired.length >= 2, 'game 的 Worker 与主线程两条 loadScene 分支都必须传 teleportJson');
  assert.match(gameMain, /private setupGameplay\([^)]*teleportJson[^)]*\)/, 'game setupGameplay 必须接收 teleportJson');
  assert.match(gameMain, /setupGameplayHost\([\s\S]*?teleportJson,[\s\S]*?mapName,/, 'game setupGameplayHost 选项必须透传 teleportJson 与 mapName');
  assert.match(debugMain, /this\.setupGameplay\(\s*data\.entityIoJson,\s*\(data as \{ teleportJson\?: string \}\)\.teleportJson/, 'debug 原有接线不得回退');
});
test('rotated parent: trigger hurt volume AABB/planes follow runtime brushRotation around the child origin', async () => {
  const { brushIntersectsAabb } = await loadTsBundle('src/ts-shared/entity/entity-system.ts', 'a3-rot-touch-geom');
  const gp = new EntityGameplay({ getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0, onGround: true }), getPhys: () => null });
  const entityIo = JSON.stringify({
    entities_text: [
      '{\n"classname" "info_target"\n"targetname" "pivot"\n"origin" "0 0 0"\n}',
      '{\n"classname" "trigger_hurt"\n"targetname" "hurt"\n"parentname" "pivot"\n"origin" "0 0 0"\n"damage" "0"\n"spawnflags" "1"\n}',
    ].join('\n'),
    volumes: [{
      index: 1, model: '*1', origin: [0, 0, 0],
      brushes: [{
        mins: [-10, -10, -10], maxs: [10, 10, 10],
        planes: [[1, 0, 0, 10], [-1, 0, 0, 10], [0, 1, 0, 10], [0, -1, 0, 10], [0, 0, 1, 10], [0, 0, -1, 10]],
      }],
    }],
  });
  gp.load(entityIo, null, 'rot-volume-test');
  const hurt = gp.system.getEntity(1);
  assert.ok(hurt, 'trigger_hurt 应装配');
  assert.equal(hurt.origin[0], 0);
  assert.ok(brushIntersectsAabb(hurt.volumes[0], [9, 0, 9], [9, 0, 9]), '旋转前角落点应命中原始 20×20 边界');
  gp.applyBrushRotation(0, [0, Math.PI / 4, 0]);
  gp.propagateBrushMotion(0, true);
  const v = hurt.volumes[0];
  const extentX = v.maxs[0] - v.mins[0];
  const extentZ = v.maxs[2] - v.mins[2];
  assert.ok(Math.abs(extentX - 20 * (Math.SQRT1_2 + Math.SQRT1_2)) < 1e-3, `45° 旋转后 world AABB X 应扩到约 28.28，实际 ${extentX}`);
  assert.ok(Math.abs(extentZ - 20 * (Math.SQRT1_2 + Math.SQRT1_2)) < 1e-3, `45° 旋转后 world AABB Z 应扩到约 28.28，实际 ${extentZ}`);
  assert.ok(v.planes.some((p) => Math.abs(Math.abs(p[0]) - Math.SQRT1_2) < 1e-3 && Math.abs(Math.abs(p[2]) - Math.SQRT1_2) < 1e-3), '凸包平面法线必须随旋转更新，实际仍是未旋转轴对齐法线');
  assert.equal(brushIntersectsAabb(v, [9, 0, 9], [9, 0, 9]), false, '旋转后原角落点应被旋转后的凸包排除，不能按旧平面误伤');
  // 平移与旋转叠加：父级移动后体积中心跟随 origin，朝向仍保持旋转后的增量。
  gp.applyBrushOffset(0, [5, 0, 0]);
  gp.propagateBrushMotion(0, true);
  assert.ok(Math.abs((v.mins[0] + v.maxs[0]) / 2 - 5) < 1e-6, '平移+旋转后体积中心应跟随实体 origin 的 X');
  assert.ok(Math.abs(v.maxs[0] - v.mins[0] - 20 * (Math.SQRT1_2 + Math.SQRT1_2)) < 1e-3, '平移不应丢掉旋转后的 AABB 尺寸');
  // 转回 0 度必须恢复初始轴对齐平面与 AABB，不能残留上一帧旋转法线。
  gp.applyBrushRotation(0, [0, 0, 0]);
  gp.propagateBrushMotion(0, true);
  assert.ok(Math.abs(v.maxs[0] - v.mins[0] - 20) < 1e-6, '回转后 AABB 应恢复 20');
  assert.ok(v.planes.every((p) => Math.abs(p[0]) < 1e-6 || Math.abs(p[1]) < 1e-6 || Math.abs(p[2]) < 1e-6), '回转后法线应恢复轴对齐');
  assert.ok(brushIntersectsAabb(v, [9 + 5, 0, 9], [9 + 5, 0, 9]), '回转并平移后角落点应重新命中');
  gp.dispose();
});
test('round reload clears moving-platform velocity mirrors so no stale speed carries into the new round', () => {
  const phys = { respawn: () => {}, set_brush_offset: () => {}, set_brush_solid: () => {} };
  const gp = new EntityGameplay({ getPlayerState: () => ({ posX: 0, posY: 0, posZ: 0, onGround: true }), getPhys: () => phys });
  const entityIo = JSON.stringify({
    entities_text: '{\n"classname" "func_movelinear"\n"targetname" "plat"\n"origin" "0 0 0"\n}',
    volumes: [{ index: 0, model: '*1', origin: [0, 0, 0], brushes: [{ mins: [-16, -16, -16], maxs: [16, 16, 16], planes: [[1,0,0,16],[-1,0,0,16],[0,1,0,16],[0,-1,0,16],[0,0,1,16],[0,0,-1,16]] }] }],
  });
  const raw = { posX: 0, posY: 0, posZ: 0, velX: 0, velY: 0, velZ: 0, onGround: true };
  gp.load(entityIo, null, 'platform-velocity-reset-test');
  gp.update(0.02, raw);
  gp.applyBrushOffset(0, [10, 0, 0]);
  assert.ok((gp.brushVelocity.get(0)?.[0] ?? 0) > 100, '移动平台应记录本拍速度镜像');
  const feet = { ...raw, posX: 10, posY: 16 };
  gp.updatePlatformJumpInertia(raw, feet, phys);
  assert.ok(gp.standingPlatformVel[0] > 100);
  gp.brushVelocity.clear();
  gp.updatePlatformJumpInertia(feet, feet, phys);
  assert.deepEqual(gp.standingPlatformVel, [0, 0, 0], '停稳后不保留旧速度');
  gp.applyBrushOffset(0, [12, 0, 0], false, true);
  gp.updatePlatformJumpInertia(feet, feet, phys);
  assert.deepEqual(gp.standingPlatformVel, [0, 0, 0], '公转速度由物理层传递一次');
  gp.standingPlatformVel = [123, 0, 456];
  gp.wasOnGround = true;
  assert.equal(gp.resetCurrentStage(), true, '复原当前关应重载实体');
  assert.equal(gp.brushVelocity.size, 0, '重开后平台速度镜像必须清零');
  assert.deepEqual(gp.standingPlatformVel, [0, 0, 0], '重开后站立平台速度必须清零');
  assert.equal(gp.wasOnGround, false, '重开后着地沿必须复位，离地不叠加旧平台速度');
  gp.dispose();
});

test('旋转刷体按短弧分段，恢复接口保持一次绝对姿态写入', async () => {
  const { moveRotatingBrush } = await loadTsBundle('src/ts-shared/gameplay/movement/rotating-brush.ts', 'rotating-brush');
  const frames = [];
  const pivot = [10, 80, -30];
  const next = [0, Math.PI / 2, 0];
  moveRotatingBrush({ move_brush_rotation: (...args) => frames.push(args) }, 13, pivot, undefined, next);
  assert.equal(frames.length, 18);
  assert.deepEqual(frames.at(-1), [13, ...pivot, ...next]);
  assert.ok(Math.abs(frames[8][5] - Math.PI / 4) < 1e-10);
  frames.length = 0;
  moveRotatingBrush({ move_brush_rotation: (...args) => frames.push(args) }, 13, pivot, [0, 2*Math.PI-0.01, 0], [0, 0.01, 0]);
  assert.equal(frames.length, 1);
  frames.length = 0;
  moveRotatingBrush({ move_brush_rotation: (...args) => frames.push(args) }, 13, pivot, undefined, next, 4096);
  assert.ok(frames.length > 18);
  assert.ok(4096 * (1 - Math.cos(Math.PI / (4 * frames.length))) <= 1 / 32);
  assert.deepEqual(frames.at(-1), [13, ...pivot, ...next]);
  frames.length = 0;
  moveRotatingBrush({ set_brush_rotation: (...args) => frames.push(args) }, 13, pivot, undefined, next);
  assert.deepEqual(frames, [[13, ...pivot, ...next]]);
});
