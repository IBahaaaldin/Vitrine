import { beforeAll, describe, expect, it } from 'vitest';
import { Database, describe as describeNode, inputs, type PlanNode } from '../src/engine/index.ts';

let db: Database;

beforeAll(() => {
  db = Database.create({ pageSize: 1024, poolSize: 64 });
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, city INTEGER);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total INTEGER, status INTEGER);
    CREATE TABLE items (order_id INTEGER, sku INTEGER);
    BEGIN;
  `);
  for (let i = 1; i <= 500; i++) {
    db.query('INSERT INTO customers VALUES (?, ?, ?)', i, `customer ${i}`, i % 50);
  }
  for (let i = 1; i <= 4000; i++) {
    // Nearly every order has status 1. Status 2 is rare, so only 2 is worth an index.
    const status = i % 400 === 0 ? 2 : 1;
    db.query('INSERT INTO orders VALUES (?, ?, ?, ?)', i, (i * 7) % 500, (i * 37) % 1000, status);
    db.query('INSERT INTO items VALUES (?, ?)', i, i % 90);
  }
  db.exec(`
    COMMIT;
    CREATE INDEX orders_customer ON orders (customer_id);
    CREATE INDEX orders_total ON orders (total);
    CREATE INDEX orders_status ON orders (status);
    CREATE INDEX items_order ON items (order_id);
    ANALYZE;
  `);
});

/** The plan as nested titles, leaves included, e.g. "Project(Table scan orders)". */
function shape(sql: string): string {
  const visit = (n: PlanNode): string => {
    const { title, subject } = describeNode(n);
    if (n.k === 'project') return visit(n.input);
    return n.k === 'scan' ? `${title} ${subject}` : `${title}(${inputs(n).map(visit).join(', ')})`;
  };
  return visit(db.trace(sql).plan);
}

describe('access paths', () => {
  it.each([
    ['SELECT * FROM orders WHERE id = 5', 'Rowid seek orders'],
    ['SELECT * FROM orders WHERE total = 5', 'Index seek orders by orders_total'],
    ['SELECT total FROM orders WHERE total < 500', 'Covering index seek orders by orders_total'],
    ['SELECT * FROM orders WHERE total < 500', 'Table scan orders'],
    ['SELECT * FROM orders WHERE status = 2', 'Index seek orders by orders_status'],
    ['SELECT * FROM orders WHERE status = 1', 'Table scan orders'],
    ['SELECT * FROM orders WHERE total + 0 = 5', 'Table scan orders'],
  ])('%s', (sql, expected) => {
    expect(shape(sql)).toBe(expected);
  });
});

describe('ordering', () => {
  it('reads an index instead of sorting when only a few rows are wanted', () => {
    expect(shape('SELECT * FROM orders ORDER BY total DESC LIMIT 5')).toBe(
      'Limit(Index scan, backwards orders by orders_total)',
    );
  });
  it('sorts when all rows are wanted anyway', () => {
    expect(shape('SELECT * FROM orders ORDER BY total')).toBe('Sort(Table scan orders)');
  });
  it('does not take the order of one table for the order of a join', () => {
    const sql = `SELECT c.id, o.total FROM customers c JOIN orders o ON o.customer_id = c.id
                 ORDER BY c.id, o.total LIMIT 20`;
    expect(shape(sql)).toContain('Top-N sort');
  });
});

describe('joins', () => {
  it('starts from the most selective table, however the query is written', () => {
    const plans = [
      `SELECT i.sku FROM items i JOIN orders o ON i.order_id = o.id
       JOIN customers c ON o.customer_id = c.id WHERE c.id = 7`,
      `SELECT i.sku FROM customers c JOIN orders o ON o.customer_id = c.id
       JOIN items i ON i.order_id = o.id WHERE c.id = 7`,
    ].map(shape);
    expect(plans[0]).toBe(plans[1]);
    expect(plans[0]).toMatch(/^Index join\(Index join\(Rowid seek customers c/);
  });
  it('hashes when both sides are read in full', () => {
    expect(
      shape('SELECT c.name, o.total FROM customers c JOIN orders o ON o.customer_id = c.id'),
    ).toMatch(/^Hash join/);
  });
  it('turns an outer join into an inner one when WHERE discards the NULLs', () => {
    const plan = (where: string) =>
      db.trace(`SELECT 1 FROM customers c LEFT JOIN orders o ON o.customer_id = c.id ${where}`);
    const kinds = (t: ReturnType<typeof plan>) =>
      t.nodes.flatMap((n) => (n.k === 'hash' || n.k === 'loop' ? [n.type] : []));
    expect(kinds(plan('WHERE o.total > 10'))).toEqual(['inner']);
    expect(kinds(plan('WHERE o.total IS NULL'))).toEqual(['left']);
    expect(kinds(plan('WHERE COALESCE(o.total, 99) > 10'))).toEqual(['left']);
  });
});

describe('estimates', () => {
  it.each([
    'SELECT * FROM orders WHERE total < 250',
    'SELECT * FROM orders WHERE total BETWEEN 100 AND 200',
    'SELECT * FROM orders WHERE total > 500 AND total <= 530',
    'SELECT * FROM orders WHERE status = 2',
    'SELECT * FROM orders WHERE customer_id = 9',
    'SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id WHERE c.city = 3',
  ])('is within a factor of two for %s', (sql) => {
    const { plan, result } = db.trace(sql);
    expect(plan.rows / result.rows.length).toBeGreaterThan(0.5);
    expect(plan.rows / result.rows.length).toBeLessThan(2);
  });
});

describe('tracing', () => {
  it('accounts for every page read and every row', () => {
    const t = db.trace(
      'SELECT c.name FROM customers c JOIN orders o ON o.customer_id = c.id WHERE o.total = 5',
    );
    const pages = t.events.filter((e) => e.k === 'page');
    expect(pages).toHaveLength(t.io.reads);
    expect(pages.filter((e) => e.hit)).toHaveLength(t.io.hits);
    expect(t.stats.reduce((n, s) => n + s.reads, 0)).toBe(t.io.reads);
    expect(t.stats[t.plan.id].rows).toBe(t.result.rows.length);
  });
  it('stops reading once LIMIT is satisfied', () => {
    const all = db.trace('SELECT * FROM orders').io.reads;
    expect(db.trace('SELECT * FROM orders LIMIT 3').io.reads).toBeLessThan(all / 10);
  });
});

it('gives up on a runaway join, counting the rows it rejects', () => {
  const db = Database.create();
  db.exec('CREATE TABLE t (a INTEGER)');
  db.exec(`INSERT INTO t VALUES ${Array.from({ length: 200 }, (_, i) => `(${i})`).join(', ')}`);
  const sql = 'SELECT * FROM t x, t y, t z WHERE x.a + y.a + z.a < 0';
  expect(() => db.trace(sql, { maxWork: 100_000 })).toThrow('too much work');
  expect(db.trace('SELECT COUNT(*) FROM t', { maxWork: 200 }).result.rows).toEqual([[200n]]);
  expect(() => db.trace('SELECT COUNT(*) FROM t', { maxWork: 199 })).toThrow('too much work');
});
