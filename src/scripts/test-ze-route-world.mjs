/** ZE 运行期世界快照单测：阵营过滤、命名目标、AddOutput 动态改写、特殊传送、入口盒与 revision 稳定性。 */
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
const tmpDir = mkdtempSync(path.join(tmpdir(), 'websurf-ze-route-world-'));
process.on('exit', () => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });
const built = await esbuild.build({
  entryPoints: [path.join(root, 'src/ts-shared/gameplay/ze-route/ze-route-world.ts')],
  bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent',
});
const outFile = path.join(tmpDir, 'ze-route-world.mjs');
writeFileSync(outFile, built.outputFiles[0].text, 'utf8');
const { scanZeWorld, isZeMapName } = await import(pathToFileURL(outFile).href);

/**
 * 模拟真实 Entity：原始键值保存在 raw，运行期字段（AddOutput/输入写入）保存在 fields。
 * get() 优先返回运行期字段，再退回原始键值；getRaw() 始终只反映地图原文。
 */
function mockEntity(index, classname, opts = {}) {
  const raw = new Map();
  for (const [k, v] of Object.entries(opts.keys ?? {})) raw.set(k.toLowerCase(), String(v));
  const fields = new Map();
  for (const [k, v] of Object.entries(opts.fields ?? {})) fields.set(k.toLowerCase(), v);
  const entity = {
    index,
    classname,
    targetname: opts.targetname ?? '',
    origin: opts.origin ? [...opts.origin] : [0, 0, 0],
    angles: opts.angles ? [...opts.angles] : [0, 0, 0],
    disabled: !!opts.disabled,
    triggerSolidFlag: opts.triggerSolidFlag ?? true,
    markedForDeletion: !!opts.markedForDeletion,
    getRaw(key) { return raw.get(String(key).toLowerCase()); },
    get(key) {
      const k = String(key).toLowerCase();
      if (fields.has(k)) return fields.get(k);
      if (k === 'targetname') return entity.targetname;
      return raw.get(k);
    },
    getNumber(key, fallback = 0) {
      const v = entity.get(key);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        if (Number.isFinite(n)) return n;
      }
      return fallback;
    },
    /** 模拟 AddOutput/输入写入运行期字段（不改地图原始键值）。 */
    setField(key, value) { fields.set(String(key).toLowerCase(), value); },
  };
  if (opts.volumes !== undefined) entity.volumes = opts.volumes;
  return entity;
}

function portalByIndex(snapshot, index) {
  return snapshot.portals.find((p) => p.triggerIndex === index);
}

function teamWorld() {
  const filterT = mockEntity(1, 'filter_activator_team', { targetname: 'filter_T', keys: { filterteam: 2 } });
  const filterCt = mockEntity(2, 'filter_activator_team', { targetname: 'filter_CT', keys: { filterteam: 3 } });
  const filterOther = mockEntity(3, 'filter_activator_team', { targetname: 'filter_spec', keys: { filterteam: 1 } });
  const filterByTeamnum = mockEntity(4, 'filter_activator_team', { targetname: 'filter_num', fields: { filterteam: 0 }, keys: { teamnum: 2 } });
  const filterPriority = mockEntity(5, 'filter_activator_team', { targetname: 'filter_T_prio', keys: { filterteam: 3, teamnum: 2 } });
  const filterName = mockEntity(6, 'filter_activator_name', { targetname: 'filter_named', keys: { filtername: '!player' } });
  const filterNoTeam = mockEntity(7, 'filter_activator_team', { targetname: 'filter_empty', fields: { filterteam: 0 } });
  const dest = mockEntity(20, 'info_target', { targetname: 'dest_main', origin: [300, 0, 300] });
  const tp = (index, name, keys = {}) => mockEntity(index, 'trigger_teleport', {
    targetname: name, origin: [10, 0, 10], keys: { target: 'dest_main', ...keys },
  });
  const entities = [
    filterT, filterCt, filterOther, filterByTeamnum, filterPriority, filterName, filterNoTeam, dest,
    tp(30, 'tp_t', { filtername: 'filter_T' }),
    tp(31, 'tp_ct', { filtername: 'filter_CT' }),
    tp(32, 'tp_other', { filtername: 'filter_spec' }),
    tp(33, 'tp_teamnum', { filtername: 'filter_num' }),
    tp(34, 'tp_prio', { filtername: 'filter_T_prio' }),
    tp(35, 'tp_named', { filtername: 'filter_named' }),
    tp(36, 'tp_empty', { filtername: 'filter_empty' }),
    tp(37, 'tp_missing_filter', { filtername: 'filter_nowhere' }),
    tp(38, 'tp_no_filter'),
    tp(39, 'teleport_t_stage', { target: 'dest_ct_stage' }),
    tp(40, 'tp_weak_human', { filtername: 'filter_human' }),
    tp(41, 'tp_weak_zm', { filtername: 'filter_zm' }),
    tp(42, 'tp_weak_ct', { filtername: 'filter_ct' }),
    tp(43, 'tp_weak_unknown', { filtername: 'filter_mystery' }),
    tp(44, 'tp_weak_ct_name', { filtername: 'filter_ct_weak' }),
  ];
  return { entities };
}

