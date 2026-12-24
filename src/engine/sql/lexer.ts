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

/** Kinds of token in the order of the groups in TOKEN. Naming the groups would be slower. */
const TOKEN = new RegExp(
  [
    /(\s+)/, // space
    /(--[^\n]*|\/\*[\s\S]*?\*\/)/, // comment
    /((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/, // number
    /([\p{L}_][\p{L}\p{N}_]*)/u, // word
    /('(?:[^']|'')*')/, // string
    /("(?:[^"]|"")*")/, // quoted name
    /(\?)/, // parameter
    /<=|>=|<>|!=|==|\|\||[-+*/%<>=(),.;]/, // operator
  ]
    .map((part) => part.source)
    .join('|'),
  'uy',
);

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
    const start = at;
    at = TOKEN.lastIndex;
    if (m[1]) continue;
    const push = (kind: TokenKind, text: string) => out.push({ kind, text, start, end: at });
    const [, , comment, number, word, string, quoted, param] = m;
    if (comment) {
      if (options.comments) push('comment', comment);
    } else if (number) push('number', number);
    else if (word) {
      const upper = word.toUpperCase();
      if (KEYWORDS.has(upper)) push('keyword', upper);
      else push('ident', word);
    } else if (string) push('string', string.slice(1, -1).replaceAll("''", "'"));
    else if (quoted) push('ident', quoted.slice(1, -1).replaceAll('""', '"'));
    else if (param) push('param', '?');
    else push('op', m[0]);
  }
  out.push({ kind: 'eof', text: '', start: sql.length, end: sql.length });
  return out;
}
