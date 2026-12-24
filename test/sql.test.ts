import { beforeEach, describe, expect, it } from 'vitest';
import { Database, SqlError } from '../src/engine/index.ts';

let db: Database;
const rows = (sql: string, ...params: (string | number | bigint | null)[]) =>
  db.query(sql, ...params).rows;
const failure = (sql: string): SqlError => {
  try {
    db.exec(sql);
  } catch (e) {
    if (e instanceof SqlError) return e;
    throw e;
  }
  throw new Error(`expected an error from: ${sql}`);
};

beforeEach(() => {
  db = Database.create({ pageSize: 512 });
  db.exec(`
    CREATE TABLE artists (id INTEGER PRIMARY KEY, name TEXT NOT NULL, born INTEGER);
    CREATE TABLE works (
      id INTEGER PRIMARY KEY, artist_id INTEGER, title TEXT UNIQUE, price REAL DEFAULT 10.0
    );
    INSERT INTO artists VALUES (1, 'Ada', 1815), (2, 'Bo', NULL), (3, 'Cy', 1901);
    INSERT INTO works (artist_id, title, price)
      VALUES (1, 'Engine', 40.5), (1, 'Notes', 12.0), (3, 'Loom', NULL);
  `);
});

describe('values', () => {
  it('keeps integers exact and apart from reals', () => {
    expect(rows('SELECT 7 / 2, 7.0 / 2, 7 % 3, 1 / 0')).toEqual([[3n, 3.5, 1n, null]]);
    expect(rows('SELECT 9223372036854775807 - 1')).toEqual([[9223372036854775806n]]);
    expect(rows('SELECT 9223372036854775807 + 1')).toEqual([[2 ** 63]]);
  });

  it('follows three-valued logic', () => {
    expect(rows('SELECT NULL = NULL, NULL IS NULL, NULL AND 0, NULL OR 1')).toEqual([
      [null, 1n, 0n, 1n],
    ]);
    expect(rows('SELECT 1 IN (2, NULL), 1 NOT IN (2, NULL), 1 IN (1, NULL)')).toEqual([
      [null, null, 1n],
    ]);
  });

  it('binds parameters', () => {
    expect(rows('SELECT name FROM artists WHERE id = ? OR name = ?', 1, 'Cy')).toEqual([
      ['Ada'],
      ['Cy'],
    ]);
    expect(() => db.query('SELECT ?')).toThrow('expected 1 parameters, got 0');
  });
});

describe('queries', () => {
  it('fills outer joins with NULL, then filters', () => {
    expect(
      rows(`SELECT a.name, COUNT(w.id) FROM artists a LEFT JOIN works w ON w.artist_id = a.id
            GROUP BY a.name ORDER BY a.name`),
    ).toEqual([
      ['Ada', 2n],
      ['Bo', 0n],
      ['Cy', 1n],
    ]);
    expect(
      rows(`SELECT a.name FROM artists a LEFT JOIN works w ON w.artist_id = a.id
            WHERE w.id IS NULL`),
    ).toEqual([['Bo']]);
  });

  it('resolves CTEs, and lets them shadow nothing they should not', () => {
    expect(
      rows(`WITH artists AS (SELECT * FROM artists WHERE born > 1900),
                 named AS (SELECT name FROM artists)
            SELECT * FROM named`),
    ).toEqual([['Cy']]);
  });

  it('runs correlated subqueries at any depth', () => {
    expect(
      rows(`SELECT name FROM artists a WHERE EXISTS (
              SELECT 1 FROM works w WHERE w.artist_id = a.id AND w.price = (
                SELECT MAX(price) FROM works x WHERE x.artist_id = a.id))`),
    ).toEqual([['Ada']]);
  });

  it('aggregates nothing into one row, but no groups into none', () => {
    expect(rows('SELECT COUNT(*), SUM(price) FROM works WHERE id > 99')).toEqual([[0n, null]]);
    expect(rows('SELECT artist_id FROM works WHERE id > 99 GROUP BY artist_id')).toEqual([]);
  });
});

