/**
 * VScript Squirrel 子集解释器单测：内联三份 ZE 地图脚本，覆盖解释器语义、adapter 契约、诊断与资源上限。
 * 运行：node --test src/scripts/test-vscript.mjs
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
  for (const dir of [root, path.join(root, 'apps', 'debug'), path.join(root, 'apps', 'game'), path.join(root, 'apps', 'viewer')]) {
    try { return require.resolve('esbuild', { paths: [dir] }); } catch { /* try next location */ }
  }
  throw new Error('esbuild not found in root or app node_modules');
}

const esbuild = createRequire(import.meta.url)(resolveEsbuild());
const tmpDir = mkdtempSync(path.join(tmpdir(), 'websurf-vscript-'));
process.on('exit', () => { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ } });
const built = await esbuild.build({
  entryPoints: [path.join(root, 'src/ts-shared/gameplay/vscript/index.ts')],
  bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false,
});
const bundlePath = path.join(tmpDir, 'vscript-bundle.mjs');
writeFileSync(bundlePath, built.outputFiles[0].text, 'utf8');
const vscript = await import(pathToFileURL(bundlePath).href);
const { createVScriptRuntime, DEFAULT_VSCRIPT_LIMITS, parseSource, VScriptSyntaxError } = vscript;

const BOSS_HP_SOURCE = "\n\nboss_health_lvl1 <- Entities.FindByName(null, \"lvl1_boss_health\")\nboss_health_lvl2 <- Entities.FindByName(null, \"lvl2_boss_health\")\nboss_health_lvl3 <- Entities.FindByName(null, \"lvl3_boss_health\")\nboss_health_lvl3b <- Entities.FindByName(null, \"lvl3_boss_health02\")\nboss_hp_text_lvl1 <- Entities.FindByName(null, \"text_lvl01\") \nboss_hp_text_lvl2 <- Entities.FindByName(null, \"text_lvl02\") \nboss_hp_text_lvl3 <- Entities.FindByName(null, \"text_lvl03\") \nboss_hp_text_lvl3b <- Entities.FindByName(null, \"text_lvl03b\") \n\n\n\nfunction UpdateHealth01()\n{\n\tboss_health_lvl1 <- Entities.FindByName(null, \"lvl1_boss_health\")\n\tboss_hp_text_lvl1.__KeyValueFromString(\"message\", \"HP: \" + boss_health_lvl1.GetHealth())\n}\n\nfunction UpdateHealth02()\n{\n\tboss_health_lvl2 <- Entities.FindByName(null, \"lvl2_boss_health\")\n\tboss_hp_text_lvl2.__KeyValueFromString(\"message\", \"HP: \" + boss_health_lvl2.GetHealth())\n}\n\nfunction UpdateHealth03()\n{\n\tboss_health_lvl3 <- Entities.FindByName(null, \"lvl3_boss_health\")\n\tboss_hp_text_lvl3.__KeyValueFromString(\"message\", \"HP: \" + boss_health_lvl3.GetHealth())\n}\n\nfunction UpdateHealth03b()\n{\n\tboss_health_lvl3b <- Entities.FindByName(null, \"lvl3_boss_health02\")\n\tboss_hp_text_lvl3b.__KeyValueFromString(\"message\", \"HP: \" + boss_health_lvl3b.GetHealth())\n}";
const MOVING_NPC_SOURCE = [
  "//===============================================================\\\\",
  "//\tMOVING NPC SCRIPT+PREFAB - BY LUFFAREN (STEAM_1:1:22521282)  \\\\",
  "//===============================================================\\\\\t",
  "//----------[WHAT IT IS]----------\\\\",
  "//\tThis script+prefab is for the sole purpose of moving a physbox after a player",
  "//\tPlayer targeting + movement logic is included, the rest is up to you to add",
  "//\tThe func_physbox in this prefab is the base/script holder, you can parent whatever you need to it",
  "//\tIt supports multiple templates/variants, you just gotta copy+\"paste special\" for different targetnames",
  "//===============================================================\\\\",
  "//----------[HOW IT WORKS]----------\\\\",
  "//\t> the prefab is spawned in by any means through your map",
  "//\t> the prefab sets the thrusters to this script at 0.00 seconds",
  "//\t> the prefab runs Start(); to this script at 0.05 seconds",
  "//\t> the Start(); method starts ticking by Tick();",
  "//\t> the Tick(); method keeps ticking at the rate of the variable \"TICKRATE\"",
  "//\t> the Stop(); method can be called to stop the tick at any time",
  "//\t> every time the Tick(); method is called, it runs/checks the following:",
  "//\t> ---->\tcheck if the ticking is still active, or if the Stop(); method was called",
  "//\t> ---->\tcheck if the target is null/invalid/not CT/dead and if it's time to retarget, if so it calls the SearchTarget(); method",
  "//\t> ---->\tfigure out the angle difference between self and the target",
  "//\t> ---->\tdisable+set angles+enable the thrusters to match the direction (it makes the physbox move), and that's it!",
  "//\t> when the SearchTarget(); method is called, it'll scan for players as a potential new target to follow",
  "//\t> the SearchTarget(); requirements to target a new player is the following:",
  "//\t> ---->\ttarget must be of the class \"Player\"",
  "//\t> ---->\ttarget must be valid/not null (just in case of some disconnect/spectator being detected)",
  "//\t> ---->\ttarget must be a CT (team 3 = CT, team 2 = T)",
  "//\t> ---->\ttarget must have above 0 health (so the player is not dead)",
  "//\t> if all SearchTarget(); requirements are met, it will add the player as a candidate",
  "//\t> after the SearchTarget(); scan is done, it will pick a random candidate as the new target",
  "//\t> (you can change the targeting requrirements/logic in the SearchTarget(); method below, if you want/need)",
  "//===============================================================\\\\",
  "//----------[NOTES]----------\\\\",
  "//\t(NOTE: changes to the script only requires a round restart to take effect)",
  "//\t(NOTE: if/when killing the npc prefab, run the Stop(); function, then kill things with a delay over \"TICKRATE\")",
  "//\t(NOTE: You can remove/replace the prefab chicken prop_dynamic with some other visual)",
  "//\t(NOTE: You can remove the prefab phys_keepupright, though it's not recommended as it might fall over)",
  "//===============================================================\\\\",
  "//----------[VARIABLES]----------\\\\",
  "\tTICKRATE \t\t<- \t0.10;\t//the rate (seconds) in which the logic should tick",
  "\tTARGET_DISTANCE <- \t5000;\t//the distance to search for targets",
  "\tRETARGET_TIME \t<- \t7.50;\t//the amount of time to run before picking a new target",
  "\tSPEED_FORWARD \t<- \t1.00;\t//forward speed modifier \t(0.5=half, 2.0=double, etc)",
  "\tSPEED_TURNING \t<- \t1.00;\t//side speed modifier \t \t(0.5=half, 2.0=double, etc)",
  "//===============================================================\\\\",
  "//----------[THE MAIN SCRIPT]----------\\\\",
  "target <- null;",
  "tf <- null;",
  "ts <- null;",
  "ttime <- 0.00;",
  "ticking <- false;",
  "function Start(){if(!ticking){ticking = true;Tick();}}",
  "function Stop(){if(ticking){ticking = false;}}",
  "function Tick()",
  "{",
  "\tif(ticking)",
  "\t\tEntFireByHandle(self,\"RunScriptCode\",\"Tick();\",TICKRATE,null,null);",
  "\telse",
  "\t{",
  "\t\tEntFireByHandle(tf,\"Deactivate\",\"\",0.00,null,null);",
  "\t\tEntFireByHandle(ts,\"Deactivate\",\"\",0.00,null,null);",
  "\t\treturn;",
  "\t}",
  "\tEntFireByHandle(tf,\"Deactivate\",\"\",0.00,null,null);",
  "\tEntFireByHandle(ts,\"Deactivate\",\"\",0.00,null,null);\t",
  "\tif(target==null||!target.IsValid()||target.GetHealth()<=0.00||target.GetTeam()!=3||ttime>=RETARGET_TIME)",
  "\t\treturn SearchTarget();",
  "\tttime+=TICKRATE;",
  "\tEntFireByHandle(tf,\"Activate\",\"\",0.02,null,null);",
  "\tEntFireByHandle(ts,\"Activate\",\"\",0.02,null,null);",
  "\tlocal sa = self.GetAngles().y;",
  "\tlocal ta = GetTargetYaw(self.GetOrigin(),target.GetOrigin());",
  "\tlocal ang = abs((sa-ta+360)%360);",
  "\tif(ang>=180)EntFireByHandle(ts,\"AddOutput\",\"angles 0 270 0\",0.00,null,null);",
  "\telse EntFireByHandle(ts,\"AddOutput\",\"angles 0 90 0\",0.00,null,null);",
  "\tlocal angdif = (sa-ta-180);",
  "\twhile(angdif>360){angdif-=180;}",
  "\twhile(angdif< -180){angdif+=360;}",
  "\tangdif=abs(angdif);",
  "\tlocal tdist = GetDistance(self.GetOrigin(),target.GetOrigin());",
  "\tlocal tdistz = (target.GetOrigin().z-self.GetOrigin().z);",
  "\tEntFireByHandle(tf,\"AddOutput\",\"force \"+(3000*SPEED_FORWARD).tostring(),0.00,null,null);",
  "\tEntFireByHandle(ts,\"AddOutput\",\"force \"+((3*SPEED_TURNING)*angdif).tostring(),0.00,null,null);\t",
  "}",
  "function SearchTarget()",
  "{",
  "\tttime = 0.00;",
  "\ttarget = null;",
  "\tlocal h = null;",
  "\tlocal candidates = [];",
  "\twhile(null!=(h=Entities.FindInSphere(h,self.GetOrigin(),TARGET_DISTANCE)))",
  "\t{",
  "\t\t//check if target is a valid player + CT team(3) + health above 0 (not dead)",
  "\t\tif(h.GetClassname()==\"player\"&&h.GetTeam()==3&&h.GetHealth()>0)",
  "\t\t{",
  "\t\t\t//check if the target is in sight of the npc (this physbox origin+48 height)",
  "\t\t\tif(TraceLine(self.GetOrigin()+Vector(0,0,40),h.GetOrigin()+Vector(0,0,48),self)==1.00)",
  "\t\t\t\tcandidates.push(h);//if everything required is OK, add the target to the list of candidates",
  "\t\t}",
  "\t}",
  "\tif(candidates.len()==0)return;",
  "\ttarget = candidates[RandomInt(0,candidates.len()-1)];",
  "}",
  "function GetTargetYaw(start,target)",
  "{",
  "\tlocal yaw = 0.00;",
  "\tlocal v = Vector(start.x-target.x,start.y-target.y,start.z-target.z);",
  "\tlocal vl = sqrt(v.x*v.x+v.y*v.y);",
  "\tyaw = 180*acos(v.x/vl)/3.14159;",
  "\tif(v.y<0)",
  "\t\tyaw=-yaw;",
  "\treturn yaw;",
  "}",
  "function SetThruster(forward){if(forward)tf=caller;else ts=caller;}",
  "function GetDistance(v1,v2){return sqrt((v1.x-v2.x)*(v1.x-v2.x)+(v1.y-v2.y)*(v1.y-v2.y)+(v1.z-v2.z)*(v1.z-v2.z));}",
  "//===============================================================\\\\",
].join('\n');
const PRECACHE_SOURCE = "function Precache(){\n  self.PrecacheScriptSound(\"raphi/sound01.mp3\");\n  self.PrecacheScriptSound(\"raphi/sound02.mp3\");\n  self.PrecacheScriptSound(\"raphi/sound03.mp3\");\n}";

