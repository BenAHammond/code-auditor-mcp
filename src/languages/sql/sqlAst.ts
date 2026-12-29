/**
 * SQL as a parsed format — the AST seam.
 *
 * Spec 70 R1: a SQL grammar joins the shipped grammars, SQL strings reaching a
 * data-access call site are parsed into an AST like any other format, and the
 * dialect is a *closed decision* — one named grammar, not a fallback ladder.
 * Here that grammar is `node-sql-parser`; the dialect is a required parameter
 * (the corpus's named {@link Dialect} discriminant, from the discovery-query
 * registry), never a hardcoded constant — guessing `sqlite` on a Postgres repo
 * would be a silent wrong answer. It is pure JavaScript (no WASM, no two-phase
 * init), so it loads synchronously through the ordinary dependency path rather
 * than the `initParsers()` WASM loader.
 *
 * The seam is {@link parseSql}: `{ ok: true, ast }` or `{ ok: false, reason }`.
 * Every rule that reads SQL facts gets an AST or it gets nothing. There is no
 * regex path to fall back to — a string the grammar cannot parse is a parse
 * failure, and the caller turns that into `cannot-fire` with the reason. The
 * twelve regex sites in the security family convert by consuming the helpers
 * below (statement kind, relations, where facts, tenant predicate, insert
 * columns, DDL facts), each of which walks the AST rather than scanning text.
 *
 * `node-sql-parser` is a CommonJS module; the default import is required in ESM.
 */
import pkg, { type AST } from 'node-sql-parser';
import { quoteKeywordIdentifiers } from './keywordIdentifiers.js';
import type { Dialect, WarehouseDialect } from '../../facts/sql.js';

const { Parser } = pkg;
const parser = new Parser();

/**
 * The named default dialect a caller parses under when detection names none.
 *
 * Spec 70 R2: parsing a SQL literal does not require *proving* the site's
 * dialect first — one grammar is named, with its dialect stated, and the parse
 * is attempted under it. When {@link detectDialect} returns null (a repo names
 * no driver, or names several), the caller still attempts the parse under this
 * default rather than abstaining before it has looked. The default is sqlite:
 * node-sql-parser's sqlite grammar is the most permissive, and the rest of this
 * module already standardizes on "the sqlite grammar" as the baseline (see the
 * `truncateConflictClause` / `ON CONFLICT` notes below).
 *
 * The honesty rule is not weakened, it moves: a literal that *parses* under the
 * default yields facts; a literal that *fails* is reported `cannot-fire` with a
 * reason naming **both** the parse failure and the fact that the dialect is
 * undetermined (so the failure may be dialect-specific syntax), never a silent
 * empty fact set.
 */
export const DEFAULT_SQL_DIALECT: Dialect = 'sqlite';

// ─── Parse result ────────────────────────────────────────────────────────────

/**
 * Closed set of statement kinds a parsed SQL statement is classified into,
 * mapped from node-sql-parser's statement `type`; anything else is `other`.
 * Carried on `SqlParseOk.kind`.
 */
export type SqlStatementKind =
  | 'select'
  | 'insert'
  | 'replace'
  | 'update'
  | 'delete'
  | 'create'
  | 'alter'
  | 'drop'
  | 'use'
  | 'other';

/**
 * Successful result of `parseSql`: the parsed AST (and every per-statement AST
 * for multi-statement input), its statement kind, and flags recording a
 * truncated `ON CONFLICT` clause.
 */
export interface SqlParseOk {
  readonly ok: true;
  readonly ast: AST;
  readonly kind: SqlStatementKind;
  /** When the input was several statements, every per-statement AST (in order). */
  readonly statements?: AST[];
  /**
   * True when a top-level `ON CONFLICT` clause was truncated before parsing (see
   * {@link truncateConflictClause}). The clause's update action is "present but
   * unread" — every fact actually extracted (target table, write status,
   * predicate presence) is answered by the parsed prefix, and this flag records
   * that a conflict clause existed rather than silently dropping it.
   */
  readonly conflictClauseTruncated?: boolean;
  /** True when the truncated conflict clause tells the app about existing rows:
   *  `DO NOTHING` (the affected-row count says whether the row was there) or
   *  `DO UPDATE … RETURNING` (the merged row carries the old values). Such an
   *  INSERT reads its target table. */
  readonly conflictReadsTarget?: boolean;
}

/**
 * Failed result of `parseSql`, carrying the reason the text could not be
 * parsed so callers report it instead of returning an empty fact set.
 */
export interface SqlParseFail {
  readonly ok: false;
  readonly reason: string;
}

/**
 * Outcome of `parseSql`: either a parsed statement or a failure with a reason,
 * discriminated on `ok`.
 */
export type SqlParseResult = SqlParseOk | SqlParseFail;

/** Map a node-sql-parser statement `type` to the closed {@link SqlStatementKind}. */
function statementKind(type: unknown): SqlStatementKind {
  switch (type) {
    case 'select': return 'select';
    case 'insert': return 'insert';
    case 'replace': return 'replace';
    case 'update': return 'update';
    case 'delete': return 'delete';
    case 'create': return 'create';
    case 'alter': return 'alter';
    case 'drop': return 'drop';
    case 'use': return 'use';
    default: return 'other';
  }
}

/** node-sql-parser's `astify` return — a single statement, a list, or nothing. */
type AstifyResult = AST[] | AST;

/** DDL statement kinds — schema definition (CREATE/ALTER/DROP/USE), not a
 *  row-level data-access query. Schema is extracted separately by the `.sql`
 *  visitor and Durable Object DDL (`pipelineAdapters.ts`); a data-access call is
 *  a DML query or an ORM operation, and a DDL literal must not surface as one. */
export function isDdlStatementKind(kind: SqlStatementKind): boolean {
  return kind === 'create' || kind === 'alter' || kind === 'drop' || kind === 'use';
}

// ─── Declared input normalization ─────────────────────────────────────────────
//
// These are *input rewrites*, not a regex fallback. Each one changes a spelling
// that node-sql-parser's grammars reject into an equivalent spelling they accept,
// without changing anything a rule reads (tables, filters, statement kind). A
// literal that still fails after normalization is a real `cannot-fire`; a literal
// these rewrites recover is parsed honestly.

/** A quote delimiter the scanner is inside, or null when at top level. */
type QuoteChar = '"' | "'" | '`';

/**
 * The standalone transaction-control statements the sqlite grammar does not
 * accept, recognized — not parsed — as SQL. A `BEGIN`/`COMMIT`/`ROLLBACK` is
 * unambiguous SQL with no data-access facts (no relations, no WHERE, not a
 * write), so it proves its receiver is a handle and contributes nothing to any
 * table/filter fact. Recognized via a closed set, case-insensitively, with an
 * optional trailing `;`.
 */
const TRANSACTION_CONTROL = new Set([
  'begin',
  'begin transaction',
  'begin deferred',
  'begin immediate',
  'begin exclusive',
  'commit',
  'commit transaction',
  'end',
  'end transaction',
  'rollback',
  'rollback transaction',
]);

/** A synthetic statement for recognized transaction control. The AST walkers
 *  treat an unknown statement type as "no relations / no where / not a write",
 *  which is exactly the facts a BEGIN/COMMIT/ROLLBACK has. */
const TRANSACTION_MARKER: AST = { type: 'transaction' } as unknown as AST;

/** True when `trimmed` is a standalone transaction-control statement. */
function isStandaloneTransactionControl(trimmed: string): boolean {
  const t = trimmed.replace(/;\s*$/, '').trim().toLowerCase();
  return TRANSACTION_CONTROL.has(t);
}

/**
 * Migration-file statements that name no *stored* table — recognized, not parsed,
 * as SQL. A `PRAGMA` / `DROP INDEX` / `DROP VIEW` / `DROP TRIGGER` / `CREATE VIEW`
 * / `CREATE TRIGGER` declares no table the rules track (an index/view/trigger is
 * not a stored table, and a PRAGMA is a connection setting), so a migration's
 * `PRAGMA foreign_keys=OFF` contributes nothing to any table/filter fact — the
 * same "recognized, no facts" move as transaction control. Recognition is
 * DDL-path only (in {@link parseSqlProgramTolerant}), never in {@link parseSql}:
 * the per-call-site path must NOT recognize a `PRAGMA`, because
 * `PRAGMA table_info(x)` names `x` and a caller reading "no tables" would take
 * that as clean (an unknown/stale-table miss). Of these, some the sqlite grammar
 * *rejects* (`PRAGMA`, `DROP INDEX`, `DROP TRIGGER`, a compound
 * `CREATE VIEW … UNION ALL`) and recognition avoids a spurious `cannot-fire`; the
 * rest (`DROP VIEW`, a simple `CREATE VIEW`, `CREATE TRIGGER`) actually parse,
 * and are recognized anyway so the DDL table walker never reads a view/trigger
 * name as a stored table. `DROP TABLE` is deliberately absent: it *does* name a
 * stored table the lifecycle rules track, and the grammar parses it. Recognized
 * via a closed keyword set, case-insensitively, with an optional trailing `;`.
 */
const NO_FACTS_DDL_PREFIXES = ['pragma', 'drop index', 'drop view', 'drop trigger', 'create view', 'create trigger'] as const;

/** A synthetic statement for recognized no-fact DDL. The AST walkers treat an
 *  unknown statement type as "no relations / no where / not a write", which is
 *  exactly the facts a PRAGMA / DROP INDEX / DROP VIEW / DROP TRIGGER has. */
const NO_FACTS_MARKER: AST = { type: 'no-facts' } as unknown as AST;

function isNoTableFactsDdl(trimmed: string): boolean {
  const t = trimmed.replace(/;\s*$/, '').trim().toLowerCase();
  for (const p of NO_FACTS_DDL_PREFIXES) {
    if (!t.startsWith(p)) continue;
    const after = t[p.length] ?? '';
    if (t.length === p.length || /\s/.test(after)) return true;
  }
  return false;
}

/**
 * Rewrite D1-style numbered positional parameters (`?1`, `?2`, …) to the bare
 * `?` the sqlite grammar accepts. Parameter numbering is an ordering hint, not a
 * fact: it does not affect which tables are read or whether a tenant predicate
 * exists, so the rewrite is lossless for every consumer of this module. A `?`
 * inside a single-quoted string literal is left untouched (that `?` is literal
 * text, not a placeholder); quoted identifiers (`"…"`, `` `…` ``) are also
 * skipped so an identifier containing `?` is not rewritten. A doubled quote
 * (`''` inside a string) stays inside the region.
 * @param sql The SQL text to rewrite.
 * @returns The SQL with D1-style numbered parameters (`?1`) rewritten to bare `?`.
 */
