/**
 * Source 实体 I/O 运行期自测。
 *
 * 两部分：
 *  A. SDK 硬语义用例（对照 `test/project/source-sdk-2013-master` 的权威实现）
 *  B. 真实地图夹具（直接读 `test/maps/*.bsp` 的 entities lump，不依赖 wasm）
 *
 * 由 `src/scripts/check-entity-io.mjs` 用 esbuild 打成单文件 ESM 后由 Node 执行。
 * 本文件不依赖 three / DOM，故可在纯 Node 下跑完整套逻辑。
 */
import { EntityOutput, EventAction, EVENT_FIRE_ALWAYS } from '../../src/ts-shared/entity/entity-io.js';
import { namesMatch } from '../../src/ts-shared/entity/entity-list.js';
import {
  FIELD_BOOLEAN, FIELD_COLOR32, FIELD_FLOAT, FIELD_INPUT, FIELD_INTEGER,
  FIELD_STRING, FIELD_VECTOR, FIELD_VOID, Variant,
} from '../../src/ts-shared/entity/variant.js';
import {
  EntitySystem, brushIntersectsAabb, createRecordingHost,
  type EntitySystemOptions,
} from '../../src/ts-shared/entity/entity-system.js';
import type { EntityIoPayload, EntityVolume, Vec3 } from '../../src/ts-shared/entity/types.js';
import { parseEntityBlocks } from '../../src/ts-shared/entity/map-data.js';

declare const process: { exitCode?: number; argv: string[] };

interface Result { name: string; ok: boolean; detail: string }
const results: Result[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    results.push({ name, ok: true, detail: '' });
  } catch (e) {
    results.push({ name, ok: false, detail: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) });
  }
}
function assert(cond: unknown, msg = 'assertion failed'): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

// ── 夹具构造 ───────────────────────────────────────────────────────────────
function block(classname: string, pairs: Array<[string, string]> = []): string {
  const lines = [`"classname" "${classname}"`, ...pairs.map(([k, v]) => `"${k}" "${v}"`)];
  return `{\n${lines.join('\n')}\n}\n`;
}
function makePayload(blocks: string[], volumes: EntityVolume[] = []): EntityIoPayload {
  return { entities_text: blocks.join('\n'), volumes };
}
function volumeAt(blocks: string[], classname: string, brushes: EntityVolume['brushes']): EntityVolume[] {
  const parsed = parseEntityBlocks(blocks.join('\n'));
  const index = parsed.findIndex((p) => p.some((kv) => kv.key.toLowerCase() === 'classname' && kv.value === classname));
  assert(index >= 0, `找不到 ${classname} 的实体块`);
  return [{ index, model: '*1', origin: [0, 0, 0], brushes }];
}
function box(mins: Vec3, maxs: Vec3, withPlanes = false): EntityVolume['brushes'][number] {
  if (!withPlanes) return { mins, maxs, planes: [] };
  return {
    mins, maxs,
    planes: [
      [1, 0, 0, maxs[0]], [-1, 0, 0, -mins[0]],
      [0, 1, 0, maxs[1]], [0, -1, 0, -mins[1]],
      [0, 0, 1, maxs[2]], [0, 0, -1, -mins[2]],
    ],
  };
}

interface Fixture { sys: EntitySystem; host: ReturnType<typeof createRecordingHost> }
function fixture(blocks: string[], opts: Partial<EntitySystemOptions> = {}, volumes: EntityVolume[] = []): Fixture {
  const host = createRecordingHost();
  const sys = new EntitySystem({ host: host.host, maxEventsPerService: 50_000, ...opts });
  sys.load(makePayload(blocks, volumes));
  return { sys, host };
}

// ── A. SDK 硬语义 ──────────────────────────────────────────────────────────
check('射击和使用共用偏心旋转后的凸包，排除斜面外空角', () => {
  const blocks = [block('func_button', [['targetname', 'target'], ['spawnflags', '1536']])];
  const wedge = box([10, 0, -2], [20, 10, 2], true);
  wedge.planes.push([1, 1, 0, 20]);
  const { sys } = fixture(blocks, {}, volumeAt(blocks, 'func_button', [wedge]));
  const target = sys.entList.findFirstByName('target')!;
  target.origin = [0, 0, 0];
  for (const pick of [sys.pickDamageableFromView.bind(sys), sys.pickUseFromView.bind(sys)]) {
    target.set('brushRotationRad', [0, 0, 0]);
    eq(pick([18, 8, 20], [0, 0, -1]), null, '斜面外');
    eq(pick([11, 2, 20], [0, 0, -1]), target, '斜面内');
    target.set('brushRotationRad', [0, 0, Math.PI / 2]);
    eq(pick([11, 2, 20], [0, 0, -1]), null, '原位置');
    eq(pick([-2, 11, 20], [0, 0, -1]), target, '旋转后');
    eq(pick([-2, 11, 20], [0, 0, -1], 17), null, '射程不足');
  }
  sys.dispose();
});

check('区域计数按凸包区分玩家，脚本可修改区域外玩家生命', () => {
  const blocks = [block('game_zone_player', [['targetname', 'zone'],
    ['OnPlayerOutZone', '!activator,SetHealth,0,0,-1'], ['OnPlayerInZone', '!activator,SetHealth,75,0,-1']])];
  const { sys } = fixture(blocks, {}, volumeAt(blocks, 'game_zone_player', [box([-20,-50,-20], [20,50,20], true)]));
  const bot = sys.addBotActor(3, [200,0,0]);
  sys.queueInput('zone', 'CountPlayersInZone');
  sys.frame(0.02);
  eq(sys.player.getNumber('health', -1), 75, '区域内');
  eq(bot.getNumber('health', -1), 0, '区域外');
  sys.dispose();
});

