import type { IndexInfo } from '../catalog.ts';
import { SqlError } from '../errors.ts';
import { evaluateConstant } from '../exec/compile.ts';
import type { Value } from '../value.ts';
import type { BoundSelect, Relation } from './bind.ts';
import { CPU, pagesFetched } from './cost.ts';
import { columnsOf, conjuncts, type Expr, mapChildren, type SubqueryExpr, some } from './expr.ts';
import {
  type Bound,
  type Cost,
  expressions,
  inputs,
  type PlanNode,
  type ScanNode,
  type SortKey,
} from './nodes.ts';
import { type ColumnOrigin, Estimator } from './stats.ts';

/** Switches for comparing plans. Turning one off can change speed but never results. */
export interface PlannerSettings {
  /** Seek through indexes and rowids instead of scanning whole tables. */
  indexes: boolean;
  hashJoin: boolean;
  /** Search for the best join order instead of keeping the order as written. */
  reorder: boolean;
}

export const defaultSettings: PlannerSettings = { indexes: true, hashJoin: true, reorder: true };

export interface PlannerInput {
  settings: PlannerSettings;
  params: readonly Value[];
  /** Columns any expression reads. */
  used: ReadonlySet<number>;
  poolSize: number;
}

/** A way to produce some set of relations. */
interface Path {
  node: PlanNode;
  /** Rows already come out in the order that ORDER BY asks for. */
  ordered: boolean;
}

interface Source {
  relation: Relation;
  /** Its bit in relation sets. */
  bit: number;
  ids: Set<number>;
  /** The finished plan of a subquery in FROM. */
  subplan: PlanNode | null;
}

/** A condition together with the set of relations it needs. */
interface Condition {
  expr: Expr;
  mask: number;
}

/** One column's usable conditions: `=`, and the tightest pair of bounds we noticed. */
interface Sargs {
  equal?: { expr: Expr; from: Expr };
  lower?: Bound & { from: Expr };
  upper?: Bound & { from: Expr };
}

/** Above this many relations, only the most promising sets survive each round. */
const EXHAUSTIVE_JOINS = 10;
const BEAM = 24;

