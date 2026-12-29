import { parseActionFields } from '../../ts-shared/entity/entity-io.js';
import { namesMatch } from '../../ts-shared/entity/entity-list.js';
import { firstProp, parseEntityBlocks, stripHammerDuplicateSuffix } from '../../ts-shared/entity/map-data.js';

type Node = { index: number; name: string; classname: string };
type Edge = ReturnType<typeof parseActionFields> & {
  from: number;
  source: string;
  ordinal: number;
  output: string;
  candidates: number[];
  resolution: 'name' | 'classname' | 'self' | 'context' | 'unresolved';
  dynamic: boolean;
};

/** 原始 BSP 编号与键顺序。这里只报告直接连接，不推断执行顺序或模板运行期实例。 */
export function inspectScenario(text: string, selector: string | number) {
  const blocks = parseEntityBlocks(text);
  const nodes: Node[] = blocks.map((pairs, index) => ({
    index, name: firstProp(pairs, 'targetname') ?? '', classname: firstProp(pairs, 'classname') ?? '',
  }));
  const roots = nodes.filter(node => typeof selector === 'number' ? node.index === selector
    : selector.trim() !== '' && node.name.toLowerCase() === selector.trim().toLowerCase());
  const incoming: Edge[] = [];
  const outgoing: Edge[] = [];
  const result = { scope: 'static-direct', roots, incoming, outgoing };
  if (!roots.length) return result;

  const selected = new Set(roots.map(node => node.index));
  const byName = new Map<string, number[]>();
  const byClass = new Map<string, number[]>();
  for (const { name, classname, index } of nodes) {
    for (const [table, key] of [[byName, name], [byClass, classname]] as const) {
      if (!key) continue;
      const id = key.toLowerCase();
      const group = table.get(id);
      if (group) group.push(index);
      else table.set(id, [index]);
    }
  }
  function lookup(table: Map<string, number[]>, id: string): number[] {
    if (!id.includes('*')) return table.get(id) ?? [];
    const matches: number[] = [];
    for (const [key, indices] of table) if (namesMatch(id, key)) matches.push(...indices);
    return matches.sort((a, b) => a - b);
  }
  for (const node of nodes) {
    for (const [ordinal, pair] of blocks[node.index].entries()) {
      const output = stripHammerDuplicateSuffix(pair.key);
      if (!/^on[a-z0-9]/i.test(output)) continue;
      const fields = parseActionFields(pair.value);
      const target = fields.target?.toLowerCase() ?? '';
      let candidates: number[] = [];
      let resolution: Edge['resolution'];
      if (target === '!self') {
        candidates = [node.index];
        resolution = 'self';
      } else if (target.startsWith('!')) {
        resolution = 'context';
      } else {
        candidates = lookup(byName, target);
        resolution = 'name';
        if (!candidates.length) {
          candidates = lookup(byClass, target);
          resolution = candidates.length ? 'classname' : 'unresolved';
        }
      }
      const isIncoming = candidates.some(id => selected.has(id));
      if (!isIncoming && !selected.has(node.index)) continue;
      const edge: Edge = {
        from: node.index, source: node.name || node.classname, ordinal, output, ...fields,
        candidates, resolution, dynamic: fields.targetInput?.toLowerCase() === 'addoutput',
      };
      if (isIncoming) incoming.push(edge);
      if (selected.has(node.index)) outgoing.push(edge);
    }
  }
  return result;
}
