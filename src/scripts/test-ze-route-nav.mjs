/** ZE 局部步行规划合成单测：可采纳 A*、真实端点、落脚连续性、身体净空、失败分类与分帧。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
function resolveEsbuild() {
  const require = createRequire(import.meta.url);
  for (const dir of [root, path.join(root, 'apps', 'debug'), path.join(root, 'apps', 'game'), path.join(root, 'apps', 'viewer')]) {
    try { return require.resolve('esbuild', { paths: [dir] }); } catch { /* 下一个候选 */ }
  }
  throw new Error('找不到 esbuild');
}
const esbuild = createRequire(import.meta.url)(resolveEsbuild());
const tmpDir = mkdtempSync(path.join(tmpdir(), 'websurf-ze-route-nav-'));
process.on('exit', () => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });
const built = await esbuild.build({
  entryPoints: [
    path.join(root, 'src/ts-shared/gameplay/ze-route/ze-route-nav.ts'),
    path.join(root, 'src/ts-shared/gameplay/ze-route/ze-route-reachability.ts'),
    path.join(root, 'src/ts-shared/gameplay/ze-route/ze-route-structure.ts'),
  ],
  outdir: tmpDir,
  bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent',
});
let navFile = '';
for (const file of built.outputFiles) {
  writeFileSync(file.path, file.text, 'utf8');
  if (file.path.endsWith('ze-route-nav.js')) navFile = file.path;
}
const { ZePathSearch } = await import(pathToFileURL(navFile).href);
const { buildZeReachableNetwork, startZeReachability, isZeTargetReachable } = await import(pathToFileURL(path.join(tmpDir, 'ze-route-reachability.js')).href);
const { buildZeRouteStructure } = await import(pathToFileURL(path.join(tmpDir, 'ze-route-structure.js')).href);

function ground(xmin, xmax, zmin, zmax, top = 0) {
  return { min: [xmin, top - 300, zmin], max: [xmax, top, zmax] };
}
function box(x0, x1, y0, y1, z0, z1) {
  return { min: [Math.min(x0, x1), Math.min(y0, y1), Math.min(z0, z1)], max: [Math.max(x0, x1), Math.max(y0, y1), Math.max(z0, z1)] };
}
/** 轴对齐盒 raycast：返回到首个表面的 fraction 与法线；起点在实体内返回 0（阻挡）。 */
function makeTrace(boxes) {
  return (sx, sy, sz, ex, ey, ez) => {
    const s = [sx, sy, sz]; const d = [ex - sx, ey - sy, ez - sz];
    let best = 1; let bestN = [0, 0, 0];
    for (const b of boxes) {
      let tmin = 0; let tmax = 1; let axisIn = -1; let signIn = 0; let miss = false;
      for (let a = 0; a < 3; a++) {
        if (Math.abs(d[a]) < 1e-9) {
          if (s[a] < b.min[a] || s[a] > b.max[a]) { miss = true; break; }
          continue;
        }
        let t1 = (b.min[a] - s[a]) / d[a];
        let t2 = (b.max[a] - s[a]) / d[a];
        if (t1 > t2) [t1, t2] = [t2, t1];
        if (t1 > tmin) { tmin = t1; axisIn = a; signIn = -Math.sign(d[a]); }
        if (t2 < tmax) tmax = t2;
        if (tmin > tmax + 1e-9) { miss = true; break; }
      }
      if (miss || tmax < 0 || tmin > 1) continue;
      let frac; let normal;
      if (tmin <= 1e-9) { frac = 0; normal = [0, 0, 0]; }
      else { frac = tmin; normal = [0, 0, 0]; if (axisIn >= 0) normal[axisIn] = signIn; }
      if (frac < best) { best = frac; bestN = normal; }
    }
    return best < 1 - 1e-9 ? [best, bestN[0], bestN[1], bestN[2]] : [1, 0, 0, 0];
  };
}
function makeProbe(boxes) {
  return (x, y, z) => {
    const minX = x - 16; const maxX = x + 16;
    const minY = y; const maxY = y + 72;
    const minZ = z - 16; const maxZ = z + 16;
    for (const b of boxes) {
      if (minX < b.max[0] && maxX > b.min[0] && minY < b.max[1] && maxY > b.min[1] && minZ < b.max[2] && maxZ > b.min[2]) {
        return [0, 1, 0, 0, 0, 0];
      }
    }
    return [1, 1, 0, 0, 0, 0];
  };
}
function run(start, goal, trace, options) {
  const search = new ZePathSearch(start, goal, trace, options);
  const path = search.runSync();
  return { search, path, status: search.status, snapshot: search.snapshot() };
}