check('信息点记录跨回合保存，单次输出不重复，新地图清空', () => {
  const blocks = [block('info_target', [['targetname', 'stock']])];
  const { sys } = fixture(blocks);
  sys.queueInput('stock', 'AddOutput', Variant.fromString('OnUser1 !player:SetHealth:66:0:1'));
  sys.frame(0.02);
  sys.setLoadOptions({ roundRestart: true });
  for (const hp of [66, 100]) {
    sys.load(makePayload(blocks));
    sys.queueInput('stock', 'FireUser1');
    sys.frame(0.02);
    eq(sys.player.getNumber('health', -1), hp, '一次性输出');
  }
  sys.queueInput('stock', 'AddOutput', Variant.fromString('OnUser1 !player:SetHealth:33:0:-1'));
  sys.frame(0.02);
  sys.setLoadOptions({ roundRestart: false });
  sys.load(makePayload(blocks));
  sys.queueInput('stock', 'FireUser1');
  sys.frame(0.02);
  eq(sys.player.getNumber('health', -1), 100, '新图无残留');
  sys.dispose();
});

check('交替推进、嵌套回调和卸载不串用实体世界', () => {
  const blocks = [block('logic_relay', [['targetname', 'relay'], ['OnTrigger', '!player,AddOutput,targetname hit,1,-1']])];
  const { sys: b } = fixture(blocks);
  const { sys: a } = fixture(blocks, { onEvent: () => b.frame(0.01) });
  a.frame(0.1);
  const relay = a.entList.findFirstByName('relay')!;
  b.frame(1.2);
  relay.outputs.get('ontrigger')!.fireOutput(Variant.void(), a.player, relay);
  eq(a.eventQueue.snapshot()[0]?.fireTime, 1.1, '按所属世界计时');
  eq(b.eventQueue.snapshot().length, 0, '另一个世界没有入队');
  a.frame(0.01);
  eq(a.player.targetname, '', '未提前执行');
  b.unload();
  a.frame(1);
  eq(a.player.targetname, 'hit', '延迟事件解析本世界玩家');
  eq(b.player.targetname, '', '另一个玩家不受影响');
  assert(b.time > 0, '回调嵌套推进另一个世界');
  b.dispose();
  a.dispose();
});

check('A1 CEventAction：ESC 优先分隔，参数可带逗号', () => {
  const a = new EventAction('t1\x1bTrigger\x1bfoo,bar\x1b2.5\x1b0');
  eq(a.target, 't1', 'target');
  eq(a.targetInput, 'Trigger', 'input');
  eq(a.parameter, 'foo,bar', 'parameter');
  eq(a.delay, 2.5, 'delay');
  eq(a.timesToFire, EVENT_FIRE_ALWAYS, 'timesToFire(0 → -1)');
});

check('A2 CEventAction：逗号格式、空 input→Use、空 parameter→NULL', () => {
  // 字段顺序严格是 target,input,parameter,delay,times；空 parameter 要占一个字段位。
  const a = new EventAction('t2,,,1.5,3');
  eq(a.targetInput, 'Use', 'input');
  eq(a.parameter, null, 'parameter');
  eq(a.delay, 1.5, 'delay');
  eq(a.timesToFire, 3, 'timesToFire');
  // 少一个逗号时 1.5 会被当成 parameter，3 被当成 delay（不是「自动右对齐」）。
  const shifted = new EventAction('t2,,1.5,3');
  eq(shifted.parameter, '1.5', '字段不右对齐');
  eq(shifted.delay, 3, 'delay 取第 4 段');
  const b = new EventAction('t3,Trigger');
  eq(b.delay, 0, '缺失 delay');
  eq(b.timesToFire, EVENT_FIRE_ALWAYS, '缺失 times');
});

check('A3 AddEventAction 是头插（触发顺序与书写顺序相反）', () => {
  const out = new EntityOutput();
  out.parseEventAction('first,Trigger,,0,-1');
  out.parseEventAction('second,Trigger,,0,-1');
  eq(out.numberOfElements(), 2, '连接数');
  eq(out.getFirstAction()?.target, 'second', '链表头');
});

check('A4 FireOutput：参数覆盖分支不加 fDelay；无覆盖分支加 fDelay', () => {
  const { sys } = fixture([]);
  const out = new EntityOutput(sys.eventQueue);
  out.parseEventAction('noOverride,InValue,,1,1');
  out.parseEventAction('override,InValue,X,2,1');
  out.fireOutput(Variant.fromFloat(7), null, null, 0.5);
  const snap = sys.eventQueue.snapshot();
  eq(snap.length, 2, '入队事件数');
  const noOv = snap.find((e) => e.targetName === 'noOverride');
  const ov = snap.find((e) => e.targetName === 'override');
  assert(noOv && ov, '两类事件都应在队列');
  eq(noOv.fireTime, 1.5, '无覆盖 delay = ev.delay + fDelay');
  eq(noOv.value.fieldType(), FIELD_FLOAT, '无覆盖传原值');
  eq(noOv.value.float(), 7, '无覆盖值');
  eq(ov.fireTime, 2, '参数覆盖 delay 只取 ev.delay');
  eq(ov.value.fieldType(), FIELD_STRING, '覆盖值恒为 FIELD_STRING');
  eq(ov.value.string(), 'X', '覆盖值');
  sys.dispose();
});

check('A5 FireOutput：timesToFire 递减到 0 当场删除 action', () => {
  const { sys } = fixture([]);
  const out = new EntityOutput(sys.eventQueue);
  out.parseEventAction('t,Trigger,,0,2');
  out.fireOutput(Variant.void(), null, null);
  eq(out.numberOfElements(), 1, '第一次后仍在');
  out.fireOutput(Variant.void(), null, null);
  eq(out.numberOfElements(), 0, '第二次后删除');
  sys.dispose();
});

