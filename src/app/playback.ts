import type { Trace, TraceEvent } from '../engine/index.ts';

/**
 * The state of a query at one moment. Moving forward applies events one by one, and moving
 * back starts over, which even for the longest traces takes a few milliseconds.
 */
export class Playback {
  readonly events: readonly TraceEvent[];
  /** How many events have happened. */
  at = 0;
  /** Rows produced so far, by node id. */
  rows: number[] = [];
  /** Pages read so far, by node id. */
  reads: number[] = [];
  /** Reads per page. */
  pages = new Map<number, number>();
  /** Pages in memory, least recently used first. */
  cached = new Set<number>();
  misses = 0;
  hits = 0;
  private readonly nodes: number;
  private readonly poolSize: number;

  constructor(trace: Pick<Trace, 'events' | 'nodes'>, poolSize: number) {
    this.events = trace.events;
    this.nodes = trace.nodes.length;
    this.poolSize = poolSize;
    this.reset();
  }

  private reset(): void {
    this.at = 0;
    this.rows = new Array(this.nodes).fill(0);
    this.reads = new Array(this.nodes).fill(0);
    this.pages.clear();
    this.cached.clear();
    this.misses = 0;
    this.hits = 0;
  }

  get length(): number {
    return this.events.length;
  }

  /** The event that just happened. */
  get current(): TraceEvent | null {
    return this.events[this.at - 1] ?? null;
  }

  seek(to: number): void {
    const target = Math.min(Math.max(Math.round(to), 0), this.length);
    if (target < this.at) this.reset();
    while (this.at < target) this.apply(this.events[this.at++]);
  }

  private apply(e: TraceEvent): void {
    if (e.k === 'row') {
      this.rows[e.node]++;
      return;
    }
    this.reads[e.node]++;
    this.pages.set(e.page, (this.pages.get(e.page) ?? 0) + 1);
    if (e.hit) this.hits++;
    else this.misses++;
    // The same LRU rule as the pager, so that evictions show up when they happened.
    this.cached.delete(e.page);
    this.cached.add(e.page);
    if (this.cached.size > this.poolSize) {
      this.cached.delete(this.cached.values().next().value!);
    }
  }
}

export interface Bin {
  misses: number;
  hits: number;
  rows: number;
}

/** Counts events in equal slices of the timeline, for drawing it. */
export function timeline(events: readonly TraceEvent[], slices: number): Bin[] {
  const n = Math.max(1, Math.min(slices, events.length));
  const bins = Array.from({ length: n }, (): Bin => ({ misses: 0, hits: 0, rows: 0 }));
  events.forEach((e, i) => {
    const bin = bins[Math.floor((i * n) / events.length)];
    if (e.k === 'row') bin.rows++;
    else if (e.hit) bin.hits++;
    else bin.misses++;
  });
  return bins;
}