export function normalizePositionalParams(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          out += ch + ch;
          i += 2;
          continue;
        }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '?' && /\d/.test(sql[i + 1] ?? '')) {
      let j = i + 1;
      while (j < sql.length && /\d/.test(sql[j])) j++;
      out += '?';
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite a JavaScript template substitution (`${…}`) to the SQL placeholder
 * `?`. A `${…}` in the SQL text is a host-language interpolation — a value,
 * identifier, or table name filled in at query-composition time — which the SQL
 * grammar cannot tokenize (`${` is not a SQL spelling). A value-position
 * substitution (`WHERE id = ${id}`, `SELECT ${cols} …`) is exactly a parameter,
 * so `?` is a lossless rewrite: it preserves every table/filter fact the AST
 * walk reads. A *table-position* substitution (`FROM ${table}`) rewrites to
 * `FROM ?`, which the grammar rejects — the honest `cannot-fire`, because a
 * dynamic table name is genuinely unreadable. A `${…}` inside a quoted string
 * or quoted identifier is literal text the grammar already accepts, so it is
 * left untouched (rewriting it would corrupt a string literal that happens to
 * contain `$`).
 * @param sql The SQL text to rewrite.
 * @returns The SQL with `${…}` template substitutions rewritten to `?` placeholders.
 */
export function normalizeTemplateSubstitutions(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          out += ch + ch;
          i += 2;
          continue;
        }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '$' && sql[i + 1] === '{') {
      // Skip to the matching `}` (no nested braces in a substitution).
      let j = i + 2;
      while (j < sql.length && sql[j] !== '}') j++;
      out += '?';
      i = j < sql.length ? j + 1 : sql.length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite sqlite's length-qualified `TEXT(N)` type spelling to `VARCHAR(N)`.
 * Drizzle's sqlite dialect emits `text(N)` for string columns, and
 * node-sql-parser's sqlite grammar accepts the length form only for `varchar(N)`
 * — it rejects `text(N)` even though sqlite itself accepts it. SQLite gives
 * `TEXT(N)` and `VARCHAR(N)` the same TEXT affinity, so the rewrite is lossless
 * for every fact an AST walk reads (table/column names, types, declared lengths)
 * and recovers a statement that would otherwise report a spurious `cannot-fire`.
 * Only the `text` keyword *immediately followed by `(`* is rewritten — a bare
 * `text` (no length), a longer identifier (`textual`), and any occurrence inside
 * a string literal or quoted identifier are left intact.
 * @param sql The SQL text to rewrite.
 * @returns The SQL with length-qualified `text(N)` rewritten to `varchar(N)`.
 */
export function normalizeSqliteTextLength(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += ch + ch; i += 2; continue; }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    // `text` as a whole word, followed by optional whitespace then `(`.
    if (ch === 't' || ch === 'T') {
      const word = sql.slice(i, i + 4);
      if (word.toLowerCase() === 'text') {
        const prev = i === 0 ? '' : sql[i - 1];
        const next = sql[i + 4] ?? '';
        const wordStart = i === 0 || !/[a-zA-Z0-9_$]/.test(prev);
        const wordEnd = !/[a-zA-Z0-9_$]/.test(next);
        let j = i + 4;
        while (j < sql.length && /\s/.test(sql[j])) j++;
        if (wordStart && wordEnd && sql[j] === '(') {
          out += 'varchar';
          i += 4;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite a string literal whose entire content is one backslash (`'\'`) to the
 * doubled spelling (`'\\'`). SQLite spells "the escape character is a single
 * backslash" as `'\'`, but node-sql-parser's lexer reads the bare `'\'` as an
 * unterminated escaped-quote (`\'` with no closing quote) and rejects the whole
 * statement — so a `LIKE … ESCAPE '\'` clause (recall-protocol's FTS-escape
 * spelling) fails to parse. Doubling the backslash is the same value spelled the
 * way the grammar accepts (`'\\'` is one literal backslash), so the rewrite is
 * lossless: the escape character is still one backslash, and no fact a rule
 * reads (relations, filters, statement kind) changes. Only the exact three-char
 * sequence `'\'` is rewritten, and only where it opens a string literal (never
 * inside a quoted identifier or a longer string), so a `'\''` (backslash then
 * escaped quote) or a double-quoted identifier containing `'\'` is left intact.
 * @param sql The SQL text to rewrite.
 * @returns The SQL with a lone-backslash string literal rewritten to `'\\'`.
 */
export function normalizeEscapeClause(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += ch + ch; i += 2; continue; }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (ch === "'" && sql[i + 1] === '\\' && sql[i + 2] === "'" && sql[i + 3] !== "'") {
        out += "'\\\\'";
        i += 3;
        continue;
      }
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** The count a bound `LIMIT ?` is parsed as: the caller's value is unknown, and
 *  any count above one reads as a batch, as a bound `LIMIT $2` does. */
export const BOUND_LIMIT = 1000;

/**
 * Rewrite a bare `?` placeholder in a `LIMIT`/`OFFSET` clause to a literal
 * (`LIMIT {@link BOUND_LIMIT}` / `OFFSET 0`). node-sql-parser's sqlite grammar accepts `LIMIT 5`
 * but rejects `LIMIT ?` (a bound-parameter limit) even though sqlite itself
 * accepts it — so a parameterized `SELECT … LIMIT ? OFFSET ?` (recall-protocol's
 * paging spelling) fails to parse. The fact a rule reads from a LIMIT/OFFSET
 * clause is its presence (see `whereFacts`) and whether its count is a
 * single row (`readsABatchOfRows`): a bound count stays "a limit, not one row",
 * as `LIMIT $2` does. The
 * rewrite fires only on a bare `?` immediately after the keyword (whitespace
 * optional), and skips string literals and quoted identifiers.
 * @param sql The SQL text to rewrite.
 * @returns The SQL with `LIMIT ?` → `LIMIT {@link BOUND_LIMIT}` and `OFFSET ?` → `OFFSET 0`.
 */
export function normalizeLimitOffsetPlaceholders(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += ch + ch; i += 2; continue; }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }
    let keyword: string | null = null;
    let value: string | null = null;
    const lower6 = sql.slice(i, i + 6).toLowerCase();
    if (lower6.startsWith('limit')) { keyword = sql.slice(i, i + 5); value = String(BOUND_LIMIT); }
    else if (lower6.startsWith('offset')) { keyword = sql.slice(i, i + 6); value = '0'; }
    if (keyword !== null && value !== null) {
      const prev = i === 0 ? '' : sql[i - 1];
      const after = sql[i + keyword.length] ?? '';
      if (!/[a-zA-Z0-9_$]/.test(prev) && !/[a-zA-Z0-9_$]/.test(after)) {
        let j = i + keyword.length;
        while (j < sql.length && /\s/.test(sql[j])) j++;
        if (sql[j] === '?') {
          out += keyword + ' ' + value;
          i = j + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite a `CREATE VIRTUAL TABLE name USING fts5(cols…)` declaration to the
 * `CREATE TABLE name (cols…)` the sqlite grammar accepts. node-sql-parser's
 * sqlite grammar has no `CREATE VIRTUAL TABLE`, so a full-text-search table
 * (recall-protocol's `strategies_fts`, declared `USING fts5(...)`) fails to parse
 * and blanks the table — even though a virtual table is a first-class queryable
 * relation the lifecycle rules track exactly like a stored table. The facts a
 * rule reads from the declaration are the table name and its column names; the
 * FTS5 module wrapper (`USING fts5`, a column's `UNINDEXED`, the trailing
 * `tokenize = '…'` option) is module configuration, not a table fact. So the
 * rewrite drops the module syntax and keeps the columns, recovering the same
 * table/column facts a `CREATE TABLE` would carry. Only a `CREATE VIRTUAL TABLE`
 * (word-boundary matched, case-insensitive) whose module argument list parses to
 * at least one bare column is rewritten; anything else — a module option list
 * with no columns, an unexpected shape — is left untouched and reports an honest
 * parse failure rather than a fabricated table.
 * @param sql The SQL text to rewrite.
 * @returns The SQL with `CREATE VIRTUAL TABLE … USING <module>(cols)` rewritten to `CREATE TABLE … (cols)`.
 */
export function normalizeVirtualTable(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  const HEADER = 'create virtual table';
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += ch + ch; i += 2; continue; }
        quote = null;
      }
      out += ch; i++; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }
    const beforeOk = i === 0 || !/[a-zA-Z0-9_$]/.test(sql[i - 1]);
    const afterHeader = sql[i + HEADER.length] ?? '';
    const afterOk = !/[a-zA-Z0-9_$]/.test(afterHeader);
    if (beforeOk && afterOk && sql.slice(i, i + HEADER.length).toLowerCase() === HEADER) {
      // `CREATE VIRTUAL TABLE <name> USING <module>( <args> )`
      let j = i + HEADER.length;
      while (j < sql.length && /\s/.test(sql[j])) j++;
      const nameStart = j;
      while (j < sql.length && !/\s/.test(sql[j]) && sql[j] !== '(') j++;
      const name = sql.slice(nameStart, j);
      while (j < sql.length && /\s/.test(sql[j])) j++;
      if (sql.slice(j, j + 5).toLowerCase() === 'using') {
        let k = j + 5;
        while (k < sql.length && /\s/.test(sql[k])) k++;
        while (k < sql.length && /[a-zA-Z0-9_$]/.test(sql[k])) k++; // module name
        while (k < sql.length && /\s/.test(sql[k])) k++;
        if (sql[k] === '(') {
          // find the module argument list's matching `)` (nested parens + quotes)
          let m = k + 1;
          let depth = 1;
          let q: QuoteChar | null = null;
          while (m < sql.length && depth > 0) {
            const c = sql[m];
            if (q !== null) {
              if (c === q) {
                if (sql[m + 1] === q) { m += 2; continue; }
                q = null;
              }
              m++; continue;
            }
            if (c === '"' || c === "'" || c === '`') { q = c; m++; continue; }
            if (c === '(') depth++;
            else if (c === ')') depth--;
            m++;
          }
          const cols = extractFtsColumnNames(sql.slice(k + 1, m - 1));
          if (cols.length > 0 && name.length > 0) {
            out += `CREATE TABLE ${name} (${cols.join(', ')})`;
            i = m;
            continue;
          }
        }
      }
      out += ch; i++; continue;
    }
    out += ch; i++;
  }
  return out;
}

/** Split an FTS5 module argument list into its bare column names, dropping
 *  `UNINDEXED`/`NOT INDEXED` modifiers and `name = '…'` option entries. */
function extractFtsColumnNames(args: string): string[] {
  const parts: string[] = [];
  let i = 0;
  let start = 0;
  let depth = 0;
  let quote: QuoteChar | null = null;
  while (i < args.length) {
    const ch = args[i];
    if (quote !== null) {
      if (ch === quote) {
        if (args[i + 1] === quote) { i += 2; continue; }
        quote = null;
      }
      i++; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { parts.push(args.slice(start, i).trim()); start = i + 1; }
    i++;
  }
  parts.push(args.slice(start).trim());
  const cols: string[] = [];
  for (const part of parts) {
    if (part === '') continue;
    if (part.includes('=')) continue; // `tokenize = '…'`, `prefix = '…'`, `content = …`
    const name = part.split(/\s+/)[0];
    if (name) cols.push(name);
  }
  return cols;
}

/** Dialects whose grammar accepts a bare `?` placeholder (node-sql-parser). */
const BARE_PLACEHOLDER_DIALECTS: ReadonlySet<Dialect> = new Set<Dialect>(['sqlite', 'mysql']);

/**
 * Rewrite PostgreSQL's numbered placeholders (`$1`) to a bare `?` for a dialect
 * whose grammar has no numbered form (sqlite, mysql). A statement written for
 * PostgreSQL is parsed under such a dialect when the project's dialect is not
 * detected; numbering is an ordering hint and changes no fact. Quoted text and
 * dollar-quoted bodies (`$$ … $$`, `$fn$ … $fn$`) are copied unchanged.
 *
 * @param sql The SQL text.
 * @param dialect The dialect it is parsed in.
 * @returns The SQL with `$n` → `?` for a bare-placeholder dialect, else unchanged.
 */
export function normalizeNumberedDollarParams(sql: string, dialect: Dialect): string {
  if (!BARE_PLACEHOLDER_DIALECTS.has(dialect) || !sql.includes('$')) return sql;
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = closingQuote(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? sql.length : close + tag.length;
        out += sql.slice(i, end);
        i = end;
        continue;
      }
      const digits = /^\$\d+/.exec(sql.slice(i))?.[0];
      if (digits) {
        out += '?';
        i += digits.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** The index just past the quote that closes the one opening at `start`
 *  (a doubled quote stays inside), or the end of the text. */
function closingQuote(sql: string, start: number): number {
  const quote = sql[start];
  for (let j = start + 1; j < sql.length; j++) {
    if (sql[j] !== quote) continue;
    if (sql[j + 1] === quote) { j++; continue; }
    return j + 1;
  }
  return sql.length;
}

/** Words after which a `?` is a value, not a PostgreSQL JSONB `?` operator. */
const VALUE_POSITION_KEYWORDS = new Set([
  'select', 'where', 'and', 'or', 'not', 'by', 'limit', 'offset', 'values', 'set', 'in', 'like', 'ilike',
  'is', 'then', 'else', 'when', 'on', 'having', 'between', 'returning', 'case', 'any', 'all',
]);

/**
 * Render each bare `?` placeholder in value position as a named parameter
 * (`:p1`, `:p2`, …) for a dialect whose grammar rejects `?` (PostgreSQL and
 * most others). The placeholder is a bound value either way, so the rewrite is
 * lossless; without it a parameterized `WHERE id = ?` (sqlx's spelling, a `${…}`
 * substitution, a Go value spliced into built SQL) reads as unparseable under
 * PostgreSQL. A `?` that follows an operand (`data ? 'key'`) or forms `?|` /
 * `?&` is PostgreSQL's JSONB operator and is left alone, as is any `?` inside a
 * quoted string or identifier.
 * @param sql The SQL text to rewrite.
 * @param dialect The dialect the text will be parsed under.
 * @returns The SQL with value-position `?` placeholders rendered for `dialect`.
 */
export function renderBarePlaceholders(sql: string, dialect: Dialect): string {
  if (BARE_PLACEHOLDER_DIALECTS.has(dialect) || !sql.includes('?')) return sql;
  let out = '';
  let quote: QuoteChar | null = null;
  let n = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) quote = sql[i + 1] === quote ? (out += ch, i++, quote) : null;
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '?' && sql[i + 1] !== '|' && sql[i + 1] !== '&' && isValuePosition(out)) {
      out += `:p${++n}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Is the next token after `before` in value position? True after an operator,
 *  `(` or `,`, after a clause keyword, or at the start; false after an operand. */
function isValuePosition(before: string): boolean {
  const trimmed = before.trimEnd();
  if (trimmed.length === 0) return true;
  const last = trimmed[trimmed.length - 1];
  if ('=<>!(,+-*/|%'.includes(last)) return true;
  const word = /([A-Za-z_]+)$/.exec(trimmed)?.[1];
  return word !== undefined && VALUE_POSITION_KEYWORDS.has(word.toLowerCase());
}

/** The column name {@link normalizeImplicitReferences} writes for a reference
 *  to a table's primary key; the foreign-key reader drops it again. */
export const IMPLICIT_REFERENCE_COLUMN = '__referenced_primary_key__';

/**
 * Give a column-less `REFERENCES t` (standard SQL: `t`'s primary key) an
 * explicit column, which the grammar requires. The stand-in name is dropped
 * again when foreign keys are read, so the reference keeps an unknown target
 * column rather than an invented one. Quoted text is left untouched.
 *
 * @param sql The SQL text to rewrite (comments already stripped).
 * @returns The SQL with each column-less reference given the stand-in column.
 */
export function normalizeImplicitReferences(sql: string): string {
  const NAME = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
  const reference = new RegExp(String.raw`\b(references\s+${NAME}(?:\s*\.\s*${NAME})?)(?![\w$"]|\s*[.(])`, 'gi');
  return outsideStringLiterals(sql, (text) => text.replace(reference, `$1 (${IMPLICIT_REFERENCE_COLUMN})`));
}

/**
 * Apply `rewrite` to the SQL outside its single-quoted string literals, which
 * are kept verbatim.
 *
 * @param sql The SQL text.
 * @param rewrite The rewrite for each stretch of unquoted text.
 * @returns The rewritten SQL.
 */
function outsideStringLiterals(sql: string, rewrite: (text: string) => string): string {
  return sql.split(/('(?:[^']|'')*')/).map((part, i) => (i % 2 === 1 ? part : rewrite(part))).join('');
}

/** A constraint's timing clause: `[NOT] DEFERRABLE [INITIALLY DEFERRED|IMMEDIATE]`
 *  or a bare `INITIALLY …`. */
const CONSTRAINT_TIMING = /\b(?:(?:not\s+)?deferrable\b(?:\s+initially\s+(?:deferred|immediate)\b)?|initially\s+(?:deferred|immediate)\b)/gi;

/** Remove each timing clause with the whitespace before it. The whitespace is
 *  trimmed by hand, not by a leading `\s*` in the pattern: that is retried from
 *  every position of a whitespace run, quadratic on a long one. */
function dropConstraintTiming(text: string): string {
  if (!/deferrable|initially/i.test(text)) return text;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(CONSTRAINT_TIMING)) {
    let start = m.index;
    while (start > last && /\s/.test(text[start - 1])) start--;
    out += text.slice(last, start);
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

/**
 * Drop constraint timing clauses (`DEFERRABLE INITIALLY DEFERRED`), which the
 * PostgreSQL grammar rejects on a table constraint. When a constraint is checked
 * says nothing about which tables, columns or keys exist, so removing it loses
 * no fact the analyzers read.
 *
 * @param sql The SQL text to rewrite (comments already stripped).
 * @returns The SQL without constraint timing clauses.
 */
export function normalizeConstraintTiming(sql: string): string {
  return outsideStringLiterals(sql, dropConstraintTiming);
}

/** A type name after `::`: a known multi-word type, or a (schema-qualified)
 *  identifier, with an optional `(n[, m])` modifier and any `[]` suffixes. */
const CAST_TYPE = String.raw`(?:double\s+precision|character\s+varying|bit\s+varying|time(?:stamp)?\s+with(?:out)?\s+time\s+zone|[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?(?:\s*\[\s*\d*\s*\])*`;

/** A bind placeholder (`$1`, `?`, `?1`) followed by one or more `::type` casts. */
const PLACEHOLDER_CAST = new RegExp(String.raw`(\$\d+|\?\d*)((?:\s*::\s*${CAST_TYPE})+)`, 'gi');

/**
 * Drop `::type` casts on bind placeholders (`$1::uuid[]` → `$1`), which the
 * PostgreSQL grammar rejects wherever an expression is expected (`a = $1::uuid`,
 * `ANY($1::text[])`, `unnest($2::bigint[])`). The type a caller's value is cast
 * to says nothing about which tables or columns a statement touches, so removing
 * it loses no fact the analyzers read. Casts on columns and literals are left to
 * the grammar, which accepts them.
 *
 * @param sql The SQL text to rewrite (comments already stripped).
 * @returns The SQL with each placeholder's casts removed.
 */
export function normalizePlaceholderCasts(sql: string): string {
  return outsideStringLiterals(sql, (text) => text.replace(PLACEHOLDER_CAST, '$1'));
}

/** `INSERT INTO <table> AS <alias>`: PostgreSQL's alias on the insert target. */
const INSERT_TARGET_ALIAS = /\b(insert\s+into\s+((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))*))\s+as\s+([A-Za-z_][\w$]*)\b/gi;

/**
 * Drop PostgreSQL's alias on an INSERT target (`INSERT INTO t AS existing (…)
 * … ON CONFLICT … SET a = existing.a`), which the grammar rejects, and point the
 * alias's column references at the table itself (`existing.a` → `t.a`) up to
 * the end of the statement. Which table is written and which columns are named
 * are unchanged.
 *
 * @param sql The SQL text to rewrite (comments already stripped).
 * @returns The SQL with insert-target aliases resolved to their table.
 */
export function normalizeInsertTargetAlias(sql: string): string {
  return outsideStringLiterals(sql, (text) => {
    let out = '';
    let last = 0;
    for (const m of text.matchAll(INSERT_TARGET_ALIAS)) {
      const start = m.index ?? 0;
      if (start < last) continue;
      const end = text.indexOf(';', start);
      const stop = end === -1 ? text.length : end;
      const rest = text.slice(start + m[0].length, stop);
      const aliasRef = new RegExp(String.raw`\b${m[3]}\s*\.`, 'g');
      out += text.slice(last, start) + m[1] + rest.replace(aliasRef, `${m[2]}.`);
      last = stop;
    }
    return out + text.slice(last);
  });
}

/** A statement that creates a table (any dialect's table-kind modifiers). */
const CREATE_TABLE_HEAD = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL|TRANSIENT|TEMPORARY|TEMP|VOLATILE)\s+)*TABLE\b/i;

/**
 * A warehouse column type in column-definition position — right after `(` or
 * `,` and the column's name — that the parser's grammars reject: cloud-warehouse
 * zoned timestamps (`TIMESTAMP_NTZ`, `TIMESTAMP_LTZ(9)`), semi-structured
 * `VARIANT` / `OBJECT`, and `NUMBER` / `NUMBER(p, s)`.
 */
const WAREHOUSE_COLUMN_TYPE =
  /([(,]\s*(?:"[^"]*"|[A-Za-z_][\w$]*)\s+)(TIMESTAMP_(?:NTZ|LTZ|TZ)(?:\s*\(\s*\d+\s*\))?|VARIANT|OBJECT|NUMBER)(?![\w$])/gi;

/** The standard type each warehouse type is read as. */
function standardColumnType(type: string): string {
  const upper = type.toUpperCase();
  if (upper.startsWith('TIMESTAMP_')) return 'TIMESTAMP';
  if (upper === 'NUMBER') return 'DECIMAL';
  return 'JSON';
}

/**
 * Rewrite warehouse column types in a `CREATE TABLE` statement to standard
 * types every supported grammar parses. A repo can mix Postgres migrations with
 * cloud-warehouse scripts while the corpus has one dialect, and one
 * `TIMESTAMP_NTZ` column made the whole statement unparsed — its table never
 * reached the catalog, so queries on it read as unknown tables. The catalog
 * reads table and column names, keys and nullability, never the type, so the
 * rewrite loses nothing it uses. Only `CREATE TABLE` statements are rewritten
 * (`number` can be a column or alias name in a query); single-quoted strings
 * are left intact.
 *
 * @param statement - One SQL statement.
 * @returns The statement with warehouse column types read as standard types.
 */
export function normalizeWarehouseColumnTypes(statement: string): string {
  if (!CREATE_TABLE_HEAD.test(statement)) return statement;
  return statement
    .split(/('(?:[^']|'')*')/)
    .map((chunk, i) =>
      i % 2 === 1 ? chunk : chunk.replace(WAREHOUSE_COLUMN_TYPE, (_m, head: string, type: string) => head + standardColumnType(type)),
    )
    .join('');
}

/**
 * Apply the declared input normalizations for a dialect: D1 numbered parameters
 * `?n` → `?`, template substitutions `${…}` → `?`, `LIMIT ?`/`OFFSET ?` → a
 * concrete literal, `'\'` → `'\\'`, `CREATE VIRTUAL TABLE … USING fts5(…)` →
 * `CREATE TABLE …`, and — sqlite only, since it is a sqlite-specific spelling —
 * length-qualified `text(N)` → `varchar(N)`.
 */
function applyDeclaredNormalizations(trimmed: string, dialect: Dialect): string {
  // Strip comments first. Every normalizer below tracks quoted strings to avoid
  // rewriting inside them, but none of them models `--` / `/* … */` comments. An
  // apostrophe in a comment — `don't` in a migration's header block — opens a
  // quote that swallows the rest of the file and silently disables every rewrite
  // after it (`text(N)` → `varchar(N)` and the rest). Comments are semantically
  // inert, so dropping them before the quote-tracking rewrites is lossless and
  // keeps the normalizers' quote state honest.
  const uncommented = stripComments(trimmed);
  const positional = normalizePositionalParams(normalizeInsertTargetAlias(normalizePlaceholderCasts(uncommented)));
  const templated = normalizeTemplateSubstitutions(normalizeNumberedDollarParams(positional, dialect));
  const limited = normalizeLimitOffsetPlaceholders(templated);
  const bound = renderBarePlaceholders(limited, dialect);
  const escaped = normalizeEscapeClause(bound);
  const tabled = normalizeVirtualTable(escaped);
  const referenced = normalizeConstraintTiming(normalizeImplicitReferences(tabled));
  return dialect === 'sqlite' ? normalizeSqliteTextLength(referenced) : referenced;
}

/**
 * Split a (possibly multi-statement) SQL string on top-level `;`. Semicolons
 * inside single/double-quoted strings and backtick identifiers are not statement
 * boundaries, and empty fragments (a trailing `;`) are dropped. A single string
 * literal carrying several DDL statements (`DROP TABLE a; DROP TABLE b;`) parses
 * as its statements instead of failing "expected a single statement".
 *
 * A `CREATE TRIGGER … BEGIN … END` body carries `;` between its own statements
 * that are not statement boundaries, so the trigger's `BEGIN … END` block is
 * tracked and its internal `;` kept inside the statement — otherwise a trigger
 * would be mid-body-split into a dangling header and a bare `END`. The tracking
 * is scoped to a statement whose leading text is `CREATE TRIGGER`, so a
 * transaction's `BEGIN;` or a stray `CASE`/`END` in ordinary SQL is split exactly
 * as before. A `CASE … END` inside the body is tracked so its `END` is not
 * mistaken for the trigger's closing `END`.
 * @param sql The SQL text to split.
 * @returns The top-level statements, in order, with empty fragments dropped.
 */
export function splitSqlStatements(sql: string): string[] {
  const parts: string[] = [];
  let current = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  let beginDepth = 0;
  let caseDepth = 0;
  const wordBoundary = (c: string | undefined) => c === undefined || !/[a-zA-Z0-9_$]/.test(c);

  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          current += ch + ch;
          i += 2;
          continue;
        }
        quote = null;
      }
      current += ch;
      i++;
      continue;
    }
    // Skip comments before quote tracking: an apostrophe inside `-- don't` must
    // not open a string literal and swallow every later `;` in the file, and a
    // `;` inside a comment is prose, not a statement boundary. Mirrors
    // `truncateConflictClause`'s comment handling. The comment text is dropped
    // (semantically inert — the parser never needs it to extract ops).
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      current += ch;
      i++;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let j = i;
      while (j < sql.length && /[a-zA-Z0-9_$]/.test(sql[j])) j++;
      const word = sql.slice(i, j).toLowerCase();
      const prev = i === 0 ? undefined : sql[i - 1];
      const after = sql[j];
      if (wordBoundary(prev) && wordBoundary(after)) {
        if (word === 'begin') {
          if (current.trimStart().toLowerCase().startsWith('create trigger')) beginDepth++;
        } else if (word === 'case') {
          if (beginDepth > 0) caseDepth++;
        } else if (word === 'end') {
          if (caseDepth > 0) caseDepth--;
          else if (beginDepth > 0) beginDepth--;
        }
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === ';') {
      if (beginDepth === 0 && caseDepth === 0) {
        const part = current.trim();
        if (part.length > 0) parts.push(part);
        current = '';
      } else {
        current += ch;
      }
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  const tail = current.trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

/**
 * Truncate a SQL string at its top-level `ON CONFLICT` clause, returning the
 * prefix and a flag recording that a conflict clause was present but not parsed.
 *
 * Spec 70 (ON CONFLICT disposition): node-sql-parser's `sqlite` grammar has no
 * `ON CONFLICT`, so a D1 `INSERT … ON CONFLICT (…) DO UPDATE` upsert is a parse
 * failure — and the failure took the whole statement down, blanking the target
 * table / write-status facts the prefix already answers. Those facts (target
 * table, write status, predicate presence) are all answered by the
 * `INSERT INTO x (cols) VALUES (…)` prefix, so the clause is cut at a *top-level*
 * `ON CONFLICT` (not inside a string literal, comment, or parenthesized
 * subexpression) and the prefix is parsed. The flag keeps "an upsert is present"
 * distinct from "the write is a plain INSERT" — a future rule reading the update
 * action sees "present but unread" rather than absent. This is a truncation, not
 * a normalization: the clause's update action is recorded as dropped, never
 * silently re-written into an equivalent spelling.
 * @param sql The SQL text to scan.
 * @returns The prefix before a top-level `ON CONFLICT` clause, plus a flag recording that a clause was truncated.
 */
export function truncateConflictClause(sql: string): { text: string; truncated: boolean; readsTarget: boolean } {
  let i = 0;
  let quote: QuoteChar | null = null;
  let depth = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { i += 2; continue; }
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i++; continue; }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '(') { depth++; i++; continue; }
    if (ch === ')') { depth--; i++; continue; }
    if (depth === 0 && (ch === 'o' || ch === 'O')) {
      const before = i > 0 ? sql[i - 1] : '';
      const beforeOk = !/[a-z0-9_$]/i.test(before);
      if (beforeOk && sql.slice(i, i + 11).toLowerCase() === 'on conflict') {
        const after = sql[i + 11];
        const afterOk = after === undefined || !/[a-z0-9_]/i.test(after);
        if (afterOk) {
          const clause = sql.slice(i).replace(/'(?:''|[^'])*'/g, "''");
          return { text: sql.slice(0, i).trim(), truncated: true, readsTarget: /\bdo\s+nothing\b|\breturning\b/i.test(clause) };
        }
      }
    }
    i++;
  }
  return { text: sql, truncated: false, readsTarget: false };
}

/** One part of a collation name: a bare identifier or a `"…"` / `` `…` `` quoted
 *  identifier. Returns the index just past it, or -1 when none starts at `i`. */
function scanCollationNamePart(sql: string, i: number): number {
  const ch = sql[i];
  if (ch === '"' || ch === '`') {
    let j = i + 1;
    while (j < sql.length) {
      if (sql[j] === ch) {
        if (sql[j + 1] === ch) { j += 2; continue; }
        return j + 1;
      }
      j++;
    }
    return -1;
  }
  if (ch !== undefined && /[A-Za-z_]/.test(ch)) {
    let j = i + 1;
    while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++;
    return j;
  }
  return -1;
}

/**
 * Remove every top-level `COLLATE <name>` clause (outside string literals and
 * quoted identifiers). `<name>` is a bare or quoted identifier, optionally
 * schema-qualified (`pg_catalog."C"`). A `COLLATE` with no recognizable name
 * after it is left untouched, so the grammar still rejects it.
 *
 * Why this is lossless for every fact this module reads: `COLLATE` is a postfix
 * operator naming a *collation sequence* — it changes how two values compare,
 * never which relation or column an operand refers to. Dropping it leaves the
 * operand (`name = ?`, `lower(name)`, `ORDER BY name`) and every relation,
 * column, write target, predicate-presence and limit fact intact. A column
 * definition's `COLLATE` is likewise a comparison attribute no DDL fact here
 * reads (no consumer reads the AST's `collate` node).
 *
 * It is applied only as a retry after the grammar rejected the statement (see
 * {@link astifyWithRetry}): node-sql-parser 5.4.0's sqlite and postgresql
 * grammars attach `COLLATE` only to a column reference, a string literal, an
 * ORDER BY item or a column definition — never to a bound parameter (`?`, `:n`,
 * `$1`) or a function call — so `WHERE name = ? COLLATE NOCASE` (valid SQLite /
 * D1) fails to parse.
 * @param sql The (already comment-stripped) SQL text.
 * @returns The SQL with each `COLLATE <name>` removed.
 */
export function stripCollateClauses(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += ch + ch; i += 2; continue; }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }
    if ((ch === 'c' || ch === 'C') && sql.slice(i, i + 7).toLowerCase() === 'collate') {
      const prev = i === 0 ? '' : sql[i - 1];
      const after = sql[i + 7] ?? '';
      if (!/[A-Za-z0-9_$.]/.test(prev) && !/[A-Za-z0-9_$]/.test(after)) {
        let j = i + 7;
        while (j < sql.length && /\s/.test(sql[j])) j++;
        let end = scanCollationNamePart(sql, j);
        // Schema-qualified collation: `pg_catalog."C"`.
        while (end !== -1 && sql[end] === '.') {
          const next = scanCollationNamePart(sql, end + 1);
          if (next === -1) break;
          end = next;
        }
        if (end !== -1) {
          out += ' ';
          i = end;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite every top-level SQLite `MATCH` operator (outside string literals and
 * quoted identifiers) to `LIKE`, keeping an optional preceding `NOT`.
 *
 * Why this is lossless for every fact this module reads: `expr [NOT] MATCH expr`
 * is SQLite's full-text-search operator (FTS5 / D1: `WHERE docs_fts MATCH ?`).
 * SQLite parses `MATCH` exactly where it parses `LIKE` / `GLOB` / `REGEXP` — the
 * same binary-operator position, the same precedence — so swapping the keyword
 * leaves both operands (the FTS table or column on the left, the query on the
 * right) and every relation, column, write target, predicate-presence and limit
 * fact intact. Only the operator's name differs; no consumer here reads it as
 * `MATCH` or `LIKE` (the tautology check reads only `AND` and `=`).
 *
 * It is applied only as a retry after the sqlite grammar rejected the statement
 * (see {@link astifyWithRetry}): node-sql-parser 5.4.0's sqlite grammar has no
 * `MATCH` binary operator at all.
 * @param sql The (already comment-stripped) SQL text.
 * @returns The SQL with each `MATCH` keyword replaced by `LIKE`.
 */
export function rewriteMatchOperator(sql: string): string {
  // A quoted span is consumed whole (and returned as-is), so a `match` inside a
  // string literal or quoted identifier never reaches the keyword alternative.
  return sql.replace(QUOTED_SPAN_OR_MATCH_KEYWORD, (token) => (/^match$/i.test(token) ? 'LIKE' : token));
}

/** A `'…'` / `"…"` / `` `…` `` span (doubled-quote escapes), or a bare `MATCH`
 *  keyword not part of a longer identifier or a qualified name. A quoted span
 *  always starts with its quote character, so only the keyword alternative
 *  yields a bare `match` token. */
const QUOTED_SPAN_OR_MATCH_KEYWORD =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|(?<![A-Za-z0-9_$.])match(?![A-Za-z0-9_$])/gi;

/**
 * `sql` with every quoted string and quoted identifier's interior replaced by
 * `x` (delimiters kept), the same length: a pattern matched on it finds only
 * SQL text, and its indices address the original.
 */
function maskQuoted(sql: string): string {
  let out = '';
  let quote: QuoteChar | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) {
        if (sql[i + 1] === quote) { out += 'xx'; i++; continue; }
        quote = null;
        out += ch;
        continue;
      }
      out += 'x';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    out += ch;
  }
  return out;
}

/** PostgreSQL row-locking clauses: `FOR [NO KEY] UPDATE | FOR [KEY] SHARE`,
 *  optionally `OF t, …` and `NOWAIT` / `SKIP LOCKED`. */
const PG_LOCKING_CLAUSE = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)(?:\s+OF\s+[\w$."]+(?:\s*,\s*[\w$."]+)*)?(?:\s+(?:NOWAIT|SKIP\s+LOCKED))?(?![\w$])/gi;

/** PostgreSQL rewrites, each a construct node-sql-parser's postgresql grammar
 *  lacks, paired with an equivalent it parses. */
const PG_CLAUSE_REWRITES: readonly (readonly [RegExp, string])[] = [
  [PG_LOCKING_CLAUSE, ' '],
  [/\bIS\s+NOT\s+DISTINCT\s+FROM\b/gi, ' = '],
  [/\bIS\s+DISTINCT\s+FROM\b/gi, ' <> '],
  [/\bSELECT(\s+)(?=FROM\b)/gi, 'SELECT NULL$1'],
  [/\bAT\s+TIME\s+ZONE\b/gi, ' || '],
  [/\bAS\s+(?:NOT\s+)?MATERIALIZED(\s*)\(/gi, 'AS$1('],
  [/(?<![\w$."])(?:CURRENT_USER|SESSION_USER|CURRENT_ROLE)(?![\w$"(])/gi, "'role'"],
];

/** The index of the `)` closing the `(` at `open` in `masked` (quoted text
 *  already masked), or -1 when it is unbalanced. */
function closingParen(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '(') depth++;
    else if (masked[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** `masked` with every parenthesized span blanked to spaces (same length), so a
 *  keyword matched on it is at the statement's top level. */
function topLevelOnly(masked: string): string {
  let out = '';
  let depth = 0;
  for (const ch of masked) {
    if (ch === '(') { depth++; out += ' '; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); out += ' '; continue; }
    out += depth > 0 ? ' ' : ch;
  }
  return out;
}

/** A CTE whose body is a bare `VALUES` list (`x(c) AS (VALUES (…), (…))`) wraps
 *  the list as a derived table, `AS (SELECT * FROM (VALUES …) AS _values)`: the
 *  rows are the same and no relation is named. */
function wrapValuesCtes(sql: string): string {
  let out = sql;
  for (;;) {
    const masked = maskQuoted(out);
    const m = /\bAS\s*\(\s*VALUES\b/i.exec(masked);
    if (!m) return out;
    const open = masked.indexOf('(', m.index);
    const close = closingParen(masked, open);
    if (close === -1) return out;
    out = out.slice(0, open + 1) + 'SELECT * FROM (' + out.slice(open + 1, close) + ') AS _values' + out.slice(close);
  }
}

/** Each CASE expression's ELSE operand is parenthesized up to its END
 *  (`ELSE a AND b END` → `ELSE (a AND b) END`); the grammar takes only a simple
 *  operand there. Nested CASEs and parentheses are matched; the operand, and so
 *  every reference in it, is unchanged. */
function parenthesizeCaseElse(sql: string): string {
  const masked = maskQuoted(sql);
  const stack: { depth: number; elseAt: number }[] = [];
  const inserts: { at: number; text: string }[] = [];
  let depth = 0;
  for (const m of masked.matchAll(/\b(?:CASE|ELSE|END)\b|[()]/gi)) {
    const at = m.index ?? 0;
    const word = m[0].toUpperCase();
    const top = stack[stack.length - 1];
    if (word === '(') depth++;
    else if (word === ')') depth--;
    else if (word === 'CASE') stack.push({ depth, elseAt: -1 });
    else if (top && top.depth === depth && word === 'ELSE') top.elseAt = at + 4;
    else if (top && top.depth === depth && word === 'END') {
      stack.pop();
      if (top.elseAt >= 0) inserts.push({ at: top.elseAt, text: ' (' }, { at, text: ') ' });
    }
  }
  let out = sql;
  for (const { at, text } of inserts.sort((a, b) => b.at - a.at)) out = out.slice(0, at) + text + out.slice(at);
  return out;
}

/** `DELETE FROM t [AS] [alias] USING a, b WHERE …` becomes the joined form
 *  `DELETE t FROM t [alias], a, b WHERE …`: t stays the target, and the USING
 *  relations become the statement's other FROM relations, which
 *  {@link collectTypedRelations} records as reads. */
function rewriteDeleteUsing(sql: string): string {
  const masked = maskQuoted(sql);
  const m = /^(\s*DELETE\s+FROM\s+)((?:ONLY\s+)?[\w$."]+)((?:\s+(?:AS\s+)?(?!USING\b)[\w$"]+)?)\s+USING\s+/i.exec(masked);
  if (!m) return sql;
  const target = sql.slice(m.index + m[1].length, m.index + m[1].length + m[2].length).replace(/^ONLY\s+/i, '');
  const alias = sql.slice(m.index + m[1].length + m[2].length, m.index + m[1].length + m[2].length + m[3].length);
  return `DELETE ${target} FROM ${target}${alias}, ` + sql.slice(m.index + m[0].length);
}

/** `WITH … INSERT INTO t [(cols)] SELECT …` (a CTE feeding an INSERT, often a
 *  data-modifying `UPDATE … RETURNING` one) moves the WITH clause after the
 *  INSERT header, `INSERT INTO t (cols) WITH … SELECT …`: the same CTEs feed
 *  the same SELECT, so every relation and its read or write is kept. */
function hoistWithIntoInsert(sql: string): string {
  const masked = maskQuoted(sql);
  if (!/^\s*WITH\b/i.test(masked)) return sql;
  const top = topLevelOnly(masked);
  const insert = /\bINSERT\s+INTO\b/i.exec(top);
  if (!insert) return sql;
  const body = /\b(?:SELECT|VALUES)\b/i.exec(top.slice(insert.index));
  if (!body) return sql;
  const bodyAt = insert.index + body.index;
  return sql.slice(insert.index, bodyAt) + sql.slice(0, insert.index).trim() + ' ' + sql.slice(bodyAt);
}

/**
 * Rewrite valid PostgreSQL constructs node-sql-parser 5.4.0's postgresql
 * grammar rejects, outside string literals and quoted identifiers.
 *
 * Why each is lossless for every fact this module reads:
 * - A row-locking clause (`… FOR UPDATE OF t SKIP LOCKED`) locks rows the
 *   statement already reads; it names no new relation (its `OF` list names
 *   relations of the FROM clause), writes nothing, and filters nothing.
 *   Removing it leaves every relation, column, predicate and limit fact.
 * - `a IS [NOT] DISTINCT FROM b` is a null-safe comparison: as `a = b` /
 *   `a <> b` both operands, and so every column reference, are kept, and the
 *   tautology check (which reads `=`) still sees `x IS NOT DISTINCT FROM x` as
 *   the always-true predicate it is.
 * - An empty select list (`SELECT FROM t`, valid since PostgreSQL 9.4, common
 *   in `EXISTS (SELECT FROM …)`) gains a `NULL`, which names no column.
 * - `ts AT TIME ZONE z` becomes `ts || z`: both operands, and so every column
 *   reference, are kept.
 * - A CTE's `AS [NOT] MATERIALIZED (` (an optimizer hint) becomes `AS (`.
 * - The niladic role functions `current_user` / `session_user` /
 *   `current_role` become a string literal: they name no relation or column.
 * - A CTE over a bare VALUES list, `DELETE … USING`, and a WITH clause in front
 *   of an INSERT take the equivalent forms the grammar parses (see
 *   wrapValuesCtes, rewriteDeleteUsing and hoistWithIntoInsert).
 * - A CASE's compound ELSE operand is parenthesized (parenthesizeCaseElse).
 *
 * Applied only as a retry after the grammar rejected the statement (see
 * {@link astifyWithRetry}).
 * @param sql The (already comment-stripped) SQL text.
 * @returns The SQL with each construct rewritten.
 */
export function rewritePostgresClauses(sql: string): string {
  let out = parenthesizeCaseElse(hoistWithIntoInsert(rewriteDeleteUsing(wrapValuesCtes(sql))));
  for (const [pattern, replacement] of PG_CLAUSE_REWRITES) {
    const masked = maskQuoted(out);
    let next = '';
    let last = 0;
    for (const m of masked.matchAll(pattern)) {
      const at = m.index ?? 0;
      // Groups capture whitespace only, identical in the mask and the original.
      next += out.slice(last, at) + replacement.replace(/\$(\d)/g, (_, d: string) => m[Number(d)] ?? '');
      last = at + m[0].length;
    }
    out = next + out.slice(last);
  }
  return out;
}

/**
 * `parser.astify`, retried when the grammar rejects a statement that carries a
 * construct this module rewrites losslessly: its `COLLATE <name>` clauses removed
 * ({@link stripCollateClauses}), and — under sqlite only — its FTS `MATCH`
 * operators read as `LIKE` ({@link rewriteMatchOperator}). Each rewrite is tried
 * alone, then both together, so a statement carrying both still parses. A
 * statement that parses as written is never rewritten (its AST is byte-identical
 * to before), and when every retry also fails the *original* error is rethrown —
 * so a failure with any other cause (an `ON CONFLICT … DO UPDATE`, a `::` cast)
 * is reported exactly as before, never masked by a retry. Infix `MATCH` is
 * SQLite-only (MySQL's `MATCH (…) AGAINST (…)` is a different construct), so
 * other dialects never get the `MATCH` rewrite.
 */
function astifyWithRetry(text: string, dialect: Dialect): AstifyResult {
  try {
    return parser.astify(text, { database: dialect });
  } catch (error) {
    const stripped = stripCollateClauses(text);
    const rewrite = dialect === 'sqlite' ? rewriteMatchOperator
      : dialect === 'postgresql' ? (t: string) => quoteKeywordIdentifiers(rewritePostgresClauses(t))
        : (t: string) => t;
    const candidates = [stripped, rewrite(text), rewrite(stripped)].filter(
      (c, i, all) => c !== text && all.indexOf(c) === i,
    );
    for (const candidate of candidates) {
      try {
        return parser.astify(candidate, { database: dialect });
      } catch {
        // try the next rewrite; the original error is the one reported
      }
    }
    throw error;
  }
}

/** Parse one already-normalized statement string into a single-statement result. */
function parseSingleStatement(text: string, dialect: Dialect): SqlParseResult {
  const { text: toParse, truncated, readsTarget } = truncateConflictClause(text);
  let astified: AstifyResult;
  try {
    astified = astifyWithRetry(toParse, dialect);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const conflictClauseTruncated = truncated || undefined;
  const conflictReadsTarget = readsTarget || undefined;
  if (Array.isArray(astified)) {
    if (astified.length === 0) {
      // The grammar consumed the input but produced no statement (e.g. a
      // comment-only fragment) — an honest cannot-fire, not a crash.
      return { ok: false, reason: 'SQL did not produce a statement' };
    }
    if (astified.length === 1) {
      return { ok: true, ast: astified[0], kind: statementKind(astified[0].type), conflictClauseTruncated, conflictReadsTarget };
    }
    // A `;` the splitter missed — parse all of them and report the program.
    return { ok: true, ast: astified[0], kind: statementKind(astified[0].type), statements: astified, conflictClauseTruncated, conflictReadsTarget };
  }
  if (astified === null || typeof astified !== 'object') {
    return { ok: false, reason: 'SQL did not produce a statement' };
  }
  return { ok: true, ast: astified, kind: statementKind(astified.type), conflictClauseTruncated, conflictReadsTarget };
}

/**
 * Parse a SQL string — one statement, or several separated by `;`. Returns
 * `{ ok: false, reason }` on an empty string, a parse error (after the declared
 * normalization below), or a program where any statement fails to parse. A
 * multi-statement string that fully parses is `ok` with `statements` holding
 * every AST.
 *
 * Normalization, applied before the grammar: (a) D1 numbered parameters `?n` →
 * `?`; (b) a multi-statement string is split on top-level `;` and each statement
 * parsed individually; (c) a standalone transaction-control statement is
 * recognized as SQL with no facts; (d) a statement the grammar rejects is
 * retried once with its `COLLATE <name>` clauses removed (see
 * {@link stripCollateClauses}) and, under sqlite, its FTS `MATCH` operators
 * read as `LIKE` (see {@link rewriteMatchOperator}) or, under postgresql, its
 * non-reserved keywords standing as identifiers quoted (`SELECT id, at FROM t`;
 * see {@link quoteKeywordIdentifiers}), alone and together, keeping
 * the original error if every retry fails.
 * Anything still failing after those is a genuine `cannot-fire` (e.g. a Postgres
 * `::` cast).
 *
 * @param text The SQL text to parse.
 * @param dialect The dialect to parse under — the corpus's named dialect, or
 *   {@link DEFAULT_SQL_DIALECT} when detection named none. The caller is still
 *   responsible for the honesty: when it supplied the default because the dialect
 *   is undetermined, a parse failure must be reported naming both the failure and
 *   the undetermined dialect.
 * @returns `{ ok: true, ast, kind }` on success (with `statements` for a multi-statement string), or `{ ok: false, reason }` on an empty string, parse error, or unparseable program.
 */
export function parseSql(text: string, dialect: Dialect): SqlParseResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty SQL string' };
  }
  if (isStandaloneTransactionControl(trimmed)) {
    return { ok: true, ast: TRANSACTION_MARKER, kind: 'other' };
  }
  const normalized = applyDeclaredNormalizations(trimmed, dialect);
  const statements = splitSqlStatements(normalized);
  if (statements.length === 0) {
    // Only top-level `;` (or a substitution that normalized to nothing) — no
    // statement text survives to parse.
    return { ok: false, reason: 'SQL contained no statements' };
  }
  if (statements.length > 1) {
    const asts: AST[] = [];
    let anyTruncated = false;
    for (const statement of statements) {
      const result = parseSingleStatement(statement, dialect);
      if (!result.ok) {
        return { ok: false, reason: `statement ${asts.length + 1} failed: ${result.reason}` };
      }
      asts.push(result.ast);
      if (result.conflictClauseTruncated) anyTruncated = true;
    }
    return { ok: true, ast: asts[0], kind: statementKind(asts[0].type), statements: asts, conflictClauseTruncated: anyTruncated || undefined };
  }
  return parseSingleStatement(statements[0], dialect);
}

// ─── SQL evidence: is a string argument SQL at all? ──────────────────────────

/**
 * The statement keywords that make an *unparseable* string read as SQL the
 * grammar could not handle, rather than as a non-SQL string. Each one opens a
 * SQL statement in at least one dialect the auditor parses. Deliberately absent:
 * leading words that are just as often ordinary English or identifiers in a string
 * argument (`set`, `show`, `call`, `use`, `end`, `values`, `copy`, `lock`,
 * `release`, `describe`). Transaction control (`begin`, `commit`, `rollback`) is
 * absent too: {@link parseSql} recognizes the standalone statements outright, and
 * as a lead word it is mostly prose (`commit "abc" is not a git object id`). A
 * real statement opening with an absent word that the grammar *accepts* is still
 * SQL evidence (it parses). One the grammar rejects is treated as a non-SQL string.
 */
const SQL_STATEMENT_KEYWORDS: ReadonlySet<string> = new Set([
  'select', 'insert', 'update', 'delete', 'with', 'create', 'alter', 'drop',
  'replace', 'upsert', 'merge', 'pragma', 'truncate', 'explain', 'vacuum',
  'analyze', 'attach', 'detach', 'reindex', 'grant', 'revoke',
]);

/** The statement keywords that are a complete statement on their own (`VACUUM`,
 *  `ANALYZE`, `REINDEX`). Every other keyword needs a clause after it, so a bare
 *  `"update"` or `"delete"` (an event name) is not SQL. */
const STANDALONE_SQL_STATEMENTS: ReadonlySet<string> = new Set(['vacuum', 'analyze', 'reindex']);

/** PostgreSQL's `LISTEN channel` / `UNLISTEN channel|*`, matched as the whole
 *  statement (its complete grammar), not as a lead word: `listen` leads prose
 *  ("Listen on port 3000") far more often than SQL. The channel is a plain or
 *  double-quoted identifier, or `*` for UNLISTEN. */
const LISTEN_STATEMENT = /^(?:listen\s+(?:"[^"]*"|[A-Za-z_][\w$]*)|unlisten\s+(?:"[^"]*"|[A-Za-z_][\w$]*|\*))\s*;?$/i;

/** A leading statement keyword: a word followed by whitespace, `(` or `;`, so an
 *  identifier such as `update-card` or `create_task` is not a keyword lead. */
const LEADING_WORD = /^([A-Za-z]+)(?=[\s(;])/;

/**
 * True when `text`, after leading whitespace and SQL comments, opens with a SQL
 * statement keyword ({@link SQL_STATEMENT_KEYWORDS}) followed by a clause, or is
 * a standalone statement keyword ({@link STANDALONE_SQL_STATEMENTS}), both
 * case-insensitively.
 *
 * @param text The candidate string argument.
 * @returns Whether the text is keyword-led SQL.
 */
export function leadsWithSqlStatementKeyword(text: string): boolean {
  const body = stripComments(text).trim();
  if (STANDALONE_SQL_STATEMENTS.has(body.replace(/;$/, '').trimEnd().toLowerCase())) return true;
  if (LISTEN_STATEMENT.test(body)) return true;
  const lead = LEADING_WORD.exec(body);
  return lead !== null && SQL_STATEMENT_KEYWORDS.has(lead[1].toLowerCase());
}

/** What a string argument is as SQL evidence. `parsed` and `unparsed-sql` are
 *  evidence; `not-sql` is not. */
export type SqlEvidence =
  | { readonly kind: 'parsed'; readonly result: SqlParseOk }
  | { readonly kind: 'unparsed-sql'; readonly reason: string }
  | { readonly kind: 'not-sql' };

/**
 * This is the one place that answers "is this string argument SQL evidence?". A
 * string is SQL when it parses under `dialect` as a statement, or when it fails
 * to parse but leads with a SQL statement keyword. The second case is real SQL
 * the grammar rejects, such as a SQLite `INSERT … ON CONFLICT … DO UPDATE`, and
 * it must stay reportable as `cannot-fire`. Any other string, such as
 * `"set-cookie"`, `","` or `"load"`, is not SQL. It is not evidence about its
 * receiver, and a parse failure on it is not a coverage gap.
 *
 * "Parses as a statement" means a recognized statement kind, a
 * transaction-control marker, or keyword-led text. node-sql-parser also accepts
 * fragments that are not statements. For example, `"returning-card"` reads as
 * the `RETURN` keyword plus an expression and parses to an `other` AST with no
 * statement type. Such a parse is not SQL evidence.
 *
 * @param text The candidate string argument (quotes already stripped).
 * @param dialect The dialect to parse under.
 * @returns The evidence classification, carrying the parse result or failure reason.
 */
export function classifySqlEvidence(text: string, dialect: Dialect): SqlEvidence {
  const parsed = parseSql(text, dialect);
  const keywordLed = leadsWithSqlStatementKeyword(text);
  if (parsed.ok) {
    const isStatement = parsed.kind !== 'other' || (parsed.ast as { type?: unknown }).type === 'transaction';
    return isStatement || keywordLed ? { kind: 'parsed', result: parsed } : { kind: 'not-sql' };
  }
  if (keywordLed) return { kind: 'unparsed-sql', reason: parsed.reason };
  return { kind: 'not-sql' };
}

/**
 * True when `text` is SQL evidence ({@link classifySqlEvidence}).
 *
 * @param text The candidate string argument.
 * @param dialect The dialect to parse under.
 * @returns Whether the string counts as SQL.
 */
export function isSqlEvidence(text: string, dialect: Dialect): boolean {
  // The keyword test is cheap and settles keyword-led text without a parse.
  return leadsWithSqlStatementKeyword(text) || classifySqlEvidence(text, dialect).kind !== 'not-sql';
}

/** The result of parsing a `.sql` file — a list of statements or a failure. */
export type SqlProgramResult =
  | { readonly ok: true; readonly statements: AST[] }
  | { readonly ok: false; readonly reason: string };

/**
 * A template placeholder (`{{VERSION}}`, `{{.MigrationName}}`). A migration that
 * carries one is not SQL until it is rendered at deploy time, so it is classified
 * "not SQL", not "unparseable SQL" — a distinct failure reason a caller can
 * bucket separately from dialect gaps.
 */
const TEMPLATE_PLACEHOLDER = /\{\{[^}]*\}\}/;

/**
 * Remove `--` line comments and `/* … *\/` block comments (respecting quoted
 * strings), so a `{{…}}` that appears only in a comment — prose naming a
 * placeholder — is not mistaken for a template marker. A template placeholder
 * that changes the SQL is inline in the statement text; one in a comment does not
 * affect whether the file parses.
 */
function stripComments(sql: string): string {
  let out = '';
  let i = 0;
  let quote: QuoteChar | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote !== null) {
      if (ch === quote) {
        if (next === quote) { out += ch + ch; i += 2; continue; }
        quote = null;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Parse a `.sql` file's full text into its statements. Used by the DDL
 * discovery path (which reads whole migration files), not by the per-call-site
 * parse. Empty text is an empty program, not a failure; a templated migration
 * (`{{…}}`) is "not SQL until rendered"; a syntax error anywhere is a failure of
 * the whole file (the same "parse or nothing" contract as {@link parseSql}).
 *
 * D1 numbered parameters (`?n` → `?`) are normalized before parsing, as in
 * {@link parseSql}.
 *
 * @param text The `.sql` file's full text.
 * @param dialect The corpus's named dialect.
 * @returns A parsed program, or a failure reason (templated migration / syntax error).
 */
export function parseSqlProgram(text: string, dialect: Dialect): SqlProgramResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: true, statements: [] };
  if (TEMPLATE_PLACEHOLDER.test(stripComments(trimmed))) {
    return { ok: false, reason: 'templated migration (contains {{…}} placeholder — not SQL until rendered)' };
  }
  const normalized = applyDeclaredNormalizations(trimmed, dialect);
  let astified: AstifyResult;
  try {
    astified = astifyWithRetry(normalized, dialect);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (Array.isArray(astified)) return { ok: true, statements: astified };
  if (astified === null || typeof astified !== 'object') return { ok: true, statements: [] };
  return { ok: true, statements: [astified] };
}

/** One statement of a program that failed to parse. */
export interface SqlStatementFailure {
  readonly index: number;
  readonly reason: string;
  /** The statement's text as split (comments stripped), when one was split out. */
  readonly sql?: string;
}

/** A tolerant program parse: every statement that parsed, plus the ones that
 *  failed (with their reasons). */
export interface TolerantSqlProgram {
  readonly statements: AST[];
  readonly failures: readonly SqlStatementFailure[];
  /** Indices into `statements` whose text carried a top-level `ON CONFLICT`
   *  clause truncated before parsing (see {@link truncateConflictClause}). */
  readonly truncatedConflictIndices: readonly number[];
  /** Indices into `statements` whose truncated conflict clause reads the target
   *  table (`DO NOTHING` or `RETURNING`; see {@link SqlParseResult}). */
  readonly conflictReadIndices: readonly number[];
}

/**
 * Parse a `.sql` migration file tolerantly — statement by statement. The
 * `parseSqlProgram` all-or-nothing contract is right for a single call-site
 * query string (a query either parses or it is `cannot-fire`), but a migration
 * file is a *sequence* of DDL statements, and one statement the grammar rejects
 * (an `UPDATE … FROM`, a Drizzle `ALTER COLUMN "a" TO "a" <type>`) must not
 * discard the well-formed `CREATE TABLE` beside it. Each statement is split on a
 * top-level `;` and parsed individually; a `PRAGMA` / `DROP INDEX` / `DROP VIEW`
 * / `DROP TRIGGER` / `CREATE VIEW` / `CREATE TRIGGER` is *recognized* as no-fact
 * DDL (not parsed, not a failure), the successes are walked for DDL facts, and
 * the remaining failures are reported so the caller can account for what it did
 * not read. This is the honest successor to the regex scanners, which silently
 * skipped whatever they did not match.
 *
 * @param text The `.sql` file's full text.
 * @param dialect The corpus's named dialect.
 * @param recognizeNoFactsDdl When true (a migration file), a `PRAGMA` /
 *   `DROP INDEX` / `DROP VIEW` / `DROP TRIGGER` / `CREATE VIEW` / `CREATE TRIGGER`
 *   is recognized as no-fact DDL rather than a parse failure. When false (a code
 *   SQL argument — see {@link parseSqlTables}), it is left to the grammar, so a
 *   `PRAGMA table_info(x)` surfaces as a parse failure (it names `x`) rather than
 *   reading "no tables" as clean.
 * The last few parses are kept (the schema producer's eleven DDL readers each
 * ask for the same file's program); the result is frozen, so it is read-only to
 * every caller.
 *
 * @returns The statements that parsed, the failures with reasons, and the indices of statements whose `ON CONFLICT` clause was truncated.
 */
export function parseSqlProgramTolerant(text: string, dialect: Dialect, recognizeNoFactsDdl: boolean = true): TolerantSqlProgram {
  const key = `${dialect}\u0000${recognizeNoFactsDdl ? 1 : 0}\u0000${text}`;
  const cached = RECENT_PROGRAMS.get(key);
  if (cached) return cached;
  const program = parseSqlProgramTolerantUncached(text, dialect, recognizeNoFactsDdl);
  Object.freeze(program.statements);
  Object.freeze(program.failures);
  Object.freeze(program.truncatedConflictIndices);
  Object.freeze(program.conflictReadIndices);
  Object.freeze(program);
  RECENT_PROGRAMS.set(key, program);
  if (RECENT_PROGRAMS.size > RECENT_PROGRAM_LIMIT) RECENT_PROGRAMS.delete(RECENT_PROGRAMS.keys().next().value as string);
  return program;
}

/** Warehouse rewrites, each a construct node-sql-parser 5.4.0's snowflake
 *  grammar lacks, paired with an equivalent it parses that names the same
 *  relations and columns. */
const WAREHOUSE_REWRITES: readonly (readonly [RegExp, string])[] = [
  // A bound placeholder (`?`) is a value: NULL names no relation or column.
  [/\?/g, 'NULL'],
  // Snowflake's timestamp flavours cast like a plain TIMESTAMP.
  [/::\s*TIMESTAMP_(?:LTZ|NTZ|TZ)\b/gi, '::TIMESTAMP'],
  // An ordered-set aggregate's ordering (`LISTAGG(x) WITHIN GROUP (ORDER BY c)`)
  // sorts the rows the call already reads.
  [/\bWITHIN\s+GROUP\s*\(\s*ORDER\s+BY\s+[^()]*\)/gi, ' '],
];

/**
 * Parse SQL text under a warehouse dialect, statement by statement, after
 * {@link WAREHOUSE_REWRITES} (outside quoted text) and the warehouse column-type
 * normalization. Used for a statement the project's main grammar rejected, in a
 * project that also declares a warehouse driver.
 * @param text The SQL text.
 * @param warehouse The warehouse dialect.
 * @returns The parsed statements and the statements that still fail.
 */
export function parseWarehouseProgram(text: string, warehouse: WarehouseDialect): TolerantSqlProgram {
  const statements: AST[] = [];
  const failures: SqlStatementFailure[] = [];
  splitSqlStatements(stripComments(text.trim())).forEach((part, index) => {
    let sql = normalizeWarehouseColumnTypes(part);
    for (const [pattern, replacement] of WAREHOUSE_REWRITES) {
      const masked = maskQuoted(sql);
      let next = '';
      let last = 0;
      for (const m of masked.matchAll(pattern)) {
        const at = m.index ?? 0;
        next += sql.slice(last, at) + replacement;
        last = at + m[0].length;
      }
      sql = next + sql.slice(last);
    }
    try {
      const ast = parser.astify(sql, { database: warehouse });
      statements.push(...(Array.isArray(ast) ? ast : [ast]));
    } catch (error) {
      failures.push({ index, reason: error instanceof Error ? error.message : String(error), sql: part });
    }
  });
  return { statements, failures, truncatedConflictIndices: [], conflictReadIndices: [] };
}

/** How many recent tolerant parses are kept. */
const RECENT_PROGRAM_LIMIT = 8;
/** The recent tolerant parses, oldest first (keyed by dialect, flag and text). */
const RECENT_PROGRAMS = new Map<string, TolerantSqlProgram>();

/** {@link parseSqlProgramTolerant}, without the cache. */
function parseSqlProgramTolerantUncached(text: string, dialect: Dialect, recognizeNoFactsDdl: boolean): TolerantSqlProgram {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { statements: [], failures: [], truncatedConflictIndices: [], conflictReadIndices: [] };
  if (TEMPLATE_PLACEHOLDER.test(stripComments(trimmed))) {
    return { statements: [], failures: [{ index: 0, reason: 'templated migration (contains {{…}} placeholder — not SQL until rendered)' }], truncatedConflictIndices: [], conflictReadIndices: [] };
  }
  const normalized = applyDeclaredNormalizations(trimmed, dialect);
  const parts = splitSqlStatements(normalized);
  const statements: AST[] = [];
  const failures: SqlStatementFailure[] = [];
  const truncatedConflictIndices: number[] = [];
  const conflictReadIndices: number[] = [];
  parts.forEach((part, index) => {
    if (recognizeNoFactsDdl && isNoTableFactsDdl(part)) {
      statements.push(NO_FACTS_MARKER);
      return;
    }
    const result = parseSingleStatement(normalizeWarehouseColumnTypes(part), dialect);
    if (result.ok) {
      if (result.conflictClauseTruncated) truncatedConflictIndices.push(statements.length);
      if (result.conflictReadsTarget) conflictReadIndices.push(statements.length);
      // A part can still parse to several statements (a `;` the splitter missed,
      // e.g. inside a comment-stripped span or a construct the splitter does not
      // model). `result.ast` is only the first of them — keep the rest, or the
      // producer silently drops every statement after the first.
      statements.push(...(result.statements ?? [result.ast]));
    } else {
      failures.push({ index, reason: result.reason, sql: part });
    }
  });
  return { statements, failures, truncatedConflictIndices, conflictReadIndices };
}

// ─── Relation (table) extraction ─────────────────────────────────────────────

/**
 * A table (or CTE alias) referenced by a statement, with the clause it came
 * from and its schema qualifier. Returned by `collectRelations`.
 */
export interface RelationRef {
  /** The relation name (a table name, or a CTE alias before filtering). */
  readonly name: string;
  /** Which clause the relation came from. */
  readonly via: 'from' | 'join' | 'into' | 'target' | 'rename' | 'drop';
  /** The qualifier in front of the name (`app` in `app.users`, `wh.sales` in
   *  `wh.sales.orders`), or null. */
  readonly db?: string | null;
}

/** The field carrying a relation name on a node-sql-parser from/table entry. */
interface NamedEntry {
  readonly table?: unknown;
  readonly db?: unknown;
  readonly schema?: unknown;
  readonly join?: unknown;
  readonly addition?: unknown;
}

function relationName(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const table = (entry as NamedEntry).table;
  if (typeof table !== 'string' || table.length === 0) return null;
  return table;
}

/**
 * The qualifier in front of a relation's table name: `app` in `app.users`, and
 * `warehouse.sales` in the three-part `warehouse.sales.orders` (the parser puts
 * the first part in `db` and the middle one in `schema`). Null when unqualified.
 */
function relationQualifier(entry: unknown): string | null {
  const { db, schema } = entry as NamedEntry;
  const parts = [db, schema].filter((p): p is string => typeof p === 'string' && p.length > 0);
  return parts.length > 0 ? parts.join('.') : null;
}

function pushRelation(refs: RelationRef[], entry: unknown, via: RelationRef['via']): void {
  const name = relationName(entry);
  if (name === null) return;
  refs.push({ name, via, db: relationQualifier(entry) });
}

/**
 * Collect every relation referenced by a statement — the raw FROM/JOIN/INTO/
 * target/rename/drop relations, *without* the CTE-alias filter. This is the
 * AST replacement for site #1's `extractTables` plus its bolted-on alias filter:
 * the CTE names are subtracted in {@link extractTableNames}, because a CTE name
 * is a named result set, not a stored table.
 *
 * The walk descends into CTE bodies (`WITH x AS (SELECT … FROM orders)`) and
 * into `FROM (SELECT …)` subqueries, so a real table referenced only inside a
 * CTE or subquery is still collected — the flat text scan saw those, and an AST
 * walk that did not would silently under-count.
 * @param ast The parsed statement (or program) to walk.
 * @returns Every relation referenced, with the clause it came from, before CTE filtering.
 */
export function collectRelations(ast: AST): RelationRef[] {
  const refs: RelationRef[] = [];
  collectRelationsInto(ast, refs);
  return refs;
}

function collectRelationsInto(ast: AST, refs: RelationRef[]): void {
  switch (ast.type) {
    case 'select': {
      // CTE bodies reference real tables; walk them before the outer FROM.
      if (Array.isArray(ast.with)) {
        for (const cte of ast.with) {
          const inner = cteBody(cte);
          if (inner) collectRelationsInto(inner, refs);
        }
      }
      const from = ast.from;
      if (Array.isArray(from)) for (const entry of from) collectFromEntry(entry, refs);
      else collectFromEntry(from, refs);
      break;
    }
    case 'insert':
    case 'replace':
    case 'update':
    case 'alter': {
      const table = ast.table;
      if (Array.isArray(table)) for (const entry of table) pushRelation(refs, entry, 'target');
      else pushRelation(refs, table, 'target');
      break;
    }
    case 'delete': {
      const table = ast.table;
      if (Array.isArray(table)) for (const entry of table) pushRelation(refs, entry, 'target');
      else pushRelation(refs, table, 'target');
      if (Array.isArray(ast.from)) for (const entry of ast.from) pushRelation(refs, entry, 'from');
      break;
    }
    case 'create': {
      const table = ast.table;
      if (Array.isArray(table)) for (const entry of table) pushRelation(refs, entry, 'target');
      else pushRelation(refs, table, 'target');
      break;
    }
    case 'drop': {
      if (Array.isArray(ast.name)) for (const entry of ast.name) pushRelation(refs, entry, 'drop');
      break;
    }
    default:
      break;
  }
  collectNestedDmlRelations(ast, refs);
}

/** DML statement types whose nested statements (UNION/INTERSECT/EXCEPT branches,
 *  WHERE/HAVING/column/JOIN-ON/VALUES/SET subqueries) read real tables. DDL is
 *  excluded: `ddlTableNames` reads the DDL target off this walk, and a
 *  `CREATE TABLE … AS SELECT` source is not a table the DDL names. */
const DML_TYPES: ReadonlySet<string> = new Set(['select', 'insert', 'replace', 'update', 'delete']);

/**
 * Descend into the nested statements of a DML statement that the direct walk
 * above did not already visit — the compound-select chain (`_next`) and
 * expression subqueries. A select's `with` (CTE bodies) and `from` subqueries
 * are walked above, so they are skipped here; a FROM entry's other fields (a
 * JOIN's `ON` subquery) are still searched. This is the same nested-statement
 * reach as {@link collectTypedRelations}, so the data-access call record and the
 * schema producer agree on which tables one statement touches.
 */
function collectNestedDmlRelations(ast: AST, refs: RelationRef[]): void {
  if (!DML_TYPES.has(ast.type)) return;
  for (const [key, value] of Object.entries(ast as unknown as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue;
    if (ast.type === 'select' && key === 'with') continue;
    if (ast.type === 'select' && key === 'from') {
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object') continue;
        for (const [entryKey, entryValue] of Object.entries(entry as Record<string, unknown>)) {
          if (entryKey === 'expr') continue;
          for (const nested of statementsIn(entryValue)) collectRelationsInto(nested, refs);
        }
      }
      continue;
    }
    for (const nested of statementsIn(value)) collectRelationsInto(nested, refs);
  }
}

/** The outermost statements at or under `value` (`value` itself when it is one). */
function statementsIn(value: unknown): AST[] {
  if (isStatementNode(value)) return [value];
  return [...nestedStatements(value)];
}

function collectFromEntry(entry: unknown, refs: RelationRef[]): void {
  if (entry === null || typeof entry !== 'object') return;
  const e = entry as Record<string, unknown>;
  if (e.type === 'dual') return;
  // A subquery in FROM (`FROM (SELECT …)`) has no relation name of its own; its
  // inner SELECT references the real tables.
  if ('expr' in e && e.expr && typeof e.expr === 'object') {
    const inner = (e.expr as { ast?: unknown }).ast;
    if (inner && typeof inner === 'object') collectRelationsInto(inner as AST, refs);
    return;
  }
  const via: RelationRef['via'] = 'join' in e ? 'join' : 'from';
  pushRelation(refs, entry, via);
}

/** The names of the CTEs declared by a `WITH` clause, lowercased.
 * @param ast The parsed statement.
 * @returns The lowercased CTE names. */
export function cteNames(ast: AST): Set<string> {
  const names = new Set<string>();
  // Any statement can carry WITH (PostgreSQL: `WITH landed AS (UPDATE … RETURNING …)
  // UPDATE … FROM landed`), not only a SELECT.
  const ctes = (ast as { with?: unknown }).with;
  if (!Array.isArray(ctes)) return names;
  for (const cte of ctes) {
    const value = (cte as { name?: { value?: unknown } } | undefined)?.name?.value;
    if (typeof value === 'string' && value.length > 0) names.add(value.toLowerCase());
  }
  return names;
}

/**
 * The set of table names a statement references, CTE aliases excluded. This is
 * the AST replacement for `extractTables`: walk FROM/JOIN/INTO/target clauses,
 * collect relation nodes, then drop the CTE names declared in `WITH`. A CTE
 * name and a stored table of the same name resolve to the CTE, so a CTE
 * declaration wins.
 * @param ast The parsed statement.
 * @returns The referenced table names, de-duplicated, with CTE aliases excluded.
 */
export function extractTableNames(ast: AST): string[] {
  // CTEs may be declared on a nested statement (a UNION branch, a subquery), so
  // gather them across the whole tree, as collectTypedRelations does.
  const cte = new Set<string>();
  collectCteNamesRecursive(ast, cte);
  const seen = new Set<string>();
  const names: string[] = [];
  for (const ref of collectRelations(ast)) {
    const lower = ref.name.toLowerCase();
    if (cte.has(lower)) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    names.push(ref.name);
  }
  return names;
}

/**
 * The most relations one query block joins: the longest FROM list (tables,
 * joined tables and derived tables, each counted once; a reference to the
 * statement's own CTE is not a table, and the CTE's body is a block of its
 * own) of any SELECT or
 * DELETE in the statement, its UNION branches, CTE bodies and subqueries
 * included; for an UPDATE, its target list (`UPDATE a JOIN b …`) plus its
 * FROM list (`UPDATE a … FROM b, c`). A UNION
 * branch or a scalar subquery is its own block, so its tables are not added
 * to the outer query's.
 * @param ast The parsed statement.
 * @returns The widest block's relation count (0 when no block has a FROM) and
 *   how many distinct tables those relations are (a self-join names one table
 *   twice; a derived table counts as its own).
 */
export function maxJoinedTables(ast: AST): { relations: number; distinct: number } {
  const cte = new Set<string>();
  collectCteNamesRecursive(ast, cte);
  let most = { relations: 0, distinct: 0 };
  const widest = (all: readonly unknown[]): void => {
    const relations = all.filter((r) => {
      const { table, db } = r as { table?: unknown; db?: unknown };
      return !(typeof table === 'string' && !db && cte.has(table.toLowerCase()));
    });
    if (relations.length <= most.relations) return;
    const names = new Set<string>();
    relations.forEach((r, i) => {
      const table = (r as { table?: unknown }).table;
      names.add(typeof table === 'string' ? table.toLowerCase() : `\0derived${i}`);
    });
    most = { relations: relations.length, distinct: names.size };
  };
  const seen = new Set<unknown>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const block = node as { type?: unknown; from?: unknown; table?: unknown };
    const from = Array.isArray(block.from) ? block.from : [];
    if (block.type === 'select' || block.type === 'delete') widest(from);
    if (block.type === 'update') widest([...(Array.isArray(block.table) ? block.table : []), ...from]);
    for (const value of Object.values(node)) walk(value);
  };
  walk(ast);
  return most;
}

// ─── Typed relation extraction (schema family, §13) ─────────────────────────
//
// The schema family's `parseSqlTables` used regex to read table names out of
// SQL strings. §13 replaces that regex with a walk over the parsed AST: each
// relation carries the statement's verb (select / insert / update / delete /
// create) so the schema-usage, unknown-table, and lifecycle rules read the same
// AST facts as the data-access family — one grammar, no second scanner. The walk
// descends into nested statements (CTE bodies, FROM/WHERE/HAVING/column/values/
// set subqueries) so a table referenced only inside a subquery is still
// collected, and it subtracts CTE names and ALTER RENAME targets (named result
// sets and transient names, not stored tables).

/**
 * How a statement uses a table (read, insert, update, delete or create), as
 * recorded on a `TypedRelation` for the schema-usage rules.
 */
export type SchemaRefType = 'select' | 'insert' | 'update' | 'delete' | 'create';

/**
 * A stored table referenced by a SQL statement together with how the statement
 * uses it. Returned by `collectTypedRelations` and `routineBodyRelations` for
 * the schema-usage, unknown-table and lifecycle rules.
 */
export interface TypedRelation {
  readonly table: string;
  /** Schema qualifier (`db` in `db.table`), null when unqualified. */
  readonly db: string | null;
  readonly type: SchemaRefType;
  /**
   * True when this relation's statement carried a top-level `ON CONFLICT` clause
   * that was truncated before parsing (see {@link truncateConflictClause}). The
   * write facts (target table, write status) are answered by the prefix; this
   * flag records that an upsert action was present but unread.
   */
  readonly conflictClauseTruncated?: boolean;
}

/** node-sql-parser statement `type` values (AST nodes that are statements, not
 *  expressions). A nested statement is any object carrying one of these. */
const STATEMENT_TYPES: ReadonlySet<string> = new Set([
  'select', 'insert', 'replace', 'update', 'delete', 'create', 'alter', 'drop', 'use',
]);

function isStatementNode(node: unknown): node is AST {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
  const type = (node as Record<string, unknown>).type;
  return typeof type === 'string' && STATEMENT_TYPES.has(type);
}

/** Yield every statement reachable from `node`, excluding `node` itself. */
function* nestedStatements(node: unknown): Generator<AST> {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) yield* nestedStatements(item);
    return;
  }
  for (const value of Object.values(node as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue;
    if (isStatementNode(value)) yield value;
    else yield* nestedStatements(value);
  }
}

/** Read a relation entry's bare table name and schema qualifier. */
function relationParts(entry: unknown): { table: string; db: string | null } | null {
  if (entry === null || typeof entry !== 'object') return null;
  const table = (entry as NamedEntry).table;
  if (typeof table !== 'string' || table.length === 0) return null;
  return { table, db: relationQualifier(entry) };
}

function pushTypedRelation(out: TypedRelation[], entry: unknown, type: SchemaRefType, conflictClauseTruncated = false): void {
  const parts = relationParts(entry);
  if (parts !== null) {
    out.push({ table: parts.table, db: parts.db, type, ...(conflictClauseTruncated ? { conflictClauseTruncated: true } : {}) });
  }
}

/** Collect CTE names across a statement and its nested statements into `names`
 *  (lowercased). */
function collectCteNamesRecursive(node: AST, names: Set<string>): void {
  for (const name of cteNames(node)) names.add(name);
  for (const nested of nestedStatements(node)) collectCteNamesRecursive(nested, names);
}

/** Collect `ALTER TABLE … RENAME TO` targets (transient names, not stored
 *  tables) across a statement and its nested statements. */
function collectRenameTargetsRecursive(node: AST, names: Set<string>): void {
  if (node.type === 'alter') {
    const expr = (node as { expr?: unknown }).expr;
    if (Array.isArray(expr)) {
      for (const op of expr) {
        if (op && typeof op === 'object' && (op as { action?: unknown }).action === 'rename') {
          const target = (op as { table?: unknown }).table;
          if (typeof target === 'string' && target.length > 0) names.add(target.toLowerCase());
        }
      }
    }
  }
  for (const nested of nestedStatements(node)) collectRenameTargetsRecursive(nested, names);
}

/** An INSERT the parser kept whole that still reads its target because it
 *  skips the row on conflict: MySQL `INSERT IGNORE`, SQLite `INSERT OR IGNORE`.
 *  A plain `INSERT … RETURNING id` returns the row just written, not one that
 *  was there, and an upsert that only folds the old row into the new one
 *  (`ON DUPLICATE KEY UPDATE`, `OR REPLACE`) returns nothing: both stay writes. */
function insertReadsTarget(ast: AST): boolean {
  const node = ast as { prefix?: unknown; or?: unknown };
  if (typeof node.prefix === 'string' && /\bignore\b/i.test(node.prefix)) return true;
  return Array.isArray(node.or) && node.or.some((o) => /^ignore$/i.test(String((o as { value?: unknown })?.value)));
}

/** Emit the relations a statement names directly, with the statement's verb. A
 *  DELETE's `from` duplicates its `table` (node-sql-parser carries both), so only
 *  `table` is emitted as the write; a `CREATE` is emitted only for `CREATE TABLE`
 *  (a `CREATE INDEX`/`CREATE VIEW` names no stored table the rules track). */
function emitDirectRelations(ast: AST, out: TypedRelation[], conflictClauseTruncated: boolean, conflictReadsTarget = false, resultRead = false): void {
  const table = (ast as { table?: unknown }).table;
  switch (ast.type) {
    case 'select': {
      const from = (ast as { from?: unknown }).from;
      if (Array.isArray(from)) for (const entry of from) pushTypedRelation(out, entry, 'select', conflictClauseTruncated);
      else pushTypedRelation(out, from, 'select', conflictClauseTruncated);
      break;
    }
    case 'insert':
    case 'replace': {
      const targets = Array.isArray(table) ? table : [table];
      for (const entry of targets) pushTypedRelation(out, entry, 'insert', conflictClauseTruncated);
      // An insert that skips on conflict, or returns the merged row, tells the
      // app about the rows already there when the app reads its outcome: then
      // it reads its target too.
      if (ast.type === 'insert' && (conflictReadsTarget || (resultRead && insertReadsTarget(ast)))) {
        for (const entry of targets) pushTypedRelation(out, entry, 'select', conflictClauseTruncated);
      }
      break;
    }
    case 'update': {
      if (Array.isArray(table)) for (const entry of table) pushTypedRelation(out, entry, 'update', conflictClauseTruncated);
      else pushTypedRelation(out, table, 'update', conflictClauseTruncated);
      break;
    }
    case 'delete': {
      // A multi-relation delete (Postgres `USING`, MySQL `DELETE t FROM t JOIN u`)
      // names its target by table or by FROM alias (`DELETE u FROM a u …` deletes
      // from a), and reads every other relation of its FROM list.
      const from = (ast as { from?: unknown }).from;
      const fromEntries: unknown[] = Array.isArray(from) ? from : [];
      const aliased = (name: string | null): unknown =>
        fromEntries.find((entry) => name !== null && (entry as { as?: unknown })?.as === name);
      const targets = (Array.isArray(table) ? table : [table])
        .map((entry) => aliased(sqlIdentifierName((entry as { table?: unknown })?.table)) ?? entry);
      for (const entry of targets) pushTypedRelation(out, entry, 'delete', conflictClauseTruncated);
      const targetNames = new Set(targets.map((entry) => sqlIdentifierName((entry as { table?: unknown })?.table)).filter(Boolean));
      for (const entry of fromEntries) {
        const name = sqlIdentifierName((entry as { table?: unknown })?.table);
        if (name && !targetNames.has(name)) pushTypedRelation(out, entry, 'select', conflictClauseTruncated);
      }
      break;
    }
    case 'create': {
      if ((ast as { keyword?: unknown }).keyword === 'table') {
        if (Array.isArray(table)) for (const entry of table) pushTypedRelation(out, entry, 'create', conflictClauseTruncated);
        else pushTypedRelation(out, table, 'create', conflictClauseTruncated);
      }
      break;
    }
    default:
      break;
  }
}

function walkTyped(ast: AST, out: TypedRelation[], conflictClauseTruncated: boolean, conflictReadsTarget = false, resultRead = false): void {
  // The truncation flag applies to the *top-level* statement only — a nested
  // statement (CTE body, subquery) carries no `ON CONFLICT` of its own.
  emitDirectRelations(ast, out, conflictClauseTruncated, conflictReadsTarget, resultRead);
  for (const nested of nestedStatements(ast)) walkTyped(nested, out, false);
}

/** The typed relations of a parsed SQL program (one or more statements), with
 *  CTE names and ALTER RENAME targets subtracted and nested statements descended.
 *  `truncatedConflictIndices` names the statements whose text carried a top-level
 *  `ON CONFLICT` clause (truncated before parsing); their relations are flagged
 *  `conflictClauseTruncated` so a write is recorded as "upsert present but
 *  unread" rather than a plain INSERT.
 * @param statements The parsed statements of the program.
 * @param truncatedConflictIndices Indices into `statements` whose `ON CONFLICT` clause was truncated.
 * @param conflictReadIndices Indices into `statements` whose truncated conflict clause reads the target (`DO NOTHING` / `RETURNING`).
 * @param resultRead The code reads what the statement returns (its affected-row
 *   count or rows). Without it, an insert that skips on conflict writes only.
 * @returns The typed relations, with CTE names and ALTER RENAME targets subtracted. */
export function collectTypedRelations(
  statements: AST[],
  truncatedConflictIndices: ReadonlySet<number> = new Set(),
  conflictReadIndices: ReadonlySet<number> = new Set(),
  resultRead = false,
): TypedRelation[] {
  const cte = new Set<string>();
  const rename = new Set<string>();
  for (const stmt of statements) {
    collectCteNamesRecursive(stmt, cte);
    collectRenameTargetsRecursive(stmt, rename);
  }
  const out: TypedRelation[] = [];
  statements.forEach((stmt, index) => {
    walkTyped(stmt, out, truncatedConflictIndices.has(index), resultRead && conflictReadIndices.has(index), resultRead);
  });
  return out.filter((r) => !cte.has(r.table.toLowerCase()) && !rename.has(r.table.toLowerCase()));
}

// ─── Where facts ─────────────────────────────────────────────────────────────

/**
 * Row-limiting facts about a statement: whether it has a WHERE, HAVING or
 * LIMIT and whether its WHERE is a tautology. Returned by `whereFacts`.
 */
export interface WhereFacts {
  readonly hasWhere: boolean;
  readonly hasHaving: boolean;
  readonly hasLimit: boolean;
  /** The WHERE clause is entirely tautology (`WHERE 1=1` / `WHERE TRUE`), limiting nothing. */
  readonly whereIsTautology: boolean;
}

interface BinaryExprLike {
  readonly type?: unknown;
  readonly operator?: unknown;
  readonly left?: unknown;
  readonly right?: unknown;
  readonly value?: unknown;
}

/** True when an expression is a literal `1` (the `1=1` tautology operand). */
function isLiteralOne(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const n = node as BinaryExprLike;
  return n.type === 'number' && n.value === 1;
}

/** True when a WHERE expression reduces to "always true" (nothing is limited). */
function isTautologyExpr(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false;
  const n = node as BinaryExprLike;
  if (n.type === 'bool') return n.value === true;
  if (n.type !== 'binary_expr') return false;
  const op = typeof n.operator === 'string' ? n.operator.toUpperCase() : '';
  if (op === 'AND') return isTautologyExpr(n.left) && isTautologyExpr(n.right);
  if (op === '=') return isLiteralOne(n.left) && isLiteralOne(n.right);
  return false;
}

/**
 * Row-limiting facts about a statement — the AST replacement for site #2's
 * `hasQueryFilter` + `whereClauseIsTautology`. A WHERE carrying a real predicate
 * (any non-tautology), a HAVING, or a LIMIT limits rows; a bare `WHERE 1=1` does
 * not.
 * @param ast The parsed statement.
 * @returns Row-limiting facts: presence of WHERE/HAVING/LIMIT and whether the WHERE is tautological.
 */
export function whereFacts(ast: AST): WhereFacts {
  const where = (ast as { where?: unknown }).where ?? null;
  const having = (ast as { having?: unknown }).having ?? null;
  const limit = (ast as { limit?: unknown }).limit ?? null;
  // A SELECT reading only through nested statements is limited by them when
  // every nested branch limits its own read (`SELECT EXISTS(SELECT 1 FROM t
  // WHERE id = $1)`); one unlimited branch leaves the whole read unlimited.
  const branches = nestedReadBranches(ast);
  if (where === null && branches.length > 0 && branches.every(limitsRows)) {
    return { hasWhere: true, hasHaving: false, hasLimit: false, whereIsTautology: false };
  }
  return {
    hasWhere: where !== null && where !== undefined,
    hasHaving: having !== null && having !== undefined,
    // node-sql-parser emits `limit: { seperator: '', value: [] }` for a SELECT
    // with no LIMIT clause — a present-but-empty object, not `null`. Reading the
    // bare `limit != null` would mark every query "limited" and silence
    // `unfiltered-query`'s filterless-read/write halves. An empty `value` array
    // is "no limit"; a non-empty one (or a scalar/array form a dialect may emit)
    // is a real LIMIT.
    hasLimit: hasLimitClause(limit),
    whereIsTautology: where !== null && where !== undefined && isTautologyExpr(where),
  };
}

/** True when a statement's own clauses limit the rows it reads — or it reads
 *  none: a FROM-less SELECT of values (`SELECT $1::text AS id`). */
function limitsRows(ast: AST): boolean {
  if (readsNothing(ast)) return true;
  const f = whereFacts(ast);
  return (f.hasWhere && !f.whereIsTautology) || f.hasHaving || f.hasLimit;
}

/** True when a parsed statement carries a real LIMIT. node-sql-parser's
 *  `limit` is `{ seperator, value[] }`; `value.length === 0` means the SELECT
 *  has no LIMIT clause, so the object alone does not prove one. */
function hasLimitClause(limit: unknown): boolean {
  if (limit === null || limit === undefined) return false;
  if (Array.isArray(limit)) return limit.length > 0;
  if (typeof limit === 'object') {
    const value = (limit as { value?: unknown }).value;
    if (Array.isArray(value)) return value.length > 0;
    return value !== null && value !== undefined;
  }
  return true;
}

// ─── Write verbs ─────────────────────────────────────────────────────────────

/**
 * Does the statement read or write a bounded batch of rows: a `LIMIT` whose
 * count is a placeholder or a number above 1 (`LIMIT $2`, `LIMIT 500`,
 * `LIMIT 100 OFFSET 200`, MySQL's `LIMIT 200, 100`)? `LIMIT 1` fetches a single
 * row, as a per-item lookup does, so it is not a batch.
 *
 * @param ast A parsed statement.
 * @returns True for a statement with a batch-sized row bound.
 */
export function readsABatchOfRows(ast: AST): boolean {
  const limit = (ast as { limit?: { seperator?: string; value?: Array<{ type?: string; value?: unknown }> } }).limit;
  const values = limit?.value ?? [];
  const count = limit?.seperator === ',' ? values[1] : values[0];
  if (!count) return false;
  return !(count.type === 'number' && Number(count.value) <= 1);
}

/**
 * True when a statement is a write (INSERT/DELETE/UPDATE/REPLACE) — the AST
 * replacement for site #3's `hasWriteVerb`, which had to regex `REPLACE INTO`
 * as a two-word clause to avoid the `REPLACE()` string function. The statement
 * kind is that distinction, structurally.
 */
export function isWriteStatement(ast: AST): boolean {
  return ast.type === 'insert' || ast.type === 'delete' || ast.type === 'update' || ast.type === 'replace';
}

/**
 * True when a statement mass-mutates existing rows (`UPDATE … SET`), the AST
 * replacement for `hasMassWriteVerb`. `DELETE` is deliberately excluded (Spec 68
 * disposition (a)); `INSERT`/`REPLACE` target specific rows.
 */
export function isMassWriteStatement(ast: AST): boolean {
  return ast.type === 'update';
}

/**
 * True when a statement is an upsert — a `REPLACE`, or an `INSERT` carrying an
 * `ON CONFLICT` / `ON DUPLICATE KEY` clause — the AST replacement for
 * `isUpsertForm`. An upsert is keyed by construction, so it never reads as an
 * "unfiltered" mass write.
 * @param ast The parsed statement.
 * @returns True when the statement is an upsert (`REPLACE`, or `INSERT` with an `OR` / `ON DUPLICATE KEY` clause).
 */
export function isUpsertStatement(ast: AST): boolean {
  if (ast.type === 'replace') return true;
  if (ast.type !== 'insert') return false;
  // SQLite upsert spelling is `INSERT OR IGNORE/REPLACE/ABORT/FAIL/ROLLBACK`,
  // carried on the `or` field; the MySQL `ON DUPLICATE KEY UPDATE` spelling lands
  // on `on_duplicate_update`. Postgres `ON CONFLICT` does not parse under the
  // sqlite dialect and is a parse failure, which is the honest result.
  const raw = ast as unknown as { or?: unknown; on_duplicate_update?: unknown };
  const hasOr = raw.or !== null && raw.or !== undefined;
  const hasOnDuplicate = raw.on_duplicate_update !== null && raw.on_duplicate_update !== undefined;
  return hasOr || hasOnDuplicate;
}

// ─── Insert columns ──────────────────────────────────────────────────────────

/**
 * The table a raw-SQL INSERT/REPLACE writes (`x` in `INSERT INTO x … SELECT …
 * FROM y`); the source tables are read, not written.
 * @param ast The parsed statement.
 * @returns The target table name, or null for any other statement.
 */
export function insertTargetTable(ast: AST): string | null {
  if (ast.type !== 'insert' && ast.type !== 'replace') return null;
  const table = (ast as { table?: unknown }).table;
  return relationName(Array.isArray(table) ? table[0] : table);
}

/**
 * The column list of an INSERT/REPLACE — the AST replacement for site #6's
 * `rawInsertColumnList`. `null` columns (an `INSERT … VALUES` with no column
 * list) yields an empty array, which is a distinct, honest result.
 * @param ast The parsed statement.
 * @returns The INSERT/REPLACE column list, or an empty array when there is none.
 */
export function insertColumns(ast: AST): string[] {
  if (ast.type !== 'insert' && ast.type !== 'replace') return [];
  const columns = (ast as { columns?: unknown }).columns;
  if (!Array.isArray(columns)) return [];
  return columns.map(sqlIdentifierName).filter((c): c is string => c !== null);
}

/** The explicit lowercased column list of a raw-SQL INSERT/REPLACE, or null for
 *  a positional INSERT (`INSERT INTO t VALUES (…)`, no column list). Mirrors
 *  {@link insertColumns} but preserves the null-vs-empty distinction the
 *  tenant-predicate rule needs.
 * @param sqlAst - The parsed SQL statement to read the column list from.
 * @returns The lowercased explicit column list, or `null` for a positional
 *   insert or a non-INSERT/REPLACE statement. */
export function rawInsertColumnsFromAst(sqlAst: AST): string[] | null {
  if (sqlAst.type !== 'insert' && sqlAst.type !== 'replace') return null;
  // No column list → null (unknown which columns are set), distinct from [].
  if (!Array.isArray((sqlAst as { columns?: unknown }).columns)) return null;
  return insertColumns(sqlAst).map((c) => c.toLowerCase());
}

/**
 * The name an identifier node carries, in every shape node-sql-parser emits
 * for one: a plain string (SQLite/MySQL column lists), a `{ type: 'default',
 * value }` or `double_quote_string` value (PostgreSQL column lists), or a
 * `column_ref` (either shape — see `columnRefNameOf`). Null for anything else.
 *
 * @param node A node-sql-parser identifier, in any of its shapes.
 * @returns The identifier's name, or null.
 */
export function sqlIdentifierName(node: unknown): string | null {
  if (typeof node === 'string') return node.length > 0 ? node : null;
  if (node === null || typeof node !== 'object') return null;
  const n = node as { type?: unknown; value?: unknown };
  if (n.type === 'column_ref') return columnRefNameOf(node);
  if ((n.type === 'default' || n.type === 'double_quote_string') && typeof n.value === 'string') {
    return n.value.length > 0 ? n.value : null;
  }
  return null;
}

// ─── Tenant predicate (org filter) ───────────────────────────────────────────

/**
 * The column references that appear as *predicate operands* in a statement's
 * WHERE tree — the AST replacement for site #5's four regex families, collapsed
 * to one walk. A column name in the SELECT list, an INSERT column list, or a
 * comment is *not* an operand, so a projection can no longer masquerade as a
 * filter (the Spec 68 Thing 2 `sample_ownership` defect). A quoted identifier on
 * the left of a comparison (`"org_id" = ?`, the knex/Postgres form) is collected
 * too, because under a PostgreSQL-style dialect it is a column, not a string
 * literal.
 * @param ast The parsed statement.
 * @returns The lowercased column names that appear as WHERE-tree predicate operands.
 */
export function whereColumnRefs(ast: AST): Set<string> {
  return whereColumnRefsOf(ast);
}

/**
 * The plain columns a SELECT returns (`SELECT tenant_id, har FROM t` →
 * `tenant_id`, `har`), lowercased, from its own select list; expressions,
 * aggregates and `*` are not columns. Empty for any other statement.
 * @param ast The parsed statement.
 * @returns The selected column names.
 */
export function selectedColumns(ast: AST): Set<string> {
  const out = new Set<string>();
  if (ast.type !== 'select') return out;
  const columns = (ast as { columns?: unknown }).columns;
  if (!Array.isArray(columns)) return out;
  for (const c of columns) {
    const expr = (c as { expr?: { type?: unknown; column?: unknown } } | null)?.expr;
    if (expr?.type !== 'column_ref') continue;
    const column = typeof expr.column === 'string' ? expr.column : (expr.column as { expr?: { value?: unknown } } | undefined)?.expr?.value;
    if (typeof column === 'string' && column !== '*') out.add(column.toLowerCase());
  }
  return out;
}

/**
 * The columns a statement's WHERE pins with an equality to a numbered bind
 * placeholder, in its top-level AND conjunction (`WHERE id = $1 AND x = 'y'`
 * → `id`/1). An OR branch pins nothing.
 * @param ast The parsed statement.
 * @returns Each pinned column (lowercased) with its placeholder number.
 */
export function whereKeyPlaceholders(ast: AST): { column: string; placeholder: number }[] {
  const out: { column: string; placeholder: number }[] = [];
  const columnOf = (n: { type?: unknown; column?: unknown } | null | undefined): string | null => {
    if (n?.type !== 'column_ref') return null;
    const c = typeof n.column === 'string' ? n.column : (n.column as { expr?: { value?: unknown } } | undefined)?.expr?.value;
    return typeof c === 'string' ? c.toLowerCase() : null;
  };
  const placeholderOf = (n: { type?: unknown; prefix?: unknown; name?: unknown } | null | undefined): number | null =>
    n?.type === 'var' && n.prefix === '$' && typeof n.name === 'number' ? n.name : null;
  const visit = (e: unknown): void => {
    const b = e as { type?: string; operator?: string; left?: never; right?: never } | null;
    if (b?.type !== 'binary_expr') return;
    if (b.operator === 'AND') { visit(b.left); visit(b.right); return; }
    if (b.operator !== '=') return;
    const column = columnOf(b.left) ?? columnOf(b.right);
    const placeholder = placeholderOf(b.right) ?? placeholderOf(b.left);
    if (column !== null && placeholder !== null) out.push({ column, placeholder });
  };
  visit((ast as { where?: unknown }).where);
  return out;
}

/**
 * True when anything in a statement's WHERE compares a column for equality
 * (`=` or `IN`) with a bind placeholder: the statement picks rows by a value
 * its caller supplies. Range comparisons, `IS NULL` and constants do not.
 * @param ast The parsed statement.
 * @returns Whether the WHERE binds a caller value by equality.
 */
export function whereBindsCallerValue(ast: AST): boolean {
  const isPlaceholder = (n: unknown): boolean => {
    const v = n as { type?: string; value?: unknown } | null;
    if (v?.type === 'var' || v?.type === 'origin' && v.value === '?') return true;
    return v?.type === 'expr_list' && Array.isArray(v.value) && v.value.some(isPlaceholder);
  };
  let found = false;
  const visit = (e: unknown): void => {
    if (found || !e || typeof e !== 'object') return;
    const b = e as { type?: string; operator?: string; left?: unknown; right?: unknown };
    if (b.type === 'binary_expr' && (b.operator === '=' || b.operator === 'IN') && (isPlaceholder(b.left) || isPlaceholder(b.right))) {
      found = true;
      return;
    }
    for (const v of Object.values(e)) visit(v);
  };
  visit((ast as { where?: unknown }).where);
  return found;
}

/** {@link whereColumnRefs}, recursive over nested read branches. */
function whereColumnRefsOf(ast: AST): Set<string> {
  const refs = new Set<string>();
  const where = (ast as { where?: unknown }).where;
  collectWhereColumnRefs(where, refs);
  // A SELECT that names no stored table of its own reads only through its
  // nested statements, so their WHERE trees scope those reads. A column counts
  // only when EVERY nested branch filters on it: one unscoped branch leaks every
  // tenant's rows. A branch that reads no rows (`(SELECT $1::text AS org) o`)
  // leaks nothing, so it doesn't vote.
  const [first, ...rest] = nestedReadBranches(ast).filter((b) => !readsNothing(b)).map(whereColumnRefsOf);
  for (const ref of first ?? []) if (rest.every((r) => r.has(ref))) refs.add(ref);
  return refs;
}

/**
 * For a SELECT that names no stored table of its own (`SELECT EXISTS(…)`,
 * `SELECT k FROM (… UNION …) x`, `SELECT $1 WHERE EXISTS (…)`), the nested
 * statements that do the reading, in its select list, FROM or WHERE —
 * each UNION/INTERSECT/EXCEPT branch separately. Empty for any other statement:
 * with a stored table of its own, a nested statement scopes only its own read.
 */
function nestedReadBranches(ast: AST): AST[] {
  // `INSERT … SELECT`: the rows come from the source SELECT, so its WHERE
  // scopes what is read (the target is written, not read).
  if (ast.type === 'insert' || ast.type === 'replace') {
    const source = (ast as { values?: unknown }).values;
    return isStatementNode(source) ? unionBranches(source) : [];
  }
  if (ast.type !== 'select') return [];
  const ctes = cteStatements(ast);
  if (readsBaseTable(ast, ctes)) return [];
  const n = ast as { columns?: unknown; from?: unknown; where?: unknown };
  const branches: AST[] = [];
  for (const nested of nestedStatements([n.columns, n.from, n.where])) branches.push(...unionBranches(nested));
  // `WITH c AS (…) SELECT … FROM c`: the rows come from the CTE's statement,
  // so its clauses scope what is read.
  for (const entry of Array.isArray(n.from) ? n.from : []) {
    const cte = ctes.get(relationName(entry)?.toLowerCase() ?? '');
    if (cte) branches.push(...unionBranches(cte));
  }
  return branches;
}

/** True when a statement's FROM names a stored table (not only derived
 *  tables and the statement's own CTEs). */
function readsBaseTable(ast: AST, ctes: ReadonlyMap<string, AST>): boolean {
  const from = (ast as { from?: unknown }).from;
  return Array.isArray(from) && from.some((entry) => {
    const name = relationName(entry);
    return name !== null && !ctes.has(name.toLowerCase());
  });
}

/** A statement's own CTEs: lowercased name → the CTE's statement. */
function cteStatements(ast: AST): Map<string, AST> {
  const out = new Map<string, AST>();
  const ctes = (ast as { with?: unknown }).with;
  for (const cte of Array.isArray(ctes) ? ctes : []) {
    const name = (cte as { name?: { value?: unknown } } | undefined)?.name?.value;
    const body = cteBody(cte);
    if (typeof name === 'string' && body) out.set(name.toLowerCase(), body);
  }
  return out;
}

/** A CTE entry's statement. node-sql-parser puts it at `stmt` (PostgreSQL)
 *  or wraps it as `stmt.ast`; reading only the second dropped every table a
 *  CTE body reads. */
function cteBody(cte: unknown): AST | null {
  const stmt = (cte as { stmt?: unknown } | undefined)?.stmt;
  if (isStatementNode(stmt)) return stmt;
  const inner = (stmt as { ast?: unknown } | undefined)?.ast;
  return isStatementNode(inner) ? inner : null;
}

/** True when a SELECT has no FROM and no nested read: it yields values, not rows. */
function readsNothing(ast: AST): boolean {
  if (ast.type !== 'select') return false;
  const from = (ast as { from?: unknown }).from;
  return !(Array.isArray(from) && from.length > 0) && nestedReadBranches(ast).length === 0;
}

/** A statement and the statements UNION/INTERSECT/EXCEPT chain after it. */
function unionBranches(ast: AST): AST[] {
  const branches: AST[] = [];
  for (let s: AST | undefined = ast; s && branches.length < 64; s = (s as { _next?: AST })._next) branches.push(s);
  return branches;
}

function collectWhereColumnRefs(node: unknown, refs: Set<string>): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectWhereColumnRefs(item, refs);
    return;
  }
  const n = node as Record<string, unknown>;
  if (n.type === 'column_ref') {
    const column = columnRefNameOf(n);
    if (column !== null) refs.add(column.toLowerCase());
    return;
  }
  // A double-quoted identifier on the left of a comparison is a column under
  // PostgreSQL/knex; its node-sql-parser shape is `double_quote_string`.
  if (n.type === 'double_quote_string') {
    const value = n.value;
    if (typeof value === 'string' && value.length > 0) refs.add(value.toLowerCase());
    return;
  }
  // Recurse into binary/boolean/logical expressions and their operands.
  for (const key of ['left', 'right', 'expr', 'args', 'value', 'columns'] as const) {
    const child = n[key];
    if (child !== null && typeof child === 'object') collectWhereColumnRefs(child, refs);
  }
}

