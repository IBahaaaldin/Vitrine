import { SqlError } from '../errors.ts';
import { type ColumnType, INT64_MAX } from '../value.ts';
import type {
  AstExpr,
  BinaryOp,
  ColumnDef,
  Join,
  OrderItem,
  SelectItem,
  SelectStmt,
  Stmt,
  TableRef,
} from './ast.ts';
import { type Token, tokenize } from './lexer.ts';

export interface ParsedStmt {
  stmt: Stmt;
  text: string;
  /** Number of `?` placeholders. */
  params: number;
}

/** Binding powers, loosest first. These match SQLite, where `=` binds looser than `<`. */
const POWER: Record<string, number> = {
  OR: 1,
  AND: 2,
  // NOT is 3, see parsePrefix
  '=': 4,
  '==': 4,
  '<>': 4,
  '!=': 4,
  IS: 4,
  IN: 4,
  LIKE: 4,
  BETWEEN: 4,
  NOT: 4, // as in NOT IN, NOT LIKE, NOT BETWEEN
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
  '||': 8,
};

const TYPES: Record<string, ColumnType> = {
  INTEGER: 'INTEGER',
  INT: 'INTEGER',
  BIGINT: 'INTEGER',
  REAL: 'REAL',
  DOUBLE: 'REAL',
  FLOAT: 'REAL',
  TEXT: 'TEXT',
  VARCHAR: 'TEXT',
};

/** Splits a script into statements and parses each one. */
export function parseScript(sql: string): ParsedStmt[] {
  const parser = new Parser(sql);
  const out: ParsedStmt[] = [];
  for (;;) {
    while (parser.op(';'));
    if (parser.atEnd()) return out;
    out.push(parser.statement());
  }
}

export function parseStatement(sql: string): ParsedStmt {
  const all = parseScript(sql);
  if (all.length !== 1) throw new SqlError(`expected one statement, got ${all.length}`);
  return all[0];
}

class Parser {
  private readonly sql: string;
  private readonly tokens: Token[];
  private at = 0;
  private params = 0;

  constructor(sql: string) {
    this.sql = sql;
    this.tokens = tokenize(sql);
  }

  // -------------------------------------------------------------- token helpers

  private get tok(): Token {
    return this.tokens[this.at];
  }
  atEnd(): boolean {
    return this.tok.kind === 'eof';
  }
  private isKw(...words: string[]): boolean {
    return this.tok.kind === 'keyword' && words.includes(this.tok.text);
  }
  private kw(...words: string[]): boolean {
    for (let i = 0; i < words.length; i++) {
      const t = this.tokens[this.at + i];
      if (t?.kind !== 'keyword' || t.text !== words[i]) return false;
    }
    this.at += words.length;
    return true;
  }
  private isOp(text: string): boolean {
    return this.tok.kind === 'op' && this.tok.text === text;
  }
  op(text: string): boolean {
    if (!this.isOp(text)) return false;
    this.at++;
    return true;
  }
  private fail(expected: string): never {
    const t = this.tok;
    const got =
      t.kind === 'eof' ? 'the end of the statement' : `"${this.sql.slice(t.start, t.end)}"`;
    throw new SqlError(`expected ${expected}, got ${got}`, t.start);
  }
  private needKw(...words: string[]): void {
    if (!this.kw(...words)) this.fail(words.join(' '));
  }
  private needOp(text: string): void {
    if (!this.op(text)) this.fail(`"${text}"`);
  }
  private ident(what: string): string {
    if (this.tok.kind !== 'ident') this.fail(what);
    return this.tokens[this.at++].text;
  }
  private list<T>(item: () => T): T[] {
    const out = [item()];
    while (this.op(',')) out.push(item());
    return out;
  }
  private parens<T>(body: () => T): T {
    this.needOp('(');
    const out = body();
    this.needOp(')');
    return out;
  }

  // -------------------------------------------------------------- statements

  statement(): ParsedStmt {
    const start = this.tok.start;
    this.params = 0;
    const stmt = this.parseStmt();
    if (!this.atEnd() && !this.isOp(';')) this.fail('";" or the end of the statement');
    const text = this.sql.slice(start, this.tokens[this.at - 1].end);
    return { stmt, text, params: this.params };
  }

