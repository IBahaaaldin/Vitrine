import { SqlError } from './errors.ts';

/**
 * A SQL value. INTEGER is a bigint and REAL is a number, so `7 / 2` and `7.0 / 2`
 * stay distinguishable at runtime and integers keep all 64 bits.
 */
export type Value = null | bigint | number | string;
export type Row = Value[];
export type ColumnType = 'INTEGER' | 'REAL' | 'TEXT';

export const INT64_MIN = -(2n ** 63n);
export const INT64_MAX = 2n ** 63n - 1n;

export const fitsInt64 = (n: bigint): boolean => n >= INT64_MIN && n <= INT64_MAX;

export function typeOf(v: Value): ColumnType | 'NULL' {
  if (v === null) return 'NULL';
  if (typeof v === 'bigint') return 'INTEGER';
  return typeof v === 'number' ? 'REAL' : 'TEXT';
}

/**
 * Orders strings by code point, which is the order of their UTF-8 bytes. JavaScript's
 * `<` compares UTF-16 units and disagrees for astral characters, and the B+tree
 * sorts by bytes, so using `<` here would make a sort and an index scan disagree.
 */
export function compareText(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xs = x >= 0xd800 && x <= 0xdfff;
    const ys = y >= 0xd800 && y <= 0xdfff;
    if (xs !== ys) return xs ? 1 : -1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** Total order across every type: NULL, then numbers, then text. */
export function compareValues(a: Value, b: Value): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  if (typeof a === 'string') return typeof b === 'string' ? compareText(a, b) : 1;
  if (typeof b === 'string') return -1;
  // Mixed bigint/number comparison in JavaScript is mathematically exact.
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A Map key under which equal values collide, including `1` and `1.0`. */
export function hashKey(v: Value): bigint | number | string | null {
  return typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : v;
}

export function hashRow(row: readonly Value[]): string {
  let out = '';
  for (const v of row) {
    const k = hashKey(v);
    if (k === null) out += 'n;';
    else if (typeof k === 'string') out += `t${k.length}:${k}`;
    else out += `${typeof k === 'bigint' ? 'i' : 'r'}${k};`;
  }
  return out;
}

/** SQL truth: NULL is unknown (null), zero is false, any other number is true. */
export function truth(v: Value): boolean | null {
  if (v === null) return null;
  if (typeof v === 'string') throw new SqlError('expected a condition, but got TEXT');
  return typeof v === 'bigint' ? v !== 0n : v !== 0;
}

export function toInt64(n: number): bigint {
  if (Number.isNaN(n)) return 0n;
  if (n >= 2 ** 63) return INT64_MAX;
  if (n <= -(2 ** 63)) return INT64_MIN;
  return BigInt(Math.trunc(n));
}

export function formatReal(n: number): string {
  if (n === Infinity) return 'Inf';
  if (n === -Infinity) return '-Inf';
  return Number.isInteger(n) && Math.abs(n) < 1e15 ? n.toFixed(1) : String(n);
}

export function toText(v: Exclude<Value, null>): string {
  return typeof v === 'number' ? formatReal(v) : String(v);
}

export function castValue(v: Value, to: ColumnType): Value {
  if (v === null) return null;
  if (to === 'TEXT') return toText(v);
  if (to === 'REAL') {
    if (typeof v !== 'string') return Number(v);
    const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(v);
    return m ? Number(m[1]) : 0;
  }
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return toInt64(v);
  const m = /^\s*([+-]?)(\d+)/.exec(v);
  if (!m) return 0n;
  const n = m[1] === '-' ? -BigInt(m[2]) : BigInt(m[2]);
  return n > INT64_MAX ? INT64_MAX : n < INT64_MIN ? INT64_MIN : n;
}

/** Converts a value for storage in a typed column, or throws. Never loses information. */
export function coerce(v: Value, type: ColumnType, column: string): Value {
  if (v === null) return null;
  if (type === 'TEXT' && typeof v === 'string') return v;
  // `+ 0` turns -0 into 0, so that equal numbers also have equal index keys.
  if (type === 'REAL' && typeof v !== 'string') return Number(v) + 0;
  if (type === 'INTEGER') {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 2 ** 63) return BigInt(v);
  }
  throw new SqlError(`cannot store ${typeOf(v)} value in ${type} column "${column}"`);
}
