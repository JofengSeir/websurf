/** 仅 debug 使用的浏览器 F12 控制台诊断接口（挂载到 `window.__wsDebug`，不下放 game/viewer）。 */
import { inspectScenario } from './scenario/inspect.js';
import type { RoundState } from '../ts-shared/gameplay/round-controller.js';
import type { InventoryItem } from '../ts-shared/gameplay/weapons/weapon-state.js';
import type { TDummySnapshot } from './t-dummy-manager.js';

export interface DebugEntityRecord {
  index: number;
  classname: string;
  targetname: string;
  origin: [number, number, number];
  angles: [number, number, number];
  parent: string;
  model: string;
  disabled: boolean;
  picked?: boolean;
  solid?: boolean;
  offset?: [number, number, number];
  rotation?: [number, number, number];
  children: readonly number[];
}

export interface DebugTemplateRecord {
  templateName: string;
  templateOrigin: [number, number, number];
  preserveNames: boolean;
  members: Array<{
    srcIndex: number;
    classname: string;
    targetname: string;
    origin: [number, number, number];
    kind: string;
    model: string;
    parent: string;
  }>;
}

export interface DebugConsoleDeps {
  getScenarioSelection: () => number | null;
  getScenarioSource: () => string | null;
  getMapName: () => string;
  getPlayerState: () => { pos: { x: number; y: number; z: number }; yaw: number; pitch: number } | null;
  teleportTo: (x: number, y: number, z: number) => void;
  inspectEntities: () => DebugEntityRecord[];
  inspectTemplates: () => DebugTemplateRecord[];
  inspectIO: (keyword: string) => Array<{ idx: number; classname: string; name: string; output: string; value: string }>;
  fireEntityInput: (target: string, inputName: string, param?: string) => number;
  getRoundSnapshot: () => { state: RoundState; levelCounter: number | null } | null;
  getItems: () => readonly InventoryItem[];
  getTeam: () => number;
  setTeam: (team: number) => boolean;
  startNextRound: () => boolean;
  resetCurrentStage: () => boolean;
  restartMap: () => boolean;
  spawnTDummy: (distance?: number) => TDummySnapshot | null;
  clearTDummies: () => number;
  listTDummies: () => TDummySnapshot[];
}

const fmtVec = (v: readonly [number, number, number] | undefined): string =>
  v ? `${Math.round(v[0])}, ${Math.round(v[1])}, ${Math.round(v[2])}` : '';

const fmtDeg = (v: readonly [number, number, number] | undefined): string =>
  v ? `${Math.round((v[0] * 180) / Math.PI)}, ${Math.round((v[1] * 180) / Math.PI)}, ${Math.round((v[2] * 180) / Math.PI)}` : '';

function distToPlayer(
  origin: readonly [number, number, number],
  player: { pos: { x: number; y: number; z: number } } | null,
): number {
  if (!player) return Number.NaN;
  // 实体 origin 在 parseMapData 期已转成 Three Y-up，与 player.pos 同坐标系，直接求欧氏距离。
  return Math.round(Math.hypot(origin[0] - player.pos.x, origin[1] - player.pos.y, origin[2] - player.pos.z));
}

function toRow(e: DebugEntityRecord, player: { pos: { x: number; y: number; z: number } } | null) {
  return {
    idx: e.index,
    classname: e.classname,
    name: e.targetname,
    dist: distToPlayer(e.origin, player),
    origin: fmtVec(e.origin),
    parent: e.parent,
    model: e.model,
    disabled: e.disabled,
    picked: e.picked ?? '',
    solid: e.solid ?? '',
    offset: fmtVec(e.offset),
    rotDeg: fmtDeg(e.rotation),
    children: e.children.length > 0 ? e.children.join(',') : '',
  };
}