test('直走廊：返回两点且保留真实起终点 XZ', () => {
  const trace = { line: makeTrace([ground(-300, 1500, -300, 300)]) };
  const r = run([10, 0, 7], [1030, 0, -13], trace);
  assert.equal(r.status, 'found');
  assert.equal(r.path.length, 2);
  assert.deepEqual(r.path[0], [10, 0, 7]);
  assert.deepEqual(r.path[1], [1030, 0, -13]);
  assert.ok(r.snapshot.expanded >= 1);
  assert.ok(r.snapshot.traceCount > 0);
});

test('L 形通道：最少拐点压缩只留 3 点且拐点不切过缺口', () => {
  const trace = { line: makeTrace([
    ground(-200, 760, -130, 130),
    ground(470, 760, -130, 620),
  ]) };
  const r = run([10, 0, 0], [585, 0, 480], trace, { maxExpanded: 5000 });
  assert.equal(r.status, 'found');
  assert.equal(r.path.length, 3, `应为 3 点，实际 ${JSON.stringify(r.path)}`);
  assert.deepEqual(r.path[0], [10, 0, 0]);
  assert.deepEqual(r.path[2], [585, 0, 480]);
  const corner = r.path[1];
  const insideL = (corner[0] >= -200 && corner[0] <= 760 && corner[2] >= -130 && corner[2] <= 130)
    || (corner[0] >= 470 && corner[0] <= 760 && corner[2] >= -130 && corner[2] <= 620);
  assert.ok(insideL, `拐点必须在通道内: ${JSON.stringify(corner)}`);
});

test('140 HU 高台目标不可达，不能因终点半径/竖直容差被误收', () => {
  const trace = { line: makeTrace([
    ground(-300, 500, -300, 300),
    box(100, 300, 0, 140, -120, 120),
  ]) };
  const r = run([0, 0, 0], [172, 140, 0], trace);
  assert.notEqual(r.status, 'found');
  assert.equal(r.path, null);
});

test('100 HU 无底深渊不可跨越，终点边必须验证落脚连续性', () => {
  const trace = { line: makeTrace([
    ground(-300, 100, -300, 300),
    ground(144, 500, -300, 300),
  ]) };
  const r = run([0, 0, 0], [172, 0, 0], trace);
  assert.notEqual(r.status, 'found');
  assert.equal(r.path, null);
});

test('低梁阻挡：单中心线看不见的头顶空间也必须被身体多高度线扫拒绝', () => {
  const trace = { line: makeTrace([
    ground(-300, 1400, -200, 200),
    box(200, 260, 48, 90, -200, 200),
  ]) };
  const r = run([0, 0, 0], [600, 0, 0], trace);
  assert.notEqual(r.status, 'found');
  assert.equal(r.path, null);
});

test('细柱阻挡：偏移 8..14 HU 的窄柱不能从脚印采样间漏过', () => {
  const trace = { line: makeTrace([
    ground(-300, 1400, -200, 200),
    box(-100, 1400, 0, 200, 22, 200),
    box(-100, 1400, 0, 200, -200, -22),
    box(300, 312, 0, 200, 8, 14),
  ]) };
  const r = run([0, 0, 0], [600, 0, 0], trace);
  assert.notEqual(r.status, 'found');
  assert.equal(r.path, null);
});

test('hull 扫掠接缝假阳性不会阻断线扫畅通的水平段', () => {
  const floorTrace = makeTrace([ground(-300, 1500, -300, 300)]);
  const r = run([10, 0, 0], [500, 0, 0], { line: floorTrace, hull: () => [0.25, 0, 1, 0] });
  assert.equal(r.status, 'found');
  assert.equal((r.snapshot.jumps || []).length, 0);
  assert.equal(r.snapshot.path.length, 2);
});

test('失败分类：无 trace/无落脚起点/无落脚终点/非法坐标', () => {
  const trace = { line: makeTrace([ground(0, 100, 0, 100)]) };
  const noTrace = new ZePathSearch([10, 0, 10], [80, 0, 10], {});
  assert.equal(noTrace.status, 'failed');
  assert.equal(noTrace.snapshot().failure, 'no-trace');
  const noStart = new ZePathSearch([500, 0, 500], [50, 0, 50], trace);
  assert.equal(noStart.status, 'failed');
  assert.equal(noStart.snapshot().failure, 'no-floor-start');
  const noGoal = new ZePathSearch([50, 0, 50], [500, 0, 500], trace);
  assert.equal(noGoal.status, 'failed');
  assert.equal(noGoal.snapshot().failure, 'no-floor-goal');
  const invalid = new ZePathSearch([NaN, 0, 0], [50, 0, 50], trace);
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.snapshot().failure, 'invalid-endpoint');
});

