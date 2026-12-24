/**
 * Where a file's SQL statements are written: the offsets of query sites
 * (statement-shaped text in a query call or a SQL string), found by keyword
 * scan and confirmed by the SQL parser.
 */

import { DEFAULT_SQL_DIALECT, parseSql } from '../sql/sqlAst.js';
import { countSqlKeywordOccurrences, SQL_QUERY_PATTERNS } from './dynamicSqlCandidates.js';

/** Located SQL-keyword occurrences — the offset form of
 *  {@link countSqlKeywordOccurrences}, returning each keyword's start offset and
 *  its label. The caller passes call-body-stripped text (same length as the
 *  original, so offsets map 1:1 onto it). */
function findSqlKeywordOffsets(text: string): QuerySiteOffset[] {
  const sites: QuerySiteOffset[] = [];
  for (const { keyword, pattern } of SQL_QUERY_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      if (!startsWord(text, m.index)) continue;
      if (!beginsStatement(keyword, text, m.index, m.index + m[0].length)) continue;
      sites.push({ offset: m.index, method: keyword });
    }
  }
  return sites;
}

/** True when the match at `index` begins a word: `FilterSelect` and `onUpdate` hold no keyword. */
function startsWord(text: string, index: number): boolean {
  return index === 0 || !/[\w$]/.test(text[index - 1]);
}

/**
 * Whether the keyword at [start, end) begins a statement. Its statement shape
 * (below) settles it. A SELECT with no table (`select 1`, `select @@rowcount`)
 * still counts when the keyword is written as SQL is written, all upper or all
 * lower case, and the statement parses: a title-case "Select status" begins a
 * sentence, though it parses too.
 */
function beginsStatement(keyword: string, text: string, start: number, end: number): boolean {
  const shape = STATEMENT_SHAPE[keyword];
  if (!shape) return true;
  if (keyword === 'SELECT' && NESTED_SELECT_BEFORE.test(text.slice(Math.max(0, start - 40), start))) return false;
  const rest = statementWindow(text, start, end);
  if (shape.test(rest)) return true;
  if (keyword !== 'SELECT') return false;
  const word = text.slice(start, start + keyword.length);
  if (word !== word.toUpperCase() && word !== word.toLowerCase()) return false;
  // When the literal's opener was not seen, its end is one of the window's
  // first quotes: try the statement cut at each.
  const cuts = [rest.length];
  for (let i = 0; i < rest.length && cuts.length < 4; i++) if (QUOTES.has(rest[i])) cuts.push(i);
  return cuts.some((cut) => parseSql(`${word} ${rest.slice(0, cut)}`.trim(), DEFAULT_SQL_DIALECT).ok);
}

/**
 * What precedes a SELECT that belongs to an enclosing statement: a
 * parenthesized subquery or CTE body (`AS (SELECT …`, `FROM (SELECT 1)`) or a
 * set operation's next arm (`UNION ALL SELECT`). One statement is one query.
 */
