# Vitrine

**A SQL database you can see through.**

Vitrine is a relational database engine written from scratch in TypeScript: storage, B+trees, a cost-based optimizer and transactions, with no runtime dependencies. It comes with a playground that replays a query page by page, so you can watch the database find your data.

![A four-table join plays back: B+tree pages turn blue as they are read, and the plan counts its rows.](docs/media/playback.gif)

Every square is a real page in the database file. The join above reads 83 of them. Without indexes, the same answer takes 306.

## Try it

You need Node 22.18 or newer.

```sh
npm install
npm run dev
```

Then pick an example or write your own SQL. You can:

- **Play, pause and scrub** through every page read and every row, in both directions.
- **Change the plan** by switching off indexes, hash joins or join reordering, or shrink the memory until pages get thrown out and read again.
- **Open any page** and see what each of its bytes is for.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/page-dark.png">
  <img src="docs/media/page-light.png" width="640" alt="Page 90 opened: links to its neighbours, the rows it holds, and its 1,024 bytes coloured as header, slots, free space and cells.">
</picture>

## Does it give the right answers?

The main test is another database. A fuzzer builds random tables, indexes and data, runs the same random SQL on Vitrine and on SQLite, and stops at the first difference. Each query runs under four planner settings, because a plan may change how fast an answer comes but never what it is.

```console
$ npm run fuzz -- --seconds 50 --seed 1 --rounds 100000
830 databases, 73,908 queries under 4 planner settings each, 30,605 writes, 1,509,376 rows compared: no differences
102 runs skipped as too large
```

It has earned its keep. One bug it found: with `ORDER BY a.id, b.x` over a join, the optimizer dropped `b.x`, reasoning that a primary key has no ties left to break. That holds for one table, but a join repeats rows. The fix has [its own test](test/optimizer.test.ts).

`npm test` runs a fixed sample of that comparison, along with tests for the B+tree, the planner, the page format and the playback.

## How it works

```mermaid
flowchart TD
  SQL([SQL text]) --> Parser[Lexer and parser]
  Parser --> Binder["Binder<br>names become columns"]
  Binder --> Optimizer["Optimizer<br>picks the cheapest plan"]
  Stats[(Statistics)] --> Optimizer
  Optimizer --> Executor["Executor<br>pulls rows, one at a time"]
  Executor --> Tree["B+trees<br>tables, indexes, catalog"]
  Tree --> Pager["Pager<br>pages, rollback, buffer pool"]
  Pager -. every page read .-> Playground
  Executor -. every row .-> Playground[Playground]
```

- **One tree for everything.** Tables, indexes and the catalog are all the same B+tree of byte strings. Keys are encoded so that comparing bytes gives the same order as comparing values.
- **A real optimizer.** It keeps histograms and common values, estimates how many rows survive each condition, and searches join orders with dynamic programming. The unit of cost is one page read.
- **An honest replay.** The playground draws what the engine did. The pager and the executor report each page and row as they go, and the page only plays the recording back.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) walks through the design and the decisions behind it, with pointers into the code.

## Use the engine on its own

```ts
import { Database } from './src/engine/index.ts';

const db = Database.create();
db.exec(`
  CREATE TABLE works (id INTEGER PRIMARY KEY, title TEXT, year INTEGER);
  CREATE INDEX works_year ON works (year);
`);
db.query('INSERT INTO works (title, year) VALUES (?, ?)', 'Nocturne in Smoke', 1912);

db.query('SELECT title FROM works WHERE year = ?', 1912).rows; // [['Nocturne in Smoke']]
db.trace('SELECT * FROM works WHERE id = 1').events; // every page read and row, in order

const file = db.export(); // the whole database as bytes
Database.open(file);
```

Integers come back as `bigint`, so all 64 bits survive.

## What it supports

|                |                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------ |
| **Queries**    | `SELECT`, `DISTINCT`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`, `WITH` |
| **Joins**      | inner, left and cross, by index lookup, hash table or nested loop                          |
| **Subqueries** | scalar, `IN`, `EXISTS`, in `FROM`, correlated or not                                       |
| **Changes**    | `INSERT` (also from a query), `UPDATE`, `DELETE`, `BEGIN`, `COMMIT`, `ROLLBACK`            |
| **Schema**     | tables and indexes, with `PRIMARY KEY`, `UNIQUE`, `NOT NULL`, `DEFAULT`                    |
| **Insight**    | `EXPLAIN`, `EXPLAIN ANALYZE`, `ANALYZE`                                                    |

It is a database to learn from, so don't keep your only copy of anything in it. It lives in memory: you save it by exporting its bytes, there is no crash recovery, and one connection uses it at a time. It leaves out `UNION`, right and full joins, window functions, recursive queries, foreign keys, `CHECK` and `ALTER TABLE`. Unlike SQLite, it never converts between text and numbers to compare them.

## How fast is it?

SQLite is more than two decades of careful C, so it wins every time. `npm run bench` measures by how much, with both in memory and 50,000 orders from 5,000 users:

| Task                      |  Vitrine |    SQLite | Ratio |
| ------------------------- | -------: | --------: | ----: |
| Insert 55,000 rows        |   572 ms |     28 ms | 20.1x |
| Find one row by key       | 0.022 ms | 0.0049 ms |  4.6x |
| Find ten rows by index    | 0.032 ms |  0.010 ms |  3.1x |
| Scan and filter all rows  |    27 ms |    1.7 ms | 16.1x |
| Group all rows            |    48 ms |     15 ms |  3.3x |
| Join two tables and group |    55 ms |     19 ms |  2.9x |
| Top ten of all rows       |    24 ms |    1.7 ms | 14.2x |

These are medians from one run on a small cloud machine with Node 22.

## Commands

| Command         | What it does                                                                     |
| --------------- | -------------------------------------------------------------------------------- |
| `npm run dev`   | Starts the playground                                                            |
| `npm test`      | Runs the test suite                                                              |
| `npm run fuzz`  | Compares random databases with SQLite. A failure prints the seed that replays it |
| `npm run bench` | Measures the distance to SQLite                                                  |
| `npm run check` | Lint, types, tests and a short fuzz: everything to run before a commit           |
| `npm run build` | Builds the playground into `dist/site`                                           |

## License

[MIT](LICENSE)