test('分帧与预算：step(1) 一次只扩一个节点；预算耗尽为 truncated/budget', () => {
  const trace = { line: makeTrace([
    ground(-300, 1300, -300, 300),
    box(500, 560, 0, 200, -300, 100),
  ]) };
  const search = new ZePathSearch([0, 0, 0], [1200, 0, 0], trace, { maxExpanded: 4 });
  assert.equal(search.status, 'searching');
  assert.equal(search.expanded, 0);
  const first = search.step(1);
  assert.equal(first.expanded, 1);
  assert.equal(search.status, 'searching');
  for (let i = 0; i < 20 && search.status === 'searching'; i++) search.step(1);
  assert.equal(search.status, 'truncated');
  assert.equal(search.snapshot().failure, 'budget');
  assert.equal(search.snapshot().path, null);
});

test('同点起终点：合法落脚时返回单点路径；悬空时明确失败', () => {
  const trace = { line: makeTrace([ground(-100, 100, -100, 100)]) };
  const ok = run([10, 30, 10], [10, 30, 10], trace);
  assert.equal(ok.status, 'found');
  assert.equal(ok.path.length, 1);
  assert.deepEqual(ok.path[0], [10, 0, 10]);
  const air = run([500, 30, 500], [500, 30, 500], trace);
  assert.equal(air.status, 'failed');
  assert.equal(air.snapshot.failure, 'no-floor-start');
});
test('跳跃：48 HU 台沿在启用跳跃时可达并返回 up 元数据；禁用时失败', () => {
  const trace = { line: makeTrace([
    ground(-300, 300, -300, 300),
    box(72, 300, 0, 48, -120, 120),
  ]) };
  const strict = run([0, 0, 0], [144, 48, 0], trace);
  assert.notEqual(strict.status, 'found');
  const jumped = run([0, 0, 0], [144, 48, 0], trace, { jumpUp: 50, maxJumpDistance: 180 });
  assert.equal(jumped.status, 'found');
  const jumps = jumped.snapshot.jumps || [];
  assert.equal(jumps.length, 1, `应只有一条跳跃边: ${JSON.stringify(jumped.snapshot)}`);
  assert.equal(jumps[0].kind, 'up');
  assert.ok(jumps[0].to === jumps[0].from + 1);
  assert.ok(jumped.path[jumps[0].to][1] > jumped.path[jumps[0].from][1]);
  assert.ok(jumped.search.snapshot().path);
});

test('跳跃：100 HU 无底缺口可跨过一次 gap；顶梁/窄通道仍会拦住弹道', () => {
  const openGap = makeTrace([
    ground(-300, 100, -300, 300),
    ground(144, 500, -300, 300),
  ]);
  const jumped = run([0, 0, 0], [172, 0, 0], { line: openGap }, { jumpUp: 50, maxJumpDistance: 180 });
  assert.equal(jumped.status, 'found');
  const jumps = jumped.snapshot.jumps || [];
  assert.ok(jumps.some(j => j.kind === 'gap'));
  const blocked = makeTrace([
    ground(-300, 100, -300, 300),
    ground(144, 500, -300, 300),
    box(80, 130, 40, 120, -300, 300),
  ]);
  const blockedRun = run([0, 0, 0], [172, 0, 0], { line: blocked }, { jumpUp: 50, maxJumpDistance: 180 });
  assert.notEqual(blockedRun.status, 'found');
});

test('跳跃也不能上 140 HU 高台；同点跳跃不产生虚假 jump 元数据', () => {
  const trace = { line: makeTrace([
    ground(-300, 500, -300, 300),
    box(100, 300, 0, 140, -120, 120),
  ]) };
  const high = run([0, 0, 0], [172, 140, 0], trace, { jumpUp: 50, maxJumpDistance: 180 });
  assert.notEqual(high.status, 'found');
  assert.equal(high.path, null);
  const same = run([10, 0, 0], [10, 0, 0], trace, { jumpUp: 50, maxJumpDistance: 180 });
  assert.equal(same.status, 'found');
  assert.equal((same.snapshot.jumps || []).length, 0);
});

