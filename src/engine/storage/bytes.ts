import type { ColumnType, Value } from '../value.ts';

/*
 * Two encodings live here.
 *
 * Records hold a row's values and only need to be compact.
 *
 * Keys hold the sorted side of a B+tree and must be *order-preserving*: comparing two
 * encoded keys byte by byte gives the same answer as comparing the values. That lets
 * one B+tree implementation serve tables, single-column and multi-column indexes
 * without knowing anything about types.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SIGN = 1n << 63n;

const scratch = new DataView(new ArrayBuffer(8));
const scratchBytes = new Uint8Array(scratch.buffer);

class Writer {
  private buf = new Uint8Array(64);
  private len = 0;

  private reserve(n: number): void {
    if (this.len + n <= this.buf.length) return;
    const grown = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
    grown.set(this.buf);
    this.buf = grown;
  }
  u8(b: number): void {
    this.reserve(1);
    this.buf[this.len++] = b;
  }
  bytes(b: Uint8Array): void {
    this.reserve(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  varint(n: bigint): void {
    while (n >= 0x80n) {
      this.u8(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    this.u8(Number(n));
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

const Tag = { Null: 1, Integer: 2, Real: 3, Text: 4 } as const;

// ---------------------------------------------------------------- records

export function encodeRecord(values: readonly Value[]): Uint8Array {
  const w = new Writer();
  for (const v of values) {
    if (v === null) {
      w.u8(Tag.Null);
    } else if (typeof v === 'bigint') {
      w.u8(Tag.Integer);
      w.varint(v >= 0n ? v << 1n : (-v << 1n) - 1n); // zigzag: small magnitudes stay small
    } else if (typeof v === 'number') {
      w.u8(Tag.Real);
      scratch.setFloat64(0, v);
      w.bytes(scratchBytes);
    } else {
      const text = encoder.encode(v);
      w.u8(Tag.Text);
      w.varint(BigInt(text.length));
      w.bytes(text);
    }
  }
  return w.finish();
}

export function decodeRecord(buf: Uint8Array): Value[] {
  const out: Value[] = [];
  let at = 0;
  const varint = (): bigint => {
    // Up to 7 groups fit in a double exactly, which avoids bigint work for most values.
    let n = 0;
    let scale = 1;
    for (let i = 0; i < 7; i++) {
      const b = buf[at++];
      n += (b & 0x7f) * scale;
      if (b < 0x80) return BigInt(n);
      scale *= 128;
    }
    let big = BigInt(n);
    let shift = 49n;
    for (;;) {
      const b = buf[at++];
      big |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return big;
      shift += 7n;
    }
  };
  while (at < buf.length) {
    const tag = buf[at++];
    if (tag === Tag.Null) {
      out.push(null);
    } else if (tag === Tag.Integer) {
      const z = varint();
      out.push(z & 1n ? -((z + 1n) >> 1n) : z >> 1n);
    } else if (tag === Tag.Real) {
      scratchBytes.set(buf.subarray(at, at + 8));
      out.push(scratch.getFloat64(0));
      at += 8;
    } else if (tag === Tag.Text) {
      const n = Number(varint());
      out.push(decoder.decode(buf.subarray(at, at + n)));
      at += n;
    } else {
      throw new Error(`corrupt record: unknown tag ${tag} at byte ${at - 1}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- keys

function writeInt64(w: Writer, v: bigint): void {
  scratch.setBigUint64(0, BigInt.asUintN(64, v + SIGN)); // flip the sign bit: negatives sort first
  w.bytes(scratchBytes);
}

function writeKeyPart(w: Writer, v: Value): void {
  if (v === null) {
    w.u8(Tag.Null);
  } else if (typeof v === 'bigint') {
    w.u8(Tag.Integer);
    writeInt64(w, v);
  } else if (typeof v === 'number') {
    w.u8(Tag.Real);
    scratch.setFloat64(0, v + 0);
    const bits = scratch.getBigUint64(0);
    // IEEE 754 doubles already sort as sign-magnitude integers. Flip negatives entirely.
    scratch.setBigUint64(0, bits & SIGN ? BigInt.asUintN(64, ~bits) : bits | SIGN);
    w.bytes(scratchBytes);
  } else {
    w.u8(Tag.Text);
    // 00 terminates, so a real 00 byte becomes 00 FF. "a" < "ab" and "a" < "a\0" both hold.
    for (const b of encoder.encode(v)) {
      w.u8(b);
      if (b === 0) w.u8(0xff);
    }
    w.u8(0);
    w.u8(0);
  }
}

/** Encodes index columns, followed by the rowid when one is given. */
export function encodeKey(values: readonly Value[], rowid?: bigint): Uint8Array {
  const w = new Writer();
  for (const v of values) writeKeyPart(w, v);
  if (rowid !== undefined) writeInt64(w, rowid);
  return w.finish();
}

export function encodeRowid(rowid: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt.asUintN(64, rowid + SIGN));
  return out;
}

export function decodeRowid(key: Uint8Array, at = key.length - 8): bigint {
  scratchBytes.set(key.subarray(at, at + 8));
  return BigInt.asIntN(64, scratch.getBigUint64(0) - SIGN);
}

/**
 * Inverse of `encodeKey`, used by covering scans that never visit the table.
 *
 * @param end where to stop early, for keys that hold only some of the columns
 */
export function decodeKey(key: Uint8Array, columns: number, end = key.length): Value[] {
  const out: Value[] = [];
  let at = 0;
  for (let i = 0; i < columns && at < end; i++) {
    const tag = key[at++];
    if (tag === Tag.Null) {
      out.push(null);
    } else if (tag === Tag.Integer) {
      out.push(decodeRowid(key, at));
      at += 8;
    } else if (tag === Tag.Real) {
      scratchBytes.set(key.subarray(at, at + 8));
      const bits = scratch.getBigUint64(0);
      scratch.setBigUint64(0, bits & SIGN ? bits ^ SIGN : BigInt.asUintN(64, ~bits));
      out.push(scratch.getFloat64(0));
      at += 8;
    } else {
      const text: number[] = [];
      for (;;) {
        const b = key[at++];
        if (b === 0 && key[at++] === 0) break;
        text.push(b);
      }
      out.push(decoder.decode(Uint8Array.from(text)));
    }
  }
  return out;
}

/** The smallest key greater than every key that starts with `prefix` (null: there is none). */
export function prefixSuccessor(prefix: Uint8Array): Uint8Array | null {
  let end = prefix.length;
  while (end > 0 && prefix[end - 1] === 0xff) end--;
  if (end === 0) return null;
  const out = prefix.slice(0, end);
  out[end - 1]++;
  return out;
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** The key a value would sort at in a column of this type. */
export const typeTag: Record<ColumnType, number> = {
  INTEGER: Tag.Integer,
  REAL: Tag.Real,
  TEXT: Tag.Text,
};