check('A6 NamesMatch：大小写不敏感 / * 退化成前缀匹配（SDK 既有行为）', () => {
  assert(namesMatch('Foo', 'foo'), '大小写');
  assert(namesMatch('door*', 'door_main_01'), '末尾通配');
  // SDK baseentity.cpp:3477-3480 只判断「break 处 query 字符是 *」，不校验在末尾；
  // 因此 'd*r' 对 'door' 为 true，'r' 被静默忽略。注释写着 "only trailing *"，实现并非如此。
  assert(namesMatch('d*r', 'door'), '中间 * 被当前缀通配（1:1 复刻）');
  assert(!namesMatch('door', 'd*r'), '反向不成立');
  assert(namesMatch('', null), 'NULL_STRING 匹配空 query');
  assert(namesMatch('*', null), 'NULL_STRING 匹配 *');
  assert(!namesMatch('x', null), 'NULL_STRING 不匹配非空');
});

check('A7 !self / !player 只在 startEntity=null 返回一次', () => {
  const { sys } = fixture([block('logic_relay', [['targetname', 'self1']])]);
  const target = sys.getEntity(0)!;
  const first = sys.entList.findEntityByName(null, '!self', target, null, null);
  eq(first, target, '!self 解析为 searchingEntity');
  eq(sys.entList.findEntityByName(first, '!self', target, null, null), null, '第二次不返回');
  eq(sys.entList.findEntityByName(null, '!player', null, null, null), sys.player, '!player');
  sys.dispose();
});

check('A8 variant_t：STRING 主力转换矩阵 / FIELD_INPUT 落 VOID', () => {
  const i = Variant.fromString('12abc'); assert(i.convert(FIELD_INTEGER)); eq(i.int(), 12, 'atoi');
  const f = Variant.fromString('1.5'); assert(f.convert(FIELD_FLOAT)); eq(f.float(), 1.5, 'atof');
  const b = Variant.fromString('0'); assert(b.convert(FIELD_BOOLEAN)); eq(b.bool(), false, 'bool');
  const v = Variant.fromString('1 2 3'); assert(v.convert(FIELD_VECTOR));
  eq(JSON.stringify(v.vector3D()), '[1,2,3]', 'vector');
  const c = Variant.fromString('255 128 0'); assert(c.convert(FIELD_COLOR32));
  eq(c.color32().g, 128, 'color32');
  eq(new Variant().setFromField(FIELD_INPUT, 1).fieldType(), FIELD_VOID, 'FIELD_INPUT → VOID');
  assert(!Variant.fromFloat(1).convert(FIELD_STRING), 'SDK 不支持 FLOAT → STRING');
});

