import { SqlError } from '../errors.ts';
import type { Expr, SubqueryExpr } from '../plan/expr.ts';
import type { PlanNode } from '../plan/nodes.ts';
import {
  castValue,
  compareValues,
  fitsInt64,
  hashKey,
  INT64_MIN,
  type Row,
  toInt64,
  toText,
  truth,
  typeOf,
  type Value,
} from '../value.ts';
import { like, scalarFunctions } from './functions.ts';

/** State of one statement execution. */
export interface Context {
  params: readonly Value[];
  /**
   * Current values of outer columns, by column id. Nested loops and correlated subqueries
   * write here, and whatever runs beneath them reads.
   */
  outer: Value[];
  /** Results of subqueries that do not depend on the current row. */
  cache: Map<PlanNode, unknown>;
  /** How many more rows may be looked at before the query is given up as runaway. */
  budget: number;
}

/** Accounts for looking at one row, also if a condition then rejects it. */
export function spend(cx: Context): void {
  if (--cx.budget < 0) throw new SqlError('stopped: this query is too much work');
}

export type Next = () => Row | null;
export interface Operator {
  open(cx: Context): Next;
}

export type Fn = (row: Row, cx: Context) => Value;
export type Build = (plan: PlanNode) => Operator;

const bool = (b: boolean): Value => (b ? 1n : 0n);

/**
 * Turns an expression into a closure. Names were resolved by the binder, so here a column
 * becomes a fixed position in the input row, or a slot in `outer` if the row lacks it.
 */
export function compile(e: Expr, schema: readonly number[], build: Build): Fn {
  const c = (x: Expr) => compile(x, schema, build);
  switch (e.k) {
    case 'lit': {
      const { value } = e;
      return () => value;
    }
    case 'param': {
      const { index } = e;
      return (_, cx) => cx.params[index];
    }
    case 'col': {
      const { id } = e;
      const at = schema.indexOf(id);
      return at >= 0 ? (row) => row[at] : (_, cx) => cx.outer[id];
    }
    case 'neg': {
      const arg = c(e.arg);
      return (row, cx) => {
        const v = arg(row, cx);
        if (v === null) return null;
        if (typeof v === 'string') throw new SqlError('cannot apply - to TEXT');
        return v === INT64_MIN ? -Number(v) : -v;
      };
    }
    case 'not': {
      const arg = c(e.arg);
      return (row, cx) => {
        const v = truth(arg(row, cx));
        return v === null ? null : bool(!v);
      };
    }
    case 'and':
    case 'or': {
      const l = c(e.l);
      const r = c(e.r);
      const decisive = e.k === 'or';
      return (row, cx) => {
        const a = truth(l(row, cx));
        if (a === decisive) return bool(decisive);
        const b = truth(r(row, cx));
        if (b === decisive) return bool(decisive);
        return a === null || b === null ? null : bool(!decisive);
      };
    }
    case 'bin':
      return binary(e.op, c(e.l), c(e.r));
    case 'in': {
      const arg = c(e.arg);
      const { negated } = e;
      if (e.list.every((x) => x.k === 'lit')) {
        const values = e.list.map((x) => (x as Expr & { k: 'lit' }).value);
        const set = new Set(values.map(hashKey));
        return (row, cx) => member(arg(row, cx), set, set.has(null), negated);
      }
      const list = e.list.map(c);
      return (row, cx) => {
        const v = arg(row, cx);
        if (v === null) return null;
        let unknown = false;
        for (const f of list) {
          const x = f(row, cx);
          if (x === null) unknown = true;
          else if (compareValues(v, x) === 0) return bool(!negated);
        }
        return unknown ? null : bool(negated);
      };
    }
    case 'like': {
      const arg = c(e.arg);
      const pattern = c(e.pattern);
      const { negated } = e;
      return (row, cx) => {
        const v = arg(row, cx);
        const p = pattern(row, cx);
        return v === null || p === null ? null : bool(like(toText(v), toText(p)) !== negated);
      };
    }
    case 'case': {
      const whens = e.whens.map(([w, t]) => [c(w), c(t)] as const);
      const otherwise = c(e.otherwise);
      return (row, cx) => {
        for (const [when, then] of whens) if (truth(when(row, cx))) return then(row, cx);
        return otherwise(row, cx);
      };
    }
    case 'cast': {
      const arg = c(e.arg);
      const { to } = e;
      return (row, cx) => castValue(arg(row, cx), to);
    }
    case 'func': {
      const args = e.args.map(c);
      const { call } = scalarFunctions[e.name];
      return (row, cx) => call(args.map((f) => f(row, cx)));
    }
    case 'sub':
      return subquery(e, schema, build);
    case 'agg':
      throw new Error('aggregate outside a grouping step');
  }
}

