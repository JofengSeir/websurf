import type { Entity } from '../ts-shared/entity/base-entity.js';
import type { EntitySystem } from '../ts-shared/entity/entity-system.js';

interface Counter {
  entity: Entity;
  step: number;
  remaining: number;
}

/** 只跟踪明确的单目标定额扣减，忽略通配、延迟及重名目标。 */
function counters(system: EntitySystem, source: Entity, output: string): Counter[] {
  const result: Counter[] = [];
  for (const action of source.output(output)?.getActionList() ?? []) {
    const name = action.target;
    const step = Number(action.parameter);
    if (!name || /[!*]/.test(name) || action.targetInput?.toLowerCase() !== 'subtract'
      || action.delay !== 0 || !(step > 0) || !Number.isFinite(step)) continue;
    const entity = system.entList.findFirstByName(name);
    if (entity?.classname !== 'math_counter' || entity.markedForDeletion
      || system.entList.findEntityByName(entity, name, null, null, null)) continue;
    const value = entity.output('OutValue')?.currentValue().float() ?? 0;
    result.push({ entity, step, remaining: Math.max(0, value - entity.getNumber('min', 0)) });
  }
  return result;
}

/** 分段血量的末段会释放主计数器，同一事件扣减的技能阶段计数器不能当作血条。 */
function healthChain(system: EntitySystem, target: Entity) {
  const hits = counters(system, target, 'OnHealthChanged');
  if (hits.length !== 1) return null;
  const hit = hits[0];
  const bars = counters(system, hit.entity, 'OnHitMin').filter(bar =>
    bar.entity.output('OnHitMin')?.getActionList().some(a =>
      a.targetInput?.toLowerCase() === 'kill' && a.target?.toLowerCase() === hit.entity.targetname.toLowerCase()));
  return { hit, bar: bars.length === 1 ? bars[0] : null };
}

export function damageTargetLabel(system: EntitySystem, target: Entity): string {
  if (target.classname === 'func_button') return '射击按钮';
  const chain = healthChain(system, target);
  if (chain) {
    const { hit, bar } = chain;
    const status = hit.entity.getBool('disabled', false) ? ' · 未启用' : '';
    return `剩 ${Math.ceil(hit.remaining / hit.step)} 击` + (bar ? ` · ${Math.ceil(bar.remaining / bar.step)} 段` : '') + status;
  }
  const hp = Math.ceil(target.getNumber('health', 0));
  const linked = target.output('OnHealthChanged')?.getActionList().some(a => a.targetInput?.toLowerCase() === 'subtract');
  return linked ? `实体 HP ${hp} · 计数未知` : `HP ${hp}`;
}
