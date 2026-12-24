/*
 * The unit of cost is one page read. CPU work is priced relative to that, low enough that
 * it only decides between plans that touch similar numbers of pages.
 */
export const CPU = {
  /** Producing one row. */
  row: 0.01,
  /** Evaluating one condition. */
  condition: 0.0025,
  /** Adding one row to a hash table. */
  build: 0.015,
  /** Searching a page that is already in memory. */
  visit: 0.02,
  /** One comparison while sorting. */
  compare: 0.004,
} as const;

/**
 * Pages actually read when `probes` random lookups land on `pages` pages and `pool` of
 * them fit in memory. Lookups revisit pages, so this is well below `probes`, until the
 * pages no longer fit and revisits start to miss.
 */
export function pagesFetched(probes: number, pages: number, pool: number): number {
  if (pages <= 0) return 0;
  const touched = pages * (1 - Math.exp(-probes / pages));
  if (pages <= pool) return touched;
  return touched + (probes - touched) * (1 - pool / pages);
}
