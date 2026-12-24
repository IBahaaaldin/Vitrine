import { SqlError } from '../errors.ts';

export type TokenKind =
  'keyword' | 'ident' | 'number' | 'string' | 'op' | 'param' | 'comment' | 'eof';

export interface Token {
  kind: TokenKind;
  /** Upper-cased for keywords, unquoted for strings and identifiers, verbatim otherwise. */
  text: string;
  start: number;
  end: number;
}

const KEYWORDS = new Set(
  `ALL ANALYZE AND AS ASC BEGIN BETWEEN BY CASE CAST COMMIT CREATE CROSS DEFAULT DELETE DESC
  DISTINCT DROP ELSE END ESCAPE EXISTS EXPLAIN FROM FULL GROUP HAVING IF IN INDEX INNER INSERT
  INTO IS JOIN KEY LEFT LIKE LIMIT NOT NULL OFFSET ON OR ORDER OUTER PRIMARY RIGHT ROLLBACK
  SELECT SET TABLE THEN TRANSACTION UNION UNIQUE UPDATE USING VALUES WHEN WHERE WITH`.split(/\s+/),
);

const TOKEN =
  /(?<space>\s+)|(?<comment>--[^\n]*|\/\*[\s\S]*?\*\/)|(?<number>(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|(?<word>[\p{L}_][\p{L}\p{N}_]*)|(?<string>'(?:[^']|'')*')|(?<quoted>"(?:[^"]|"")*")|(?<param>\?)|(?<op><=|>=|<>|!=|==|\|\||[-+*/%<>=(),.;])/uy;

export function tokenize(sql: string, options: { comments?: boolean } = {}): Token[] {
  const out: Token[] = [];
  let at = 0;
  while (at < sql.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(sql);
    if (!m) {
      const c = sql[at];
      if (c === "'" || c === '"') throw new SqlError(`unterminated ${c}`, at);
      throw new SqlError(
        `unexpected character "${String.fromCodePoint(sql.codePointAt(at)!)}"`,
        at,
      );
    }
    const g = m.groups!;
    const start = at;
    at = TOKEN.lastIndex;
    const push = (kind: TokenKind, text: string) => out.push({ kind, text, start, end: at });
    if (g.space) continue;
    if (g.comment) {
      if (options.comments) push('comment', g.comment);
    } else if (g.number) push('number', g.number);
    else if (g.word) {
      const upper = g.word.toUpperCase();
      if (KEYWORDS.has(upper)) push('keyword', upper);
      else push('ident', g.word);
    } else if (g.string) push('string', g.string.slice(1, -1).replaceAll("''", "'"));
    else if (g.quoted) push('ident', g.quoted.slice(1, -1).replaceAll('""', '"'));
    else if (g.param) push('param', '?');
    else push('op', m[0]);
  }
  out.push({ kind: 'eof', text: '', start: sql.length, end: sql.length });
  return out;
}
