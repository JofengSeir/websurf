import { Variant } from '../entity/variant.js';
import type { EntityGameplay } from '../gameplay/entity-gameplay.js';

export type Point = [number, number, number];
export type Entry = { target: string; input: string; value?: string | number; delay?: number }
  | { entity: number; output: string; delay?: number };
export interface Scene {
  id: string;
  title: string;
  hint: string;
  spawn: Point;
  yaw: number;
  pitch: number;
  /** 选关时先推进的地图时间（秒）。不改写原图输出延迟。 */
  leadIn?: number;
  waits?: { target: string; input: string; area?: [Point, Point]; disabledTimer?: string }[];
  steps: Entry[];
  boxes?: [Point, Point][];
}
export interface Collection {
  version: 1;
  map: string;
  fingerprint: string;
  scenes: Scene[];
}

function label(s: unknown): s is string {
  return typeof s === 'string' && !!s.trim() && s.length <= 512;
}
function point(p: unknown): p is Point {
  return Array.isArray(p) && p.length === 3 && p.every(x => Number.isFinite(x) && Math.abs(x) <= 1e7);
}
function validStep(s: Entry): boolean {
  if (!s || typeof s !== 'object' || (s.delay !== undefined &&
    (!Number.isFinite(s.delay) || s.delay < 0 || s.delay > 86400))) return false;
  if ('entity' in s) return Number.isSafeInteger(s.entity) && s.entity >= 0 && label(s.output);
  return label(s.target) && label(s.input) &&
    (s.value === undefined || typeof s.value === 'string' || Number.isFinite(s.value));
}

export function parseCollection(json: string, fingerprint?: string): Collection {
  const c: Collection = JSON.parse(json);
  if (c?.version !== 1 || !label(c.map) || !/^[a-f0-9]{64}$/.test(c.fingerprint) ||
    !Array.isArray(c.scenes) || !c.scenes.length) throw new Error('无效的场景包');
  if (fingerprint && c.fingerprint !== fingerprint) throw new Error('原图指纹不匹配，请加载同一版 BSP');
  const ids = new Set<string>();
  for (const s of c.scenes) {
    if (!s || !label(s.id) || ids.has(s.id) || !label(s.title) || typeof s.hint !== 'string' ||
      !point(s.spawn) || !Number.isFinite(s.yaw) || !Number.isFinite(s.pitch) ||
      (s.leadIn !== undefined && (!Number.isFinite(s.leadIn) || s.leadIn < 0 || s.leadIn > 300)) ||
      (s.waits !== undefined && (!Array.isArray(s.waits) || !s.waits.every(w => w && label(w.target) && label(w.input)
        && (!w.disabledTimer || label(w.disabledTimer)) && (!w.area || (Array.isArray(w.area) && w.area.length === 2 && w.area.every(point)))))) ||
      !Array.isArray(s.steps) || !s.steps.every(validStep) ||
      (s.boxes !== undefined && (!Array.isArray(s.boxes) || !s.boxes.every(b =>
        Array.isArray(b) && b.length === 2 && b.every(point))))) throw new Error('场景编号重复或入口参数无效');
    ids.add(s.id);
  }
  return c;
}

// 仅在声明的空等区间推进地图模拟，不改动事件延迟或玩家速度。
export function advanceWait(game: EntityGameplay, seconds: number): void {
  const sys = game.system;
  for (let n = 0, frames = Math.floor(seconds * 20); n < frames; n++) {
    game.update(0.05);
    if (!game.playerAlive || game.system !== sys || game.roundState.phase === 'ended') break;
  }
}

// 每次都重建原图事件队列。只注入入口，延迟动作、同名分派与随机分支交给地图。
export function enterScene(game: EntityGameplay, scene: Scene, place: () => void): void {
  if (!game.restartMap() || !game.system) throw new Error('无法重开地图');
  game.setPlayerTeam(3);
  const sys = game.system;
  place();
  game.invalidatePlayerState();
  game.notifyTeleport();
  for (const step of scene.steps) {
    if ('entity' in step) {
      let source = sys.getEntity(step.entity);
      if (!source) {
        const clones = sys.entList.entities.filter(e => e.templateSource === step.entity && !e.markedForDeletion);
        if (clones.length > 1) throw new Error('模板有多个实例，请改用上游入口 #' + step.entity);
        source = clones[0];
      }
      if (!source?.outputs.has(step.output.toLowerCase())) throw new Error('找不到输出 #' + step.entity + ' ' + step.output);
      source.fire(step.output, sys.player, source, step.delay);
    } else {
      const v = typeof step.value === 'number' ? Variant.fromFloat(step.value)
        : step.value === undefined ? Variant.void() : Variant.fromString(step.value);
      if (step.delay) sys.queueInput(step.target, step.input, v, sys.player, null, step.delay);
      else if (!sys.acceptInputOn(step.target, step.input, v, sys.player)) throw new Error('找不到入口 ' + step.target);
    }
    sys.serviceEventsNow();
  }
  if (scene.leadIn) {
    advanceWait(game, scene.leadIn);
    if (!game.playerAlive || game.system !== sys || game.roundState.phase === 'ended') {
      throw new Error('提前推进期间已结束，请关闭跳过等待或缩短时长');
    }
    place();
    game.invalidatePlayerState();
    game.notifyTeleport();
  }
}