test('isZeMapName 识别 ZE 地图名并排除 surf/非 ZE', () => {
  assert.equal(isZeMapName('ze_grau_s3_2'), true);
  assert.equal(isZeMapName('  ZE_CURSED_BEAR_TALES_V1_2  '), true);
  assert.equal(isZeMapName('maps\\ze_cursed_bear_tales_v1_2.bsp'), true);
  assert.equal(isZeMapName('maps/ze_test.BSP'), true);
  assert.equal(isZeMapName('surf_boreas'), false);
  assert.equal(isZeMapName('surf_ze_edition'), false);
  assert.equal(isZeMapName('de_dust2'), false);
  assert.equal(isZeMapName(''), false);
});

test('isZe 来自地图名；空地图名时按 T/CT 传送实体回退判定', () => {
  const named = scanZeWorld([], 'ze_grau_s3_2');
  assert.equal(named.isZe, true);
  assert.equal(named.mapName, 'ze_grau_s3_2');
  assert.equal(scanZeWorld([], 'de_dust2').isZe, false);
  assert.equal(scanZeWorld(teamWorld().entities, 'surf_ze_edition').isZe, false);

  const explicit = teamWorld().entities.filter((e) => e.index === 1 || e.index === 2 || e.index === 20 || e.index === 30 || e.index === 31);
  assert.equal(scanZeWorld(explicit, '').isZe, true);
  const onlyT = explicit.filter((e) => e.index !== 2 && e.index !== 31);
  assert.equal(scanZeWorld(onlyT, '').isZe, false);
  const unknownOnly = teamWorld().entities.filter((e) => e.index === 20 || e.index === 38);
  assert.equal(scanZeWorld(unknownOnly, '').isZe, false);
});

test('tSpawns/ctSpawns 保持实体顺序并跳过删除/非法 origin', () => {
  const entities = [
    mockEntity(1, 'info_player_counterterrorist', { origin: [100, 0, 100] }),
    mockEntity(2, 'info_player_terrorist', { origin: [10, 0, 10] }),
    mockEntity(3, 'info_player_terrorist', { origin: [NaN, 0, 0] }),
    mockEntity(4, 'info_player_terrorist', { origin: [30, 0, 30], markedForDeletion: true }),
    mockEntity(5, 'info_player_terrorist', { origin: [20, 0, 20] }),
    mockEntity(6, 'info_player_counterterrorist', { origin: [200, 0, 200] }),
    mockEntity(7, 'info_player_counterterrorist', { origin: [201, 202] }),
    mockEntity(8, 'info_player_start', { origin: [0, 0, 0] }),
  ];
  const snap = scanZeWorld(entities, 'ze_spawns');
  assert.deepEqual(snap.tSpawns, [[10, 0, 10], [20, 0, 20]]);
  assert.deepEqual(snap.ctSpawns, [[100, 0, 100], [200, 0, 200]]);
  entities[1].origin[0] = 999;
  assert.deepEqual(snap.tSpawns[0], [10, 0, 10]);
});

