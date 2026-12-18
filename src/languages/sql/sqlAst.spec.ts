/**
 * Spec 70 R1 — the SQL AST seam. Pins the parse contract (`ok`/`fail`, no regex
 * fallback), the declared input normalization (`?n` → `?`, multi-statement split,
 * transaction-control recognition, template classification), the relation
 * extraction (CTE-alias exclusion), the where facts, the tenant predicate
 * (projection vs predicate), the write/upsert classification, insert columns, and
 * DDL column/FK extraction. Each is an AST walk, not a text scan.
 */

import { describe, it, expect } from 'vitest';
import {
  parseSql,
  parseSqlProgram,
  parseSqlProgramTolerant,
  collectTypedRelations,
  truncateConflictClause,
  normalizePositionalParams,
  normalizeSqliteTextLength,
  normalizeWarehouseColumnTypes,
  normalizeEscapeClause,
  normalizeLimitOffsetPlaceholders,
  normalizeNumberedDollarParams,
  readsABatchOfRows,
  BOUND_LIMIT,
  normalizeVirtualTable,
  stripCollateClauses,
  rewriteMatchOperator,
  splitSqlStatements,
  extractTableNames,
  cteNames,
  whereFacts,
  isWriteStatement,
  isMassWriteStatement,
  isUpsertStatement,
  insertColumns,
  hasTenantPredicate,
  whereColumnRefs,
  isDdlStatement,
  ddlTableNames,
  ddlColumnDefinitions,
  ddlForeignKeys,
  normalizeImplicitReferences,
  normalizeConstraintTiming,
  normalizePlaceholderCasts,
  normalizeInsertTargetAlias,
  routineBodyRelations,
} from './sqlAst.js';

const TENANT = new Set(['org_id', 'organization_id', 'tenant_id', 'workspace_id']);

// The dialect is a required parameter now (there is no default to lean on), so
// every fixture below names sqlite explicitly through these shims rather than
// calling parseSql/parseSqlProgram with a bare string.
function sql(text: string): ReturnType<typeof parseSql> {
  return parseSql(text, 'sqlite');
}
function program(text: string): ReturnType<typeof parseSqlProgram> {
  return parseSqlProgram(text, 'sqlite');
}

