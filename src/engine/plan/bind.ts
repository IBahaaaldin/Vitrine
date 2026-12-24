import type { Catalog, TableInfo } from '../catalog.ts';
import { SqlError } from '../errors.ts';
import { type AggregateName, aggregateNames, scalarFunctions } from '../exec/functions.ts';
import type { AstExpr, SelectStmt, TableRef } from '../sql/ast.ts';
import type { ColumnType } from '../value.ts';
import { type Expr, identity, mapChildren, show, some } from './expr.ts';

export interface BoundColumn {
  id: number;
  name: string;
  /** The relation's name in this query, for display. */
  relation: string;
  type: ColumnType | null;
  /** Position in the table, or -1 for a rowid that no declared column stands for. */
  index: number;
}

/** One entry of a FROM clause: a stored table, or a subquery. */
export interface Relation {
  alias: string;
  table: TableInfo | null;
  select: BoundSelect | null;
  columns: BoundColumn[];
}

export interface BoundJoin {
  type: 'inner' | 'left';
  relation: Relation;
  on: Expr | null;
}

export interface BoundSelect {
  /** Names the subquery in plans: $1, $2, ... */
  label: string;
  joins: BoundJoin[];
  where: Expr | null;
  /** Set when the query aggregates, even without GROUP BY. */
  group: {
    keys: { expr: Expr; id: number }[];
    aggregates: { expr: Expr & { k: 'agg' }; id: number }[];
  } | null;
  having: Expr | null;
  items: { expr: Expr; name: string; id: number }[];
  distinct: boolean;
  orderBy: { expr: Expr; desc: boolean }[];
  limit: Expr | null;
  offset: Expr | null;
  /** Columns of enclosing queries that this one reads. Non-empty means correlated. */
  free: Set<number>;
}

interface Scope {
  parent: Scope | null;
  relations: Relation[];
  free: Set<number>;
  ctes: Map<string, SelectStmt>;
}

/** Statement-wide facts gathered while binding. */
export interface BindContext {
  catalog: Catalog;
  /** Every column id some expression reads. Scans produce only these. */
  used: Set<number>;
  nextId: number;
  nextLabel: number;
}

export const bindContext = (catalog: Catalog): BindContext => ({
  catalog,
  used: new Set(),
  nextId: 0,
  nextLabel: 1,
});

export function bindSelect(cx: BindContext, stmt: SelectStmt): BoundSelect {
  return new Binder(cx).select(stmt, null, new Map());
}

/** Binds an expression that can see no columns, such as a VALUES entry or a default. */
export function bindConstant(cx: BindContext, e: AstExpr): Expr {
  const b = new Binder(cx);
  const out = b.expr(e, { parent: null, relations: [], free: new Set(), ctes: new Map() });
  if (some(out, (x) => x.k === 'agg')) throw new SqlError('aggregates are not allowed here');
  return out;
}

/** Static type of an expression, or null when it depends on the data. */
export function exprType(e: Expr): ColumnType | null {
  switch (e.k) {
    case 'lit':
      if (e.value === null) return null;
      return typeof e.value === 'bigint'
        ? 'INTEGER'
        : typeof e.value === 'number'
          ? 'REAL'
          : 'TEXT';
    case 'col':
      return e.type;
    case 'neg':
      return exprType(e.arg);
    case 'bin': {
      if (e.op === '||') return 'TEXT';
      if (!'+-*/%'.includes(e.op)) return 'INTEGER';
      const l = exprType(e.l);
      const r = exprType(e.r);
      if (l === 'REAL' || r === 'REAL') return 'REAL';
      return l === 'INTEGER' && r === 'INTEGER' ? 'INTEGER' : null;
    }
    case 'case': {
      const types = [...e.whens.map(([, t]) => t), e.otherwise]
        .filter((x) => !(x.k === 'lit' && x.value === null))
        .map(exprType);
      return types.length > 0 && types.every((t) => t === types[0]) ? types[0] : null;
    }
    case 'cast':
      return e.to;
    case 'func':
      return scalarFunctions[e.name].type(e.args.map(exprType));
    case 'agg':
      if (e.fn === 'COUNT') return 'INTEGER';
      if (e.fn === 'AVG' || e.fn === 'TOTAL') return 'REAL';
      return e.arg && exprType(e.arg);
    case 'sub':
      return e.mode === 'scalar' ? exprType(e.select.items[0].expr) : 'INTEGER';
    case 'param':
      return null;
    default:
      return 'INTEGER';
  }
}

