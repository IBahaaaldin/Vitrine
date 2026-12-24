import { DatabaseSync } from 'node:sqlite';
import { Database, type Row, SqlError } from '../../src/engine/index.ts';
import type { ColumnType } from '../../src/engine/value.ts';
import { Random } from './random.ts';

/*
 * Differential testing: run the same random SQL on Vitrine and on SQLite, and complain if
 * they disagree. Each query also runs under several planner settings, because a plan must
 * never change an answer.
 *
 * The generator stays inside the part of SQL where both are meant to agree. It never
 * compares text with numbers (SQLite converts, Vitrine does not), and keeps reals to
 * multiples of 0.25 so that sums do not depend on the order of addition.
 */

interface Column {
  name: string;
  type: ColumnType;
}
interface Table {
  name: string;
  columns: Column[];
  hasKey: boolean;
}
interface Scope {
  columns: { sql: string; type: ColumnType }[];
}

const WORDS = ['', 'a', 'B', 'ab', 'abc', 'Abd', 'b%', 'z_', 'é', '\u{1f600}', '\uffee', 'zz top'];
const TYPES: ColumnType[] = ['INTEGER', 'REAL', 'TEXT'];

/**
 * Random self-joins sometimes multiply into millions of rows and would stall a whole run.
 * Both limits count rather than time, so a seed behaves the same on every machine.
 */
const MAX_ROWS = 20_000;
const MAX_WORK = 1_000_000;

export interface Report {
  queries: number;
  writes: number;
  rows: number;
  /** Runs given up for exceeding a limit, counting each planner setting on its own. */
  skipped: number;
}

export class Mismatch extends Error {
  constructor(what: string, seed: number, script: string[], sql: string) {
    super(
      `-- setup\n${script.join(';\n')};\n\n-- failing statement\n${sql};\n\n${what}\n\nseed: ${seed}`,
    );
    this.name = 'Mismatch';
  }
}

