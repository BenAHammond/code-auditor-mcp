/**
 * Packages resolve the way Node resolves them, past the audit root: a bare
 * import from the importing file up to the filesystem root, and declared
 * dependencies from the nearest package.json (the package scope). Auditing a
 * subdirectory (`--path src`, or one workspace package) must not turn every
 * declared, installed package into an unknown, possibly-DB receiver.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const DIST_CLI = join(__dirname, '..', '..', 'dist', 'cli.js');
const dirs: string[] = [];

/** Write files under a fresh workspace, audit its `app/` subdirectory, return the report. */
function auditApp(files: Record<string, string>): any {
  const root = mkdtempSync(join(tmpdir(), 'ca-hoisted-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const app = join(root, 'app');
  const run = spawnSync('node', [DIST_CLI, 'audit', '--path', app, '-f', 'json', '-o', app], {
    cwd: app,
    encoding: 'utf-8',
    timeout: 60_000,
    env: { ...process.env, CODE_AUDITOR_DATA_DIR: join(root, '.data'), CODE_AUDITOR_TELEMETRY: '0' },
  });
  expect(run.status).toBe(0);
  return JSON.parse(readFileSync(join(app, 'audit-report.json'), 'utf-8'));
}

/** The cannot-fire diagnostics whose receiver is `chalk`. */
function chalkSites(report: any): any[] {
  const out: any[] = [];
  const walk = (n: any): void => {
    if (!n || typeof n !== 'object') return;
    if (n.kind === 'cannot-fire' && n.details?.receiver === 'chalk') out.push(n);
    for (const v of Object.values(n)) walk(v);
  };
  walk(report);
  return out;
}

// No app/package.json: the audited directory is `src/`-like, and the
// declaring package.json sits above it.
const APP = {
  'app/src/log.ts': "import chalk from 'chalk';\nexport function heading(): void {\n  console.log(chalk.gray('── Skipped files ──'));\n}\n",
};

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('bare import resolution above the audit root', () => {
  it('a package declared and installed above the audited directory is not a DB receiver', () => {
    const report = auditApp({
      ...APP,
      'package.json': JSON.stringify({ name: 'workspace', dependencies: { chalk: '^5.0.0' } }),
      'node_modules/chalk/package.json': JSON.stringify({ name: 'chalk', version: '5.0.0', types: 'index.d.ts' }),
      'node_modules/chalk/index.d.ts': 'declare const chalk: { gray(text: string): string };\nexport default chalk;\n',
    });
    expect(chalkSites(report)).toEqual([]);
  });

  it('a package declared and installed nowhere up the tree is still an unproven site', () => {
    expect(chalkSites(auditApp(APP)).length).toBe(1);
  });
});