function expectOk(result, label) {
  if (!result.ok || result.error !== null) {
    const detail = result.error ? result.error.kind + ': ' + result.error.message + ' (line ' + result.error.line + ')' : 'unknown';
    assert.fail((label || 'result') + ' should succeed, got ' + detail);
  }
  return result;
}

function expectFail(result, kind, label) {
  assert.equal(result.ok, false, (label || 'result') + ' should fail');
  assert.ok(result.error, (label || 'result') + ' should carry an error diagnostic');
  assert.equal(result.error.kind, kind, (label || 'result') + ' diagnostic kind: ' + result.error.kind + ' / ' + result.error.message);
  return result.error;
}

function approx(actual, expected, epsilon) {
  assert.ok(Math.abs(actual - expected) <= (epsilon || 1e-9) * Math.max(1, Math.abs(expected)), 'expected ' + expected + ' got ' + actual);
}

function createMockHost(options) {
  const opts = options || {};
  const entities = new Map();
  const records = {
    findByName: [], findInSphere: [], keyValue: [], precacheSounds: [], scheduled: [],
    traceLines: [], setOrigin: [], setAngles: [], setAbsVelocity: [], overlay: [], logs: [],
  };
  const textMessages = new Map();
  const blockedEnds = opts.blockedEnds || [];
  function sortedIds() { return [...entities.keys()].sort((a, b) => a - b); }
  const adapter = {
    findByName(previousIndex, targetName) {
      records.findByName.push({ previousIndex, targetName });
      const id = sortedIds().find((i) => i > (previousIndex === null ? -1 : previousIndex) && entities.get(i).targetname === targetName);
      return id === undefined ? null : id;
    },
    findInSphere(previousIndex, origin, radius) {
      records.findInSphere.push({ previousIndex, origin: { ...origin }, radius });
      const id = sortedIds().find((i) => {
        if (i <= (previousIndex === null ? -1 : previousIndex)) return false;
        const p = entities.get(i).origin;
        const dx = p.x - origin.x, dy = p.y - origin.y, dz = p.z - origin.z;
        return dx * dx + dy * dy + dz * dz <= radius * radius;
      });
      return id === undefined ? null : id;
    },
    getClassname(index) { return entities.get(index).classname; },
    getTeam(index) { return entities.get(index).team; },
    getHealth(index) { return entities.get(index).health; },
    getOrigin(index) { return { ...entities.get(index).origin }; },
    getAngles(index) { return { ...entities.get(index).angles }; },
    keyValueFromString(index, key, value) {
      records.keyValue.push({ index, key, value });
      const entity = entities.get(index);
      if (key === 'message' && entity && entity.targetname) textMessages.set(entity.targetname, value);
    },
    scheduleInput(targetIndex, input, value, delaySeconds, activatorIndex, callerIndex) {
      records.scheduled.push({ targetIndex, input, value, delaySeconds, activatorIndex, callerIndex });
    },
    precacheScriptSound(soundName, entityIndex) { records.precacheSounds.push({ soundName, entityIndex }); },
    isValid(index) { const e = entities.get(index); return Boolean(e && e.valid !== false); },
    traceLine(start, end, ignoreIndex) {
      records.traceLines.push({ start: { ...start }, end: { ...end }, ignoreIndex });
      if (typeof opts.traceLine === 'function') return opts.traceLine(start, end, ignoreIndex);
      return blockedEnds.some((p) => p[0] === end.x && p[1] === end.y && p[2] === end.z) ? 0 : 1;
    },
    setOrigin(index, origin) { records.setOrigin.push({ index, origin: { ...origin } }); entities.get(index).origin = { ...origin }; },
    setAngles(index, angles) { records.setAngles.push({ index, angles: { ...angles } }); },
    setAbsVelocity(index, velocity) { records.setAbsVelocity.push({ index, velocity: { ...velocity } }); },
    setScriptOverlayMaterial(index, material) { records.overlay.push({ index, material }); },
    log(message, entityIndex) { records.logs.push({ message, entityIndex }); },
  };
  return {
    entities, records, textMessages, adapter,
    addEntity(def) {
      const entity = { valid: true, classname: '', targetname: null, team: 0, health: 0, origin: { x: 0, y: 0, z: 0 }, angles: { x: 0, y: 0, z: 0 }, ...def };
      entities.set(entity.index, entity);
      return entity;
    },
  };
}

// ---- 地图脚本内联验证 ----

