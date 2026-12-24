import type { AggregateName } from '../exec/functions.ts';
import type { BinaryOp } from '../sql/ast.ts';
import { type ColumnType, formatReal, type Value } from '../value.ts';
import type { BoundSelect } from './bind.ts';
import type { PlanNode } from './nodes.ts';

/**
 * A bound expression: every name has become a column id that is unique in the statement.
 * Ids, unlike row positions, stay valid however the optimizer rearranges the plan.
 */
export type Expr =
  | { k: 'lit'; value: Value }
  | { k: 'param'; index: number }
  | { k: 'col'; id: number; name: string; type: ColumnType | null }
  | { k: 'neg' | 'not'; arg: Expr }
  | { k: 'bin'; op: BinaryOp; l: Expr; r: Expr }
  | { k: 'and' | 'or'; l: Expr; r: Expr }
  | { k: 'in'; arg: Expr; list: Expr[]; negated: boolean }
  | { k: 'like'; arg: Expr; pattern: Expr; negated: boolean }
  | { k: 'case'; whens: [Expr, Expr][]; otherwise: Expr }
  | { k: 'cast'; arg: Expr; to: ColumnType }
  | { k: 'func'; name: string; args: Expr[] }
  | { k: 'agg'; fn: AggregateName; arg: Expr | null; distinct: boolean }
  | SubqueryExpr;

export interface SubqueryExpr {
  k: 'sub';
  mode: 'scalar' | 'exists' | 'in';
  /** The left side of IN. */
  arg: Expr | null;
  negated: boolean;
  select: BoundSelect;
  /** Filled in by the optimizer. */
  plan: PlanNode | null;
}

export const isTrue = (e: Expr): boolean => e.k === 'lit' && e.value === 1n;

export function children(e: Expr): Expr[] {
  switch (e.k) {
    case 'neg':
    case 'not':
    case 'cast':
      return [e.arg];
    case 'bin':
    case 'and':
    case 'or':
      return [e.l, e.r];
    case 'in':
      return [e.arg, ...e.list];
    case 'like':
      return [e.arg, e.pattern];
    case 'case':
      return [...e.whens.flat(), e.otherwise];
    case 'func':
      return e.args;
    case 'agg':
    case 'sub':
      return e.arg ? [e.arg] : [];
    default:
      return [];
  }
}

/** Rebuilds an expression with each direct child replaced. */
export function mapChildren(e: Expr, f: (e: Expr) => Expr): Expr {
  switch (e.k) {
    case 'neg':
    case 'not':
    case 'cast':
      return { ...e, arg: f(e.arg) };
    case 'bin':
    case 'and':
    case 'or':
      return { ...e, l: f(e.l), r: f(e.r) };
    case 'in':
      return { ...e, arg: f(e.arg), list: e.list.map(f) };
    case 'like':
      return { ...e, arg: f(e.arg), pattern: f(e.pattern) };
    case 'case':
      return {
        ...e,
        whens: e.whens.map(([w, t]) => [f(w), f(t)] as [Expr, Expr]),
        otherwise: f(e.otherwise),
      };
    case 'func':
      return { ...e, args: e.args.map(f) };
    case 'agg':
    case 'sub':
      return { ...e, arg: e.arg && f(e.arg) };
    default:
      return e;
  }
}

/** Column ids an expression reads, including those its subqueries take from outside. */
export function columnsOf(e: Expr, out = new Set<number>()): Set<number> {
  if (e.k === 'col') out.add(e.id);
  if (e.k === 'sub') for (const id of e.select.free) out.add(id);
  for (const c of children(e)) columnsOf(c, out);
  return out;
}

export function some(e: Expr, test: (e: Expr) => boolean): boolean {
  return test(e) || children(e).some((c) => some(c, test));
}

/** Splits `a AND b AND c` into its parts, each of which can be applied separately. */
export function conjuncts(e: Expr | null): Expr[] {
  if (!e || isTrue(e)) return [];
  return e.k === 'and' ? [...conjuncts(e.l), ...conjuncts(e.r)] : [e];
}

const literal = (v: Value): string =>
  v === null
    ? 'NULL'
    : typeof v === 'string'
      ? `'${v.replaceAll("'", "''")}'`
      : typeof v === 'number'
        ? formatReal(v)
        : String(v);

/** Renders an expression as SQL. Also serves as its identity when matching GROUP BY. */
export function show(e: Expr, col: (e: Expr & { k: 'col' }) => string = (c) => c.name): string {
  const s = (x: Expr) => show(x, col);
  const p = (x: Expr) =>
    x.k === 'bin' || x.k === 'and' || x.k === 'or' || x.k === 'not' ? `(${s(x)})` : s(x);
  const not = (negated: boolean) => (negated ? 'NOT ' : '');
  switch (e.k) {
    case 'lit':
      return literal(e.value);
    case 'param':
      return `?${e.index + 1}`;
    case 'col':
      return col(e);
    case 'neg':
      return `-${p(e.arg)}`;
    case 'not':
      return `NOT ${p(e.arg)}`;
    case 'bin':
      return `${p(e.l)} ${e.op} ${p(e.r)}`;
    case 'and':
      return `${e.l.k === 'or' ? p(e.l) : s(e.l)} AND ${e.r.k === 'or' ? p(e.r) : s(e.r)}`;
    case 'or':
      return `${s(e.l)} OR ${s(e.r)}`;
    case 'in':
      return `${p(e.arg)} ${not(e.negated)}IN (${e.list.map(s).join(', ')})`;
    case 'like':
      return `${p(e.arg)} ${not(e.negated)}LIKE ${p(e.pattern)}`;
    case 'case':
      return `CASE ${e.whens.map(([w, t]) => `WHEN ${s(w)} THEN ${s(t)} `).join('')}ELSE ${s(e.otherwise)} END`;
    case 'cast':
      return `CAST(${s(e.arg)} AS ${e.to})`;
    case 'func':
      return `${e.name}(${e.args.map(s).join(', ')})`;
    case 'agg':
      return `${e.fn}(${e.distinct ? 'DISTINCT ' : ''}${e.arg ? s(e.arg) : '*'})`;
    case 'sub':
      if (e.mode === 'exists') return `${not(e.negated)}EXISTS (subquery ${e.select.label})`;
      if (e.mode === 'scalar') return `(subquery ${e.select.label})`;
      return `${p(e.arg!)} ${not(e.negated)}IN (subquery ${e.select.label})`;
  }
}

/** A string that is equal exactly when two expressions are the same. */
export const identity = (e: Expr): string => show(e, (c) => `#${c.id}`);
