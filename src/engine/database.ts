import { CATALOG_ROOT, Catalog, columnIndex, type IndexInfo, type TableInfo } from './catalog.ts';
import { SqlError } from './errors.ts';
import { type Context, evaluateConstant, type Operator } from './exec/compile.ts';
import { buildPlan } from './exec/operators.ts';
import { bindConstant, bindContext, bindSelect } from './plan/bind.ts';
import { explain, type NodeStats } from './plan/explain.ts';
import type { PlanNode } from './plan/nodes.ts';
import { allNodes, defaultSettings, Optimizer, type PlannerSettings } from './plan/optimizer.ts';
import { analyze } from './plan/stats.ts';
import type { AstExpr, SelectItem, SelectStmt, Stmt } from './sql/ast.ts';
import { type ParsedStmt, parseScript, parseStatement } from './sql/parser.ts';
import { BTree, type TreePage } from './storage/btree.ts';
import {
  compareBytes,
  decodeKey,
  decodeRecord,
  decodeRowid,
  encodeKey,
  encodeRecord,
  encodeRowid,
  prefixSuccessor,
} from './storage/bytes.ts';
import { PageType } from './storage/page.ts';
import { type IoStats, Pager } from './storage/pager.ts';
import { coerce, INT64_MAX, type Row, type Value } from './value.ts';

export interface DatabaseOptions {
  /** Bytes per page, a power of two from 512 to 32768. */
  pageSize?: number;
  /** Pages the buffer pool can hold. */
  poolSize?: number;
}

export interface Result {
  columns: string[];
  rows: Row[];
  /** Rows inserted, updated or deleted. */
  changes: number;
}

/** JavaScript values accepted for `?` placeholders. Integral numbers become INTEGER. */
export type Param = Value | boolean;

export type TraceEvent =
  { k: 'page'; node: number; page: number; hit: boolean } | { k: 'row'; node: number; row: Row };

export interface Trace {
  result: Result;
  plan: PlanNode;
  /** Indexed by node id. */
  nodes: PlanNode[];
  stats: NodeStats[];
  /** What happened, in order. Cut off at the requested length. */
  events: TraceEvent[];
  truncated: boolean;
  io: IoStats;
  /** Plans the optimizer put a price on before choosing this one. */
  considered: number;
}

export interface TreeInfo {
  name: string;
  kind: 'catalog' | 'table' | 'index';
  /** The table an index belongs to. */
  table: string | null;
  pages: TreePage[];
}

interface Prepared {
  plan: PlanNode;
  considered: number;
}

const EMPTY: Result = { columns: [], rows: [], changes: 0 };

export class Database {
  readonly pager: Pager;
  readonly catalog: Catalog;
  readonly settings: PlannerSettings = { ...defaultSettings };

  private constructor(pager: Pager) {
    this.pager = pager;
    this.catalog = new Catalog(pager);
  }

  static create({ pageSize = 4096, poolSize = 256 }: DatabaseOptions = {}): Database {
    const pager = Pager.create(pageSize, poolSize);
    const { root } = BTree.create(pager);
    if (root !== CATALOG_ROOT) throw new Error('the catalog must be the first tree');
    return new Database(pager);
  }

  /** Opens a database from the bytes `export` returned. */
  static open(file: Uint8Array, { poolSize = 256 }: { poolSize?: number } = {}): Database {
    return new Database(Pager.open(file, poolSize));
  }

  /** The whole database as one array of bytes. */
  export(): Uint8Array {
    if (this.inTransaction) throw new SqlError('cannot export inside a transaction');
    return this.pager.export();
  }

  get inTransaction(): boolean {
    return this.pager.depth > 0;
  }

  // -------------------------------------------------------------- running SQL

  /** Runs any number of statements separated by semicolons. */
  exec(sql: string): Result[] {
    return parseScript(sql).map((s) => this.run(s, []));
  }

  /** Runs one statement, with values for its `?` placeholders. */
  query(sql: string, ...params: Param[]): Result {
    return this.run(parseStatement(sql), params);
  }