test('map boss_hp.nut: UpdateHealth01..03b re-find bosses and write HP text', () => {
  const host = createMockHost();
  host.addEntity({ index: 1, targetname: 'lvl1_boss_health', classname: 'func_breakable', health: 120 });
  host.addEntity({ index: 2, targetname: 'lvl2_boss_health', classname: 'func_breakable', health: 250 });
  host.addEntity({ index: 3, targetname: 'lvl3_boss_health', classname: 'func_breakable', health: 300 });
  host.addEntity({ index: 4, targetname: 'lvl3_boss_health02', classname: 'func_breakable', health: 450 });
  host.addEntity({ index: 5, targetname: 'text_lvl01', classname: 'env_text' });
  host.addEntity({ index: 6, targetname: 'text_lvl02', classname: 'env_text' });
  host.addEntity({ index: 7, targetname: 'text_lvl03', classname: 'env_text' });
  host.addEntity({ index: 8, targetname: 'text_lvl03b', classname: 'env_text' });
  host.addEntity({ index: 10, targetname: 'boss_hp_timer', classname: 'logic_timer' });
  const runtime = createVScriptRuntime(host.adapter);
  const loaded = expectOk(runtime.loadScript(10, BOSS_HP_SOURCE, { filename: 'boss_hp.nut' }), 'loadScript');
  assert.equal(loaded.kind, 'loadScript');
  assert.equal(runtime.hasScope(10), true);
  assert.deepEqual(host.records.findByName.map((c) => c.targetName), ['lvl1_boss_health', 'lvl2_boss_health', 'lvl3_boss_health', 'lvl3_boss_health02', 'text_lvl01', 'text_lvl02', 'text_lvl03', 'text_lvl03b']);
  const cases = [
    ['UpdateHealth01', 'text_lvl01', 'HP: 120'],
    ['UpdateHealth02', 'text_lvl02', 'HP: 250'],
    ['UpdateHealth03', 'text_lvl03', 'HP: 300'],
    ['UpdateHealth03b', 'text_lvl03b', 'HP: 450'],
  ];
  for (const [fn, textName, expected] of cases) {
    const result = expectOk(runtime.callFunction(10, fn), fn);
    assert.equal(result.kind, 'callFunction');
    assert.equal(result.value, null);
    assert.equal(host.textMessages.get(textName), expected, fn + ' writes ' + textName);
  }
  host.entities.get(2).health = 80;
  expectOk(runtime.callFunction(10, 'UpdateHealth02'));
  assert.equal(host.textMessages.get('text_lvl02'), 'HP: 80');
  assert.equal(host.records.keyValue.filter((r) => r.key === 'message').length, 5);
  assert.deepEqual(host.records.keyValue[0], { index: 5, key: 'message', value: 'HP: 120' });
});

test('map boss_hp.nut respawn: ::boss1/::boss2 root handles + activator + SetOrigin', () => {
  const host = createMockHost();
  host.addEntity({ index: 20, classname: 'logic_timer' });
  host.addEntity({ index: 21, classname: 'logic_timer' });
  host.addEntity({ index: 30, classname: 'info_target', origin: { x: 100, y: 200, z: 300 } });
  const runtime = createVScriptRuntime(host.adapter);
  expectOk(runtime.runScriptCode(20, '::boss1 <- self;'));
  expectOk(runtime.runScriptCode(21, '::boss2 <- self;'));
  expectOk(runtime.runScriptCode(20, 'boss1.SetOrigin(activator.GetOrigin()+Vector(0,0,10));', { activatorIndex: 30 }));
  expectOk(runtime.runScriptCode(21, 'boss2.SetOrigin(activator.GetOrigin());', { activatorIndex: 30 }));
  assert.deepEqual(host.records.setOrigin, [
    { index: 20, origin: { x: 100, y: 200, z: 310 } },
    { index: 21, origin: { x: 100, y: 200, z: 300 } },
  ]);
});

test('map precache.nut: Precache() records three sound names', () => {
  const host = createMockHost();
  host.addEntity({ index: 632, targetname: 'scripterino', classname: 'logic_script' });
  const runtime = createVScriptRuntime(host.adapter);
  expectOk(runtime.loadScript(632, PRECACHE_SOURCE, { filename: 'precache.nut' }));
  assert.equal(host.records.precacheSounds.length, 0);
  const result = expectOk(runtime.callFunction(632, 'Precache'));
  assert.equal(result.value, null);
  assert.deepEqual(host.records.precacheSounds, [
    { soundName: 'raphi/sound01.mp3', entityIndex: 632 },
    { soundName: 'raphi/sound02.mp3', entityIndex: 632 },
    { soundName: 'raphi/sound03.mp3', entityIndex: 632 },
  ]);
});

test('map moving_npc.nut: Start/Tick search visible CT players and schedule thruster inputs', () => {
  const host = createMockHost({ blockedEnds: [[600, 0, 48]] });
  host.addEntity({ index: 200, classname: 'func_physbox', origin: { x: 0, y: 0, z: 0 }, angles: { x: 0, y: 0, z: 0 } });
  host.addEntity({ index: 201, classname: 'phys_thruster' });
  host.addEntity({ index: 202, classname: 'phys_thruster' });
  host.addEntity({ index: 301, classname: 'player', team: 3, health: 100, origin: { x: 1000, y: 0, z: 0 } });
  host.addEntity({ index: 302, classname: 'player', team: 2, health: 100, origin: { x: 900, y: 0, z: 0 } });
  host.addEntity({ index: 303, classname: 'player', team: 3, health: 0, origin: { x: 800, y: 0, z: 0 } });
  host.addEntity({ index: 304, classname: 'prop_physics', team: 3, health: 100, origin: { x: 700, y: 0, z: 0 } });
  host.addEntity({ index: 305, classname: 'player', team: 3, health: 100, origin: { x: 600, y: 0, z: 0 } });
  host.addEntity({ index: 306, classname: 'player', team: 3, health: 100, origin: { x: 1200, y: 300, z: 0 } });
  const runtime = createVScriptRuntime(host.adapter, { rng: () => 0.99 });
  expectOk(runtime.loadScript(200, MOVING_NPC_SOURCE, { filename: 'moving_npc.nut' }));
  expectOk(runtime.runScriptCode(200, 'SetThruster(true);', { callerIndex: 201 }));
  expectOk(runtime.runScriptCode(200, 'SetThruster(false);', { callerIndex: 202 }));
  const started = expectOk(runtime.callFunction(200, 'Start'), 'Start');
  assert.equal(started.value, null);
  const firstSchedule = host.records.scheduled.slice();
  assert.deepEqual(firstSchedule, [
    { targetIndex: 200, input: 'RunScriptCode', value: 'Tick();', delaySeconds: 0.1, activatorIndex: null, callerIndex: null },
    { targetIndex: 201, input: 'Deactivate', value: '', delaySeconds: 0, activatorIndex: null, callerIndex: null },
    { targetIndex: 202, input: 'Deactivate', value: '', delaySeconds: 0, activatorIndex: null, callerIndex: null },
  ]);
  assert.deepEqual(host.records.findInSphere.map((c) => c.previousIndex), [null, 200, 201, 202, 301, 302, 303, 304, 305, 306]);
  assert.equal(host.records.findInSphere[0].radius, 5000);
  assert.deepEqual(host.records.findInSphere[0].origin, { x: 0, y: 0, z: 0 });
  assert.deepEqual(host.records.traceLines, [
    { start: { x: 0, y: 0, z: 40 }, end: { x: 1000, y: 0, z: 48 }, ignoreIndex: 200 },
    { start: { x: 0, y: 0, z: 40 }, end: { x: 600, y: 0, z: 48 }, ignoreIndex: 200 },
    { start: { x: 0, y: 0, z: 40 }, end: { x: 1200, y: 300, z: 48 }, ignoreIndex: 200 },
  ]);
  // 已在 ticking 时重复 Start 不应多调度或重新搜索
  expectOk(runtime.callFunction(200, 'Start'));
  assert.equal(host.records.scheduled.length, firstSchedule.length);
  assert.equal(host.records.findInSphere.length, 10);
  // 模拟 host 在 0.1 秒后执行已调度的 RunScriptCode Tick();
  const tickStart = host.records.scheduled.length;
  const scheduledTick = firstSchedule[0];
  expectOk(runtime.runScriptCode(200, scheduledTick.value, { activatorIndex: scheduledTick.activatorIndex, callerIndex: scheduledTick.callerIndex }));
  const tickSchedule = host.records.scheduled.slice(tickStart);
  assert.equal(tickSchedule.length, 8);
  assert.deepEqual(tickSchedule[0], { targetIndex: 200, input: 'RunScriptCode', value: 'Tick();', delaySeconds: 0.1, activatorIndex: null, callerIndex: null });
  assert.deepEqual(tickSchedule[1], { targetIndex: 201, input: 'Deactivate', value: '', delaySeconds: 0, activatorIndex: null, callerIndex: null });
  assert.deepEqual(tickSchedule[2], { targetIndex: 202, input: 'Deactivate', value: '', delaySeconds: 0, activatorIndex: null, callerIndex: null });
  assert.deepEqual(tickSchedule[3], { targetIndex: 201, input: 'Activate', value: '', delaySeconds: 0.02, activatorIndex: null, callerIndex: null });
  assert.deepEqual(tickSchedule[4], { targetIndex: 202, input: 'Activate', value: '', delaySeconds: 0.02, activatorIndex: null, callerIndex: null });
  assert.deepEqual(tickSchedule[5], { targetIndex: 202, input: 'AddOutput', value: 'angles 0 90 0', delaySeconds: 0, activatorIndex: null, callerIndex: null });
  assert.deepEqual(tickSchedule[6], { targetIndex: 201, input: 'AddOutput', value: 'force 3000', delaySeconds: 0, activatorIndex: null, callerIndex: null });
  assert.equal(tickSchedule[7].targetIndex, 202);
  assert.equal(tickSchedule[7].input, 'AddOutput');
  assert.equal(tickSchedule[7].delaySeconds, 0);
  assert.ok(tickSchedule[7].value.startsWith('force '));
  const vx = 0 - 1200, vy = 0 - 300;
  const vl = Math.sqrt(vx * vx + vy * vy);
  let expectedYaw = 180 * Math.acos(vx / vl) / 3.14159;
  if (vy < 0) expectedYaw = -expectedYaw;
  let expectedAng = Math.abs((0 - expectedYaw + 360) % 360);
  assert.ok(expectedAng < 180, 'target should be on the 90-degree side');
  let expectedAngDif = 0 - expectedYaw - 180;
  while (expectedAngDif > 360) expectedAngDif -= 180;
  while (expectedAngDif < -180) expectedAngDif += 360;
  expectedAngDif = Math.abs(expectedAngDif);
  const turningForce = Number(tickSchedule[7].value.slice('force '.length));
  approx(turningForce, 3 * 1 * expectedAngDif, 1e-9);
  assert.ok(turningForce > 10, 'turning force should be non-trivial for an off-axis target');
  // Stop() 后 Tick 只关闭推进器，不再自调度
  expectOk(runtime.callFunction(200, 'Stop'));
  const stopStart = host.records.scheduled.length;
  expectOk(runtime.runScriptCode(200, 'Tick();'));
  assert.deepEqual(host.records.scheduled.slice(stopStart), [
    { targetIndex: 201, input: 'Deactivate', value: '', delaySeconds: 0, activatorIndex: null, callerIndex: null },
    { targetIndex: 202, input: 'Deactivate', value: '', delaySeconds: 0, activatorIndex: null, callerIndex: null },
  ]);
});