test('无限展开预算（Infinity/0）可绕行成功，有限小预算则明确 truncated/budget', () => {
  const trace = { line: makeTrace([
    ground(-300, 1300, -300, 300),
    box(500, 560, 0, 200, -300, 100),
  ]) };
  const limited = run([0, 0, 0], [1200, 0, 0], trace, { maxExpanded: 4 });
  assert.equal(limited.status, 'truncated');
  assert.equal(limited.snapshot.failure, 'budget');
  const unlimited = run([0, 0, 0], [1200, 0, 0], trace, { maxExpanded: Infinity, jumpUp: 50, maxJumpDistance: 180 });
  assert.equal(unlimited.status, 'found');
  const zero = run([0, 0, 0], [1200, 0, 0], trace, { maxExpanded: 0 });
  assert.equal(zero.status, 'found');
});
test('跳跃物理跟随运行时选项：提高 apex/maxJumpDistance 后可上更高台沿，默认仍拒绝', () => {
  const trace = { line: makeTrace([
    ground(-300, 500, -300, 300),
    box(72, 300, 0, 90, -120, 120),
  ]) };
  const byDefault = run([0, 0, 0], [144, 90, 0], trace, { jumpUp: 50, maxJumpDistance: 180 });
  assert.notEqual(byDefault.status, 'found');
  const raised = run([0, 0, 0], [144, 90, 0], trace, {
    jumpUp: 98, maxJumpDistance: 300, jumpApex: 100, jumpGravity: 800,
  });
  assert.equal(raised.status, 'found');
  const jumps = raised.snapshot.jumps || [];
  assert.equal(jumps.length, 1);
  assert.equal(jumps[0].kind, 'up');
  assert.ok(raised.path[jumps[0].to][1] >= 90);
});
test('大落差下降：maxDrop 足够时直接走下去/落到下层，不计跳跃', () => {
  const trace = { line: makeTrace([
    box(-300, 40, -20, 0, -300, 300),
    box(40, 500, -620, -600, -300, 300),
  ]) };
  const tooShallow = run([0, 0, 0], [300, -600, 0], trace, { maxDrop: 280 });
  assert.notEqual(tooShallow.status, 'found');
  const dropped = run([0, 0, 0], [300, -600, 0], trace, {
    maxDrop: 1024, jumpUp: 50, maxJumpDistance: 180,
  });
  assert.equal(dropped.status, 'found');
  assert.equal((dropped.snapshot.jumps || []).length, 0);
  assert.ok(Math.min(...dropped.path.map(p => p[1])) <= -600);
});

test('空气墙在 32 HU 之外也阻断自然下落与跳跃，不能用地面落点绕过', () => {
  const trace = { line: makeTrace([
    box(-300, 40, -20, 0, -300, 300),
    box(40, 500, -620, -600, -300, 300),
    box(52, 60, -20, 160, -300, 300),
  ]) };
  const options = { maxDrop: 1024, jumpUp: 50, maxJumpDistance: 180, jumpApex: 52.5625, jumpGravity: 800 };
  const r = run([0, 0, 0], [72, -600, 0], trace, { ...options, maxExpanded: 3000 });
  assert.notEqual(r.status, 'found', '穿过空气墙落到下层不应可达');
  const search = new ZePathSearch([0, 0, 0], [72, -600, 0], trace, options);
  const network = search.buildReachableNetwork({ includeJumps: true });
  assert.equal(network.nodes.some(p => p[1] < -100), false, '可达网不应把空气墙后的低层并入');
});
test('薄高墙不可被节点穿越或稀疏跳跃采样跳过', () => {
  const trace = { line: makeTrace([
    ground(-300, 900, -40, 40),
    box(288, 290, 0, 120, -300, 300),
  ]) };
  const r = run([0, 0, 0], [600, 0, 0], trace, { jumpUp: 50, maxJumpDistance: 180, maxExpanded: 3000 });
  assert.notEqual(r.status, 'found');
  assert.equal(r.path, null);
});
test('全量可达 nav 网络：从起点洪泛覆盖跳跃可达区域且不截断', () => {
  const trace = { line: makeTrace([
    ground(-300, 0, -300, 300),
    ground(120, 1000, -300, 300),
  ]) };
  const search = new ZePathSearch([0, 0, 0], [600, 0, 0], trace, {
    jumpUp: 50, maxJumpDistance: 180, jumpApex: 52.5625, jumpGravity: 800,
  });
  const network = search.buildReachableNetwork({ includeJumps: true });
  assert.equal(network.complete, true);
  assert.ok(network.nodes.length > 10, '应覆盖两侧平台格点');
  assert.ok(network.expanded > 5);
  assert.ok(network.edges.some(edge => edge.kind === 'jump'), '缺口应产生跳跃边');
  assert.ok(network.nodes.some(point => point[0] > 120), '洪泛应跨过缺口到达对岸');
  const bounded = search.buildReachableNetwork({ includeJumps: false, maxNodes: 4 });
  assert.equal(bounded.complete, false);
  assert.equal(bounded.nodes.length, 4);
});
test('可达路径网：物理不通的出口由可达传送门并入同一张网，目标随之可达', () => {
  const trace = { line: makeTrace([
    ground(-300, 300, -300, 300),
    ground(1000, 1400, -300, 300),
  ]) };
  const portal = {
    triggerIndex: 7, triggerName: 'tp_left_to_right', allowT: true, allowCt: false, teamConfidence: 'explicit',
    enabled: true, special: false, targetName: 'dest_right', destinationIndex: 8,
    destinationName: 'dest_right', destinationPos: [1200, 0, 0],
    entryBoxes: [{ mins: [40, -16, -40], maxs: [100, 48, 40] }], origin: [72, 0, 0],
  };
  const world = { mapName: 'ze_test', isZe: true, revision: 'r1', tSpawns: [], ctSpawns: [], portals: [portal] };
  const options = { jumpUp: 50, maxJumpDistance: 180, jumpApex: 52.5625, jumpGravity: 800, maxDrop: 4096 };
  const reach = buildZeReachableNetwork({ start: [0, 0, 0], goal: [1200, 0, 0], trace, world, navOptions: options });
  assert.equal(reach.complete, true);
  assert.equal(reach.origins, 2);
  assert.equal(reach.portals.length, 1);
  assert.equal(reach.portals[0].triggerName, 'tp_left_to_right');
  assert.ok(reach.nodes.some(node => node[0] > 1000), '传送出口区域应并入同一可达网');
  assert.equal(reach.targetReachable, true);
  const blocked = buildZeReachableNetwork({
    start: [0, 0, 0], goal: [1200, 0, 0], trace, navOptions: options,
    world: { ...world, portals: [{ ...portal, enabled: false }] },
  });
  assert.equal(blocked.portals.length, 0);
  assert.equal(blocked.targetReachable, false);
  assert.equal(blocked.nodes.some(node => node[0] > 1000), false);
  assert.equal(isZeTargetReachable(reach, [1200, 0, 0]), true);
  assert.equal(isZeTargetReachable(reach, [3600, 0, 0]), false);
});