// ─── DDL facts ───────────────────────────────────────────────────────────────

/** True when a statement is table DDL (`CREATE TABLE` / `DROP TABLE` / `ALTER TABLE`).
 * @param ast The parsed statement.
 * @returns True when the statement is `CREATE TABLE`, `DROP TABLE`, or `ALTER TABLE`. */
export function isDdlStatement(ast: AST): boolean {
  if (ast.type === 'drop') return (ast as { keyword?: unknown }).keyword === 'table';
  if (ast.type === 'alter') return true;
  if (ast.type === 'create') return (ast as { keyword?: unknown }).keyword === 'table';
  return false;
}

/** The table names a DDL statement names (create target, drop names, alter target + rename).
 * @param ast The parsed statement.
 * @returns The table names the DDL statement names (create target, drop names, alter target + rename). */
export function ddlTableNames(ast: AST): string[] {
  const names = new Set<string>();
  for (const ref of collectRelations(ast)) names.add(ref.name);
  if (ast.type === 'alter') {
    // `ALTER TABLE t RENAME TO newname` — the rename target is a table name.
    const expr = (ast as { expr?: unknown }).expr;
    if (Array.isArray(expr)) {
      for (const op of expr) {
        if (op && typeof op === 'object' && (op as { action?: unknown }).action === 'rename') {
          const target = (op as { table?: unknown }).table;
          if (typeof target === 'string' && target.length > 0) names.add(target);
        }
      }
    }
  }
  return Array.from(names);
}

