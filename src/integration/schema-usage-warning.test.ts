/**
 * The cross-domain "no schema usage" warning is decided from the run's own
 * facts. A fresh audit (empty index) of code that queries its tables must not
 * print it; it used to read the index before the run had written anything.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const DIST_CLI = join(__dirname, '..', '..', 'dist', 'cli.js');
const WARNING = 'cross-domain: this run found no SQL';
const dirs: string[] = [];

/** Audit a fresh project (its own empty data dir); return stderr. */
function auditStderr(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ca-su-warn-'));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const run = spawnSync('node', [DIST_CLI, 'audit', '--path', dir, '-f', 'json', '-o', dir], {
    cwd: dir,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, CODE_AUDITOR_DATA_DIR: join(dir, '.data'), CODE_AUDITOR_TELEMETRY: '0' },
  });
  expect(run.status).toBe(0);
  return run.stderr;
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('cross-domain schema-usage warning', () => {
  it('a fresh audit of code that queries its tables does not warn', () => {
    const stderr = auditStderr({
      'package.json': JSON.stringify({ name: 'p', dependencies: { pg: '^8.11.0' } }),
      'schema.sql': 'CREATE TABLE widgets (id TEXT PRIMARY KEY, name TEXT);\n',
      'src/db.ts': "import { Pool } from 'pg';\nexport const pool = new Pool();\n",
      'src/widgets.ts':
        "import { pool } from './db';\n" +
        "export async function addWidget(id: string, name: string) {\n" +
        "  await pool.query('INSERT INTO widgets (id, name) VALUES ($1, $2)', [id, name]);\n" +
        "}\n" +
        "export async function getWidget(id: string) {\n" +
        "  return pool.query('SELECT name FROM widgets WHERE id = $1', [id]);\n" +
        "}\n",
    });
    expect(stderr).not.toContain(WARNING);
    expect(stderr).not.toContain('requires schema_usage');
  });

  it('a project with no SQL says why the table-level rules had nothing to judge', () => {
    const stderr = auditStderr({
      'package.json': JSON.stringify({ name: 'p' }),
      'src/math.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
    });
    expect(stderr).toContain(WARNING);
  });
});
