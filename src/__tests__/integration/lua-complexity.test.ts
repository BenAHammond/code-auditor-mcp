/**
 * Lua complexity and size readings, end to end through the CLI — the card's
 * criteria as a user meets them: `code-audit search "lang:lua complexity:>10"`
 * after an audit, and an audit with configured limits.
 *
 * Fixtures: test-fixtures/lua/complexity (files copied verbatim from
 * BenAHammond/mobster@017f25b, with luacheck 1.2.0's own readings pinned in
 * luacheck-561.txt) and test-fixtures/lua/short (functions under any limit).
 * Each test copies them to a temp dir so the audit's output and index never
 * land in the repository.
 *
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { accessSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');
const FIXTURES = path.join(APP, 'test-fixtures/lua');

function cli(args: string[], cwd: string): { stdout: string; stderr: string; exitCode: number } {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd = process.execPath;
  let argv = [dist, ...args];
  try {
    accessSync(dist);
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts'), ...args];
  }
  const { CODE_AUDITOR_DATA_DIR: _drop, ...env } = process.env;
  try {
    const stdout = execFileSync(cmd, argv, {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 90_000,
      // XDG_CACHE_HOME (not CODE_AUDITOR_DATA_DIR) so `audit` and `search`
      // read and write the same per-project index under the temp dir.
      env: { ...env, XDG_CACHE_HOME: path.join(cwd, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', exitCode: err.status ?? 1 };
  }
}

function audit(dir: string): { exitCode: number; stderr: string; report: any } {
  const out = path.join(dir, '.ca-out');
  const run = cli(['audit', '--path', '.', '--format', 'json', '--output', out], dir);
  return { ...run, report: JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8')) };
}

function search(dir: string, query: string): Array<{ name: string; filePath: string; startLine: number; complexity: number }> {
  const run = cli(['search', query, '--json', '--limit', '500'], dir);
  expect(run.exitCode, run.stderr).toBe(0);
  return JSON.parse(run.stdout).functions;
}

/** luacheck's pinned readings: `file:line` → complexity (column dropped —
 *  luacheck points at the `function` keyword, the index at the statement). */
function luacheckReadings(): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of readFileSync(path.join(FIXTURES, 'complexity/luacheck-561.txt'), 'utf8').split('\n')) {
    const m = /^(.+):(\d+):\d+ (\d+)$/.exec(line);
    if (m) out.set(`${m[1]}:${m[2]}`, Number(m[3]));
  }
  return out;
}

/** Every finding of the run, flattened from the per-analyzer results. */
function findings(report: any): Array<{ rule: string; file: string; line: number; message: string }> {
  return Object.values(report.analyzerResults as Record<string, { violations?: any[] }>).flatMap((a) => a.violations ?? []);
}

const LIMITS = {
  analyzerConfigs: { solid: { maxMethodComplexity: 10, maxLinesPerMethod: 40 } },
  rationales: {
    'solid.maxMethodComplexity': 'the addon holds functions to luacheck --max-cyclomatic-complexity 10',
    'solid.maxLinesPerMethod': 'addon functions stay short enough to read on one screen',
  },
};

describe('Lua complexity and size readings — CLI end to end', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-lua-cx-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('Complexity matches luacheck: search "lang:lua complexity:>10" returns luacheck\'s 16, Wire.deserialize at 17', () => {
    cpSync(path.join(FIXTURES, 'complexity'), dir, { recursive: true });
    expect(audit(dir).exitCode).toBe(0);
    const rel = (f: { filePath: string; startLine: number }) => `${path.relative(dir, f.filePath)}:${f.startLine}`;

    const luacheck = luacheckReadings();
    const overTen = [...luacheck].filter(([, c]) => c > 10).map(([at, c]) => `${at} ${c}`).sort();
    expect(overTen).toHaveLength(16);
    const hits = search(dir, 'lang:lua complexity:>10');
    expect(hits.map((f) => `${rel(f)} ${f.complexity}`).sort()).toEqual(overTen);
    expect(hits.find((f) => f.name === 'Wire.deserialize')!.complexity).toBe(17);
    // The anonymous callback luacheck counts is returned too.
    expect(hits.find((f) => rel(f) === 'Store.lua:188')!.name).toBe('<anonymous>');

    // Not only the tail: every function luacheck measures above 1 reads the same.
    const all = search(dir, 'lang:lua complexity:>1');
    expect(new Map(all.map((f) => [rel(f), f.complexity]))).toEqual(luacheck);
  });

  it('Size and complexity rules fire: a reading names the function and its measured value', () => {
    cpSync(path.join(FIXTURES, 'complexity'), dir, { recursive: true });
    writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify(LIMITS));
    const run = audit(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    const all = findings(run.report);

    const complexity = all.filter((v) => v.rule === 'solid/method-complexity');
    expect(complexity).toHaveLength(16);
    expect(complexity.map((v) => v.message)).toContain(
      'Function "Wire.deserialize" has cyclomatic complexity 17, exceeding the maximum of 10. Consider breaking it into smaller functions.',
    );
    expect(complexity.find((v) => v.file.endsWith('Store.lua') && v.line === 188)!.message).toMatch(/^Function "<anonymous>" has cyclomatic complexity 13,/);

    const size = all.filter((v) => v.rule === 'function-length');
    expect(size.map((v) => `${path.relative(dir, v.file)}:${v.line} ${v.message}`)).toEqual([
      'Probe.lua:282 Function "onAddonMessage" has 43 lines, exceeding the maximum of 40. Consider breaking it down.',
    ]);
  });

  it('Short functions clean: no complexity or size reading names a file whose functions are under the limits', () => {
    cpSync(path.join(FIXTURES, 'complexity'), dir, { recursive: true });
    cpSync(path.join(FIXTURES, 'short'), path.join(dir, 'short'), { recursive: true });
    writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify(LIMITS));
    const run = audit(dir);
    expect(run.exitCode, run.stderr).toBe(0);
    const readings = findings(run.report).filter((v) => v.rule === 'solid/method-complexity' || v.rule === 'function-length');
    expect(readings.length).toBeGreaterThan(0); // the limits are live in this run
    expect(readings.filter((v) => v.file.endsWith('Short.lua'))).toEqual([]);
    // Short.lua was read, not skipped: its functions are in the index.
    expect(search(dir, 'lang:lua').filter((f) => f.filePath.endsWith('Short.lua')).map((f) => f.name).sort()).toEqual([
      '<anonymous>', 'Short.label', 'Short:reset', 'clamp',
    ]);
  });
});