/**
 * One column defined by a `CREATE TABLE` or `ALTER TABLE ... ADD COLUMN`
 * statement, with its constraint flags and data type. Returned by
 * `ddlColumnDefinitions` and read by the schema migration checks.
 */
export interface DdlColumn {
  readonly table: string;
  readonly column: string;
  readonly primaryKey: boolean;
  readonly notNull: boolean;
  readonly unique: boolean;
  readonly dataType: string | null;
}

/**
 * One foreign-key constraint from DDL: the local table and columns and the
 * table and columns they reference. Returned by `ddlForeignKeys`.
 */
export interface DdlForeignKey {
  readonly table: string;
  readonly columns: string[];
  readonly referencesTable: string;
  readonly referencesColumns: string[];
}

/** One ordered migration op (`CREATE` / `DROP` / `RENAME`) for a table. */
export interface DdlMigrationOp {
  readonly op: 'CREATE' | 'DROP' | 'RENAME';
  readonly table: string;
  readonly newTable?: string;
  /** For a CREATE, the schema qualifying the new table (`app` in `app.users`). */
  readonly schema?: string;
  /** The relation is a view: readable, its rows come from its defining query. */
  readonly view?: true;
}

/** A `CREATE [OR REPLACE] [TEMP|MATERIALIZED …] VIEW [IF NOT EXISTS] …` or
 *  `DROP [MATERIALIZED] VIEW [IF EXISTS] …` statement: its verb and the rest. */
