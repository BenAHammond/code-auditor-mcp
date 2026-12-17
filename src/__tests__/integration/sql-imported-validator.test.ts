/**
 * A TypeScript value checked by a validator imported from another module is
 * judged by what that module's function does, never by its name: a function
 * that throws unless the value is identifier text clears the value for SQL
 * (sql-injection-risk and dynamic-sql-construction alike); one that does not
 * check, however it is named, leaves the finding. A full run and a run scoped
 * to the query file alone agree.
 *
 * Integration suite — runs the built CLI on a temporary project.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');

/** Run the CLI with `args` in `cwd`; returns its exit code and stdout. The
 *  fixture has critical findings on purpose, so a nonzero exit is expected. */
function run(cwd: string, args: string[]): { status: number; stdout: string } {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd = process.execPath;
  let argv = [dist];
  try {
    accessSync(dist);
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  try {
    const stdout = execFileSync(cmd, [...argv, ...args], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CODE_AUDITOR_TELEMETRY: '0', XDG_CACHE_HOME: path.join(cwd, '..', 'cache'), CODE_AUDITOR_DATA_DIR: path.join(cwd, '..', 'data') },
    });
    return { status: 0, stdout };
  } catch (e) {
    const err = e as { status?: number; stdout?: string };
    return { status: err.status ?? 1, stdout: err.stdout ?? '' };
  }
}

type Violation = { file: string; rule?: string; line: number };

const GUARDS = `/** Throws unless every name is an identifier. */
export function assertTable(...names: string[]): void {
  for (const n of names) if (!/^[a-z_]+$/.test(n)) throw new Error(n);
}

/** Checks nothing about the text. */
export function ensureTable(t: string): boolean {
  return t.length > 0;
}
`;

const REEXPORT = `export { assertTable } from './guards';\n`;

const REGISTRY = `const TABLES: Record<string, { ttl: number }> = {
  jobs: { ttl: 60 },
  'events': { ttl: 30 },
};

export function getConfig(table: string): { ttl: number } {
  const cfg = TABLES[table];
  if (!cfg) throw new Error('table is not registered');
  return cfg;
}

/** Throws unless the table is registered. */
export function assertRegistered(table: string): void {
  getConfig(table);
}
`;

const REPO = `import mysql from 'mysql2/promise';
import { assertTable, ensureTable } from './guards';
import * as g from './guards';
import { assertTable as viaReexport } from './reexport';
import { assertRegistered } from './registry';

const pool = await mysql.createPool({ host: 'localhost', user: 'u', password: 'p', database: 'd' });

/** Validated by an imported function that checks identifier text. */
export async function purgeChecked(table: string) {
  assertTable(table);
  await pool.query('DELETE FROM ' + table);
}

/** The same validator, through a namespace import. */
export async function purgeNamespace(table: string) {
  g.assertTable(table);
  await pool.query('DELETE FROM ' + table);
}

/** The same validator, through a re-exporting module. */
export async function purgeReexported(table: string) {
  viaReexport(table);
  await pool.query('DELETE FROM ' + table);
}

/** Checked against a registry of constant table names. */
export async function purgeRegistered(table: string) {
  assertRegistered(table);
  await pool.query('DELETE FROM ' + table);
}

/** Named like a guard; checks nothing. */
export async function purgeNamedOnly(table: string) {
  ensureTable(table);
  await pool.query('DELETE FROM ' + table);
}
`;

type Hit = { rule: string; fn: string };

/** The (rule, enclosing function) pairs of the SQL findings in repo.ts. */
function sqlHits(violations: readonly Violation[], repoSource: string): Hit[] {
  const lines = repoSource.split('\n');
  const fnAt = (line: number) => {
    for (let i = line - 1; i >= 0; i--) {
      const m = /export async function (\w+)/.exec(lines[i] ?? '');
      if (m) return m[1];
    }
    return 'top-level';
  };
  return violations
    .filter((v) => path.basename(v.file) === 'repo.ts' && (v.rule === 'sql-injection-risk' || v.rule === 'dynamic-sql-construction'))
    .map((v) => ({ rule: v.rule!, fn: fnAt(v.line) }));
}

describe('SQL values checked by an imported validator', () => {
  let dir: string;
  let full: Hit[];
  let scoped: Hit[];

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-imported-guard-')));
    const proj = path.join(dir, 'proj');
    mkdirSync(path.join(proj, 'src'), { recursive: true });
    writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'p', type: 'module', dependencies: { mysql2: '*' } }));
    writeFileSync(path.join(proj, 'src/guards.ts'), GUARDS);
    writeFileSync(path.join(proj, 'src/reexport.ts'), REEXPORT);
    writeFileSync(path.join(proj, 'src/registry.ts'), REGISTRY);
    writeFileSync(path.join(proj, 'src/repo.ts'), REPO);
    const out = path.join(dir, 'full');
    run(proj, ['audit', '--path', '.', '--format', 'json', '--output', out]);
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    full = sqlHits(
      Object.values(report.analyzerResults as Record<string, { violations?: Violation[] }>).flatMap((r) => r.violations ?? []),
      REPO,
    );
    // The scoped run parses repo.ts alone; guards.ts and reexport.ts are outside it.
    const changed = run(proj, ['changed', '--json', '-p', '.', 'src/repo.ts']);
    expect(changed.status).toBe(2);
    scoped = sqlHits((JSON.parse(changed.stdout) as { violations: Violation[] }).violations, REPO);
  }, 240_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const rulesFor = (hits: Hit[], fn: string) => hits.filter((h) => h.fn === fn).map((h) => h.rule).sort();

  it('a function named like a guard that checks nothing leaves both findings', () => {
    expect(rulesFor(full, 'purgeNamedOnly')).toEqual(['dynamic-sql-construction', 'sql-injection-risk']);
  });

  it('an imported validator that checks identifier text clears both', () => {
    expect(rulesFor(full, 'purgeChecked')).toEqual([]);
  });

  it('through a namespace import', () => {
    expect(rulesFor(full, 'purgeNamespace')).toEqual([]);
  });

  it('through a re-exporting module', () => {
    expect(rulesFor(full, 'purgeReexported')).toEqual([]);
  });

  it('an imported check against a registry of constant names clears both', () => {
    expect(rulesFor(full, 'purgeRegistered')).toEqual([]);
  });

  it('a run scoped to the query file agrees with the full run', () => {
    expect(scoped.map((h) => `${h.fn}:${h.rule}`).sort()).toEqual(full.map((h) => `${h.fn}:${h.rule}`).sort());
  });
});