import { extractDdlTableColumns, extractDdlForeignKeys, parseMigrationOps } from '../../analyzers/universal/schema/migrations.js';
describe('parseSql — dialect and the parse-or-nothing contract', () => {
  it('parses a select statement', () => {
    const r = sql('SELECT * FROM users WHERE id = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.kind).toBe('select');
  });

  it('fails on an empty string, not silently', () => {
    const r = sql('   ');
    expect(r.ok).toBe(false);
  });

  it('fails on a non-statement fragment with no regex fallback', () => {
    const r = sql('FROM users');
    expect(r.ok).toBe(false);
  });

  it('parses a multi-statement .sql program via parseSqlProgram', () => {
    const r = program('CREATE TABLE a(x int); CREATE TABLE b(y int)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.statements).toHaveLength(2);
  });
});

describe('declared input normalization (Spec 70 R1 step 2)', () => {
  it('rewrites a D1 numbered param to a bare ? before parsing', () => {
    const r = sql('SELECT * FROM users WHERE organization_id = ?1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(true);
  });

  it('rewrites a multi-numbered param list', () => {
    const r = sql('INSERT INTO t (a, b) VALUES (?1, ?2)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(insertColumns(r.ast)).toEqual(['a', 'b']);
  });

  it('does not rewrite a ? inside a string literal', () => {
    expect(normalizePositionalParams("SELECT * FROM t WHERE note = 'a?1b'")).toBe(
      "SELECT * FROM t WHERE note = 'a?1b'",
    );
  });

  it('does not rewrite a ? inside a quoted identifier', () => {
    expect(normalizePositionalParams('SELECT * FROM "t?1"')).toBe('SELECT * FROM "t?1"');
  });

  it('rewrites a length-qualified text(N) to varchar(N) for the sqlite grammar', () => {
    expect(normalizeSqliteTextLength('CREATE TABLE t (name text(256))')).toBe(
      'CREATE TABLE t (name varchar(256))',
    );
    expect(normalizeSqliteTextLength('CREATE TABLE t (name TEXT(2))')).toBe(
      'CREATE TABLE t (name varchar(2))',
    );
  });

  it('leaves a bare text and other length-qualified types untouched', () => {
    expect(normalizeSqliteTextLength('CREATE TABLE t (name text)')).toBe('CREATE TABLE t (name text)');
    expect(normalizeSqliteTextLength('CREATE TABLE t (x varchar(255))')).toBe(
      'CREATE TABLE t (x varchar(255))',
    );
    // `textual` is a whole word on its own, not `text` + a suffix.
    expect(normalizeSqliteTextLength('CREATE TABLE t (x textual)')).toBe('CREATE TABLE t (x textual)');
  });

  it('does not rewrite text( inside a string literal or quoted identifier', () => {
    expect(normalizeSqliteTextLength("SELECT 'text(256)'")).toBe("SELECT 'text(256)'");
    expect(normalizeSqliteTextLength('SELECT "text(256)"')).toBe('SELECT "text(256)"');
  });

  it('parses a text(N) column type under sqlite once normalized', () => {
    const r = sql('CREATE TABLE t (name text(256))');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(ddlColumnDefinitions(r.ast)[0].dataType).toMatch(/varchar/i);
    }
  });

  it('rewrites a lone-backslash string literal to a doubled backslash', () => {
    expect(normalizeEscapeClause("SELECT * FROM t WHERE c LIKE 'a%' ESCAPE '\\'")).toBe(
      "SELECT * FROM t WHERE c LIKE 'a%' ESCAPE '\\\\'",
    );
  });

  it('does not rewrite a backslash inside a longer string or an escaped quote', () => {
    // `'it\\'s'` is a string with an escaped quote, not a lone-backslash string.
    expect(normalizeEscapeClause("SELECT 'it\\'s'")).toBe("SELECT 'it\\'s'");
    // A double-quoted identifier carrying `'\'` is left intact.
    expect(normalizeEscapeClause(`SELECT "a'\\'b"`)).toBe(`SELECT "a'\\'b"`);
  });

  it('parses an ESCAPE \'\\\' clause once normalized', () => {
    const r = sql("SELECT * FROM t WHERE name LIKE 'x%' ESCAPE '\\'");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.kind).toBe('select');
  });

  it('rewrites LIMIT ? and OFFSET ? to concrete literals', () => {
    expect(normalizeLimitOffsetPlaceholders('SELECT * FROM t LIMIT ?')).toBe(`SELECT * FROM t LIMIT ${BOUND_LIMIT}`);
    expect(normalizeLimitOffsetPlaceholders('SELECT * FROM t LIMIT ? OFFSET ?')).toBe(
      `SELECT * FROM t LIMIT ${BOUND_LIMIT} OFFSET 0`,
    );
    expect(normalizeLimitOffsetPlaceholders('SELECT * FROM t OFFSET ?')).toBe('SELECT * FROM t OFFSET 0');
  });

  it('rewrites $n placeholders for a dialect with no numbered form', () => {
    expect(normalizeNumberedDollarParams('SELECT id FROM t WHERE id > $1 LIMIT $2', 'sqlite')).toBe('SELECT id FROM t WHERE id > ? LIMIT ?');
    expect(normalizeNumberedDollarParams('SELECT id FROM t WHERE id > $1', 'postgresql')).toBe('SELECT id FROM t WHERE id > $1');
    expect(normalizeNumberedDollarParams("SELECT '$1' FROM t WHERE a = $1", 'sqlite')).toBe("SELECT '$1' FROM t WHERE a = ?");
    const body = 'CREATE FUNCTION f(int) RETURNS int AS $$ SELECT $1 + 1 $$ LANGUAGE sql';
    expect(normalizeNumberedDollarParams(body, 'sqlite')).toBe(body);
    expect(normalizeNumberedDollarParams('DO $fn$ BEGIN PERFORM $1; END $fn$', 'mysql')).toBe('DO $fn$ BEGIN PERFORM $1; END $fn$');
  });

  it('parses a PostgreSQL page query when no dialect is detected', () => {
    const r = parseSql('SELECT id FROM t WHERE id > $1 ORDER BY id LIMIT $2', 'sqlite');
    expect(r.ok && readsABatchOfRows(r.ast)).toBe(true);
  });

  it('reads a bound LIMIT as a batch and LIMIT 1 as a single row', () => {
    const batch = (sql: string) => { const r = parseSql(sql, 'sqlite'); return r.ok && readsABatchOfRows(r.ast); };
    expect(batch('SELECT id FROM t WHERE id > ? ORDER BY id LIMIT ?')).toBe(true);
    expect(batch('SELECT id FROM t ORDER BY id LIMIT 200, 100')).toBe(true);
    expect(batch('SELECT id FROM t WHERE name = ? LIMIT 1')).toBe(false);
    expect(batch('SELECT id FROM t')).toBe(false);
  });

  it('does not rewrite a bare ? outside a LIMIT/OFFSET clause', () => {
    expect(normalizeLimitOffsetPlaceholders('SELECT * FROM t WHERE id = ?')).toBe(
      'SELECT * FROM t WHERE id = ?',
    );
  });

  it('parses a LIMIT ? OFFSET ? query once normalized', () => {
    const r = sql('SELECT * FROM t LIMIT ? OFFSET ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(whereFacts(r.ast)).toHaveProperty('hasLimit', true);
  });

  it('rewrites CREATE VIRTUAL TABLE … USING fts5(…) to a CREATE TABLE the grammar parses', () => {
    const r = sql(
      "CREATE VIRTUAL TABLE strategies_fts USING fts5(strategy_id UNINDEXED, hero_slug UNINDEXED, body, grounding_quote, tokenize = 'porter unicode61')",
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(extractTableNames(r.ast)).toEqual(['strategies_fts']);
      expect(ddlColumnDefinitions(r.ast).map((c) => c.column)).toEqual([
        'strategy_id',
        'hero_slug',
        'body',
        'grounding_quote',
      ]);
    }
  });

  it('leaves a CREATE VIRTUAL TABLE with no bare columns untouched', () => {
    // An FTS5 declaration that pulls columns from an external table (no bare
    // column names) is not rewritten — the honest parse failure, not a fabricated
    // empty table.
    expect(normalizeVirtualTable("CREATE VIRTUAL TABLE t USING fts5(content = 'x')")).toBe(
      "CREATE VIRTUAL TABLE t USING fts5(content = 'x')",
    );
  });

  it('normalizes a text(N) column after a comment with an apostrophe (comment-quote bug)', () => {
    // A `don't` in the header block comment must not open a quote that disables
    // the text(N) → varchar(N) rewrite for the CREATE TABLE that follows.
    const r = sql("/* we don't do this manually */\nCREATE TABLE t (`c` text(3) DEFAULT 'x')");
    expect(r.ok).toBe(true);
    if (r.ok) expect(ddlColumnDefinitions(r.ast)).toHaveLength(1);
  });

  it('recognizes PRAGMA / DROP INDEX / DROP VIEW / DROP TRIGGER / CREATE VIEW / CREATE TRIGGER as no-fact SQL in the DDL path', () => {
    for (const stmt of [
      'PRAGMA foreign_keys = OFF',
      'PRAGMA foreign_keys=OFF',
      'DROP INDEX IF EXISTS idx_x',
      'DROP INDEX foo',
      'DROP VIEW IF EXISTS v_x',
      'DROP TRIGGER tr_x',
      'CREATE VIEW v AS SELECT 1 AS a UNION ALL SELECT 2 AS a',
      'CREATE TRIGGER tr AFTER INSERT ON t FOR EACH ROW BEGIN UPDATE s SET c = c + 1; END',
    ]) {
      const program = parseSqlProgramTolerant(stmt, 'sqlite');
      expect(program.failures).toEqual([]);
      expect(program.statements).toHaveLength(1);
      expect(extractTableNames(program.statements[0])).toEqual([]);
      expect(isWriteStatement(program.statements[0])).toBe(false);
    }
  });

  it('does NOT recognize PRAGMA / DROP INDEX / DROP TRIGGER as no-fact on the per-call-site path', () => {
    for (const stmt of [
      'PRAGMA table_info(x)',
      'PRAGMA foreign_keys=OFF',
      'DROP INDEX foo',
      'DROP TRIGGER tr_x',
    ]) {
      expect(sql(stmt).ok).toBe(false);
    }
  });

  it('still parses DROP TABLE (it names a stored table) rather than recognizing it away', () => {
    const r = sql('DROP TABLE IF EXISTS foo');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['foo']);
  });

  it('fails cleanly on a literal with only a statement separator, not a crash', () => {
    // A `.raw(';')` site: the semicolon is a separator, so nothing survives to
    // parse. `splitSqlStatements` returns [] and the seam must report a failure,
    // not pass `statements[0]` (undefined) into the parser.
    const r = sql(';');
    expect(r.ok).toBe(false);
  });

  it('parses a multi-statement string at the seam, one AST per statement', () => {
    const r = sql('DROP TABLE a; DROP TABLE b');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.statements).toHaveLength(2);
      expect(ddlTableNames(r.ast)).toEqual(['a']);
    }
  });

  it('keeps a multi-statement string a failure if any statement fails', () => {
    const r = sql('SELECT 1; BOGUS 2');
    expect(r.ok).toBe(false);
  });

  it('recognizes standalone transaction control as SQL with no facts', () => {
    for (const stmt of ['BEGIN TRANSACTION;', 'COMMIT;', 'ROLLBACK', 'BEGIN', 'END']) {
      const r = sql(stmt);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(extractTableNames(r.ast)).toEqual([]);
        expect(isWriteStatement(r.ast)).toBe(false);
        expect(hasTenantPredicate(r.ast, TENANT)).toBe(false);
      }
    }
  });

  it('truncates ON CONFLICT … DO UPDATE and flags it, parsing the prefix (Spec 70 disposition)', () => {
    const r = sql('INSERT INTO t (a) VALUES (1) ON CONFLICT(a) DO UPDATE SET a = 2');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.kind).toBe('insert');
      expect(r.conflictClauseTruncated).toBe(true);
      // The prefix answers the write facts even though the clause is dropped.
      expect(isWriteStatement(r.ast)).toBe(true);
      expect(extractTableNames(r.ast)).toEqual(['t']);
      expect(insertColumns(r.ast)).toEqual(['a']);
    }
  });

  it('does not truncate when ON CONFLICT is absent', () => {
    const r = sql('INSERT INTO t (a) VALUES (1)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.conflictClauseTruncated).toBeUndefined();
  });

  it('does not truncate ON CONFLICT inside a string literal', () => {
    const r = sql("INSERT INTO t (a) VALUES ('ON CONFLICT(x)')");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.conflictClauseTruncated).toBeUndefined();
  });

  // This test once asserted that a `::` cast fails under PostgreSQL; the cast
  // parses — the failure was the `?` placeholder beside it, which PostgreSQL's
  // grammar rejects and which is now rendered for the dialect. Normalization
  // must still not over-accept: a construct the grammar lacks stays a failure.
  it('parses a Postgres cast beside a ? placeholder (the placeholder was the failure)', () => {
    expect(parseSql('UPDATE t SET c = x::integer WHERE id = ?', 'postgresql').ok).toBe(true);
  });

  it('still fails on Postgres syntax the grammar lacks (FETCH … WITH TIES)', () => {
    expect(parseSql('SELECT x FROM t WHERE id = ? FETCH FIRST 3 ROWS WITH TIES', 'postgresql').ok).toBe(false);
  });

  it('classifies a templated .sql migration as not-SQL, not unparseable', () => {
    const r = program('CREATE TABLE individual_samples_{{VERSION}} (v TEXT);');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('templated migration');
  });

  it('does not classify a {{…}} in a comment as a template', () => {
    // A comment naming a placeholder is prose; the SQL itself is parseable.
    const r = program('CREATE TABLE t (v TEXT); -- target is t_{{VERSION}}');
    expect(r.ok).toBe(true);
  });
});