/** Stands in for the name of a subquery in FROM that was given none. */
const ANONYMOUS = '(subquery)';

class Binder {
  private readonly cx: BindContext;

  constructor(cx: BindContext) {
    this.cx = cx;
  }

  // -------------------------------------------------------------- FROM

  private relation(ref: TableRef, scope: Scope): Relation {
    const { source } = ref;
    if (source.k === 'table') {
      const cte = scope.ctes.get(source.name.toLowerCase());
      if (cte) {
        // A CTE cannot see itself, so a reference to its own name means the real table.
        const visible = new Map(scope.ctes);
        visible.delete(source.name.toLowerCase());
        return this.derived(ref.alias ?? source.name, cte, { ...scope, ctes: visible });
      }
      const table = this.cx.catalog.table(source.name, ref.pos);
      const relation = ref.alias ?? table.name;
      const columns: BoundColumn[] = table.columns.map((c, index) => ({
        id: this.cx.nextId++,
        name: c.name,
        relation,
        type: c.type,
        index,
      }));
      if (table.rowidColumn < 0) {
        columns.push({ id: this.cx.nextId++, name: 'rowid', relation, type: 'INTEGER', index: -1 });
      }
      return { alias: relation, table, select: null, columns };
    }
    return this.derived(ref.alias ?? ANONYMOUS, source.select, scope);
  }

  private derived(alias: string, stmt: SelectStmt, scope: Scope): Relation {
    // No parent scope: a subquery in FROM cannot see its neighbours (that would be LATERAL).
    const select = this.select(stmt, null, scope.ctes);
    const columns = select.items.map((item, index) => ({
      id: item.id,
      name: item.name,
      relation: alias,
      type: exprType(item.expr),
      index,
    }));
    return { alias, table: null, select, columns };
  }

  // -------------------------------------------------------------- SELECT