const VIEW_DDL = /^(create|drop)\s+(?:or\s+replace\s+)?(?:(?:temp|temporary|materialized|recursive)\s+)*view\s+(?:if\s+(?:not\s+)?exists\s+)?([\s\S]+)$/i;

/** A possibly qualified, possibly quoted relation name at the start of a text. */
const RELATION_NAME = /^\s*((?:(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)\.)*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*))/;

/**
 * The views a migration creates and drops, in statement order. A view is a
 * relation code reads like a table, so the catalog must know it; the table
 * readers skip it on purpose (it declares no stored table, and its defining
 * query is not a write), so it is read here from the statement text.
 *
 * @param sql The migration's SQL text.
 * @returns One CREATE op per created view and one DROP op per dropped view, each marked `view`.
 */
export function ddlViewOps(sql: string): DdlMigrationOp[] {
  const ops: DdlMigrationOp[] = [];
  for (const part of splitSqlStatements(stripComments(sql))) {
    const m = VIEW_DDL.exec(part.trim());
    if (!m) continue;
    const create = m[1].toLowerCase() === 'create';
    for (const raw of create ? [m[2]] : m[2].split(',')) {
      const name = RELATION_NAME.exec(raw)?.[1];
      if (!name) continue;
      const parts = name.split('.');
      ops.push({ op: create ? 'CREATE' : 'DROP', table: parts[parts.length - 1], view: true });
    }
  }
  return ops;
}