describe('splitSqlStatements', () => {
  it('splits on top-level semicolons only', () => {
    expect(splitSqlStatements("SELECT 'a;b' FROM t; DELETE FROM u")).toEqual([
      "SELECT 'a;b' FROM t",
      'DELETE FROM u',
    ]);
  });

  it('drops empty fragments from a trailing semicolon', () => {
    expect(splitSqlStatements('SELECT 1;')).toEqual(['SELECT 1']);
  });

  it('returns one part when there is no semicolon', () => {
    expect(splitSqlStatements('SELECT 1')).toEqual(['SELECT 1']);
  });

  it('an apostrophe in a line comment does not swallow later semicolons', () => {
    expect(splitSqlStatements("-- don't do this\nALTER TABLE x RENAME TO y; CREATE TABLE z (id int);")).toEqual([
      'ALTER TABLE x RENAME TO y',
      'CREATE TABLE z (id int)',
    ]);
  });

  it('a semicolon inside a block comment is not a statement boundary', () => {
    expect(splitSqlStatements('/* drop it; keep it */ DROP TABLE a; DROP TABLE b;')).toEqual([
      'DROP TABLE a',
      'DROP TABLE b',
    ]);
  });

  it('keeps a CREATE TRIGGER body (its internal ;) as one statement', () => {
    expect(
      splitSqlStatements(
        'CREATE TRIGGER tr AFTER INSERT ON t FOR EACH ROW BEGIN UPDATE s SET c = c + 1 WHERE id = NEW.id; END; CREATE TABLE z (id int);',
      ),
    ).toEqual([
      'CREATE TRIGGER tr AFTER INSERT ON t FOR EACH ROW BEGIN UPDATE s SET c = c + 1 WHERE id = NEW.id; END',
      'CREATE TABLE z (id int)',
    ]);
  });

  it('keeps a multi-statement trigger body with a nested CASE … END intact', () => {
    expect(
      splitSqlStatements(
        'CREATE TRIGGER tr AFTER INSERT ON t FOR EACH ROW BEGIN UPDATE s SET a = CASE WHEN x THEN 1 ELSE 0 END WHERE id = NEW.id; UPDATE s SET b = 2; END; SELECT 1;',
      ),
    ).toEqual([
      'CREATE TRIGGER tr AFTER INSERT ON t FOR EACH ROW BEGIN UPDATE s SET a = CASE WHEN x THEN 1 ELSE 0 END WHERE id = NEW.id; UPDATE s SET b = 2; END',
      'SELECT 1',
    ]);
  });

  it('does not treat a transaction BEGIN; as a trigger body', () => {
    expect(splitSqlStatements('BEGIN; INSERT INTO t (a) VALUES (1); COMMIT;')).toEqual([
      'BEGIN',
      'INSERT INTO t (a) VALUES (1)',
      'COMMIT',
    ]);
  });
});