test('map moving_npc.nut: dead target triggers SearchTarget and picks the remaining visible candidate', () => {
  const host = createMockHost({ blockedEnds: [[600, 0, 48]] });
  host.addEntity({ index: 200, classname: 'func_physbox', origin: { x: 0, y: 0, z: 0 }, angles: { x: 0, y: 0, z: 0 } });
  host.addEntity({ index: 201, classname: 'phys_thruster' });
  host.addEntity({ index: 202, classname: 'phys_thruster' });
  host.addEntity({ index: 301, classname: 'player', team: 3, health: 100, origin: { x: 1000, y: 0, z: 0 } });
  host.addEntity({ index: 305, classname: 'player', team: 3, health: 100, origin: { x: 600, y: 0, z: 0 } });
  host.addEntity({ index: 306, classname: 'player', team: 3, health: 100, origin: { x: 1200, y: 300, z: 0 } });
  const runtime = createVScriptRuntime(host.adapter, { rng: () => 0.99 });
  expectOk(runtime.loadScript(200, MOVING_NPC_SOURCE));
  expectOk(runtime.runScriptCode(200, 'SetThruster(true);', { callerIndex: 201 }));
  expectOk(runtime.runScriptCode(200, 'SetThruster(false);', { callerIndex: 202 }));
  expectOk(runtime.callFunction(200, 'Start'));
  // 第一轮选中 306；将其血量改为 0 后下一次 Tick 应重搜并选 301
  host.entities.get(306).health = 0;
  const searchBefore = host.records.findInSphere.length;
  const scheduledBefore = host.records.scheduled.length;
  expectOk(runtime.callFunction(200, 'Tick'));
  assert.equal(host.records.findInSphere.length, searchBefore + 7);
  const scheduled = host.records.scheduled.slice(scheduledBefore);
  assert.equal(scheduled.length, 3);
  assert.equal(scheduled.some((s) => s.input === 'Activate' || s.input === 'AddOutput'), false);
  // 下一拍应把 301 当作目标并应用推进力
  const beforeNext = host.records.scheduled.length;
  expectOk(runtime.runScriptCode(200, 'Tick();'));
  const nextTick = host.records.scheduled.slice(beforeNext);
  assert.ok(nextTick.some((s) => s.targetIndex === 201 && s.input === 'Activate' && s.delaySeconds === 0.02));
  assert.ok(nextTick.some((s) => s.targetIndex === 201 && s.input === 'AddOutput' && s.value === 'force 3000'));
  // 301 在正后方（yaw 约 180），转向力接近 0
  const turn = nextTick.find((s) => s.targetIndex === 202 && s.input === 'AddOutput' && s.value.startsWith('force '));
  assert.ok(turn && turn.value.startsWith('force '));
  assert.ok(Number(turn.value.slice('force '.length)) < 1);
});

// ---- 解释器语言与运行时语义 ----

test('language: arithmetic, bitwise, logic, ternary, comments, strings, loops', () => {
  const host = createMockHost();
  const runtime = createVScriptRuntime(host.adapter, { rng: () => 0 });
  const program = [
    '// line comment',
    '# hash comment',
    '/* block comment */',
    'sideCount <- 0;',
    'function sideEffect() { sideCount++; return true; }',
    'function run() {',
    '  local a = 1 + 2 * 3;',
    '  local b = (1 + 2) * 3;',
    '  local c = 10 % 3;',
    '  local d = 2 << 3;',
    '  local e = 7 & 3;',
    '  local f = 1 | 4;',
    '  local g = 6 ^ 3;',
    '  local h = ~0;',
    '  local i = -5;',
    '  local j = 100 / 4;',
    '  local flag = !false && (a == 7) && (b != 0);',
    '  local tern = flag ? "yes" : "no";',
    '  local str = "HP: " + 120;',
    '  local single = \'ok\';',
    '  local raw = @"a ""b"" c";',
    '  local fs = 0;',
    '  foreach (v in [1, 2, 3]) { fs += v; }',
    '  local loopSum = 0;',
    '  for (local k = 0; k < 5; k++) { if (k == 2) continue; if (k == 4) break; loopSum += k; }',
    '  local w = 0;',
    '  while (w < 3) { w++; }',
    '  local dw = 0;',
    '  do { dw += 2; } while (dw < 5);',
    '  local keys = [];',
    '  foreach (idx, val in ["a", "b"]) { keys.push(tostring(idx) + val); }',
    '  local obj = { x = 1, y = "two", ["z"] = 3 };',
    '  local tkeys = [];',
    '  foreach (k, v in obj) { tkeys.push(tostring(k)); }',
    '  local nullEq = (null == null) && !(null == 0);',
    '  local vecEq = (Vector(1, 2, 3) == Vector(1, 2, 3));',
    '  local arrEq = !([1] == [1]);',
    '  local sc1 = false && sideEffect();',
    '  local sc2 = true || sideEffect();',
    '  local sc3 = true && sideEffect();',
    '  local sc4 = false || sideEffect();',
    '  local sc5 = (false || 1);',
    '  local sc6 = (0 || "");',
    '  return [a, b, c, d, e, f, g, h, i, j, flag, tern, str, single, raw, fs, loopSum, w, dw, keys, tkeys, nullEq, vecEq, arrEq, sideCount, sc1, sc2, sc3, sc4, sc5, sc6];',
    '}',
  ].join('\n');
  expectOk(runtime.loadScript(1, program));
  const res = expectOk(runtime.callFunction(1, 'run'));
  const v = res.value.items;
  assert.deepEqual(v.slice(0, 19), [7, 9, 1, 16, 3, 5, 5, -1, -5, 25, true, "yes", "HP: 120", "ok", 'a "b" c', 6, 4, 3, 6]);
  assert.deepEqual(v[19].items, ["0a", "1b"]);
  assert.deepEqual(v[20].items, ["x", "y", "z"]);
  assert.deepEqual(v.slice(21), [true, true, true, 2, false, true, true, true, true, false]);
  assert.deepEqual(expectOk(runtime.runScriptCode(1, 'return sideCount;')).value, 2);
});