test('可达任务分片：小预算多步结果与同步一致，取消立即终止', () => {
  const trace = { line: makeTrace([ground(-300, 2600, -900, 900)]) };
  const world = { mapName: 'ze_test', isZe: true, revision: 'r1', tSpawns: [], ctSpawns: [], portals: [] };
  const input = {
    start: [0, 0, 0], goal: [2200, 0, 0], trace, world,
    navOptions: { jumpUp: 0, maxJumpDistance: 0, maxDrop: 4096 },
  };
  const sync = buildZeReachableNetwork(input);
  assert.ok(sync.nodes.length > 100);
  const job = startZeReachability(input);
  let slices = 0;
  while (!job.done && slices < 100000) {
    job.step(0.01);
    slices++;
  }
  assert.equal(job.done, true);
  assert.ok(slices > 1, '小预算应跨多次调用分片推进');
  const chunked = job.result();
  assert.ok(chunked);
  assert.equal(chunked.nodes.length, sync.nodes.length);
  assert.equal(chunked.edges.length, sync.edges.length);
  assert.equal(chunked.targetReachable, sync.targetReachable);
  const cancelled = startZeReachability(input);
  cancelled.step(0.01);
  if (!cancelled.done) {
    cancelled.cancel();
    assert.equal(cancelled.done, true);
    assert.equal(cancelled.result(), null);
  }
});

test('真实步高一致：20/30 HU 中格矮墙不可平地穿过，10 HU 可迈台阶仍通行', () => {
  const base = ground(-300, 1000, -200, 200);
  const options = { maxDrop: 1024, jumpUp: 0, maxJumpDistance: 0, maxExpanded: 3000 };
  for (const height of [20, 30]) {
    const boxes = [base, box(175, 185, 0, height, -200, 200)];
    const trace = { line: makeTrace(boxes), probe: makeProbe(boxes) };
    const r = run([0, 0, 0], [360, 0, 0], trace, options);
    assert.notEqual(r.status, 'found', `${height} HU 矮墙超过 18 HU 真实步高，不应作为平地通过`);
  }
  const stepBoxes = [base, box(175, 185, 0, 10, -200, 200)];
  const stepTrace = { line: makeTrace(stepBoxes), probe: makeProbe(stepBoxes) };
  const step = run([0, 0, 0], [360, 0, 0], stepTrace, options);
  assert.equal(step.status, 'found', '10 HU 台阶低于真实步高应可通行');
});