test('显式 filter_activator_team 的 filterteam/teamnum 优先', () => {
  const snap = scanZeWorld(teamWorld().entities, 'ze_team');
  const t = portalByIndex(snap, 30);
  assert.equal(t.allowT, true);
  assert.equal(t.allowCt, false);
  assert.equal(t.teamConfidence, 'explicit');

  const ct = portalByIndex(snap, 31);
  assert.equal(ct.allowT, false);
  assert.equal(ct.allowCt, true);
  assert.equal(ct.teamConfidence, 'explicit');

  const other = portalByIndex(snap, 32);
  assert.equal(other.allowT, false);
  assert.equal(other.allowCt, false);
  assert.equal(other.teamConfidence, 'explicit');

  const byTeamnum = portalByIndex(snap, 33);
  assert.equal(byTeamnum.allowT, true);
  assert.equal(byTeamnum.allowCt, false);
  assert.equal(byTeamnum.teamConfidence, 'explicit');

  const prio = portalByIndex(snap, 34);
  assert.equal(prio.allowT, false);
  assert.equal(prio.allowCt, true);
  assert.equal(prio.teamConfidence, 'explicit');
});

test('无 filter 或无法判定时 allowT/allowCt 均为 true 且 unknown', () => {
  const snap = scanZeWorld(teamWorld().entities, 'ze_team');
  for (const index of [35, 36, 37, 38, 39, 43]) {
    const portal = portalByIndex(snap, index);
    assert.ok(portal, 'portal #' + index);
    assert.equal(portal.allowT, true, '#' + index + ' allowT');
    assert.equal(portal.allowCt, true, '#' + index + ' allowCt');
    assert.equal(portal.teamConfidence, 'unknown', '#' + index + ' confidence');
  }
});

test('常见 filter_T/filter_zm/filter_human 名称仅作弱回退', () => {
  const snap = scanZeWorld(teamWorld().entities, 'ze_team');
  for (const index of [40, 41, 44]) {
    const portal = portalByIndex(snap, index);
    assert.equal(portal.teamConfidence, 'unknown', '#' + index + ' 弱回退仍为 unknown');
  }
  assert.deepEqual([portalByIndex(snap, 40).allowT, portalByIndex(snap, 40).allowCt], [false, true]);
  assert.deepEqual([portalByIndex(snap, 41).allowT, portalByIndex(snap, 41).allowCt], [true, false]);
  assert.deepEqual([portalByIndex(snap, 44).allowT, portalByIndex(snap, 44).allowCt], [false, true]);
  // 同名 filter 实体存在且为显式 team filter 时，以实体值为准（explicit）。
  const resolved = portalByIndex(snap, 42);
  assert.equal(resolved.allowCt, true);
  assert.equal(resolved.allowT, false);
  assert.equal(resolved.teamConfidence, 'explicit');
});

