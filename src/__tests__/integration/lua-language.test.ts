/**
 * Lua language support, end to end through the CLI — the card's criteria in
 * the shape a user meets them: `code-audit audit --explain-skipped` over a Lua
 * addon, `code-audit search "lang:lua"`, and a tree with one broken file.
 *
 * Fixtures: test-fixtures/lua/addon (modeled on BenAHammond/mobster@017f25b)
 * and test-fixtures/lua/broken, copied to a temp dir per test so the audit's
 * own output and index never land in the repository.
 *
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { accessSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');
const FIXTURES = path.join(APP, 'test-fixtures/lua');

function withoutDataDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CODE_AUDITOR_DATA_DIR: _drop, ...rest } = env;
  return rest;
}

function cli(args: string[], cwd: string): { stdout: string; stderr: string; exitCode: number } {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd: string;
  let argv: string[];
  try {
    accessSync(dist);
    cmd = process.execPath;
    argv = [dist, ...args];
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts'), ...args];
  }
  try {
    const stdout = execFileSync(cmd, argv, {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
      // The index goes under the temp dir. XDG_CACHE_HOME, not
      // CODE_AUDITOR_DATA_DIR: with the latter, `audit` writes the per-project
      // `projects/<hash>/index.db` while `search` (no project root) reads the
      // top-level `index.db`, so a search would read an empty index.
      env: { ...withoutDataDir(process.env), XDG_CACHE_HOME: path.join(cwd, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: err.status ?? 1 };
  }
}

interface Accounting {
  touched: number;
  analyzed: number;
  dropped: number;
  reasons: Record<string, { count: number; files: Array<{ filePath: string; reason?: string; ext?: string }> }>;
}

function auditJson(dir: string): { run: ReturnType<typeof cli>; report: any; accounting: Accounting } {
  const out = path.join(dir, '.ca-out');
  const run = cli(['audit', '--path', '.', '--format', 'json', '--output', out, '--explain-skipped'], dir);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
  return { run, report, accounting: report.metadata.fileAccounting as Accounting };
}

describe('Lua language support — CLI end to end', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ca-lua-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('Lua is audited: no .lua file is skipped and every .lua file counts as analyzed', () => {
    cpSync(path.join(FIXTURES, 'addon'), dir, { recursive: true });
    const { run, accounting } = auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);

    const skipped = accounting.reasons['extension not known']?.files ?? [];
    expect(skipped.filter((f) => f.filePath.endsWith('.lua'))).toEqual([]);
    // The .toc is still an unknown extension — stated, not hidden.
    expect(skipped.map((f) => path.basename(f.filePath))).toEqual(['Mobster.toc']);

    const droppedLua = Object.values(accounting.reasons)
      .flatMap((r) => r.files)
      .filter((f) => f.filePath.endsWith('.lua'));
    expect(droppedLua).toEqual([]);
    expect(accounting.analyzed).toBe(2); // Store.lua + Logic/Entries.lua

    // The console panel line counts them as analyzed and lists no .lua skip.
    expect(run.stdout).toMatch(/\b2 analyzed\b/);
    expect(run.stdout).not.toMatch(/\.lua \(\d+\)/);
  });

  it('Functions indexed: search "lang:lua" returns dotted and colon names', () => {
    cpSync(path.join(FIXTURES, 'addon'), dir, { recursive: true });
    expect(auditJson(dir).run.exitCode).toBe(0);
    const search = cli(['search', 'lang:lua', '--json', '--limit', '50'], dir);
    expect(search.exitCode, search.stderr).toBe(0);
    const res = JSON.parse(search.stdout);
    const names = (res.functions as Array<{ name: string; language: string }>).map((f) => f.name).sort();
    expect(names).toEqual([
      'Entries.merge', 'Entries.new', 'Entries.valid', 'Format.line',
      'Store.count', 'Store.merge', 'Store:reset', 'changed', 'validCounts',
    ]);
    expect(new Set(res.functions.map((f: any) => f.language))).toEqual(new Set(['lua']));

    // Doc comments read: the `---` block is Store.merge's documentation.
    const merge = res.functions.find((f: any) => f.name === 'Store.merge');
    expect(merge.jsDoc.description).toContain('Keeps the incoming entry when its version is higher');
    expect(res.functions.find((f: any) => f.name === 'Store:reset').jsDoc.description).toBe('');
  });

  it('Broken file isolated: the broken file is reported at its line, the rest analyzed', () => {
    cpSync(path.join(FIXTURES, 'broken'), dir, { recursive: true });
    const { run, report, accounting } = auditJson(dir);
    // Spec 32: a run with an unparsed file is incomplete and exits non-zero.
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toMatch(/Broken\.lua — Lua syntax error at line 10:\d+/);

    const unparsed = report.metadata.unparsedFiles as Array<{ filePath: string; reason: string }>;
    expect(unparsed.map((u) => path.basename(u.filePath))).toEqual(['Broken.lua']);
    expect(unparsed[0].reason).toMatch(/^Lua syntax error at line 10:\d+: unexpected keyword "end"/);
    expect(accounting.reasons['parse failed']?.count).toBe(1);
    expect(accounting.analyzed).toBe(2); // Good.lua + Other.lua
  });
});
