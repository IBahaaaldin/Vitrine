import { type Expr, show } from './expr.ts';
import { inputs, type PlanNode } from './nodes.ts';
import { subqueries } from './optimizer.ts';

/** What actually happened at one node, summed over every time it ran. */
export interface NodeStats {
  /** How often the node was started. */
  loops: number;
  rows: number;
  /** Pages this node read itself, not counting its inputs. */
  reads: number;
  hits: number;
}

export interface Description {
  title: string;
  /** What the node works on: a table, or the kind of join. */
  subject: string;
  details: [label: string, text: string][];
}

const list = (es: readonly Expr[], sep = ' AND ') => es.map((e) => show(e)).join(sep);

export function describe(node: PlanNode): Description {
  const details: [string, string][] = [];
  const add = (label: string, text: string) => {
    if (text) details.push([label, text]);
  };
  switch (node.k) {
    case 'scan': {
      const { table, alias, index, access } = node;
      const seek = node.keyCondition.length > 0;
      const name =
        alias.toLowerCase() === table.name.toLowerCase() ? table.name : `${table.name} ${alias}`;
      add('Seek', list(node.keyCondition));
      add('Filter', list(node.filter));
      const title =
        access === 'table'
          ? seek
            ? 'Rowid seek'
            : 'Table scan'
          : access === 'covering'
            ? seek
              ? 'Covering index seek'
              : 'Covering index scan'
            : seek
              ? 'Index seek'
              : 'Index scan';
      return {
        title: node.reverse ? `${title}, backwards` : title,
        subject: index ? `${name} by ${index.name}` : name,
        details,
      };
    }
    case 'loop':
      add('On', list(node.on));
      return {
        title: node.params.length > 0 ? 'Index join' : 'Nested loop join',
        subject: node.type,
        details,
      };
    case 'hash':
      add('Probe', list(node.leftKeys, ', '));
      add('Build', list(node.rightKeys, ', '));
      add('On', list(node.on));
      return { title: 'Hash join', subject: node.type, details };
    case 'one':
      return { title: 'Single row', subject: '', details };
    case 'filter':
      add('Where', list(node.where));
      return { title: node.once ? 'One-time filter' : 'Filter', subject: '', details };
    case 'project':
      add('Output', node.names.join(', '));
      return { title: 'Project', subject: '', details };
    case 'aggregate':
      add('Group by', list(node.keys, ', '));
      add('Compute', list(node.aggregates, ', '));
      return { title: node.keys.length > 0 ? 'Hash aggregate' : 'Aggregate', subject: '', details };
    case 'distinct':
      return { title: 'Distinct', subject: '', details };
    case 'sort':
      add('By', node.keys.map((k) => show(k.expr) + (k.desc ? ' DESC' : '')).join(', '));
      if (node.limit)
        add('Keep', show(node.limit) + (node.offset ? ` after ${show(node.offset)}` : ''));
      return { title: node.limit ? 'Top-N sort' : 'Sort', subject: '', details };
    case 'limit':
      if (node.limit) add('Rows', show(node.limit));
      if (node.offset) add('Skip', show(node.offset));
      return { title: 'Limit', subject: '', details };
  }
}

export const formatCount = (n: number): string =>
  n < 10 && !Number.isInteger(n) ? n.toFixed(1) : Math.round(n).toLocaleString('en-US');

/** The text form of a plan, one line per node or detail. */
export function explain(root: PlanNode, stats?: readonly NodeStats[]): string[] {
  const out: string[] = [];
  const visit = (node: PlanNode, depth: number, prefix: string) => {
    const pad = '  '.repeat(depth);
    const { title, subject, details } = describe(node);
    let line = `${pad}${prefix}${title}${subject ? ` (${subject})` : ''}`;
    line += `  cost=${node.cost.total.toFixed(2)} rows=${formatCount(node.rows)}`;
    if (stats) {
      const s = stats[node.id];
      line +=
        s.loops === 0
          ? '  [never ran]'
          : `  [actual rows=${formatCount(s.rows / s.loops)} loops=${s.loops} pages=${s.reads}${s.hits > 0 ? ` cached=${s.hits}` : ''}]`;
    }
    out.push(line);
    for (const [label, text] of details) out.push(`${pad}    ${label}: ${text}`);
    for (const c of inputs(node)) visit(c, depth + 1, '-> ');
    for (const s of subqueries(node)) visit(s.plan!, depth + 1, `${s.select.label} -> `);
  };
  visit(root, 0, '');
  return out;
}
