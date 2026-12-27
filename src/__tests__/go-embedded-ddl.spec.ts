/**
 * DDL in Go string literals (embedded migrations) declares tables, like `.sql`
 * migration files: the Go `ddl-declarations` producer feeds the same catalog.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { buildResolution, runSchemaSlice } from '../phase/runner.js';
import type { InputFile } from '../phase/parseFile.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const file = (path: string, ...lines: string[]): InputFile => ({ path, content: lines.join('\n') });
const MIGRATIONS_PKG = 'package migrations';

const GO_MIGRATION = file(
  '/fixture/migrations/001_widgets.go',
  MIGRATIONS_PKG,
  '',
  'import "database/sql"',
  '',
  'func Up(db *sql.DB) error {',
  '\t_, err := db.Exec(`CREATE TABLE widgets (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, name TEXT)`)',
  '\treturn err',
  '}',
);

const TS_QUERY = (table: string): InputFile =>
  file('/fixture/app/widgets.ts', 'export function list() {', `  return sql\`SELECT * FROM ${table}\`;`, '}');

describe('DDL in a Go string literal declares tables', () => {
  it('a Go CREATE TABLE puts the table and its columns in the resolution catalog', async () => {
    const resolution = await buildResolution([GO_MIGRATION], 'sqlite');
    const widgets = resolution.tables.filter((t) => t.name === 'widgets');
    expect(widgets).toHaveLength(1);
    expect(widgets[0].columns.map((c) => c.name)).toEqual(['id', 'org_id', 'name']);
  });

  it('a query on the Go-declared table gets no unknown-table finding; an undeclared one does', async () => {
    const declared = await runSchemaSlice([GO_MIGRATION, TS_QUERY('widgets')], {}, 'sqlite');
    expect(declared.filter((f) => f.ruleId === 'unknown-table')).toEqual([]);
    const ghost = await runSchemaSlice([GO_MIGRATION, TS_QUERY('ghosts')], {}, 'sqlite');
    expect(ghost.filter((f) => f.ruleId === 'unknown-table').map((f) => f.message).join('\n')).toContain("'ghosts'");
  });

  it('an all-Go repo: a Go query on the Go-declared table is clean; on an undeclared one, unknown-table', async () => {
    const goQuery = (table: string): InputFile =>
      file(
        '/fixture/store/widgets.go',
        'package store',
        '',
        'import "database/sql"',
        '',
        'func List(db *sql.DB) (*sql.Rows, error) {',
        `\treturn db.Query("SELECT id, name FROM ${table} WHERE org_id = ?", 1)`,
        '}',
      );
    const declared = await runSchemaSlice([GO_MIGRATION, goQuery('widgets')], {}, 'sqlite');
    expect(declared.filter((f) => f.ruleId === 'unknown-table')).toEqual([]);
    const ghost = await runSchemaSlice([GO_MIGRATION, goQuery('ghosts')], {}, 'sqlite');
    expect(ghost.filter((f) => f.ruleId === 'unknown-table').map((f) => [f.file, f.message.includes("'ghosts'")])).toEqual([
      ['/fixture/store/widgets.go', true],
    ]);
  });

  it('a Go interpreted string holding DROP TABLE makes a later query a stale-table-reference', async () => {
    // A surviving table keeps the catalog non-empty: an empty catalog fails open.
    const create = file(
      '/fixture/migrations/001_legacy.go',
      MIGRATIONS_PKG,
      '',
      'const up = `CREATE TABLE legacy (id INTEGER PRIMARY KEY); CREATE TABLE widgets (id INTEGER PRIMARY KEY)`',
    );
    const drop = file('/fixture/migrations/002_drop_legacy.go', MIGRATIONS_PKG, '', 'const up = "DROP TABLE legacy"');
    const findings = await runSchemaSlice([create, drop, TS_QUERY('legacy')], {}, 'sqlite');
    expect(findings.filter((f) => f.ruleId === 'stale-table-reference').map((f) => f.message)).toEqual([
      'legacy was dropped in 002_drop_legacy.go and was not recreated.',
    ]);
  });

  it('a table declared in both a .sql migration and a Go string is one catalog entry, with no duplicate findings', async () => {
    const sqlMigration = file('/fixture/migrations/001_widgets.sql', 'CREATE TABLE widgets (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, name TEXT);');
    const resolution = await buildResolution([sqlMigration, GO_MIGRATION], 'sqlite');
    expect(resolution.tables.filter((t) => t.name === 'widgets')).toHaveLength(1);
    const findings = await runSchemaSlice([sqlMigration, GO_MIGRATION, TS_QUERY('widgets')], {}, 'sqlite');
    expect(findings).toEqual([]);
  });

  it('a Go file whose strings hold no DDL declares nothing', async () => {
    const plain = file('/fixture/app/main.go', 'package main', '', 'const greeting = "CREATE a table of contents"');
    const resolution = await buildResolution([plain], 'sqlite');
    expect(resolution.tables).toEqual([]);
  });
});