  /**
   * Runs a query from a cold cache, recording every page read and every row passed on.
   *
   * @param options.maxEvents stop recording, but not running, after this many events
   * @param options.maxWork give up with an error after looking at this many rows
   */
  trace(sql: string, { maxEvents = 200_000, maxWork = Infinity } = {}): Trace {
    const parsed = parseStatement(sql);
    const { stmt } = parsed;
    if (stmt.k !== 'select') throw new SqlError('only SELECT can be traced');
    if (parsed.params > 0) throw new SqlError('a traced query cannot have ? placeholders');
    const { plan, considered } = this.plan(stmt, []);
    const events: TraceEvent[] = [];
    let truncated = false;
    const before = { ...this.pager.stats };
    this.pager.dropCache();
    const record = (e: TraceEvent) => {
      if (events.length < maxEvents) events.push(e);
      else truncated = true;
    };
    const { result, stats } = this.instrumented(plan, [], record, maxWork);
    const after = this.pager.stats;
    return {
      result,
      plan,
      nodes: allNodes(plan),
      stats,
      events,
      truncated,
      considered,
      io: {
        reads: after.reads - before.reads,
        hits: after.hits - before.hits,
        writes: after.writes - before.writes,
        evictions: after.evictions - before.evictions,
      },
    };
  }

  private run(parsed: ParsedStmt, params: readonly Param[]): Result {
    const { stmt } = parsed;
    if (params.length !== parsed.params) {
      throw new SqlError(`expected ${parsed.params} parameters, got ${params.length}`);
    }
    const values = params.map(
      (p): Value =>
        typeof p === 'boolean'
          ? p
            ? 1n
            : 0n
          : typeof p === 'number' && Number.isSafeInteger(p)
            ? BigInt(p)
            : p,
    );
    switch (stmt.k) {
      case 'select':
        return this.execute(this.plan(stmt, values).plan, values);
      case 'explain':
        return this.explain(stmt.stmt, stmt.analyze, values);
      case 'begin':
        if (this.inTransaction) throw new SqlError('already in a transaction');
        this.pager.begin();
        return EMPTY;
      case 'commit':
        if (!this.inTransaction) throw new SqlError('no transaction is active');
        this.pager.commit();
        return EMPTY;
      case 'rollback':
        if (!this.inTransaction) throw new SqlError('no transaction is active');
        this.pager.rollback();
        this.catalog.reload();
        return EMPTY;
      default:
        return this.atomically(() => this.write(stmt, parsed.text, values));
    }
  }

  /** A statement that fails halfway must leave no trace, inside a transaction or not. */
  private atomically<T>(body: () => T): T {
    this.pager.begin();
    try {
      const out = body();
      this.pager.commit();
      return out;
    } catch (e) {
      this.pager.rollback();
      this.catalog.reload();
      throw e;
    }
  }

  // -------------------------------------------------------------- queries

  private plan(stmt: SelectStmt, params: readonly Value[]): Prepared {
    const cx = bindContext(this.catalog);
    const select = bindSelect(cx, stmt);
    const optimizer = new Optimizer({
      settings: this.settings,
      params,
      used: cx.used,
      poolSize: this.pager.poolSize,
    });
    return { plan: optimizer.plan(select), considered: optimizer.considered };
  }

  private execute(
    plan: PlanNode,
    params: readonly Value[],
    wrap?: (node: PlanNode, op: Operator) => Operator,
    budget = Infinity,
  ): Result {
    const cx: Context = { params, outer: [], cache: new Map(), budget };
    const next = buildPlan(plan, wrap).open(cx);
    const rows: Row[] = [];
    for (let r = next(); r; r = next()) rows.push(r);
    return { columns: outputNames(plan), rows, changes: 0 };
  }

