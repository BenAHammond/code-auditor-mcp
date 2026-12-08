/**
 * The dependency graph has no built-in test-file rule: which files it reads is
 * decided by the project configuration alone (`.codeauditor.json`
 * `excludePaths`, applied at file discovery) — end to end through the CLI.
 *
 * - With `excludePaths: []`, `inspect.ts` and `a.spec.ts` importing each other
 *   are both in the graph, and their cycle is reported. The project is checked
 *   out under `latest/` (a "test" substring above it) on purpose.
 * - With `excludePaths` listing a spec glob, the spec file is never discovered,
 *   so it is not in the graph and no cycle through it is reported: leaving test
 *   files out is configuration's job.
 *
 * The guard names `**\/*.spec.ts` explicitly rather than relying on the default
 * list: the defaults' brace globs (`**\/*.spec.{ts,tsx,js,jsx}`) do not match in
 * discovery's `globToRegex` today, and with no `.codeauditor.json` at all the
 * defaults are not applied — both tracked separately, outside this card.
 *
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { accessSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');

function withoutDataDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CODE_AUDITOR_DATA_DIR: _drop, ...rest } = env;
  return rest;
}

function audit(dir: string): any {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd: string;
  let argv: string[];
  try {
    accessSync(dist);
    cmd = process.execPath;
    argv = [dist];
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  const out = path.join(dir, '.ca-out');
  try {
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
      env: { ...withoutDataDir(process.env), XDG_CACHE_HOME: path.join(dir, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
    });
  } catch {
    // A non-zero exit (findings) still writes the report; reading it decides.
  }
  return JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
}

/** Two modules that import and call each other — a 2-cycle. */
function writeCycle(dir: string, a: { file: string; fn: string }, b: { file: string; fn: string }): void {
  const mod = (self: { fn: string }, other: { file: string; fn: string }) =>
    `import { ${other.fn} } from './${path.basename(other.file).replace(/\.ts$/, '.js')}';\n\n` +
    `export function ${self.fn}(depth: number): number {\n` +
    `  if (depth <= 0) return 0;\n` +
    `  return ${other.fn}(depth - 1) + 1;\n` +
    `}\n`;
  write(dir, a.file, mod(a, b));
  write(dir, b.file, mod(b, a));
}

function graphViolations(report: any, dir: string): Array<{ rule: string; file: string; message: string }> {
  return (report.analyzerResults['dependency-graph']?.violations ?? []).map((v: any) => ({
    rule: v.rule,
    file: path.relative(dir, v.file),
    message: v.message,
  }));
}

describe('dependency graph — configuration alone decides which files it reads (CLI end to end)', () => {
  let base: string;
  let dir: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-graph-config-')));
    // The checkout itself sits under `latest/` — a "test" substring above the project.
    dir = path.join(base, 'latest', 'proj');
    mkdirSync(dir, { recursive: true });
    write(dir, 'package.json', '{"name":"proj","type":"module"}\n');
    writeCycle(dir, { file: 'src/inspect.ts', fn: 'inspect' }, { file: 'src/a.spec.ts', fn: 'alpha' });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('with excludePaths: [], inspect.ts and a.spec.ts importing each other produce a circular-dependency reading', () => {
    write(dir, '.codeauditor.json', JSON.stringify({ excludePaths: [] }) + '\n');
    const cycles = graphViolations(audit(dir), dir).filter(v => v.rule === 'circular-dependency');
    expect(cycles).toHaveLength(1);
    // The cycle path names both modules' functions, anchored in one of the two files.
    expect(cycles[0].message).toMatch(/\binspect\b/);
    expect(cycles[0].message).toMatch(/\balpha\b/);
    expect(['src/inspect.ts', 'src/a.spec.ts']).toContain(cycles[0].file);
  });

  it('with excludePaths listing the spec glob, the spec file is never discovered, so it is not in the graph', () => {
    write(dir, '.codeauditor.json', JSON.stringify({ excludePaths: ['**/*.spec.ts'] }) + '\n');
    const report = audit(dir);
    const violations = graphViolations(report, dir);
    expect(violations.filter(v => v.rule === 'circular-dependency')).toEqual([]);
    expect(violations.filter(v => v.file === 'src/a.spec.ts' || /\balpha\b/.test(v.message))).toEqual([]);
    // It was left out by the configuration, at discovery — the file accounting
    // records the prune against the configured glob.
    const pruned = report.metadata.fileAccounting.reasons['directory pruned']?.files ?? [];
    expect(pruned.map((f: any) => path.relative(dir, f.filePath))).toContain('src/a.spec.ts');
  });
});