describe('extractTableNames — CTE aliases are not tables (site #1 defect)', () => {
  it('counts the stored table, not the CTE alias', () => {
    const r = sql('WITH recent AS (SELECT * FROM orders) SELECT * FROM recent');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(cteNames(r.ast)).toEqual(new Set(['recent']));
      expect(extractTableNames(r.ast)).toEqual(['orders']);
    }
  });

  it('a CTE name shadowing a stored table resolves to the CTE', () => {
    const r = sql('WITH users AS (SELECT 1) SELECT * FROM users');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual([]);
  });

  it('collects JOIN relations', () => {
    const r = sql('SELECT * FROM a JOIN b ON a.id = b.a_id');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast).sort()).toEqual(['a', 'b']);
  });

  it('collects INSERT targets', () => {
    const r = sql('INSERT INTO users (id, name) VALUES (1, \'x\')');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['users']);
  });

  it('collects DELETE and UPDATE targets', () => {
    const d = sql('DELETE FROM users WHERE id = ?');
    const u = sql('UPDATE users SET x = 1 WHERE id = ?');
    expect(d.ok && u.ok).toBe(true);
    if (d.ok) expect(extractTableNames(d.ast)).toEqual(['users']);
    if (u.ok) expect(extractTableNames(u.ast)).toEqual(['users']);
  });

  it('collects DROP and ALTER (incl. rename target) names', () => {
    const drop = sql('DROP TABLE users');
    const alter = sql('ALTER TABLE users RENAME TO people');
    expect(drop.ok && alter.ok).toBe(true);
    if (drop.ok) expect(ddlTableNames(drop.ast)).toEqual(['users']);
    if (alter.ok) expect(ddlTableNames(alter.ast).sort()).toEqual(['people', 'users']);
  });
});

