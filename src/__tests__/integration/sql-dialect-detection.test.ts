/**
 * The SQL dialect is read from the project's manifests: a driver in
 * package.json, a D1 binding in a Wrangler config, a driver a go.mod requires
 * directly. When none names a dialect, a statement that does not parse is
 * reported with the reason ("dialect undetermined (…)"); when one does, it is a
 * plain parse failure under that dialect.
 *
 * Integration suite — runs the CLI in-process on temporary projects whose only
 * SQL is a statement no dialect parses, so the diagnostic shows which way
 * detection went.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

/** A statement no SQL grammar accepts. */
const BROKEN_SQL = 'SELECT id FROM WHERE';

/** A TS module holding the broken statement in drizzle's `sql` tag. The tag's
 *  package names no dialect of its own, so the project's manifests decide it (a
 *  driver handle such as `pg`'s Pool would name its own). */
const TS_QUERY = `import { sql } from 'drizzle-orm';

/** The id query. */
export const idsQuery = sql\`${BROKEN_SQL}\`;
`;

/** A Go module requiring pgx directly. */
const GO_MOD_PGX = 'module example.com/svc\n\ngo 1.22\n\nrequire github.com/jackc/pgx/v5 v5.5.0\n';

/** A Go file that pings, takes a connection, opens a transaction and writes
 *  through a prepared statement: none of those calls carries SQL text but the
 *  Prepare. */
const GO_NO_SQL = `package store

import (
\t"context"
\t"database/sql"
)

// Save checks the pool and writes one row per name in a transaction.
func Save(ctx context.Context, db *sql.DB, names []string) error {
\tpingCtx := ctx
\tif err := db.PingContext(pingCtx); err != nil {
\t\treturn err
\t}
\tconn, err := db.Conn(ctx)
\tif err != nil {
\t\treturn err
\t}
\tdefer conn.Close()
\ttxCtx := ctx
\ttx, err := conn.BeginTx(txCtx, &sql.TxOptions{})
\tif err != nil {
\t\treturn err
\t}
\tstmt, err := tx.PrepareContext(ctx, "INSERT INTO names (name) VALUES ($1)")
\tif err != nil {
\t\treturn err
\t}
\tfor _, name := range names {
\t\tif _, err := stmt.ExecContext(ctx, name); err != nil {
\t\t\treturn err
\t\t}
\t}
\treturn tx.Commit()
}
`;

/** A Go file sending the broken statement through database/sql. */
const GO_QUERY = `package store

import (
\t"context"
\t"database/sql"
)

// IDs reads the ids.
func IDs(ctx context.Context, db *sql.DB) error {
\t_, err := db.QueryContext(ctx, "${BROKEN_SQL}")
\treturn err
}
`;

let root: string;

/** The package clause of every Go store file below. */
const GO_PACKAGE_STORE = 'package store';

/**
 * Audits a project made of `files` and returns the messages of the diagnostics
 * reporting the broken statement.
 */
async function brokenSqlMessages(name: string, files: Record<string, string>): Promise<string[]> {
  const proj = path.join(root, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
    writeFileSync(path.join(proj, rel), text);
  }
  const out = path.join(root, `${name}-out`);
  const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(root, `${name}-data`) });
  expect([0, 2]).toContain(exitCode);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  const diagnostics = (report.metadata?.diagnostics ?? []) as Array<{ kind?: string; message: string }>;
  return diagnostics.filter((d) => d.message.startsWith('SQL statement')).map((d) => d.message);
}

/** A Go file's opening in package store: its imports (database/sql plus
 *  `other`) and a Store type holding the handle. */
const goStoreHeader = (other: string): string[] => [
  GO_PACKAGE_STORE, '', 'import (', '\t"database/sql"', `\t${other}`, ')', '',
  '// Store holds the handle.', 'type Store struct{ db *sql.DB }', '',
];

/** Store's `run` method, which sends its parameter to the handle as SQL. */
const GO_STORE_RUN = [
  '// run executes one statement.', 'func (s *Store) run(q string) error {', '\t_, err := s.db.Exec(q)', '\treturn err', '}', '',
];