const NESTED_SELECT_BEFORE = /(?:\(|\b(?:UNION|INTERSECT|EXCEPT|ALL|DISTINCT))\s*$/i;

/**
 * What must follow a keyword for it to begin a statement. A bare keyword is
 * English as often as SQL: "Select a role", "Update User" and a JSX `<Select>`
 * are not queries, and "Select status" even parses as one. A query names its
 * table: SELECT reads FROM one, UPDATE names one (possibly interpolated,
 * `UPDATE ${table} SET`) then SET. INSERT and DELETE
 * patterns already carry their INTO / FROM.
 */
const STATEMENT_SHAPE: Readonly<Record<string, RegExp>> = {
  SELECT: /\bFROM\b/i,
  UPDATE: /^\s*(?:\$\{[^}]*\}|[\w."`[\]])+\s+SET\b/i,
};

const QUOTES = new Set(["'", '"', '`']);

/**
 * The text after a keyword that can still belong to its statement. When the
 * keyword opens a string literal (only whitespace between it and a quote), the
 * statement runs to that quote's next occurrence, so a quoted identifier of
 * another kind (`SELECT "id" FROM t` in a template) stays inside; an escaped
 * character never ends it. Otherwise (the keyword is mid-literal, as in
 * `; select \`name\` from …`) it stops at markup (`<`), a brace or a
 * semicolon, never at `>`, which SQL compares with.
 */
function statementWindow(text: string, start: number, end: number): string {
  let i = start - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  const opener = i >= 0 && QUOTES.has(text[i]) ? text[i] : null;
  const limit = Math.min(text.length, end + 4000);
  let j = end;
  while (j < limit) {
    const c = text[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '$' && text[j + 1] === '{') {
      const close = text.indexOf('}', j + 2);
      j = close === -1 ? limit : close + 1;
      continue;
    }
    if (opener ? c === opener : c === '<' || c === '{' || c === '}' || c === ';') break;
    j++;
  }
  return text.slice(end, Math.min(j, limit));
}

/** A located query site: the character offset of the site's method name plus a
 *  mechanism label. The producer converts the offset to a line/column. */
export interface QuerySiteOffset {
  offset: number;
  method: string;
}

/**
 * Locate every DB-query site in a source slice — the located counterpart of
 * {@link countQueries}. The three components match `countQueries` exactly (the
 * eager execution-method call sites, the `.exec`-with-SQL sites, and the
 * standalone SQL-keyword sites over the call-body-stripped text), so the two can
 * never drift: `countQueries` is `extractQuerySiteOffsets(...).length`. Each
 * site's `offset` points at the method name (for a call) or keyword start (for a
 * standalone keyword), and `method` is the label the fact carries.
 *
 * @param text The source slice to scan.
 * @returns One located site per query the slice issues.
 */
export function extractQuerySiteOffsets(text: string): QuerySiteOffset[] {
  const sites: QuerySiteOffset[] = [];

  // Eager execution-method call sites.
  const callRe = /\.(query|execute|run|first|raw|batch)\b[^()\n]*\(|(?<!Promise)\.(all)\b[^()\n]*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(text)) !== null) {
    sites.push({ offset: m.index + 1, method: m[1] ?? m[2] });
  }

  // A prepared statement run by a row reader chained onto it
  // (`db.prepare(sql).get(id)`, `.iterate(…)`): preparing does not run the SQL,
  // the reader does. `.run`/`.all` are counted above; a bare `.get(` is not,
  // since a Map has one too, but one chained onto `.prepare(…)` is a statement's.
  const prepareRe = /\.prepare\b[^()\n]*\(/g;
  while ((m = prepareRe.exec(text)) !== null) {
    const close = scanBalancedParens(text, m.index + m[0].length);
    const reader = /^\s*\.(get|iterate)\b[^()\n]*\(/.exec(text.slice(close));
    if (reader) sites.push({ offset: close + reader[0].indexOf('.') + 1, method: reader[1] });
    prepareRe.lastIndex = close;
  }
  // `.exec(...)` sites whose balanced body carries a SQL keyword.
  const execRe = /\.exec\b[^()\n]*\(/g;
  while ((m = execRe.exec(text)) !== null) {
    const openParen = m.index + m[0].length;
    const i = scanBalancedParens(text, openParen);
    if (countSqlKeywordOccurrences(text.slice(openParen, i - 1)) > 0) {
      sites.push({ offset: m.index + 1, method: 'exec' });
    }
    execRe.lastIndex = i;
  }

  // Standalone SQL keywords outside recognized call bodies.
  sites.push(...findSqlKeywordOffsets(stripQueryCallBodies(text)));

  return sites;
}

/**
 * Scan forward from just after an opening `(` (at `openParen`) to the matching
 * closing `)`, honouring nested parens. Returns the index just past the closing
 * paren — the position scanning should resume from. Shared by the `.exec`-body
 * probe and the eager-call body stripper so their balanced-paren walks cannot
 * drift.
 */
function scanBalancedParens(text: string, openParen: number): number {
  let depth = 1;
  let i = openParen;
  while (i < text.length && depth > 0) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    i++;
  }
  return i;
}

/**
 * Blank out the bodies of eager execution method calls (`.run()`/`.all()`/
 * `.first()`/`.raw()`/`.batch()`/`.query()`/`.execute()`) and of `.prepare()`
 * and `.exec()` calls (balanced-paren aware) so SQL keywords inside their
 * arguments are not double-counted. `.prepare()` carries SQL but does not
 * execute it (Spec 52 R1), so its body is stripped too. `.exec()` is stripped
 * because its SQL is counted by `countExecCallsWithSql` instead of leaking into
 * the standalone-keyword pass. `Promise.all(...)` is not a query and is left
 * intact so the DB calls it contains stay visible.
 *
 * @param text The function body text.
 * @returns The text with eager/`query`/`execute`/`prepare`/`exec` call bodies replaced by spaces.
 */
function stripQueryCallBodies(text: string): string {
  const re = /\.(?:query|execute|exec|prepare|run|first|raw|batch)\b[^()\n]*\(|(?<!Promise)\.all\b[^()\n]*\(/g;
  let result = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const openParen = m.index + m[0].length;
    const i = scanBalancedParens(text, openParen);
    result += text.slice(last, openParen);
    result += ' '.repeat(Math.max(0, i - openParen));
    last = i;
    re.lastIndex = i;
  }
  result += text.slice(last);
  return result;
}