/** Compiles conditions that must all hold. NULL counts as false, as in WHERE. */
export function compileAll(
  conditions: readonly Expr[],
  schema: readonly number[],
  build: Build,
): (row: Row, cx: Context) => boolean {
  const fns = conditions.map((e) => compile(e, schema, build));
  if (fns.length === 0) return () => true;
  if (fns.length === 1) return (row, cx) => truth(fns[0](row, cx)) === true;
  return (row, cx) => {
    for (const f of fns) if (!truth(f(row, cx))) return false;
    return true;
  };
}

export function evaluateConstant(e: Expr, params: readonly Value[] = []): Value {
  const fn = compile(e, [], () => {
    throw new SqlError('subqueries are not allowed here');
  });
  return fn([], { params, outer: [], cache: new Map(), budget: Infinity });
}

function binary(op: string, l: Fn, r: Fn): Fn {
  const comparison = (test: (order: number) => boolean): Fn => {
    return (row, cx) => {
      const a = l(row, cx);
      if (a === null) return null;
      const b = r(row, cx);
      return b === null ? null : bool(test(compareValues(a, b)));
    };
  };
  switch (op) {
    case '=':
      return comparison((o) => o === 0);
    case '<>':
      return comparison((o) => o !== 0);
    case '<':
      return comparison((o) => o < 0);
    case '<=':
      return comparison((o) => o <= 0);
    case '>':
      return comparison((o) => o > 0);
    case '>=':
      return comparison((o) => o >= 0);
    case 'IS':
      return (row, cx) => bool(compareValues(l(row, cx), r(row, cx)) === 0);
    case 'IS NOT':
      return (row, cx) => bool(compareValues(l(row, cx), r(row, cx)) !== 0);
    case '||':
      return (row, cx) => {
        const a = l(row, cx);
        const b = r(row, cx);
        return a === null || b === null ? null : toText(a) + toText(b);
      };
    default:
      return (row, cx) => arithmetic(op, l(row, cx), r(row, cx));
  }
}

function arithmetic(op: string, a: Value, b: Value): Value {
  if (a === null || b === null) return null;
  if (typeof a === 'string' || typeof b === 'string') {
    throw new SqlError(`cannot apply ${op} to ${typeOf(a)} and ${typeOf(b)}`);
  }
  if (typeof a === 'bigint' && typeof b === 'bigint') {
    if ((op === '/' || op === '%') && b === 0n) return null;
    const n =
      op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : a % b;
    if (fitsInt64(n)) return n;
    // Like SQLite, integer arithmetic that overflows carries on in floating point.
  }
  const x = Number(a);
  const y = Number(b);
  if (op === '%') {
    const divisor = toInt64(y);
    return divisor === 0n ? null : Number(toInt64(x) % divisor);
  }
  if (op === '/' && y === 0) return null;
  const n = op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : x / y;
  return Number.isNaN(n) ? null : n;
}

/** Three-valued IN: a miss is only certain if there was no NULL to miss. */
function member(v: Value, set: Set<Value>, hasNull: boolean, negated: boolean): Value {
  if (v === null) return set.size === 0 ? bool(negated) : null;
  if (set.has(hashKey(v))) return bool(!negated);
  return hasNull ? null : bool(negated);
}

function subquery(e: SubqueryExpr, schema: readonly number[], build: Build): Fn {
  const plan = e.plan!;
  const op = build(plan);
  const correlated = e.select.free.size > 0;
  // Columns of the current row that the subquery reads. Others are already in `outer`.
  const publish = [...e.select.free]
    .map((id) => [id, schema.indexOf(id)] as const)
    .filter(([, at]) => at >= 0);

  /** Runs `f`, once per execution if the answer cannot change from row to row. */
  const evaluate = <T>(row: Row, cx: Context, f: (next: Next) => T): T => {
    if (!correlated && cx.cache.has(plan)) return cx.cache.get(plan) as T;
    for (const [id, at] of publish) cx.outer[id] = row[at];
    const out = f(op.open(cx));
    if (!correlated) cx.cache.set(plan, out);
    return out;
  };

  if (e.mode === 'exists') {
    return (row, cx) => bool(evaluate(row, cx, (next) => next() !== null) !== e.negated);
  }
  if (e.mode === 'scalar') {
    return (row, cx) => evaluate(row, cx, (next) => next()?.[0] ?? null);
  }
  const arg = compile(e.arg!, schema, build);
  return (row, cx) => {
    const v = arg(row, cx);
    const set = evaluate(row, cx, (next) => {
      const values = new Set<Value>();
      for (let r = next(); r; r = next()) values.add(hashKey(r[0]));
      return values;
    });
    return member(v, set, set.has(null), e.negated);
  };
}