/** The unresolved-query diagnostics' messages for the project at `proj`. */
async function unresolvedIn(proj: string, name: string): Promise<string[]> {
  const out = path.join(root, `${name}-out`);
  const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(root, `${name}-data`) });
  expect([0, 2]).toContain(exitCode);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  return ((report.metadata?.diagnostics ?? []) as Array<{ kind?: string; message: string }>)
    .filter((d) => d.kind === 'unresolved-query').map((d) => d.message);
}

/** The unresolved-query messages for a pgx module whose query call is `call`
 *  in place of GO_QUERY's literal one. */
async function unresolvedMessages(name: string, call: string): Promise<string[]> {
  const proj = path.join(root, name);
  mkdirSync(path.join(proj, 'store'), { recursive: true });
  writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
  writeFileSync(path.join(proj, 'store/store.go'), GO_QUERY.replace(`_, err := db.QueryContext(ctx, "${BROKEN_SQL}")`, call));
  return unresolvedIn(proj, name);
}

/** Whether detection found no dialect: the one diagnostic names why. */
async function undetermined(name: string, files: Record<string, string>): Promise<string> {
  const messages = await brokenSqlMessages(name, files);
  expect(messages).toHaveLength(1);
  return messages[0];
}

const pkg = (deps: Record<string, string>, dev: Record<string, string> = {}): string =>
  JSON.stringify({ name: 'app', dependencies: deps, devDependencies: dev });