test('目标解析覆盖任意类别命名实体（info_target/point_spotlight/path_track 等）', () => {
  const infoTarget = mockEntity(1, 'info_target', { targetname: 'Dest_A', origin: [10, 20, 30] });
  const spotlight = mockEntity(2, 'point_spotlight', { targetname: 'spot_b', origin: [40, 50, 60] });
  const pathTrack = mockEntity(3, 'path_track', { targetname: 'track_c', origin: [70, 80, 90] });
  const destination = mockEntity(4, 'info_teleport_destination', { targetname: 'plain_d', origin: [1, 2, 3] });
  const disabledTarget = mockEntity(5, 'info_target', { targetname: 'off_target', origin: [5, 6, 7], disabled: true });
  const deletedDup = mockEntity(6, 'info_target', { targetname: 'dup', origin: [900, 0, 0], markedForDeletion: true });
  const invalidDup = mockEntity(7, 'info_target', { targetname: 'dup', origin: [Infinity, 0, 0] });
  const liveDup = mockEntity(8, 'func_door', { targetname: 'DUP', origin: [111, 222, 333] });
  const triggers = [
    ['dest_a', 1], ['SPOT_B', 2], ['track_c', 3], ['plain_d', 4], ['off_target', 5],
    ['dup', 8], ['missing_dest', null], ['', null],
  ].map(([target, expected], i) => {
    const e = mockEntity(100 + i, 'trigger_teleport', { targetname: 'tp_' + i, origin: [0, 0, 0], keys: { target } });
    e.expectedDest = expected;
    return e;
  });
  const entities = [infoTarget, spotlight, pathTrack, destination, disabledTarget, deletedDup, invalidDup, liveDup, ...triggers];
  const snap = scanZeWorld(entities, 'ze_targets');
  triggers.forEach((trigger, i) => {
    const portal = portalByIndex(snap, trigger.index);
    const expected = trigger.expectedDest;
    if (expected === null) {
      assert.equal(portal.destinationIndex, null, 'tp_' + i);
      assert.equal(portal.destinationPos, null, 'tp_' + i);
      assert.equal(portal.destinationName, portal.targetName, 'tp_' + i + ' 名称回退到 target');
    } else {
      assert.equal(portal.destinationIndex, expected, 'tp_' + i + ' destinationIndex');
      assert.ok(portal.destinationPos, 'tp_' + i + ' destinationPos');
    }
  });
  assert.deepEqual(portalByIndex(snap, 101).destinationPos, [40, 50, 60]);
  assert.equal(portalByIndex(snap, 101).destinationName, 'spot_b');
  assert.equal(portalByIndex(snap, 105).destinationIndex, 8, '重复名取首个存活且 origin 有限的实体');
  assert.equal(portalByIndex(snap, 106).destinationName, 'missing_dest');
  assert.equal(portalByIndex(snap, 102).destinationPos.length, 3);
});

test('AddOutput 改写 target/origin 后即时生效且 revision 变化', () => {
  const dest1 = mockEntity(1, 'info_target', { targetname: 'dest_1', origin: [100, 0, 100] });
  const dest2 = mockEntity(2, 'point_spotlight', { targetname: 'dest_2', origin: [900, 0, 900] });
  const trigger = mockEntity(3, 'trigger_teleport', {
    targetname: 'tp_stage', origin: [10, 0, 10], keys: { target: 'dest_1' },
    volumes: [{ mins: [-16, 0, -16], maxs: [16, 64, 16] }],
  });
  const entities = [dest1, dest2, trigger];
  const first = scanZeWorld(entities, 'ze_addoutput');
  const p1 = portalByIndex(first, 3);
  assert.equal(p1.targetName, 'dest_1');
  assert.equal(p1.destinationIndex, 1);
  assert.deepEqual(p1.destinationPos, [100, 0, 100]);

  trigger.setField('target', 'dest_2');
  assert.equal(trigger.getRaw('target'), 'dest_1', '原始键值仍是旧目标');
  const second = scanZeWorld(entities, 'ze_addoutput');
  const p2 = portalByIndex(second, 3);
  assert.equal(p2.targetName, 'dest_2');
  assert.equal(p2.destinationIndex, 2);
  assert.equal(p2.destinationName, 'dest_2');
  assert.deepEqual(p2.destinationPos, [900, 0, 900]);
  assert.notEqual(second.revision, first.revision);

  dest2.origin = [950, 25, 970];
  const third = scanZeWorld(entities, 'ze_addoutput');
  assert.deepEqual(portalByIndex(third, 3).destinationPos, [950, 25, 970]);
  assert.notEqual(third.revision, second.revision);

  trigger.setField('target', '');
  const cleared = scanZeWorld(entities, 'ze_addoutput');
  assert.equal(portalByIndex(cleared, 3).targetName, '');
  assert.equal(portalByIndex(cleared, 3).destinationIndex, null);
  assert.equal(portalByIndex(cleared, 3).destinationPos, null);
  assert.notEqual(cleared.revision, third.revision);
});

