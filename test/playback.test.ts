import { describe, expect, it } from 'vitest';
import { openMuseum } from '../src/app/dataset.ts';
import { exhibits } from '../src/app/exhibits.ts';
import { Playback, timeline } from '../src/app/playback.ts';
import { parseScript, type Trace } from '../src/engine/index.ts';

function traceOf(sql: string, poolSize = 64): Trace {
  const db = openMuseum(poolSize);
  const statements = parseScript(sql).map((s) => s.text);
  for (const s of statements.slice(0, -1)) db.query(s);
  return db.trace(statements.at(-1)!);
}

const sqlOf = (id: string) => exhibits.find((e) => e.id === id)!.sql;

describe('playback', () => {
  it.each(exhibits.map((e) => [e.title, e] as const))(
    'of "%s" ends where the query did',
    (_, e) => {
      const poolSize = e.poolSize ?? 64;
      const trace = traceOf(e.sql, poolSize);
      const p = new Playback(trace, poolSize);
      p.seek(p.length);
      expect(p.hits).toBe(trace.io.hits);
      expect(p.hits + p.misses).toBe(trace.io.reads);
      expect(p.rows).toEqual(trace.stats.map((s) => s.rows));
      // Every hit must be on a page the playback also believes is in memory.
      p.seek(0);
      for (const event of trace.events) {
        if (event.k === 'page') expect(p.cached.has(event.page)).toBe(event.hit);
        p.seek(p.at + 1);
      }
    },
  );

  it('gives the same state whichever way it gets there', () => {
    const trace = traceOf(sqlOf('join-index'));
    const a = new Playback(trace, 64);
    const b = new Playback(trace, 64);
    a.seek(100);
    b.seek(b.length);
    b.seek(100);
    expect(b.rows).toEqual(a.rows);
    expect([...b.cached]).toEqual([...a.cached]);
    expect(b.pages).toEqual(a.pages);
  });

  it('draws every event exactly once', () => {
    const { events } = traceOf(sqlOf('join-index'));
    const total = timeline(events, 37).reduce((n, b) => n + b.misses + b.hits + b.rows, 0);
    expect(total).toBe(events.length);
  });
});

describe('exhibits show what their captions say', () => {
  const access = (id: string) =>
    traceOf(exhibits.find((e) => e.id === id)!.sql).nodes.flatMap((n) =>
      n.k === 'scan' ? [`${n.table.name}:${n.access}`] : [],
    );
  it.each([
    ['one-row', ['works:table']],
    ['no-index', ['works:table']],
    ['index', ['works:index']],
    ['covering', ['works:covering']],
    ['ignored', ['works:table']],
    ['join-index', ['artists:table', 'works:index', 'loans:index', 'museums:table']],
    ['top-five', ['works:index']],
  ])('%s', (id, expected) => {
    expect(access(id)).toEqual(expected);
  });
  it('and Tapestry, unlike oil on canvas, is worth the index', () => {
    const sql = exhibits.find((e) => e.id === 'ignored')!.sql.replace('Oil on canvas', 'Tapestry');
    expect(traceOf(sql).nodes.some((n) => n.k === 'scan' && n.access === 'index')).toBe(true);
  });
  it('and more memory cures the thrashing', () => {
    const { sql, poolSize } = exhibits.find((e) => e.id === 'thrashing')!;
    const small = traceOf(sql, poolSize);
    const large = traceOf(sql, 256);
    const misses = (t: Trace) => t.io.reads - t.io.hits;
    const distinct = new Set(small.events.flatMap((e) => (e.k === 'page' ? [e.page] : []))).size;
    expect(misses(small)).toBeGreaterThan(distinct);
    expect(misses(large)).toBe(distinct);
  });
});