interface ColumnDefinitionLike {
  readonly action?: unknown;
  readonly column?: unknown;
  readonly definition?: unknown;
  readonly resource?: unknown;
  readonly primary_key?: unknown;
  readonly unique?: unknown;
  readonly nullable?: unknown;
  readonly reference_definition?: unknown;
  readonly create_definitions?: unknown;
  readonly constraint_type?: unknown;
}

interface DefinitionLike {
  readonly dataType?: unknown;
  readonly constraint_type?: unknown;
  readonly definition?: unknown;
}

/** True when a constraint-flag field (`primary_key`, `unique`) is present and on. */
function flagIsSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

/** The `not null` flag of a column definition — `nullable: { type: 'not null' }`
 *  (or, on some dialects, a bare string). */
function isNotNull(def: ColumnDefinitionLike): boolean {
  const nullable = def.nullable;
  if (nullable === null || nullable === undefined) return false;
  if (typeof nullable === 'string') return nullable.toLowerCase() === 'not null';
  if (typeof nullable === 'object') {
    const t = (nullable as { type?: unknown }).type;
    return typeof t === 'string' && t.toLowerCase() === 'not null';
  }
  return false;
}

/**
 * Extract every column defined by a `CREATE TABLE` (or `ALTER TABLE … ADD
 * COLUMN`) statement — the AST replacement for site #9's
 * `extractDdlTableColumns` + `leadingColumnName` + `splitColumnDefs`, which
 * hand-rolled paren-depth and quote tracking. The column name and its
 * constraints (primary-key / not-null / unique) come straight off the
 * definition nodes.
 * @param ast The parsed `CREATE TABLE` or `ALTER TABLE … ADD COLUMN` statement.
 * @returns Each column with its primary-key / not-null / unique flags and data type.
 */