test('Enable/Disable 反映到 enabled，删除的触发器不进 portals，trigger_teleport* 变体都纳入', () => {
  const dest = mockEntity(1, 'info_target', { targetname: 'dest', origin: [50, 0, 50] });
  const disabled = mockEntity(2, 'trigger_teleport', { targetname: 'tp_off', disabled: true, keys: { target: 'dest' } });
  const relative = mockEntity(3, 'trigger_teleport_relative', { targetname: 'tp_rel', keys: { target: 'dest' } });
  const random = mockEntity(4, 'trigger_teleport_random', { targetname: 'tp_rand', keys: { target: 'dest' } });
  const deleted = mockEntity(5, 'trigger_teleport', { targetname: 'tp_dead', markedForDeletion: true, keys: { target: 'dest' } });
  const unrelated = mockEntity(6, 'trigger_push', { targetname: 'tp_push', keys: { target: 'dest' } });
  const entities = [dest, disabled, relative, random, deleted, unrelated];
  const snap = scanZeWorld(entities, 'ze_enable');
  assert.deepEqual(snap.portals.map((p) => p.triggerIndex), [2, 3, 4]);
  assert.equal(portalByIndex(snap, 2).enabled, false);
  assert.equal(portalByIndex(snap, 2).triggerName, 'tp_off');
  assert.equal(portalByIndex(snap, 3).enabled, true);
  assert.equal(portalByIndex(snap, 4).enabled, true);

  disabled.disabled = false;
  const enabledSnap = scanZeWorld(entities, 'ze_enable');
  assert.equal(portalByIndex(enabledSnap, 2).enabled, true);
  assert.notEqual(enabledSnap.revision, snap.revision);

  relative.markedForDeletion = true;
  const afterDelete = scanZeWorld(entities, 'ze_enable');
  assert.deepEqual(afterDelete.portals.map((p) => p.triggerIndex), [2, 4]);
  assert.notEqual(afterDelete.revision, enabledSnap.revision);
});

test('entryBoxes 取实体 volumes 的 mins/maxs，缺失时以 origin 生成 24 HU 盒', () => {
  const volumes = [
    { mins: [-20, 0, -24], maxs: [20, 96, 24], planes: [] },
    { mins: [100, 0, 100], maxs: [128, 16, 128], planes: [] },
  ];
  const withBoxes = mockEntity(1, 'trigger_teleport', { origin: [0, 0, 0], volumes, keys: { target: 'dest' } });
  const without = mockEntity(2, 'trigger_teleport', { origin: [5, 10, 15], keys: { target: 'dest' } });
  const empty = mockEntity(3, 'trigger_teleport', { origin: [-7, 2, 4], volumes: [], keys: { target: 'dest' } });
  const invalid = mockEntity(4, 'trigger_teleport', { origin: [1, 2, 3], volumes: [{ mins: [NaN, 0, 0], maxs: [1, 1, 1] }], keys: { target: 'dest' } });
  const snap = scanZeWorld([withBoxes, without, empty, invalid], 'ze_boxes');
  const p1 = portalByIndex(snap, 1);
  assert.equal(p1.entryBoxes.length, 2);
  assert.deepEqual(p1.entryBoxes[0], { mins: [-20, 0, -24], maxs: [20, 96, 24] });
  assert.deepEqual(p1.entryBoxes[1], { mins: [100, 0, 100], maxs: [128, 16, 128] });
  volumes[0].mins[0] = -999;
  assert.deepEqual(p1.entryBoxes[0].mins, [-20, 0, -24], '快照不复用实体的可变数组');

  assert.deepEqual(portalByIndex(snap, 2).entryBoxes, [{ mins: [-7, -2, 3], maxs: [17, 22, 27] }]);
  assert.deepEqual(portalByIndex(snap, 3).entryBoxes, [{ mins: [-19, -10, -8], maxs: [5, 14, 16] }]);
  assert.deepEqual(portalByIndex(snap, 4).entryBoxes, [{ mins: [-11, -10, -9], maxs: [13, 14, 15] }]);
});