test('身体体积采样：52..66 HU 中格横梁与 2×2 HU 细柱都阻断走廊', () => {
  const base = ground(-300, 1000, -200, 200);
  const options = { maxDrop: 1024, jumpUp: 0, maxJumpDistance: 0, maxExpanded: 3000 };
  const beamBoxes = [base, box(175, 185, 52, 66, -200, 200)];
  const beam = run([0, 0, 0], [360, 0, 0], { line: makeTrace(beamBoxes), probe: makeProbe(beamBoxes) }, options);
  assert.notEqual(beam.status, 'found', '中格横梁位于两条水平线之间也必须阻断');
  const poleBoxes = [ground(-300, 1000, -20, 20), box(175, 177, 0, 200, 4, 6)];
  const pole = run([0, 0, 0], [360, 0, 0], { line: makeTrace(poleBoxes), probe: makeProbe(poleBoxes) }, options);
  assert.notEqual(pole.status, 'found', '2×2 细柱不得落在足迹采样间漏过');
});

test('48 HU 台沿下降归为 fall，不再作为直弦 walk', () => {
  const trace = { line: makeTrace([box(-300, 40, -68, 0, -300, 300), box(40, 500, -68, -48, -300, 300)]) };
  const options = { maxDrop: 1024, jumpUp: 0, maxJumpDistance: 0 };
  const search = new ZePathSearch([0, 0, 0], [72, -48, 0], trace, options);
  const net = search.buildReachableNetwork({ includeJumps: false });
  const targetIdx = net.nodes.findIndex(p => Math.abs(p[0] - 72) < 1 && Math.abs(p[1] + 48) < 1);
  assert.ok(targetIdx > 0, '应包含 48 HU 下台节点');
  const edge = net.edges.find(e => e.to === targetIdx && Math.abs(net.nodes[e.from][1]) < 1);
  assert.ok(edge, '下台应产生可达边');
  assert.equal(edge.kind, 'fall', '台沿下落应为 fall 而不是直弦 walk');
});

function routeNetwork(nodeCount, pairs) {
  const nodes = Array.from({ length: nodeCount }, (_, i) => [i * 10, 0, 0]);
  const edges = pairs.map(([from, to]) => ({ from, to, kind: 'walk' }));
  return { nodes, edges, portals: [], startNode: 0, origins: 1, targetReachable: true, complete: true };
}

test('路线结构：分叉→汇合→再分叉生成两段并行分支，死路被裁剪', () => {
  const network = routeNetwork(9, [
    [0, 1], [0, 2], [1, 3], [2, 3],
    [3, 4], [3, 5], [4, 6], [5, 6],
    [1, 7],
  ]);
  const structure = buildZeRouteStructure({ network, target: [60, 0, 0] });
  assert.equal(structure.reachable, true);
  assert.deepEqual(structure.spine, [0, 3, 6]);
  assert.equal(structure.stages.length, 2);
  assert.deepEqual(structure.stages.map(stage => stage.branches.length), [2, 2]);
  assert.ok(structure.stages.every(stage => stage.parallel));
  assert.equal(structure.nodes.includes(7), false, '死路节点不得进入相关路线结构');
  assert.deepEqual(structure.stages[0].branches.map(branch => branch.nodes.slice().sort((a, b) => a - b)), [[1], [2]]);
  assert.deepEqual(structure.stages[1].branches.map(branch => branch.nodes.slice().sort((a, b) => a - b)), [[4], [5]]);
  assert.ok(structure.edges.every(edge => edge.stage >= 0 && edge.branch >= 0), '相关边都应归入阶段分支');
  assert.ok(structure.backbones.length > 0);
  for (const stage of structure.stages) for (const branch of stage.branches) {
    assert.ok(structure.backbones.some(edge => edge.branch === branch.id), '每个分支应有可渲染主干');
  }
});

test('路线结构：走廊必经格点合并为单段，分支边界保留为并行段', () => {
  const network = routeNetwork(7, [
    [0, 1], [1, 2], [2, 3], [2, 4], [3, 5], [4, 5], [5, 6],
  ]);
  const structure = buildZeRouteStructure({ network, target: [60, 0, 0] });
  assert.equal(structure.reachable, true);
  assert.deepEqual(structure.stages.map(stage => [stage.from, stage.to]), [[0, 2], [2, 5], [5, 6]]);
  assert.deepEqual(structure.stages.map(stage => stage.parallel), [false, true, false]);
  assert.deepEqual(structure.stages.map(stage => stage.branches.length), [1, 2, 1]);
});

