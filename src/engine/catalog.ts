import { SqlError } from './errors.ts';
import type { AstExpr, CreateIndexStmt, CreateTableStmt } from './sql/ast.ts';
import { parseStatement } from './sql/parser.ts';
import { BTree } from './storage/btree.ts';
import { decodeRecord, decodeRowid, encodeRecord, encodeRowid } from './storage/bytes.ts';
import type { Pager } from './storage/pager.ts';
import type { ColumnType, Value } from './value.ts';

export interface ColumnInfo {
  name: string;
  type: ColumnType;
  notNull: boolean;
  default: AstExpr | null;
}

export interface ColumnStats {
  nullFraction: number;
  distinct: number;
  /** Most common values, with the fraction of all rows holding each. */
  common: [Value, number][];
  /** Equi-depth: each bucket between neighbouring bounds holds the same share of rows. */
  histogram: Value[];
}

export interface TableStats {
  rows: number;
  columns: ColumnStats[];
}

export interface IndexInfo {
  name: string;
  table: string;
  /** Positions in the table's column list. */
  columns: number[];
  unique: boolean;
  /** Created by a UNIQUE or PRIMARY KEY constraint, so it cannot be dropped by hand. */
  implicit: boolean;
  tree: BTree;
  catalogId: bigint;
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  /** Position of the INTEGER PRIMARY KEY column, which *is* the rowid, or -1. */
  rowidColumn: number;
  indexes: IndexInfo[];
  tree: BTree;
  stats: TableStats | null;
  sql: string;
  catalogId: bigint;
}

type Kind = 'table' | 'index' | 'implicit' | 'stats';

/** The catalog's own tree is always the first page after the file header. */
export const CATALOG_ROOT = 1;

/**
 * What tables and indexes exist.
 *
 * The catalog is itself a B+tree of rows `(kind, name, table, root page, payload)`. The
 * payload is the original CREATE statement, which gets parsed again on open, so there is
 * no second description of a schema that could drift from the first.
 */
export class Catalog {
  readonly tables = new Map<string, TableInfo>();
  private readonly pager: Pager;
  readonly tree: BTree;

  constructor(pager: Pager) {
    this.pager = pager;
    this.tree = new BTree(pager, CATALOG_ROOT);
    this.reload();
  }

  /** Rebuilds the in-memory view from disk: on open, and after a rollback. */
  reload(): void {
    this.tables.clear();
    const next = this.tree.scan(null, null);
    for (let e = next(); e; e = next()) {
      const id = decodeRowid(e.key);
      const [kind, name, table, root, payload] = decodeRecord(e.value) as [
        Kind,
        string,
        string,
        bigint,
        string,
      ];
      if (kind === 'table') {
        const { stmt } = parseStatement(payload);
        this.addTable(stmt as CreateTableStmt, new BTree(this.pager, Number(root)), payload, id);
      } else if (kind === 'stats') {
        this.table(table).stats = decodeStats(payload);
      } else {
        const { stmt } = parseStatement(payload);
        const tree = new BTree(this.pager, Number(root));
        this.addIndex(stmt as CreateIndexStmt, name, tree, kind === 'implicit', id);
      }
    }
  }

  table(name: string, pos?: number): TableInfo {
    const t = this.tables.get(name.toLowerCase());
    if (!t) throw new SqlError(`no such table: ${name}`, pos);
    return t;
  }

  findIndex(name: string): IndexInfo | undefined {
    for (const t of this.tables.values()) {
      const found = t.indexes.find((i) => i.name.toLowerCase() === name.toLowerCase());
      if (found) return found;
    }
    return undefined;
  }

  private nextId(): bigint {
    const last = this.tree.scan(null, null, true)();
    return last ? decodeRowid(last.key) + 1n : 1n;
  }

  private store(kind: Kind, name: string, table: string, root: number, payload: string): bigint {
    const id = this.nextId();
    this.tree.insert(encodeRowid(id), encodeRecord([kind, name, table, BigInt(root), payload]));
    return id;
  }

  createTable(stmt: CreateTableStmt, sql: string): TableInfo {
    if (this.tables.has(stmt.name.toLowerCase())) {
      throw new SqlError(`table ${stmt.name} already exists`, stmt.pos);
    }
    const tree = BTree.create(this.pager);
    const table = this.addTable(stmt, tree, sql, 0n);
    table.catalogId = this.store('table', stmt.name, stmt.name, tree.root, sql);
    for (const { columns, primary } of uniqueConstraints(stmt)) {
      // An INTEGER PRIMARY KEY needs no index: the table is already sorted by it.
      if (primary && table.rowidColumn >= 0) continue;
      const base = `${stmt.name}_${columns.join('_')}_key`;
      let name = base;
      for (let n = 2; this.findIndex(name); n++) name = `${base}${n}`;
      this.createIndex(
        {
          k: 'createIndex',
          name,
          table: stmt.name,
          columns,
          unique: true,
          ifNotExists: false,
          pos: stmt.pos,
        },
        true,
      );
    }
    return table;
  }