test('language: functions, locals/globals, root table, closures, this, call args', () => {
  const host = createMockHost();
  const runtime = createVScriptRuntime(host.adapter);
  const program = [
    'counter <- 0;',
    'function add(a, b) { counter += 1; return a + b; }',
    'function setGlobal(v) { fromCall <- v; }',
    'function getFromCall() { return fromCall; }',
    'function bumpLocal() { local counter = 100; counter += 1; return counter; }',
    'local secret = 5;',
    'function readSecret() { return secret; }',
    'local fixed = 50;',
    'function mutateFixed() { fixed += 1; return fixed; }',
    '::shared <- { calls = 0 };',
    'function bumpShared() { ::shared.calls += 1; return ::shared.calls; }',
    'function makeAdder(n) { return function(x) { return x + n; }; }',
    'function useAdder() { local add10 = makeAdder(10); return add10(5); }',
    'function callClosure() { local f = function(x) { return x * 2; }; return f(21); }',
    'function fact(n) { if (n <= 1) return 1; return n * fact(n - 1); }',
    'function defaults(a, b) { return tostring(a) + "," + tostring(b); }',
    'function forwardCall() { return later(3); }',
    'function later(x) { return x + 4; }',
    'local obj = { v = 7, getV = function() { return this.v; } };',
    'function useThis() { return obj.getV(); }',
    'function anonymousThis() { local o = { v = 11, get = function() { return this.v; } }; return o.get(); }',
    'function accept(v, arr) { return v.x + arr[1] + arr.len(); }',
    'function readField(o) { return o.k; }',
    'function makeReturner() { local x = 1; function inner() { x += 1; return x; } return inner; }',
    'function callReturner() { local r = makeReturner(); return [r(), r(), r()]; }',
  ].join('\n');
  expectOk(runtime.loadScript(1, program));
  assert.equal(expectOk(runtime.callFunction(1, 'add', [2, 3])).value, 5);
  assert.equal(expectOk(runtime.callFunction(1, 'add', [1, 1])).value, 2);
  assert.equal(expectOk(runtime.callFunction(1, 'bumpLocal')).value, 101);
  assert.equal(expectOk(runtime.callFunction(1, 'bumpLocal')).value, 101);
  assert.equal(expectOk(runtime.callFunction(1, 'add', [0, 0])).value, 0);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return counter;')).value, 3);
  assert.equal(expectOk(runtime.callFunction(1, 'readSecret')).value, 5);
  assert.equal(expectOk(runtime.callFunction(1, 'mutateFixed')).value, 51);
  assert.equal(expectOk(runtime.callFunction(1, 'mutateFixed')).value, 52);
  expectOk(runtime.callFunction(1, 'setGlobal', [9]));
  assert.equal(expectOk(runtime.callFunction(1, 'getFromCall')).value, 9);
  assert.equal(expectOk(runtime.callFunction(1, 'bumpShared')).value, 1);
  assert.equal(expectOk(runtime.callFunction(1, 'bumpShared')).value, 2);
  expectOk(runtime.loadScript(2, 'function readShared() { return ::shared.calls; }\nfunction leakCheck() { return counter; }'));
  assert.equal(expectOk(runtime.callFunction(2, 'readShared')).value, 2);
  expectFail(runtime.callFunction(2, 'leakCheck'), 'runtime');
  expectFail(runtime.runScriptCode(2, 'return fixed;'), 'runtime');
  assert.equal(expectOk(runtime.callFunction(1, 'useAdder')).value, 15);
  assert.equal(expectOk(runtime.callFunction(1, 'callClosure')).value, 42);
  assert.equal(expectOk(runtime.callFunction(1, 'fact', [5])).value, 120);
  assert.equal(expectOk(runtime.callFunction(1, 'defaults', [1])).value, '1,null');
  assert.equal(expectOk(runtime.callFunction(1, 'defaults', [1, 2])).value, '1,2');
  assert.equal(expectOk(runtime.callFunction(1, 'forwardCall')).value, 7);
  assert.equal(expectOk(runtime.callFunction(1, 'useThis')).value, 7);
  assert.equal(expectOk(runtime.callFunction(1, 'anonymousThis')).value, 11);
  assert.deepEqual(expectOk(runtime.callFunction(1, 'callReturner')).value.items, [2, 3, 4]);
  assert.equal(expectOk(runtime.callFunction(1, 'accept', [{ x: 1, y: 2, z: 3 }, [10, 20, 30]])).value, 24);
  assert.equal(expectOk(runtime.callFunction(1, 'readField', [{ k: 'ok' }])).value, 'ok');
  assert.equal(expectOk(runtime.callFunction(1, 'add', [4, 5])).value, 9);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return counter;')).value, 4);
  const notFn = expectFail(runtime.callFunction(1, 'counter'), 'runtime');
  assert.match(notFn.message, /counter/);
  const missing = expectFail(runtime.callFunction(1, 'doesNotExist'), 'runtime');
  assert.match(missing.message, /doesNotExist/);
  const extra = expectFail(runtime.callFunction(1, 'add', [1, 2], { activatorIndex: 999 }), 'runtime');
  assert.ok(extra);
});

test('language: arrays, tables, strings and indexing', () => {
  const host = createMockHost();
  const runtime = createVScriptRuntime(host.adapter);
  const program = [
    'function arrayOps() {',
    '  local a = [1, 2, 3];',
    '  local out = [];',
    '  out.push(a.len());',
    '  out.push(a[0]);',
    '  a[1] = 20;',
    '  out.push(a[0] + a[1] + a[2]);',
    '  out.push(a.pop());',
    '  out.push(a.len());',
    '  out.push(a.top());',
    '  a.insert(1, 15);',
    '  out.push(a.remove(0));',
    '  a.extend([30, 40]);',
    '  out.push(a.len());',
    '  out.push(a.slice(1, 3).len());',
    '  a.reverse();',
    '  out.push(a[0]);',
    '  out.push(a.tostring());',
    '  return out;',
    '}',
    'function tableOps() {',
    '  local t = { a = 1, b = "two" };',
    '  local out = [];',
    '  out.push(t.len());',
    '  out.push(t["a"] + 1);',
    '  out.push(t.b);',
    '  out.push(t.rawin("a"));',
    '  out.push(t.rawget("missing") == null);',
    '  t.rawset("c", 3);',
    '  out.push(t.c);',
    '  t.rawdelete("a");',
    '  out.push(t.rawin("a"));',
    '  t.clear();',
    '  out.push(t.len());',
    '  return out;',
    '}',
    'function indexing() {',
    '  local t = {};',
    '  local key = 1 + 1;',
    '  t[key] = "number-key";',
    '  t["k" + "2"] = "concat-key";',
    '  local s = "abcdef";',
    '  local out = [];',
    '  out.push(t[2]);',
    '  out.push(t["k2"]);',
    '  out.push(s[2]);',
    '  out.push(s.len());',
    '  out.push(s.slice(1, 3));',
    '  out.push(s.find("cd"));',
    '  out.push(s.find("zz") == null);',
    '  out.push(s.toupper());',
    '  out.push("AbC".tolower());',
    '  out.push("42".tointeger());',
    '  out.push("3.5".tofloat());',
    '  out.push(tostring(3000));',
    '  out.push((255).tostring());',
    '  out.push((7.9).tointeger());',
    '  return out;',
    '}',
  ].join('\n');
  expectOk(runtime.loadScript(1, program));
  assert.deepEqual(expectOk(runtime.callFunction(1, 'arrayOps')).value.items, [3, 1, 24, 3, 2, 20, 1, 4, 2, 40, "[40, 30, 20, 15]"]);
  assert.deepEqual(expectOk(runtime.callFunction(1, 'tableOps')).value.items, [2, 2, "two", true, true, 3, false, 0]);
  assert.deepEqual(expectOk(runtime.callFunction(1, 'indexing')).value.items, ["number-key", "concat-key", "c", 6, "bc", 2, true, "ABCDEF", "abc", 42, 3.5, "3000", "255", 7]);
});

