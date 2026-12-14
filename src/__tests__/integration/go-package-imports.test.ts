/**
 * Go package imports in the import graph, end to end through the CLI. A Go import
 * names a package directory under the module declared in go.mod, so every file of
 * an imported package has an importer; `package main` files are entry points; a
 * package nothing imports is still reported unreferenced.
 *
 * Fixture: test-fixtures/go/modules (module example.com/app), copied to a temp dir.
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');
const FIXTURE = path.join(APP, 'test-fixtures/go/modules');

function audit(cwd: string, out: string): number {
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
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
      env: { ...process.env, CODE_AUDITOR_DATA_DIR: path.join(cwd, '.ca-data'), CODE_AUDITOR_TELEMETRY: '0', NO_COLOR: '1' },
    });
    return 0;
  } catch (err: any) {
    return err.status ?? 1;
  }
}

describe('Go package imports resolve through go.mod', () => {
  let dir: string;
  let unreferenced: string[];

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-go-modules-')));
    const proj = path.join(dir, 'proj');
    cpSync(FIXTURE, proj, { recursive: true });
    const out = path.join(dir, 'out');
    const exit = audit(proj, out);
    expect([0, 2]).toContain(exit);
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    unreferenced = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; file: string }> }>)
      .flatMap((r) => r.violations ?? [])
      .filter((v) => v.rule === 'unreferenced-module')
      .map((v) => path.relative(proj, v.file))
      .sort();
  }, 120_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('imported package not reported: no finding names pkg/store/a.go, pkg/store/b.go or main.go', () => {
    expect(unreferenced).not.toContain('pkg/store/a.go');
    expect(unreferenced).not.toContain('pkg/store/b.go');
    expect(unreferenced).not.toContain('main.go');
  });

  it('vendored package not reported: main.go imports github.com/x/y, served from vendor/', () => {
    expect(unreferenced).not.toContain('vendor/github.com/x/y/y.go');
  });

  it('unimported package still reported: exactly one finding, naming pkg/dead/dead.go', () => {
    expect(unreferenced).toEqual(['pkg/dead/dead.go']);
  });
});