  private addTable(stmt: CreateTableStmt, tree: BTree, sql: string, id: bigint): TableInfo {
    const columns: ColumnInfo[] = [];
    const primary = uniqueConstraints(stmt).filter((u) => u.primary);
    if (primary.length > 1) throw new SqlError('a table can have only one PRIMARY KEY', stmt.pos);
    for (const c of stmt.columns) {
      if (columns.some((o) => o.name.toLowerCase() === c.name.toLowerCase())) {
        throw new SqlError(`duplicate column name: ${c.name}`, stmt.pos);
      }
      const key = primary[0]?.columns.some((p) => p.toLowerCase() === c.name.toLowerCase());
      columns.push({
        name: c.name,
        type: c.type,
        notNull: c.notNull || key === true,
        default: c.default,
      });
    }
    const pk = primary[0]?.columns;
    const rowidColumn =
      pk?.length === 1
        ? columns.findIndex(
            (c) => c.name.toLowerCase() === pk[0].toLowerCase() && c.type === 'INTEGER',
          )
        : -1;
    const table: TableInfo = {
      name: stmt.name,
      columns,
      rowidColumn,
      indexes: [],
      tree,
      stats: null,
      sql,
      catalogId: id,
    };
    this.tables.set(stmt.name.toLowerCase(), table);
    return table;
  }

  createIndex(stmt: CreateIndexStmt, implicit = false): IndexInfo {
    if (this.findIndex(stmt.name)) {
      throw new SqlError(`index ${stmt.name} already exists`, stmt.pos);
    }
    const tree = BTree.create(this.pager);
    const index = this.addIndex(stmt, stmt.name, tree, implicit, 0n);
    const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
    const sql = `CREATE ${stmt.unique ? 'UNIQUE ' : ''}INDEX ${quote(stmt.name)} ON ${quote(stmt.table)} (${stmt.columns.map(quote).join(', ')})`;
    index.catalogId = this.store(
      implicit ? 'implicit' : 'index',
      stmt.name,
      stmt.table,
      tree.root,
      sql,
    );
    return index;
  }

  private addIndex(
    stmt: CreateIndexStmt,
    name: string,
    tree: BTree,
    implicit: boolean,
    id: bigint,
  ): IndexInfo {
    const table = this.table(stmt.table, stmt.pos);
    const columns = stmt.columns.map((c) => columnIndex(table, c, stmt.pos));
    const index: IndexInfo = {
      name,
      table: table.name,
      columns,
      unique: stmt.unique,
      implicit,
      tree,
      catalogId: id,
    };
    table.indexes.push(index);
    return index;
  }

  dropIndex(index: IndexInfo): void {
    const table = this.table(index.table);
    table.indexes = table.indexes.filter((i) => i !== index);
    index.tree.destroy();
    this.tree.delete(encodeRowid(index.catalogId));
  }

  dropTable(table: TableInfo): void {
    for (const index of [...table.indexes]) this.dropIndex(index);
    this.deleteStats(table);
    table.tree.destroy();
    this.tree.delete(encodeRowid(table.catalogId));
    this.tables.delete(table.name.toLowerCase());
  }

  saveStats(table: TableInfo, stats: TableStats): void {
    this.deleteStats(table);
    table.stats = stats;
    this.store('stats', table.name, table.name, 0, encodeStats(stats));
  }

  private deleteStats(table: TableInfo): void {
    const stale: Uint8Array[] = [];
    const next = this.tree.scan(null, null);
    for (let e = next(); e; e = next()) {
      const [kind, , owner] = decodeRecord(e.value);
      if (kind === 'stats' && owner === table.name) stale.push(e.key.slice());
    }
    for (const key of stale) this.tree.delete(key);
  }
}

export function columnIndex(table: TableInfo, name: string, pos?: number): number {
  const i = table.columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase());
  if (i < 0) throw new SqlError(`table ${table.name} has no column named ${name}`, pos);
  return i;
}

function uniqueConstraints(stmt: CreateTableStmt): { columns: string[]; primary: boolean }[] {
  const out: { columns: string[]; primary: boolean }[] = [];
  for (const c of stmt.columns) {
    if (c.primaryKey) out.push({ columns: [c.name], primary: true });
    if (c.unique) out.push({ columns: [c.name], primary: false });
  }
  return [...out, ...stmt.uniques];
}

/** JSON has no bigint and no infinities, so statistics store tagged strings instead. */
const encodeStats = (stats: TableStats): string =>
  JSON.stringify(stats, (_, v) => {
    if (typeof v === 'bigint') return `i${v}`;
    if (typeof v === 'string') return `t${v}`;
    return typeof v === 'number' && !Number.isFinite(v) ? `r${v}` : v;
  });
const decodeStats = (json: string): TableStats =>
  JSON.parse(json, (_, v) => {
    if (typeof v !== 'string') return v;
    return v[0] === 'i' ? BigInt(v.slice(1)) : v[0] === 'r' ? Number(v.slice(1)) : v.slice(1);
  });
