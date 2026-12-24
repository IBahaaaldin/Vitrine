import { DatabaseSync } from 'node:sqlite';
import { Database } from '../src/engine/index.ts';

/*
 * npm run bench
 *
 * The same work on Vitrine and on SQLite, both in memory and in this process. SQLite is
 * more than two decades of C, so the point is not to win but to know the distance.
 */
const ROWS = 50_000;

const median = (times: number[]) => times.sort((a, b) => a - b)[times.length >> 1];

/** Median milliseconds per call, over at least five calls and a third of a second. */
function time(work: () => unknown): number {
  work();
  const times: number[] = [];
  const stop = performance.now() + 330;
  while (times.length < 5 || performance.now() < stop) {
    const start = performance.now();
    work();
    times.push(performance.now() - start);
  }
  return median(times);
}

const vitrine = Database.create({ pageSize: 4096, poolSize: 4096 });
const sqlite = new DatabaseSync(':memory:');
const both = (sql: string) => {
  vitrine.exec(sql);
  sqlite.exec(sql);
};

both('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, city INTEGER)');
both('CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, total INTEGER, note TEXT)');

const values = (from: number, to: number, row: (i: number) => string) =>
  Array.from({ length: to - from }, (_, i) => `(${row(from + i)})`).join(', ');
const hash = (i: number) => (i * 2_654_435_761) % 4_294_967_296;

const load: string[] = [];
for (let i = 0; i < ROWS / 10; i += 500) {
  load.push(
    `INSERT INTO users VALUES ${values(i, i + 500, (n) => `${n}, 'user ${n}', ${hash(n) % 100}`)}`,
  );
}
for (let i = 0; i < ROWS; i += 500) {
  load.push(
    `INSERT INTO orders VALUES ${values(i, i + 500, (n) => `${n}, ${hash(n) % (ROWS / 10)}, ${hash(n + 7) % 1000}, 'order number ${n}'`)}`,
  );
}
const once = (run: (sql: string) => void) => {
  const start = performance.now();
  run('BEGIN');
  for (const sql of load) run(sql);
  run('COMMIT');
  return performance.now() - start;
};

const table: [string, number, number][] = [
  [
    `Insert ${(ROWS * 1.1).toLocaleString('en-US')} rows`,
    once((s) => vitrine.exec(s)),
    once((s) => sqlite.exec(s)),
  ],
];
both('CREATE INDEX orders_user ON orders (user_id)');
both('ANALYZE');

const queries: [string, string][] = [
  ['Find one row by key', 'SELECT * FROM orders WHERE id = 31337'],
  ['Find ten rows by index', 'SELECT * FROM orders WHERE user_id = 4242'],
  ['Scan and filter all rows', 'SELECT COUNT(*) FROM orders WHERE total < 100'],
  ['Group all rows', 'SELECT total, COUNT(*), SUM(id) FROM orders GROUP BY total'],
  [
    'Join two tables and group',
    'SELECT u.city, SUM(o.total) FROM orders o JOIN users u ON u.id = o.user_id GROUP BY u.city',
  ],
  ['Top ten of all rows', 'SELECT id, total FROM orders ORDER BY total DESC, id LIMIT 10'],
];
for (const [name, sql] of queries) {
  const theirs = () => sqlite.prepare(sql).all();
  if (vitrine.query(sql).rows.length !== theirs().length) throw new Error(`results differ: ${sql}`);
  table.push([name, time(() => vitrine.query(sql)), time(theirs)]);
}

const ms = (n: number) => `${n < 10 ? n.toPrecision(2) : Math.round(n)} ms`;
console.log('| Task | Vitrine | SQLite | Ratio |\n| --- | ---: | ---: | ---: |');
for (const [name, ours, theirs] of table) {
  console.log(`| ${name} | ${ms(ours)} | ${ms(theirs)} | ${(ours / theirs).toFixed(1)}x |`);
}