  private parseStmt(): Stmt {
    if (this.isKw('SELECT', 'WITH')) return this.select();
    const pos = this.tok.start;
    if (this.kw('EXPLAIN')) {
      const analyze = this.kw('ANALYZE');
      return { k: 'explain', analyze, stmt: this.parseStmt() };
    }
    if (this.kw('INSERT')) return this.insert(pos);
    if (this.kw('UPDATE')) return this.update(pos);
    if (this.kw('DELETE')) {
      this.needKw('FROM');
      const table = this.ident('a table name');
      return { k: 'delete', table, where: this.kw('WHERE') ? this.expr() : null, pos };
    }
    if (this.kw('CREATE')) {
      if (this.kw('TABLE')) return this.createTable(pos);
      const unique = this.kw('UNIQUE');
      if (this.kw('INDEX')) return this.createIndex(unique, pos);
      this.fail(unique ? 'INDEX' : 'TABLE or INDEX');
    }
    if (this.kw('DROP')) {
      const what = this.kw('TABLE')
        ? 'table'
        : this.kw('INDEX')
          ? 'index'
          : this.fail('TABLE or INDEX');
      const ifExists = this.kw('IF', 'EXISTS');
      return { k: 'drop', what, name: this.ident(`a name`), ifExists, pos };
    }
    if (this.kw('BEGIN')) {
      this.kw('TRANSACTION');
      return { k: 'begin' };
    }
    if (this.kw('COMMIT')) return { k: 'commit' };
    if (this.kw('ROLLBACK')) return { k: 'rollback' };
    if (this.kw('ANALYZE')) return { k: 'analyze' };
    return this.fail('a statement');
  }

  private createTable(pos: number): Stmt {
    const ifNotExists = this.kw('IF', 'NOT', 'EXISTS');
    const name = this.ident('a table name');
    const columns: ColumnDef[] = [];
    const uniques: { columns: string[]; primary: boolean }[] = [];
    this.parens(() =>
      this.list(() => {
        const primary = this.kw('PRIMARY', 'KEY');
        if (primary || this.kw('UNIQUE')) {
          uniques.push({
            columns: this.parens(() => this.list(() => this.ident('a column'))),
            primary,
          });
        } else {
          columns.push(this.columnDef());
        }
      }),
    );
    return { k: 'createTable', name, ifNotExists, columns, uniques, pos };
  }

  private columnDef(): ColumnDef {
    const name = this.ident('a column name');
    const typePos = this.tok.start;
    const typeName = this.ident('a column type').toUpperCase();
    const type = TYPES[typeName];
    if (!type) throw new SqlError(`unknown type ${typeName} (use INTEGER, REAL or TEXT)`, typePos);
    if (this.op('(')) {
      while (!this.op(')')) this.at++; // VARCHAR(80): lengths are accepted and ignored
    }
    const def: ColumnDef = {
      name,
      type,
      notNull: false,
      primaryKey: false,
      unique: false,
      default: null,
    };
    for (;;) {
      if (this.kw('NOT', 'NULL')) def.notNull = true;
      else if (this.kw('PRIMARY', 'KEY')) def.primaryKey = true;
      else if (this.kw('UNIQUE')) def.unique = true;
      else if (this.kw('DEFAULT')) def.default = this.prefix();
      else return def;
    }
  }

  private createIndex(unique: boolean, pos: number): Stmt {
    const ifNotExists = this.kw('IF', 'NOT', 'EXISTS');
    const name = this.ident('an index name');
    this.needKw('ON');
    const table = this.ident('a table name');
    const columns = this.parens(() => this.list(() => this.ident('a column')));
    return { k: 'createIndex', name, table, columns, unique, ifNotExists, pos };
  }

  private insert(pos: number): Stmt {
    this.needKw('INTO');
    const table = this.ident('a table name');
    const columns = this.isOp('(')
      ? this.parens(() => this.list(() => this.ident('a column')))
      : null;
    if (this.isKw('SELECT', 'WITH'))
      return { k: 'insert', table, columns, source: this.select(), pos };
    this.needKw('VALUES');
    const source = this.list(() => this.parens(() => this.list(() => this.expr())));
    return { k: 'insert', table, columns, source, pos };
  }

  private update(pos: number): Stmt {
    const table = this.ident('a table name');
    this.needKw('SET');
    const set = this.list(() => {
      const at = this.tok.start;
      const column = this.ident('a column');
      this.needOp('=');
      return { column, expr: this.expr(), pos: at };
    });
    return { k: 'update', table, set, where: this.kw('WHERE') ? this.expr() : null, pos };
  }

  // -------------------------------------------------------------- SELECT