test('special 标记 rtv/boss 投票/战斗/回环传送，普通名称不误伤', () => {
  const dest = mockEntity(1, 'info_target', { targetname: 'boss_dest', origin: [100, 0, 100] });
  const normalDest = mockEntity(2, 'info_target', { targetname: 'stage_2', origin: [200, 0, 200] });
  const rtvName = mockEntity(3, 'trigger_teleport', { targetname: 'tp_rtv_vote', keys: { target: 'stage_2' } });
  const bossTarget = mockEntity(4, 'trigger_teleport', { targetname: 'tp_end', keys: { target: 'boss_dest' } });
  const bossDestOnly = mockEntity(5, 'trigger_teleport', { targetname: 'tp_stage', keys: { target: 'boss_dest' } });
  const normal = mockEntity(6, 'trigger_teleport', { targetname: 'tp_stage_2', keys: { target: 'stage_2' } });
  const startVent = mockEntity(7, 'trigger_teleport', { targetname: 'startvent_tp', keys: { target: 'stage_2' } });
  const camelRtv = mockEntity(8, 'trigger_teleport', { targetname: 'AutoRTV', keys: { target: 'stage_2' } });
  const entities = [dest, normalDest, rtvName, bossTarget, bossDestOnly, normal, startVent, camelRtv];
  const snap = scanZeWorld(entities, 'ze_special');
  assert.equal(portalByIndex(snap, 3).special, true);
  assert.equal(portalByIndex(snap, 4).special, true);
  assert.equal(portalByIndex(snap, 5).special, true);
  assert.equal(portalByIndex(snap, 6).special, false);
  assert.equal(portalByIndex(snap, 7).special, false);
  assert.equal(portalByIndex(snap, 8).special, true);
});

function revisionWorld() {
  const trigger = mockEntity(1, 'trigger_teleport', {
    targetname: 'tp_stage_1', origin: [0, 0, 0], keys: { target: 'dest_stage_1' },
    volumes: [{ mins: [-16, 0, -16], maxs: [16, 64, 16] }],
  });
  const dest = mockEntity(2, 'info_target', { targetname: 'dest_stage_1', origin: [300, 0, 300] });
  const door = mockEntity(3, 'func_door', { targetname: 'door_1', origin: [100, 0, 100], angles: [0, 0, 0], fields: { doorProgress: 0, toggleState: 0, brushOn: true } });
  const rotatingDoor = mockEntity(4, 'func_door_rotating', { targetname: 'door_rot', origin: [110, 0, 100], fields: { rotDoorProgress: 0, toggleState: 0 } });
  const brush = mockEntity(5, 'func_brush', { targetname: 'brush_1', origin: [200, 0, 0], fields: { brushOn: true } });
  const breakable = mockEntity(6, 'func_breakable', { targetname: 'wall_1', origin: [250, 0, 0], fields: { broken: false } });
  const movelinear = mockEntity(7, 'func_movelinear', { targetname: 'lift_1', origin: [0, 0, 200], fields: { moveLinearProgress: 0, toggleState: 0 } });
  const tracktrain = mockEntity(8, 'func_tracktrain', { targetname: 'train_1', origin: [400, 0, 400], keys: { target: 'track_1' } });
  const physbox = mockEntity(9, 'func_physbox', { targetname: 'box_1', origin: [500, 0, 500], fields: { broken: false, motionEnabled: true, gravityEnabled: true, movetypePhysics: true } });
  const prop = mockEntity(10, 'prop_dynamic', { targetname: 'deco', origin: [0, 0, 0] });
  const entities = [trigger, dest, door, rotatingDoor, brush, breakable, movelinear, tracktrain, physbox, prop];
  return { entities, trigger, dest, door, rotatingDoor, brush, breakable, movelinear, tracktrain, physbox, prop };
}