describe('writes', () => {
  it('applies defaults and assigns rowids', () => {
    db.exec("INSERT INTO works (title) VALUES ('Untitled')");
    expect(rows("SELECT id, price FROM works WHERE title = 'Untitled'")).toEqual([[4n, 10]]);
  });

  it('undoes a statement that fails halfway', () => {
    expect(failure("INSERT INTO works (title) VALUES ('New'), ('Loom')").message).toBe(
      'duplicate value for works.title',
    );
    expect(rows('SELECT COUNT(*) FROM works')).toEqual([[3n]]);
    db.check();
  });

  it('keeps earlier work when a later statement in a transaction fails', () => {
    db.exec("BEGIN; INSERT INTO artists VALUES (9, 'Di', 1950)");
    failure("INSERT INTO artists VALUES (9, 'Eve', 1960)");
    db.exec('COMMIT');
    expect(rows('SELECT name FROM artists WHERE id = 9')).toEqual([['Di']]);
  });

  it('rolls back schema changes too', () => {
    db.exec('BEGIN; CREATE TABLE temp (x INTEGER); DROP TABLE works; ROLLBACK');
    expect(failure('SELECT * FROM temp').message).toBe('no such table: temp');
    expect(rows('SELECT COUNT(*) FROM works')).toEqual([[3n]]);
    db.check();
  });

  it('updates each row once, even when the update moves it ahead of the scan', () => {
    db.exec('CREATE INDEX by_born ON artists (born)');
    db.exec('UPDATE artists SET born = born + 100 WHERE born > 0');
    expect(rows('SELECT born FROM artists WHERE born > 0 ORDER BY born')).toEqual([
      [1915n],
      [2001n],
    ]);
    db.check();
  });

  it('enforces types and NOT NULL', () => {
    expect(failure("INSERT INTO artists VALUES (4, 'X', 'old')").message).toBe(
      'cannot store TEXT value in INTEGER column "born"',
    );
    expect(failure('INSERT INTO artists VALUES (4, NULL, 1)').message).toBe(
      'artists.name cannot be NULL',
    );
  });

  it('frees every page of a dropped table', () => {
    const big = 'x'.repeat(2000);
    db.exec('CREATE TABLE blobs (body TEXT)');
    for (let i = 0; i < 20; i++) db.query('INSERT INTO blobs VALUES (?)', big + i);
    expect(rows('SELECT DISTINCT LENGTH(body) FROM blobs')).toEqual([[2001n], [2002n]]);
    const before = db.pager.freePages().length;
    db.exec('DROP TABLE blobs');
    expect(db.pager.freePages().length).toBeGreaterThan(before + 80);
    db.check();
  });
});

describe('persistence', () => {
  it('reopens with data, indexes and statistics intact', () => {
    db.exec('CREATE INDEX by_artist ON works (artist_id); ANALYZE');
    const copy = Database.open(db.export());
    copy.check();
    expect(copy.query('SELECT * FROM works').rows).toEqual(rows('SELECT * FROM works'));
    expect(copy.catalog.table('works').stats).toEqual(db.catalog.table('works').stats);
  });

  it('rejects files it did not write', () => {
    expect(() => Database.open(new Uint8Array(4096))).toThrow('not a Vitrine database');
    expect(() => Database.open(db.export().slice(0, -100))).toThrow('truncated');
  });
});

describe('errors', () => {
  it.each([
    ['SELECT nme FROM artists', 'no such column: nme', 7],
    ['SELECT * FROM artist', 'no such table: artist', 14],
    ['SELECT name + 1 FROM artists', 'cannot apply + to TEXT', 12],
    ['SELECT id FROM artists, works', 'ambiguous column name: id', 7],
    ['SELECT FROM artists', 'expected an expression, got "FROM"', 7],
    ['SELECT 1 1', 'expected ";" or the end of the statement, got "1"', 9],
    ["SELECT 'oops", "unterminated '", 7],
    ['SELECT NOPE(1)', 'no such function: NOPE', 7],
    ['SELECT * FROM artists RIGHT JOIN works', 'RIGHT JOIN is not supported', 22],
  ])('points at the problem in %s', (sql, message, pos) => {
    const e = failure(sql);
    expect([e.message, e.pos]).toEqual([message, pos]);
  });

  it('insists on grouped columns', () => {
    expect(failure('SELECT name, COUNT(*) FROM artists').message).toContain('GROUP BY');
    expect(failure('SELECT 1 FROM artists WHERE COUNT(*) > 1').message).toContain('HAVING');
  });
});