export function ddlColumnDefinitions(ast: AST): DdlColumn[] {
  const result: DdlColumn[] = [];
  const tables = ddlTableNames(ast);
  const table = tables[0] ?? '';

  const emit = (d: ColumnDefinitionLike): void => {
    const column = columnNameOf(d);
    if (column === null) return;
    const definition = d.definition as DefinitionLike | undefined;
    result.push({
      table,
      column,
      primaryKey: flagIsSet(d.primary_key),
      notNull: isNotNull(d),
      unique: flagIsSet(d.unique),
      dataType: typeof definition?.dataType === 'string' ? definition.dataType : null,
    });
  };

  if (ast.type === 'create') {
    const defs = (ast as { create_definitions?: unknown }).create_definitions;
    if (Array.isArray(defs)) {
      for (const def of defs) emit(def as ColumnDefinitionLike);
    }
  } else if (ast.type === 'alter') {
    const expr = (ast as { expr?: unknown }).expr;
    if (Array.isArray(expr)) {
      for (const op of expr) {
        const d = op as ColumnDefinitionLike;
        if (d.action !== 'add') continue;
        emit(d);
      }
    }
  }
  return result;
}

function columnNameOf(def: unknown): string | null {
  if (def === null || typeof def !== 'object') return null;
  return columnRefNameOf((def as ColumnDefinitionLike).column);
}

