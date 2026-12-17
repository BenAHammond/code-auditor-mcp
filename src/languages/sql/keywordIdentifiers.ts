/**
 * Quote PostgreSQL non-reserved keywords that stand as identifiers.
 *
 * Postgres lets an UNRESERVED keyword be a bare column name
 * (`SELECT id, at FROM t`, `INSERT INTO t (org_id, at) …`). The grammar the
 * auditor parses with rejects some of them (`at`, `global`, `local`, `session`,
 * `partition`, …), and a rejected statement loses every table it names. The
 * parser retries a failed statement with those words double-quoted where they
 * stand as identifiers; the retry is kept only if it parses.
 *
 * "Stands as an identifier" is read from the neighbouring tokens, so a keyword
 * doing its grammatical job is left alone: `ORDER BY`, `ON DELETE CASCADE`,
 * `DO UPDATE SET`, `PARTITION BY`, `NULLS LAST`, `AT TIME ZONE` all keep their
 * words. Table positions (`FROM session`) are not rewritten. In `CREATE TABLE`
 * / `ALTER TABLE`, a keyword opening a column definition (`(at timestamptz`,
 * `, local text`, `ADD COLUMN at …`) is the column's name.
 */
import { PG_UNRESERVED_KEYWORDS } from './pgUnreservedKeywords.generated.js';

type Token = { text: string; start: number; end: number; word: boolean };

/** Tokens before an identifier: a list separator, an opening paren, or a clause
 *  keyword whose next operand is a column. */
const PREV_WORDS = new Set(['select', 'set', 'where', 'and', 'or', 'by', 'on', 'distinct', 'returning', 'when', 'then', 'else', 'having', 'not']);
const PREV_PUNCT = new Set([',', '(', '=', '<', '>']);

/** Tokens after an identifier: a separator, a closing paren, an operator, or a
 *  keyword that follows an operand. */
const NEXT_WORDS = new Set(['from', 'as', 'asc', 'desc', 'is', 'in', 'not', 'like', 'ilike', 'and', 'or', 'nulls', 'between', 'where', 'group', 'order', 'limit', 'having', 'returning']);
const NEXT_PUNCT = new Set([',', ')', '=', '<', '>', '!', ';', '+', '-', '*', '/', '|', ':']);

/**
 * Split SQL into word and punctuation tokens, skipping string literals,
 * quoted identifiers and dollar-quoted bodies (they are never rewritten).
 */
function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue; } break; }
        j++;
      }
      out.push({ text: sql.slice(i, j + 1), start: i, end: j + 1, word: false });
      i = j + 1;
      continue;
    }
    const dollar = /^\$([A-Za-z_]*)\$/.exec(sql.slice(i));
    if (dollar) {
      const close = sql.indexOf(dollar[0], i + dollar[0].length);
      const end = close < 0 ? sql.length : close + dollar[0].length;
      out.push({ text: sql.slice(i, end), start: i, end, word: false });
      i = end;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i));
    if (word) {
      out.push({ text: word[0], start: i, end: i + word[0].length, word: true });
      i += word[0].length;
      continue;
    }
    out.push({ text: c, start: i, end: i + 1, word: false });
    i++;
  }
  return out;
}

function isPrevContext(t: Token | undefined): boolean {
  if (!t) return false;
  return t.word ? PREV_WORDS.has(t.text.toLowerCase()) : PREV_PUNCT.has(t.text) || t.text === '.';
}

/** Openers of a column definition in table DDL. */
const DEFINITION_PREV_WORDS = new Set(['add', 'column']);

/** True for `CREATE TABLE` / `ALTER TABLE` (optionally `TEMP`, `UNLOGGED`, …). */
function isTableDdl(tokens: readonly Token[]): boolean {
  const words = tokens.slice(0, 4).filter((t) => t.word).map((t) => t.text.toLowerCase());
  return (words[0] === 'create' || words[0] === 'alter') && words.slice(1).includes('table');
}

/** A column definition's name: after `(`, `,`, `ADD` or `COLUMN`, followed by
 *  its type (a word). `EXCLUDE USING` is a constraint, not a column. */
function isColumnDefinition(prev: Token | undefined, next: Token | undefined): boolean {
  if (!prev || !next?.word || next.text.toLowerCase() === 'using') return false;
  return prev.word ? DEFINITION_PREV_WORDS.has(prev.text.toLowerCase()) : prev.text === '(' || prev.text === ',';
}

function isNextContext(t: Token | undefined): boolean {
  if (!t) return true; // end of statement
  return t.word ? NEXT_WORDS.has(t.text.toLowerCase()) : NEXT_PUNCT.has(t.text);
}

/**
 * The statement with every PostgreSQL UNRESERVED keyword that stands as an
 * identifier double-quoted (lowercased, which is how Postgres folds a bare
 * identifier, so the name is unchanged). Returns the input when nothing
 * qualifies.
 *
 * @param sql One SQL statement.
 * @returns The rewritten statement.
 */
export function quoteKeywordIdentifiers(sql: string): string {
  const tokens = tokenize(sql);
  const ddl = isTableDdl(tokens);
  let out = '';
  let last = 0;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (!t.word || !PG_UNRESERVED_KEYWORDS.has(t.text.toLowerCase())) continue;
    const prev = tokens[k - 1];
    const next = tokens[k + 1];
    // `alias.at`: a qualified column, unless it is a call (`schema.fn(`).
    const qualified = prev?.text === '.' && next?.text !== '(';
    const definition = ddl && isColumnDefinition(prev, next);
    if (!qualified && !definition && !(isPrevContext(prev) && prev?.text !== '.' && isNextContext(next))) continue;
    out += sql.slice(last, t.start) + `"${t.text.toLowerCase()}"`;
    last = t.end;
  }
  return last === 0 ? sql : out + sql.slice(last);
}
