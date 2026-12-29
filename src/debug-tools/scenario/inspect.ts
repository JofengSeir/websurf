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
export function indexScenario(text: string) {
  const blocks = parseEntityBlocks(text);
  const nodes: Node[] = blocks.map((pairs, index) => ({
    index, name: firstProp(pairs, 'targetname') ?? '', classname: firstProp(pairs, 'classname') ?? '',
  }));
  const inputs = nodes.map((): Edge[] => []);
  const outputs = nodes.map((): Edge[] => []);
  const links = nodes.map(() => new Set<number>());
  const unresolved = nodes.map((): string[] => []);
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
      if (!/^on[a-z0-9]/i.test(output)) {
        if (/^(parentname|target|targetpath|filter(name|\d+)|template\d+|entitytemplate|landmark|nextkey|moveto|lightingorigin|train|cpoint\d+|measuretarget|targetreference)$/i.test(output)) {
          const name = pair.value.split(',')[0].trim().toLowerCase();
          if (!name) continue;
          const refs = lookup(byName, name);
          if (!refs.length) unresolved[node.index].push(output + '=' + name);
          for (const ref of refs) {
            links[node.index].add(ref);
            links[ref].add(node.index);
          }
        } else if (/^(vscripts|thinkfunction)$/i.test(output)) unresolved[node.index].push(pair.value);
        continue;
      }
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
      const edge: Edge = {
        from: node.index, source: node.name || node.classname, ordinal, output, ...fields,
        candidates, resolution, dynamic: fields.targetInput?.toLowerCase() === 'addoutput',
      };
      outputs[node.index].push(edge);
      for (const id of candidates) inputs[id].push(edge);
      if (resolution === 'context' || resolution === 'unresolved' || edge.dynamic ||
        /^(RunScript|CallScript)/i.test(edge.targetInput ?? '')) unresolved[node.index].push(pair.value);
    }
  }
  function inspect(selector: string | number) {
    const roots = nodes.filter(node => typeof selector === 'number' ? node.index === selector
      : selector.trim() !== '' && node.name.toLowerCase() === selector.trim().toLowerCase());
    const incoming = Array.from(new Set(roots.flatMap(n => inputs[n.index])))
      .sort((a, b) => a.from - b.from || a.ordinal - b.ordinal);
    return { scope: 'static-direct', roots, incoming, outgoing: roots.flatMap(n => outputs[n.index]) };
  }
  return { blocks, nodes, inputs, outputs, links, unresolved, inspect };
}

export function inspectScenario(text: string, selector: string | number) {
  return indexScenario(text).inspect(selector);
}