/** 挂载 `window.__wsDebug`，支持直接在浏览器 F12 中查实体、模板、武器、门、Boss 与回合状态。 */
export function installDebugConsoleApi(deps: DebugConsoleDeps): void {
  const api = {
    help() {
      const cmds = [
        { cmd: '__wsDebug.pos()', desc: '查看当前地图、玩家 Y-up 坐标与视角' },
        { cmd: '__wsDebug.nearby(600)', desc: '列出玩家周围指定半径(HU)内的全部存活实体' },
        { cmd: '__wsDebug.weapons()', desc: '列出全部存活及 point_template 蓝图内的 weapon_* 实体' },
        { cmd: '__wsDebug.templates("关键词")', desc: '列出 point_template 蓝图及其被摘除的成员（神器/Boss 模板）' },
        { cmd: '__wsDebug.doors(800)', desc: '列出玩家周围 func_door* / func_movelinear 实体及当前位移' },
        { cmd: '__wsDebug.bosses()', desc: '列出 phys_thruster / func_physbox / 带父实体的 prop_dynamic' },
        { cmd: '__wsDebug.find("关键词")', desc: '按 classname / targetname / model / parent 模糊检索实体' },
        { cmd: '__wsDebug.scenario()', desc: '查询 G 最近选中的原图实体，也可传入编号或目标名' },
        { cmd: '__wsDebug.io("目标名")', desc: '追踪谁在触发指定实体（查 On* 输出链）' },
        { cmd: '__wsDebug.fire("目标名", "ForceSpawn")', desc: '手动触发实体输入（等价于 ent_fire）' },
        { cmd: '__wsDebug.round()', desc: '查看当前回合、关卡计数器、阵营与持有装备/道具' },
        { cmd: '__wsDebug.team(2 | 3)', desc: '查看或切换阵营（2/"T"=僵尸，3/"CT"=人类）' },
        { cmd: '__wsDebug.spawnT(96)', desc: '在玩家正前方指定距离(HU)生成一个可受击的 T 人物' },
        { cmd: '__wsDebug.bots()', desc: '列出当前所有已生成的 T 测试人物与剩余血量' },
        { cmd: '__wsDebug.clearT()', desc: '清空所有已生成的 T 测试人物' },
        { cmd: '__wsDebug.nextRound()', desc: '主动开始下一回合（保留关卡进度与存活装备）' },
        { cmd: '__wsDebug.resetStage()', desc: '复原当前关（回合不变、不丢上一关带来的装备）' },
        { cmd: '__wsDebug.restartMap()', desc: '原地重载地图（回合归 1、清关卡与全部装备）' },
        { cmd: '__wsDebug.tp(x, y, z)', desc: '瞬移到指定 Three Y-up 坐标' },
      ];
      console.table(cmds);
      return cmds;
    },

    pos() {
      const st = deps.getPlayerState();
      const info = {
        map: deps.getMapName() || '(未载图)',
        pos: st ? [Math.round(st.pos.x), Math.round(st.pos.y), Math.round(st.pos.z)] : null,
        yaw: st ? Math.round(st.yaw * 10) / 10 : null,
        pitch: st ? Math.round(st.pitch * 10) / 10 : null,
      };
      console.log('[__wsDebug.pos]', info);
      return info;
    },

    nearby(radius = 600) {
      const st = deps.getPlayerState();
      const rows = deps
        .inspectEntities()
        .map((e) => toRow(e, st))
        .filter((r) => Number.isFinite(r.dist) && r.dist <= radius)
        .sort((a, b) => a.dist - b.dist);
      console.table(rows);
      return rows;
    },

    weapons() {
      const st = deps.getPlayerState();
      const alive = deps
        .inspectEntities()
        .filter((e) => e.classname.startsWith('weapon_'))
        .map((e) => ({ source: 'alive', ...toRow(e, st) }));
      const inTemplates = deps.inspectTemplates().flatMap((tpl) =>
        tpl.members
          .filter((m) => m.classname.toLowerCase().startsWith('weapon_'))
          .map((m) => ({
            source: `template:${tpl.templateName}`,
            idx: m.srcIndex,
            classname: m.classname,
            name: m.targetname,
            dist: distToPlayer(m.origin, st),
            origin: fmtVec(m.origin),
            parent: m.parent,
            model: m.model,
            disabled: true,
            picked: '',
            solid: '',
            offset: '',
            rotDeg: '',
            children: '',
          })),
      );
      const rows = [...alive, ...inTemplates].sort((a, b) => a.dist - b.dist);
      console.table(rows);
      return rows;
    },

    templates(keyword = '') {
      const q = String(keyword ?? '').trim().toLowerCase();
      const st = deps.getPlayerState();
      const rows = deps.inspectTemplates().flatMap((tpl) => {
        const tplMatch = !q || tpl.templateName.toLowerCase().includes(q);
        return tpl.members
          .filter(
            (m) =>
              tplMatch
              || m.classname.toLowerCase().includes(q)
              || m.targetname.toLowerCase().includes(q)
              || m.model.toLowerCase().includes(q)
              || m.parent.toLowerCase().includes(q),
          )
          .map((m) => ({
            template: tpl.templateName,
            idx: m.srcIndex,
            classname: m.classname,
            name: m.targetname,
            dist: distToPlayer(m.origin, st),
            origin: fmtVec(m.origin),
            parent: m.parent,
            model: m.model,
            kind: m.kind,
          }));
      }).sort((a, b) => a.dist - b.dist);
      console.table(rows);
      return rows;
    },

    doors(radius = 1000) {
      const st = deps.getPlayerState();
      const rows = deps
        .inspectEntities()
        .filter((e) => /door|movelinear/.test(e.classname))
        .map((e) => toRow(e, st))
        .filter((r) => !Number.isFinite(radius) || r.dist <= radius)
        .sort((a, b) => a.dist - b.dist);
      console.table(rows);
      return rows;
    },

    bosses() {
      const st = deps.getPlayerState();
      const rows = deps
        .inspectEntities()
        .filter((e) => /phys_thruster|func_physbox|phys_keepupright/.test(e.classname)
          || (e.classname.startsWith('prop_dynamic') && (e.parent.length > 0 || e.children.length > 0)))
        .map((e) => toRow(e, st))
        .sort((a, b) => a.dist - b.dist);
      console.table(rows);
      return rows;
    },

    find(keyword: string) {
      const q = String(keyword ?? '').trim().toLowerCase();
      const st = deps.getPlayerState();
      const rows = deps
        .inspectEntities()
        .filter((e) =>
          e.classname.toLowerCase().includes(q)
          || e.targetname.toLowerCase().includes(q)
          || e.model.toLowerCase().includes(q)
          || e.parent.toLowerCase().includes(q))
        .map((e) => toRow(e, st))
        .sort((a, b) => a.dist - b.dist);
      console.table(rows);
      return rows;
    },

    scenario(selector?: string | number) {
      const source = deps.getScenarioSource();
      if (!source) throw new Error('请先在 Debug 玩法中载入地图');
      const root = selector ?? deps.getScenarioSelection();
      if (root === null) throw new Error('请先用 G 选中实体，或传入原图编号或目标名');
      const result = inspectScenario(JSON.parse(source).entities_text, root);
      if (!result.roots.length) console.warn('原图未找到对应实体。运行时生成的克隆需追溯模板。');
      console.table(result.roots);
      if (result.incoming.length) console.table(result.incoming);
      if (result.outgoing.length) console.table(result.outgoing);
      return result;
    },

    io(keyword: string) {
      const rows = deps.inspectIO(keyword);
      console.table(rows);
      return rows;
    },

    fire(target: string, inputName: string, param = '') {
      const count = deps.fireEntityInput(target, inputName, param);
      console.log(`[__wsDebug.fire] ${target} -> ${inputName}${param ? `(${param})` : ''} : 命中 ${count} 个实体`);
      return count;
    },

    round() {
      const snap = deps.getRoundSnapshot();
      const team = deps.getTeam();
      const info = {
        round: snap?.state.roundNumber ?? null,
        phase: snap?.state.phase ?? null,
        levelCounter: snap?.levelCounter ?? null,
        team: team === 2 ? 'T (2)' : 'CT (3)',
        items: deps.getItems(),
      };
      console.log('[__wsDebug.round]', info);
      return info;
    },

    team(value?: number | string) {
      if (value !== undefined) {
        const next = value === 2 || String(value).trim().toUpperCase() === 'T' ? 2 : 3;
        deps.setTeam(next);
      }
      const cur = deps.getTeam();
      const label = cur === 2 ? 'T (2)' : 'CT (3)';
      console.log('[__wsDebug.team]', label);
      return label;
    },

    spawnT(distance = 96) {
      const bot = deps.spawnTDummy(distance);
      console.log('[__wsDebug.spawnT]', bot);
      return bot;
    },

    bots() {
      const rows = deps.listTDummies();
      console.table(rows);
      return rows;
    },

    clearT() {
      const count = deps.clearTDummies();
      console.log(`[__wsDebug.clearT] 已清空 ${count} 个 T 人物`);
      return count;
    },

    nextRound: () => deps.startNextRound(),
    resetStage: () => deps.resetCurrentStage(),
    restartMap: () => deps.restartMap(),

    tp(x: number, y: number, z: number) {
      deps.teleportTo(x, y, z);
      return api.pos();
    },
  };

  (globalThis as Record<string, unknown>).__wsDebug = api;
}