const FLIP: Record<string, string> = { '=': '=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

export class Optimizer {
  /** How many ways of doing things were given a cost. */
  considered = 0;
  private readonly input: PlannerInput;
  private readonly est: Estimator;
  private readonly origins = new Map<number, ColumnOrigin>();
  private readonly subplans = new Map<BoundSelect, PlanNode>();

  constructor(input: PlannerInput) {
    this.input = input;
    this.est = new Estimator(this.origins, input.params);
  }

  /** Plans a whole statement and numbers its nodes. */
  plan(select: BoundSelect): PlanNode {
    const root = this.planSelect(select, null);
    allNodes(root).forEach((n, i) => {
      n.id = i;
    });
    return root;
  }

  /**
   * @param wanted how many rows the caller will read, if that is known to be fewer than all
   */
  private planSelect(select: BoundSelect, wanted: number | null): PlanNode {
    const block = this.prepareBlock(select);
    const order: SortKey[] = block.orderBy;
    const simple = !block.group && !block.distinct;
    const limit = this.constantLimit(block) ?? wanted;

    // Sorting can only be skipped when nothing between the scan and the output reorders rows.
    const path = this.planJoins(block, simple ? order : [], simple ? limit : null);
    let node = path.node;

    if (block.group) {
      node = this.aggregate(node, block.group);
      const having = conjuncts(block.having);
      if (having.length > 0) node = this.filter(node, having);
    }
    const project = (input: PlanNode): PlanNode => ({
      k: 'project',
      id: 0,
      input,
      exprs: block.items.map((i) => i.expr),
      names: block.items.map((i) => i.name),
      out: block.items.map((i) => i.id),
      rows: input.rows,
      cost: addCost(input.cost, input.rows * CPU.condition),
    });

    let limited = block.limit === null;
    const sort = (input: PlanNode): PlanNode => {
      limited = true;
      return this.sort(input, order, block.limit, block.offset);
    };
    if (block.distinct) {
      node = this.distinct(project(node), block);
      if (order.length > 0) node = sort(node);
    } else {
      if (order.length > 0 && !path.ordered) node = sort(node);
      node = project(node);
    }
    if (!limited) {
      const rows = Math.min(limit ?? node.rows, node.rows);
      const total = partialCost(node, rows / Math.max(node.rows, 1));
      node = {
        k: 'limit',
        id: 0,
        input: node,
        limit: block.limit,
        offset: block.offset,
        out: node.out,
        rows,
        cost: { startup: node.cost.startup, total },
      };
    }
    return node;
  }

  /** Folds constants and plans subqueries everywhere in a query block. */
  private prepareBlock(s: BoundSelect): BoundSelect {
    // Origins first: subqueries need them to estimate conditions on our columns.
    for (const { relation } of s.joins) {
      if (!relation.table) continue;
      for (const c of relation.columns) {
        this.origins.set(c.id, { table: relation.table, index: c.index });
      }
    }
    const p = (e: Expr) => this.prepare(e);
    const maybe = (e: Expr | null) => e && p(e);
    return {
      ...s,
      joins: s.joins.map((j) => ({ ...j, on: maybe(j.on) })),
      where: maybe(s.where),
      group: s.group && {
        keys: s.group.keys.map((k) => ({ ...k, expr: p(k.expr) })),
        aggregates: s.group.aggregates.map((a) => ({
          ...a,
          expr: p(a.expr) as Expr & { k: 'agg' },
        })),
      },
      having: maybe(s.having),
      items: s.items.map((i) => ({ ...i, expr: p(i.expr) })),
      orderBy: s.orderBy.map((o) => ({ ...o, expr: p(o.expr) })),
      limit: maybe(s.limit),
      offset: maybe(s.offset),
    };
  }

  private prepare(e: Expr): Expr {
    const out = mapChildren(e, (c) => this.prepare(c));
    if (out.k === 'sub') {
      let plan = this.subplans.get(out.select);
      if (!plan) {
        plan = this.planSelect(out.select, out.mode === 'in' ? null : 1);
        this.subplans.set(out.select, plan);
      }
      return { ...out, plan };
    }
    if (out.k === 'lit' || out.k === 'col' || out.k === 'param' || out.k === 'agg') return out;
    if (some(out, (x) => x.k === 'col' || x.k === 'param' || x.k === 'agg' || x.k === 'sub')) {
      return out;
    }
    try {
      return { k: 'lit', value: evaluateConstant(out) };
    } catch {
      return out; // e.g. ABS('x') in a branch that never runs: leave the error to execution
    }
  }

  private constantLimit(s: BoundSelect): number | null {
    const value = (e: Expr | null) => {
      const v = e?.k === 'lit' ? e.value : e?.k === 'param' ? this.input.params[e.index] : null;
      return typeof v === 'bigint' ? Number(v) : null;
    };
    const limit = value(s.limit);
    if (limit === null || limit < 0) return null;
    return limit + (value(s.offset) ?? 0);
  }

  // -------------------------------------------------------------- joins

  private planJoins(block: BoundSelect, order: SortKey[], limit: number | null): Path {
    if (block.joins.length === 0) {
      const one: PlanNode = { k: 'one', id: 0, out: [], rows: 1, cost: { startup: 0, total: 0 } };
      const where = conjuncts(block.where);
      return { node: where.length > 0 ? this.filter(one, where) : one, ordered: false };
    }
    if (block.joins.length > 30) throw new SqlError('too many tables in one query (limit is 30)');

    const sources = block.joins.map(
      ({ relation }, i): Source => ({
        relation,
        bit: 1 << i,
        ids: new Set(relation.columns.map((c) => c.id)),
        subplan: relation.select && this.planSelect(relation.select, null),
      }),
    );
    if (sources.length === 1) order = withoutSettledKeys(order, sources[0]);
    const condition = (expr: Expr): Condition => {
      const reads = columnsOf(expr);
      let mask = 0;
      for (const s of sources) for (const id of s.ids) if (reads.has(id)) mask |= s.bit;
      return { expr, mask };
    };

    // WHERE and inner ON conditions mean the same thing, so they go into one pool and are
    // applied as early as the tables they need have been joined.
    const pool = conjuncts(block.where).map(condition);
    const steps = block.joins.map((j, i) => ({
      type: j.type,
      source: sources[i],
      on: conjuncts(j.on).map(condition),
    }));
    for (const s of steps) if (s.type === 'inner') pool.push(...s.on);
    simplifyOuterJoins(steps, pool);

    // The run of inner joins up front can be reordered freely. An outer join is a fence:
    // from there on, joins happen in the order they were written.
    let fence = steps.findIndex((s) => s.type === 'left');
    if (fence < 0) fence = steps.length;
    const free = steps.slice(0, fence).map((s) => s.source);

    const rows = this.cardinalities(sources, pool);
    const finalRows = rows((1 << fence) - 1);
    const fraction = limit === null ? 1 : Math.min(1, limit / Math.max(finalRows, 1));
    const prune = (paths: Path[]) => this.prune(paths, fraction);

    let paths = this.orderJoins(free, pool, order, rows, prune);
    let mask = (1 << fence) - 1;
    for (const step of steps.slice(fence)) {
      const { source } = step;
      const before = mask;
      mask |= source.bit;
      const ready = pool.filter((c) => c.mask & source.bit && !(c.mask & ~mask));
      if (step.type === 'inner') {
        paths = prune(
          paths.flatMap((p) => this.join('inner', p, source, ready, (n) => n * this.sel(ready))),
        );
      } else {
        paths = prune(
          paths.flatMap((p) =>
            this.join('left', p, source, step.on, (n) =>
              Math.max(p.node.rows, n * this.sel(step.on)),
            ),
          ),
        );
        // WHERE runs after the join has added its NULL rows, so it cannot be merged into ON.
        if (ready.length > 0) {
          const where = ready.map((c) => c.expr);
          paths = paths.map((p) => ({ ...p, node: this.filter(p.node, where) }));
        }
      }
      if (before === mask) throw new Error('relation joined twice');
    }

    const constant = pool.filter((c) => c.mask === 0).map((c) => c.expr);
    if (constant.length > 0) {
      paths = paths.map((p) => ({ ...p, node: this.filter(p.node, constant, true) }));
    }

    // Now that both are known: is it cheaper to sort, or to use a path that needs no sort?
    let best = paths[0];
    let bestCost = Infinity;
    for (const p of paths) {
      const f = limit === null ? 1 : Math.min(1, limit / Math.max(p.node.rows, 1));
      const cost =
        order.length === 0 || p.ordered
          ? partialCost(p.node, f)
          : this.sort(p.node, order, null, null, limit).cost.total;
      if (cost < bestCost) {
        best = p;
        bestCost = cost;
      }
    }
    return best;
  }

  private sel(conditions: readonly Condition[]): number {
    return conditions.reduce((n, c) => n * this.est.selectivity(c.expr), 1);
  }

  private sourceRows(s: Source): number {
    return s.subplan ? s.subplan.rows : this.est.tableRows(s.relation.table!);
  }

  /**
   * Estimated size of joining a set of relations. Depends only on the set, never on the
   * order, so that all the plans for one set are compared on equal terms.
   */
  private cardinalities(sources: Source[], pool: Condition[]): (mask: number) => number {
    const memo = new Map<number, number>();
    return (mask) => {
      let n = memo.get(mask);
      if (n === undefined) {
        n = this.sel(pool.filter((c) => c.mask !== 0 && !(c.mask & ~mask)));
        for (const s of sources) if (mask & s.bit) n *= this.sourceRows(s);
        memo.set(mask, n);
      }
      return n;
    };
  }

  /**
   * Selinger-style dynamic programming over left-deep join trees. The best way to join a
   * set of tables extends the best way to join all but one of them, so each set is solved
   * once instead of once per ordering: 2^n sets rather than n! orders.
   */
  private orderJoins(
    sources: Source[],
    pool: Condition[],
    order: SortKey[],
    rows: (mask: number) => number,
    prune: (paths: Path[]) => Path[],
  ): Path[] {
    const local = (s: Source) => pool.filter((c) => c.mask === s.bit);
    let round = new Map<number, Path[]>();
    const starts = this.input.settings.reorder ? sources : sources.slice(0, 1);
    for (const s of starts) round.set(s.bit, prune(this.access(s, local(s), 1, order)));

    for (let size = 2; size <= sources.length; size++) {
      const next = new Map<number, Path[]>();
      for (const [mask, paths] of round) {
        const rest = sources.filter((s) => !(mask & s.bit));
        const linked = rest.filter((s) =>
          pool.some((c) => c.mask & s.bit && c.mask & mask && !(c.mask & ~(mask | s.bit))),
        );
        // Only fall back to a cross product when no remaining table is connected.
        const candidates = !this.input.settings.reorder
          ? [sources[size - 1]]
          : linked.length > 0
            ? linked
            : rest;
        for (const s of candidates) {
          const joined = mask | s.bit;
          const ready = pool.filter((c) => c.mask & s.bit && !(c.mask & ~joined));
          const found = paths.flatMap((p) => this.join('inner', p, s, ready, () => rows(joined)));
          next.set(joined, prune([...(next.get(joined) ?? []), ...found]));
        }
      }
      round = sources.length > EXHAUSTIVE_JOINS ? narrow(next) : next;
    }
    return [...round.values()].flat();
  }

  /** Keeps a path only if it wins at something: total cost, early rows, or useful order. */
  private prune(paths: Path[], fraction: number): Path[] {
    const keep = new Set<Path>();
    for (const group of [paths, paths.filter((p) => p.ordered)]) {
      for (const f of [1, fraction]) {
        let best: Path | null = null;
        for (const p of group) {
          if (!best || partialCost(p.node, f) < partialCost(best.node, f)) best = p;
        }
        if (best) keep.add(best);
      }
    }
    return [...keep];
  }

  /** Every way to join one more relation onto a path. */
  private join(
    type: 'inner' | 'left',
    left: Path,
    source: Source,
    conditions: Condition[],
    rowsOf: (product: number) => number,
  ): Path[] {
    const outer = left.node;
    const local = conditions.filter((c) => c.mask === source.bit);
    const cross = conditions.filter((c) => c.mask !== source.bit);
    const rows = Math.max(rowsOf(outer.rows * this.sourceRows(source)), 0);
    const out: Path[] = [];
    const add = (node: PlanNode) => {
      this.considered++;
      out.push({ node, ordered: left.ordered });
    };

    const plain = this.access(source, local, 1, []);
    const inner = plain.reduce((a, b) => (b.node.cost.total < a.node.cost.total ? b : a)).node;

    // Keep the inner rows in memory and compare every pair.
    add({
      k: 'loop',
      id: 0,
      type,
      left: outer,
      right: inner,
      on: cross.map((c) => c.expr),
      params: [],
      out: [...outer.out, ...inner.out],
      rows,
      cost: {
        startup: outer.cost.startup + inner.cost.total,
        total:
          outer.cost.total +
          inner.cost.total +
          outer.rows * inner.rows * CPU.condition * (1 + this.conditionCost(cross)) +
          rows * CPU.row,
      },
    });

    // Look up the matching inner rows anew for every outer row.
    if (source.relation.table) {
      const outerIds = new Set(outer.out);
      for (const { node } of this.access(source, conditions, Math.max(outer.rows, 1), [])) {
        const scan = node as ScanNode;
        const seeks = [...scan.equal, scan.lower?.expr, scan.upper?.expr];
        if (!seeks.some((e) => e && [...columnsOf(e)].some((id) => outerIds.has(id)))) continue;
        const reads = new Set(expressions(scan).flatMap((e) => [...columnsOf(e)]));
        add({
          k: 'loop',
          id: 0,
          type,
          left: outer,
          right: scan,
          on: [],
          params: outer.out.filter((id) => reads.has(id)),
          out: [...outer.out, ...scan.out],
          rows,
          cost: {
            startup: outer.cost.startup + scan.cost.startup,
            total: outer.cost.total + outer.rows * scan.cost.total + rows * CPU.row,
          },
        });
      }
    }

    // Load the inner rows into a hash table and probe it once per outer row.
    if (this.input.settings.hashJoin) {
      const leftKeys: Expr[] = [];
      const rightKeys: Expr[] = [];
      const on: Expr[] = [];
      for (const { expr } of cross) {
        const sides = equiJoin(expr, source.ids);
        if (sides) {
          leftKeys.push(sides.outer);
          rightKeys.push(sides.inner);
        } else {
          on.push(expr);
        }
      }
      if (leftKeys.length > 0) {
        const build = inner.cost.total + inner.rows * CPU.build;
        add({
          k: 'hash',
          id: 0,
          type,
          left: outer,
          right: inner,
          leftKeys,
          rightKeys,
          on,
          out: [...outer.out, ...inner.out],
          rows,
          cost: {
            startup: outer.cost.startup + build,
            total: outer.cost.total + build + outer.rows * CPU.row + rows * CPU.row,
          },
        });
      }
    }
    return out;
  }

  // -------------------------------------------------------------- access paths

  /**
   * Every way to read one relation under some conditions. Conditions may mention columns
   * of other relations, in which case the result is only good inside a nested loop.
   *
   * @param loops how often the scan will be repeated. Repeats find pages already cached.
   */
  private access(s: Source, conditions: Condition[], loops: number, order: SortKey[]): Path[] {
    const where = conditions.map((c) => c.expr);
    const { table } = s.relation;
    if (!table) {
      this.considered++;
      const node = s.subplan!;
      return [{ node: where.length > 0 ? this.filter(node, where) : node, ordered: false }];
    }

    const columns = s.relation.columns.filter((c) => this.input.used.has(c.id));
    const isRowid = (i: number) => i === -1 || i === table.rowidColumn;
    const total = this.est.tableRows(table);
    const rows = total * this.sel(conditions);
    const heap = table.tree.estimate();
    const pool = this.input.poolSize;
    const sargs = this.sargable(s, where);
    const out: Path[] = [];

    const add = (
      index: IndexInfo | null,
      keyColumns: number[],
      covering: boolean,
      allowFull: boolean,
    ) => {
      const equal: Expr[] = [];
      const used = new Set<Expr>();
      let lower: Bound | null = null;
      let upper: Bound | null = null;
      for (const c of keyColumns) {
        const sarg = sargs.get(isRowid(c) ? -1 : c);
        if (sarg?.equal) {
          equal.push(sarg.equal.expr);
          used.add(sarg.equal.from);
          continue;
        }
        if (sarg?.lower) {
          lower = { expr: sarg.lower.expr, inclusive: sarg.lower.inclusive };
          used.add(sarg.lower.from);
        }
        if (sarg?.upper) {
          upper = { expr: sarg.upper.expr, inclusive: sarg.upper.inclusive };
          used.add(sarg.upper.from);
        }
        break; // a range on one column scrambles the order of the next
      }
      const direction = this.scanDirection(s, order, keyColumns, equal.length);
      const seeks = used.size > 0;
      if (!seeks && !allowFull && direction === null) return;
      this.considered++;

      const keyCondition = where.filter((e) => used.has(e));
      const filter = this.cheapestFirst(where.filter((e) => !used.has(e)));
      const unique =
        equal.length === keyColumns.length && (index === null || index.unique) ? 1 : Infinity;
      const matched = Math.min(
        total * keyCondition.reduce((n, e) => n * this.est.selectivity(e), 1),
        unique,
      );
      const fraction = matched / total;

      // Pages for `loops` repetitions: walk down, read a run of leaves, fetch each row.
      const tree = index ? index.tree.estimate() : heap;
      const run = Math.max(tree.leaves * fraction, 1);
      let pages =
        loops === 1
          ? tree.height - 1 + run
          : tree.height - 1 + pagesFetched(loops, tree.leaves, pool) + loops * (run - 1);
      if (index && !covering) {
        pages += heap.height - 1 + pagesFetched(loops * matched, heap.leaves, pool);
      }
      const visits = tree.height + (index && !covering ? matched * heap.height : 0);
      const perRow = CPU.row + CPU.condition * (keyCondition.length + this.conditionCost(filter));
      const node: ScanNode = {
        k: 'scan',
        id: 0,
        table,
        alias: s.relation.alias,
        columns: columns.map((c) => c.index),
        access: index === null ? 'table' : covering ? 'covering' : 'index',
        index,
        equal,
        lower,
        upper,
        keyCondition,
        filter,
        reverse: direction === 'reverse',
        out: columns.map((c) => c.id),
        rows: Math.min(rows, unique),
        cost: {
          startup: tree.height - 1,
          total: pages / loops + visits * CPU.visit + matched * perRow,
        },
      };
      node.cost.startup = Math.min(node.cost.startup, node.cost.total);
      out.push({ node, ordered: direction !== null });
    };

    if (!this.input.settings.indexes) {
      sargs.clear();
      add(null, [-1], false, true);
      return out;
    }
    add(null, [-1], false, true);
    for (const index of table.indexes) {
      const covering = columns.every((c) => isRowid(c.index) || index.columns.includes(c.index));
      add(index, index.columns, covering, covering);
    }
    return out;
  }

  /** Finds conditions of the form `column op value` that a key range can enforce. */
  private sargable(s: Source, where: Expr[]): Map<number, Sargs> {
    const out = new Map<number, Sargs>();
    const position = (e: Expr): number | null => {
      if (e.k !== 'col') return null;
      const c = s.relation.columns.find((x) => x.id === e.id);
      if (!c) return null;
      return c.index === s.relation.table!.rowidColumn ? -1 : c.index;
    };
    for (const from of where) {
      if (from.k !== 'bin' || !(from.op in FLIP)) continue;
      const sides: [Expr, string, Expr][] = [
        [from.l, from.op, from.r],
        [from.r, FLIP[from.op], from.l],
      ];
      for (const [column, op, expr] of sides) {
        const at = position(column);
        if (at === null || [...columnsOf(expr)].some((id) => s.ids.has(id))) continue;
        let sarg = out.get(at);
        if (!sarg) {
          sarg = {};
          out.set(at, sarg);
        }
        const inclusive = op.endsWith('=');
        if (op === '=') sarg.equal ??= { expr, from };
        else if (op[0] === '>') sarg.lower ??= { expr, inclusive, from };
        else sarg.upper ??= { expr, inclusive, from };
        break;
      }
    }
    return out;
  }

  /** Which way to walk a key so that rows come out in the requested order, if any way does. */
  private scanDirection(
    s: Source,
    order: SortKey[],
    keyColumns: number[],
    pinned: number,
  ): 'forward' | 'reverse' | null {
    if (order.length === 0) return null;
    // Every index key ends with the rowid. Columns pinned by `=` are constant, so skip them.
    const key = [...keyColumns.filter((c) => c !== -1), -1];
    let at = pinned;
    for (const { expr, desc } of order) {
      if (desc !== order[0].desc || expr.k !== 'col') return null;
      const column = s.relation.columns.find((c) => c.id === expr.id);
      if (!column) return null;
      const index = column.index === s.relation.table!.rowidColumn ? -1 : column.index;
      if (key.slice(0, pinned).includes(index)) continue;
      if (key[at] !== index) return null; // also when the key has run out
      at++;
    }
    return order[0].desc ? 'reverse' : 'forward';
  }

  // -------------------------------------------------------------- everything above the joins

  /** Relative CPU cost of some conditions. A correlated subquery runs for every row. */
  private conditionCost(conditions: readonly (Expr | Condition)[]): number {
    let n = 0;
    const visit = (e: Expr): void => {
      some(e, (x) => {
        if (x.k === 'sub' && x.select.free.size > 0) {
          const { cost } = x.plan!;
          n +=
            (x.mode === 'in' ? cost.total : partialCost(x.plan!, 1 / x.plan!.rows)) / CPU.condition;
        }
        return false;
      });
      n++;
    };
    for (const c of conditions) visit('mask' in c ? c.expr : c);
    return n;
  }

  private cheapestFirst(where: Expr[]): Expr[] {
    return [...where].sort((a, b) => this.conditionCost([a]) - this.conditionCost([b]));
  }

  private filter(input: PlanNode, where: Expr[], once = false): PlanNode {
    const kept = where.reduce((n, e) => n * this.est.selectivity(e), 1);
    return {
      k: 'filter',
      id: 0,
      input,
      where: this.cheapestFirst(where),
      once,
      out: input.out,
      rows: input.rows * kept,
      cost: addCost(
        input.cost,
        (once ? 1 : input.rows) * CPU.condition * this.conditionCost(where),
      ),
    };
  }

  private aggregate(input: PlanNode, group: NonNullable<BoundSelect['group']>): PlanNode {
    const groups = group.keys.reduce((n, k) => n * this.est.distinct(k.expr), 1);
    const rows = Math.max(Math.min(groups, input.rows), 1);
    const work = input.rows * CPU.condition * (2 + group.aggregates.length);
    const total = input.cost.total + work + rows * CPU.row;
    return {
      k: 'aggregate',
      id: 0,
      input,
      keys: group.keys.map((k) => k.expr),
      aggregates: group.aggregates.map((a) => a.expr),
      out: [...group.keys.map((k) => k.id), ...group.aggregates.map((a) => a.id)],
      rows,
      cost: { startup: total - rows * CPU.row, total },
    };
  }

  private distinct(input: PlanNode, block: BoundSelect): PlanNode {
    const values = block.items.reduce((n, i) => n * this.est.distinct(i.expr), 1);
    return {
      k: 'distinct',
      id: 0,
      input,
      out: input.out,
      rows: Math.min(values, input.rows),
      cost: addCost(input.cost, input.rows * CPU.row),
    };
  }

  private sort(
    input: PlanNode,
    keys: SortKey[],
    limit: Expr | null,
    offset: Expr | null,
    wanted: number | null = limit?.k === 'lit' ? Number(limit.value) : null,
  ): PlanNode {
    const rows = Math.min(input.rows, wanted ?? Infinity);
    const compares = input.rows * Math.log2(Math.max(rows, 2));
    const startup = input.cost.total + compares * CPU.compare;
    return {
      k: 'sort',
      id: 0,
      input,
      keys,
      limit,
      offset,
      out: input.out,
      rows,
      cost: { startup, total: startup + rows * CPU.row },
    };
  }
}

// ---------------------------------------------------------------- helpers

const addCost = (c: Cost, extra: number): Cost => ({ startup: c.startup, total: c.total + extra });

/** Cost of reading only the first part of a node's rows. */
function partialCost(node: PlanNode, fraction: number): number {
  const { startup, total } = node.cost;
  return startup + (total - startup) * Math.min(fraction, 1);
}

/**
 * Drops sort keys after the rowid, which has already decided every tie. Only valid for a
 * single table: a join can repeat a row, and then the later keys order the repeats.
 */
function withoutSettledKeys(order: SortKey[], { relation }: Source): SortKey[] {
  const rowid = relation.columns.find(
    (c) => relation.table && (c.index === -1 || c.index === relation.table.rowidColumn),
  );
  const at = order.findIndex(({ expr }) => expr.k === 'col' && expr.id === rowid?.id);
  return at < 0 ? order : order.slice(0, at + 1);
}

function narrow(round: Map<number, Path[]>): Map<number, Path[]> {
  const cheapest = (paths: Path[]) => Math.min(...paths.map((p) => p.node.cost.total));
  const ranked = [...round].sort((a, b) => cheapest(a[1]) - cheapest(b[1]));
  return new Map(ranked.slice(0, BEAM));
}

/** Recognises `outer = inner`, where each side reads only its own relations. */
function equiJoin(e: Expr, innerIds: Set<number>): { outer: Expr; inner: Expr } | null {
  if (e.k !== 'bin' || e.op !== '=') return null;
  const side = (x: Expr) => {
    const ids = [...columnsOf(x)];
    if (ids.length === 0) return 'none';
    if (ids.every((id) => innerIds.has(id))) return 'inner';
    return ids.some((id) => innerIds.has(id)) ? 'both' : 'outer';
  };
  const l = side(e.l);
  const r = side(e.r);
  if (l === 'outer' && r === 'inner') return { outer: e.l, inner: e.r };
  if (l === 'inner' && r === 'outer') return { outer: e.r, inner: e.l };
  return null;
}

/**
 * Turns LEFT joins into inner joins when a later condition throws away every row the
 * outer join would have added. Inner joins can be reordered; outer joins cannot.
 */
function simplifyOuterJoins(
  steps: { type: 'inner' | 'left'; source: Source; on: Condition[] }[],
  pool: Condition[],
): void {
  // Repeat, because a converted ON condition can in turn rule out NULLs further left.
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of steps) {
      if (s.type !== 'left' || !pool.some((c) => rejectsNulls(c.expr, s.source.ids))) continue;
      s.type = 'inner';
      pool.push(...s.on);
      changed = true;
    }
  }
}

