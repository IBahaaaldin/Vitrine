import type { ColumnStats, TableInfo, TableStats } from '../catalog.ts';
import { decodeRecord, decodeRowid } from '../storage/bytes.ts';
import { compareValues, type Value } from '../value.ts';
import { conjuncts, type Expr } from './expr.ts';

const COMMON_VALUES = 12;
const BUCKETS = 32;

/** Scans a table and summarises every column. This is what ANALYZE runs. */
export function analyze(table: TableInfo): TableStats {
  const values: Value[][] = table.columns.map(() => []);
  let rows = 0;
  const next = table.tree.scan(null, null);
  for (let e = next(); e; e = next()) {
    rows++;
    decodeRecord(e.value).forEach((v, i) => {
      if (v !== null) values[i].push(v);
    });
  }
  return {
    rows,
    columns: values.map((v, i) =>
      i === table.rowidColumn ? rowidStats(table, rows) : summarise(v, rows),
    ),
  };
}

function summarise(values: Value[], rows: number): ColumnStats {
  values.sort(compareValues);
  const runs: [Value, number][] = [];
  for (const v of values) {
    const last = runs.at(-1);
    if (last && compareValues(last[0], v) === 0) last[1]++;
    else runs.push([v, 1]);
  }
  // With only a few different values, keep them all, so the rare ones are known to be rare.
  // Otherwise a value is worth recording if it beats the average that stands in for the rest.
  const average = values.length / Math.max(runs.length, 1);
  const common = runs
    .filter(([, n]) => runs.length <= COMMON_VALUES || n > average * 1.25)
    .sort((a, b) => b[1] - a[1])
    .slice(0, COMMON_VALUES)
    .map(([v, n]): [Value, number] => [v, n / rows]);
  const buckets = Math.min(BUCKETS, values.length - 1);
  const histogram: Value[] = [];
  for (let i = 0; i <= buckets && values.length > 0; i++) {
    histogram.push(values[buckets === 0 ? 0 : Math.round((i * (values.length - 1)) / buckets)]);
  }
  return {
    nullFraction: rows === 0 ? 0 : 1 - values.length / rows,
    distinct: runs.length,
    common,
    histogram,
  };
}

/** The rowid column is not in the record, and is unique by definition. */
function rowidStats(table: TableInfo, rows: number): ColumnStats {
  const ids: Value[] = [];
  const next = table.tree.scan(null, null);
  let i = 0;
  const step = Math.max(1, Math.floor(rows / BUCKETS));
  for (let e = next(); e; e = next(), i++) {
    if (i % step === 0 || i === rows - 1) {
      ids.push(decodeRowid(e.key));
    }
  }
  return { nullFraction: 0, distinct: rows, common: [], histogram: ids };
}

// ---------------------------------------------------------------- selectivity

const DEFAULT_RANGE = 1 / 3;
const DEFAULT_MATCH = 0.1;
const DEFAULT_OTHER = 1 / 3;

export interface ColumnOrigin {
  table: TableInfo;
  /** Position in the table, or -1 for the rowid. */
  index: number;
}

/** Estimates which fraction of rows a condition keeps. */
export class Estimator {
  private readonly origins: Map<number, ColumnOrigin>;
  private readonly params: readonly Value[];

  constructor(origins: Map<number, ColumnOrigin>, params: readonly Value[]) {
    this.origins = origins;
    this.params = params;
  }

  tableRows(table: TableInfo): number {
    return Math.max(table.stats?.rows ?? table.tree.estimate().entries, 1);
  }

  private stats(e: Expr): ColumnStats | null {
    const o = e.k === 'col' ? this.origins.get(e.id) : undefined;
    return o?.table.stats?.columns[o.index] ?? null;
  }

  /** How many different values an expression takes. */
  distinct(e: Expr): number {
    const o = e.k === 'col' ? this.origins.get(e.id) : undefined;
    if (!o) return 200;
    const rows = this.tableRows(o.table);
    if (o.index === -1 || o.index === o.table.rowidColumn) return rows;
    const known = o.table.stats?.columns[o.index]?.distinct;
    if (known !== undefined) return Math.max(known, 1);
    const unique = o.table.indexes.some(
      (i) => i.unique && i.columns.length === 1 && i.columns[0] === o.index,
    );
    return unique ? rows : Math.max(rows / 10, 1);
  }

  private constant(e: Expr): Value | undefined {
    return e.k === 'lit' ? e.value : e.k === 'param' ? this.params[e.index] : undefined;
  }

  selectivity(e: Expr): number {
    return Math.min(Math.max(this.raw(e), 0), 1);
  }