test('builtins: Vector math, number helpers, RandomInt, tostring and print diagnostics', () => {
  const host = createMockHost();
  host.addEntity({ index: 7, classname: 'logic_script' });
  const samples = [0, 0.5, 0.999999];
  let rngCalls = 0;
  const runtime = createVScriptRuntime(host.adapter, { rng: () => samples[rngCalls++ % samples.length] });
  const program = [
    'function mathOps() {',
    '  local v = Vector(1, 2, 3);',
    '  local w = Vector(4, 6, 8);',
    '  local sum = v + w;',
    '  local diff = w - v;',
    '  local scaled = v * 2;',
    '  local scaled2 = 2 * v;',
    '  local divided = w / 2;',
    '  local neg = -v;',
    '  local out = [];',
    '  out.push(sum.x); out.push(sum.y); out.push(sum.z);',
    '  out.push(diff.x); out.push(diff.z);',
    '  out.push(scaled.y); out.push(scaled2.z); out.push(divided.x); out.push(neg.z);',
    '  out.push(abs(-3.5));',
    '  out.push(sqrt(9));',
    '  out.push(acos(2));',
    '  out.push(acos(-2));',
    '  out.push(acos(0));',
    '  out.push(floor(2.9)); out.push(ceil(2.1)); out.push(round(2.5));',
    '  out.push(pow(2, 10));',
    '  out.push(min(3, 1, 2)); out.push(max(3, 1, 2));',
    '  out.push(Vector().x);',
    '  out.push(v == Vector(1, 2, 3));',
    '  out.push(v.x); out.push(v.y); out.push(v.z);',
    '  return out;',
    '}',
    'function randomOps() {',
    '  local out = [];',
    '  out.push(RandomInt(0, 1));',
    '  out.push(RandomInt(10, 20));',
    '  out.push(RandomInt(0, 1));',
    '  out.push(RandomInt(5, 5));',
    '  return out;',
    '}',
    'function toStringOps() {',
    '  return [tostring(null), tostring(true), tostring(0.1+0.2), tostring(1/3), tostring(3000.0), "n" + 1.5];',
    '}',
    'function printOps() { print("hello", 42, true); return 1; }',
  ].join('\n');
  expectOk(runtime.loadScript(7, program));
  const math = expectOk(runtime.callFunction(7, 'mathOps')).value.items;
  assert.deepEqual(math.slice(0, 11), [5, 8, 11, 3, 5, 4, 6, 2, -3, 3.5, 3]);
  approx(math[11], 0);
  approx(math[12], Math.PI, 1e-12);
  approx(math[13], Math.PI / 2, 1e-12);
  assert.deepEqual(math.slice(14), [2, 3, 3, 1024, 1, 3, 0, true, 1, 2, 3]);
  assert.deepEqual(expectOk(runtime.callFunction(7, 'randomOps')).value.items, [0, 15, 1, 5]);
  assert.equal(rngCalls, 4);
  assert.deepEqual(expectOk(runtime.callFunction(7, 'toStringOps')).value.items, ["null", "true", "0.3", "0.33333333333333", "3000", "n1.5"]);
  const printed = expectOk(runtime.callFunction(7, 'printOps'));
  assert.equal(printed.value, 1);
  assert.deepEqual(printed.diagnostics.map((d) => d.kind), ['print']);
  assert.deepEqual(host.records.logs, [{ message: printed.diagnostics[0].message, entityIndex: 7 }]);
});

test('errors: syntax/runtime/host diagnostics, source locations and isolation', () => {
  const host = createMockHost();
  host.addEntity({ index: 1, classname: 'player', team: 3, health: 50, origin: { x: 1, y: 2, z: 3 }, angles: { x: 0, y: 90, z: 0 } });
  const runtime = createVScriptRuntime(host.adapter);
  expectOk(runtime.loadScript(1, [
    'function good() { return 41 + 1; }',
    'function broken() {',
    '  return missingVar;',
    '}',
    'function badIndex() { local a = [1]; return a[5]; }',
    'function badMethod() { return self.NoSuchMethod(); }',
    'function stable() { return 77; }',
  ].join('\n'), { filename: 'unit.nut' }));
  assert.equal(expectOk(runtime.callFunction(1, 'good')).value, 42);
  const syn = expectFail(runtime.runScriptCode(1, 'local x = ;'), 'syntax');
  assert.equal(syn.entityIndex, 1);
  assert.ok(syn.line >= 1 && syn.column >= 1);
  assert.throws(() => parseSource('local a = 1;\nlocal b = ;\n'), (err) => err instanceof VScriptSyntaxError && err.line === 2);
  const badLoad = expectFail(runtime.loadScript(1, 'function broken( { }', { filename: 'broken.nut' }), 'syntax');
  assert.equal(badLoad.filename, 'broken.nut');
  assert.equal(expectOk(runtime.callFunction(1, 'good')).value, 42);
  const run = runtime.callFunction(1, 'broken');
  const rd = expectFail(run, 'runtime');
  assert.match(rd.message, /missingVar/);
  assert.equal(rd.filename, 'unit.nut');
  assert.equal(rd.line, 3);
  assert.ok(run.steps > 0);
  assert.equal(expectOk(runtime.callFunction(1, 'good')).value, 42);
  const idx = expectFail(runtime.callFunction(1, 'badIndex'), 'runtime');
  assert.match(idx.message, /index|range|bounds/i);
  assert.equal(idx.filename, 'unit.nut');
  const method = expectFail(runtime.callFunction(1, 'badMethod'), 'runtime');
  assert.match(method.message, /NoSuchMethod|method/i);
  const origGetOrigin = host.adapter.getOrigin;
  host.adapter.getOrigin = () => { throw new Error('simulated adapter failure'); };
  const hostErr = expectFail(runtime.runScriptCode(1, 'return self.GetOrigin();'), 'host');
  assert.match(hostErr.message, /simulated adapter failure|getOrigin/i);
  host.adapter.getOrigin = origGetOrigin;
  const origGetAngles = host.adapter.getAngles;
  host.adapter.getAngles = () => ({ x: 1, y: NaN, z: 3 });
  const badVec = expectFail(runtime.runScriptCode(1, 'return self.GetAngles();'), 'host');
  assert.match(badVec.message, /vector|getAngles/i);
  host.adapter.getAngles = origGetAngles;
  assert.equal(expectOk(runtime.callFunction(1, 'stable')).value, 77);
  expectFail(runtime.callFunction(1, 'notDefined'), 'runtime');
  const failedExec = expectFail(runtime.loadScript(1, 'function replacement() { return 1; }\nmissingGlobal;'), 'runtime');
  assert.match(failedExec.message, /missingGlobal/);
  void failedExec;
  assert.equal(expectOk(runtime.callFunction(1, 'stable')).value, 77);
  expectFail(runtime.callFunction(1, 'replacement'), 'runtime');
  expectOk(runtime.loadScript(2, 'function twice(x) { return x * 2; }'));
  assert.equal(expectOk(runtime.callFunction(2, 'twice', [21])).value, 42);
  const badEntity = runtime.loadScript(-1, 'return 1;');
  expectFail(badEntity, 'runtime');
  assert.equal(badEntity.entityIndex, null);
});

