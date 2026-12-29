import type { EntitySystem } from '../../ts-shared/entity/entity-system.js';
import type { EntityRef } from '../../ts-shared/entity/types.js';
import { bspVec3ToYup, firstProp, parseVec3 } from '../../ts-shared/entity/map-data.js';
import type { Point, Entry } from '../../ts-shared/scenario/scene.js';
import { indexScenario } from './inspect.js';

export type Box = [Point, Point];
export function extent(a: Point, b: Point, pad = 0): Box {
  return [a.map((v, i) => Math.min(v, b[i]) - pad) as Point,
    a.map((v, i) => Math.max(v, b[i]) + pad + (i === 1 ? 72 : 0)) as Point];
}
function identity(e: (EntityRef & { templateSource?: number }) | null) {
  return e && { id: e.index, source: e.templateSource ?? e.index, name: e.targetname || e.classname };
}
type Actor = ReturnType<typeof identity>;
interface Fact {
  round: number; time: number; phase: 'input' | 'queue' | 'pending' | 'cancel';
  actor: Actor; caller: Actor; target: Actor; name: string; input: string; value: string; outputID: number; due?: number;
}
export class Recording {
  events: Fact[] = [];
  dropped = 0;
  private round = 0;
  private release?: () => void;
  detach(): void { this.release?.(); this.release = undefined; }
  attach(system: EntitySystem): void {
    this.detach();
    const round = ++this.round;
    const queue = system.eventQueue;
    const add = (fact: Fact) => {
      if (this.events.length < 100000) this.events.push(fact);
      else this.dropped++;
    };
    const capture = (phase: 'pending' | 'queue' | 'cancel', e: ReturnType<typeof queue.snapshot>[number]) =>
      add({ round, time: system.time, phase, actor: identity(e.activator), caller: identity(e.caller),
        target: identity(e.entTarget), name: e.targetName ?? '', input: e.targetInput, value: e.value.string(),
        due: e.fireTime, outputID: e.outputID });
    for (const e of queue.snapshot()) capture('pending', e);
    queue.trace = capture;
    system.traceInput = (target, input, actor, caller, value, outputID) =>
      add({ round, time: system.time, phase: 'input', actor: identity(actor), caller: identity(caller),
        target: identity(target), name: target.targetname, input, value: value.string(), outputID });
    this.release = () => { queue.trace = undefined; system.traceInput = undefined; };
  }
}

export function buildSelection(json: string) {
  const data: { entities_text: string; volumes?: { index: number; brushes: { mins: Point; maxs: Point }[] }[] } = JSON.parse(json);
  const graph = indexScenario(data.entities_text);
  const volumes = new Map(data.volumes?.map(v => [v.index, v.brushes]));
  const bounds = graph.blocks.map((block, id) => {
    const brushes = volumes.get(id);
    if (brushes?.length) return brushes;
    const raw = firstProp(block, 'origin');
    if (!raw) return [];
    const origin = bspVec3ToYup(parseVec3(raw));
    return [{ mins: origin, maxs: origin }];
  });
  function select(boxes: Box[], facts: Fact[], focus?: number) {
    const seeds = new Set<number>();
    if (focus !== undefined && graph.nodes[focus]) seeds.add(focus);
    bounds.forEach((brushes, id) => {
      if (brushes.some(b => boxes.some(([lo, hi]) => lo.every((v, i) => v <= b.maxs[i] && hi[i] >= b.mins[i])))) seeds.add(id);
    });
    const dependencies = new Set(seeds);
    const possible = new Map<string, { label: string; step: Entry; evidence: string }>();
    function offer(label: string, step: Entry, evidence: string) {
      const key = JSON.stringify(step);
      if (!possible.has(key)) possible.set(key, { label, step, evidence });
    }
    const action = /^(Trigger|FireUser[1-4]|Press|Use|ForceSpawn|Start|Open|Enable|Activate|PickRandom(?:Shuffle)?)$/i;
    const runtime = new Map<number, Set<number>>();
    for (const e of facts) {
      const from = e.caller?.source, to = e.target?.source;
      if (e.phase !== 'input' || to === undefined || !graph.nodes[to]) continue;
      if (from !== undefined && graph.nodes[from]) {
        if (!runtime.has(from)) runtime.set(from, new Set());
        runtime.get(from)!.add(to);
      }
      if (!seeds.has(to) && (from === undefined || !seeds.has(from))) continue;
      const node = graph.nodes[to];
      if (node.name && action.test(e.input)) {
        offer(node.name + ' · ' + e.input, { target: node.name, input: e.input }, '实测 ' + e.time.toFixed(2) + 's');
      }
    }
    for (const id of seeds) {
      const node = graph.nodes[id];
      for (const output of new Set(graph.outputs[id].map(e => e.output))) {
        if (/^On(StartTouch|Pressed|Trigger|User\d|HitMin|HitMax)$/i.test(output)) {
          offer('#' + id + ' ' + (node.name || node.classname) + ' · ' + output, { entity: id, output }, '区内输出');
        }
      }
      for (const edge of graph.inputs[id]) {
        if (!action.test(edge.targetInput ?? '')) continue;
        const source = graph.nodes[edge.from];
        if (source.classname === 'logic_relay' && source.name && /^ontrigger$/i.test(edge.output)) {
          offer(source.name + ' · Trigger', { target: source.name, input: 'Trigger' }, '上游候选');
        }
      }
    }
    for (const id of dependencies) {
      for (const other of graph.links[id]) dependencies.add(other);
      for (const next of runtime.get(id) ?? []) dependencies.add(next);
      for (const edge of graph.outputs[id]) for (const next of edge.candidates) dependencies.add(next);
    }
    return { seeds: [...seeds], dependencies: [...dependencies], candidates: [...possible.values()],
      unresolved: [...dependencies].filter(id => graph.unresolved[id].length).map(id => ({ id, refs: graph.unresolved[id] })) };
  }
  return { select, inspect: graph.inspect };
}
