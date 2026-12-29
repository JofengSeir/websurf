import { sourceAnglesToWorldPose, sourceToWorld } from '../../ts-shared/coords.js';
import type { Scene, Entry } from '../../ts-shared/scenario/scene.js';

export const k3Fingerprint = '0259dceabda5927f983d8928be4d25e4f2820da50624c59b597aea37edf9620d';

export const routes = {
  a: { level: 6, stage: 'stage_a_relay', pos: [14463, 1836, 3740], yaw: 180, hint: 'A · 移动平台，躲避两侧挤压，沿平台移动方向撤离。' },
  b: { level: 5, stage: 'stage_b_relay', pos: [-10012, -1268, 1240], yaw: 0, hint: 'B · 乘升降台进入竖井，抬头看下落柱阵。' },
  c: { level: 3, stage: 'stage_c_relay', pos: [13649, -1852, 1723], yaw: 270, hint: 'C · 沿长廊迎面躲避方块，尽头等入口开启，落井后躲避上升方块。' },
  d: { level: 7, stage: 'stage_d_relay', pos: [0, -1650, 8530], yaw: 90, hint: 'D · 普通逃生，过场后自动传送至起点。' },
  dex: { level: 8, stage: 'stage_d_ex_relay', pos: [0, -1650, 8530], yaw: 90, hint: 'D EX · 极限逃生，过场后自动传送至起点。' },
} satisfies Record<string, { level: number; stage: string; pos: [number, number, number]; yaw: number; hint: string }>;

export function practiceRoutes(): Scene[] {
  return Object.entries(routes).map(([id, route]) => {
    const [title, hint] = route.hint.split(' · ');
    const entry: Entry = id === 'a' ? { entity: 1644, output: 'OnStartTouch' }
      : id === 'b' ? { target: 'b_boss_counter1', input: 'FireUser1' }
      : id === 'c' ? { target: 'c_escape_relay1', input: 'FireUser1' }
      : { target: 'escape_common_relay', input: 'Trigger', delay: 2 };
    return {
      id, title, hint, spawn: sourceToWorld(route.pos), yaw: sourceAnglesToWorldPose(0, route.yaw).yawDeg, pitch: 0,
      leadIn: id === 'a' ? 50 : id === 'b' ? 7 : id === 'c' ? 61 : 14,
      waits: id === 'b' ? [
        { target: 'b_escape_p5', input: 'Open' }, { target: 'b_escape_p6', input: 'Open' },
      ] : id === 'c' ? [{
        target: 'c_escape_enter_prop1', input: 'Kill', disabledTimer: 'c_dodge_spawntimer1',
        area: [sourceToWorld([12600, -14900, 1400]), sourceToWorld([14700, -13500, 2200])],
      }] : [],
      steps: [
        { target: 'level_case', input: 'Kill' },
        { target: 'level_counter', input: 'SetValue', value: route.level, delay: 0.2 },
        { target: route.stage, input: 'Trigger' },
        entry,
      ],
    };
  });
}