  select(stmt: SelectStmt, parent: Scope | null, outer: Map<string, SelectStmt>): BoundSelect {
    const label = `$${this.cx.nextLabel++}`;
    const ctes = new Map(outer);
    for (const c of stmt.with) ctes.set(c.name.toLowerCase(), c.select);
    const scope: Scope = { parent, relations: [], free: new Set(), ctes };

    const joins: BoundJoin[] = [];
    const refs = stmt.from
      ? [{ type: 'inner' as const, table: stmt.from, on: null }, ...stmt.joins]
      : [];
    for (const j of refs) {
      const relation = this.relation(j.table, scope);
      const clash = scope.relations.some(
        (r) => r.alias.toLowerCase() === relation.alias.toLowerCase(),
      );
      if (clash && relation.alias !== ANONYMOUS) {
        throw new SqlError(`table name "${relation.alias}" is used twice`, j.table.pos);
      }
      scope.relations.push(relation);
      // Bound here, so that ON sees the tables up to this one and no further.
      joins.push({ type: j.type, relation, on: j.on && this.condition(j.on, scope, 'ON') });
    }

    const where = stmt.where && this.condition(stmt.where, scope, 'WHERE');

    const items: { expr: Expr; name: string; alias: boolean }[] = [];
    for (const item of stmt.items) {
      if (item.k === 'expr') {
        const expr = this.expr(item.expr, scope);
        const name = item.alias ?? (item.expr.k === 'name' ? item.expr.name : item.text);
        items.push({ expr, name, alias: item.alias !== null });
        continue;
      }
      const from = scope.relations.filter(
        (r) => item.table === null || r.alias.toLowerCase() === item.table.toLowerCase(),
      );
      if (from.length === 0) {
        throw new SqlError(
          item.table ? `no such table: ${item.table}` : 'no tables specified',
          item.pos,
        );
      }
      for (const r of from) {
        for (const c of r.columns) {
          if (c.index < 0) continue;
          items.push({ expr: this.use(c), name: c.name, alias: false });
        }
      }
    }

    const byAlias = (e: AstExpr): Expr | null => {
      if (e.k !== 'name' || e.table !== null) return null;
      const hit = items.find((i) => i.alias && i.name.toLowerCase() === e.name.toLowerCase());
      return hit?.expr ?? null;
    };
    const byOrdinal = (e: AstExpr, clause: string): Expr | null => {
      if (e.k !== 'lit' || typeof e.value !== 'bigint') return null;
      const item = items[Number(e.value) - 1];
      if (!item) throw new SqlError(`${clause} position ${e.value} is not in the select list`);
      return item.expr;
    };

    const keys = stmt.groupBy.map((e) => {
      const ordinal = byOrdinal(e, 'GROUP BY');
      if (ordinal) return ordinal;
      // A real column wins over an alias of the same name here, unlike in ORDER BY.
      const alias = byAlias(e);
      if (alias && e.k === 'name' && !this.find(null, e.name, scope, e.pos)) return alias;
      return this.expr(e, scope);
    });
    for (const key of keys) {
      if (some(key, (x) => x.k === 'agg'))
        throw new SqlError('aggregates are not allowed in GROUP BY');
    }
    let having = stmt.having && this.expr(stmt.having, scope);
    let orderBy = stmt.orderBy.map(({ expr, desc }) => ({
      expr: byOrdinal(expr, 'ORDER BY') ?? byAlias(expr) ?? this.expr(expr, scope),
      desc,
    }));

    const isAgg = (e: Expr) => some(e, (x) => x.k === 'agg');
    const grouped =
      keys.length > 0 ||
      having !== null ||
      items.some((i) => isAgg(i.expr)) ||
      orderBy.some((o) => isAgg(o.expr));

    let group: BoundSelect['group'] = null;
    if (grouped) {
      group = {
        // A plain column keeps its id, so correlated subqueries can go on referring to it.
        keys: keys.map((expr) => ({ expr, id: expr.k === 'col' ? expr.id : this.cx.nextId++ })),
        aggregates: [],
      };
      const g = group;
      const own = new Set(scope.relations.flatMap((r) => r.columns.map((c) => c.id)));
      for (const i of items) i.expr = this.overGroups(i.expr, g, own);
      having = having && this.overGroups(having, g, own);
      orderBy = orderBy.map((o) => ({ ...o, expr: this.overGroups(o.expr, g, own) }));
    }

    const boundItems = items.map((i) => ({
      expr: i.expr,
      name: i.name,
      id: this.cx.nextId++,
    }));
    if (stmt.distinct) {
      // Duplicates are gone by the time rows are sorted, so only output columns still exist.
      orderBy = orderBy.map(({ expr, desc }) => {
        const item = boundItems.find((i) => identity(i.expr) === identity(expr));
        if (!item) {
          throw new SqlError(
            'with SELECT DISTINCT, ORDER BY must use expressions from the select list',
          );
        }
        const type = exprType(item.expr);
        return { expr: { k: 'col', id: item.id, name: item.name, type } as Expr, desc };
      });
    }
    const constant = (e: AstExpr | null, clause: string) => {
      if (!e) return null;
      const out = this.expr(e, { ...scope, relations: [], parent: null });
      if (isAgg(out)) throw new SqlError(`aggregates are not allowed in ${clause}`);
      return out;
    };
    return {
      label,
      joins,
      where,
      group,
      having,
      items: boundItems,
      distinct: stmt.distinct,
      orderBy,
      limit: constant(stmt.limit, 'LIMIT'),
      offset: constant(stmt.offset, 'OFFSET'),
      free: scope.free,
    };
  }