  private select(): SelectStmt {
    const ctes = this.kw('WITH')
      ? this.list(() => {
          const name = this.ident('a name');
          this.needKw('AS');
          return { name, select: this.parens(() => this.select()) };
        })
      : [];
    this.needKw('SELECT');
    const distinct = this.kw('DISTINCT');
    if (!distinct) this.kw('ALL');
    const items = this.list(() => this.selectItem());
    let from: TableRef | null = null;
    const joins: Join[] = [];
    if (this.kw('FROM')) {
      from = this.tableRef();
      for (let j = this.join(); j; j = this.join()) joins.push(j);
    }
    const where = this.kw('WHERE') ? this.expr() : null;
    const groupBy = this.kw('GROUP', 'BY') ? this.list(() => this.expr()) : [];
    const having = this.kw('HAVING') ? this.expr() : null;
    if (this.isKw('UNION')) throw new SqlError('UNION is not supported', this.tok.start);
    const orderBy = this.kw('ORDER', 'BY') ? this.list(() => this.orderItem()) : [];
    const limit = this.kw('LIMIT') ? this.expr() : null;
    const offset = limit && this.kw('OFFSET') ? this.expr() : null;
    return {
      k: 'select',
      with: ctes,
      distinct,
      items,
      from,
      joins,
      where,
      groupBy,
      having,
      orderBy,
      limit,
      offset,
    };
  }

  private orderItem(): OrderItem {
    const expr = this.expr();
    const desc = this.kw('DESC');
    if (!desc) this.kw('ASC');
    return { expr, desc };
  }

  private selectItem(): SelectItem {
    const pos = this.tok.start;
    if (this.op('*')) return { k: 'star', table: null, pos };
    const [name, dot, star] = this.tokens.slice(this.at, this.at + 3);
    if (name.kind === 'ident' && dot?.text === '.' && star?.kind === 'op' && star.text === '*') {
      this.at += 3;
      return { k: 'star', table: name.text, pos };
    }
    const expr = this.expr();
    const text = this.sql.slice(pos, this.tokens[this.at - 1].end);
    return { k: 'expr', expr, alias: this.alias(), text };
  }

  private alias(): string | null {
    if (this.kw('AS')) return this.ident('an alias');
    return this.tok.kind === 'ident' ? this.ident('an alias') : null;
  }

  private tableRef(): TableRef {
    const pos = this.tok.start;
    if (this.isOp('(')) {
      const select = this.parens(() => this.select());
      return { source: { k: 'select', select }, alias: this.alias(), pos };
    }
    const name = this.ident('a table name');
    return { source: { k: 'table', name }, alias: this.alias(), pos };
  }

  private join(): Join | null {
    if (this.op(',') || this.kw('CROSS', 'JOIN')) {
      return { type: 'inner', table: this.tableRef(), on: null };
    }
    if (this.isKw('RIGHT', 'FULL')) {
      throw new SqlError(`${this.tok.text} JOIN is not supported`, this.tok.start);
    }
    const left = this.kw('LEFT');
    if (left) this.kw('OUTER');
    else if (!this.kw('INNER') && !this.isKw('JOIN')) return null;
    this.needKw('JOIN');
    const table = this.tableRef();
    if (this.isKw('USING')) throw new SqlError('USING is not supported, use ON', this.tok.start);
    if (left && !this.isKw('ON')) this.fail('ON');
    return { type: left ? 'left' : 'inner', table, on: this.kw('ON') ? this.expr() : null };
  }

  // -------------------------------------------------------------- expressions

  /** Pratt parser: keeps extending the left side while operators bind tighter than `min`. */
  private expr(min = 0): AstExpr {
    let left = this.kw('NOT') ? this.not() : this.prefix();
    for (;;) {
      const t = this.tok;
      const power = t.kind === 'op' || t.kind === 'keyword' ? (POWER[t.text] ?? 0) : 0;
      if (power <= min) return left;
      left = this.infix(left, t, power);
    }
  }

  private not(): AstExpr {
    if (this.isKw('EXISTS')) return { k: 'not', arg: this.prefix() };
    return { k: 'not', arg: this.expr(3) };
  }

  private infix(l: AstExpr, t: Token, power: number): AstExpr {
    const pos = t.start;
    this.at++;
    switch (t.text) {
      case 'AND':
        return { k: 'and', l, r: this.expr(power) };
      case 'OR':
        return { k: 'or', l, r: this.expr(power) };
      case 'IS': {
        const op = this.kw('NOT') ? 'IS NOT' : 'IS';
        return { k: 'bin', op, l, r: this.expr(power), pos };
      }
      case 'NOT':
        if (!this.isKw('IN', 'LIKE', 'BETWEEN')) this.fail('IN, LIKE or BETWEEN');
        return this.predicate(l, this.tokens[this.at++].text, true, power, pos);
      case 'IN':
      case 'LIKE':
      case 'BETWEEN':
        return this.predicate(l, t.text, false, power, pos);
      default: {
        const op = t.text === '==' ? '=' : t.text === '!=' ? '<>' : t.text;
        return { k: 'bin', op: op as BinaryOp, l, r: this.expr(power), pos };
      }
    }
  }

