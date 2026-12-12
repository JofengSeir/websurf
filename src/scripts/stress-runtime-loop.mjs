#!/usr/bin/env node
/**
 * WebSurf 运行时环路压力测试（Node 22 原生 TS 转换执行，零外部依赖）。
 *
 * 直接导入并驱动仓库内真实运行时模块：
 *   1. FrameBudgetController（320Hz / 144Hz / 60Hz 槽位预算、双槽降级与盲区验证）
 *   2. createSimClock（64Hz / 128Hz / 480Hz 追帧风暴与单次 pump 阻塞雪崩阈值）
 *   3. createPlayerPresentation（旧 tick() 对象路径 vs ckpt-4 tick_into(Float64Array) 快路径）
 *   4. PredictiveBudgetController（高速甩弯 + 重载 PVS 簇切换冷启动掉帧窗口）
 *   5. EntitySystem（密集触发器 + 活跃 Thinker + I/O 级联每 tick CPU 耗时与掉帧临界点）
 *
 * 用法：node --experimental-transform-types --no-warnings src/scripts/stress-runtime-loop.mjs
 */
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

// 将 TS 源码里的 `./foo.js` 相对导入解析到同目录 `./foo.ts`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.js') &&
      context.parentURL
    ) {
      const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(tsUrl))) {
        return { url: tsUrl.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { FrameBudgetController } = await import('../renderer-shared/scene/frame-budget.ts');
const { PredictiveBudgetController, DEFAULT_TARGET_SLOT_MS } = await import(
  '../renderer-shared/scene/predictive-budget.ts'
);
const { createSimClock } = await import('../ts-shared/app/sim-clock.ts');
const { createPlayerPresentation } = await import('../ts-shared/app/player-presentation.ts');
const { EntitySystem } = await import('../ts-shared/entity/entity-system.ts');

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function summarizeMs(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    avg: +(sum / Math.max(1, s.length)).toFixed(4),
    p50: +pct(s, 0.5).toFixed(4),
    p95: +pct(s, 0.95).toFixed(4),
    p99: +pct(s, 0.99).toFixed(4),
    max: +(s[s.length - 1] ?? 0).toFixed(4),
  };
}

function makeFrameCtx() {
  return {
    budgetLevel: 0,
    lastFrameDtMs: 0,
    heavyPassUsed: false,
    predSkipWaterRt: false,
    predSuppressWaterForce: false,
    predSkipBloom: false,
    lastWaterPassMs: 0,
    lastBloomPassMs: 0,
  };
}

// ============================================================================
// 场景 1：FrameBudgetController 320Hz / 144Hz / 60Hz 掉帧（双槽）与降级临界点
// ============================================================================
function runScenario1Budget() {
  console.log('\n=== [S1] FrameBudgetController 帧预算与降级临界压测 ===');
  const profiles = [
    { name: '320Hz 稳态 (2.2ms CPU, 3.125ms rAF)', slotMs: 3.125, lowRefresh: false, cpuFn: () => 2.2, dtFn: () => 3.125 },
    { name: '320Hz 轻载抖动 (偶发 5.2ms 尖峰 10%)', slotMs: 3.125, lowRefresh: false, cpuFn: (i) => (i % 10 === 0 ? 4.9 : 2.1), dtFn: (i) => (i % 10 === 0 ? 6.25 : 3.125) },
    { name: '320Hz 中载过载 (每 5 帧漏 1 槽, 20%)', slotMs: 3.125, lowRefresh: false, cpuFn: (i) => (i % 5 === 0 ? 5.1 : 2.8), dtFn: (i) => (i % 5 === 0 ? 6.25 : 3.125) },
    { name: '320Hz 重载持续超槽 (每帧 6.25ms, 100% 掉帧)', slotMs: 3.125, lowRefresh: false, cpuFn: () => 5.4, dtFn: () => 6.25 },
    { name: '320Hz 切入重载区 (先 40 帧正常, 后 200 帧持续 6.25ms)', slotMs: 3.125, lowRefresh: false, cpuFn: (i) => (i < 40 ? 2.1 : 5.4), dtFn: (i) => (i < 40 ? 3.125 : 6.25) },
    { name: '144Hz 稳态 (4.5ms CPU, 6.94ms rAF, lowRefresh=false)', slotMs: 6.944, lowRefresh: false, cpuFn: () => 4.5, dtFn: () => 6.944 },
    { name: '60Hz 保护态 (12ms CPU, 16.67ms rAF, lowRefresh=true)', slotMs: 16.67, lowRefresh: true, cpuFn: () => 12.0, dtFn: () => 16.67 },
  ];

  const rows = [];
  for (const prof of profiles) {
    const ctrl = new FrameBudgetController();
    const ctx = makeFrameCtx();
    let maxLevel = 0;
    let firstL1 = -1;
    let firstL2 = -1;
    let dropped = 0;
    for (let i = 0; i < 240; i++) {
      const cpu = prof.cpuFn(i);
      const dt = prof.dtFn(i);
      if (dt > prof.slotMs * 1.45) dropped++;
      ctrl.update(cpu, dt, ctx, prof.lowRefresh);
      if (ctrl.level > maxLevel) maxLevel = ctrl.level;
      if (ctrl.level >= 1 && firstL1 < 0) firstL1 = i;
      if (ctrl.level >= 2 && firstL2 < 0) firstL2 = i;
    }
    const row = {
      profile: prof.name,
      finalLevel: ctrl.level,
      maxLevel,
      firstL1Frame: firstL1,
      firstL2Frame: firstL2,
      droppedOverSlot: dropped,
    };
    rows.push(row);
    console.log(
      `  - ${row.profile}\n` +
        `      maxLevel=L${row.maxLevel} finalLevel=L${row.finalLevel} ` +
        `firstL1=${row.firstL1Frame} firstL2=${row.firstL2Frame} realDrops=${row.droppedOverSlot}/240`,
    );
  }
  return rows;
}

// ============================================================================
// 场景 2：SimClock 追帧风暴（主线程卡顿后单次 pump 连补多步引发雪崩）
// ============================================================================
function runScenario2SimClock() {
  console.log('\n=== [S2] SimClock 追帧风暴与单次 Pump 阻塞压测 ===');
  const configs = [
    { rateHz: 64, stallMs: 50, stepCostMs: 0.15 },
    { rateHz: 128, stallMs: 50, stepCostMs: 0.15 },
    { rateHz: 480, stallMs: 50, stepCostMs: 0.15 },
    { rateHz: 480, stallMs: 50, stepCostMs: 0.40 },
    { rateHz: 1000, stallMs: 50, stepCostMs: 0.40 },
    { rateHz: 480, stallMs: 120, stepCostMs: 0.40 },
  ];

  const rows = [];
  for (const cfg of configs) {
    let fakeNow = 1000;
    let totalSteps = 0;
    let totalCostMs = 0;
    const clock = createSimClock({
      getTargetHz: () => cfg.rateHz,
      step: () => {
        totalSteps++;
        totalCostMs += cfg.stepCostMs;
        // 真实主线程上每步都会推进墙钟，模拟追帧期间继续累积欠账
        fakeNow += cfg.stepCostMs;
      },
    });
    // 建立时基并预热 1 拍
    clock.pump(fakeNow);
    fakeNow += 1000 / cfg.rateHz;
    clock.pump(fakeNow);

    // 注入一次主线程卡顿（如着色器编译 / GC / 切后台恢复）
    totalSteps = 0;
    totalCostMs = 0;
    fakeNow += cfg.stallMs;

    const perPump = [];
    for (let p = 0; p < 5; p++) {
      const beforeCost = totalCostMs;
      const steps = clock.pump(fakeNow);
      const blockMs = totalCostMs - beforeCost;
      perPump.push({ steps, blockMs: +blockMs.toFixed(2) });
      if (steps === 0) break;
    }

    const firstPump = perPump[0] ?? { steps: 0, blockMs: 0 };
    const cascadeSteps = perPump.slice(1).reduce((a, b) => a + b.steps, 0);
    const drops320 = Math.floor(firstPump.blockMs / 3.125);
    const drops144 = Math.floor(firstPump.blockMs / 6.944);
    const drops60 = Math.floor(firstPump.blockMs / 16.67);
    rows.push({ ...cfg, firstPump, cascadeSteps, totalCostMs: +totalCostMs.toFixed(2), drops320, drops144, drops60 });
    console.log(
      `  - ${cfg.rateHz}Hz + 卡顿 ${cfg.stallMs}ms (单步 ${cfg.stepCostMs}ms) → ` +
        `首拍连补 ${firstPump.steps} 步 (${firstPump.blockMs.toFixed(2)}ms), 后续级联补 ${cascadeSteps} 步 ` +
        `(累计阻塞 ${totalCostMs.toFixed(2)}ms | 320Hz 掉 ${drops320} 帧 / 144Hz 掉 ${drops144} 帧 / 60Hz 掉 ${drops60} 帧)`,
    );
  }
  return rows;
}

// ============================================================================
// 场景 3：PlayerPresentation 热路径压测（tick() 对象 vs tick_into() TypedArray）
// ============================================================================
function runScenario3Presentation() {
  console.log('\n=== [S3] PlayerPresentation 200,000 步热路径压测 (tick vs tick_into) ===');
  const N = 200_000;
  let sink = 0;

  const makeMockState = (i) => {
    const obj = {};
    // 模拟 Rust state_js 的 13 次 Reflect.set 语义开销
    Reflect.set(obj, 'posX', i * 0.1);
    Reflect.set(obj, 'posY', 64.0);
    Reflect.set(obj, 'posZ', -i * 0.05);
    Reflect.set(obj, 'yaw', (i % 360) * 1.0);
    Reflect.set(obj, 'pitch', 0.0);
    Reflect.set(obj, 'velX', 800.0);
    Reflect.set(obj, 'velY', 0.0);
    Reflect.set(obj, 'velZ', -200.0);
    Reflect.set(obj, 'onGround', false);
    Reflect.set(obj, 'onLadder', false);
    Reflect.set(obj, 'ducked', false);
    Reflect.set(obj, 'contactTicks', 0);
    Reflect.set(obj, 'eyeHeight', 64.0);
    return obj;
  };

  let stepIdx = 0;
  const legacyPhys = {
    tick() { return makeMockState(++stepIdx); },
    state() { return makeMockState(stepIdx); },
  };
  const fastPhys = {
    tick() { return makeMockState(++stepIdx); },
    state() { return makeMockState(stepIdx); },
    tick_into(_dt, _k, _dx, _dy, out) {
      const i = ++stepIdx;
      out[0] = i * 0.1; out[1] = 64.0; out[2] = -i * 0.05;
      out[3] = (i % 360) * 1.0; out[4] = 0.0;
      out[5] = 800.0; out[6] = 0.0; out[7] = -200.0;
      out[8] = 0; out[9] = 0; out[10] = 0; out[11] = 0; out[12] = 64.0;
      return 13;
    },
    state_into(out) { return this.tick_into(0, 0, 0, 0, out); },
  };

  const bench = (phys) => {
    const pres = createPlayerPresentation({
      phys: () => phys,
      gameplay: () => ({ update(_dt, st) { sink += st.posX + st.velX; } }),
      input: () => ({ keys: 1, dx: 0.2, dy: 0 }),
      clearInputDeltas: () => {},
      hooks: { applyCamera(st) { sink += st.yaw; } },
    });
    for (let i = 0; i < 5000; i++) pres.step(1 / 128, i * 7.8);
    const batchMs = [];
    const t0 = performance.now();
    for (let b = 0; b < 200; b++) {
      const tb = performance.now();
      for (let i = 0; i < N / 200; i++) pres.step(1 / 128, (b * 1000 + i) * 7.8);
      batchMs.push(performance.now() - tb);
    }
    const totalMs = performance.now() - t0;
    return { totalMs: +totalMs.toFixed(2), per1k: summarizeMs(batchMs), usPerStep: +((totalMs * 1000) / N).toFixed(3) };
  };

  const rLegacy = bench(legacyPhys);
  const rFast = bench(fastPhys);
  const speedup = +(rLegacy.totalMs / Math.max(0.01, rFast.totalMs)).toFixed(2);
  console.log(`  - Legacy Reflect.set 路径: total=${rLegacy.totalMs}ms (${rLegacy.usPerStep} µs/step, 1k-step p99=${rLegacy.per1k.p99}ms)`);
  console.log(`  - ckpt-4 tick_into 路径:   total=${rFast.totalMs}ms (${rFast.usPerStep} µs/step, 1k-step p99=${rFast.per1k.p99}ms) → 提速 ${speedup}x (sink=${Math.round(sink)})`);
  return { rLegacy, rFast, speedup };
}

// ============================================================================
// 场景 4：PredictiveBudgetController 高速甩弯进重载 PVS 簇冷启动掉帧窗
// ============================================================================
function runScenario4Predictive() {
  console.log('\n=== [S4] PredictiveBudgetController 高速/瞬移入重载簇掉帧窗口测试 ===');
  const fakeLoadTable = {
    clusterCount: 2,
    loadScore: new Float32Array([80_000, 320_000]), // 簇 0 轻载，簇 1 是 3.2x 重载含水区
    hasWater: new Uint8Array([0, 1]),
    p50: 100_000,
    p85: 250_000,
    maxScore: 320_000,
    buildMs: 0,
  };

  const runCase = (label, mode) => {
    const ctrl = new PredictiveBudgetController({ targetSlotMs: DEFAULT_TARGET_SLOT_MS });
    const fakePvs = {
      enabled: true,
      totalClusterCount: 2,
      getClusterAt(pos) { return pos.x >= 500 ? 1 : 0; },
      forEachVisibleCluster(c, fn) { fn(c); return true; },
    };
    let nowMs = 0;
    const dtMs = 3.125; // 320Hz
    let x = 280;
    let yaw = 0;
    let dropsInHeavy = 0;
    let waterSkipped = 0;
    let bloomSkipped = 0;
    let firstWaterSkip = -1;
    let maxFrameMs = 0;
    let heavyFrames = 0;

    for (let f = 0; f < 120; f++) {
      nowMs += dtMs;
      let camPos;
      let cid;
      if (mode === 'teleport') {
        // 瞬移进重载水区（前瞻探针在传送前完全不可见，且玩家落地瞬间减速）
        const inHeavy = f >= 40;
        camPos = inHeavy ? { x: 800 + (f - 40) * 1.5, y: 120, z: 0 } : { x: 100 + f * 2, y: 120, z: 0 };
        cid = inHeavy ? 1 : 0;
      } else {
        // 高速 1800 HU/s + 110 deg/s 甩弯逼近并冲入重载水区
        x += 1800 * (dtMs / 1000);
        yaw += (110 * Math.PI) / 180 * (dtMs / 1000);
        camPos = { x, y: 120, z: 0 };
        cid = x >= 500 ? 1 : 0;
      }
      const inHeavy = cid === 1;
      if (inHeavy) heavyFrames++;
      const camDir = { x: Math.cos(yaw), y: 0, z: Math.sin(yaw) };

      ctrl.beginFrame(camPos, camDir, nowMs, fakePvs, cid, fakeLoadTable);
      const spentBeforeWater = inHeavy ? 0.65 : 0.25;
      const wDec = ctrl.evaluateBeforeWater(spentBeforeWater);
      const waterMs = wDec.skipWaterRt ? 0.05 : (inHeavy ? 1.9 : 0.9);
      const mainMs = inHeavy ? 2.1 : 0.85;
      const skyMs = 0.2;
      const bDec = ctrl.evaluateBeforeBloom(spentBeforeWater + waterMs + mainMs + skyMs);
      const bloomMs = bDec.skipBloom ? 0.0 : (inHeavy ? 0.85 : 0.4);
      ctrl.recordFrame(mainMs, skyMs, waterMs, bloomMs);

      const frameTotalMs = spentBeforeWater + waterMs + mainMs + skyMs + bloomMs;
      if (inHeavy && frameTotalMs > maxFrameMs) maxFrameMs = frameTotalMs;
      if (wDec.skipWaterRt) {
        waterSkipped++;
        if (inHeavy && firstWaterSkip < 0) firstWaterSkip = heavyFrames - 1;
      }
      if (bDec.skipBloom) bloomSkipped++;
      if (inHeavy && frameTotalMs > 3.125) dropsInHeavy++;
    }
    console.log(
      `  - ${label}: 重载帧=${heavyFrames}, skipWater=${waterSkipped} (首触发延迟=${firstWaterSkip}帧), ` +
        `skipBloom=${bloomSkipped}, 峰值帧耗=${maxFrameMs.toFixed(2)}ms, 仍超 3.125ms 掉帧=${dropsInHeavy}/${heavyFrames}`,
    );
    return { label, heavyFrames, waterSkipped, bloomSkipped, firstWaterSkip, maxFrameMs, dropsInHeavy };
  };

  return [
    runCase('高速甩弯冲入 3.2x 重载水区 (1800 HU/s + 110°/s)', 'highspeed'),
    runCase('传送/切视角瞬移进 3.2x 重载水区 (无前瞻+低速)', 'teleport'),
  ];
}

// ============================================================================
// 场景 5：EntitySystem 密集触发器 + Thinker + I/O 级联每 tick CPU 压测
// ============================================================================
function makeBoxBrush(cx, cy, cz, half = 40) {
  const mins = [cx - half, cy - half, cz - half];
  const maxs = [cx + half, cy + half, cz + half];
  return {
    mins,
    maxs,
    planes: [
      [1, 0, 0, maxs[0]],
      [-1, 0, 0, -mins[0]],
      [0, 1, 0, maxs[1]],
      [0, -1, 0, -mins[1]],
      [0, 0, 1, maxs[2]],
      [0, 0, -1, -mins[2]],
    ],
  };
}

function runScenario5EntitySystem() {
  console.log('\n=== [S5] EntitySystem 密集实体/触发器/I/O 每 tick 耗时压测 ===');
  const counts = [50, 200, 500, 1000];
  const results = [];

  for (const nEnt of counts) {
    let playerX = 0;
    const host = {
      getPlayerState() {
        return {
          origin: [playerX, 0, 0],
          velocity: [800, 0, 0],
          angles: [0, 0, 0],
          hullMins: [-16, -16, 0],
          hullMaxs: [16, 16, 72],
          onGround: false,
          alive: true,
        };
      },
      teleportPlayer() {},
      addPlayerVelocity() {},
      setPlayerBaseVelocity() {},
      damagePlayer() {},
    };

    const sys = new EntitySystem({ host });
    const lines = [];
    const volumes = [];
    const nTriggers = Math.floor(nEnt / 2);
    for (let i = 0; i < nEnt; i++) {
      if (i < nTriggers) {
        const cx = (i % 32) * 32;
        const cy = 0;
        const cz = 0;
        lines.push(
          `{\n` +
            `"classname" "trigger_multiple"\n` +
            `"targetname" "trig_${i}"\n` +
            `"wait" "0.05"\n` +
            `"origin" "${cx} ${cy} ${cz}"\n` +
            `"OnStartTouch" "relay_${i},Trigger,,0,-1"\n` +
            `}`,
        );
        volumes.push({
          index: i,
          model: `*${i + 1}`,
          origin: [cx, cy, cz],
          brushes: [makeBoxBrush(cx, cy, cz, 40)],
        });
      } else {
        const rIdx = i - nTriggers;
        lines.push(
          `{\n` +
            `"classname" "logic_relay"\n` +
            `"targetname" "relay_${rIdx}"\n` +
            `}`,
        );
      }
    }

    sys.load({ entities_text: lines.join('\n'), volumes });

    // 预热 30 tick
    for (let t = 0; t < 30; t++) {
      playerX = (t * 24) % 1024;
      sys.frame(1 / 128);
    }

    const samples = [];
    let totalEvents = 0;
    for (let t = 0; t < 400; t++) {
      playerX = (t * 24) % 1024;
      const t0 = performance.now();
      totalEvents += sys.frame(1 / 128);
      samples.push(performance.now() - t0);
    }
    const stat = summarizeMs(samples);
    results.push({ nEnt, totalEvents, ...stat });
    console.log(
      `  - ${nEnt} 实体 (${nTriggers} 触发器+级联 relay, 处理事件=${totalEvents}): ` +
        `avg=${stat.avg}ms p95=${stat.p95}ms p99=${stat.p99}ms max=${stat.max}ms ` +
        `(p99 占 320Hz 槽 ${(stat.p99 / 3.125 * 100).toFixed(1)}%)`,
    );
    sys.dispose();
  }
  return results;
}

runScenario1Budget();
runScenario2SimClock();
runScenario3Presentation();
runScenario4Predictive();
runScenario5EntitySystem();
console.log('\n[stress-runtime-loop] 全部 5 组压测执行完成。');