test('limits: steps, call depth, array/string/table caps report limit diagnostics', () => {
  const host = createMockHost();
  const runtime = createVScriptRuntime(host.adapter, { rng: () => 0, limits: { maxStepsPerCall: 500, maxCallDepth: 4, maxArrayLength: 3, maxStringLength: 8, maxTableSlots: 30 } });
  const program = [
    'function spin() { while (true) {} }',
    'function recurse(n) { return recurse(n + 1); }',
    'function pushFour() { local a = []; a.push(1); a.push(2); a.push(3); a.push(4); return a.len(); }',
    'function longString() { return "abcdefgh" + "i"; }',
    'function manySlots() { local t = {}; t.a = 1; t.b = 2; return t.len(); }',
  ].join('\n');
  expectOk(runtime.loadScript(1, program));
  const spin = runtime.callFunction(1, 'spin');
  const sd = expectFail(spin, 'limit');
  assert.match(sd.message, /step/i);
  assert.equal(spin.steps, 500);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return 1 + 1;')).value, 2);
  const depth = expectFail(runtime.callFunction(1, 'recurse', [0]), 'limit');
  assert.match(depth.message, /depth/i);
  const arr = expectFail(runtime.callFunction(1, 'pushFour'), 'limit');
  assert.match(arr.message, /array/i);
  const str = expectFail(runtime.callFunction(1, 'longString'), 'limit');
  assert.match(str.message, /string/i);
  assert.equal(expectOk(runtime.callFunction(1, 'manySlots')).value, 2);
  const rt2 = createVScriptRuntime(createMockHost().adapter, { limits: { maxTableSlots: 2 } });
  expectOk(rt2.loadScript(1, 'function mk() { local t = {}; t.a = 1; t.b = 2; t.c = 3; return t; }'));
  const slots = expectFail(rt2.callFunction(1, 'mk'), 'limit');
  assert.match(slots.message, /table/i);
});

test('lifecycle: hasScope/terminateScope/reset, scope limit, source caps', () => {
  const host = createMockHost();
  const runtime = createVScriptRuntime(host.adapter, { limits: { maxScopes: 2, maxSourceBytes: 80, maxCodeLength: 30 } });
  assert.equal(runtime.hasScope(1), false);
  expectOk(runtime.loadScript(1, 'function one() { return 1; }'));
  assert.equal(runtime.hasScope(1), true);
  expectOk(runtime.runScriptCode(2, 'local v = 2;'));
  assert.equal(runtime.hasScope(2), true);
  const scopeErr = expectFail(runtime.loadScript(3, 'function three() { return 3; }'), 'limit');
  assert.match(scopeErr.message, /scope/i);
  expectFail(runtime.runScriptCode(3, 'return 1;'), 'limit');
  assert.equal(runtime.terminateScope(1), true);
  assert.equal(runtime.terminateScope(1), false);
  assert.equal(runtime.hasScope(1), false);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return 1;')).value, 1);
  assert.equal(runtime.hasScope(1), true);
  expectOk(runtime.runScriptCode(2, '::shared <- 123;\nlocal a = 1;'));
  expectOk(runtime.loadScript(1, 'function readShared() { return ::shared; }'));
  assert.equal(expectOk(runtime.callFunction(1, 'readShared')).value, 123);
  runtime.reset();
  assert.equal(runtime.hasScope(1), false);
  assert.equal(runtime.hasScope(2), false);
  expectOk(runtime.loadScript(1, 'function readShared() { return ::shared; }'));
  expectFail(runtime.callFunction(1, 'readShared'), 'runtime');
  const big = runtime.loadScript(1, 'function big() { return "' + 'a'.repeat(70) + '"; }');
  const bigErr = expectFail(big, 'limit');
  assert.match(bigErr.message, /source|byte/i);
  assert.equal(runtime.hasScope(1), true);
  const longCode = expectFail(runtime.runScriptCode(1, 'return 1 + 2 + 3 + 4 + 5 + 6 + 7;'), 'limit');
  assert.match(longCode.message, /code/i);
  const badSyntax = runtime.loadScript(9, 'function bad(');
  expectFail(badSyntax, 'syntax');
  const syntaxErr = expectFail(runtime.runScriptCode(8, 'return 1 +;'), 'syntax');
  assert.ok(syntaxErr.line >= 1);
  const badEntity = runtime.loadScript(1.5, 'return 1;');
  expectFail(badEntity, 'runtime');
  assert.equal(badEntity.entityIndex, null);
});

test('adapter capabilities: optional hooks, missing required hooks, entity mutations, reentrancy', () => {
  const host = createMockHost();
  host.addEntity({ index: 5, classname: 'logic_script', valid: false });
  const adapter = { ...host.adapter };
  delete adapter.precacheScriptSound;
  delete adapter.traceLine;
  delete adapter.scheduleInput;
  const runtime = createVScriptRuntime(adapter);
  expectOk(runtime.loadScript(5, 'function Precache() { self.PrecacheScriptSound("x.mp3"); }\nfunction Trace() { return TraceLine(Vector(0, 0, 0), Vector(1, 2, 3), null); }'));
  expectOk(runtime.callFunction(5, 'Precache'));
  assert.equal(expectOk(runtime.callFunction(5, 'Trace')).value, 1);
  expectFail(runtime.runScriptCode(5, 'EntFireByHandle(self, "Activate", "", 0.5, null, null);'), 'host');
  const unsupported = expectFail(runtime.runScriptCode(5, 'return self.GetAbsVelocity();'), 'runtime');
  assert.match(unsupported.message, /GetAbsVelocity|not supported/i);
  const host2 = createMockHost();
  host2.addEntity({ index: 5, classname: 'logic_script' });
  host2.adapter.traceLine = () => NaN;
  const rt2 = createVScriptRuntime(host2.adapter);
  expectFail(rt2.runScriptCode(5, 'return TraceLine(Vector(0, 0, 0), Vector(1, 1, 1), null);'), 'host');
  const partial = { ...host.adapter };
  delete partial.findByName;
  const rt3 = createVScriptRuntime(partial);
  expectFail(rt3.runScriptCode(5, 'return Entities.FindByName(null, "x");'), 'host');
  const host3 = createMockHost();
  host3.addEntity({ index: 5, classname: 'player', valid: false });
  const rt4 = createVScriptRuntime(host3.adapter);
  expectOk(rt4.loadScript(5, 'function apply() { local v = Vector(1, 2, 3); self.SetAngles(v); self.SetAbsVelocity(v * 2); self.SetScriptOverlayMaterial("mat"); self.SetScriptOverlayMaterial(null); return self.IsValid(); }'));
  assert.equal(expectOk(rt4.callFunction(5, 'apply')).value, false);
  assert.deepEqual(host3.records.setAngles, [{ index: 5, angles: { x: 1, y: 2, z: 3 } }]);
  host3.adapter.getMoveParent = () => 5;
  expectOk(rt4.loadScript(5, 'const RATE = 7; function follow() { self.GetMoveParent().SetAngles(0, RATE, 3); }'));
  expectOk(rt4.callFunction(5, 'follow'));
  assert.deepEqual(host3.records.setAngles.at(-1), { index: 5, angles: { x: 0, y: 7, z: 3 } });
  assert.deepEqual(host3.records.setAbsVelocity, [{ index: 5, velocity: { x: 2, y: 4, z: 6 } }]);
  assert.deepEqual(host3.records.overlay, [{ index: 5, material: 'mat' }, { index: 5, material: null }]);
  const hostRe = createMockHost();
  hostRe.addEntity({ index: 1, classname: 'logic_script' });
  let rtRe = null;
  let reentrantResults = [];
  hostRe.adapter.scheduleInput = (targetIndex, input, value, delaySeconds, activatorIndex, callerIndex) => {
    hostRe.records.scheduled.push({ targetIndex, input, value, delaySeconds, activatorIndex, callerIndex });
    reentrantResults.push(rtRe.runScriptCode(1, 'reentered += 1;'));
  };
  rtRe = createVScriptRuntime(hostRe.adapter);
  expectOk(rtRe.loadScript(1, 'reentered <- 0; function go() { EntFireByHandle(self, "X", "", 0, null, null); return reentered; }'));
  assert.equal(expectOk(rtRe.callFunction(1, 'go')).value, 1);
  assert.equal(reentrantResults.length, 1);
  assert.equal(expectOk(reentrantResults[0]).value, null);
});

test('ZE extensions: AddThinkToEnt registers/clears think and resetScopes preserves root table', () => {
  const host = createMockHost();
  host.addEntity({ index: 10, classname: 'logic_script' });
  const thinks = [];
  host.adapter.setThinkFunction = (entityIndex, funcName) => {
    thinks.push({ entityIndex, funcName });
  };
  const runtime = createVScriptRuntime(host.adapter);
  expectOk(runtime.loadScript(10, [
    '::stage <- 2;',
    'function Tick() { return 0.2; }',
    'AddThinkToEnt(self, "Tick");',
    'AddThinkToEnt(self, "");',
    'AddThinkToEnt(self, null);',
    'AddThinkToEnt(null, "Tick");',
  ].join('\n')));
  assert.deepEqual(thinks, [
    { entityIndex: 10, funcName: 'Tick' },
    { entityIndex: 10, funcName: null },
    { entityIndex: 10, funcName: null },
  ]);
  // 回合重开只清 scope，保留 ::stage
  runtime.resetScopes();
  assert.equal(runtime.hasScope(10), false);
  expectOk(runtime.loadScript(10, 'function ReadStage() { return ::stage; }'));
  assert.equal(expectOk(runtime.callFunction(10, 'ReadStage')).value, 2);
});

