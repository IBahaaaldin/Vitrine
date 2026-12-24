import { SqlError } from '../errors.ts';
import { compareBytes } from './bytes.ts';
import {
  cellCount,
  cellKey,
  cellValue,
  childAt,
  copyCells,
  freeBytes,
  HEADER_SIZE,
  initPage,
  insertCell,
  interiorCell,
  isLeaf,
  keyOfInteriorCell,
  keyOfLeafCell,
  leafCell,
  leftLink,
  type Page,
  PageType,
  pageType,
  rebuild,
  removeCell,
  rightLink,
  setChildAt,
  setLeftLink,
  setRightLink,
  setU16,
  setU32,
  u16,
  u32,
  usable,
  usedBytes,
} from './page.ts';
import type { Pager } from './pager.ts';

/** What a parent needs to know after one of its children split in two. */
interface Split {
  separator: Uint8Array;
  right: number;
}

export interface Entry {
  key: Uint8Array;
  value: Uint8Array;
}

export interface TreePage {
  id: number;
  /** 0 at the root. */
  level: number;
  kind: 'interior' | 'leaf' | 'overflow';
  parent: number;
}

const OVERFLOW_STUB = 8;

/**
 * A B+tree from byte strings to byte strings.
 *
 * Tables and indexes are both exactly this. The root never changes its page number:
 * when it splits, its contents move down a level, so nothing that points at the tree
 * ever has to be updated.
 */
export class BTree {
  readonly root: number;
  private readonly pager: Pager;
  private readonly maxCell: number;

  constructor(pager: Pager, root: number) {
    this.pager = pager;
    this.root = root;
    // Every page can hold at least four cells, which is what makes any split possible.
    this.maxCell = Math.floor((pager.pageSize - HEADER_SIZE) / 4) - 2;
  }

  static create(pager: Pager): BTree {
    return new BTree(pager, pager.allocate(PageType.Leaf));
  }

  // -------------------------------------------------------------- search

