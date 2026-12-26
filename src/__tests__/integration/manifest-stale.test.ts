/**
 * The manifest staleness self-check, through the real CLI: each registered
 * language's package ecosystem compares its database-package list with the
 * project's manifest, and every listed package the project does not declare is
 * a `manifest-stale` diagnostic (never a finding). A package built into the
 * toolchain (Go's standard library, a `node:` or `bun:` built-in) and an import
 * path inside a required Go module need no declaration and are never stale. An
 * ecosystem whose manifest is absent reports nothing.
 *
 * Integration suite: runs the CLI in-process on a temporary project.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

type Diagnostic = { kind?: string; file?: string; details?: { ecosystem?: string; package?: string } };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Audit a project holding `files`; returns its manifest-stale diagnostics. */
async function staleIn(files: Record<string, string>): Promise<Diagnostic[]> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-manifest-')));
  dirs.push(dir);
  const proj = path.join(dir, 'proj');
  mkdirSync(path.join(proj, 'src'), { recursive: true });
  writeFileSync(path.join(proj, 'src/index.ts'), '/** One. */\nexport const ONE = 1;\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(proj, name), text);
  const out = path.join(dir, 'out');
  const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(dir, 'data') });
  expect([0, 2]).toContain(exitCode);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  return ((report.metadata?.diagnostics ?? []) as Diagnostic[]).filter((d) => d.kind === 'manifest-stale');
}

const packagesOf = (found: Diagnostic[], ecosystem: string): string[] =>
  found.filter((d) => d.details?.ecosystem === ecosystem).map((d) => d.details?.package ?? '');

describe('manifest-stale diagnostics', () => {
  it('names each listed npm database package the package.json does not declare, and none it does', async () => {
    const found = await staleIn({ 'package.json': JSON.stringify({ name: 'm', dependencies: { pg: '1' }, devDependencies: { knex: '1' } }) });
    const npm = packagesOf(found, 'ts');
    expect(npm).not.toContain('pg');
    expect(npm).not.toContain('knex');
    expect(npm).toContain('mysql2');
    expect(npm).not.toContain('node:sqlite');
    expect(npm).not.toContain('bun:sqlite');
    expect(found.every((d) => d.file?.endsWith('package.json'))).toBe(true);
    expect(packagesOf(found, 'go')).toEqual([]);
  }, 120_000);

  it('reads go.mod requires (single-line and block form) for the Go list', async () => {
    const goMod = 'module example.com/m\n\ngo 1.22\n\nrequire github.com/jackc/pgx/v5 v5.5.0\n\nrequire (\n\tgithub.com/lib/pq v1.10.9\n)\n';
    const found = await staleIn({ 'go.mod': goMod });
    const go = packagesOf(found, 'go');
    expect(go).not.toContain('github.com/jackc/pgx/v5');
    expect(go).not.toContain('github.com/lib/pq');
    // Standard library, and a package of the required pgx/v5 module: provided.
    expect(go).not.toContain('database/sql');
    expect(go).not.toContain('github.com/jackc/pgx/v5/pgxpool');
    // A listed module the project does not require is still stale.
    expect(go).toContain('github.com/jackc/pgx/v4');
    expect(go).toContain('entgo.io/ent');
    expect(packagesOf(found, 'ts')).toEqual([]);
  }, 120_000);
});