describe('extractTableNames — UNION branches and expression subqueries (card extract-table-names-misses-union-branches-and-where-subqueries)', () => {
  it('UNION branch tables: returns the tables of every compound-select branch', () => {
    const r = sql('SELECT 1 FROM users WHERE nickname = ? UNION ALL SELECT 1 FROM anon_sessions WHERE nickname = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['users', 'anon_sessions']);
  });

  it('WHERE subquery tables: returns the outer and the subquery table', () => {
    const r = sql('SELECT 1 FROM a WHERE x IN (SELECT y FROM b)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['a', 'b']);
  });

  it('reaches scalar-column, JOIN-ON, EXISTS, and DML WHERE subqueries, INSERT … SELECT sources, and 3-branch UNIONs', () => {
    const cases: Array<[string, string[]]> = [
      ['SELECT (SELECT count(*) FROM c) AS n FROM a JOIN d ON d.id IN (SELECT id FROM e)', ['a', 'd', 'c', 'e']],
      ['SELECT * FROM a WHERE EXISTS (SELECT 1 FROM p)', ['a', 'p']],
      ['UPDATE a SET x = 1 WHERE id IN (SELECT id FROM b)', ['a', 'b']],
      ['DELETE FROM a WHERE id IN (SELECT id FROM b)', ['a', 'b']],
      ['INSERT INTO a (x) SELECT y FROM b', ['a', 'b']],
      ['SELECT 1 FROM a UNION SELECT 1 FROM b UNION SELECT 1 FROM c', ['a', 'b', 'c']],
    ];
    for (const [text, expected] of cases) {
      const r = sql(text);
      expect(r.ok, text).toBe(true);
      if (r.ok) expect(extractTableNames(r.ast), text).toEqual(expected);
    }
  });

  it('still excludes CTE aliases, including one read from a subquery', () => {
    const r = sql('WITH t AS (SELECT * FROM o) SELECT * FROM a WHERE id IN (SELECT id FROM t)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['o', 'a']);
  });

  it('agrees with the schema producer (collectTypedRelations) on the table set', () => {
    for (const text of [
      'SELECT 1 FROM users WHERE nickname = ? UNION ALL SELECT 1 FROM anon_sessions WHERE nickname = ?',
      'SELECT 1 FROM a WHERE x IN (SELECT y FROM b)',
      'SELECT (SELECT count(*) FROM c) AS n FROM a JOIN d ON d.id IN (SELECT id FROM e)',
      'UPDATE a SET x = 1 WHERE id IN (SELECT id FROM b)',
    ]) {
      const r = sql(text);
      expect(r.ok, text).toBe(true);
      if (!r.ok) continue;
      const typed = [...new Set(collectTypedRelations([r.ast]).map((t) => t.table))].sort();
      expect([...extractTableNames(r.ast)].sort(), text).toEqual(typed);
    }
  });

  it('leaves DDL table names alone: CREATE TABLE … AS SELECT names only its target', () => {
    const r = sql('CREATE TABLE t AS SELECT * FROM src');
    if (r.ok) expect(ddlTableNames(r.ast)).toEqual(['t']);
  });
});

describe('whereFacts — filter presence and tautology (site #2)', () => {
  it('reads a real predicate as a filter', () => {
    const r = sql('SELECT * FROM users WHERE id = ?');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(whereFacts(r.ast)).toEqual({
        hasWhere: true, hasHaving: false, hasLimit: false, whereIsTautology: false,
      });
    }
  });

  it('reads WHERE 1=1 as a tautology (no filter)', () => {
    const r = sql('SELECT * FROM users WHERE 1=1');
    expect(r.ok).toBe(true);
    if (r.ok) expect(whereFacts(r.ast).whereIsTautology).toBe(true);
  });

  it('reads WHERE TRUE as a tautology', () => {
    const r = sql('SELECT * FROM users WHERE TRUE');
    expect(r.ok).toBe(true);
    if (r.ok) expect(whereFacts(r.ast).whereIsTautology).toBe(true);
  });

  it('does not read WHERE 1=1 AND active=? as a tautology', () => {
    const r = sql('SELECT * FROM users WHERE 1=1 AND active = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(whereFacts(r.ast).whereIsTautology).toBe(false);
  });

  it('reads HAVING and LIMIT as filters', () => {
    const h = sql('SELECT a FROM t GROUP BY a HAVING count(*) > 1');
    const l = sql('SELECT * FROM t LIMIT 10');
    expect(h.ok && l.ok).toBe(true);
    if (h.ok) expect(whereFacts(h.ast).hasHaving).toBe(true);
    if (l.ok) expect(whereFacts(l.ast).hasLimit).toBe(true);
  });
});

describe('PostgreSQL CTEs and value-only branches: what a read is scoped by', () => {
  const pg = (text: string) => parseSql(text, 'postgresql');
  const limited = (text: string): boolean => {
    const r = pg(text);
    if (!r.ok) throw new Error(`unparsed: ${text}`);
    const f = whereFacts(r.ast);
    return (f.hasWhere && !f.whereIsTautology) || f.hasHaving || f.hasLimit;
  };

  it('a table read only in a CTE body is collected (PostgreSQL puts the body at `stmt`)', () => {
    const r = pg('WITH inv AS (SELECT c.a FROM app.orders c WHERE c.t = $1) SELECT count(*) FROM inv');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['orders']);
  });

  it('a SELECT over a filtered CTE is filtered; over an unfiltered one, not', () => {
    expect(limited('WITH inv AS (SELECT a FROM orders WHERE t = $1) SELECT count(*), count(*) FILTER (WHERE a IS NULL) FROM inv')).toBe(true);
    expect(limited('WITH inv AS (SELECT a FROM orders) SELECT count(*) FROM inv')).toBe(false);
    expect(limited('WITH inv AS (SELECT a FROM orders WHERE t = $1) SELECT inv.a FROM inv JOIN items i ON i.a = inv.a')).toBe(false);
  });

  it('a value-only branch does not stop a filtered subquery from scoping the tenant', () => {
    const r = pg('SELECT EXISTS (SELECT 1 FROM projects p WHERE p.org_id = o.org_id) FROM (SELECT $1::text AS org_id) o');
    expect(r.ok).toBe(true);
    if (r.ok) expect(whereColumnRefs(r.ast).has('org_id')).toBe(true);
    const leak = pg('SELECT EXISTS (SELECT 1 FROM projects p) FROM (SELECT $1::text AS org_id) o');
    if (leak.ok) expect(whereColumnRefs(leak.ast).has('org_id')).toBe(false);
  });

  it('a derived table of bound values reads no rows; the filtered subquery beside it scopes the read', () => {
    expect(limited('SELECT EXISTS (SELECT 1 FROM jobs q WHERE q.tenant_id = o.tenant_id) FROM (SELECT $1::text AS tenant_id) o')).toBe(true);
    expect(limited('SELECT EXISTS (SELECT 1 FROM jobs) FROM (SELECT $1::text AS tenant_id) o')).toBe(false);
    expect(limited('SELECT a FROM (SELECT a FROM orders) s')).toBe(false);
  });
});

describe('hasTenantPredicate — projection is not a filter (site #5 defect)', () => {
  it('a projected tenant column is not a filter', () => {
    const r = sql('SELECT org_id FROM users');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(false);
  });

  it('an INSERT column list is not a filter', () => {
    const r = sql('INSERT INTO users (org_id) VALUES (1)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(false);
  });

  it('a WHERE comparison on a tenant column is a filter', () => {
    const r = sql('SELECT * FROM users WHERE org_id = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(true);
  });

  it('a WHERE IN on a tenant column is a filter', () => {
    const r = sql('SELECT * FROM users WHERE org_id IN (?, ?)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(true);
  });

  it('a quoted-identifier comparison (knex/Postgres form) is a filter', () => {
    const r = sql('SELECT * FROM users WHERE "org_id" = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(true);
  });

  it('a non-tenant predicate is not a filter', () => {
    const r = sql('SELECT * FROM users WHERE name = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(hasTenantPredicate(r.ast, TENANT)).toBe(false);
  });

  it('collects only predicate operands, not projections', () => {
    const r = sql('SELECT org_id, name FROM users WHERE name = ?');
    expect(r.ok).toBe(true);
    if (r.ok) expect(whereColumnRefs(r.ast)).toEqual(new Set(['name']));
  });
});

describe('write / upsert classification (sites #3, #6)', () => {
  it('classifies write statements', () => {
    for (const sql of ['INSERT INTO t (x) VALUES (1)', 'DELETE FROM t', 'UPDATE t SET x = 1', 'REPLACE INTO t (x) VALUES (1)']) {
      const r = parseSql(sql);
      expect(r.ok).toBe(true);
      if (r.ok) expect(isWriteStatement(r.ast)).toBe(true);
    }
  });

  it('does not classify SELECT as a write', () => {
    const r = sql('SELECT * FROM t');
    expect(r.ok).toBe(true);
    if (r.ok) expect(isWriteStatement(r.ast)).toBe(false);
  });

  it('only UPDATE is a mass write', () => {
    const u = sql('UPDATE t SET x = 1');
    const d = sql('DELETE FROM t');
    expect(u.ok && d.ok).toBe(true);
    if (u.ok) expect(isMassWriteStatement(u.ast)).toBe(true);
    if (d.ok) expect(isMassWriteStatement(d.ast)).toBe(false);
  });

  it('recognises upsert forms', () => {
    const repl = sql('REPLACE INTO t (x) VALUES (1)');
    const conflict = sql('INSERT OR IGNORE INTO t (x) VALUES (1)');
    expect(repl.ok && conflict.ok).toBe(true);
    if (repl.ok) expect(isUpsertStatement(repl.ast)).toBe(true);
    if (conflict.ok) expect(isUpsertStatement(conflict.ast)).toBe(true);
  });

  it('extracts insert columns', () => {
    const r = sql('INSERT INTO t (id, name) VALUES (1, \'x\')');
    expect(r.ok).toBe(true);
    if (r.ok) expect(insertColumns(r.ast)).toEqual(['id', 'name']);
  });
});

describe('DDL facts (sites #7–#10)', () => {
  it('recognises table DDL', () => {
    for (const sql of ['CREATE TABLE t (id int)', 'DROP TABLE t', 'ALTER TABLE t RENAME TO x']) {
      const r = parseSql(sql);
      expect(r.ok).toBe(true);
      if (r.ok) expect(isDdlStatement(r.ast)).toBe(true);
    }
  });

  it('does not recognise non-table CREATE as table DDL', () => {
    const r = sql('CREATE INDEX idx ON t (id)');
    expect(r.ok).toBe(true);
    if (r.ok) expect(isDdlStatement(r.ast)).toBe(false);
  });

  it('extracts create-table columns without paren/quote tracking', () => {
    const r = sql('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, org_id TEXT)');
    expect(r.ok).toBe(true);
    if (r.ok) {
      const cols = ddlColumnDefinitions(r.ast);
      expect(cols.map(c => c.column)).toEqual(['id', 'name', 'org_id']);
      expect(cols[0].primaryKey).toBe(true);
      expect(cols[0].dataType).toBe('INTEGER');
    }
  });

  it('extracts ALTER ADD COLUMN', () => {
    const r = sql('ALTER TABLE t ADD COLUMN c TEXT');
    expect(r.ok).toBe(true);
    if (r.ok) {
      const cols = ddlColumnDefinitions(r.ast);
      expect(cols.map(c => c.column)).toEqual(['c']);
    }
  });

  it('extracts foreign-key constraints', () => {
    const r = sql('CREATE TABLE t (id int, org_id TEXT REFERENCES orgs(id))');
    expect(r.ok).toBe(true);
    if (r.ok) {
      const fks = ddlForeignKeys(r.ast);
      expect(fks).toHaveLength(1);
      expect(fks[0].columns).toEqual(['org_id']);
      expect(fks[0].referencesTable).toBe('orgs');
      expect(fks[0].referencesColumns).toEqual(['id']);
    }
  });
});

describe('ON CONFLICT truncation (Spec 70 disposition)', () => {
  it('cuts at a top-level ON CONFLICT and keeps the prefix', () => {
    const { text, truncated } = truncateConflictClause(
      'INSERT INTO t (a) VALUES (1) ON CONFLICT(a) DO UPDATE SET a = 2',
    );
    expect(truncated).toBe(true);
    expect(text).toBe('INSERT INTO t (a) VALUES (1)');
  });

  it('returns the input unchanged when there is no conflict clause', () => {
    const { text, truncated } = truncateConflictClause('INSERT INTO t (a) VALUES (1)');
    expect(truncated).toBe(false);
    expect(text).toBe('INSERT INTO t (a) VALUES (1)');
  });

  it('does not cut ON CONFLICT inside a string literal', () => {
    const { truncated } = truncateConflictClause("INSERT INTO t (a) VALUES ('ON CONFLICT(x)')");
    expect(truncated).toBe(false);
  });

  it('does not cut ON CONFLICT inside a comment', () => {
    const { truncated } = truncateConflictClause(
      'INSERT INTO t (a) VALUES (1) -- ON CONFLICT(a) DO UPDATE',
    );
    expect(truncated).toBe(false);
  });

  it('does not cut ON CONFLICT inside a parenthesized subexpression', () => {
    const { truncated } = truncateConflictClause(
      'INSERT INTO t (a) VALUES ((SELECT 1 FROM x WHERE y = (ON CONFLICT(x))))',
    );
    expect(truncated).toBe(false);
  });

  it('flags the relation of a truncated statement through the tolerant program path', () => {
    const program = parseSqlProgramTolerant(
      'CREATE TABLE a (x int); INSERT INTO t (a) VALUES (1) ON CONFLICT(a) DO UPDATE SET a = 2;',
      'sqlite',
    );
    expect(program.failures).toEqual([]);
    const rels = collectTypedRelations(program.statements, new Set(program.truncatedConflictIndices));
    const insert = rels.find((r) => r.type === 'insert');
    expect(insert?.table).toBe('t');
    expect(insert?.conflictClauseTruncated).toBe(true);
    const create = rels.find((r) => r.type === 'create');
    expect(create?.conflictClauseTruncated).toBeUndefined();
  });

  it('reports no truncated indices when nothing was truncated', () => {
    const program = parseSqlProgramTolerant('INSERT INTO t (a) VALUES (1)', 'sqlite');
    expect(program.truncatedConflictIndices).toEqual([]);
  });
});

describe('COLLATE on a non-column operand (card a-collate-clause-on-a-placeholder-does-not-parse-under-sqlite)', () => {
  it('parses `= ? COLLATE NOCASE` under sqlite and reads its table and where facts', () => {
    const r = sql('SELECT 1 AS taken FROM users WHERE nickname = ? COLLATE NOCASE LIMIT 1');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(extractTableNames(r.ast)).toEqual(['users']);
    expect(whereColumnRefs(r.ast)).toEqual(new Set(['nickname']));
    expect(whereFacts(r.ast).hasLimit).toBe(true);
  });

  it('parses COLLATE after a numbered D1 param, a function call and inside a UNION', () => {
    for (const text of [
      'SELECT 1 FROM users WHERE nickname = ?1 COLLATE NOCASE',
      'SELECT 1 FROM users WHERE lower(nickname) = ? COLLATE NOCASE',
      'SELECT 1 FROM users WHERE nickname = ? COLLATE NOCASE UNION ALL SELECT 1 FROM anon_sessions WHERE nickname = ? COLLATE NOCASE',
    ]) {
      const r = sql(text);
      expect(r.ok, text).toBe(true);
    }
  });

  it('a write keeps its target and columns', () => {
    const r = sql('UPDATE users SET nickname = ? WHERE nickname = ? COLLATE NOCASE');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(isWriteStatement(r.ast)).toBe(true);
    expect(extractTableNames(r.ast)).toEqual(['users']);
  });

  it('covers the same gap in postgresql (`$1 COLLATE "C"`)', () => {
    const r = parseSql('SELECT 1 FROM users WHERE name = $1 COLLATE "C"', 'postgresql');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['users']);
  });

  it('a statement failing for another reason keeps its original error, not the retry\'s', () => {
    const withCollate = sql('SELECT 1 FROM users WHERE id = ? COLLATE NOCASE AND FROM');
    const without = sql('SELECT 1 FROM users WHERE id = ? AND FROM');
    expect(withCollate.ok).toBe(false);
    expect(without.ok).toBe(false);
    // The error names the COLLATE the grammar rejected, not the stripped text.
    if (!withCollate.ok) expect(withCollate.reason).toMatch(/"C" found/);
  });

  it('the tolerant program parse recovers the statement too', () => {
    const r = parseSqlProgramTolerant('SELECT 1 FROM users WHERE nickname = ? COLLATE NOCASE;', 'sqlite', false);
    expect(r.failures).toEqual([]);
    expect(r.statements).toHaveLength(1);
  });
});

describe('stripCollateClauses', () => {
  it('removes bare, quoted and schema-qualified collation names', () => {
    expect(stripCollateClauses('a = ? COLLATE NOCASE')).toBe('a = ?  ');
    expect(stripCollateClauses('a = $1 COLLATE "C" AND b = 1')).toBe('a = $1   AND b = 1');
    expect(stripCollateClauses('a = $1 COLLATE pg_catalog."default"')).toBe('a = $1  ');
  });

  it('leaves string literals, quoted identifiers and longer words alone', () => {
    expect(stripCollateClauses("a = 'x COLLATE NOCASE'")).toBe("a = 'x COLLATE NOCASE'");
    expect(stripCollateClauses('"collate nocase" = 1')).toBe('"collate nocase" = 1');
    expect(stripCollateClauses('collated = 1 AND t.collate_x = 2')).toBe('collated = 1 AND t.collate_x = 2');
  });

  it('leaves a COLLATE with no name after it for the grammar to reject', () => {
    expect(stripCollateClauses('a = ? COLLATE')).toBe('a = ? COLLATE');
    expect(stripCollateClauses('a = ? COLLATE 5')).toBe('a = ? COLLATE 5');
  });
});

describe('FTS5 MATCH operator (card an-fts5-match-operator-does-not-parse-under-sqlite)', () => {
  it('parses `<fts table> MATCH ?` under sqlite and records the table', () => {
    const r = sql('SELECT f.id FROM docs_fts f WHERE docs_fts MATCH ?');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(extractTableNames(r.ast)).toEqual(['docs_fts']);
      expect(whereFacts(r.ast).hasWhere).toBe(true);
      expect(whereFacts(r.ast).whereIsTautology).toBe(false);
    }
  });

  it('parses the field statement shape (join + MATCH + bm25 order)', () => {
    const r = sql(
      'SELECT s.id FROM strategies_fts f JOIN hero_strategies s ON s.rowid = f.rowid ' +
        'WHERE strategies_fts MATCH ? AND s.removed_at IS NULL ORDER BY bm25(strategies_fts) LIMIT 50',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast).sort()).toEqual(['hero_strategies', 'strategies_fts']);
  });

  it('parses a column-scoped and a NOT MATCH', () => {
    expect(sql("SELECT * FROM t WHERE title MATCH 'x' AND a = 1").ok).toBe(true);
    expect(sql('SELECT * FROM t WHERE t NOT MATCH ?').ok).toBe(true);
  });

  it('keeps the original error when the rewritten retry also fails', () => {
    const r = sql('SELECT * FROM t WHERE t MATCH ? ORDER BY');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/"M" found/);
  });

  it('never rewrites outside sqlite', () => {
    const r = parseSql('SELECT * FROM t WHERE t MATCH ?', 'mysql');
    expect(r.ok).toBe(false);
  });

  it('rewrites only the bare keyword, not strings, quoted identifiers or longer words', () => {
    expect(rewriteMatchOperator(`SELECT "match", matches FROM t WHERE x MATCH 'match'`)).toBe(
      `SELECT "match", matches FROM t WHERE x LIKE 'match'`,
    );
    // A five-character literal is not the keyword.
    expect(rewriteMatchOperator(`SELECT 'abc', \`x''y\` FROM t WHERE a.match = 'it''s' AND x MATCH ?`)).toBe(
      `SELECT 'abc', \`x''y\` FROM t WHERE a.match = 'it''s' AND x LIKE ?`,
    );
  });

  it('parses a statement carrying both COLLATE on a placeholder and MATCH', () => {
    const r = sql('SELECT f.id FROM docs_fts f JOIN users u ON u.id = f.rowid WHERE docs_fts MATCH ? AND u.nickname = ? COLLATE NOCASE');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast).sort()).toEqual(['docs_fts', 'users']);
  });
});

describe('column names read the same in every dialect', () => {
  // node-sql-parser gives PostgreSQL column refs as `{ expr: { value } }` and
  // SQLite/MySQL as a plain string; every extractor must read both.
  it.each(['sqlite', 'mysql', 'postgresql'] as const)('%s: WHERE columns', (dialect) => {
    const r = parseSql('SELECT * FROM projects WHERE org_id = $1 AND status = $2', dialect);
    const ast = Array.isArray(r.ast) ? r.ast[0] : r.ast;
    expect([...whereColumnRefs(ast as never)].sort()).toEqual(['org_id', 'status']);
  });

  it.each(['sqlite', 'mysql', 'postgresql'] as const)('%s: CREATE TABLE columns', (dialect) => {
    const cols = extractDdlTableColumns('CREATE TABLE projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL);', dialect);
    expect(cols.projects).toEqual(['id', 'org_id']);
  });
});

describe('INSERT column lists read the same in every dialect', () => {
  it.each(['sqlite', 'mysql', 'postgresql'] as const)('%s', (dialect) => {
    const r = parseSql('INSERT INTO events (org_id, kind) VALUES ($1, $2)', dialect);
    const ast = Array.isArray(r.ast) ? r.ast[0] : r.ast;
    expect(insertColumns(ast as never)).toEqual(['org_id', 'kind']);
  });
});

describe('A column-less REFERENCES names the referenced primary key', () => {
  it('a table whose foreign key omits the referenced columns is created, with no invented target column', () => {
    const ddl = 'CREATE TABLE line_items (\n  tenant_id TEXT NOT NULL,\n  order_id TEXT NOT NULL,\n  FOREIGN KEY (tenant_id, order_id) REFERENCES orders\n);';
    expect(parseMigrationOps(ddl, 'postgresql')).toEqual([{ op: 'CREATE', table: 'line_items' }]);
    expect(extractDdlForeignKeys(ddl, 'postgresql').line_items.map((fk) => fk.refColumn)).toEqual(['', '']);
  });

  it('rewrites only column-less references, outside string literals', () => {
    expect(normalizeImplicitReferences('x int REFERENCES bar (id), y int REFERENCES "s"."c" ON DELETE CASCADE'))
      .toBe('x int REFERENCES bar (id), y int REFERENCES "s"."c" (__referenced_primary_key__) ON DELETE CASCADE');
    expect(normalizeImplicitReferences("x text DEFAULT 'REFERENCES b'")).toBe("x text DEFAULT 'REFERENCES b'");
  });
});

describe('Constraint timing carries no schema fact', () => {
  it('a table whose foreign key is DEFERRABLE INITIALLY DEFERRED is created', () => {
    const ddl = 'CREATE TABLE state (a TEXT, b TEXT, FOREIGN KEY (a, b) REFERENCES versions (a, b)\n    DEFERRABLE INITIALLY DEFERRED\n);';
    expect(parseMigrationOps(ddl, 'postgresql')).toEqual([{ op: 'CREATE', table: 'state' }]);
  });

  it('strips every timing spelling, never inside a string literal', () => {
    expect(normalizeConstraintTiming('x REFERENCES v (a) NOT DEFERRABLE, y REFERENCES w (b) INITIALLY IMMEDIATE'))
      .toBe('x REFERENCES v (a), y REFERENCES w (b)');
    expect(normalizeConstraintTiming("note TEXT DEFAULT 'deferrable'")).toBe("note TEXT DEFAULT 'deferrable'");
  });
});

describe('a SELECT that reads only through nested statements', () => {
  const facts = (q: string) => { const r = sql(q); if (!r.ok) throw new Error('parse'); return r.ast; };
  const limited = (q: string) => { const f = whereFacts(facts(q)); return (f.hasWhere && !f.whereIsTautology) || f.hasHaving || f.hasLimit; };

  it('takes its tenant predicate from EXISTS and from every UNION branch of a derived table', () => {
    expect([...whereColumnRefs(facts('SELECT EXISTS(SELECT 1 FROM t WHERE org_id = ? AND id = ?)'))]).toContain('org_id');
    expect([...whereColumnRefs(facts('SELECT k FROM (SELECT a AS k FROM t WHERE org_id = ? UNION SELECT b FROM u WHERE org_id = ?) x'))]).toContain('org_id');
  });

  it('reads an INSERT … SELECT source, and WHERE subqueries of a table-less SELECT', () => {
    expect([...whereColumnRefs(facts('INSERT INTO links (a) SELECT id FROM t WHERE org_id = ?'))]).toContain('org_id');
    expect([...whereColumnRefs(facts('INSERT INTO q (a) SELECT ? WHERE EXISTS (SELECT 1 FROM t WHERE org_id = ?) OR EXISTS (SELECT 1 FROM u WHERE org_id = ?)'))]).toContain('org_id');
    expect([...whereColumnRefs(facts('INSERT INTO q (a) SELECT ? WHERE EXISTS (SELECT 1 FROM t WHERE org_id = ?) OR EXISTS (SELECT 1 FROM u)'))]).not.toContain('org_id');
  });

  it('loses it when any branch is unscoped, or when the outer statement has a table of its own', () => {
    expect([...whereColumnRefs(facts('SELECT k FROM (SELECT a AS k FROM t WHERE org_id = ? UNION SELECT b FROM u) x'))]).not.toContain('org_id');
    expect([...whereColumnRefs(facts('SELECT * FROM t WHERE id IN (SELECT id FROM u WHERE org_id = ?)'))]).not.toContain('org_id');
  });

  it('is limited only when every branch limits its read', () => {
    expect(limited('SELECT EXISTS(SELECT 1 FROM t WHERE id = ?)')).toBe(true);
    expect(limited('SELECT k FROM (SELECT a AS k FROM t WHERE id = ? UNION SELECT b FROM u) x')).toBe(false);
    expect(limited('SELECT EXISTS(SELECT 1 FROM t)')).toBe(false);
  });
});

describe('normalizePlaceholderCasts — a cast on a bind placeholder', () => {
  it('drops the cast, chained and multi-word ones included, so the statement parses', () => {
    expect(normalizePlaceholderCasts('a = $1::uuid AND b = ANY($2::text[]) AND c = $3::numeric(10, 2)::text'))
      .toBe('a = $1 AND b = ANY($2) AND c = $3');
    expect(normalizePlaceholderCasts('t < $1::timestamp with time zone')).toBe('t < $1');
    const r = parseSql('SELECT t.id FROM trials t JOIN unnest($2::text[], $3::bigint[]) AS w(k, v) ON t.k = w.k WHERE t.org = $1::uuid', 'postgresql');
    expect(r.ok).toBe(true);
  });

  it('leaves casts on columns and text inside string literals alone', () => {
    expect(normalizePlaceholderCasts("SELECT a::text FROM t WHERE c = '$3::uuid'")).toBe("SELECT a::text FROM t WHERE c = '$3::uuid'");
  });
});

describe('normalizeInsertTargetAlias', () => {
  it('resolves an insert-target alias to its table within the statement', () => {
    expect(normalizeInsertTargetAlias('INSERT INTO t AS e (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = e.a + 1; SELECT e.a FROM e'))
      .toBe('INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = t.a + 1; SELECT e.a FROM e');
  });
});

describe('routineBodyRelations — what the database itself reads and writes', () => {
  const rel = (sql: string) => routineBodyRelations(sql, 'postgresql').map((r) => `${r.type}:${r.table}`).sort();

  it('reads DML in trigger functions, procedures and DO blocks, plpgsql forms included', () => {
    const sql = `CREATE OR REPLACE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE n int;
BEGIN
  IF EXISTS (SELECT 1 FROM locks WHERE id = NEW.id) THEN RAISE EXCEPTION 'cannot update locked row'; END IF;
  SELECT count(*) INTO n FROM items WHERE owner = NEW.id;
  PERFORM 1 FROM owners WHERE id = NEW.id;
  INSERT INTO audit (id) VALUES (NEW.id) RETURNING id INTO n;
  RETURN NEW;
END;
$fn$;
DO $$ BEGIN DELETE FROM stale WHERE true; END $$;`;
    expect(rel(sql)).toEqual(['delete:stale', 'insert:audit', 'select:items', 'select:locks', 'select:owners']);
  });

  it('finds nothing outside routine bodies or in message strings', () => {
    expect(rel("INSERT INTO seeds VALUES (1); CREATE FUNCTION g() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE NOTICE 'update everything'; END $$;")).toEqual([]);
  });
});

describe('normalizeWarehouseColumnTypes: warehouse column types read as standard types in CREATE TABLE', () => {
  it('rewrites zoned timestamps, VARIANT/OBJECT and NUMBER in column-definition position', () => {
    expect(
      normalizeWarehouseColumnTypes(
        'CREATE OR REPLACE TRANSIENT TABLE wh.prod.events (id NUMBER(38,0), seen TIMESTAMP_NTZ, at TIMESTAMP_LTZ(9), body VARIANT, meta OBJECT, n NUMBER NOT NULL)',
      ),
    ).toBe('CREATE OR REPLACE TRANSIENT TABLE wh.prod.events (id DECIMAL(38,0), seen TIMESTAMP, at TIMESTAMP, body JSON, meta JSON, n DECIMAL NOT NULL)');
  });

  it('leaves names, quoted identifiers and string literals alone', () => {
    expect(normalizeWarehouseColumnTypes(`CREATE TABLE t (number INT, "Variant" VARIANT, note VARCHAR DEFAULT 'a, b NUMBER')`)).toBe(
      `CREATE TABLE t (number INT, "Variant" JSON, note VARCHAR DEFAULT 'a, b NUMBER')`,
    );
  });

  it('leaves a statement that is not CREATE TABLE alone', () => {
    const query = 'SELECT a, b number FROM t WHERE x = 1';
    expect(normalizeWarehouseColumnTypes(query)).toBe(query);
  });

  it('a Postgres-dialect corpus reads the tables and columns of a warehouse CREATE TABLE', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS wh.prod.events (id NUMBER(38,0) NOT NULL, seen TIMESTAMP_NTZ, body VARIANT);';
    expect(parseMigrationOps(sql, 'postgresql').map((op) => [op.op, op.table, op.schema])).toEqual([['CREATE', 'events', 'wh.prod']]);
    expect(extractDdlTableColumns(sql, 'postgresql').events).toEqual(['id', 'seen', 'body']);
  });
});