/** Builds one random database and throws a Mismatch if the two engines ever disagree. */
export function differentialRound(seed: number, queries = 60): Report {
  const r = new Random(seed);
  const vitrine = Database.create({ pageSize: 512, poolSize: r.pick([4, 16, 64]) });
  const sqlite = new DatabaseSync(':memory:');
  const script: string[] = [];
  const report: Report = { queries: 0, writes: 0, rows: 0, skipped: 0 };

  const write = (sql: string, setupOnly = false) => {
    const strict = sql.startsWith('CREATE TABLE') ? `${sql} STRICT` : sql;
    let ours: unknown = null;
    let theirs: unknown = null;
    try {
      vitrine.exec(sql);
    } catch (e) {
      ours = e;
    }
    try {
      sqlite.exec(strict);
    } catch (e) {
      theirs = e;
    }
    if ((ours === null) !== (theirs === null)) {
      throw new Mismatch(`Vitrine: ${ours ?? 'ok'}\nSQLite: ${theirs ?? 'ok'}`, seed, script, sql);
    }
    script.push(sql);
    if (!setupOnly) report.writes++;
  };

  const compare = (sql: string, orderedBy: number[]) => {
    const statement = sqlite.prepare(sql);
    statement.setReadBigInts(true);
    statement.setReturnArrays(true);
    const expected: Row[] = [];
    for (const row of statement.iterate()) {
      expected.push(row as unknown as Row);
      if (expected.length > MAX_ROWS) {
        report.skipped += 4;
        return;
      }
    }
    for (const settings of plannerSettings(r)) {
      Object.assign(vitrine.settings, settings);
      let actual: Row[];
      try {
        actual = vitrine.trace(sql, { maxEvents: 0, maxWork: MAX_WORK }).result.rows;
      } catch (e) {
        if (e instanceof SqlError && e.message.endsWith('too much work')) {
          report.skipped++;
          continue;
        }
        throw new Mismatch(`Vitrine failed: ${(e as Error).stack}`, seed, script, sql);
      }
      const problem = difference(actual, expected, orderedBy);
      if (problem) {
        const plan = vitrine.query(`EXPLAIN ${sql}`).rows.join('\n');
        const where = `settings ${JSON.stringify(settings)}\n${plan}`;
        throw new Mismatch(`${problem}\n\n${where}`, seed, script, sql);
      }
    }
    report.queries++;
    report.rows += expected.length;
  };

  const tables: Table[] = [];
  for (let i = 0; i < r.int(2, 4); i++) {
    const table = randomTable(r, i);
    tables.push(table);
    const columns = table.columns.map((c, n) =>
      n === 0 && table.hasKey ? `${c.name} INTEGER PRIMARY KEY` : `${c.name} ${c.type}`,
    );
    write(`CREATE TABLE ${table.name} (${columns.join(', ')})`, true);
    const rows = r.pick([0, 1, 12, 40, 90]);
    for (let n = 0; n < rows; n++) write(insert(r, table), true);
    for (let n = r.int(0, 3); n > 0; n--) {
      const on = r.sample(table.columns, r.int(1, Math.min(3, table.columns.length)));
      write(
        `CREATE INDEX ${table.name}_i${n} ON ${table.name} (${on.map((c) => c.name).join(', ')})`,
        true,
      );
    }
  }

  const verify = () => {
    vitrine.check();
    for (const t of tables) compare(`SELECT * FROM ${t.name}`, []);
  };
  if (r.chance(0.7)) vitrine.exec('ANALYZE');
  verify();

  for (let i = 0; i < queries; i++) {
    if (r.chance(0.15)) {
      const undo = r.chance(0.3);
      if (undo) write('BEGIN');
      for (let n = r.int(1, 6); n > 0; n--) write(randomWrite(r, r.pick(tables)));
      if (undo) write('ROLLBACK');
      verify();
      if (r.chance(0.2)) vitrine.exec('ANALYZE');
    }
    const { sql, orderedBy } = new QueryGenerator(r, tables).query();
    compare(sql, orderedBy);
  }

  // The file format has to survive a round trip as well.
  const reopened = Database.open(vitrine.export());
  reopened.check();
  for (const t of tables) {
    const sql = `SELECT * FROM ${t.name}`;
    const problem = difference(reopened.query(sql).rows, vitrine.query(sql).rows, []);
    if (problem) throw new Mismatch(`after reopening: ${problem}`, seed, script, sql);
  }
  sqlite.close();
  return report;
}

function* plannerSettings(r: Random) {
  yield { indexes: true, hashJoin: true, reorder: true };
  yield { indexes: false, hashJoin: false, reorder: false };
  yield { indexes: true, hashJoin: false, reorder: r.chance(0.5) };
  yield { indexes: false, hashJoin: true, reorder: r.chance(0.5) };
}

const showRow = (row: Row) =>
  row
    .map((v) => (typeof v === 'number' ? `${v}r` : typeof v === 'string' ? `'${v}'` : `${v}`))
    .join('|');

function difference(actual: Row[], expected: Row[], orderedBy: number[]): string | null {
  const sample = (rows: Row[]) => rows.slice(0, 8).map(showRow).join('\n  ');
  const both = () =>
    `Vitrine (${actual.length} rows):\n  ${sample(actual)}\nSQLite (${expected.length} rows):\n  ${sample(expected)}`;
  const a = actual.map(showRow).sort();
  const b = expected.map(showRow).sort();
  if (a.length !== b.length || a.some((row, i) => row !== b[i])) return `different rows\n${both()}`;
  // Ties may come out in any order, so only the sort keys have to line up.
  const keys = (rows: Row[]) => rows.map((row) => showRow(orderedBy.map((i) => row[i])));
  const x = keys(actual);
  const y = keys(expected);
  if (orderedBy.length > 0 && x.some((k, i) => k !== y[i])) return `different order\n${both()}`;
  return null;
}

// ---------------------------------------------------------------- data

