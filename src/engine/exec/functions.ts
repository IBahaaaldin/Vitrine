import { SqlError } from '../errors.ts';
import {
  type ColumnType,
  compareValues,
  fitsInt64,
  hashKey,
  INT64_MIN,
  toInt64,
  toText,
  typeOf,
  type Value,
} from '../value.ts';

interface ScalarFunction {
  args: [min: number, max: number];
  /** Result type given argument types; null when it is only known at runtime. */
  type(args: (ColumnType | null)[]): ColumnType | null;
  call(args: Value[]): Value;
}

function num(v: Value, fn: string): bigint | number {
  if (typeof v === 'bigint' || typeof v === 'number') return v;
  throw new SqlError(`${fn} expects a number, but got ${typeOf(v)}`);
}
const int = (v: Value, fn: string): number => Number(toInt64(Number(num(v, fn))));

/** Wraps a function so that any NULL argument makes the result NULL. */
const strict =
  (f: (args: Exclude<Value, null>[]) => Value) =>
  (args: Value[]): Value =>
    args.includes(null) ? null : f(args as Exclude<Value, null>[]);

const text = (): ColumnType => 'TEXT';
const integer = (): ColumnType => 'INTEGER';
const real = (): ColumnType => 'REAL';
/** The shared type of the arguments, or unknown if they differ. */
const same = (types: (ColumnType | null)[]): ColumnType | null =>
  types.every((t) => t === types[0]) ? types[0] : null;

// ASCII only, like SQLite: Unicode case mapping would make results depend on the ICU version.
const upper = (s: string) => s.replace(/[a-z]+/g, (m) => m.toUpperCase());
const lower = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

function round([x, digits]: Exclude<Value, null>[]): number {
  const n = Number(num(x, 'ROUND'));
  const d = Math.min(Math.max(digits === undefined ? 0 : int(digits, 'ROUND'), 0), 30);
  if (!Number.isFinite(n) || Math.abs(n) >= 2 ** 52) return n;
  // Half away from zero. toFixed gets the exact decimal expansion right, but not ties below 0.
  return n < 0 ? -Number((-n).toFixed(d)) + 0 : Number(n.toFixed(d));
}

function substr([s, from, len]: Exclude<Value, null>[]): string {
  const chars = [...toText(s)];
  let start = int(from, 'SUBSTR');
  let count = len === undefined ? Infinity : int(len, 'SUBSTR');
  if (start > 0) start--;
  else if (start < 0) {
    start += chars.length;
  } else if (count !== Infinity && count > 0) {
    count--; // position 0 is a phantom character before the first
  }
  if (count < 0) {
    start += count; // a negative length takes characters before the start
    count = -count;
  }
  return chars.slice(Math.max(start, 0), Math.max(start + count, 0)).join('');
}

export const scalarFunctions: Record<string, ScalarFunction> = {
  ABS: {
    args: [1, 1],
    type: same,
    call: strict(([x]) => {
      const n = num(x, 'ABS');
      if (n === INT64_MIN) throw new SqlError('integer overflow');
      return n < 0 ? -n : n;
    }),
  },
  ROUND: { args: [1, 2], type: real, call: strict(round) },
  LENGTH: { args: [1, 1], type: integer, call: strict(([s]) => BigInt([...toText(s)].length)) },
  UPPER: { args: [1, 1], type: text, call: strict(([s]) => upper(toText(s))) },
  LOWER: { args: [1, 1], type: text, call: strict(([s]) => lower(toText(s))) },
  TRIM: { args: [1, 1], type: text, call: strict(([s]) => toText(s).replace(/^ +| +$/g, '')) },
  SUBSTR: { args: [2, 3], type: text, call: strict(substr) },
  REPLACE: {
    args: [3, 3],
    type: text,
    call: strict(([s, a, b]) =>
      toText(a) === '' ? toText(s) : toText(s).split(toText(a)).join(toText(b)),
    ),
  },
  INSTR: {
    args: [2, 2],
    type: integer,
    call: strict(([s, part]) => {
      const at = toText(s).indexOf(toText(part));
      return at < 0 ? 0n : BigInt([...toText(s).slice(0, at)].length + 1);
    }),
  },
  COALESCE: { args: [2, 100], type: same, call: (a) => a.find((v) => v !== null) ?? null },
  IFNULL: { args: [2, 2], type: same, call: ([a, b]) => a ?? b },
  NULLIF: {
    args: [2, 2],
    type: ([a]) => a,
    call: ([a, b]) => (a !== null && b !== null && compareValues(a, b) === 0 ? null : a),
  },
  TYPEOF: { args: [1, 1], type: text, call: ([v]) => typeOf(v).toLowerCase() },
  SIGN: {
    args: [1, 1],
    type: integer,
    call: strict(([x]) => {
      const n = num(x, 'SIGN');
      return n > 0 ? 1n : n < 0 ? -1n : 0n;
    }),
  },
};

