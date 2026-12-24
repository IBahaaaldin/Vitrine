import type { IndexInfo, TableInfo } from './catalog.ts';
import type { Database } from './database.ts';
import { decodeKey, decodeRecord, decodeRowid } from './storage/bytes.ts';
import {
  cell,
  cellCount,
  cellKey,
  cellValue,
  childAt,
  HEADER_SIZE,
  leftLink,
  PageType,
  pageType,
  rightLink,
  u16,
  u32,
} from './storage/page.ts';
import type { Value } from './value.ts';

export type RegionKind = 'header' | 'slots' | 'free' | 'cell' | 'dead' | 'data';

/** A run of bytes with one purpose. A page's regions cover it exactly, without gaps. */
export interface Region {
  kind: RegionKind;
  start: number;
  end: number;
  /** For cells, the slot that points here. */
  slot: number | null;
}

export interface CellView {
  slot: number;
  /** Decoded key: index columns and then the rowid, or just the rowid in a table. */
  key: Value[];
  /** The row, for a table's leaf. */
  row: Value[] | null;
  /** The page an interior cell leads to. */
  child: number | null;
  /** The row's bytes continue on overflow pages. */
  overflow: boolean;
}

export interface PageView {
  id: number;
  type: 'header' | 'leaf' | 'interior' | 'overflow' | 'free';
  bytes: Uint8Array;
  regions: Region[];
  cells: CellView[];
  /** Interior pages: where keys at or above the last separator go. */
  lastChild: number | null;
  left: number | null;
  right: number | null;
}

const TYPE_NAMES = ['header', 'leaf', 'interior', 'overflow', 'free'] as const;

/** Takes a page apart for display, without counting as a read. */
export function inspectPage(
  db: Database,
  id: number,
  owner: { table: TableInfo; index: IndexInfo | null } | null,
): PageView {
  const page = db.pager.peek(id);
  const type = id === 0 ? 'header' : TYPE_NAMES[pageType(page)];
  const link = (n: number) => (n === 0 ? null : n);
  const view: PageView = {
    id,
    type,
    bytes: page.slice(),
    regions: [{ kind: 'header', start: 0, end: HEADER_SIZE, slot: null }],
    cells: [],
    lastChild: null,
    left: null,
    right: null,
  };
  if (type !== 'leaf' && type !== 'interior') {
    const end = type === 'overflow' ? HEADER_SIZE + u16(page, 2) : HEADER_SIZE;
    if (type === 'overflow') {
      view.right = link(rightLink(page));
      view.regions.push({ kind: 'data', start: HEADER_SIZE, end, slot: null });
    }
    view.regions.push({ kind: 'free', start: end, end: page.length, slot: null });
    return withoutEmpty(view);
  }

  const n = cellCount(page);
  const leaf = pageType(page) === PageType.Leaf;
  if (leaf) {
    view.left = link(leftLink(page));
    view.right = link(rightLink(page));
  } else {
    view.lastChild = childAt(page, n);
  }
  const spans: Region[] = [];
  for (let i = 0; i < n; i++) {
    const c = cell(page, i);
    const start = c.byteOffset - page.byteOffset;
    spans.push({ kind: 'cell', start, end: start + c.length, slot: i });
    view.cells.push({
      slot: i,
      key: decodeOwnerKey(cellKey(page, i), leaf, owner),
      row: null,
      child: leaf ? null : u32(c, 0),
      overflow: false,
    });
    if (!leaf) continue;
    const { overflow, bytes } = cellValue(page, i);
    view.cells[i].overflow = overflow;
    if (owner && !owner.index && !overflow) {
      const row = decodeRecord(bytes);
      if (owner.table.rowidColumn >= 0) {
        row[owner.table.rowidColumn] = decodeRowid(cellKey(page, i));
      }
      view.cells[i].row = row;
    }
  }

  const slotsEnd = HEADER_SIZE + n * 2;
  view.regions.push({ kind: 'slots', start: HEADER_SIZE, end: slotsEnd, slot: null });
  let at = u16(page, 4);
  view.regions.push({ kind: 'free', start: slotsEnd, end: at, slot: null });
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    // Space left behind by a removed cell, until the page is next compacted.
    view.regions.push({ kind: 'dead', start: at, end: span.start, slot: null }, span);
    at = span.end;
  }
  view.regions.push({ kind: 'dead', start: at, end: page.length, slot: null });
  return withoutEmpty(view);
}

function withoutEmpty(view: PageView): PageView {
  view.regions = view.regions.filter((r) => r.end > r.start);
  return view;
}

/**
 * Decodes a key for display. Separators in interior pages were cut short; padding one with
 * zeros gives the smallest key it stands for, which is exactly what it separates.
 */
function decodeOwnerKey(
  key: Uint8Array,
  leaf: boolean,
  owner: { table: TableInfo; index: IndexInfo | null } | null,
): Value[] {
  const padded = new Uint8Array(key.length + 16);
  padded.set(key);
  if (!owner?.index) return [decodeRowid(padded, 0)];
  const values = decodeKey(padded, owner.index.columns.length, key.length);
  return leaf ? [...values, decodeRowid(key)] : values;
}