  private instrumented(
    plan: PlanNode,
    params: readonly Value[],
    record?: (e: TraceEvent) => void,
    budget = Infinity,
  ): { result: Result; stats: NodeStats[] } {
    const stats = allNodes(plan).map((): NodeStats => ({ loops: 0, rows: 0, reads: 0, hits: 0 }));
    // The node currently doing work, which is the one to charge for page reads.
    let active = 0;
    const within = <T>(id: number, f: () => T): T => {
      const caller = active;
      active = id;
      try {
        return f();
      } finally {
        active = caller;
      }
    };
    const { pager } = this;
    pager.observer = (page, hit) => {
      stats[active].reads++;
      if (hit) stats[active].hits++;
      record?.({ k: 'page', node: active, page, hit });
    };
    try {
      const observe = ({ id }: PlanNode, op: Operator): Operator => ({
        open(cx) {
          stats[id].loops++;
          const next = within(id, () => op.open(cx));
          return () => {
            const row = within(id, next);
            if (row) {
              stats[id].rows++;
              record?.({ k: 'row', node: id, row });
            }
            return row;
          };
        },
      });
      return { result: this.execute(plan, params, observe, budget), stats };
    } finally {
      pager.observer = null;
    }
  }

  private explain(stmt: Stmt, analyzed: boolean, params: readonly Value[]): Result {
    let select: SelectStmt;
    if (stmt.k === 'select') select = stmt;
    else if (stmt.k === 'update' || stmt.k === 'delete') select = targetQuery(stmt);
    else if (stmt.k === 'insert' && !Array.isArray(stmt.source)) select = stmt.source;
    else throw new SqlError('there is no plan to explain for this statement');
    if (analyzed && stmt.k !== 'select') {
      throw new SqlError('EXPLAIN ANALYZE runs the statement, so it is limited to SELECT');
    }
    const { plan } = this.plan(select, params);
    const stats = analyzed ? this.instrumented(plan, params).stats : undefined;
    return { columns: ['plan'], rows: explain(plan, stats).map((l) => [l]), changes: 0 };
  }

  // -------------------------------------------------------------- writes

  private write(stmt: Stmt, text: string, params: readonly Value[]): Result {
    switch (stmt.k) {
      case 'createTable':
        if (stmt.ifNotExists && this.catalog.tables.has(stmt.name.toLowerCase())) return EMPTY;
        for (const c of stmt.columns) {
          if (c.default) coerce(this.constant(c.default, []), c.type, c.name); // check it now
        }
        this.catalog.createTable(stmt, text);
        return EMPTY;
      case 'createIndex': {
        if (stmt.ifNotExists && this.catalog.findIndex(stmt.name)) return EMPTY;
        const table = this.catalog.table(stmt.table, stmt.pos);
        const index = this.catalog.createIndex(stmt);
        const next = table.tree.scan(null, null);
        const keys: Uint8Array[] = [];
        for (let e = next(); e; e = next()) {
          keys.push(indexKey(index, readRow(table, e.key, e.value), decodeRowid(e.key)));
        }
        // Sorted input fills pages completely and never splits one in the middle.
        keys.sort(compareBytes);
        for (const key of keys) this.insertKey(index, table, key);
        return EMPTY;
      }
      case 'drop': {
        if (stmt.what === 'table') {
          if (stmt.ifExists && !this.catalog.tables.has(stmt.name.toLowerCase())) return EMPTY;
          this.catalog.dropTable(this.catalog.table(stmt.name, stmt.pos));
          return EMPTY;
        }
        const index = this.catalog.findIndex(stmt.name);
        if (!index && stmt.ifExists) return EMPTY;
        if (!index) throw new SqlError(`no such index: ${stmt.name}`, stmt.pos);
        if (index.implicit) {
          throw new SqlError(`index ${index.name} enforces a constraint and cannot be dropped`);
        }
        this.catalog.dropIndex(index);
        return EMPTY;
      }
      case 'analyze':
        for (const t of this.catalog.tables.values()) this.catalog.saveStats(t, analyze(t));
        return EMPTY;
      case 'insert':
        return this.insert(stmt, params);
      case 'update':
        return this.update(stmt, params);
      case 'delete': {
        const table = this.catalog.table(stmt.table, stmt.pos);
        const targets = this.execute(this.plan(targetQuery(stmt), params).plan, params).rows;
        for (const [rowid, ...row] of targets) this.deleteRow(table, rowid as bigint, row);
        return { ...EMPTY, changes: targets.length };
      }
      default:
        throw new Error(`unexpected statement ${stmt.k}`);
    }
  }