test('revision 稳态稳定、忽略无关实体，并随地图名/动态碰撞实体状态变化', () => {
  const w = revisionWorld();
  const first = scanZeWorld(w.entities, 'ze_revision');
  assert.match(first.revision, /^[0-9a-f]{16}$/);
  assert.equal(scanZeWorld(w.entities, 'ze_revision').revision, first.revision);

  w.prop.origin = [999, 999, 999];
  w.prop.targetname = 'renamed_deco';
  w.entities.push(mockEntity(100, 'prop_dynamic', { origin: [1, 2, 3] }));
  w.entities.push(mockEntity(101, 'player', { origin: [1, 2, 3] }));
  assert.equal(scanZeWorld(w.entities, 'ze_revision').revision, first.revision, '无关实体变化不改变 revision');
  assert.notEqual(scanZeWorld(w.entities, 'ze_revision_2').revision, first.revision, '地图名参与 revision');

  let prev = first.revision;
  const step = (label, mutate) => {
    mutate();
    const snap = scanZeWorld(w.entities, 'ze_revision');
    assert.notEqual(snap.revision, prev, label + ' 后 revision 应变化');
    assert.equal(scanZeWorld(w.entities, 'ze_revision').revision, snap.revision, label + ' 后稳态应稳定');
    prev = snap.revision;
  };
  step('门位移', () => { w.door.origin = [120, 0, 100]; });
  step('门角度', () => { w.door.angles = [0, 45, 0]; });
  step('门进度', () => { w.door.setField('doorProgress', 0.5); });
  step('门禁用', () => { w.door.disabled = true; });
  step('旋转门进度', () => { w.rotatingDoor.setField('rotDoorProgress', 0.5); });
  step('门删除', () => { w.door.markedForDeletion = true; });
  step('func_brush 关闭', () => { w.brush.setField('brushOn', false); });
  step('func_brush 禁用', () => { w.brush.disabled = true; });
  step('func_breakable 打碎', () => { w.breakable.setField('broken', true); });
  step('func_movelinear 进度', () => { w.movelinear.setField('moveLinearProgress', 0.25); });
  step('func_tracktrain 位移', () => { w.tracktrain.origin = [450, 0, 400]; });
  step('func_physbox 位移', () => { w.physbox.origin = [520, 0, 500]; });
  step('func_physbox 关闭运动', () => { w.physbox.setField('motionEnabled', false); });
  step('func_physbox 关闭重力', () => { w.physbox.setField('gravityEnabled', false); });
});

test('portal 启用/目标/过滤/落点/入口盒变化都改变 revision', () => {
  const filter = mockEntity(1, 'filter_activator_team', { targetname: 'filter_team', keys: { filterteam: 2 } });
  const destA = mockEntity(2, 'info_target', { targetname: 'dest_a', origin: [100, 0, 100] });
  const destB = mockEntity(3, 'point_spotlight', { targetname: 'dest_b', origin: [200, 0, 200] });
  const trigger = mockEntity(4, 'trigger_teleport', {
    targetname: 'tp_1', origin: [0, 0, 0], keys: { target: 'dest_a', filtername: 'filter_team' },
    volumes: [{ mins: [-16, 0, -16], maxs: [16, 64, 16] }],
  });
  const entities = [filter, destA, destB, trigger];
  let prev = scanZeWorld(entities, 'ze_portal_rev').revision;
  const step = (label, mutate) => {
    mutate();
    const snap = scanZeWorld(entities, 'ze_portal_rev');
    assert.notEqual(snap.revision, prev, label + ' 后 revision 应变化');
    assert.equal(scanZeWorld(entities, 'ze_portal_rev').revision, snap.revision);
    prev = snap.revision;
  };
  step('停用', () => { trigger.disabled = true; });
  step('启用', () => { trigger.disabled = false; });
  step('改 target', () => { trigger.setField('target', 'dest_b'); });
  step('改过滤队伍', () => { filter.setField('filterteam', 3); });
  step('落点搬家', () => { destB.origin = [260, 10, 210]; });
  step('入口盒变化', () => { trigger.volumes = [{ mins: [-32, 0, -16], maxs: [32, 64, 16] }]; });
  step('触发器位移', () => { trigger.origin = [8, 0, 0]; });
  step('目标实体改名', () => { destB.targetname = 'dest_b_renamed'; });
});

