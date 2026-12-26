/**
 * How the audit reads SQL statements, shown through what it reports: which
 * statements parse (no cannot-fire), which tables a statement reads (an
 * undeclared one is an unknown-table finding — so every position a table can
 * hide in names its own undeclared table), what counts as a filter
 * (unfiltered-query) and as a tenant scope (missing-org-filter), and what a
 * migration declares and writes.
 *
 * Integration suite — the CLI runs in-process on two projects, SQLite and
 * PostgreSQL. Each query file holds one statement per line, so a finding's
 * line names its statement.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

/** A labelled statement: one line of the query file. */
type Statement = readonly [label: string, sql: string];

/** What the audit said about one project, by statement label. */
interface Reading {
  /** Labels with a cannot-fire diagnostic. */
  readonly cannotFire: string[];
  /** Labels flagged by each rule. */
  readonly flagged: (rule: string) => string[];
  /** Every message of a rule's findings anywhere in the project. */
  readonly messages: (rule: string) => string[];
}

/** Lines before the first statement in a query file. */
const HEAD_LINES = 4;

/**
 * The query file: a driver head, then each statement on its own line.
 *
 * @param head - The import and handle lines (exactly HEAD_LINES - 1 lines).
 * @param call - Builds the call running one SQL text.
 * @param statements - The statements, in line order.
 * @returns The file's text.
 */
function queryFile(head: readonly string[], call: (sql: string) => string, statements: readonly Statement[]): string {
  expect(head).toHaveLength(HEAD_LINES - 1);
  return [...head, '/** Runs every statement. */ export async function run(): Promise<void> {',
    ...statements.map(([, sql]) => `  await ${call(sql)};`), '}', ''].join('\n');
}

let root: string;

/**
 * Audits a project and reads its report by statement label.
 *
 * @param name - The project's directory name.
 * @param files - Its files by relative path.
 * @param queryPath - The query file's relative path.
 * @param statements - The statements in that file, in line order.
 * @returns The reading.
 */
async function readProject(name: string, files: Record<string, string>, queryPath: string, statements: readonly Statement[]): Promise<Reading> {
  const proj = path.join(root, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
    writeFileSync(path.join(proj, rel), text);
  }
  const out = path.join(root, `${name}-out`);
  const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(root, `${name}-data`) });
  expect([0, 2]).toContain(exitCode);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  const label = (line: number | undefined): string => statements[(line ?? 0) - HEAD_LINES - 1]?.[0] ?? `line ${line}`;
  const violations = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; file: string; line?: number; message: string }> }>)
    .flatMap((r) => r.violations ?? []);
  const inQueries = (v: { file?: string }): boolean => (v.file ?? '').endsWith(queryPath);
  const diagnostics = (report.metadata?.diagnostics ?? []) as Array<{ kind?: string; file?: string; line?: number }>;
  return {
    cannotFire: diagnostics.filter((d) => d.kind === 'cannot-fire' && inQueries(d)).map((d) => label(d.line)).sort(),
    flagged: (rule) => [...new Set(violations.filter((v) => v.rule === rule && inQueries(v)).map((v) => label(v.line)))].sort(),
    messages: (rule) => violations.filter((v) => v.rule === rule).map((v) => v.message).sort(),
  };
}

