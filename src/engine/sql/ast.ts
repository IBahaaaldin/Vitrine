import type { ColumnType, Value } from '../value.ts';

export type BinaryOp =
  '+' | '-' | '*' | '/' | '%' | '||' | '=' | '<>' | '<' | '<=' | '>' | '>=' | 'IS' | 'IS NOT';

/** An expression as written. Names are not resolved yet; see plan/bind.ts for that. */
export type AstExpr =
  | { k: 'lit'; value: Value }
  | { k: 'param'; index: number }
  | { k: 'name'; table: string | null; name: string; pos: number }
  | { k: 'neg'; arg: AstExpr; pos: number }
  | { k: 'not'; arg: AstExpr }
  | { k: 'bin'; op: BinaryOp; l: AstExpr; r: AstExpr; pos: number }
  | { k: 'and' | 'or'; l: AstExpr; r: AstExpr }
  | { k: 'between'; arg: AstExpr; lo: AstExpr; hi: AstExpr; negated: boolean; pos: number }
  | { k: 'in'; arg: AstExpr; list: AstExpr[] | SelectStmt; negated: boolean; pos: number }
  | { k: 'like'; arg: AstExpr; pattern: AstExpr; negated: boolean }
  | { k: 'case'; operand: AstExpr | null; whens: [AstExpr, AstExpr][]; otherwise: AstExpr | null }
  | { k: 'cast'; arg: AstExpr; to: ColumnType }
  | { k: 'call'; name: string; args: AstExpr[]; star: boolean; distinct: boolean; pos: number }
  | { k: 'exists'; select: SelectStmt }
  | { k: 'scalar'; select: SelectStmt; pos: number };

export type SelectItem =
  | { k: 'star'; table: string | null; pos: number }
  | { k: 'expr'; expr: AstExpr; alias: string | null; text: string };

export interface TableRef {
  source: { k: 'table'; name: string } | { k: 'select'; select: SelectStmt };
  alias: string | null;
  pos: number;
}

export interface Join {
  type: 'inner' | 'left';
  table: TableRef;
  on: AstExpr | null;
}

export interface OrderItem {
  expr: AstExpr;
  desc: boolean;
}

export interface SelectStmt {
  k: 'select';
  with: { name: string; select: SelectStmt }[];
  distinct: boolean;
  items: SelectItem[];
  from: TableRef | null;
  joins: Join[];
  where: AstExpr | null;
  groupBy: AstExpr[];
  having: AstExpr | null;
  orderBy: OrderItem[];
  limit: AstExpr | null;
  offset: AstExpr | null;
}

export interface ColumnDef {
  name: string;
  type: ColumnType;
  notNull: boolean;
  primaryKey: boolean;
  unique: boolean;
  default: AstExpr | null;
}

export interface CreateTableStmt {
  k: 'createTable';
  name: string;
  ifNotExists: boolean;
  columns: ColumnDef[];
  /** Table-level PRIMARY KEY (...) and UNIQUE (...) constraints. */
  uniques: { columns: string[]; primary: boolean }[];
  pos: number;
}

export interface CreateIndexStmt {
  k: 'createIndex';
  name: string;
  table: string;
  columns: string[];
  unique: boolean;
  ifNotExists: boolean;
  pos: number;
}

export type Stmt =
  | SelectStmt
  | CreateTableStmt
  | CreateIndexStmt
  | { k: 'drop'; what: 'table' | 'index'; name: string; ifExists: boolean; pos: number }
  | {
      k: 'insert';
      table: string;
      columns: string[] | null;
      source: AstExpr[][] | SelectStmt;
      pos: number;
    }
  | {
      k: 'update';
      table: string;
      set: { column: string; expr: AstExpr; pos: number }[];
      where: AstExpr | null;
      pos: number;
    }
  | { k: 'delete'; table: string; where: AstExpr | null; pos: number }
  | { k: 'begin' | 'commit' | 'rollback' }
  | { k: 'analyze' }
  | { k: 'explain'; analyze: boolean; stmt: Stmt };