test('仅 filter 名称变化（阵营分类结果不变）也改变 revision', () => {
  const dest = mockEntity(1, 'info_target', { targetname: 'dest', origin: [50, 0, 50] });
  const trigger = mockEntity(2, 'trigger_teleport', {
    targetname: 'tp_1', keys: { target: 'dest', filtername: 'filter_unknown_a' },
  });
  const entities = [dest, trigger];
  const first = scanZeWorld(entities, 'ze_filter_name');
  assert.equal(portalByIndex(first, 2).allowT, true);
  assert.equal(portalByIndex(first, 2).allowCt, true);
  assert.equal(portalByIndex(first, 2).teamConfidence, 'unknown');
  trigger.setField('filtername', 'filter_unknown_b');
  const second = scanZeWorld(entities, 'ze_filter_name');
  assert.equal(portalByIndex(second, 2).allowT, true);
  assert.equal(portalByIndex(second, 2).allowCt, true);
  assert.equal(portalByIndex(second, 2).teamConfidence, 'unknown');
  assert.notEqual(second.revision, first.revision);
});

test('只实现 getRaw 的最小实体面也能工作；大量无关实体不改变 revision', () => {
  const minimal = (index, classname, opts = {}) => ({
    index, classname,
    targetname: opts.targetname,
    origin: opts.origin ?? [0, 0, 0],
    disabled: opts.disabled,
    markedForDeletion: opts.markedForDeletion,
    getRaw(key) {
      const k = String(key).toLowerCase();
      return opts.keys ? opts.keys[k] : undefined;
    },
  });
  const trigger = minimal(1, 'trigger_teleport', { targetname: 'tp_min', origin: [1, 2, 3], keys: { target: 'dest_min', filtername: 'filter_T' } });
  const dest = minimal(2, 'info_target', { targetname: 'dest_min', origin: [7, 8, 9] });
  const entities = [trigger, dest];
  const small = scanZeWorld(entities, 'ze_minimal');
  const portal = portalByIndex(small, 1);
  assert.equal(portal.allowT, true);
  assert.equal(portal.allowCt, false);
  assert.equal(portal.teamConfidence, 'unknown');
  assert.equal(portal.destinationIndex, 2);
  assert.deepEqual(portal.destinationPos, [7, 8, 9]);
  assert.deepEqual(portal.entryBoxes, [{ mins: [-11, -10, -9], maxs: [13, 14, 15] }]);

  for (let i = 0; i < 2000; i++) {
    entities.push(minimal(1000 + i, 'prop_dynamic', { targetname: 'deco_' + i, origin: [i, 0, i] }));
  }
  const crowded = scanZeWorld(entities, 'ze_minimal');
  assert.equal(crowded.revision, small.revision);
  assert.equal(crowded.portals.length, 1);
});

test('触发开关 triggerSolidFlag 与 func_wall_toggle 纳入 portal.enabled/revision', () => {
  const dest = mockEntity(20, 'info_target', { targetname: 'dest_toggle', origin: [300, 0, 300] });
  const trigger = mockEntity(30, 'trigger_teleport', { targetname: 'tp_toggle', origin: [10, 0, 10], keys: { target: 'dest_toggle' } });
  const on = scanZeWorld([dest, trigger], 'ze_toggle');
  trigger.triggerSolidFlag = false;
  const off = scanZeWorld([dest, trigger], 'ze_toggle');
  assert.equal(portalByIndex(on, 30).enabled, true);
  assert.equal(portalByIndex(off, 30).enabled, false);
  assert.notEqual(off.revision, on.revision);
  const wall = mockEntity(40, 'func_wall_toggle', { fields: { brushOn: true } });
  const a = scanZeWorld([wall], 'ze_toggle');
  wall.setField('brushOn', false);
  const b = scanZeWorld([wall], 'ze_toggle');
  assert.notEqual(b.revision, a.revision);
});