  /** Rewrites an expression to read the output of the grouping step instead of its input. */
  private overGroups(e: Expr, group: NonNullable<BoundSelect['group']>, own: Set<number>): Expr {
    const id = identity(e);
    const key = group.keys.find((k) => identity(k.expr) === id);
    if (key) return { k: 'col', id: key.id, name: show(e), type: exprType(e) };
    if (e.k === 'agg') {
      let slot = group.aggregates.find((a) => identity(a.expr) === id);
      if (!slot) {
        slot = { expr: e, id: this.cx.nextId++ };
        group.aggregates.push(slot);
      }
      return { k: 'col', id: slot.id, name: show(e), type: exprType(e) };
    }
    const reads = e.k === 'col' ? [e.id] : e.k === 'sub' ? [...e.select.free] : [];
    for (const read of reads) {
      if (own.has(read) && !group.keys.some((k) => k.id === read)) {
        const what = e.k === 'col' ? `column ${e.name}` : 'a column used by a subquery';
        throw new SqlError(`${what} must appear in GROUP BY or inside an aggregate`);
      }
    }
    return mapChildren(e, (c) => this.overGroups(c, group, own));
  }

  // -------------------------------------------------------------- names

  private use(c: BoundColumn): Expr {
    this.cx.used.add(c.id);
    const name = c.relation === ANONYMOUS ? c.name : `${c.relation}.${c.name}`;
    return { k: 'col', id: c.id, name, type: c.type };
  }

  private find(
    table: string | null,
    name: string,
    scope: Scope,
    pos: number,
  ): BoundColumn | undefined {
    const lower = name.toLowerCase();
    const hits: BoundColumn[] = [];
    for (const r of scope.relations) {
      if (table !== null && r.alias.toLowerCase() !== table.toLowerCase()) continue;
      const hit =
        r.columns.find((c) => c.name.toLowerCase() === lower) ??
        // `rowid` also names an INTEGER PRIMARY KEY, whatever it was declared as.
        (lower === 'rowid' && r.table ? r.columns[r.table.rowidColumn] : undefined);
      if (hit) hits.push(hit);
    }
    if (hits.length > 1) throw new SqlError(`ambiguous column name: ${name}`, pos);
    return hits[0];
  }

  private resolve(table: string | null, name: string, scope: Scope, pos: number): Expr {
    const crossed: Scope[] = [];
    for (let s: Scope | null = scope; s; s = s.parent) {
      const hit = this.find(table, name, s, pos);
      if (hit) {
        for (const c of crossed) c.free.add(hit.id);
        return this.use(hit);
      }
      crossed.push(s);
    }
    throw new SqlError(`no such column: ${table ? `${table}.` : ''}${name}`, pos);
  }

  // -------------------------------------------------------------- expressions

  private condition(e: AstExpr, scope: Scope, clause: string): Expr {
    const out = this.expr(e, scope);
    if (some(out, (x) => x.k === 'agg')) {
      throw new SqlError(`aggregates are not allowed in ${clause} (use HAVING)`);
    }
    return out;
  }