  private constant(e: AstExpr, params: readonly Value[]): Value {
    return evaluateConstant(bindConstant(bindContext(this.catalog), e), params);
  }

  private insert(stmt: Stmt & { k: 'insert' }, params: readonly Value[]): Result {
    const table = this.catalog.table(stmt.table, stmt.pos);
    const targets = stmt.columns
      ? stmt.columns.map((c) => columnIndex(table, c, stmt.pos))
      : table.columns.map((_, i) => i);
    if (new Set(targets).size !== targets.length) {
      throw new SqlError('a column is listed twice', stmt.pos);
    }
    // Reads finish before writes begin, so INSERT INTO t SELECT ... FROM t is safe.
    const rows = Array.isArray(stmt.source)
      ? stmt.source.map((row) => row.map((e) => this.constant(e, params)))
      : this.execute(this.plan(stmt.source, params).plan, params).rows;
    const defaults = table.columns.map((c, i) =>
      c.default && !targets.includes(i) ? this.constant(c.default, []) : null,
    );
    for (const values of rows) {
      if (values.length !== targets.length) {
        throw new SqlError(`expected ${targets.length} values, got ${values.length}`, stmt.pos);
      }
      const row = [...defaults];
      targets.forEach((at, i) => {
        row[at] = values[i];
      });
      this.insertRow(table, row, null);
    }
    return { ...EMPTY, changes: rows.length };
  }

  private update(stmt: Stmt & { k: 'update' }, params: readonly Value[]): Result {
    const table = this.catalog.table(stmt.table, stmt.pos);
    const at = stmt.set.map((s) => columnIndex(table, s.column, s.pos));
    const width = table.columns.length;
    // Finding all rows first avoids the Halloween problem, where an updated row moves
    // ahead of the scan and gets updated again.
    const targets = this.execute(this.plan(targetQuery(stmt), params).plan, params).rows;
    for (const [rowid, ...rest] of targets) {
      const old = rest.slice(0, width);
      const row = [...old];
      at.forEach((column, i) => {
        row[column] = rest[width + i];
      });
      this.deleteRow(table, rowid as bigint, old);
      this.insertRow(table, row, rowid as bigint);
    }
    return { ...EMPTY, changes: targets.length };
  }

  /** Stores a row. `rowid` is where it should go unless it has an INTEGER PRIMARY KEY. */
  private insertRow(table: TableInfo, values: Row, rowid: bigint | null): void {
    const pk = table.rowidColumn;
    const row = values.map((v, i) => coerce(v, table.columns[i].type, table.columns[i].name));
    if (pk >= 0) rowid = row[pk] as bigint | null;
    if (rowid === null) {
      const last = table.tree.scan(null, null, true)();
      rowid = last ? decodeRowid(last.key) + 1n : 1n;
      if (rowid > INT64_MAX) throw new SqlError(`table ${table.name} has no rowids left`);
      if (pk >= 0) row[pk] = rowid;
    }
    table.columns.forEach((c, i) => {
      if (c.notNull && row[i] === null) {
        throw new SqlError(`${table.name}.${c.name} cannot be NULL`);
      }
    });
    const key = encodeRowid(rowid);
    if (table.tree.get(key)) {
      throw new SqlError(`duplicate value for ${table.name}.${table.columns[pk]?.name ?? 'rowid'}`);
    }
    // The primary key is already the tree's key, so the record leaves it out.
    table.tree.insert(key, encodeRecord(row.map((v, i) => (i === pk ? null : v))));
    for (const index of table.indexes) {
      this.insertKey(index, table, indexKey(index, row, rowid));
    }
  }

  private deleteRow(table: TableInfo, rowid: bigint, row: Row): void {
    for (const index of table.indexes) index.tree.delete(indexKey(index, row, rowid));
    table.tree.delete(encodeRowid(rowid));
  }

