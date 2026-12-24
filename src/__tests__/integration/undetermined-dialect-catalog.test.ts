/**
 * Without a SQL dialect no migration is read, so the table catalog is empty
 * and unknown-table cannot judge a reference. Two declared drivers naming
 * different dialects leave it undetermined: the audit then says why the
 * catalog rules abstain and which setting settles it, instead of reading the
 * empty catalog as clean. Naming the dialect restores the verdict.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit } from '../../auditRunner.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';

type Violation = { rule?: string; file: string; line?: number; message: string };
type Diagnostic = { kind?: string; message?: string; file?: string };
type Result = { analyzerResults?: Record<string, { violations?: Violation[] }>; metadata?: { diagnostics?: Diagnostic[] } };

/** A Go store reading a table no migration creates. */
const STORE = `package store

import "database/sql"

// Versions lists the applied versions.
func Versions(db *sql.DB) (*sql.Rows, error) {
\treturn db.Query("SELECT version FROM no_such_table")
}
`;

/** The unknown-table findings of a result, as table names. */
const unknownTables = (result: Result): string[] =>
  Object.values(result.analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .filter((v) => v.rule === 'unknown-table')
    .map((v) => /unknown table '([^']+)'/.exec(v.message)?.[1] ?? v.message);

/** The diagnostics saying the dialect is undetermined. */
const dialectDiagnostics = (result: Result): Diagnostic[] =>
  (result.metadata?.diagnostics ?? []).filter((d) => d.kind === 'cannot-fire' && (d.message ?? '').includes('dialect undetermined'));

let dir = '';

/**
 * A Go backend on PostgreSQL beside a root package.json declaring SQLite.
 * @param config The project's .codeauditor.json, or none.
 * @returns The project root.
 */
function project(config?: Record<string, unknown>): string {
  const root = realpathSync(mkdtempSync(join(dir, 'p-')));
  mkdirSync(join(root, 'backend', 'migrations'), { recursive: true });
  mkdirSync(join(root, 'backend', 'store'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tools', dependencies: { 'better-sqlite3': '^11.0.0' } }));
  writeFileSync(join(root, 'backend', 'go.mod'), 'module example.com/app\n\ngo 1.22\n\nrequire github.com/lib/pq v1.10.9\n');
  writeFileSync(join(root, 'backend', 'migrations', '001_results.sql'), 'CREATE TABLE pdp_results (id integer PRIMARY KEY, commodity text);\n');
  writeFileSync(join(root, 'backend', 'store', 'versions.go'), STORE);
  if (config) writeFileSync(join(root, '.codeauditor.json'), JSON.stringify(config));
  return root;
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-undetermined-dialect-')));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('unknown-table when the SQL dialect is undetermined', () => {
  it('two drivers naming different dialects: no verdict, and one diagnostic naming them and databaseType', async () => {
    const result = (await runAudit({ projectRoot: project(), writeToLedger: false } as never)) as Result;
    expect(unknownTables(result)).toEqual([]);
    const diagnostics = dialectDiagnostics(result);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain('sqlite via better-sqlite3; postgresql via github.com/lib/pq');
    expect(diagnostics[0].message).toContain('unknown-table, stale-table-reference');
    expect(diagnostics[0].message).toContain('Set `databaseType`');
  });

  it('databaseType names the dialect: the reference is judged and nothing is said about the dialect', async () => {
    const result = (await runAudit({ projectRoot: project({ databaseType: 'postgresql' }), writeToLedger: false } as never)) as Result;
    expect(unknownTables(result)).toEqual(['no_such_table']);
    expect(dialectDiagnostics(result)).toEqual([]);
  });
});
