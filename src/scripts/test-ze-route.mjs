/** ZE 僵尸进攻路线纯逻辑单测：动态 T 传送跟踪、人类目标选择与分块网格寻路。 */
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
const tmpDir = mkdtempSync(path.join(tmpdir(), 'websurf-ze-route-'));
process.on('exit', () => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });
const built = await esbuild.build({
  stdin: {
    contents: "export * from './ze-route.ts'; export { createZeRouteSession } from './ze-route-session.ts';",
    resolveDir: path.join(root, 'src/ts-shared/gameplay/ze-route'),
  },
  bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent',
});
const outFile = path.join(tmpDir, 'ze-route.mjs');
writeFileSync(outFile, built.outputFiles[0].text, 'utf8');
const route = await import(pathToFileURL(outFile).href);
const { isZeMapName, isZeMap, ZeAnchorTracker, collectZeHumanTargets, ZePathSearch, zePolylineLength } = route;

function mockEntity(index, classname, opts = {}) {
  const kv = Object.fromEntries(Object.entries(opts.keys ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    index, classname, targetname: opts.targetname ?? '', origin: opts.origin ?? [0, 0, 0],
    disabled: !!opts.disabled, markedForDeletion: !!opts.markedForDeletion,
    getRaw(key) { return kv[String(key).toLowerCase()]; },
    get(key) { return kv[String(key).toLowerCase()]; },
    getNumber(key, fallback = 0) { const n = Number(kv[String(key).toLowerCase()]); return Number.isFinite(n) ? n : fallback; },
  };
}
function buildMap(initial = {}) {
  const filterT = mockEntity(1, 'filter_activator_team', { targetname: 'filter_T', keys: { filterteam: 2 }, origin: [0, 0, 0] });
  const filterCt = mockEntity(2, 'filter_activator_team', { targetname: 'filter_CT', keys: { filterteam: 3 }, origin: [0, 0, 0] });
  const dest1 = mockEntity(3, 'info_teleport_destination', { targetname: 'desti_stage01', origin: [200, 0, 200], keys: { targetname: 'desti_stage01' } });
  const dest2 = mockEntity(4, 'info_teleport_destination', { targetname: 'desti_stage02', origin: [800, 0, 800], keys: { targetname: 'desti_stage02' } });
  const tSpawn = mockEntity(5, 'info_player_terrorist', { origin: [100, 0, 100] });
  const ctSpawn = mockEntity(6, 'info_player_counterterrorist', { origin: [500, 0, 500] });
  const tp1 = mockEntity(7, 'trigger_teleport', {
    targetname: 'tp_stage01_t', origin: [50, 0, 50], disabled: !(initial.tp1),
    keys: { filtername: 'filter_T', target: 'desti_stage01', startdisabled: initial.tp1 ? 0 : 1 },
  });
  const tp2 = mockEntity(8, 'trigger_teleport', {
    targetname: 'tp_stage02_t', origin: [50, 0, 50], disabled: !(initial.tp2),
    keys: { filtername: 'filter_T', target: 'desti_stage02', startdisabled: initial.tp2 ? 0 : 1 },
  });
  const ctTp = mockEntity(9, 'trigger_teleport', {
    targetname: 'tp_stage01_ct', origin: [50, 0, 50], disabled: !(initial.ct1),
    keys: { filtername: 'filter_CT', target: 'desti_stage01', startdisabled: initial.ct1 ? 0 : 1 },
  });
  return { entities: [filterT, filterCt, dest1, dest2, tSpawn, ctSpawn, tp1, tp2, ctTp], filterT, filterCt, dest1, dest2, tSpawn, ctSpawn, tp1, tp2, ctTp };
}

test('ZE 会话重开取消分片任务，重建锚点，卸载后不再推进', () => {
  const m = buildMap();
  const jobs = [];
  const session = route.createZeRouteSession({
    getGameplay: () => ({ system: { entList: m }, playerTeam: 2, playerAlive: true }),
    getPhys: () => ({ debug_line_trace: () => [] }),
    getMapName: () => 'ze_test',
    getPlayerState: () => ({ posX: 100, posY: 0, posZ: 100 }),
  }, () => {
    const job = { steps: 0, cancelled: 0, progress: {}, step() { this.steps++; return false; }, cancel() { this.cancelled++; } };
    jobs.push(job);
    return job;
  });
  assert.equal(session.step(0).tAnchor.kind, 't-spawn');
  session.step(10);
  assert.equal(jobs.length, 1);
  m.tp1.disabled = false;
  assert.equal(session.step(500).tAnchor.kind, 't-teleport');
  assert.equal(jobs[0].cancelled, 1);
  session.reset();
  assert.equal(jobs[1].cancelled, 1);
  assert.equal(session.step(501).tAnchor.kind, 't-spawn');
  assert.equal(jobs[1].steps, 1);
  session.dispose();
  session.dispose();
  assert.equal(session.step(2000).visible, false);
  assert.equal(jobs.length, 3);
  assert.equal(jobs[2].cancelled, 1);
});

test('isZeMapName 识别 ze_/路径/非 ZE 地图', () => {
  assert.equal(isZeMapName('ze_grau_s3_2'), true);
  assert.equal(isZeMapName('maps\\ze_cursed_bear_tales_v1_2.bsp'), true);
  assert.equal(isZeMapName('surf_boreas'), false);
  assert.equal(isZeMapName('surf_ze_edition'), false);
  assert.equal(isZeMap('', buildMap().entities), true);
  assert.equal(isZeMap('surf_ze_test', buildMap().entities), false);
});

test('ZeAnchorTracker 实时跟随 T 传送启用、落点移动与回退', () => {
  const m = buildMap();
  const tracker = new ZeAnchorTracker();
  const player = { pos: [100, 0, 100], team: 2, alive: true };
  let scan = tracker.update(m.entities, player, 'ze_test');
  assert.equal(scan.isZe, true);
  assert.equal(scan.tAnchor.kind, 't-spawn');
  assert.deepEqual(scan.tAnchor.pos, [100, 0, 100]);
  assert.equal(scan.tChanged, true);
  assert.equal(scan.ctAnchors.at(-1).kind, 'ct-spawn');
  // 开局常开的传送区不算激活，起点仍是 T 出生点
  const initiallyOn = buildMap({ tp1: true });
  const tracker2 = new ZeAnchorTracker();
  const first = tracker2.update(initiallyOn.entities, player, 'ze_test');
  assert.equal(first.tAnchor.kind, 't-spawn');
  // 阶段传送 Enable → 起点切换到落点
  m.tp1.disabled = false;
  scan = tracker.update(m.entities, player, 'ze_test');
  assert.equal(scan.tAnchor.kind, 't-teleport');
  assert.equal(scan.tAnchor.label, 'desti_stage01');
  assert.deepEqual(scan.tAnchor.pos, [200, 0, 200]);
  assert.equal(scan.tChanged, true);
  // 落点坐标运行期被 AddOutput origin 改写 → 起点坐标跟着变
  m.dest1.origin = [260, 0, 240];
  scan = tracker.update(m.entities, player, 'ze_test');
  assert.deepEqual(scan.tAnchor.pos, [260, 0, 240]);
  assert.equal(scan.tChanged, true);
  // 第二轮阶段传送启用 → 切到更晚激活的落点；禁用后回退到仍启用的上一落点
  m.tp2.disabled = false;
  scan = tracker.update(m.entities, player, 'ze_test');
  assert.equal(scan.tAnchor.label, 'desti_stage02');
  m.tp2.disabled = true;
  scan = tracker.update(m.entities, player, 'ze_test');
  assert.equal(scan.tAnchor.kind, 't-teleport');
  assert.equal(scan.tAnchor.label, 'desti_stage01');
  m.tp1.disabled = true;
  scan = tracker.update(m.entities, player, 'ze_test');
  assert.equal(scan.tAnchor.kind, 't-spawn');
  // T 玩家实际被传送到落点 → 起点跟随玩家落点
  scan = tracker.update(m.entities, { pos: [800, 0, 800], team: 2, alive: true }, 'ze_test');
  assert.equal(scan.tAnchor.kind, 't-player');
  assert.equal(scan.tAnchor.label, 'desti_stage02');
  // 新实体数组（回合/关卡重载）→ 清空激活序列，重新以出生点为起点
  m.tp1.disabled = false;
  const reset = buildMap({ tp1: true });
  scan = tracker.update(reset.entities, { pos: [100, 0, 100], team: 2, alive: true }, 'ze_test');
  assert.equal(scan.tAnchor.kind, 't-spawn');
  // CT 传送启用后作为人类目标候选
  reset.ctTp.disabled = false;
  scan = tracker.update(reset.entities, { pos: [100, 0, 100], team: 2, alive: true }, 'ze_test');
  assert.equal(scan.ctAnchors[0].kind, 'ct-teleport');
  assert.equal(scan.ctAnchors[0].label, 'desti_stage01');
});

test('collectZeHumanTargets 只选存活 CT，本地玩家优先', () => {
  const entities = [
    mockEntity(10, 'player', { origin: [10, 0, 10], keys: { teamnum: 3, health: 100 } }),
    mockEntity(11, 'player', { targetname: 'ct_bot', origin: [110, 0, 10], keys: { teamnum: 3, health: 80 } }),
    mockEntity(12, 'player', { targetname: 'dead_bot', origin: [120, 0, 10], keys: { teamnum: 3, health: 0 } }),
    mockEntity(13, 'player', { targetname: 't_bot', origin: [130, 0, 10], keys: { teamnum: 2, health: 999 } }),
  ];
  const asCt = collectZeHumanTargets(entities, { pos: [10, 0, 10], team: 3, alive: true, entityIndex: 10 });
  assert.deepEqual(asCt.map(t => t.label), ['当前人类（玩家）', 'ct_bot']);
  const asT = collectZeHumanTargets(entities, { pos: [20, 0, 20], team: 2, alive: true, entityIndex: 20 });
  assert.deepEqual(asT.map(t => t.label), ['人类 #10', 'ct_bot']);
  const dead = collectZeHumanTargets(entities, { pos: [20, 0, 20], team: 3, alive: false, entityIndex: 20 });
  assert.deepEqual(dead.map(t => t.label), ['人类 #10', 'ct_bot']);
});

/** 假碰撞世界：一条沿 X 轴的长走廊（地面 y=0，墙在 x=500..520 可开关）。 */
function makeCorridorTrace(blocked = false) {
  const INSIDE = (x, z) => x >= -200 && x <= 1400 && z >= -130 && z <= 330;
  return (sx, sy, sz, ex, ey, ez) => {
    const vertical = Math.abs(sx - ex) < 1e-6 && Math.abs(sz - ez) < 1e-6;
    if (vertical) {
      if (sy > ey) {
        if (!INSIDE(sx, sz)) return [1, 0, 0, 0];
        const frac = (sy - 0) / (sy - ey);
        return frac > 0 && frac < 1 ? [frac, 0, 1, 0] : [1, 0, 0, 0];
      }
      return [1, 0, 0, 0]; // 上方净空
    }
    if (blocked) {
      const minX = Math.min(sx, ex); const maxX = Math.max(sx, ex);
      const z = (sz + ez) / 2;
      if (maxX >= 500 && minX <= 520 && z > -130 && z < 330) return [0.5, -1, 0, 0];
    }
    if (!INSIDE(sx, sz) || !INSIDE(ex, ez)) return [0.2, -1, 0, 0];
    return [1, 0, 0, 0];
  };
}

test('ZePathSearch 分帧找到走廊路线并落到地面', () => {
  const trace = makeCorridorTrace(false);
  const search = new ZePathSearch([10, 30, 0], [1020, 20, 0], { line: trace });
  const first = search.step(5);
  assert.equal(first.status, 'searching');
  assert.ok(first.expanded > 0 && first.expanded <= 5);
  const path = search.runSync();
  assert.ok(path && path.length === 2, '直线走廊只保留起终点');
  assert.equal(search.status, 'found');
  assert.ok(Math.abs(path[0][1]) < 1e-6 && Math.abs(path.at(-1)[1]) < 1e-6);
  const clean = p => p.map(v => (Math.abs(v) < 1e-5 ? 0 : +v.toFixed(6)));
  assert.deepEqual(clean(path[0]), [10, 0, 0]);
  assert.deepEqual(clean(path[1]), [1020, 0, 0]);
  assert.ok(Math.abs(path.at(-1)[0] - 1020) < 1e-6);
  assert.ok(zePolylineLength(path) >= 1010 && zePolylineLength(path) < 1500);
  assert.deepEqual(search.snapshot().path, path);
});

/** L 形走廊假世界：沿 X 向右再沿 Z 向上拐，外侧/内侧缺口不可走。 */
function makeLTrace() {
  const INSIDE = (x, z) => (x >= -200 && x <= 760 && z >= -130 && z <= 130)
    || (x >= 470 && x <= 760 && z >= -130 && z <= 620);
  return (sx, sy, sz, ex, ey, ez) => {
    const vertical = Math.abs(sx - ex) < 1e-6 && Math.abs(sz - ez) < 1e-6;
    if (vertical) {
      if (sy > ey) {
        if (!INSIDE(sx, sz)) return [1, 0, 0, 0];
        const frac = (sy - 0) / (sy - ey);
        return frac > 0 && frac < 1 ? [frac, 0, 1, 0] : [1, 0, 0, 0];
      }
      return [1, 0, 0, 0];
    }
    const steps = Math.max(1, Math.ceil(Math.hypot(ex - sx, ez - sz) / 6));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (!INSIDE(sx + (ex - sx) * t, sz + (ez - sz) * t)) return [0.5, -1, 0, 0];
    }
    return [1, 0, 0, 0];
  };
}