  expr(e: AstExpr, scope: Scope): Expr {
    const bind = (x: AstExpr) => this.expr(x, scope);
    switch (e.k) {
      case 'lit':
      case 'param':
        return e;
      case 'name':
        return this.resolve(e.table, e.name, scope, e.pos);
      case 'neg':
        return { k: 'neg', arg: this.numeric(bind(e.arg), '-', e.pos) };
      case 'not':
        return { k: 'not', arg: bind(e.arg) };
      case 'and':
      case 'or':
        return { k: e.k, l: bind(e.l), r: bind(e.r) };
      case 'bin': {
        const l = bind(e.l);
        const r = bind(e.r);
        if (['+', '-', '*', '/', '%'].includes(e.op)) {
          this.numeric(l, e.op, e.pos);
          this.numeric(r, e.op, e.pos);
        }
        return { k: 'bin', op: e.op, l, r };
      }
      case 'between': {
        const arg = bind(e.arg);
        const range: Expr = {
          k: 'and',
          l: { k: 'bin', op: '>=', l: arg, r: bind(e.lo) },
          r: { k: 'bin', op: '<=', l: arg, r: bind(e.hi) },
        };
        return e.negated ? { k: 'not', arg: range } : range;
      }
      case 'in': {
        const arg = bind(e.arg);
        if (Array.isArray(e.list)) {
          return { k: 'in', arg, list: e.list.map(bind), negated: e.negated };
        }
        const select = this.subquery(e.list, scope, e.pos, true);
        return { k: 'sub', mode: 'in', arg, negated: e.negated, select, plan: null };
      }
      case 'like':
        return { k: 'like', arg: bind(e.arg), pattern: bind(e.pattern), negated: e.negated };
      case 'case': {
        const { operand } = e;
        const otherwise: Expr = e.otherwise ? bind(e.otherwise) : { k: 'lit', value: null };
        const whens = e.whens.map(([w, t]): [Expr, Expr] => [
          operand ? { k: 'bin', op: '=', l: bind(operand), r: bind(w) } : bind(w),
          bind(t),
        ]);
        return { k: 'case', whens, otherwise };
      }
      case 'cast':
        return { k: 'cast', arg: bind(e.arg), to: e.to };
      case 'exists': {
        const select = this.subquery(e.select, scope, 0, false);
        return { k: 'sub', mode: 'exists', arg: null, negated: false, select, plan: null };
      }
      case 'scalar': {
        const select = this.subquery(e.select, scope, e.pos, true);
        return { k: 'sub', mode: 'scalar', arg: null, negated: false, select, plan: null };
      }
      case 'call':
        return this.call(e, scope);
    }
  }

  private subquery(stmt: SelectStmt, scope: Scope, pos: number, scalar: boolean): BoundSelect {
    const select = this.select(stmt, scope, scope.ctes);
    if (scalar && select.items.length !== 1) {
      throw new SqlError(`subquery must return one column, not ${select.items.length}`, pos);
    }
    return select;
  }

  private call(e: AstExpr & { k: 'call' }, scope: Scope): Expr {
    const args = e.args.map((a) => this.expr(a, scope));
    if (aggregateNames.has(e.name)) {
      const fn = e.name as AggregateName;
      if (e.star ? fn !== 'COUNT' : args.length !== 1) {
        throw new SqlError(`${fn} takes one argument`, e.pos);
      }
      if (args.some((a) => some(a, (x) => x.k === 'agg'))) {
        throw new SqlError('aggregates cannot be nested', e.pos);
      }
      if (fn === 'SUM' || fn === 'AVG' || fn === 'TOTAL') this.numeric(args[0], fn, e.pos);
      return { k: 'agg', fn, arg: args[0] ?? null, distinct: e.distinct };
    }
    const fn = scalarFunctions[e.name];
    if (!fn) throw new SqlError(`no such function: ${e.name}`, e.pos);
    if (e.star || e.distinct || args.length < fn.args[0] || args.length > fn.args[1]) {
      throw new SqlError(`wrong arguments to function ${e.name}`, e.pos);
    }
    return { k: 'func', name: e.name, args };
  }

  /** Rejects arithmetic on text while there is still a position to point at. */
  private numeric(e: Expr, op: string, pos: number): Expr {
    if (exprType(e) === 'TEXT') throw new SqlError(`cannot apply ${op} to TEXT`, pos);
    return e;
  }
}