describe('SQL dialect detection from project manifests', () => {
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-dialect-')));
  });

  afterAll(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('a driver in package.json names the dialect', async () => {
    expect(await undetermined('pg', { 'package.json': pkg({ pg: '^8.11.0' }), 'src/db.ts': TS_QUERY })).not.toMatch(/dialect undetermined/);
  }, 180_000);

  it('a driver in devDependencies names the dialect', async () => {
    expect(await undetermined('dev', { 'package.json': pkg({}, { 'better-sqlite3': '^9.0.0' }), 'src/db.ts': TS_QUERY })).not.toMatch(/dialect undetermined/);
  }, 180_000);

  it('a D1 binding in wrangler.jsonc, with comments and trailing commas, names sqlite', async () => {
    const wrangler = '{\n  // the worker\n  "name": "app",\n  "d1_databases": [\n    { "binding": "DB", "database_name": "app", },\n  ],\n}\n';
    expect(await undetermined('d1', { 'package.json': pkg({}), 'wrangler.jsonc': wrangler, 'src/db.ts': TS_QUERY })).not.toMatch(/dialect undetermined/);
  }, 180_000);

  it('a D1 binding under an env section of wrangler.json names sqlite', async () => {
    const wrangler = JSON.stringify({ name: 'app', env: { production: { d1_databases: [{ binding: 'DB', database_name: 'app' }] } } });
    expect(await undetermined('d1env', { 'package.json': pkg({}), 'wrangler.json': wrangler, 'src/db.ts': TS_QUERY })).not.toMatch(/dialect undetermined/);
  }, 180_000);

  it('an env-scoped D1 binding in wrangler.toml names sqlite', async () => {
    const toml = 'name = "app"\n\n[[env.production.d1_databases]]\nbinding = "DB"\ndatabase_name = "app"\n';
    expect(await undetermined('d1toml', { 'package.json': pkg({}), 'wrangler.toml': toml, 'src/db.ts': TS_QUERY })).not.toMatch(/dialect undetermined/);
  }, 180_000);

  it('a Wrangler config without a D1 binding names no dialect', async () => {
    const msg = await undetermined('nod1', { 'package.json': pkg({}), 'wrangler.json': JSON.stringify({ name: 'app', kv_namespaces: [{ binding: 'KV' }] }), 'src/db.ts': TS_QUERY });
    expect(msg).toContain('no database driver');
  }, 180_000);

  it('a query builder, an ORM or a non-SQL store names no dialect', async () => {
    const msg = await undetermined('orm', { 'package.json': pkg({ knex: '^3.0.0', 'drizzle-orm': '^0.30.0', mongodb: '^6.0.0' }), 'src/db.ts': TS_QUERY });
    expect(msg).toContain('no database driver');
  }, 180_000);

  it('two drivers for different dialects name none, and say which', async () => {
    const msg = await undetermined('two', { 'package.json': pkg({ pg: '^8.11.0', mysql2: '^3.0.0' }), 'src/db.ts': TS_QUERY });
    expect(msg).toContain('ambiguous drivers');
  }, 180_000);

  it('a nested Go module that requires pgx directly names postgresql', async () => {
    const gomod = GO_MOD_PGX;
    expect(await undetermined('gopgx', { 'svc/go.mod': gomod, 'svc/store/store.go': GO_QUERY })).not.toMatch(/dialect undetermined/);
  }, 180_000);

  it('a Go query whose SQL is held in a value that cannot be read is reported as unresolved', async () => {
    const held = await unresolvedMessages('gounres', 'q := build()\n\t_, err := db.QueryContext(ctx, q)');
    expect(held).toEqual([expect.stringContaining("('q')")]);
  }, 180_000);

  it('a Go query text extended with += is not read as two statements: it stays unresolved', async () => {
    const appended = await unresolvedMessages('goappend', 'q := "SELECT id FROM t"\n\tq += " WHERE id = 1"\n\t_, err := db.QueryContext(ctx, q)');
    expect(appended).toEqual([expect.stringContaining("('q')")]);
  }, 180_000);

  it('a Go wrapper forwarding its parameter as SQL is no unresolved query: its caller\'s literal is read', async () => {
    const proj = path.join(root, 'gowrap');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'store/run.go'), 'package store\n\nimport "database/sql"\n\n// run executes one statement.\nfunc run(db *sql.DB, q string) error {\n\t_, err := db.Exec(q)\n\treturn err\n}\n');
    writeFileSync(path.join(proj, 'store/purge.go'), 'package store\n\nimport "database/sql"\n\n// Purge clears the names.\nfunc Purge(db *sql.DB) error {\n\treturn run(db, "DELETE FROM names")\n}\n');
    expect(await unresolvedIn(proj, 'gowrap')).toEqual([]);
  }, 180_000);

  it('a Go method forwarding its parameter as SQL is no unresolved query: its caller through the receiver is read', async () => {
    const proj = path.join(root, 'gomethod');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'store/store.go'), 'package store\n\nimport "database/sql"\n\n// Store holds the handle.\ntype Store struct{ db *sql.DB }\n\n// run executes one statement.\nfunc (s *Store) run(q string) error {\n\t_, err := s.db.Exec(q)\n\treturn err\n}\n\n// Purge clears the names.\nfunc (s *Store) Purge() error {\n\treturn s.run("DELETE FROM names")\n}\n');
    expect(await unresolvedIn(proj, 'gomethod')).toEqual([]);
  }, 180_000);

  it('a Go method caller passing SQL it cannot know is the unresolved query, not the method; the same name on another type is not read', async () => {
    const proj = path.join(root, 'gomethodargs');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'store/store.go'), [
      ...goStoreHeader('"os"'),
      '// Other is no store.', 'type Other struct{}', '',
      ...GO_STORE_RUN,
      '// run records a label.', 'func (o *Other) run(label string) error { return nil }', '',
      '// Exec runs the statement named on the command line.', 'func (s *Store) Exec(o *Other) error {',
      '\tname := os.Args[2]', '\tif err := o.run(name); err != nil {', '\t\treturn err', '\t}',
      '\ttext := os.Args[1]', '\treturn s.run(text)', '}', '',
    ].join('\n'));
    const messages = await unresolvedIn(proj, 'gomethodargs');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("('text')");
  }, 180_000);

  it('a Go method whose only caller has a type the audit cannot know keeps its own unresolved query', async () => {
    const proj = path.join(root, 'gomethoduntyped');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'store/store.go'), [
      ...goStoreHeader('"os"'),
      '// open returns a store.', 'func open(db *sql.DB) *Store { return &Store{db: db} }', '',
      ...GO_STORE_RUN,
      '// Main runs the statement named on the command line.', 'func Main(db *sql.DB) error {',
      '\tst := open(db)', '\ttext := os.Args[1]', '\treturn st.run(text)', '}', '',
    ].join('\n'));
    const messages = await unresolvedIn(proj, 'gomethoduntyped');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("('q')");
  }, 180_000);

  it('a Go statement concatenating a constant from a sibling file is read; the same name from another package is not', async () => {
    const proj = path.join(root, 'gosibling');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    mkdirSync(path.join(proj, 'other'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    const clear = (pkg: string): string => `package ${pkg}\n\nimport "database/sql"\n\n// Clear removes the rows.\nfunc Clear(db *sql.DB) error {\n\t_, err := db.Exec("DELETE FROM names WHERE id IN (" + columns + ")")\n\treturn err\n}\n`;
    writeFileSync(path.join(proj, 'store/clear.go'), clear('store'));
    writeFileSync(path.join(proj, 'store/columns.go'), 'package store\n\nconst columns = "1, 2"\n');
    writeFileSync(path.join(proj, 'other/clear.go'), clear('other'));
    writeFileSync(path.join(proj, 'elsewhere.go'), 'package app\n\nconst columns = "3"\n');
    const messages = await unresolvedIn(proj, 'gosibling');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('columns');
  }, 180_000);

  it('a Go name holding a sibling-file constant on one path and a runtime value on another stays unresolved', async () => {
    const proj = path.join(root, 'gosiblingpaths');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'store/sql.go'), 'package store\n\nconst namesSQL = "SELECT id FROM names"\n');
    writeFileSync(path.join(proj, 'store/store.go'), [
      ...goStoreHeader('"strings"'),
      ...GO_STORE_RUN,
      '// Names reads the names, from production when asked.', 'func (s *Store) Names(prod bool) error {',
      '\tquery := namesSQL', '\tif prod {', '\t\tquery = strings.ReplaceAll(query, "names", "prod.names")', '\t}',
      '\treturn s.run(query)', '}', '',
    ].join('\n'));
    const messages = await unresolvedIn(proj, 'gosiblingpaths');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("('query')");
  }, 180_000);

  it('Postgres locking clauses, null-safe comparison, an empty select list, AT TIME ZONE, MATERIALIZED and VALUES CTEs, DELETE USING and a CTE feeding INSERT parse: no cannot-fire, no CTE as a table', async () => {
    const proj = path.join(root, 'gopgforms');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    mkdirSync(path.join(proj, 'migrations'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'migrations/001.sql'), 'CREATE TABLE names (id integer PRIMARY KEY, a text);\nCREATE TABLE log (id integer PRIMARY KEY);\n');
    const statements = [
      'SELECT id FROM names WHERE id = $1 FOR UPDATE',
      'SELECT id FROM names WHERE id = $1 FOR NO KEY UPDATE NOWAIT',
      'SELECT id FROM names WHERE id = $1 FOR SHARE',
      'SELECT id, a IS NOT DISTINCT FROM $1 AS m FROM names',
      'SELECT EXISTS(SELECT FROM names WHERE id = $1)',
      "UPDATE names SET a = 'x' WHERE (clock_timestamp() AT TIME ZONE 'UTC') > $1",
      'WITH locked AS MATERIALIZED (SELECT id FROM names WHERE id = $1) SELECT id FROM locked',
      "WITH e(c) AS (VALUES ('a'), ('b')) SELECT id FROM names JOIN e ON e.c = names.a AND has_table_privilege(current_user, 'names', 'SELECT')",
      'DELETE FROM names n USING log l WHERE n.id = l.id',
      "SELECT id, CASE WHEN a = 'x' THEN true ELSE a IS NULL AND id > CASE WHEN id < 0 THEN 0 ELSE 1 END END AS ok FROM names",
      "WITH up AS (UPDATE names SET a = 'x' WHERE id = $1 RETURNING id) INSERT INTO log (id) SELECT id FROM up",
    ];
    writeFileSync(path.join(proj, 'store/store.go'), [
      GO_PACKAGE_STORE, '', 'import "database/sql"', '',
      '// Read runs each statement.', 'func Read(db *sql.DB) {',
      ...statements.map((q) => `\t_, _ = db.Query("${q}", 1)`), '}', '',
    ].join('\n'));
    const out = path.join(root, 'gopgforms-out');
    const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(root, 'gopgforms-data') });
    expect([0, 2]).toContain(exitCode);
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    const cannotFire = ((report.metadata?.diagnostics ?? []) as Array<{ kind?: string; file?: string; message: string }>)
      .filter((d) => d.kind === 'cannot-fire' && d.file?.endsWith('store.go'));
    expect(cannotFire.map((d) => d.message)).toEqual([]);
    const unknown = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; message: string }> }>)
      .flatMap((r) => r.violations ?? []).filter((v) => v.rule === 'unknown-table');
    expect(unknown.map((v) => v.message)).toEqual([]);
  }, 180_000);

  it('a Go call that carries no SQL (a connection, a ping, a transaction, a prepared statement\'s Exec) is not an unresolved query', async () => {
    const proj = path.join(root, 'gonosql');
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), GO_MOD_PGX);
    writeFileSync(path.join(proj, 'store/store.go'), GO_NO_SQL);
    expect(await unresolvedIn(proj, 'gonosql')).toEqual([]);
  }, 180_000);

  it('a Go driver required only indirectly names no dialect', async () => {
    const gomod = 'module example.com/svc\n\ngo 1.22\n\nrequire (\n\tgithub.com/jackc/pgx/v5 v5.5.0 // indirect\n)\n';
    const msg = await undetermined('goind', { 'svc/go.mod': gomod, 'svc/store/store.go': GO_QUERY });
    expect(msg).toContain('no database driver');
  }, 180_000);
});