  private insertKey(index: IndexInfo, table: TableInfo, key: Uint8Array): void {
    if (index.unique) {
      const prefix = key.subarray(0, -8);
      const clash = index.tree.scan(prefix, prefixSuccessor(prefix))();
      // NULLs are all different from each other, so any number of them may repeat.
      if (clash && !decodeKey(key, index.columns.length).includes(null)) {
        const columns = index.columns.map((c) => `${table.name}.${table.columns[c].name}`);
        throw new SqlError(`duplicate value for ${columns.join(', ')}`);
      }
    }
    index.tree.insert(key, new Uint8Array());
  }

  // -------------------------------------------------------------- inspection

  /** Every B+tree in the file, with its pages. */
  trees(): TreeInfo[] {
    const out: TreeInfo[] = [
      { name: 'catalog', kind: 'catalog', table: null, pages: this.catalog.tree.pages() },
    ];
    for (const t of this.catalog.tables.values()) {
      out.push({ name: t.name, kind: 'table', table: null, pages: t.tree.pages() });
      for (const i of t.indexes) {
        out.push({ name: i.name, kind: 'index', table: t.name, pages: i.tree.pages() });
      }
    }
    return out;
  }

  /**
   * Checks the whole file: every tree's structure, that each index matches its table row
   * for row, and that every page belongs to exactly one owner. Throws on the first fault.
   */
  check(): void {
    const owner = new Map<number, string>([[0, 'the file header']]);
    const claim = (page: number, by: string) => {
      const other = owner.get(page);
      if (other) throw new Error(`page ${page} belongs to both ${other} and ${by}`);
      owner.set(page, by);
    };
    for (const t of this.trees()) for (const p of t.pages) claim(p.id, t.name);
    for (const id of this.pager.freePages()) {
      if (this.pager.peek(id)[0] !== PageType.Free) throw new Error(`page ${id} is not free`);
      claim(id, 'the free list');
    }
    for (let id = 0; id < this.pager.pageCount; id++) {
      if (!owner.has(id)) throw new Error(`page ${id} is leaked`);
    }
    this.catalog.tree.check();
    for (const table of this.catalog.tables.values()) {
      const rows = table.tree.check();
      for (const index of table.indexes) {
        if (index.tree.check() !== rows) throw new Error(`index ${index.name} has the wrong size`);
        const next = table.tree.scan(null, null);
        for (let e = next(); e; e = next()) {
          const key = indexKey(index, readRow(table, e.key, e.value), decodeRowid(e.key));
          if (!index.tree.get(key)) throw new Error(`index ${index.name} misses a row`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------- helpers

function indexKey(index: IndexInfo, row: Row, rowid: bigint): Uint8Array {
  return encodeKey(
    index.columns.map((c) => row[c]),
    rowid,
  );
}

function readRow(table: TableInfo, key: Uint8Array, record: Uint8Array): Row {
  const row = decodeRecord(record);
  if (table.rowidColumn >= 0) row[table.rowidColumn] = decodeRowid(key);
  return row;
}

function outputNames(plan: PlanNode): string[] {
  let node = plan;
  while (node.k !== 'project') {
    if (!('input' in node)) return [];
    node = node.input;
  }
  return node.names;
}

/** The query that finds the rows an UPDATE or DELETE affects: rowid, old values, new values. */
function targetQuery(stmt: Stmt & { k: 'update' | 'delete' }): SelectStmt {
  const item = (expr: AstExpr): SelectItem => ({ k: 'expr', expr, alias: null, text: '' });
  return {
    k: 'select',
    with: [],
    distinct: false,
    items: [
      item({ k: 'name', table: null, name: 'rowid', pos: stmt.pos }),
      { k: 'star', table: null, pos: stmt.pos },
      ...(stmt.k === 'update' ? stmt.set.map((s) => item(s.expr)) : []),
    ],
    from: { source: { k: 'table', name: stmt.table }, alias: null, pos: stmt.pos },
    joins: [],
    where: stmt.where,
    groupBy: [],
    having: null,
    orderBy: [],
    limit: null,
    offset: null,
  };
}
