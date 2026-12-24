/*
 * The slotted page: the unit everything is stored in.
 *
 *   0        16              slots grow →          ← cells grow            pageSize
 *   ┌────────┬────┬────┬────┬─────────────────────┬────────┬────────┬────────┐
 *   │ header │ s0 │ s1 │ s2 │     free space      │ cell 2 │ cell 0 │ cell 1 │
 *   └────────┴────┴────┴────┴─────────────────────┴────────┴────────┴────────┘
 *
 * Slots are 2-byte offsets kept in key order, so inserting in the middle moves a few
 * slots and never the cells themselves.
 *
 * Header:  0 type   2 cell count   4 heap start   6 fragmented bytes
 *          8 right sibling (leaf), rightmost child (interior), next page (overflow, free)
 *         12 left sibling (leaf)
 *
 * Leaf cell:      [u16 key length][u16 value length | overflow flag][key][value]
 * Interior cell:  [u32 child page][u16 key length][key]
 *
 * An interior cell's child holds keys strictly below the cell's key. Everything from
 * the last key upwards is in the rightmost child.
 */

export const PageType = { Header: 0, Leaf: 1, Interior: 2, Overflow: 3, Free: 4 } as const;
export const HEADER_SIZE = 16;
export const OVERFLOW_FLAG = 0x8000;

export type Page = Uint8Array;

export const u16 = (p: Page, at: number): number => (p[at] << 8) | p[at + 1];
export const u32 = (p: Page, at: number): number =>
  ((p[at] << 24) | (p[at + 1] << 16) | (p[at + 2] << 8) | p[at + 3]) >>> 0;
export function setU16(p: Page, at: number, v: number): void {
  p[at] = v >>> 8;
  p[at + 1] = v;
}
export function setU32(p: Page, at: number, v: number): void {
  p[at] = v >>> 24;
  p[at + 1] = v >>> 16;
  p[at + 2] = v >>> 8;
  p[at + 3] = v;
}

export const pageType = (p: Page): number => p[0];
export const isLeaf = (p: Page): boolean => p[0] === PageType.Leaf;
export const cellCount = (p: Page): number => u16(p, 2);
export const rightLink = (p: Page): number => u32(p, 8);
export const setRightLink = (p: Page, id: number): void => setU32(p, 8, id);
export const leftLink = (p: Page): number => u32(p, 12);
export const setLeftLink = (p: Page, id: number): void => setU32(p, 12, id);

const cellAt = (p: Page, i: number): number => u16(p, HEADER_SIZE + i * 2);

export function initPage(p: Page, type: number): void {
  p.fill(0);
  p[0] = type;
  setU16(p, 4, p.length);
}

/** Bytes a page can devote to cells and their slots. */
export const usable = (p: Page): number => p.length - HEADER_SIZE;

export function freeBytes(p: Page): number {
  return u16(p, 4) - (HEADER_SIZE + cellCount(p) * 2) + u16(p, 6);
}
export const usedBytes = (p: Page): number => usable(p) - freeBytes(p);

function cellLength(p: Page, at: number): number {
  return isLeaf(p) ? 4 + u16(p, at) + (u16(p, at + 2) & ~OVERFLOW_FLAG) : 6 + u16(p, at + 4);
}

/** The i-th cell, as a view into the page. */
export function cell(p: Page, i: number): Uint8Array {
  const at = cellAt(p, i);
  return p.subarray(at, at + cellLength(p, at));
}

export function cellKey(p: Page, i: number): Uint8Array {
  const at = cellAt(p, i);
  return isLeaf(p)
    ? p.subarray(at + 4, at + 4 + u16(p, at))
    : p.subarray(at + 6, at + 6 + u16(p, at + 4));
}

/** The raw value bytes of a leaf cell, or its overflow stub. */
export function cellValue(p: Page, i: number): { overflow: boolean; bytes: Uint8Array } {
  const at = cellAt(p, i);
  const start = at + 4 + u16(p, at);
  const len = u16(p, at + 2);
  return {
    overflow: (len & OVERFLOW_FLAG) !== 0,
    bytes: p.subarray(start, start + (len & ~OVERFLOW_FLAG)),
  };
}

/** Child `i` of an interior page, where `i === cellCount` is the rightmost child. */
export const childAt = (p: Page, i: number): number =>
  i === cellCount(p) ? rightLink(p) : u32(p, cellAt(p, i));

export function setChildAt(p: Page, i: number, id: number): void {
  if (i === cellCount(p)) setRightLink(p, id);
  else setU32(p, cellAt(p, i), id);
}

export function leafCell(key: Uint8Array, value: Uint8Array, overflow: boolean): Uint8Array {
  const out = new Uint8Array(4 + key.length + value.length);
  setU16(out, 0, key.length);
  setU16(out, 2, value.length | (overflow ? OVERFLOW_FLAG : 0));
  out.set(key, 4);
  out.set(value, 4 + key.length);
  return out;
}

export function interiorCell(child: number, key: Uint8Array): Uint8Array {
  const out = new Uint8Array(6 + key.length);
  setU32(out, 0, child);
  setU16(out, 4, key.length);
  out.set(key, 6);
  return out;
}

/** Key of a detached cell. Copied, so that the page it came from can be rewritten. */
export const keyOfLeafCell = (c: Uint8Array): Uint8Array => c.slice(4, 4 + u16(c, 0));
export const keyOfInteriorCell = (c: Uint8Array): Uint8Array => c.slice(6);

/** Copies of all cells, in key order. */
export function copyCells(p: Page): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0, n = cellCount(p); i < n; i++) out.push(cell(p, i).slice());
  return out;
}

/** Rewrites a page with exactly these cells, leaving its type and links alone. */
export function rebuild(p: Page, cells: readonly Uint8Array[]): void {
  let heap = p.length;
  for (let i = 0; i < cells.length; i++) {
    heap -= cells[i].length;
    p.set(cells[i], heap);
    setU16(p, HEADER_SIZE + i * 2, heap);
  }
  p.fill(0, HEADER_SIZE + cells.length * 2, heap);
  setU16(p, 2, cells.length);
  setU16(p, 4, heap);
  setU16(p, 6, 0);
}

/** Inserts a cell at slot `i`. Returns false, changing nothing, if the page is too full. */
export function insertCell(p: Page, i: number, c: Uint8Array): boolean {
  if (freeBytes(p) < c.length + 2) return false;
  const n = cellCount(p);
  if (u16(p, 4) - (HEADER_SIZE + n * 2) < c.length + 2) rebuild(p, copyCells(p)); // defragment
  const at = u16(p, 4) - c.length;
  const slot = HEADER_SIZE + i * 2;
  p.copyWithin(slot + 2, slot, HEADER_SIZE + n * 2);
  p.set(c, at);
  setU16(p, slot, at);
  setU16(p, 2, n + 1);
  setU16(p, 4, at);
  return true;
}

export function removeCell(p: Page, i: number): void {
  const n = cellCount(p);
  const at = cellAt(p, i);
  setU16(p, 6, u16(p, 6) + cellLength(p, at));
  const slot = HEADER_SIZE + i * 2;
  p.copyWithin(slot, slot + 2, HEADER_SIZE + n * 2);
  setU16(p, 2, n - 1);
}