function randomTable(r: Random, i: number): Table {
  const hasKey = r.chance(0.75);
  const columns: Column[] = hasKey ? [{ name: 'id', type: 'INTEGER' }] : [];
  for (let n = r.int(2, 4); n > 0; n--) {
    columns.push({ name: `c${columns.length}`, type: r.pick(TYPES) });
  }
  return { name: `t${i}`, columns, hasKey };
}

function literal(r: Random, type: ColumnType): string {
  if (type === 'INTEGER')
    return String(r.chance(0.9) ? r.int(-5, 20) : r.int(-3_000_000, 3_000_000));
  if (type === 'REAL') return (r.int(-20, 80) / 4).toFixed(2);
  return `'${r.pick(WORDS)}'`;
}

const nullable = (r: Random, type: ColumnType) => (r.chance(0.12) ? 'NULL' : literal(r, type));

function insert(r: Random, t: Table): string {
  const values = t.columns.map((c, i) => {
    if (i === 0 && t.hasKey) return r.chance(0.9) ? 'NULL' : String(r.int(-10, 200));
    return nullable(r, c.type);
  });
  // Explicit keys may collide. Both engines must then refuse the row and carry on.
  return `INSERT INTO ${t.name} VALUES (${values.join(', ')})`;
}

function randomWrite(r: Random, t: Table): string {
  const scope: Scope = { columns: t.columns.map((c) => ({ sql: c.name, type: c.type })) };
  const g = new QueryGenerator(r, [t]);
  const kind = r.next();
  if (kind < 0.45) return insert(r, t);
  if (kind < 0.6) {
    // Ordered, because the order decides which new rowid each row gets.
    const names = t.columns.slice(t.hasKey ? 1 : 0).map((c) => c.name);
    return `INSERT INTO ${t.name} (${names.join(', ')}) SELECT ${names.join(', ')} FROM ${t.name} WHERE ${g.predicate(scope, 1)} ORDER BY ${names.join(', ')}`;
  }
  if (kind < 0.8) {
    const c = r.pick(t.columns.slice(t.hasKey ? 1 : 0));
    return `UPDATE ${t.name} SET ${c.name} = ${g.value(c.type, scope, 1)} WHERE ${g.predicate(scope, 1)}`;
  }
  return `DELETE FROM ${t.name} WHERE ${g.predicate(scope, 1)} AND ${g.predicate(scope, 1)}`;
}

// ---------------------------------------------------------------- queries

class QueryGenerator {
  private readonly r: Random;
  private readonly tables: Table[];
  private aliases = 0;

  constructor(r: Random, tables: Table[]) {
    this.r = r;
    this.tables = tables;
  }

  /** A whole query, and which output columns it is ordered by. */
  query(): { sql: string; orderedBy: number[] } {
    const { r } = this;
    const { from, scope } = this.from(r.pick([1, 1, 2, 2, 3, 4]));
    const where = r.chance(0.7) ? ` WHERE ${this.predicate(scope, 2)}` : '';
    const grouped = r.chance(0.3);
    const items: string[] = [];
    let tail = '';
    if (grouped) {
      const keys = r.sample(scope.columns, r.int(0, 2)).map((c) => c.sql);
      items.push(...keys);
      for (let n = r.int(1, 3); n > 0; n--) items.push(this.aggregate(scope));
      if (keys.length > 0) tail += ` GROUP BY ${keys.join(', ')}`;
      if (keys.length > 0 && r.chance(0.3)) tail += ` HAVING COUNT(*) > ${r.int(0, 3)}`;
    } else {
      for (let n = r.int(1, 4); n > 0; n--) {
        items.push(r.chance(0.7) ? r.pick(scope.columns).sql : this.value(r.pick(TYPES), scope, 2));
      }
    }
    const distinct = !grouped && r.chance(0.15) ? 'DISTINCT ' : '';
    let sql = `SELECT ${distinct}${items.map((e, i) => `${e} AS o${i}`).join(', ')} FROM ${from}${where}${tail}`;
    const orderedBy: number[] = [];
    if (r.chance(0.5)) {
      // LIMIT is only comparable if the order is total, so then sort by every column.
      const all = items.map((_, i) => i);
      const limited = r.chance(0.5);
      orderedBy.push(...r.sample(all, limited ? all.length : r.int(1, all.length)));
      const desc = r.chance(0.5) ? () => r.chance(0.5) : () => false;
      sql += ` ORDER BY ${orderedBy.map((i) => `o${i}${desc() ? ' DESC' : ''}`).join(', ')}`;
      if (limited) sql += ` LIMIT ${r.int(0, 12)}`;
      if (limited && r.chance(0.3)) sql += ` OFFSET ${r.int(0, 5)}`;
    }
    return { sql, orderedBy };
  }