describe('a warehouse dialect declared beside the main one', () => {
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-warehouse-')));
  });

  afterAll(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** Audit a Go project whose go.mod requires `requires`, holding one query
   *  `SELECT id FROM orders … QUALIFY …` (Snowflake-only syntax); orders is no
   *  migration's table. Returns the store file's cannot-fire messages and every
   *  finding naming orders. */
  const auditWarehouseQuery = async (name: string, requires: string): Promise<{ cannotFire: string[]; orders: string[] }> => {
    const proj = path.join(root, name);
    mkdirSync(path.join(proj, 'store'), { recursive: true });
    mkdirSync(path.join(proj, 'migrations'), { recursive: true });
    writeFileSync(path.join(proj, 'go.mod'), `module example.com/app\n\ngo 1.22\n\nrequire (\n${requires}\n)\n`);
    writeFileSync(path.join(proj, 'migrations/001.sql'), 'CREATE TABLE names (id integer PRIMARY KEY);\n');
    writeFileSync(path.join(proj, 'store/orders.go'), [
      GO_PACKAGE_STORE, '', 'import "database/sql"', '',
      '// Latest reads the newest row per order.', 'func Latest(db *sql.DB) {',
      '\t_, _ = db.Query("SELECT id FROM orders WHERE id = ? QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY ts DESC) = 1", 1)',
      '}', '',
    ].join('\n'));
    const out = path.join(root, `${name}-out`);
    const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(root, `${name}-data`) });
    expect([0, 2]).toContain(exitCode);
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    const cannotFire = ((report.metadata?.diagnostics ?? []) as Array<{ kind?: string; file?: string; message: string }>)
      .filter((d) => d.kind === 'cannot-fire' && d.file?.endsWith('orders.go')).map((d) => d.message);
    const orders = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; message: string }> }>)
      .flatMap((r) => r.violations ?? []).filter((v) => v.message.includes("'orders'")).map((v) => `${v.rule}: ${v.message}`);
    return { cannotFire, orders };
  };

  it('a warehouse statement in a project declaring a warehouse driver beside Postgres parses, and its table is not judged against the migration catalog', async () => {
    const { cannotFire, orders } = await auditWarehouseQuery('gowarehouse', '\tgithub.com/lib/pq v1.10.9\n\tgithub.com/snowflakedb/gosnowflake/v2 v2.2.0');
    expect(cannotFire).toEqual([]);
    expect(orders).toEqual([]);
  }, 180_000);

  it('the same warehouse statement in a Postgres-only project still reports cannot-fire', async () => {
    const { cannotFire } = await auditWarehouseQuery('gopgonly', '\tgithub.com/lib/pq v1.10.9');
    expect(cannotFire).toHaveLength(1);
  }, 180_000);
});