test('ZePathSearch 拐点最少：L 形走廊只保留起终点与一个必要拐点', () => {
  const trace = makeLTrace();
  const search = new ZePathSearch([10, 0, 0], [585, 0, 480], { line: trace }, { maxExpanded: 4000 });
  const path = search.runSync();
  assert.ok(path, 'L 形走廊应找到路线');
  assert.equal(path.length, 3, '只允许一个必要拐点，不能保留每个网格点');
  const corner = path[1];
  const clean = p => p.map(v => (Math.abs(v) < 1e-5 ? 0 : +v.toFixed(6)));
  assert.deepEqual(clean(path[0]), [10, 0, 0]);
  assert.deepEqual(clean(path[2]), [585, 0, 480]);
  assert.ok((corner[0] >= 470 || corner[2] <= 130) && corner[0] <= 760 && corner[2] <= 620, `拐点必须留在 L 形通道内，不能切过缺口: ${JSON.stringify(corner)}`);
  assert.ok(zePolylineLength(path) > Math.hypot(575, 480), '路径长度不能短于穿墙直线');
});

test('ZePathSearch 遇到封死通道返回失败并保留搜索进度', () => {
  const search = new ZePathSearch([10, 0, 0], [1020, 0, 0], { line: makeCorridorTrace(true) });
  const path = search.runSync();
  assert.equal(path, null);
  assert.equal(search.status, 'failed');
  assert.ok(search.expanded > 0);
  assert.equal(search.snapshot().path, null);
});

test('ZePathSearch 起终点无落脚面时直接失败，不伪造路线', () => {
  const emptyTrace = () => [1, 0, 0, 0];
  const search = new ZePathSearch([0, 0, 0], [500, 0, 0], { line: emptyTrace });
  assert.equal(search.status, 'failed');
  assert.equal(search.snapshot().path, null);
  assert.equal(search.step(100).status, 'failed');
});

test('collectZeHumanTargets 读取运行期 teamnum/health 字段', () => {
  const bot = { index: 30, classname: 'player', targetname: 'runtime_ct', origin: [80, 0, 80], getRaw() { return undefined; }, get(key) { return key === 'teamnum' ? 3 : key === 'health' ? 100 : undefined; } };
  const dead = { index: 31, classname: 'player', targetname: 'dead_ct', origin: [90, 0, 90], getRaw(key) { return key === 'health' ? '100' : undefined; }, get(key) { return key === 'teamnum' ? 3 : key === 'health' ? 0 : undefined; } };
  const out = collectZeHumanTargets([bot, dead], null);
  assert.deepEqual(out.map(t => t.label), ['runtime_ct']);
});