  private from(count: number): { from: string; scope: Scope } {
    const { r } = this;
    const scope: Scope = { columns: [] };
    let from = '';
    for (let i = 0; i < count; i++) {
      const alias = `x${this.aliases++}`;
      const table = r.pick(this.tables);
      const derived = r.chance(0.12);
      const own = table.columns.map((c) => ({ sql: `${alias}.${c.name}`, type: c.type }));
      const local: Scope = { columns: table.columns.map((c) => ({ sql: c.name, type: c.type })) };
      const source = derived
        ? `(SELECT * FROM ${table.name} WHERE ${this.predicate(local, 1)}) AS ${alias}`
        : `${table.name} AS ${alias}`;
      const before = scope.columns;
      scope.columns = [...before, ...own];
      if (i === 0) {
        from = source;
        continue;
      }
      // Always link on something, or the result of four joins would be enormous.
      const right = r.pick(own);
      const matches = before.filter((c) => (c.type === 'TEXT') === (right.type === 'TEXT'));
      const link =
        matches.length > 0
          ? `${r.pick(matches).sql} = ${right.sql}`
          : `${right.sql} = ${literal(r, right.type)}`;
      const extra = r.chance(0.3) ? ` AND ${this.predicate(scope, 1)}` : '';
      const type = r.pick(['JOIN', 'JOIN', 'LEFT JOIN']);
      from += ` ${type} ${source} ON ${link}${extra}`;
    }
    return { from, scope };
  }

  private column(scope: Scope, type: ColumnType): string | null {
    const all = scope.columns.filter((c) => c.type === type);
    return all.length > 0 ? this.r.pick(all).sql : null;
  }

  value(type: ColumnType, scope: Scope, depth: number): string {
    const { r } = this;
    const column = this.column(scope, type);
    if (depth === 0 || r.chance(0.5)) return column && r.chance(0.75) ? column : literal(r, type);
    const v = (t: ColumnType) => this.value(t, scope, depth - 1);
    const p = () => this.predicate(scope, depth - 1);
    const shared = [
      () => `CASE WHEN ${p()} THEN ${v(type)} ELSE ${v(type)} END`,
      () => `COALESCE(${v(type)}, ${v(type)})`,
      () => `NULLIF(${v(type)}, ${v(type)})`,
    ];
    if (type === 'TEXT') {
      return r.pick([
        ...shared,
        () => `(${v('TEXT')} || ${v('TEXT')})`,
        () => `UPPER(${v('TEXT')})`,
        () => `SUBSTR(${v('TEXT')}, ${r.int(-3, 3)}, ${r.int(-2, 3)})`,
        () => `REPLACE(${v('TEXT')}, 'a', 'b')`,
        () => `CAST(${v('INTEGER')} AS TEXT)`,
      ])();
    }
    if (type === 'REAL') {
      return r.pick([
        ...shared,
        () => `(${v('REAL')} ${r.pick(['+', '-', '*'])} ${v(r.pick(['REAL', 'INTEGER']))})`,
        () => `ABS(${v('REAL')})`,
        () => `(- ${v('REAL')})`,
        () => `CAST(${v('INTEGER')} AS REAL)`,
      ])();
    }
    return r.pick([
      ...shared,
      () => `(${v('INTEGER')} ${r.pick(['+', '-', '*', '/', '%'])} ${v('INTEGER')})`,
      () => `LENGTH(${v('TEXT')})`,
      () => `INSTR(${v('TEXT')}, ${v('TEXT')})`,
      () => `CAST(${v('REAL')} AS INTEGER)`,
      () => `(${p()})`,
      () => this.scalarSubquery(scope),
    ])();
  }