/** The table names each unknown-table message quotes. */
const unknownTables = (messages: string[]): string[] =>
  [...new Set(messages.map((m) => (m.match(/'([^']+)'/) ?? [])[1]))].sort();

// ── SQLite ──────────────────────────────────────────────────────────────────

/** A migration using SQLite's forms: text(N), an FTS5 virtual table, no-fact
 *  DDL, a trigger whose body holds `;`, and a comment with an apostrophe. */
const SQLITE_MIGRATION = [
  'CREATE TABLE notification (id INTEGER PRIMARY KEY, name text(64) NOT NULL, workspace_id INTEGER NOT NULL);',
  "-- it's a comment with an apostrophe; and a semicolon",
  'CREATE TABLE log (id INTEGER PRIMARY KEY, note TEXT);',
  'CREATE VIRTUAL TABLE docs USING fts5(title, body);',
  "CREATE VIRTUAL TABLE notes_fts USING fts5(body, workspace_id UNINDEXED, tokenize = 'porter unicode61');",
  'PRAGMA foreign_keys = ON;',
  'CREATE VIEW recent_log AS SELECT id FROM log;',
  'CREATE VIEW IF NOT EXISTS gone_view AS SELECT id FROM log;',
  "CREATE TRIGGER log_note AFTER INSERT ON log BEGIN UPDATE log SET note = 'a; b' WHERE id = NEW.id; END;",
  'DROP INDEX IF EXISTS log_idx;',
  'ALTER TABLE log ADD COLUMN extra TEXT;',
  '',
].join('\n');

/** Statements that must parse under SQLite and read only declared tables. */
const SQLITE_PARSES: Statement[] = [
  ['d1 numbered param', 'SELECT id FROM log WHERE id = ?1'],
  ['d1 numbered list', 'SELECT id FROM log WHERE id IN (?1, ?2)'],
  ['escape clause', "SELECT id FROM log WHERE note LIKE ? ESCAPE '\\\\'"],
  ['limit offset placeholders', 'SELECT id FROM log ORDER BY id LIMIT ? OFFSET ?'],
  ['postgres $n under sqlite', 'SELECT id FROM log WHERE id = $1'],
  ['collate on a placeholder', 'SELECT id FROM log WHERE note = ? COLLATE NOCASE'],
  ['collate after a d1 param and in a union', 'SELECT id FROM log WHERE note = ?1 COLLATE NOCASE UNION SELECT id FROM log WHERE lower(note) = ? COLLATE NOCASE'],
  ['fts match with join and bm25', 'SELECT log.id FROM docs JOIN log ON log.id = docs.rowid WHERE docs MATCH ? ORDER BY bm25(docs)'],
  ['column-scoped and NOT match', 'SELECT rowid FROM docs WHERE docs.title MATCH ? AND NOT docs MATCH ?'],
  ['collate and match together', 'SELECT rowid FROM docs WHERE docs MATCH ? AND title = ? COLLATE NOCASE'],
  ['upsert do update', 'INSERT INTO log (id, note) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET note = excluded.note'],
  ['on conflict text in a string', "INSERT INTO log (id, note) VALUES (?, 'ON CONFLICT')"],
  ['added column', 'SELECT extra FROM log WHERE id = ?'],
  ['a view reads as a relation', 'SELECT id FROM recent_log WHERE id = ?'],
];

/** Statements each hiding one undeclared table in a different position. */
const SQLITE_TABLE_POSITIONS: Statement[] = [
  ['union branch', 'SELECT id FROM log WHERE id = ? UNION SELECT id FROM ghost_union'],
  ['third union branch', 'SELECT id FROM log WHERE id = ? UNION SELECT id FROM log WHERE id = ? UNION ALL SELECT id FROM ghost_union3'],
  ['where subquery', 'SELECT id FROM log WHERE id IN (SELECT id FROM ghost_where)'],
  ['scalar subquery', 'SELECT (SELECT max(id) FROM ghost_scalar) AS m FROM log WHERE id = ?'],
  ['join', 'SELECT log.id FROM log JOIN ghost_join ON ghost_join.id = log.id WHERE log.id = ?'],
  ['join-on subquery', 'SELECT log.id FROM log JOIN log l2 ON l2.id = (SELECT min(id) FROM ghost_on) WHERE log.id = ?'],
  ['exists', 'SELECT id FROM log WHERE EXISTS (SELECT 1 FROM ghost_exists)'],
  ['insert target and select source', 'INSERT INTO ghost_insert (id) SELECT id FROM ghost_source'],
  ['update target', 'UPDATE ghost_update SET note = ? WHERE id = ?'],
  ['delete target', 'DELETE FROM ghost_delete WHERE id = ?'],
  ['dml where subquery', 'DELETE FROM log WHERE id IN (SELECT id FROM ghost_dml_where)'],
  ['cte body', 'WITH recent AS (SELECT id FROM ghost_cte_body) SELECT id FROM recent'],
  ['cte alias read from a subquery', 'WITH mine AS (SELECT id FROM log WHERE id = ?) SELECT id FROM mine WHERE id IN (SELECT id FROM mine)'],
  ['table after a collate retry', 'SELECT id FROM ghost_collate WHERE note = ? COLLATE NOCASE'],
  ['fts table after a match retry', 'SELECT rowid FROM ghost_fts WHERE ghost_fts MATCH ?'],
  ['a view a later migration drops', 'SELECT id FROM gone_view WHERE id = ?'],
];

/** The undeclared tables SQLITE_TABLE_POSITIONS hides — and no CTE name. */
const SQLITE_GHOSTS = ['ghost_collate', 'ghost_cte_body', 'ghost_delete', 'ghost_dml_where', 'ghost_exists', 'ghost_fts', 'ghost_insert',
  'ghost_join', 'ghost_on', 'ghost_scalar', 'ghost_source', 'ghost_union', 'ghost_union3', 'ghost_update', 'ghost_where'];

/** Reads and writes of the tenant table, by what scopes them. */
const SQLITE_FILTERS: Statement[] = [
  ['no where', 'SELECT id FROM notification'],
  ['where 1=1', 'SELECT id FROM notification WHERE 1=1'],
  ['where true', 'SELECT id FROM notification WHERE TRUE'],
  ['1=1 and a predicate', 'SELECT id FROM notification WHERE 1=1 AND name = ?'],
  ['having', 'SELECT name, count(*) FROM notification GROUP BY name HAVING count(*) > ?'],
  ['bound limit', 'SELECT id FROM notification LIMIT ?'],
  ['tenant comparison', 'SELECT id FROM notification WHERE workspace_id = ?'],
  ['tenant IN', 'SELECT id FROM notification WHERE workspace_id IN (?, ?)'],
  ['non-tenant predicate', 'SELECT id FROM notification WHERE name = ?'],
  ['mass update', 'UPDATE notification SET name = ?'],
  ['scoped update', 'UPDATE notification SET name = ? WHERE workspace_id = ?'],
  ['insert column list', 'INSERT INTO notification (id, name, workspace_id) VALUES (?, ?, ?)'],
  ['fts tenant table unscoped', 'SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?'],
  ['fts tenant table scoped', 'SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? AND workspace_id = ?'],
];

// ── PostgreSQL ──────────────────────────────────────────────────────────────

/** A migration whose plpgsql trigger function reads `code_written` and writes
 *  `audit_trail`, and whose only mention of `notice_only` is a message string. */
const PG_MIGRATION = [
  'CREATE TABLE notification (id integer PRIMARY KEY, name text NOT NULL, workspace_id integer NOT NULL);',
  'CREATE TABLE log (id integer PRIMARY KEY, note text, notification_id integer REFERENCES notification (id));',
  'CREATE TABLE audit_trail (id integer PRIMARY KEY);',
  'CREATE TABLE notice_only (id integer PRIMARY KEY);',
  'CREATE TABLE code_written (id integer PRIMARY KEY);',
  'CREATE TABLE outbox (id integer PRIMARY KEY);',
  'CREATE TABLE line_items (id integer PRIMARY KEY, workspace_id integer NOT NULL, notification_id integer, FOREIGN KEY (notification_id) REFERENCES notification);',
  'CREATE TABLE deferred_state (id integer PRIMARY KEY, workspace_id integer NOT NULL, log_id integer REFERENCES log (id) DEFERRABLE INITIALLY DEFERRED);',
  'CREATE TABLE IF NOT EXISTS wh.prod.wh_events (id NUMBER(38,0) NOT NULL, workspace_id NUMBER NOT NULL, seen TIMESTAMP_NTZ, body VARIANT);',
  'CREATE FUNCTION log_audit() RETURNS trigger AS $$',
  'BEGIN',
  '  INSERT INTO audit_trail (id) SELECT id FROM code_written WHERE id = NEW.id;',
  "  RAISE NOTICE 'INSERT INTO notice_only would go here';",
  '  RETURN NEW;',
  'END;',
  '$$ LANGUAGE plpgsql;',
  'CREATE TRIGGER log_audit AFTER INSERT ON log FOR EACH ROW EXECUTE FUNCTION log_audit();',
  '',
].join('\n');

/** PostgreSQL statements: forms that parse, one the grammar still lacks, and tenant scoping through nesting. */
const PG_STATEMENTS: Statement[] = [
  ['cast on a placeholder', 'SELECT id FROM log WHERE id = $1::int'],
  ['chained cast on a placeholder', 'SELECT id FROM log WHERE note = $1::text::varchar'],
  ['collate on a numbered param', 'SELECT id FROM log WHERE note = $1 COLLATE "C"'],
  ['fetch with ties', 'SELECT id FROM log ORDER BY id FETCH FIRST 1 ROWS WITH TIES'],
  ['insert target alias', 'INSERT INTO log AS l (id, note) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET note = l.note'],
  ['quoted tenant column', 'SELECT id FROM notification WHERE "workspace_id" = $1'],
  ['filtered cte', 'WITH f AS (SELECT id FROM notification WHERE workspace_id = $1) SELECT id FROM f'],
  ['unfiltered cte', 'WITH f AS (SELECT id FROM notification) SELECT id FROM f'],
  ['table-less select scoped through exists', 'SELECT EXISTS (SELECT 1 FROM notification WHERE workspace_id = $1 AND id = $2)'],
  ['outer table of its own beside a scoped exists', 'SELECT id FROM log WHERE EXISTS (SELECT 1 FROM notification n WHERE n.id = log.notification_id AND n.workspace_id = $1)'],
  ['every union branch scoped', 'SELECT id FROM (SELECT id FROM notification WHERE workspace_id = $1 UNION SELECT id FROM notification WHERE workspace_id = $2) t'],
  ['one union branch unscoped', 'SELECT id FROM (SELECT id FROM notification WHERE workspace_id = $1 UNION SELECT id FROM notification WHERE name = $2) t'],
  ['value-only branch beside a scoped one', 'SELECT id FROM (SELECT id FROM notification WHERE workspace_id = $1 UNION SELECT 0) t'],
  ['bound values beside a scoped subquery', 'SELECT v.x FROM (VALUES (1), (2)) AS v(x) WHERE v.x IN (SELECT id FROM notification WHERE workspace_id = $1)'],
  ['reads the trigger-written table', 'SELECT id FROM audit_trail WHERE id = $1'],
  ['table with a column-less references', 'SELECT id FROM line_items WHERE id = $1'],
  ['table with a deferrable foreign key', 'SELECT id FROM deferred_state WHERE id = $1'],
  ['table with warehouse column types', 'SELECT id FROM wh.prod.wh_events WHERE id = $1'],
  ['reads the message-only table', 'SELECT id FROM notice_only WHERE id = $1'],
];

describe('how the audit reads SQL statements', () => {
  let sqlite: Reading;
  let pg: Reading;
  const sqliteStatements = [...SQLITE_PARSES, ...SQLITE_TABLE_POSITIONS, ...SQLITE_FILTERS];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-sql-reading-')));
    sqlite = await readProject('sqlite', {
      'package.json': JSON.stringify({ name: 'lite', dependencies: { 'better-sqlite3': '^11.0.0' } }),
      'migrations/001_init.sql': SQLITE_MIGRATION,
      'migrations/002_seed.sql': "INSERT INTO log (id, note) VALUES (1, '{{SEED}}');\n",
      'migrations/003_drop_view.sql': 'DROP VIEW IF EXISTS gone_view;\n',
      'src/queries.ts': queryFile(["import Database from 'better-sqlite3';", "const db = new Database('app.db');", ''],
        (sql) => `db.prepare(${JSON.stringify(sql)}).all()`, sqliteStatements),
    }, 'src/queries.ts', sqliteStatements);
    pg = await readProject('pg', {
      'package.json': JSON.stringify({ name: 'pg', dependencies: { pg: '^8.11.0' } }),
      'migrations/001_init.sql': PG_MIGRATION,
      'src/queries.ts': queryFile(["import { Pool } from 'pg';", 'const pool = new Pool();', ''],
        (sql) => `pool.query(${JSON.stringify(sql)})`, PG_STATEMENTS),
      'src/log.ts': "import { Pool } from 'pg';\n\nconst pool = new Pool();\n\n/** Records a log row. */\nexport async function record(id: number): Promise<unknown> {\n  await pool.query('INSERT INTO notification (id, name, workspace_id) VALUES ($1, $2, $3)', [id, 'n', 1]);\n  await pool.query('INSERT INTO code_written (id) VALUES ($1)', [id]);\n  await pool.query('INSERT INTO outbox (id) VALUES ($1)', [id]);\n  await pool.query('INSERT INTO line_items (id, workspace_id) VALUES ($1, 1)', [id]);\n  await pool.query('INSERT INTO deferred_state (id, workspace_id) VALUES ($1, 1)', [id]);\n  await pool.query('INSERT INTO wh.prod.wh_events (id, workspace_id) VALUES ($1, 1)', [id]);\n  return pool.query('INSERT INTO log (id) VALUES ($1)', [id]);\n}\n",
    }, 'src/queries.ts', PG_STATEMENTS);
  }, 300_000);

  afterAll(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('every SQLite form parses, and the migration (text(N), FTS5, PRAGMA, a view, a trigger body, a templated seed) declares its tables', () => {
    expect(sqlite.cannotFire).toEqual([]);
    expect(unknownTables(sqlite.messages('unknown-table'))).toEqual(SQLITE_GHOSTS);
  });

  it('a table is read in every position it can hide in, and a CTE name is never a table', () => {
    const notUnknown = ['cte alias read from a subquery', 'a view a later migration drops'];
    expect(sqlite.flagged('unknown-table')).toEqual(
      SQLITE_TABLE_POSITIONS.map(([label]) => label).filter((l) => !notUnknown.includes(l)).sort());
  });

  it('a view the migrations create is a readable relation nothing need write; a dropped view is stale', () => {
    expect(sqlite.flagged('unknown-table')).not.toContain('a view reads as a relation');
    expect(sqlite.messages('cross-domain/read-never-written').filter((m) => m.includes("'recent_log'"))).toEqual([]);
    expect(sqlite.flagged('stale-table-reference')).toEqual(['a view a later migration drops']);
  });

  it('only a real predicate, HAVING or LIMIT filters a read; WHERE 1=1 and WHERE TRUE do not; only an UPDATE is a mass write', () => {
    expect(sqlite.flagged('unfiltered-query')).toEqual(['mass update', 'no where', 'where 1=1', 'where true']);
  });

  it('only a tenant comparison or IN scopes a read or an update; an INSERT is no read to scope', () => {
    // notes_fts's tenant column is known only from its FTS5 column list.
    const scoped = ['tenant comparison', 'tenant IN', 'scoped update', 'insert column list', 'fts tenant table scoped'];
    expect(sqlite.flagged('missing-org-filter')).toEqual(SQLITE_FILTERS.map(([label]) => label).filter((l) => !scoped.includes(l)).sort());
  });

  it('PostgreSQL: placeholder casts, COLLATE and an insert-target alias parse; FETCH … WITH TIES still fails', () => {
    expect(pg.cannotFire).toEqual(['fetch with ties']);
    expect(pg.messages('unknown-table')).toEqual([]);
  });

  it('PostgreSQL: a read is scoped by a filtered CTE, a table-less EXISTS, or every row-reading UNION branch; a column-less REFERENCES, a DEFERRABLE key or warehouse types still declare the tenant column', () => {
    expect(pg.flagged('unfiltered-query')).toEqual(['unfiltered cte']);
    // A subquery's tenant predicate does not scope an outer statement that reads a table of its own.
    expect(pg.flagged('missing-org-filter')).toEqual(['one union branch unscoped', 'outer table of its own beside a scoped exists',
      'table with a column-less references', 'table with a deferrable foreign key', 'table with warehouse column types', 'unfiltered cte']);
  });

  it('a plpgsql trigger function writes its table; a statement inside a message string writes nothing', () => {
    expect(pg.flagged('cross-domain/read-never-written')).toEqual(['reads the message-only table']);
  });

  it('a plpgsql trigger function reads its table: only a table nothing reads is written-never-read', () => {
    expect(unknownTables(pg.messages('cross-domain/written-never-read'))).toEqual(['outbox']);
  });
});
