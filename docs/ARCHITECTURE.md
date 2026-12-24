# How Vitrine works

This is a tour of the engine from the bottom up, and of the decisions that shaped it. The whole engine is about 6,000 lines in [`src/engine`](../src/engine). Each section names the files to read alongside it.

## Values

[`value.ts`](../src/engine/value.ts)

`INTEGER` is a JavaScript `bigint`, `REAL` is a `number` and `TEXT` is a `string`. That keeps `7 / 2` and `7.0 / 2` apart at runtime and gives integers all 64 bits, at the price of slower arithmetic.

Text sorts by code point. JavaScript's `<` compares UTF-16 units, which puts some emoji before characters they should follow. The B+tree sorts by UTF-8 bytes, so using `<` would have made a sort and an index scan return different orders.

## Pages

[`storage/page.ts`](../src/engine/storage/page.ts)

Everything lives in fixed-size _slotted pages_:

```text
0        16              slots grow →          ← cells grow            pageSize
┌────────┬────┬────┬────┬─────────────────────┬────────┬────────┬────────┐
│ header │ s0 │ s1 │ s2 │     free space      │ cell 2 │ cell 0 │ cell 1 │
└────────┴────┴────┴────┴─────────────────────┴────────┴────────┴────────┘
```

Slots are kept in key order, while cells stay where they landed. Inserting in the middle moves a few 2-byte slots and no data. The page inspector in the playground shows exactly this, byte by byte.

## Keys that sort themselves

[`storage/bytes.ts`](../src/engine/storage/bytes.ts)

Keys use an _order-preserving_ encoding: comparing two encoded keys byte by byte gives the same answer as comparing the values. The tree therefore needs to know nothing about types, and an index on three columns is no harder than one on a single column. Finding every key with a given prefix becomes a range scan.

Rows use a second, compact encoding, since nobody compares them.

## One B+tree for everything

[`storage/btree.ts`](../src/engine/storage/btree.ts), [`catalog.ts`](../src/engine/catalog.ts)

A table is a tree from row id to row. An index is a tree whose keys end in the row id. The catalog, which lists the tables and indexes, is a tree at page 1.

- **The root never moves.** When it splits, its contents go down a level, so nothing that points at a tree ever needs updating.
- **Separators are shortened.** Interior pages hold the shortest key that still tells two leaves apart. Shorter keys mean more children per page and a shallower tree.
- **Leaves are linked both ways**, so a range scan can run in either direction. That is how `ORDER BY year DESC` can use an ascending index.
- **Long values overflow** into a chain of their own pages.

`check()` walks every tree and verifies the order of keys, the links, the depth and the free list. The fuzzer calls it after every batch of writes.

## Rollback

[`storage/pager.ts`](../src/engine/storage/pager.ts)

The pager is the only thing that hands out pages. Before a page is first changed, it saves a copy in an undo journal. `ROLLBACK` puts the copies back.

Journals nest. Each statement gets its own inside the transaction's, so when row 500 of an `INSERT` breaks a `UNIQUE` index, the 499 before it disappear while the transaction carries on.

The buffer pool is a model. The "disk" is already memory, so the pool only tracks which pages _would_ be cached under a least-recently-used policy. Those are the numbers the optimizer reasons about and the playground draws.

## From text to plan

[`sql/`](../src/engine/sql), [`plan/bind.ts`](../src/engine/plan/bind.ts)

The parser is written by hand, using recursive descent with precedence climbing for expressions. The binder then resolves every name to a numbered column and reports mistakes with their position in the text, which the editor uses to mark the exact word.

## Choosing a plan

[`plan/optimizer.ts`](../src/engine/plan/optimizer.ts), [`plan/stats.ts`](../src/engine/plan/stats.ts), [`plan/cost.ts`](../src/engine/plan/cost.ts)

`ANALYZE` stores, per column, the number of distinct values, up to twelve common values with their frequencies, and a 32-bucket histogram. From those the optimizer estimates how many rows survive each condition.

Costs are counted in **page reads**. CPU work is priced so low that it only decides between plans that read similar numbers of pages. Repeated lookups are cheaper than they look, because they revisit pages that are still in memory, until the table outgrows the pool. `pagesFetched` models that curve.

Joins are ordered with dynamic programming over sets of tables: find the best way to join every pair, then every three, and so on. For each set, two kinds of winner survive: the cheapest, and the cheapest that already comes out in the order the query wants. An index scan that looks expensive can win in the end because it saves a sort, and even more so with a `LIMIT`.

A few rewrites happen on the way:

- A `LEFT JOIN` becomes an inner join when a later condition would reject the unmatched rows anyway, which lets it take part in reordering.
- An index that holds every column a query needs is read on its own, without touching the table.
- `ORDER BY … LIMIT n` keeps a heap of `n` rows instead of sorting everything.

## Running it

[`exec/operators.ts`](../src/engine/exec/operators.ts), [`exec/compile.ts`](../src/engine/exec/compile.ts)

Execution is pull-based, known as the Volcano model. Each operator hands out one row at a time and asks its inputs for more only when it needs to, so a `LIMIT` stops all the work below it simply by not asking again.

Expressions are compiled to closures once per query. There is no separate operator for an index join: it is a nested loop that publishes the outer row, with an index scan beneath it that reads its search key from there. Correlated subqueries use the same mechanism.

## Recording a run

[`database.ts`](../src/engine/database.ts), [`app/playback.ts`](../src/app/playback.ts)

`trace()` wraps each operator from the outside and listens to the pager. The operators don't know they are being watched, and `EXPLAIN ANALYZE` uses the same hook. The result is a flat list of events: this node read that page, this node passed on that row.

The playground never runs the query again to show you a moment of it. It counts through the list up to where you are, which is why scrubbing backwards is as easy as forwards. To know which pages are in memory at that moment, it repeats the pool's eviction rule, and a test checks that both agree.

## Testing against SQLite

[`test/support/differential.ts`](../test/support/differential.ts), [`scripts/fuzz.ts`](../scripts/fuzz.ts)

Hand-written tests cover the cases you think of. The differential fuzzer covers the rest: it generates a schema, data and SQL, and expects the same rows from both engines, in the same order wherever `ORDER BY` decides it.

- **Four planner settings per query.** A rarely chosen plan gets tested as often as a common one.
- **A shared dialect.** The generator avoids places where the two differ on purpose, such as comparing text with numbers.
- **Everything follows from the seed**, so any failure can be replayed with one command. Even the limits on oversized queries count rows, not seconds.