  private predicate(
    arg: AstExpr,
    word: string,
    negated: boolean,
    power: number,
    pos: number,
  ): AstExpr {
    if (word === 'LIKE') {
      const pattern = this.expr(power);
      if (this.isKw('ESCAPE')) throw new SqlError('ESCAPE is not supported', this.tok.start);
      return { k: 'like', arg, pattern, negated };
    }
    if (word === 'BETWEEN') {
      const lo = this.expr(power);
      this.needKw('AND');
      return { k: 'between', arg, lo, hi: this.expr(power), negated, pos };
    }
    const list = this.parens(() =>
      this.isKw('SELECT', 'WITH') ? this.select() : this.list(() => this.expr()),
    );
    return { k: 'in', arg, list, negated, pos };
  }

  private prefix(): AstExpr {
    const t = this.tok;
    const pos = t.start;
    switch (t.kind) {
      case 'number': {
        this.at++;
        if (/^\d+$/.test(t.text)) {
          const n = BigInt(t.text);
          if (n <= INT64_MAX) return { k: 'lit', value: n };
        }
        return { k: 'lit', value: Number(t.text) };
      }
      case 'string':
        this.at++;
        return { k: 'lit', value: t.text };
      case 'param':
        this.at++;
        return { k: 'param', index: this.params++ };
      case 'op':
        if (this.op('-')) {
          const arg = this.expr(8);
          if (arg.k === 'lit' && typeof arg.value === 'bigint')
            return { k: 'lit', value: -arg.value };
          if (arg.k === 'lit' && typeof arg.value === 'number')
            return { k: 'lit', value: -arg.value };
          return { k: 'neg', arg, pos };
        }
        if (this.op('+')) return this.expr(8);
        if (this.isOp('(')) {
          return this.parens(() =>
            this.isKw('SELECT', 'WITH')
              ? { k: 'scalar' as const, select: this.select(), pos }
              : this.expr(),
          );
        }
        return this.fail('an expression');
      case 'keyword':
        if (this.kw('NULL')) return { k: 'lit', value: null };
        if (this.kw('EXISTS')) return { k: 'exists', select: this.parens(() => this.select()) };
        if (this.kw('CASE')) return this.caseExpr();
        if (this.kw('CAST')) {
          return this.parens(() => {
            const arg = this.expr();
            this.needKw('AS');
            const at = this.tok.start;
            const to = TYPES[this.ident('a type').toUpperCase()];
            if (!to) throw new SqlError('unknown type (use INTEGER, REAL or TEXT)', at);
            return { k: 'cast' as const, arg, to };
          });
        }
        return this.fail('an expression');
      case 'ident':
        return this.nameOrCall();
      default:
        return this.fail('an expression');
    }
  }

  private nameOrCall(): AstExpr {
    const pos = this.tok.start;
    const name = this.ident('a name');
    if (this.op('.')) return { k: 'name', table: name, name: this.ident('a column'), pos };
    if (!this.op('(')) {
      const upper = name.toUpperCase();
      if (upper === 'TRUE' || upper === 'FALSE')
        return { k: 'lit', value: upper === 'TRUE' ? 1n : 0n };
      return { k: 'name', table: null, name, pos };
    }
    const call = { k: 'call' as const, name: name.toUpperCase(), pos };
    if (this.op('*')) {
      this.needOp(')');
      return { ...call, args: [], star: true, distinct: false };
    }
    const distinct = this.kw('DISTINCT');
    const args = this.isOp(')') ? [] : this.list(() => this.expr());
    this.needOp(')');
    return { ...call, args, star: false, distinct };
  }

  private caseExpr(): AstExpr {
    const operand = this.isKw('WHEN') ? null : this.expr();
    const whens: [AstExpr, AstExpr][] = [];
    while (this.kw('WHEN')) {
      const when = this.expr();
      this.needKw('THEN');
      whens.push([when, this.expr()]);
    }
    if (whens.length === 0) this.fail('WHEN');
    const otherwise = this.kw('ELSE') ? this.expr() : null;
    this.needKw('END');
    return { k: 'case', operand, whens, otherwise };
  }
}