  /**
   * The fraction of rows that pass all the conditions. Unrelated conditions are assumed to
   * be independent and simply multiply. Two bounds on one column are not unrelated: what
   * passes `x >= 10` and `x <= 20` is the overlap, not the product.
   */
  all(conditions: readonly Expr[]): number {
    const parts = conditions.flatMap((e) => conjuncts(e));
    const lower = new Map<number, number>();
    const upper = new Map<number, number>();
    let product = 1;
    for (const e of parts) {
      const side = this.boundSide(e);
      const seen = side && (side.kind === 'lower' ? lower : upper);
      if (side && seen && !seen.has(side.column)) seen.set(side.column, this.selectivity(e));
      else product *= this.selectivity(e);
    }
    for (const [column, above] of lower) {
      const below = upper.get(column);
      const present = 1 - (this.stats({ k: 'col', id: column } as Expr)?.nullFraction ?? 0);
      // A tiny floor, since an estimate of exactly nothing would make every plan look free.
      product *= below === undefined ? above : Math.max(above + below - present, 1e-4);
      upper.delete(column);
    }
    for (const below of upper.values()) product *= below;
    return Math.min(Math.max(product, 0), 1);
  }

  /** Recognises a comparison of a column with a constant that the histogram can place. */
  private boundSide(e: Expr): { column: number; kind: 'lower' | 'upper' } | null {
    if (e.k !== 'bin' || !['<', '<=', '>', '>='].includes(e.op)) return null;
    const column = e.l.k === 'col' ? e.l : e.r.k === 'col' ? e.r : null;
    const bound = column === e.l ? e.r : e.l;
    if (!column || !this.stats(column) || this.constant(bound) === undefined) return null;
    return { column: column.id, kind: (e.op[0] === '>') === (column === e.l) ? 'lower' : 'upper' };
  }

  private raw(e: Expr): number {
    switch (e.k) {
      case 'lit':
        return e.value === null || e.value === 0n || e.value === 0 ? 0 : 1;
      case 'and':
        return this.all([e]);
      case 'or': {
        const l = this.selectivity(e.l);
        const r = this.selectivity(e.r);
        return l + r - l * r;
      }
      case 'not':
        return 1 - this.selectivity(e.arg);
      case 'in': {
        const hit = e.list.reduce((n, v) => n + this.equality(e.arg, v), 0);
        return e.negated ? 1 - hit : hit;
      }
      case 'like':
        return e.negated ? 1 - DEFAULT_MATCH : DEFAULT_MATCH;
      case 'sub':
        return 0.5;
      case 'bin':
        return this.comparison(e);
      default:
        return DEFAULT_OTHER;
    }
  }

  private comparison(e: Expr & { k: 'bin' }): number {
    switch (e.op) {
      case '=':
        return this.equality(e.l, e.r);
      case '<>':
        return 1 - this.equality(e.l, e.r);
      case 'IS':
      case 'IS NOT': {
        const nulls =
          this.constant(e.r) === null
            ? (this.stats(e.l)?.nullFraction ?? 0.05)
            : this.equality(e.l, e.r);
        return e.op === 'IS' ? nulls : 1 - nulls;
      }
      case '<':
      case '<=':
        return this.range(e.l, e.r) ?? this.above(e.r, e.l);
      case '>':
      case '>=':
        return this.range(e.r, e.l) ?? this.above(e.l, e.r);
      default:
        return DEFAULT_OTHER;
    }
  }

  private equality(l: Expr, r: Expr): number {
    if (l.k !== 'col' && r.k === 'col') return this.equality(r, l);
    if (l.k === 'col' && r.k === 'col') return 1 / Math.max(this.distinct(l), this.distinct(r));
    if (l.k !== 'col') return DEFAULT_MATCH;
    const s = this.stats(l);
    const v = this.constant(r);
    if (!s || v === undefined) return 1 / this.distinct(l);
    if (v === null || s.histogram.length === 0) return 0;
    const common = s.common.find(([c]) => compareValues(c, v) === 0);
    if (common) return common[1];
    // Outside everything ANALYZE saw: likely absent, though the table may have grown since.
    if (compareValues(v, s.histogram[0]) < 0 || compareValues(v, s.histogram.at(-1)!) > 0) {
      return 0.1 / Math.max(s.distinct, 1);
    }
    const rest = 1 - s.nullFraction - s.common.reduce((n, [, f]) => n + f, 0);
    return Math.max(rest, 0) / Math.max(s.distinct - s.common.length, 1);
  }

  private above(col: Expr, bound: Expr): number {
    const below = this.range(col, bound);
    return below === null ? DEFAULT_RANGE : 1 - (this.stats(col)?.nullFraction ?? 0) - below;
  }

  /** Fraction of rows where `col < bound`, by position in the histogram. */
  private range(col: Expr, bound: Expr): number | null {
    const s = this.stats(col);
    const v = this.constant(bound);
    if (!s || v === undefined || s.histogram.length === 0) return null;
    if (v === null) return 0;
    const h = s.histogram;
    const present = 1 - s.nullFraction;
    if (compareValues(v, h[0]) <= 0) return 0;
    if (compareValues(v, h.at(-1)!) > 0) return present;
    const i = h.findIndex((b) => compareValues(b, v) >= 0);
    const [lo, hi] = [h[i - 1], h[i]];
    let within = 0.5;
    if (typeof lo !== 'string' && typeof hi !== 'string' && typeof v !== 'string') {
      const width = Number(hi) - Number(lo);
      if (width > 0) within = (Number(v) - Number(lo)) / width;
    }
    return ((i - 1 + within) / (h.length - 1)) * present;
  }
}