check('A9 AcceptInput：FireOutput 无条件入队，不经同步调用', () => {
  // spawnflags=2（ALLOW_FAST_RETRIGGER）避免 relay 额外排一条 EnableRefire 事件，
  // 让「队列里正好 1 条」成为可通约的判据。
  const { sys, host } = fixture([
    block('logic_relay', [['targetname', 'r1'], ['spawnflags', '2'], ['OnTrigger', 'cmd,Command,HELLO,0,-1']]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  sys.acceptInputOn('r1', 'Trigger');
  eq(host.calls.commands.length, 0, '入队后尚未执行');
  eq(sys.eventQueue.pendingCount, 1, '队列里有 1 条');
  sys.serviceEventsNow();
  eq(JSON.stringify(host.calls.commands), '["HELLO"]', 'ServiceEvents 后执行');
  sys.dispose();

  // 不带 flag 时多出的那条就是 EnableRefire（SDK 的重触发锁实现）。
  const slow = fixture([
    block('logic_relay', [['targetname', 'r1'], ['OnTrigger', 'cmd,Command,HELLO,0,-1']]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  slow.sys.acceptInputOn('r1', 'Trigger');
  eq(slow.sys.eventQueue.pendingCount, 2, 'OnTrigger + EnableRefire');
  const extra = slow.sys.eventQueue.snapshot().find((e) => e.targetInput === 'EnableRefire');
  assert(extra, 'EnableRefire 事件存在');
  slow.sys.dispose();
});

check('A10 ServiceEvents：同 tick 内 0 延迟链当帧跑完', () => {
  const { sys, host } = fixture([
    block('logic_relay', [['targetname', 'a'], ['spawnflags', '2'], ['OnTrigger', 'b,Trigger,,0,-1']]),
    block('logic_relay', [['targetname', 'b'], ['spawnflags', '2'], ['OnTrigger', 'c,Trigger,,0,-1']]),
    block('logic_relay', [['targetname', 'c'], ['spawnflags', '2'], ['OnTrigger', 'cmd,Command,DONE,0,-1']]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  sys.acceptInputOn('a', 'Trigger');
  const n = sys.serviceEventsNow();
  assert(n >= 3, `一次调用应处理整条链，实际 ${n}`);
  eq(JSON.stringify(host.calls.commands), '["DONE"]', '链尾输入');
  eq(sys.eventQueue.pendingCount, 0, '无残留事件');
  sys.dispose();
});

check('A11 AddOutput：冒号还原成逗号后走 KeyValue', () => {
  const { sys, host } = fixture([
    block('point_servercommand', [['targetname', 'src']]),
    block('point_servercommand', [['targetname', 'dst']]),
  ]);
  sys.acceptInputOn('src', 'AddOutput', Variant.fromString('OnUser1 dst:Command:ADDED:0:-1'));
  sys.acceptInputOn('src', 'FireUser1');
  sys.serviceEventsNow();
  eq(JSON.stringify(host.calls.commands), '["ADDED"]', '动态加的输出');
  sys.dispose();
});

check('A12 logic_relay：快速重触发由 waitForRefire + 事件队列控制', () => {
  const slow = fixture([
    block('logic_relay', [['targetname', 'r'], ['OnTrigger', 'cmd,Command,X,0,-1']]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  slow.sys.acceptInputOn('r', 'Trigger');
  slow.sys.acceptInputOn('r', 'Trigger');
  slow.sys.serviceEventsNow();
  eq(slow.host.calls.commands.length, 1, '不带 ALLOW_FAST_RETRIGGER 只 fire 一次');
  slow.sys.dispose();

  const fast = fixture([
    block('logic_relay', [['targetname', 'r'], ['spawnflags', '2'], ['OnTrigger', 'cmd,Command,X,0,-1']]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  fast.sys.acceptInputOn('r', 'Trigger');
  fast.sys.acceptInputOn('r', 'Trigger');
  fast.sys.serviceEventsNow();
  eq(fast.host.calls.commands.length, 2, '带 flag 可连续 fire');
  fast.sys.dispose();
});

check('A13 math_counter：OutValue 存值，OnHitMax 边沿锁存', () => {
  const { sys, host } = fixture([
    block('math_counter', [
      ['targetname', 'mc'], ['min', '0'], ['max', '2'], ['startvalue', '0'],
      ['OnHitMax', 'cmd,Command,MAX,0,-1'],
    ]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  sys.acceptInputOn('mc', 'Add', Variant.fromFloat(5));
  sys.serviceEventsNow();
  eq(host.calls.commands.filter((c) => c === 'MAX').length, 1, '第一次到 max');
  sys.acceptInputOn('mc', 'Add', Variant.fromFloat(5));
  sys.serviceEventsNow();
  eq(host.calls.commands.filter((c) => c === 'MAX').length, 1, '锁存后不再 fire');
  const mc = sys.getEntity(0)!;
  eq(mc.output('OutValue')?.currentValue().float(), 2, 'clamp 到 max');
  sys.dispose();
});

check('A13b math_counter：SetValue 只写值，GetValue 才触发 OnGetValue', () => {
  // Source 的 SetValue 更新 OutValue（含 hit 边沿），不触发 OnGetValue；
  // 回合制 ZE 关卡靠下一回合 logic_auto GetValue 读取 Level_Counter 选关。
  const { sys } = fixture([
    block('math_counter', [
      ['targetname', 'src'], ['min', '0'], ['max', '4'], ['startvalue', '1'],
      ['OnGetValue', 'dst,SetValue,,0,-1'],
    ]),
    block('math_counter', [
      ['targetname', 'dst'], ['min', '0'], ['max', '9'], ['startvalue', '0'],
    ]),
  ]);
  sys.acceptInputOn('src', 'SetValue', Variant.fromFloat(2));
  sys.serviceEventsNow();
  eq(sys.getEntity(0)!.output('OutValue')?.currentValue().float(), 2, 'SetValue 更新自身值');
  eq(sys.getEntity(1)!.output('OutValue')?.currentValue().float(), 0, 'SetValue 不触发 OnGetValue');

  sys.acceptInputOn('src', 'GetValue');
  sys.serviceEventsNow();
  eq(sys.getEntity(1)!.output('OutValue')?.currentValue().float(), 2, 'GetValue 触发 OnGetValue 并把值传给下游');

  sys.acceptInputOn('src', 'SetValueNoFire', Variant.fromFloat(3));
  sys.serviceEventsNow();
  eq(sys.getEntity(0)!.output('OutValue')?.currentValue().float(), 3, 'SetValueNoFire 仍更新自身值');
  eq(sys.getEntity(1)!.output('OutValue')?.currentValue().float(), 2, 'SetValueNoFire 不触发 OnGetValue');
  sys.dispose();
});

check('A13c +use：视线射线选最近可交互 brush 并触发 Use', () => {
  // FindUseEntity 的简化版：实体体积来自 Rust export_entity_io（brush AABB），
  // 从眼睛沿视线取 reach 内最近、且类链实现了 Use 的实体。按 F 键时走这条路径。
  const blocks = [
    block('func_button', [['targetname', 'near_btn']]),
    block('func_button', [['targetname', 'far_btn']]),
    // 非交互实体即使更近也不能被选中（classChain 无 use）。
    block('func_wall', [['targetname', 'wall']]),
  ];
  const parsed = parseEntityBlocks(blocks.join('\n'));
  const indexOf = (name: string): number =>
    parsed.findIndex((p) => p.some((kv) => kv.key.toLowerCase() === 'targetname' && kv.value === name));
  const volumes: EntityVolume[] = [
    { index: indexOf('near_btn'), model: '*1', origin: [0, 0, 0], brushes: [box([64, -8, -8], [80, 8, 8])] },
    { index: indexOf('far_btn'), model: '*2', origin: [0, 0, 0], brushes: [box([96, -8, -8], [112, 8, 8])] },
    { index: indexOf('wall'), model: '*3', origin: [0, 0, 0], brushes: [box([16, -8, -8], [32, 8, 8])] },
  ];
  const { sys } = fixture(blocks, {}, volumes);
  const eye: Vec3 = [0, 0, 0];
  eq(sys.useFromView(eye, [1, 0, 0], 160), 1, '视线内触发一个实体');
  const near = sys.getEntity(indexOf('near_btn'))!;
  const far = sys.getEntity(indexOf('far_btn'))!;
  assert(near.getNumber('toggleState', 0) !== 0, '最近按钮被按下');
  eq(far.getNumber('toggleState', 0), 0, '更远的按钮未被误触');
  eq(sys.useFromView(eye, [-1, 0, 0], 160), 0, '背对不触发');
  eq(sys.useFromView(eye, [1, 0, 0], 50), 0, '超过 reach 不触发');
  eq(sys.useFromView(eye, [0, 1, 0], 160), 0, '偏离视线不触发');
  sys.dispose();
});

check('A14 logic_case：InValue 只触发第一个匹配 CaseNN', () => {
  const { sys, host } = fixture([
    block('logic_case', [
      ['targetname', 'lc'], ['Case01', 'foo'], ['Case02', 'foo'],
      ['OnCase01', 'cmd,Command,ONE,0,-1'],
      ['OnCase02', 'cmd,Command,TWO,0,-1'],
    ]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  sys.acceptInputOn('lc', 'InValue', Variant.fromString('FOO'));
  sys.serviceEventsNow();
  eq(JSON.stringify(host.calls.commands), '["ONE"]', '大小写不敏感 + 首个匹配');
  sys.dispose();
});

check('A15 logic_auto：一帧内按加载类型 fire 全部输出', () => {
  const { sys, host } = fixture([
    block('logic_auto', [
      ['OnNewGame', 'cmd,Command,NEWGAME,0,-1'],
      ['OnMapSpawn', 'cmd,Command,SPAWN,0,-1'],
      ['OnMultiNewMap', 'cmd,Command,MULTI,0,-1'],
    ]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  sys.frame(0.25);
  eq(host.calls.commands.length, 3, '三条输出');
  assert(host.calls.commands.includes('NEWGAME') && host.calls.commands.includes('SPAWN') && host.calls.commands.includes('MULTI'), '输出集合');
  sys.dispose();
});

check('A16 trigger touch：StartTouch / Touch / EndTouch 边沿与 touchlink 心跳', () => {
  const blocks = [
    block('trigger_once', [
      ['targetname', 'tr'],
      ['OnStartTouch', 'cmd,Command,START,0,-1'],
      ['OnEndTouch', 'cmd,Command,END,0,-1'],
      ['OnEndTouchAll', 'cmd,Command,ENDALL,0,-1'],
    ]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ];
  const volumes = volumeAt(blocks, 'trigger_once', [box([0, 0, 0], [10, 10, 10], true)]);
  const { sys, host } = fixture(blocks, {}, volumes);
  host.player.origin = [5, 5, 5];
  sys.frame(0.016);
  assert(host.calls.commands.includes('START'), '进入时 OnStartTouch');
  eq(host.calls.commands.filter((c) => c === 'START').length, 1, '不重复 StartTouch');
  sys.frame(0.016);
  eq(host.calls.commands.filter((c) => c === 'START').length, 1, '持续接触不重复');
  host.player.origin = [100, 100, 100];
  sys.frame(0.016);
  assert(host.calls.commands.includes('END'), '离开时 OnEndTouch');
  assert(host.calls.commands.includes('ENDALL'), '最后一个离开时 OnEndTouchAll');
  sys.dispose();
});

check('A17 filter：Negated 在最外层，filter_multi 的 AND/OR', () => {
  const blocks = [
    block('filter_activator_name', [['targetname', 'f1'], ['filtername', '!player']]),
    block('filter_activator_name', [['targetname', 'f2'], ['filtername', 'nobody*'], ['Negated', '1']]),
    block('filter_multi', [
      ['targetname', 'and'], ['FilterType', '0'], ['Filter01', 'f1'], ['Filter02', 'f2'],
    ]),
    block('filter_multi', [
      ['targetname', 'or'], ['FilterType', '1'], ['Filter01', 'f1'], ['Filter02', 'f2'],
    ]),
    block('trigger_multiple', [
      ['targetname', 'tand'], ['filtername', 'and'], ['OnTrigger', 'cmd,Command,AND,0,-1'],
    ]),
    block('trigger_multiple', [
      ['targetname', 'tor'], ['filtername', 'or'], ['OnTrigger', 'cmd,Command,OR,0,-1'],
    ]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ];
  const volumes = volumeAt(blocks, 'trigger_multiple', [box([0, 0, 0], [10, 10, 10])]);
  // 两个 trigger 共用同一份体积（只验 filter 语义，不验几何区分）
  const second = parseEntityBlocks(blocks.join('\n')).findIndex((p, i) => i > volumes[0].index && p.some((kv) => kv.value === 'tor'));
  volumes.push({ index: second, model: '*2', origin: [0, 0, 0], brushes: volumes[0].brushes });
  const { sys, host } = fixture(blocks, {}, volumes);
  host.player.origin = [5, 5, 5];
  sys.frame(0.016);
  assert(host.calls.commands.includes('AND'), 'AND 全通过');
  assert(host.calls.commands.includes('OR'), 'OR 任一通过');
  sys.dispose();
});

check('A18 RunScriptCode：反引号还原成双引号（InputRunScript）', () => {
  const { sys, host } = fixture([block('logic_relay', [['targetname', 'r']])]);
  sys.acceptInputOn('r', 'RunScriptCode', Variant.fromString('EntFire(`cmd`, `Command`, `x`)'));
  eq(JSON.stringify(host.calls.scripts), '["EntFire(\\"cmd\\", \\"Command\\", \\"x\\")"]', '反引号替换');
  sys.dispose();
});

check('A19 brushIntersectsAabb：分离轴用最小投影点', () => {
  const brush = box([0, 0, 0], [10, 10, 10], true);
  // 玩家碰撞盒比 brush 大，但中心在内部 ⇒ 必须判为接触（不能要求包含）
  assert(brushIntersectsAabb(brush, [-16, -36, -16], [16, 36, 16]), '大 AABB 覆盖凸包算接触');
  assert(!brushIntersectsAabb(brush, [20, 0, 0], [30, 10, 10]), '完全在 +X 外侧');
  assert(!brushIntersectsAabb(brush, [-30, 0, 0], [-20, 10, 10]), '完全在 -X 外侧');
  assert(brushIntersectsAabb(box([0, 0, 0], [10, 10, 10]), [9, 9, 9], [20, 20, 20]), '无平面时纯 AABB');
});

check('A20 重复键 / Hammer # 后缀：同名 output 全部保留', () => {
  const { sys, host } = fixture([
    block('logic_relay', [
      ['targetname', 'r'],
      ['OnTrigger', 'cmd,Command,A,0,-1'],
      ['OnTrigger#1', 'cmd,Command,B,0,-1'],
    ]),
    block('point_servercommand', [['targetname', 'cmd']]),
  ]);
  eq(sys.getEntity(0)?.output('OnTrigger')?.numberOfElements(), 2, '两条连接');
  sys.acceptInputOn('r', 'Trigger');
  sys.serviceEventsNow();
  eq(host.calls.commands.length, 2, '两条都 fire');
  // 头插 ⇒ 后写的 B 先入队先执行
  eq(host.calls.commands[0], 'B', '头插顺序');
  sys.dispose();
});

check('A21 point_template：蓝图快照摘除母版，ForceSpawn 克隆新实例并派发 OnEntitySpawned', () => {
  const blocks = [
    block('point_template', [
      ['targetname', 'tpl_solo'],
      ['Template01', 'member_brush'],
      ['Template02', 'member_trigger'],
      ['Template03', 'member_logic'],
      ['OnEntitySpawned', 'sv,Command,spawned,0,-1'],
    ]),
    block('func_brush', [['targetname', 'member_brush']]),
    block('trigger_multiple', [['targetname', 'member_trigger']]),
    block('logic_relay', [['targetname', 'member_logic']]),
    block('point_servercommand', [['targetname', 'sv']]),
    block('logic_relay', [['targetname', 'kicker'], ['OnTrigger', 'tpl_solo,ForceSpawn,,0,-1']]),
  ];
  const { sys, host } = fixture(blocks);
  const summary = sys.templateStats();
  eq(summary.managed.length, 1, '接管 1 个模板');
  eq(summary.managed[0], 'tpl_solo', '接管 tpl_solo');
  eq(summary.managedMembers, 3, '登记 3 个成员');
  eq(summary.suppressedMembers, 3, '摘除 3 个母版');
  eq(sys.entList.findFirstByName('member_brush'), null, '母版 brush 已从 entList 摘除');
  assert(host.calls.brushEnabled.some((c) => c[0] === 1 && c[1] === false), '母版 brush 隐藏已下发宿主');

  sys.acceptInputOn('tpl_solo', 'ForceSpawn');
  sys.serviceEventsNow();
  const clonedBrush = sys.entList.findFirstByName('member_brush&0001');
  const clonedTrigger = sys.entList.findFirstByName('member_trigger&0001');
  const clonedLogic = sys.entList.findFirstByName('member_logic&0001');
  assert(clonedBrush && !clonedBrush.disabled, '克隆 brush 已生成并启用');
  assert(clonedTrigger && !clonedTrigger.disabled && clonedTrigger.triggerSolidFlag, '克隆 trigger 已生成并启用');
  assert(clonedLogic && !clonedLogic.disabled, '克隆 logic 已生成并启用');
  assert(host.calls.brushCloned.some((c) => c.src === 1 && c.dst === clonedBrush!.index), '已通知宿主克隆 brush');
  assert(host.calls.commands.includes('spawned'), 'OnEntitySpawned 输出已派发');
  sys.dispose();
});

check('测量参考系旋转把竖向位移映射到目标横向', () => {
  const { sys } = fixture([
    block('info_target', [['targetname', 'src'], ['origin', '0 0 110']]),
    block('info_target', [['targetname', 'ref'], ['origin', '0 0 10'], ['angles', '0 90 0']]),
    block('info_target', [['targetname', 'basis'], ['origin', '10 20 30'], ['angles', '90 90 0']]),
    block('info_target', [['targetname', 'dst']]),
    block('logic_measure_movement', [['MeasureTarget', 'src'], ['MeasureReference', 'ref'],
      ['TargetReference', 'basis'], ['Target', 'dst'], ['TargetScale', '2']]),
  ]);
  sys.frame(1 / 32);
  const dst = sys.entList.findFirstByName('dst')!;
  eq(dst.origin.map(Math.round).join(','), '70,30,10', '在目标参考系沿水平轴移动');
  sys.dispose();
});

check('轨道车按 startspeed 自动起步，保持轨道高度并派发终点输出', () => {
  const { sys } = fixture([
    block('path_track', [['targetname', 'begin'], ['target', 'end'], ['origin', '0 0 10']]),
    block('path_track', [['targetname', 'end'], ['origin', '0 0 110'], ['OnPass', '!activator,Kill,,0,-1']]),
    block('func_tracktrain', [['targetname', 'auto'], ['target', 'begin'], ['speed', '400'], ['startspeed', '100'], ['height', '4']]),
    block('func_tracktrain', [['targetname', 'manual'], ['target', 'begin'], ['speed', '400']]),
  ]);
  const train = sys.entList.findFirstByName('auto')!;
  eq(train.origin[1], 14, '起点离轨高度');
  for (let i = 0; i < 32; i++) sys.frame(1 / 64);
  eq(train.origin[1], 64, '按初速度推进');
  eq(sys.entList.findFirstByName('manual')!.origin[1], 10, '仅设最大速度时静止');
  for (let i = 0; i < 33; i++) sys.frame(1 / 64);
  eq(train.origin[1], 114, '终点离轨高度');
  assert(train.markedForDeletion, '终点 OnPass 清理列车');
  sys.dispose();
});

check('A22 env_entity_maker：ForceSpawn / ForceSpawnAtEntityOrigin 按落点偏移克隆', () => {
  const blocks = [
    block('point_template', [['targetname', 'tpl_maker'], ['origin', '0 0 0'], ['Template01', 'm_brush']]),
    block('func_brush', [['targetname', 'm_brush'], ['origin', '0 0 0']]),
    block('env_entity_maker', [
      ['targetname', 'mk'], ['EntityTemplate', 'tpl_maker'], ['origin', '100 0 0'],
      ['OnEntitySpawned', 'sv2,Command,maker_spawned,0,-1'],
    ]),
    block('point_template', [['targetname', 'tpl_origin'], ['origin', '0 0 0'], ['Template01', 'm_origin_brush']]),
    block('func_brush', [['targetname', 'm_origin_brush'], ['origin', '0 0 0']]),
    block('env_entity_maker', [
      ['targetname', 'mk2'], ['EntityTemplate', 'tpl_origin'],
      ['OnEntitySpawned', 'sv3,Command,origin_spawned,0,-1'],
    ]),
    block('logic_relay', [['targetname', 'spot'], ['origin', '250 0 0']]),
    block('point_servercommand', [['targetname', 'sv2']]),
    block('point_servercommand', [['targetname', 'sv3']]),
  ];
  const { sys, host } = fixture(blocks);
  const summary = sys.templateStats();
  eq(summary.managed.length, 2, '两个模板都被接管');

  sys.acceptInputOn('mk', 'ForceSpawn');
  sys.serviceEventsNow();
  const c1 = sys.entList.findFirstByName('m_brush&0001');
  assert(c1 && !c1.disabled, 'ForceSpawn 克隆成员');
  assert(host.calls.brushCloned.some((c) => c.dst === c1!.index && c.offset[2] === 100), 'maker 落点偏移已传递');
  assert(host.calls.commands.includes('maker_spawned'), 'maker OnEntitySpawned');

  sys.acceptInputOn('mk2', 'ForceSpawnAtEntityOrigin', Variant.fromString('spot'));
  sys.serviceEventsNow();
  const c2 = sys.entList.findFirstByName('m_origin_brush&0002');
  assert(c2 && !c2.disabled, 'ForceSpawnAtEntityOrigin 克隆成员');
  assert(host.calls.brushCloned.some((c) => c.dst === c2!.index && c.offset[2] === 250), 'anchor 落点偏移已传递');
  assert(host.calls.commands.includes('origin_spawned'), 'maker origin OnEntitySpawned');
  sys.dispose();
});

check('A23 多站点与 DONTREMOVE：多站点全接管并并发克隆，bit0 保留原件且可克隆', () => {
  const blocks = [
    block('point_template', [['targetname', 'tpl_multi'], ['Template01', 'multi_member'], ['Template02', 'multi_relay']]),
    block('func_brush', [['targetname', 'multi_member']]),
    block('logic_relay', [['targetname', 'multi_relay'], ['OnTrigger', 'multi_member,Kill,,0,-1']]),
    block('logic_relay', [['targetname', 'f1'], ['OnTrigger', 'tpl_multi,ForceSpawn,,0,-1']]),
    block('logic_relay', [['targetname', 'f2'], ['OnTrigger', 'tpl_multi,ForceSpawn,,0,-1']]),
    block('point_template', [['targetname', 'tpl_keep'], ['spawnflags', '1'], ['Template01', 'keep_member']]),
    block('func_brush', [['targetname', 'keep_member']]),
  ];
  const { sys, host } = fixture(blocks);
  const summary = sys.templateStats();
  eq(summary.managed.length, 2, '多站点与 bit0 模板均建立蓝图');
  eq(summary.skippedMultiSite.length, 0, '不再跳过多站点模板');
  eq(summary.skippedKeepMembers[0], 'tpl_keep', 'bit0 模板记录在 skippedKeepMembers');
  assert(sys.entList.findFirstByName('keep_member'), 'bit0 原件保留在世界中');

  sys.acceptInputOn('f1', 'Trigger');
  sys.serviceEventsNow();
  sys.acceptInputOn('f2', 'Trigger');
  sys.serviceEventsNow();
  const m1 = sys.entList.findFirstByName('multi_member&0001');
  const m2 = sys.entList.findFirstByName('multi_member&0002');
  assert(m1 && m2 && m1 !== m2, '两次 ForceSpawn 生成两份独立实例');

  // 触发第一份实例的 relay Kill 其自身成员，不应误杀第二份实例
  sys.acceptInputOn('multi_relay&0001', 'Trigger');
  sys.serviceEventsNow();
  sys.frame(0.01);
  eq(sys.entList.findFirstByName('multi_member&0001'), null, '第一份成员已被 Kill');
  assert(sys.entList.findFirstByName('multi_member&0002'), '第二份成员仍存活');
  assert(host.calls.brushRemoved.includes(m1!.index), 'Kill 动态克隆体已通知宿主回收');
  sys.dispose();
});

// ── B. 真实地图夹具 ────────────────────────────────────────────────────────
/**
 * 读 VBSP header 的 lump 0（entities）由 runner 用 node:fs 注入；本文件保持
 * 「零 Node 内置模块」，将来同一套用例也能在浏览器 / worker 里跑。
 */
const runner = globalThis as unknown as {
  __websurfReadEntities?: (path: string) => string;
  __websurfEntityIoFromBsp?: (path: string) => string;
  __websurfMapDir?: string;
  __websurfPathJoin?: (a: string, b: string) => string;
  __websurfMapNames?: string[];
};
function readEntitiesLump(path: string): string {
  if (!runner.__websurfReadEntities) throw new Error('runner 未注入 __websurfReadEntities');
  return runner.__websurfReadEntities(path);
}
const mapDir = runner.__websurfMapDir ?? 'test/maps';
const pathJoin = runner.__websurfPathJoin;
// 地图是本地自备夹具，不入库；runner 只注入实际存在的，缺失时判 SKIP 而非 FAIL。
const mapNames = runner.__websurfMapNames ?? [];
if (mapNames.length === 0) {
  results.push({ name: 'B 真实地图夹具', ok: true, detail: 'SKIP：test/maps 下无地图（本地自备，不入库）' });
}

for (const name of mapNames) {
  check(`B 真实地图 ${name}`, () => {
    assert(pathJoin, 'runner 未注入 __websurfPathJoin');
    const text = readEntitiesLump(pathJoin!(mapDir, name));
    const blocks = parseEntityBlocks(text);
    assert(blocks.length > 100, `实体块过少: ${blocks.length}`);
    const host = createRecordingHost();
    const sys = new EntitySystem({
      host: host.host, maxEventsPerService: 20_000,
      log: () => { /* 地图里有大量未建模类，静默 */ },
    });
    sys.load({ entities_text: text, volumes: [] });
    const stats = sys.stats();
    const tplStats = sys.templateStats();
    eq(stats.entityCount + tplStats.suppressedMembers, blocks.length + 1, '实体数 + 摘除母版 = 块数 + 玩家');
    assert(stats.outputConnections > 0, '至少解析出一条 output 连接');
    // 跑几帧让 logic_auto / logic_timer / 延迟输出走一遍，验证不会抛错或死循环。
    for (let i = 0; i < 8; i++) sys.frame(0.1);
    const escCount = (text.match(/\x1b/g) ?? []).length;
    results.push({
      name: `B 统计 ${name}`,
      ok: true,
      detail: `blocks=${blocks.length} outputs=${stats.outputConnections} ESC=${escCount} classes=${Object.keys(stats.classCounts).length} 8帧后pending=${stats.pendingEvents}`,
    });
    sys.dispose();
  });
}

// ── C. 新 wasm 产物探针 ────────────────────────────────────────────────────
/** 验证 `export_entity_io()` 真的存在于运行时产物里，且 TS 侧能吃下完整数据（含 volumes）。 */
const wasmExport = runner.__websurfEntityIoFromBsp;
const probeMaps = mapNames.filter(
  (n) => n === 'surf_666.bsp' || n === 'ze_cursed_bear_tales_v1_2.bsp',
);
if (!wasmExport || probeMaps.length === 0) {
  results.push({
    name: 'C wasm 产物探针', ok: true,
    detail: 'SKIP：需先 npm run build:wasm，且 test/maps 下有本地地图夹具',
  });
} else {
  for (const name of probeMaps) {
    check(`C wasm 产物 ${name}`, () => {
      assert(pathJoin, 'runner 未注入 __websurfPathJoin');
      const json = wasmExport(pathJoin!(mapDir, name));
      const data = JSON.parse(json) as EntityIoPayload;
      const raw = readEntitiesLump(pathJoin!(mapDir, name));
      // 解码口径差异（Rust UTF-8 / 夹具 latin1）：只比对可通约量，避免「判据假结案」。
      eq(parseEntityBlocks(data.entities_text).length, parseEntityBlocks(raw).length, '实体块数');
      eq((data.entities_text.match(/\x1b/g) ?? []).length, (raw.match(/\x1b/g) ?? []).length, 'ESC 分隔串数');
      assert(/[A-Z]/.test(data.entities_text), '大小写未被小写化');
      assert(data.volumes.length > 0, '导出 brush 体积');
      const withPlanes = data.volumes.reduce((n, v) => n + v.brushes.filter((b) => b.planes.length > 0).length, 0);
      assert(withPlanes > 0, '凸包平面非空');

      const rec = createRecordingHost();
      const sys = new EntitySystem({ host: rec.host, maxEventsPerService: 20_000, log: () => {} });
      sys.load(data);
      // 取**加载瞬间**的快照：跑帧后 timesToFire 会删连接、Kill 会删实体，
      // 那时的计数与 B 组不可通约（判据假结案的另一个坑）。
      const loaded = sys.stats();
      const tplStats = sys.templateStats();
      eq(loaded.volumeEntities + tplStats.suppressedVolumeMembers, data.volumes.length, '体积全部挂回实体（含摘除母版）');
      if (name === 'ze_cursed_bear_tales_v1_2.bsp') {
        eq(tplStats.managed.length, 20, 'ze_cursed 20 个模板全接管');
        eq(tplStats.skippedMultiSite.length, 0, 'ze_cursed 无跳过多站点模板');
        sys.acceptInputOn('template_npc_maker_biscuit', 'ForceSpawn');
        sys.acceptInputOn('template_npc_maker_biscuit', 'ForceSpawn');
        sys.frame(0.05);
        assert(sys.entList.findFirstByName('npc_physbox_biscuit&0001'), 'biscuit #1 生成');
        assert(sys.entList.findFirstByName('npc_physbox_biscuit&0002'), 'biscuit #2 生成');
      }
      // 把玩家放进第一个 brush 的 AABB 中心，跑几帧走完整 touch → I/O 链。
      const first = data.volumes[0].brushes[0];
      rec.player.origin = [
        (first.mins[0] + first.maxs[0]) / 2,
        (first.mins[1] + first.maxs[1]) / 2,
        (first.mins[2] + first.maxs[2]) / 2,
      ];
      for (let i = 0; i < 5; i++) sys.frame(0.016);
      assert(sys.stats().pendingEvents < 20_000, '事件队列有界');
      results.push({
        name: `C 统计 ${name}`, ok: true,
        detail: `json=${(json.length / 1024).toFixed(0)}KB 实体=${loaded.entityCount} 连接=${loaded.outputConnections} 体积=${data.volumes.length}/${withPlanes}带平面`,
      });
      sys.dispose();
    });
  }
}

// ── 汇总 ──────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  if (r.ok) console.log(`  PASS  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
  else console.log(`  FAIL  ${r.name}\n${r.detail}`);
}
console.log(`\n实体 I/O 自测：${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) process.exitCode = 1;
