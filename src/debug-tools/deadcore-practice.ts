import { sourceAnglesToWorldPose, sourceToWorld } from '../ts-shared/coords.js';
import { Variant } from '../ts-shared/entity/variant.js';
import type { EntityGameplay } from '../ts-shared/gameplay/entity-gameplay.js';

/** 调试台快速练习。只注入地图已有的关卡和技能输入，后续由地图计时和结算。 */
export function installDeadcorePractice(getGame: () => EntityGameplay | null, prepare: (pos: number[], yaw: number) => void): void {
  function deadcore(mode: 'boss' | 'escape' = 'boss'): string {
    if (mode !== 'boss' && mode !== 'escape') throw new Error("使用 deadcore() 或 deadcore('escape')");
    const game = getGame();
    const system = game?.system;
    if (!game || !system || !['level_stock', 'level_counter', 'admin_button_reset'].every(
      name => system.entList.findFirstByName(name))) throw new Error('请在 debug 玩法中加载 ze_deadcore_k3.bsp');
    game.setPlayerTeam(3);
    if (!game.startNextRound() || !game.system) throw new Error('回合重启失败');
    const s = game.system;
    // 只在练习回合绕开随机分关，否则旧存档会排队删除 D 关实体。
    s.acceptInputOn('level_case', 'Kill');
    s.queueInput('level_counter', 'SetValue', Variant.fromFloat(7), null, null, 0.2);
    s.queueInput('stage_d_relay', 'Trigger', Variant.void(), null, null, 0.3);
    const boss = mode === 'boss';
    s.queueInput(boss ? 'radiation_startrelay1' : 'escape_common_relay', 'Trigger', Variant.void(), null, null, 0.6);
    // 人类平台在僵尸隔板下方，面朝中心，保留地图自身的逃生传送。
    prepare(sourceToWorld([0, -1650, 8530]), sourceAnglesToWorldPose(0, 90).yawDeg);
    return boss ? '普通 D 关，Boss 开场约 25 秒，击破后进入逃生。' : '普通 D 关，结算过场后进入逃生。';
  }
  Object.assign(globalThis, { deadcore });
}
