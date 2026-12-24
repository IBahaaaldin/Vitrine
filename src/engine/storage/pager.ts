import { SqlError } from '../errors.ts';
import { initPage, type Page, PageType, setU32, u32 } from './page.ts';

const MAGIC = new TextEncoder().encode('Vitrine1');
const PAGE_SIZE_AT = 8;
const FREE_HEAD_AT = 12;

export interface IoStats {
  /** Pages asked for, whether or not they were cached. */
  reads: number;
  /** Reads that found the page in the buffer pool. */
  hits: number;
  writes: number;
  evictions: number;
}

export type PageObserver = (page: number, hit: boolean) => void;

interface Journal {
  /** Page images from before this level first changed them. */
  before: Map<number, Page>;
  pageCount: number;
}

/**
 * Hands out pages by number, and is the only thing that touches them.
 *
 * It does three jobs: allocation (with a free list), rollback (a stack of undo journals,
 * so a failing statement can be undone inside a transaction), and buffer pool accounting.
 *
 * The buffer pool is a model. The "disk" is already an array in memory, so the pool
 * tracks which pages *would* be cached under LRU, without copying bytes around.
 */
export class Pager {
  readonly pageSize: number;
  poolSize: number;
  observer: PageObserver | null = null;
  stats: IoStats = { reads: 0, hits: 0, writes: 0, evictions: 0 };

  private pages: Page[];
  private journals: Journal[] = [];
  /** A Map iterates in insertion order, which makes re-inserting on access an LRU list. */
  private pool = new Map<number, true>();
  /** The page at the front of that list, which bulk inserts ask for again and again. */
  private latest = -1;

  private constructor(pages: Page[], pageSize: number, poolSize: number) {
    this.pages = pages;
    this.pageSize = pageSize;
    this.poolSize = poolSize;
  }

  static create(pageSize: number, poolSize: number): Pager {
    if (pageSize < 512 || pageSize > 32768 || (pageSize & (pageSize - 1)) !== 0) {
      throw new SqlError('page size must be a power of two between 512 and 32768');
    }
    const header = new Uint8Array(pageSize);
    header.set(MAGIC);
    setU32(header, PAGE_SIZE_AT, pageSize);
    return new Pager([header], pageSize, poolSize);
  }

  static open(file: Uint8Array, poolSize: number): Pager {
    if (file.length < 512 || MAGIC.some((b, i) => file[i] !== b)) {
      throw new SqlError('not a Vitrine database');
    }
    const pageSize = u32(file, PAGE_SIZE_AT);
    if (pageSize < 512 || file.length % pageSize !== 0) {
      throw new SqlError('database file is truncated or corrupt');
    }
    const pages: Page[] = [];
    for (let at = 0; at < file.length; at += pageSize) pages.push(file.slice(at, at + pageSize));
    return new Pager(pages, pageSize, poolSize);
  }

  get pageCount(): number {
    return this.pages.length;
  }

  /** Reads a page as a query would: counted, and moved to the front of the pool. */
  read(id: number): Page {
    const page = this.peek(id);
    this.stats.reads++;
    const hit = this.touch(id);
    if (hit) this.stats.hits++;
    this.observer?.(id, hit);
    return page;
  }

  /** Reads a page off the record, for planning, inspection and integrity checks. */
  peek(id: number): Page {
    const page = this.pages[id];
    if (!page) throw new Error(`page ${id} does not exist`);
    return page;
  }

  /** Returns a page for modification, first saving what a rollback would need. */
  write(id: number): Page {
    const page = this.peek(id);
    const journal = this.journals.at(-1);
    if (journal && id < journal.pageCount && !journal.before.has(id)) {
      journal.before.set(id, page.slice());
    }
    this.stats.writes++;
    this.touch(id);
    return page;
  }

  private touch(id: number): boolean {
    if (id === this.latest) return true;
    this.latest = id;
    const hit = this.pool.delete(id);
    this.pool.set(id, true);
    if (this.pool.size > this.poolSize) {
      this.pool.delete(this.pool.keys().next().value!);
      this.stats.evictions++;
    }
    return hit;
  }

  /** Empties the buffer pool, so that the next query starts cold. */
  dropCache(): void {
    this.pool.clear();
    this.latest = -1;
  }

  allocate(type: number): number {
    const head = u32(this.peek(0), FREE_HEAD_AT);
    if (head !== 0) {
      setU32(this.write(0), FREE_HEAD_AT, u32(this.peek(head), 8));
      initPage(this.write(head), type);
      return head;
    }
    const page = new Uint8Array(this.pageSize);
    initPage(page, type);
    this.pages.push(page);
    this.stats.writes++;
    return this.pages.length - 1;
  }

  free(id: number): void {
    const page = this.write(id);
    initPage(page, PageType.Free);
    setU32(page, 8, u32(this.peek(0), FREE_HEAD_AT));
    setU32(this.write(0), FREE_HEAD_AT, id);
    this.pool.delete(id);
    this.latest = -1;
  }

  freePages(): number[] {
    const out: number[] = [];
    for (let id = u32(this.peek(0), FREE_HEAD_AT); id !== 0; id = u32(this.peek(id), 8)) {
      if (out.length > this.pages.length) throw new Error('free list has a cycle');
      out.push(id);
    }
    return out;
  }

  // -------------------------------------------------------------- transactions

  get depth(): number {
    return this.journals.length;
  }

  begin(): void {
    this.journals.push({ before: new Map(), pageCount: this.pages.length });
  }

  commit(): void {
    const done = this.journals.pop();
    if (!done) throw new Error('commit without begin');
    const outer = this.journals.at(-1);
    if (!outer) return;
    // The outer level may still roll back, so it inherits images it does not have yet.
    for (const [id, image] of done.before) {
      if (id < outer.pageCount && !outer.before.has(id)) outer.before.set(id, image);
    }
  }

  rollback(): void {
    const undo = this.journals.pop();
    if (!undo) throw new Error('rollback without begin');
    for (const [id, image] of undo.before) this.pages[id] = image;
    this.pages.length = undo.pageCount;
    for (const id of this.pool.keys()) if (id >= undo.pageCount) this.pool.delete(id);
    this.latest = -1;
  }

  export(): Uint8Array {
    const out = new Uint8Array(this.pages.length * this.pageSize);
    this.pages.forEach((p, i) => {
      out.set(p, i * this.pageSize);
    });
    return out;
  }
}
