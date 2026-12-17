/**
 * The Lua module graph, end to end through the CLI — the card's criteria as a
 * user meets them: a whole-repository `code-audit audit` over a WoW addon (its
 * `.toc` and `.xml` load list decide what is referenced), `code-audit search
 * "dep:lib.b"` over a plain-Lua `require` project, and `code-audit search
 * "calls:Method.perKill"` across files through the addon namespace, and the
 * circular-dependency reading over the addon's namespace and require edges.
 *
 * Fixtures: test-fixtures/lua/graph (Logic/Wire.lua, Logic/Method.lua,
 * Value.lua and Prices.lua copied unchanged from BenAHammond/mobster@017f25b) and
 * test-fixtures/lua/require, copied to a temp dir per test.
 *
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { accessSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  partiallyAnalyzed: number;
  dropped: number;
  reasons: Record<string, { count: number; files: Array<{ filePath: string; reason?: string; ext?: string; partial?: boolean }> }>;
}

function auditJson(dir: string): { run: ReturnType<typeof cli>; report: any; accounting: Accounting } {
  const out = path.join(dir, '.ca-out');
  const run = cli(['audit', '--path', '.', '--format', 'json', '--output', out, '--explain-skipped'], dir);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
  return { run, report, accounting: report.metadata.fileAccounting as Accounting };
}


function unreferenced(report: any, dir: string): string[] {
  const dg = report.analyzerResults['dependency-graph'];
  return (dg?.violations ?? [])
    .filter((v: any) => v.rule === 'unreferenced-module')
    .map((v: any) => path.relative(dir, v.file))
    .sort();
}

function cycles(report: any): string[] {
  const dg = report.analyzerResults['dependency-graph'];
  return (dg?.violations ?? []).filter((v: any) => v.rule === 'circular-dependency').map((v: any) => v.message);
}

function search(query: string, dir: string): any {
  const run = cli(['search', query, '--json', '--limit', '50'], dir);
  expect(run.exitCode, run.stderr).toBe(0);
  return JSON.parse(run.stdout);
}

describe('Lua module graph — CLI end to end', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-lua-graph-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('loader files the module graph reads count as partially analyzed; an unread one stays dropped', () => {
    cpSync(path.join(FIXTURES, 'graph'), dir, { recursive: true });
    // A .toc in a directory holding no Lua file: no addon loader reads it.
    mkdirSync(path.join(dir, 'Docs'));
    writeFileSync(path.join(dir, 'Docs/notes.toc'), '## Title: notes\n');
    const { run, accounting } = auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    const unknown = accounting.reasons['extension not known']?.files ?? [];
    const state = (f: { partial?: boolean }) => (f.partial ? 'partial' : 'dropped');
    expect(Object.fromEntries(unknown.map((f) => [path.relative(dir, f.filePath), state(f)]))).toEqual({
      'Embeds.xml': 'partial',
      'Graph.toc': 'partial',
      'Docs/notes.toc': 'dropped',
    });
    expect(run.stdout + run.stderr).toContain('1 of 10 files not analyzed (extension not known)');
    expect(accounting.partiallyAnalyzed).toBe(2);
    expect(accounting.analyzed + accounting.partiallyAnalyzed + accounting.dropped).toBe(accounting.touched);
  });

  it('TOC-listed file is referenced / Orphan file reported: the .toc and its .xml decide, not require', () => {
    cpSync(path.join(FIXTURES, 'graph'), dir, { recursive: true });
    const { run, report } = auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    // Logic/Wire.lua is listed and required by nobody; Libs/Lib.lua is loaded by
    // Embeds.xml, which the .toc lists. Only the file no manifest names is reported.
    expect(unreferenced(report, dir)).toEqual(['Extra/Orphan.lua']);
  });

  it('require resolved: search "dep:lib.b" returns a.lua, and a required module is referenced', () => {
    cpSync(path.join(FIXTURES, 'require'), dir, { recursive: true });
    const { run, report } = auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(unreferenced(report, dir)).toEqual(['lib/unused.lua']);

    const res = search('dep:lib.b', dir);
    expect(res.functions.map((f: any) => [path.relative(dir, f.filePath), f.name])).toEqual([['a.lua', 'main']]);
  });

  it('Callers through the namespace: search "calls:Method.perKill" returns the Value.lua:89 call site', () => {
    cpSync(path.join(FIXTURES, 'graph'), dir, { recursive: true });
    expect(auditJson(dir).run.exitCode).toBe(0);

    const res = search('calls:Method.perKill', dir);
    const callers = res.functions.map((f: any) => [path.relative(dir, f.filePath), f.name]).sort();
    // Value.lua writes `Method.perKill` after `local Method = ns.Method`; Report.lua
    // reaches it as `addon.Method.perKill` and through `local Calc = addon.Method`.
    expect(callers).toEqual([['Report.lua', 'report'], ['Value.lua', 'Value.mob']]);

    const mob = res.functions.find((f: any) => f.name === 'Value.mob');
    const sites = mob.metadata.callSites.filter((c: any) => c.callee === 'Method.perKill');
    expect(sites).toEqual([{ callee: 'Method.perKill', line: 89 }]);
    expect(readFileSync(path.join(dir, 'Value.lua'), 'utf8').split('\n')[88]).toContain('Method.perKill(');
  });

  it('index sync reads the same edges: calls:Method.perKill finds both callers', () => {
    cpSync(path.join(FIXTURES, 'graph'), dir, { recursive: true });
    const sync = cli(['index', 'sync', '--path', dir], dir);
    expect(sync.exitCode, sync.stderr).toBe(0);
    const res = search('calls:Method.perKill', dir);
    expect(res.functions.map((f: any) => f.name).sort()).toEqual(['Value.mob', 'report']);
  });

  it('Namespace cycle reported: Prices.lua ↔ Value.lua through the addon namespace', () => {
    cpSync(path.join(FIXTURES, 'graph'), dir, { recursive: true });
    const { run, report } = auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    // Prices.lua:101 calls ns.Value.invalidate(); Value.lua:37 hands out ns.Prices.value
    // as the method's price function. Method.lua is used by both and uses neither.
    expect(cycles(report)).toEqual(['Prices.lua → Value.lua']);
  });

  it('Acyclic addon clean: namespace and require edges with no loop report no cycle', () => {
    cpSync(path.join(FIXTURES, 'graph'), dir, { recursive: true });
    rmSync(path.join(dir, 'Prices.lua'));
    cpSync(path.join(FIXTURES, 'require'), path.join(dir, 'req'), { recursive: true });
    const { run, report } = auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(cycles(report)).toEqual([]);
  });
});