test('路线结构：传送边作为普通有向边参与分支；无向环不死循环', () => {
  const nodes = [[0, 0, 0], [10, 0, 0], [20, 0, 0], [30, 0, 0], [40, 0, 0]];
  const edges = [
    { from: 0, to: 1, kind: 'walk' }, { from: 1, to: 2, kind: 'walk' },
    { from: 0, to: 3, kind: 'portal' }, { from: 3, to: 4, kind: 'walk' },
    { from: 4, to: 2, kind: 'walk' }, { from: 2, to: 1, kind: 'walk' },
  ];
  const network = { nodes, edges, portals: [], startNode: 0, origins: 1, targetReachable: true, complete: true };
  const structure = buildZeRouteStructure({ network, target: [20, 0, 0] });
  assert.equal(structure.reachable, true);
  assert.equal(structure.stages.length, 1);
  assert.equal(structure.stages[0].parallel, true);
  assert.ok(structure.stages[0].branches.length >= 2);
  assert.ok(structure.edges.some(edge => edge.kind === 'portal' && edge.stage === 0));
  assert.ok(structure.backbones.some(edge => edge.kind === 'portal'), '环区分支主干应覆盖传送路径');
  assert.ok(structure.backbones.length >= 3);
});

function assertBackboneIsSimplePath(structure, stage, branch) {
  const edges = structure.backbones.filter(edge => edge.branch === branch.id);
  assert.ok(edges.length > 0, `分支 ${branch.id} 需要主干`);
  const next = new Map();
  for (const edge of edges) {
    assert.equal(next.has(edge.from), false, `主干节点 ${edge.from} 不应分叉`);
    next.set(edge.from, edge);
  }
  let cur = stage.from; const seen = new Set(); let used = 0;
  while (cur !== stage.to && !seen.has(cur)) {
    seen.add(cur);
    const edge = next.get(cur);
    assert.ok(edge, `主干应在节点 ${cur} 延续到出口 ${stage.to}`);
    cur = edge.to; used++;
  }
  assert.equal(cur, stage.to, '主干必须抵达本段出口');
  assert.equal(used, edges.length, '主干不得含旁路/环边');
}

test('路线结构：双向直走廊不误报并行区，主干只含单向简单路径且保留回边', () => {
  const network = routeNetwork(4, [
    [0, 1], [1, 0], [1, 2], [2, 1], [2, 3], [3, 2],
  ]);
  const structure = buildZeRouteStructure({ network, target: [30, 0, 0] });
  assert.equal(structure.reachable, true);
  assert.equal(structure.stages.length, 1);
  assert.equal(structure.stages[0].parallel, false);
  assert.equal(structure.stages[0].branches.length, 1);
  assert.equal(structure.stages[0].branches[0].kind, 'corridor');
  assert.equal(structure.edges.length, 6, '跨阶段/反向回边不得静默丢弃');
  assert.equal(structure.edges.filter(edge => edge.stage < 0).length, 2);
  assert.equal(structure.backbones.length, 3);
  assert.deepEqual(structure.backbones.map(edge => [edge.from, edge.to]), [[0, 1], [1, 2], [2, 3]]);
  assert.deepEqual(structure.nodes, [0, 1, 2, 3]);
  for (const stage of structure.stages) for (const branch of stage.branches) {
    assertBackboneIsSimplePath(structure, stage, branch);
  }
});

test('路线结构：双向网格的分支节点端点闭合、主干为入口到出口简单路径', () => {
  const coords = []; for (let row = 0; row < 2; row++) for (let col = 0; col < 4; col++) coords.push([col * 10, 0, row * 10]);
  const pairs = [];
  const link = (a, b) => { pairs.push([a, b], [b, a]); };
  for (let row = 0; row < 2; row++) for (let col = 0; col < 4; col++) {
    const i = row * 4 + col;
    if (col + 1 < 4) link(i, i + 1);
    if (row + 1 < 2) link(i, i + 4);
  }
  const network = routeNetwork(coords.length, pairs); network.nodes = coords;
  const structure = buildZeRouteStructure({ network, target: coords[7] });
  assert.equal(structure.reachable, true);
  assert.equal(structure.edges.length, pairs.length, '相关子图边应完整保留');
  for (const stage of structure.stages) {
    for (const branch of stage.branches) {
      assertBackboneIsSimplePath(structure, stage, branch);
      for (const edge of structure.edges) {
        if (edge.stage !== stage.index || edge.branch !== branch.id) continue;
        for (const id of [edge.from, edge.to]) {
          if (id === stage.from || id === stage.to) continue;
          assert.ok(branch.nodes.includes(id), `分支 ${branch.id} 的边端点 ${id} 应在节点闭包内`);
        }
      }
    }
  }
});

