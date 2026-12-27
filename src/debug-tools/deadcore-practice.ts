import { sourceAnglesToWorldPose, sourceToWorld } from '../ts-shared/coords.js';
import { Variant } from '../ts-shared/entity/variant.js';
import type { EntitySystem } from '../ts-shared/entity/entity-system.js';
import type { EntityGameplay } from '../ts-shared/gameplay/entity-gameplay.js';

const routes = {
  a: { level: 6, stage: 'stage_a_relay', pos: [14463, 1836, 3740], yaw: 180, hint: 'A · 移动平台，躲避两侧挤压，沿平台移动方向撤离。' },
  b: { level: 5, stage: 'stage_b_relay', pos: [-10012, -1268, 1240], yaw: 0, hint: 'B · 乘升降台进入竖井，抬头看下落柱阵。' },
  c: { level: 3, stage: 'stage_c_relay', pos: [13649, -1852, 1723], yaw: 270, hint: 'C · 沿长廊迎面躲避方块，尽头等入口开启，落井后躲避上升方块。' },
  d: { level: 7, stage: 'stage_d_relay', pos: [0, -1650, 8530], yaw: 90, hint: 'D · 普通逃生，过场后自动传送至起点。' },
  dex: { level: 8, stage: 'stage_d_ex_relay', pos: [0, -1650, 8530], yaw: 90, hint: 'D EX · 极限逃生，过场后自动传送至起点。' },
} satisfies Record<string, { level: number; stage: string; pos: [number, number, number]; yaw: number; hint: string }>;

// 只裁剪当前练习回合的防守等待。保留升降台父子链、柱阵与终点推力的相对时序。
function startLift(s: EntitySystem): void {
  const counter = s.entList.findFirstByName('b_boss_counter1');
  if (!counter) throw new Error('B 关计数器未生成');
  for (const [name, wait] of [['b_escape_p1', 20], ['b_escape_p5', 30]] as const) {
    const opened = s.entList.findFirstByName(name)?.outputs.get('onfullyopen');
    if (!opened) throw new Error('B 关升降台未生成');
    for (const action of [...opened.getActionList()]) {
      if (action.delay === wait) action.delay = 2;
      if (action.target === 'server' || action.target === 'gametxt_def1') opened.removeEventAction(action);
    }
  }
  // 起步和两次停靠分别从 12、20、30 秒缩到 2 秒，累计提前 10、28、56 秒。
  for (const action of counter.outputs.get('onhitmin')?.getActionList() ?? []) {
    if (action.delay >= 76) action.delay -= 56;
    else if (action.delay >= 37) action.delay -= 28;
    else if (action.delay >= 12) action.delay -= 10;
  }
  s.queueInput('b_boss_counter1', 'Subtract', Variant.fromInt(999), null, null, 1);
}

// 复用水晶击破后的原始输出，从长廊传送开启前接入，井口倒计时和终局滤镜仍由 BSP 决定。
function startCorridor(s: EntitySystem): void {
  const trigger = s.entList.findFirstByName('c_escape_relay1')?.outputs.get('ontrigger');
  if (!trigger) throw new Error('C 关逃生中继未生成');
  for (const action of [...trigger.getActionList()]) {
    if (action.delay >= 59.9) action.delay -= 59;
    else if (action.target !== 'music_c_escape') trigger.removeEventAction(action);
  }
  s.acceptInputOn('c_escape_relay1', 'Trigger');
}

/** 调试台快速练习，每次调用都从独立的新回合开始。 */
export function installDeadcorePractice(getGame: () => EntityGameplay | null, prepare: (pos: number[], yaw: number) => void): void {
  function deadcore(mode: keyof typeof routes = 'd'): string {
    if (typeof mode !== 'string' || !Object.hasOwn(routes, mode)) throw new Error("使用 deadcore('a' | 'b' | 'c' | 'd' | 'dex')");
    const route = routes[mode];
    const game = getGame();
    const system = game?.system;
    if (!game || !system || !['level_stock', 'level_counter', 'admin_button_reset', route.stage].every(
      name => system.entList.findFirstByName(name))) throw new Error('请在 debug 玩法中加载 ze_deadcore_k3.bsp');
    game.setPlayerTeam(3);
    if (!game.startNextRound() || !game.system) throw new Error('回合重启失败');
    const s = game.system;
    s.acceptInputOn('level_case', 'Kill');
    s.queueInput('level_counter', 'SetValue', Variant.fromFloat(route.level), null, null, 0.2);
    s.acceptInputOn(route.stage, 'Trigger');
    s.serviceEventsNow();
    if (mode === 'a') s.queueInput('a_boss_relay1', 'Trigger', Variant.void(), null, null, 2);
    else if (mode === 'b') startLift(s);
    else if (mode === 'c') startCorridor(s);
    // EX 在分关后延迟一秒切换 escape_relay*，先等它选好分支。
    else s.queueInput('escape_common_relay', 'Trigger', Variant.void(), null, null, 2);
    prepare(sourceToWorld(route.pos), sourceAnglesToWorldPose(0, route.yaw).yawDeg);
    return route.hint;
  }
  Object.assign(globalThis, { deadcore });
}