  private aggregate(scope: Scope): string {
    const { r } = this;
    if (r.chance(0.25)) return 'COUNT(*)';
    const type = r.pick(TYPES);
    const fn = r.pick(
      type === 'TEXT' ? ['COUNT', 'MIN', 'MAX'] : ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'],
    );
    return `${fn}(${r.chance(0.2) ? 'DISTINCT ' : ''}${this.value(type, scope, 1)})`;
  }

  /** A subquery that may look at the enclosing query's columns. */
  private inner(scope: Scope): { from: string; where: string; local: Scope } {
    const { from, scope: local } = this.from(1);
    const both: Scope = { columns: [...local.columns, ...scope.columns] };
    const link = this.r.pick(local.columns);
    const match = scope.columns.filter((c) => c.type === link.type);
    const correlated =
      match.length > 0 && this.r.chance(0.7) ? `${link.sql} = ${this.r.pick(match).sql}` : null;
    const where = [correlated, this.r.chance(0.5) ? this.predicate(both, 1) : null]
      .filter(Boolean)
      .join(' AND ');
    return { from, where: where ? ` WHERE ${where}` : '', local };
  }

  private scalarSubquery(scope: Scope): string {
    const { from, where, local } = this.inner(scope);
    const c = this.column(local, 'INTEGER');
    return `(SELECT ${c ? `${this.r.pick(['MAX', 'MIN', 'SUM'])}(${c})` : 'COUNT(*)'} FROM ${from}${where})`;
  }

  predicate(scope: Scope, depth: number): string {
    const { r } = this;
    const type = r.pick(TYPES);
    const v = (t = type) => this.value(t, scope, Math.max(depth - 1, 0));
    const p = () => this.predicate(scope, depth - 1);
    const not = r.chance(0.3) ? 'NOT ' : '';
    const compare = () => {
      const op = r.pick(['=', '=', '<', '<=', '>', '>=', '<>']);
      const left = this.column(scope, type) ?? v();
      // Mixing integers and reals exercises the conversion of index bounds.
      const other = type === 'TEXT' || r.chance(0.8) ? type : type === 'REAL' ? 'INTEGER' : 'REAL';
      return `${left} ${op} ${v(other)}`;
    };
    const simple = [
      compare,
      compare,
      compare,
      () => `${v()} BETWEEN ${v()} AND ${v()}`,
      () => `${v()} IS ${not}NULL`,
      () => `${v()} ${not}IN (${v()}, ${nullable(r, type)}, ${literal(r, type)})`,
      () => `${v('TEXT')} ${not}LIKE ${r.pick(["'a%'", "'%b%'", "'_'", "'%'", "'A_%'"])}`,
      () => `${v()} IS ${not}${v()}`,
    ];
    if (depth <= 0) return r.pick(simple)();
    return r.pick([
      ...simple,
      () => `(${p()} AND ${p()})`,
      () => `(${p()} AND ${p()})`,
      () => `(${p()} OR ${p()})`,
      () => `NOT (${p()})`,
      () => {
        const { from, where } = this.inner(scope);
        return `${not}EXISTS (SELECT 1 FROM ${from}${where})`;
      },
      () => {
        const { from, where, local } = this.inner(scope);
        const c = r.pick(local.columns);
        return `${this.value(c.type, scope, 0)} ${not}IN (SELECT ${c.sql} FROM ${from}${where})`;
      },
    ])();
  }
}