test('可达任务 result 幂等，空网/无落脚面不得标 complete', () => {
  const trace = { line: makeTrace([ground(-300, 300, -300, 300), ground(1000, 1400, -300, 300)]) };
  const portal = { triggerIndex: 7, triggerName: 'tp_lr', allowT: true, allowCt: false, teamConfidence: 'explicit', enabled: true, special: false, targetName: 'dest', destinationIndex: 8, destinationName: 'dest', destinationPos: [1200, 0, 0], entryBoxes: [{ mins: [40, -16, -40], maxs: [100, 48, 40] }], origin: [72, 0, 0] };
  const world = { mapName: 'ze_test', isZe: true, revision: 'r1', tSpawns: [], ctSpawns: [], portals: [portal] };
  const job = startZeReachability({ start: [0, 0, 0], goal: [1200, 0, 0], trace, world, navOptions: { jumpUp: 50, maxJumpDistance: 180, jumpApex: 52.5625, jumpGravity: 800, maxDrop: 4096 } });
  job.step(Infinity);
  const first = job.result(); const second = job.result();
  assert.ok(first && second);
  assert.deepEqual(second.edges, first.edges);
  assert.ok(first.edges.some(e => e.kind === 'portal'));
  const empty = startZeReachability({ start: [0, 0, 0], goal: [10, 0, 0], trace: { line: () => [1, 0, 0, 0] }, world, navOptions: { maxDrop: 4096 } });
  empty.step(Infinity);
  assert.equal(empty.result()?.complete ?? false, false, '找不到起点时应标不完整');
});

test('目标可达校验真实连通：墙后与高台不再仅凭 132/96 HU 邻近误判', () => {
  const wallTrace = { line: makeTrace([ground(-300, 300, -200, 200), box(40, 50, 0, 200, -200, 200)]) };
  const options = { jumpUp: 50, maxJumpDistance: 180, jumpApex: 52.5625, jumpGravity: 800, maxDrop: 4096 };
  const wallWorld = { mapName: 'ze_test', isZe: true, revision: 'r', tSpawns: [], ctSpawns: [], portals: [] };
  const wallNet = buildZeReachableNetwork({ start: [0, 0, 0], goal: [130, 0, 0], trace: wallTrace, world: wallWorld, navOptions: options, radius: 512 });
  assert.equal(isZeTargetReachable(wallNet, [130, 0, 0]), true, '旧邻近口径会误判墙后目标');
  assert.equal(isZeTargetReachable(wallNet, [130, 0, 0], wallTrace, options), false, '有 trace 时墙后目标应不可达');
  const ledgeTrace = { line: makeTrace([ground(-300, 300, -200, 200), box(100, 220, 0, 80, -200, 200)]) };
  const ledgeNet = buildZeReachableNetwork({ start: [0, 0, 0], goal: [120, 80, 0], trace: ledgeTrace, world: wallWorld, navOptions: options, radius: 512 });
  assert.equal(isZeTargetReachable(ledgeNet, [120, 80, 0], ledgeTrace, options), false, '高 80 HU 台沿目标不能因竖直容差误判可达');
});

test('传送入口需真实接触：隔墙触发盒与悬空 90 HU 触发盒不并入出口', () => {
  const baseOptions = { jumpUp: 50, maxJumpDistance: 180, jumpApex: 52.5625, jumpGravity: 800, maxDrop: 4096 };
  const world = { mapName: 'ze_test', isZe: true, revision: 'r', tSpawns: [], ctSpawns: [], portals: [] };
  const makePortal = (box) => ({ triggerIndex: 7, triggerName: 'tp_wall', allowT: true, allowCt: false, teamConfidence: 'explicit', enabled: true, special: false, targetName: 'dest', destinationIndex: 8, destinationName: 'dest', destinationPos: [1000, 0, 0], entryBoxes: [box], origin: [45, 0, 0] });
  const walled = { line: makeTrace([ground(-300, 300, -300, 300), box(10, 15, 0, 200, -300, 300)]) };
  const p1 = makePortal({ mins: [30, -16, -40], maxs: [60, 48, 40] });
  const r1 = buildZeReachableNetwork({ start: [0, 0, 0], goal: [1000, 0, 0], trace: walled, world: { ...world, portals: [p1] }, navOptions: baseOptions, radius: 512 });
  assert.equal(r1.portals.length, 0, '隔墙触发盒不应并入出口');
  const open = { line: makeTrace([ground(-300, 1200, -300, 300)]) };
  const p2 = makePortal({ mins: [30, 90, -40], maxs: [60, 130, 40] });
  const r2 = buildZeReachableNetwork({ start: [0, 0, 0], goal: [1000, 0, 0], trace: open, world: { ...world, portals: [p2] }, navOptions: baseOptions, radius: 512 });
  assert.equal(r2.portals.length, 0, '玩家身体高度碰不到的悬空触发盒不应并入');
});