  /** Index of the first cell whose key is >= `key`. */
  private lowerBound(page: Page, key: Uint8Array): number {
    let lo = 0;
    let hi = cellCount(page);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareBytes(cellKey(page, mid), key) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Which child of an interior page covers `key`. */
  private childIndex(page: Page, key: Uint8Array): number {
    let lo = 0;
    let hi = cellCount(page);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareBytes(cellKey(page, mid), key) <= 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  get(key: Uint8Array): Uint8Array | null {
    let page = this.pager.read(this.root);
    while (!isLeaf(page)) page = this.pager.read(childAt(page, this.childIndex(page, key)));
    const i = this.lowerBound(page, key);
    if (i === cellCount(page) || compareBytes(cellKey(page, i), key) !== 0) return null;
    return this.valueAt(page, i);
  }

  /**
   * Walks entries with `lo <= key < hi` in order (or in reverse). A null bound is open.
   * Entries are views into the page: copy them before changing the tree.
   */
  scan(lo: Uint8Array | null, hi: Uint8Array | null, reverse = false): () => Entry | null {
    let page = this.pager.read(this.root);
    const target = reverse ? hi : lo;
    while (!isLeaf(page)) {
      const i = target ? this.childIndex(page, target) : reverse ? cellCount(page) : 0;
      page = this.pager.read(childAt(page, i));
    }
    let i = target ? this.lowerBound(page, target) : reverse ? cellCount(page) : 0;
    let done = false;

    if (reverse) {
      return () => {
        if (done) return null;
        while (i === 0) {
          const next = leftLink(page);
          if (next === 0) {
            done = true;
            return null;
          }
          page = this.pager.read(next);
          i = cellCount(page);
        }
        i--;
        const key = cellKey(page, i);
        if (lo && compareBytes(key, lo) < 0) {
          done = true;
          return null;
        }
        return { key, value: this.valueAt(page, i) };
      };
    }
    return () => {
      if (done) return null;
      while (i === cellCount(page)) {
        const next = rightLink(page);
        if (next === 0) {
          done = true;
          return null;
        }
        page = this.pager.read(next);
        i = 0;
      }
      const key = cellKey(page, i);
      if (hi && compareBytes(key, hi) >= 0) {
        done = true;
        return null;
      }
      const value = this.valueAt(page, i);
      i++;
      return { key, value };
    };
  }

  // -------------------------------------------------------------- insert

  /** Adds an entry, replacing any existing one with the same key. */
  insert(key: Uint8Array, value: Uint8Array): void {
    if (4 + key.length + OVERFLOW_STUB > this.maxCell) {
      throw new SqlError(
        `index key of ${key.length} bytes is too long for ${this.pager.pageSize}-byte pages`,
      );
    }
    const inline = 4 + key.length + value.length <= this.maxCell;
    const c = leafCell(key, inline ? value : this.writeOverflow(value), !inline);
    const split = this.insertAt(this.root, key, c);
    if (split) this.growRoot(split);
  }

  private insertAt(id: number, key: Uint8Array, c: Uint8Array): Split | null {
    let page = this.pager.read(id);

    if (isLeaf(page)) {
      const i = this.lowerBound(page, key);
      page = this.pager.write(id);
      if (i < cellCount(page) && compareBytes(cellKey(page, i), key) === 0) {
        this.freeOverflow(page, i);
        removeCell(page, i);
      }
      if (insertCell(page, i, c)) return null;
      const cells = copyCells(page);
      cells.splice(i, 0, c);
      return this.splitLeaf(id, page, cells, i);
    }

    const i = this.childIndex(page, key);
    const child = childAt(page, i);
    const split = this.insertAt(child, key, c);
    if (!split) return null;
    // `child` kept the lower half. Its old pointer now covers the upper half, and a new
    // cell in front of it covers the lower.
    page = this.pager.write(id);
    setChildAt(page, i, split.right);
    const added = interiorCell(child, split.separator);
    if (insertCell(page, i, added)) return null;
    const cells = copyCells(page);
    cells.splice(i, 0, added);
    return this.splitInterior(page, cells);
  }

  private splitLeaf(id: number, page: Page, cells: Uint8Array[], inserted: number): Split {
    const next = rightLink(page);
    // Appending in key order is the common case for tables. Splitting off just the new
    // cell leaves full pages behind instead of half-empty ones.
    const appending = next === 0 && inserted === cells.length - 1;
    const at = appending ? inserted : balancePoint(cells);
    const rightId = this.pager.allocate(PageType.Leaf);
    const right = this.pager.write(rightId);
    rebuild(page, cells.slice(0, at));
    rebuild(right, cells.slice(at));
    setRightLink(page, rightId);
    setLeftLink(right, id);
    setRightLink(right, next);
    if (next !== 0) setLeftLink(this.pager.write(next), rightId);
    return {
      separator: shortestSeparator(keyOfLeafCell(cells[at - 1]), keyOfLeafCell(cells[at])),
      right: rightId,
    };
  }

  private splitInterior(page: Page, cells: Uint8Array[]): Split {
    // The middle cell moves up rather than being copied: its key becomes the separator
    // and its child becomes the left page's rightmost child.
    const at = balancePoint(cells);
    const rightId = this.pager.allocate(PageType.Interior);
    const right = this.pager.write(rightId);
    rebuild(right, cells.slice(at + 1));
    setRightLink(right, rightLink(page));
    rebuild(page, cells.slice(0, at));
    setRightLink(page, u32(cells[at], 0));
    return { separator: keyOfInteriorCell(cells[at]), right: rightId };
  }

  private growRoot(split: Split): void {
    const root = this.pager.write(this.root);
    const leftId = this.pager.allocate(pageType(root));
    this.pager.write(leftId).set(root);
    if (isLeaf(root)) setLeftLink(this.pager.write(split.right), leftId);
    initPage(root, PageType.Interior);
    insertCell(root, 0, interiorCell(leftId, split.separator));
    setRightLink(root, split.right);
  }

  // -------------------------------------------------------------- delete

  delete(key: Uint8Array): boolean {
    if (!this.deleteAt(this.root, key)) return false;
    // A root with a single child is a wasted level: pull the child up into it.
    let root = this.pager.peek(this.root);
    while (!isLeaf(root) && cellCount(root) === 0) {
      const child = rightLink(root);
      root = this.pager.write(this.root);
      root.set(this.pager.read(child));
      this.pager.free(child);
    }
    return true;
  }

  private deleteAt(id: number, key: Uint8Array): boolean {
    const page = this.pager.read(id);
    if (isLeaf(page)) {
      const i = this.lowerBound(page, key);
      if (i === cellCount(page) || compareBytes(cellKey(page, i), key) !== 0) return false;
      const w = this.pager.write(id);
      this.freeOverflow(w, i);
      removeCell(w, i);
      return true;
    }
    const i = this.childIndex(page, key);
    const child = childAt(page, i);
    if (!this.deleteAt(child, key)) return false;
    const c = this.pager.peek(child);
    if (usedBytes(c) < usable(c) / 3) this.rebalance(id, i);
    return true;
  }

  /** Merges an underfull child with a neighbour, or evens the two out if both are too big. */
  private rebalance(parentId: number, i: number): void {
    const parent = this.pager.write(parentId);
    if (cellCount(parent) === 0) return;
    const l = i > 0 ? i - 1 : i;
    const leftId = childAt(parent, l);
    const rightId = childAt(parent, l + 1);
    this.pager.read(leftId === childAt(parent, i) ? rightId : leftId);
    const left = this.pager.write(leftId);
    const right = this.pager.write(rightId);
    const leaves = isLeaf(left);
    const separator = cellKey(parent, l).slice();

    const cells = copyCells(left);
    if (!leaves) cells.push(interiorCell(rightLink(left), separator));
    cells.push(...copyCells(right));

    if (cells.reduce((n, c) => n + c.length + 2, 0) <= usable(left)) {
      const next = rightLink(right);
      rebuild(left, cells);
      setRightLink(left, next);
      if (leaves && next !== 0) setLeftLink(this.pager.write(next), leftId);
      removeCell(parent, l);
      setChildAt(parent, l, leftId);
      this.pager.free(rightId);
      return;
    }

    const at = balancePoint(cells);
    const moved = leaves
      ? shortestSeparator(keyOfLeafCell(cells[at - 1]), keyOfLeafCell(cells[at]))
      : keyOfInteriorCell(cells[at]);
    // Keys vary in length, so the new separator may not fit where the old one did. An
    // underfull page is still a correct page, so in that case leave things as they are.
    if (freeBytes(parent) + separator.length < moved.length) return;
    rebuild(right, cells.slice(leaves ? at : at + 1));
    rebuild(left, cells.slice(0, at));
    if (!leaves) setRightLink(left, u32(cells[at], 0));
    removeCell(parent, l);
    insertCell(parent, l, interiorCell(leftId, moved));
  }

  // -------------------------------------------------------------- overflow chains

  private writeOverflow(value: Uint8Array): Uint8Array {
    const room = this.pager.pageSize - HEADER_SIZE;
    let next = 0;
    // Written back to front so that each page can point at the one after it.
    for (let start = Math.floor((value.length - 1) / room) * room; start >= 0; start -= room) {
      const chunk = value.subarray(start, start + room);
      const id = this.pager.allocate(PageType.Overflow);
      const page = this.pager.write(id);
      setU16(page, 2, chunk.length);
      setRightLink(page, next);
      page.set(chunk, HEADER_SIZE);
      next = id;
    }
    const stub = new Uint8Array(OVERFLOW_STUB);
    setU32(stub, 0, value.length);
    setU32(stub, 4, next);
    return stub;
  }

  private valueAt(page: Page, i: number): Uint8Array {
    const { overflow, bytes } = cellValue(page, i);
    if (!overflow) return bytes;
    const out = new Uint8Array(u32(bytes, 0));
    let at = 0;
    for (let id = u32(bytes, 4); id !== 0; ) {
      const p = this.pager.read(id);
      const n = u16(p, 2);
      out.set(p.subarray(HEADER_SIZE, HEADER_SIZE + n), at);
      at += n;
      id = rightLink(p);
    }
    return out;
  }

  private freeOverflow(page: Page, i: number): void {
    const { overflow, bytes } = cellValue(page, i);
    if (!overflow) return;
    for (let id = u32(bytes, 4); id !== 0; ) {
      const next = rightLink(this.pager.peek(id));
      this.pager.free(id);
      id = next;
    }
  }

  // -------------------------------------------------------------- whole-tree operations

  /** Frees every page, the root included. */
  destroy(): void {
    for (const p of this.pages()) this.pager.free(p.id);
  }

  /** Size guess from one path through the middle of the tree. Costs no counted reads. */
  estimate(): { height: number; leaves: number; entries: number } {
    let page = this.pager.peek(this.root);
    let height = 1;
    let leaves = 1;
    while (!isLeaf(page)) {
      const n = cellCount(page) + 1;
      leaves *= n;
      height++;
      page = this.pager.peek(childAt(page, n >> 1));
    }
    return { height, leaves, entries: leaves * cellCount(page) };
  }

  /** Every page of the tree, level by level from the root, each level left to right. */
  pages(): TreePage[] {
    const out: TreePage[] = [];
    let level: TreePage[] = [{ id: this.root, level: 0, kind: 'leaf', parent: 0 }];
    while (level.length > 0) {
      const next: TreePage[] = [];
      for (const node of level) {
        const page = this.pager.peek(node.id);
        out.push(node);
        if (isLeaf(page)) {
          for (let i = 0; i < cellCount(page); i++) {
            const { overflow, bytes } = cellValue(page, i);
            for (
              let id = overflow ? u32(bytes, 4) : 0;
              id !== 0;
              id = rightLink(this.pager.peek(id))
            )
              out.push({ id, level: node.level + 1, kind: 'overflow', parent: node.id });
          }
        } else {
          node.kind = 'interior';
          for (let i = 0; i <= cellCount(page); i++)
            next.push({
              id: childAt(page, i),
              level: node.level + 1,
              kind: 'leaf',
              parent: node.id,
            });
        }
      }
      level = next;
    }
    return out;
  }

  /** Verifies every structural invariant and returns the number of entries. */
  check(): number {
    const leaves: number[] = [];
    let depth = -1;
    let entries = 0;
    const fail = (id: number, what: string): never => {
      throw new Error(`B+tree ${this.root}, page ${id}: ${what}`);
    };
    const visit = (id: number, level: number, lo: Uint8Array | null, hi: Uint8Array | null) => {
      const page = this.pager.peek(id);
      const n = cellCount(page);
      let used = n * 2;
      for (let i = 0; i < n; i++) {
        const key = cellKey(page, i);
        if (i > 0 && compareBytes(cellKey(page, i - 1), key) >= 0) fail(id, 'keys out of order');
        if (lo && compareBytes(key, lo) < 0) fail(id, 'key below its separator');
        if (hi && compareBytes(key, hi) >= 0) fail(id, 'key at or above its separator');
      }
      for (const c of copyCells(page)) used += c.length;
      if (used !== usedBytes(page)) fail(id, 'free space accounting is wrong');
      if (isLeaf(page)) {
        if (depth === -1) depth = level;
        if (level !== depth) fail(id, 'leaves at different depths');
        leaves.push(id);
        entries += n;
        return;
      }
      if (pageType(page) !== PageType.Interior) fail(id, `unexpected type ${pageType(page)}`);
      for (let i = 0; i <= n; i++) {
        visit(
          childAt(page, i),
          level + 1,
          i === 0 ? lo : cellKey(page, i - 1),
          i === n ? hi : cellKey(page, i),
        );
      }
    };
    visit(this.root, 0, null, null);
    leaves.forEach((id, i) => {
      const page = this.pager.peek(id);
      if (rightLink(page) !== (leaves[i + 1] ?? 0)) fail(id, 'wrong right sibling');
      if (leftLink(page) !== (leaves[i - 1] ?? 0)) fail(id, 'wrong left sibling');
    });
    return entries;
  }
}

/** Where to cut a run of cells so that both sides are as even as possible. */
function balancePoint(cells: readonly Uint8Array[]): number {
  const total = cells.reduce((n, c) => n + c.length + 2, 0);
  let left = 0;
  let best = 1;
  let bestGap = Infinity;
  for (let i = 1; i < cells.length; i++) {
    left += cells[i - 1].length + 2;
    const gap = Math.abs(total - 2 * left);
    if (gap < bestGap) {
      bestGap = gap;
      best = i;
    }
  }
  return best;
}

/**
 * The shortest key that still separates two leaves. Interior pages do not need whole
 * keys, and shorter ones mean more children per page and a shallower tree.
 */
function shortestSeparator(left: Uint8Array, right: Uint8Array): Uint8Array {
  let i = 0;
  while (i < left.length && left[i] === right[i]) i++;
  return right.slice(0, i + 1);
}