/**
 * The column name of a `column_ref` node, in either of node-sql-parser's
 * shapes: a plain string (`{ column: 'a' }` — SQLite, MySQL) or a wrapped
 * expression (`{ column: { expr: { type: 'default', value: 'a' } } }` —
 * PostgreSQL). Every column-name read goes through here, so no extractor sees
 * only one dialect's shape.
 */
function columnRefNameOf(node: unknown): string | null {
  if (node === null || typeof node !== 'object') return null;
  const column = (node as { column?: unknown }).column;
  if (typeof column === 'string') return column.length > 0 ? column : null;
  return sqlIdentifierName((column as { expr?: unknown } | null)?.expr);
}

/** The referenced table name of a `reference_definition`. */
function referenceTableOf(ref: unknown): string {
  if (ref === null || typeof ref !== 'object') return '';
  const table = (ref as { table?: unknown }).table;
  const entry = Array.isArray(table) ? table[0] : table;
  const name = (entry as { table?: unknown })?.table;
  return typeof name === 'string' ? name : '';
}

/** The referenced column names of a `reference_definition`. */
function referenceColumnsOf(ref: unknown): string[] {
  if (ref === null || typeof ref !== 'object') return [];
  const definition = (ref as { definition?: unknown }).definition;
  if (!Array.isArray(definition)) return [];
  const names: string[] = [];
  for (const rc of definition) {
    const name = columnRefNameOf(rc);
    // The stand-in normalizeImplicitReferences wrote: the referenced table's
    // primary key, whose column the statement does not name.
    if (name !== null && name !== IMPLICIT_REFERENCE_COLUMN) names.push(name);
  }
  return names;
}

/** The local column names of a table-level constraint's `definition` list. */
function constraintColumnNames(def: unknown): string[] {
  if (def === null || typeof def !== 'object') return [];
  const definition = (def as { definition?: unknown }).definition;
  if (!Array.isArray(definition)) return [];
  const names: string[] = [];
  for (const c of definition) {
    const name = columnRefNameOf(c);
    if (name !== null) names.push(name);
  }
  return names;
}

/** The normalized (`lower`) `constraint_type` of a constraint definition, or null. */
function constraintTypeOf(def: unknown): string | null {
  if (def === null || typeof def !== 'object') return null;
  const raw = (def as { constraint_type?: unknown }).constraint_type;
  return typeof raw === 'string' && raw.length > 0 ? raw.toLowerCase() : null;
}

/**
 * Extract the foreign-key constraints of a `CREATE TABLE` or `ALTER TABLE … ADD
 * CONSTRAINT … FOREIGN KEY` statement — the AST replacement for site #10's FK
 * regexes. Covers the three DDL spellings: column-level `REFERENCES`, table-level
 * `FOREIGN KEY (…) REFERENCES`, and ALTER `ADD CONSTRAINT … FOREIGN KEY`. The
 * referenced table and columns come straight off the `reference_definition` node.
 * @param ast The parsed `CREATE TABLE` or `ALTER TABLE` statement.
 * @returns The foreign-key constraints, with local columns and the referenced table/columns.
 */
export function ddlForeignKeys(ast: AST): DdlForeignKey[] {
  if (ast.type !== 'create' && ast.type !== 'alter') return [];
  const result: DdlForeignKey[] = [];
  const tables = ddlTableNames(ast);
  const table = tables[0] ?? '';

  const emit = (def: ColumnDefinitionLike): void => {
    const ref = def.reference_definition;
    if (ref === null || typeof ref !== 'object' || ref === undefined) return;
    const localColumn = columnNameOf(def);
    const localColumns = constraintColumnNames(def);
    const columns = localColumn !== null ? [localColumn] : (localColumns.length > 0 ? localColumns : []);
    result.push({
      table,
      columns,
      referencesTable: referenceTableOf(ref),
      referencesColumns: referenceColumnsOf(ref),
    });
  };

  if (ast.type === 'create') {
    const defs = (ast as { create_definitions?: unknown }).create_definitions;
    if (Array.isArray(defs)) {
      for (const def of defs) emit(def as ColumnDefinitionLike);
    }
  } else {
    const expr = (ast as { expr?: unknown }).expr;
    if (Array.isArray(expr)) {
      for (const op of expr) {
        const d = op as ColumnDefinitionLike;
        if (d.action !== 'add') continue;
        // `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY (…) REFERENCES …` carries the
        // constraint on `create_definitions` of the `add` op, not on the op itself.
        const cd = d.create_definitions;
        if (cd !== null && typeof cd === 'object' && cd !== undefined) {
          emit(cd as ColumnDefinitionLike);
        }
      }
    }
  }
  return result;
}

/**
 * The ordered CREATE / DROP / RENAME ops of a table-DDL statement — the AST
 * replacement for site #7's `DDL_RE` (which had to regex the whole
 * create/drop/alter-rename vocabulary as one alternation). The statement kind and
 * its target/rename nodes are read directly.
 * @param ast The parsed table-DDL statement.
 * @returns The ordered CREATE / DROP / RENAME ops.
 */
export function ddlMigrationOps(ast: AST): DdlMigrationOp[] {
  if (ast.type === 'create' && (ast as { keyword?: unknown }).keyword === 'table') {
    const tables = ddlTableNames(ast);
    const schema = collectRelations(ast).find((r) => r.name === tables[0])?.db;
    return [{ op: 'CREATE', table: tables[0] ?? '', ...(schema ? { schema } : {}) }];
  }
  if (ast.type === 'drop' && (ast as { keyword?: unknown }).keyword === 'table') {
    return ddlTableNames(ast).map((t) => ({ op: 'DROP' as const, table: t }));
  }
  if (ast.type === 'alter') {
    const tables = ddlTableNames(ast);
    const target = tables[0] ?? '';
    const expr = (ast as { expr?: unknown }).expr;
    if (Array.isArray(expr)) {
      for (const op of expr) {
        if (op && typeof op === 'object' && (op as { action?: unknown }).action === 'rename') {
          const newTable = (op as { table?: unknown }).table;
          if (typeof newTable === 'string' && newTable.length > 0) {
            return [{ op: 'RENAME', table: target, newTable }];
          }
        }
      }
    }
    return [];
  }
  return [];
}

/**
 * The columns of a table-level or ALTER-added UNIQUE / PRIMARY KEY constraint —
 * the AST replacement for the table-level halves of `extractDdlUniqueColumns` and
 * `extractDdlPrimaryKeyColumns`, which had to hand-roll paren matching to find
 * the column list inside `UNIQUE (…)`. Column-level `UNIQUE` / `PRIMARY KEY` is
 * already carried by {@link ddlColumnDefinitions}.
 * @param ast The parsed `CREATE TABLE` or `ALTER TABLE` statement.
 * @param constraintType `'unique'` or `'primary key'`.
 * @returns The lowercased columns of table-level / ALTER-added constraints of that kind.
 */
export function ddlConstraintColumns(ast: AST, constraintType: 'unique' | 'primary key'): string[] {
  const names: string[] = [];
  const collect = (def: unknown): void => {
    if (def === null || typeof def !== 'object') return;
    if (constraintTypeOf(def) !== constraintType) return;
    for (const name of constraintColumnNames(def)) names.push(name.toLowerCase());
  };

  if (ast.type === 'create') {
    const defs = (ast as { create_definitions?: unknown }).create_definitions;
    if (Array.isArray(defs)) for (const def of defs) collect(def);
  } else if (ast.type === 'alter') {
    const expr = (ast as { expr?: unknown }).expr;
    if (Array.isArray(expr)) {
      for (const op of expr) {
        const d = op as ColumnDefinitionLike;
        if (d.action !== 'add') continue;
        collect(d.create_definitions);
      }
    }
  }
  return names;
}

/**
 * The named UNIQUE constraints a `CREATE TABLE` declares at table level
 * (`CONSTRAINT products_sku_unique UNIQUE (sku)`), so a later `ALTER TABLE …
 * DROP CONSTRAINT products_sku_unique` can be applied to the columns it held.
 *
 * @param ast - One parsed statement.
 * @returns Each named UNIQUE constraint, its name lowercased, with its lowercased columns.
 */
export function ddlNamedUniqueConstraints(ast: AST): Array<{ name: string; columns: string[] }> {
  if (ast.type !== 'create') return [];
  const defs = (ast as { create_definitions?: unknown }).create_definitions;
  if (!Array.isArray(defs)) return [];
  const out: Array<{ name: string; columns: string[] }> = [];
  for (const def of defs) {
    if (constraintTypeOf(def) !== 'unique') continue;
    const name = (def as { constraint?: unknown }).constraint;
    if (typeof name !== 'string' || name.length === 0) continue;
    out.push({ name: name.toLowerCase(), columns: constraintColumnNames(def).map((c) => c.toLowerCase()) });
  }
  return out;
}

/**
 * The constraint names an `ALTER TABLE … DROP CONSTRAINT name` statement drops.
 *
 * @param ast - One parsed statement.
 * @returns The dropped constraint names, lowercased.
 */
export function ddlDroppedConstraintNames(ast: AST): string[] {
  if (ast.type !== 'alter') return [];
  const expr = (ast as { expr?: unknown }).expr;
  if (!Array.isArray(expr)) return [];
  const out: string[] = [];
  for (const op of expr) {
    const o = op as { action?: unknown; resource?: unknown; constraint?: unknown };
    if (o.action === 'drop' && o.resource === 'constraint' && typeof o.constraint === 'string') out.push(o.constraint.toLowerCase());
  }
  return out;
}

/**
 * The columns a statement makes unique on their own: one value, one row. Covers
 * a column-level `UNIQUE` or `PRIMARY KEY`, a table-level or ALTER-added
 * `UNIQUE (col)` / `PRIMARY KEY (col)` naming one column, and `CREATE UNIQUE
 * INDEX … ON t (col)` on one column. A member of a composite key is not unique
 * on its own (`UNIQUE (workspace_id, slug)` scopes slugs per workspace), so it
 * is not returned.
 * @param ast The parsed statement.
 * @returns Each sole-unique column with its table, lowercased.
 */
export function ddlSoleUniqueColumns(ast: AST): Array<{ table: string; column: string }> {
  const out: Array<{ table: string; column: string }> = [];
  const node = ast as { type?: unknown; keyword?: unknown; index_type?: unknown; table?: unknown; index_columns?: unknown };
  if (node.type === 'create' && node.keyword === 'index') {
    if (String(node.index_type ?? '').toLowerCase() !== 'unique' || !Array.isArray(node.index_columns)) return out;
    const table = (Array.isArray(node.table) ? node.table[0] : node.table) as { table?: unknown } | undefined;
    const column = node.index_columns.length === 1 ? columnRefNameOf(node.index_columns[0]) : null;
    if (typeof table?.table === 'string' && column !== null) out.push({ table: table.table.toLowerCase(), column: column.toLowerCase() });
    return out;
  }
  for (const col of ddlColumnDefinitions(ast)) {
    if (col.unique || col.primaryKey) out.push({ table: col.table.toLowerCase(), column: col.column.toLowerCase() });
  }
  const table = (ddlTableNames(ast)[0] ?? '').toLowerCase();
  for (const kind of ['unique', 'primary key'] as const) {
    const defs = constraintDefinitions(ast).filter((d) => constraintTypeOf(d) === kind);
    for (const def of defs) {
      const names = constraintColumnNames(def);
      if (names.length === 1) out.push({ table, column: names[0].toLowerCase() });
    }
  }
  return out;
}

/** The table-level constraint definitions of a `CREATE TABLE`, or those an
 *  `ALTER TABLE … ADD` adds. */
function constraintDefinitions(ast: AST): unknown[] {
  if (ast.type === 'create') {
    const defs = (ast as { create_definitions?: unknown }).create_definitions;
    return Array.isArray(defs) ? defs : [];
  }
  if (ast.type !== 'alter') return [];
  const expr = (ast as { expr?: unknown }).expr;
  if (!Array.isArray(expr)) return [];
  return expr.filter((op) => (op as ColumnDefinitionLike).action === 'add').map((op) => (op as { create_definitions?: unknown }).create_definitions);
}

// ─── Statement kind convenience ──────────────────────────────────────────────

// ─── Routine bodies (database-side reads and writes) ─────────────────────────

/** A dollar-quoted routine body: `CREATE [OR REPLACE] FUNCTION|PROCEDURE … AS
 *  $tag$ … $tag$`, or an anonymous `DO $tag$ … $tag$` block. */
const ROUTINE_BODY = /\b(?:create\s+(?:or\s+replace\s+)?(?:function|procedure)\b[\s\S]*?\bas|\bdo)\s+(\$[A-Za-z_]*\$)([\s\S]*?)\1/gi;

/** Where a DML statement starts inside a procedural statement. */
const DML_START = /\b(?:insert\s+into|update|delete\s+from|select|with|perform)\b/i;

/** Text with each single-quoted literal's contents blanked (same length), so a
 *  keyword search cannot match inside a message string. */
function maskStringLiterals(text: string): string {
  return text.replace(/'(?:[^']|'')*'/g, (lit) => `'${' '.repeat(lit.length - 2)}'`);
}

/** The prefix of `text` before the first `)` that closes a paren it did not open. */
function balancedPrefix(text: string): string {
  let depth = 0;
  const masked = maskStringLiterals(text);
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') depth++;
    else if (masked[i] === ')' && --depth < 0) return text.slice(0, i);
  }
  return text;
}

/**
 * The plain SQL of one procedural statement, or null when it runs none: the
 * text from its first DML keyword, with plpgsql's own forms rewritten to SQL —
 * `PERFORM …` → `SELECT …`, `SELECT a INTO v FROM t` → `SELECT a FROM t`, and a
 * trailing `RETURNING … INTO v` dropped.
 */
function procedureStatementSql(statement: string): string | null {
  const masked = maskStringLiterals(statement);
  const start = masked.search(DML_START);
  if (start === -1) return null;
  let sql = balancedPrefix(statement.slice(start)).trim();
  sql = sql.replace(/^perform\b/i, 'SELECT');
  sql = sql.replace(/\binto\s+(?:strict\s+)?[A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*\s+(?=from\b)/i, '');
  sql = sql.replace(/\breturning\b([\s\S]*?)\binto\s+(?:strict\s+)?[A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*\s*$/i, 'RETURNING$1');
  return sql.length > 0 ? sql : null;
}

/**
 * The tables the database itself reads and writes: the DML inside routine
 * bodies a migration defines (trigger functions, procedures, `DO` blocks). A
 * table written only by a trigger is written; one read only by a procedure is
 * read. Dynamic SQL (`EXECUTE`) is not read, and a statement that does not
 * parse contributes nothing.
 *
 * @param sql The migration's SQL text.
 * @param dialect The SQL dialect to parse the extracted statements as.
 * @returns The relations each routine's DML statements name, with their verb.
 */
export function routineBodyRelations(sql: string, dialect: Dialect): TypedRelation[] {
  return routineBodyPrograms(sql, dialect).flatMap((statements) => collectTypedRelations(statements));
}

/**
 * The parsed DML statements inside each routine body (trigger functions,
 * procedures, `DO` blocks), one program per statement text.
 * @param sql The SQL file's text.
 * @param dialect The SQL dialect to parse the extracted statements as.
 * @returns Each routine statement's parsed program.
 */
function routineBodyPrograms(sql: string, dialect: Dialect): AST[][] {
  const out: AST[][] = [];
  for (const m of stripComments(sql).matchAll(ROUTINE_BODY)) {
    const body = m[2];
    const masked = maskStringLiterals(body);
    let from = 0;
    for (let i = 0; i <= masked.length; i++) {
      if (i < masked.length && masked[i] !== ';') continue;
      const statementSql = procedureStatementSql(body.slice(from, i));
      from = i + 1;
      if (statementSql === null) continue;
      out.push(parseSqlProgramTolerant(statementSql, dialect, false).statements);
    }
  }
  return out;
}

/** The verbs that put rows in a table. */
const ROW_WRITE_TYPES: ReadonlySet<string> = new Set(['insert', 'update', 'delete']);

/**
 * The tables a SQL file writes itself:
 * - every relation a routine body (trigger, procedure, `DO` block) does not
 *   only read;
 * - the target of a top-level INSERT, UPDATE or DELETE (a script loading a
 *   reference table, a migration seeding one);
 * - the new name of a table the file writes and then renames (`ALTER TABLE
 *   cache_temp RENAME TO cache`, the fill-then-swap pattern).
 * A top-level CREATE TABLE is not a write: declaring a table puts no rows in it.
 *
 * @param sql The SQL file's text.
 * @param dialect The SQL dialect to parse it as.
 * @returns The written table names, de-duplicated.
 */
export function sqlFileWrites(sql: string, dialect: Dialect): string[] {
  const topLevel = parseSqlProgramTolerant(sql, dialect).statements;
  const routines = routineBodyPrograms(sql, dialect);
  const writes = new Set<string>();
  for (const r of collectTypedRelations(topLevel)) if (ROW_WRITE_TYPES.has(r.type)) writes.add(r.table);
  for (const statements of routines) {
    for (const r of collectTypedRelations(statements)) if (r.type !== 'select') writes.add(r.table);
  }
  const renames = [topLevel, ...routines].flat().flatMap((stmt) => ddlMigrationOps(stmt))
    .flatMap((op) => (op.op === 'RENAME' && op.newTable ? [{ from: op.table, to: op.newTable }] : []));
  // A rename chain (a → b → c) resolves in any statement order.
  for (let grew = true; grew;) {
    grew = false;
    for (const { from, to } of renames) {
      if (writes.has(from) && !writes.has(to)) {
        writes.add(to);
        grew = true;
      }
    }
  }
  return [...writes];
}