/**
 * LIKE with `%` and `_`, ignoring ASCII case. Greedy with one level of backtracking:
 * when a match fails, only the most recent `%` ever needs to give up a character.
 */
export function like(value: string, pattern: string): boolean {
  const s = [...lower(value)];
  const p = [...lower(pattern)];
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < s.length) {
    if (j < p.length && p[j] === '%') {
      star = j++;
      mark = i;
    } else if (j < p.length && (p[j] === '_' || p[j] === s[i])) {
      i++;
      j++;
    } else if (star >= 0) {
      j = star + 1;
      i = ++mark;
    } else {
      return false;
    }
  }
  while (p[j] === '%') j++;
  return j === p.length;
}

// ---------------------------------------------------------------- aggregates

export type AggregateName = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'TOTAL';
export const aggregateNames = new Set<string>(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'TOTAL']);

export interface Accumulator {
  add(v: Value): void;
  result(): Value;
}

/** Sums integers exactly and reals with Neumaier's error compensation. */
class Sum implements Accumulator {
  private ints = 0n;
  private real = 0;
  private error = 0;
  private sawReal = false;
  private count = 0;
  private readonly name: 'SUM' | 'AVG' | 'TOTAL';

  constructor(name: 'SUM' | 'AVG' | 'TOTAL') {
    this.name = name;
  }
  add(v: Value): void {
    const n = num(v, this.name);
    this.count++;
    if (typeof n === 'bigint') {
      this.ints += n;
      return;
    }
    this.sawReal = true;
    const t = this.real + n;
    this.error += Math.abs(this.real) >= Math.abs(n) ? this.real - t + n : n - t + this.real;
    this.real = t;
  }
  result(): Value {
    if (this.count === 0) return this.name === 'TOTAL' ? 0 : null;
    if (!this.sawReal && this.name === 'SUM') {
      if (!fitsInt64(this.ints)) throw new SqlError('integer overflow');
      return this.ints;
    }
    const error = Number.isFinite(this.error) ? this.error : 0;
    const total = this.real + error + Number(this.ints);
    if (Number.isNaN(total)) return null;
    return this.name === 'AVG' ? total / this.count : total;
  }
}

class Extreme implements Accumulator {
  private best: Value = null;
  private readonly sign: number;
  constructor(sign: number) {
    this.sign = sign;
  }
  add(v: Value): void {
    if (this.best === null || compareValues(v, this.best) * this.sign > 0) this.best = v;
  }
  result(): Value {
    return this.best;
  }
}

class Count implements Accumulator {
  private n = 0n;
  add(): void {
    this.n++;
  }
  result(): Value {
    return this.n;
  }
}

class Distinct implements Accumulator {
  private readonly seen = new Set<Value>();
  private readonly inner: Accumulator;
  constructor(inner: Accumulator) {
    this.inner = inner;
  }
  add(v: Value): void {
    const k = hashKey(v);
    if (this.seen.has(k)) return;
    this.seen.add(k);
    this.inner.add(v);
  }
  result(): Value {
    return this.inner.result();
  }
}

export function accumulator(fn: AggregateName, distinct: boolean): Accumulator {
  const inner =
    fn === 'COUNT'
      ? new Count()
      : fn === 'MIN' || fn === 'MAX'
        ? new Extreme(fn === 'MAX' ? 1 : -1)
        : new Sum(fn);
  return distinct ? new Distinct(inner) : inner;
}