test('serialization: shared DAGs are bounded during tostring/print and cycles stay contextual', () => {
  const host = createMockHost();
  const runtime = createVScriptRuntime(host.adapter, { limits: { maxStringLength: 256 } });
  const buildDag = [
    'local a = [1];',
    'local t = { v = 1 };',
    'for (local i = 0; i < 40; i++) { a = [a, a]; t = { x = t, y = t }; }',
  ];
  for (const expression of ['return tostring(a);', 'return tostring(t);', 'print("prefix", a); return 1;']) {
    const error = expectFail(runtime.runScriptCode(1, buildDag.concat(expression).join('\n')), 'limit', expression);
    assert.match(error.message, /string length limit exceeded \(256\)/);
    assert.equal(typeof error.line, 'number');
  }
  assert.deepEqual(host.records.logs, []);

  const smallHost = createMockHost();
  const small = createVScriptRuntime(smallHost.adapter, { limits: { maxStringLength: 16 } });
  for (const code of ['print("12345678", "12345678");', 'print("ok", "123456789012345");']) {
    const error = expectFail(small.runScriptCode(1, code), 'limit', code);
    assert.match(error.message, /string length limit exceeded \(16\)/);
  }
  assert.deepEqual(smallHost.records.logs, []);
  expectOk(small.runScriptCode(1, 'print("ok", "fine");'));
  assert.deepEqual(smallHost.records.logs, [{ message: 'ok fine', entityIndex: 1 }]);

  const smallDag = expectOk(runtime.runScriptCode(1, [
    "local a = ['x'];",
    'for (local i = 0; i < 5; i++) a = [a, a];',
    'return tostring(a);',
  ].join('\n'))).value;
  let expected = '[x]';
  for (let i = 0; i < 5; i++) expected = '[' + expected + ', ' + expected + ']';
  assert.equal(smallDag, expected);
  assert.equal(smallDag.length, 220);
  assert.equal(expectOk(runtime.runScriptCode(1, [
    "local leaf = { v = 'x' };",
    'local t = { a = leaf, b = leaf };',
    'return tostring(t);',
  ].join('\n'))).value, '{ a = { v = x }, b = { v = x } }');
  assert.equal(expectOk(runtime.runScriptCode(1, [
    'local c = []; c.push(c);',
    'local s = [c, c];',
    'return tostring(s);',
  ].join('\n'))).value, '[[<cycle>], [<cycle>]]');
});

test('equality: entity handles compare by index; null, builtins, vectors and tables keep semantics', () => {
  const host = createMockHost();
  host.addEntity({ index: 1, classname: 'logic_script' });
  host.addEntity({ index: 2, targetname: 'npc', classname: 'player' });
  host.addEntity({ index: 3, targetname: 'npc', classname: 'player' });
  const runtime = createVScriptRuntime(host.adapter);
  const evalCode = (entityIndex, code, context) =>
    expectOk(runtime.runScriptCode(entityIndex, code, context), code).value;
  assert.equal(evalCode(1, 'return self == self;'), true);
  assert.equal(evalCode(1, 'return self != self;'), false);
  assert.equal(evalCode(1, 'return self == Entities.FindByName(null, "npc");'), false);
  assert.equal(evalCode(2, 'return self == Entities.FindByName(null, "npc");'), true);
  assert.equal(evalCode(3, 'return self == Entities.FindByName(null, "npc");'), false);
  assert.equal(evalCode(1, 'return Entities.FindByName(null, "npc") == Entities.FindByName(null, "npc");'), true);
  assert.equal(evalCode(1, 'return Entities.FindByName(null, "npc") == Entities.FindByName(Entities.FindByName(null, "npc"), "npc");'), false);
  assert.equal(evalCode(1, 'return activator == activator;', { activatorIndex: 2 }), true);
  assert.equal(evalCode(1, 'return activator == self;', { activatorIndex: 1 }), true);
  assert.equal(evalCode(1, 'return activator == caller;', { activatorIndex: 2, callerIndex: 2 }), true);
  assert.equal(evalCode(1, 'return activator == caller;', { activatorIndex: 2, callerIndex: 3 }), false);
  assert.equal(evalCode(1, 'return self == null;'), false);
  assert.equal(evalCode(1, 'return activator == null;'), true);
  assert.equal(evalCode(1, 'return activator == null;', { activatorIndex: 2 }), false);
  assert.equal(evalCode(1, 'return tostring == tostring && tostring != print;'), true);
  assert.equal(evalCode(1, 'return Vector(1, 2, 3) == Vector(1, 2, 3) && Vector(1, 2, 3) != Vector(1, 2, 4);'), true);
  assert.equal(evalCode(1, 'local a = [1]; local b = [1]; return a == a && a != b;'), true);
  assert.equal(evalCode(1, 'local t = { x = 1 }; local u = { x = 1 }; return t == t && t != u;'), true);
});

test('scope merge: repeated loadScript keeps earlier bindings for one entity and isolates other entities', () => {
  const host = createMockHost();
  host.addEntity({ index: 1, classname: 'logic_script' });
  host.addEntity({ index: 2, classname: 'logic_script' });
  const runtime = createVScriptRuntime(host.adapter);
  expectOk(runtime.loadScript(1, [
    'counter <- 0;',
    'function first() { counter += 1; return counter; }',
    'sharedTable <- { total = 10 };',
    'function bump(n) { sharedTable.total += n; return sharedTable.total; }',
  ].join('\n'), { filename: 'first.nut' }));
  expectOk(runtime.loadScript(1, [
    'base <- first();',
    'chunkThisIsRoot <- (this == getroottable());',
    'function second() { return base + first(); }',
    'function bumpTwice() { bump(1); bump(2); return sharedTable.total; }',
  ].join('\n'), { filename: 'second.nut' }));
  assert.equal(expectOk(runtime.callFunction(1, 'first')).value, 2);
  assert.equal(expectOk(runtime.callFunction(1, 'second')).value, 4);
  assert.equal(expectOk(runtime.callFunction(1, 'bumpTwice')).value, 13);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return sharedTable.total;')).value, 13);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return chunkThisIsRoot;')).value, true);

  const failed = expectFail(runtime.loadScript(1, 'function replacement() { return 99; }\nmissingGlobal;'), 'runtime');
  assert.match(failed.message, /missingGlobal/);
  expectFail(runtime.callFunction(1, 'replacement'), 'runtime');
  assert.equal(expectOk(runtime.callFunction(1, 'first')).value, 4);
  assert.equal(expectOk(runtime.runScriptCode(1, 'return sharedTable.total;')).value, 13);

  expectOk(runtime.loadScript(2, 'function first() { return 100; }\nfunction onlyTwo() { return 200; }'));
  assert.equal(expectOk(runtime.callFunction(2, 'first')).value, 100);
  assert.equal(expectOk(runtime.callFunction(1, 'first')).value, 5);
  expectFail(runtime.callFunction(1, 'onlyTwo'), 'runtime');
  expectFail(runtime.runScriptCode(2, 'return sharedTable.total;'), 'runtime');
  expectFail(runtime.runScriptCode(2, 'return chunkThisIsRoot;'), 'runtime');

  assert.equal(runtime.terminateScope(1), true);
  assert.equal(runtime.hasScope(1), false);
  expectFail(runtime.callFunction(1, 'first'), 'runtime');
  expectOk(runtime.loadScript(1, 'function fresh() { return 1; }'));
  assert.equal(expectOk(runtime.callFunction(1, 'fresh')).value, 1);
  expectFail(runtime.callFunction(1, 'second'), 'runtime');
  runtime.resetScopes();
  assert.equal(runtime.hasScope(1), false);
  assert.equal(runtime.hasScope(2), false);
  expectFail(runtime.callFunction(1, 'fresh'), 'runtime');
  expectFail(runtime.callFunction(2, 'first'), 'runtime');
});