/** Functions whose result can be non-NULL even though an argument is NULL. */
const LENIENT = new Set(['COALESCE', 'IFNULL', 'NULLIF', 'TYPEOF']);

/** True if the expression is certainly NULL whenever all the given columns are. */
function alwaysNull(e: Expr, ids: Set<number>): boolean {
  switch (e.k) {
    case 'lit':
      return e.value === null;
    case 'col':
      return ids.has(e.id);
    case 'neg':
    case 'not':
    case 'cast':
    case 'in':
      return alwaysNull(e.arg, ids);
    case 'bin':
      if (e.op === 'IS' || e.op === 'IS NOT') return false;
      return alwaysNull(e.l, ids) || alwaysNull(e.r, ids);
    case 'like':
      return alwaysNull(e.arg, ids) || alwaysNull(e.pattern, ids);
    case 'and':
    case 'or':
      return alwaysNull(e.l, ids) && alwaysNull(e.r, ids);
    case 'func':
      return !LENIENT.has(e.name) && e.args.some((a) => alwaysNull(a, ids));
    default:
      return false;
  }
}

/** True if the condition cannot hold when all the given columns are NULL. */
function rejectsNulls(e: Expr, ids: Set<number>): boolean {
  if (alwaysNull(e, ids)) return true;
  if (e.k === 'and') return rejectsNulls(e.l, ids) || rejectsNulls(e.r, ids);
  if (e.k === 'or') return rejectsNulls(e.l, ids) && rejectsNulls(e.r, ids);
  if (e.k === 'bin' && e.op === 'IS NOT' && e.r.k === 'lit' && e.r.value === null) {
    return alwaysNull(e.l, ids);
  }
  return false;
}

/** Subqueries a node evaluates in its own expressions. */
export function subqueries(node: PlanNode): SubqueryExpr[] {
  const seen = new Map<PlanNode, SubqueryExpr>();
  for (const e of expressions(node)) {
    some(e, (x) => {
      if (x.k === 'sub' && x.plan && !seen.has(x.plan)) seen.set(x.plan, x);
      return false;
    });
  }
  return [...seen.values()];
}

/** All nodes of a plan, subqueries included, depth first. */
export function allNodes(root: PlanNode): PlanNode[] {
  const out: PlanNode[] = [];
  const visit = (n: PlanNode) => {
    if (out.includes(n)) return;
    out.push(n);
    for (const c of inputs(n)) visit(c);
    for (const s of subqueries(n)) visit(s.plan!);
  };
  visit(root);
  return out;
}
