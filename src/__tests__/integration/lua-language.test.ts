/**
 * Lua language support, end to end through the CLI — the card's criteria in
 * the shape a user meets them: `code-audit audit --explain-skipped` over a Lua
 * addon, `code-audit search "lang:lua"`, and a tree with one broken file.
 *
 * Fixtures: test-fixtures/lua/addon (modeled on BenAHammond/mobster@017f25b)
 * and test-fixtures/lua/broken, copied to a temp dir per test so the audit's
 * own output and index never land in the repository.
 *
 * Integration suite — runs the CLI in-process (test/hermetic/cli.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess, type CliResult } from '../../../test/hermetic/cli.js';

const APP = path.resolve(__dirname, '../../..');
const FIXTURES = path.join(APP, 'test-fixtures/lua');

async function cli(args: string[], cwd: string): Promise<CliResult> {
  // The index goes under the temp dir. XDG_CACHE_HOME, not
  // CODE_AUDITOR_DATA_DIR: with the latter, `audit` writes the per-project
  // `projects/<hash>/index.db` while `search` (no project root) reads the
  // top-level `index.db`, so a search would read an empty index.
  return runCliInProcess(args, {
    cwd,
    env: { CODE_AUDITOR_DATA_DIR: undefined, XDG_CACHE_HOME: path.join(cwd, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
  });
}

interface Accounting {
  touched: number;
  analyzed: number;
  dropped: number;
  reasons: Record<string, { count: number; files: Array<{ filePath: string; reason?: string; ext?: string }> }>;
}

async function auditJson(dir: string): Promise<{ run: CliResult; report: any; accounting: Accounting }> {
  const out = path.join(dir, '.ca-out');
  const run = await cli(['audit', '--path', '.', '--format', 'json', '--output', out, '--explain-skipped'], dir);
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

  it('Lua is audited: no .lua file is skipped, and each counts as partially analyzed (some rules do not cover Lua yet)', async () => {
    cpSync(path.join(FIXTURES, 'addon'), dir, { recursive: true });
    const { run, accounting } = await auditJson(dir);
    expect(run.exitCode, run.stderr).toBe(0);

    const skipped = accounting.reasons['extension not known']?.files ?? [];
    expect(skipped.filter((f) => f.filePath.endsWith('.lua'))).toEqual([]);
    // The .toc is still an unknown extension — stated, not hidden.
    expect(skipped.map((f) => path.basename(f.filePath))).toEqual(['Mobster.toc']);

    // Every .lua file reached analysis; none is dropped. Each is partial only
    // because some enabled rules declare Lua not covered yet, and says so.
    const luaEntries = Object.entries(accounting.reasons)
      .flatMap(([reason, r]) => r.files.map((f) => ({ reason, ...f })))
      .filter((f) => f.filePath.endsWith('.lua'));
    expect(luaEntries.map((f) => [path.basename(f.filePath), f.reason, f.partial])).toEqual([
      ['Entries.lua', 'language not covered by every rule', true],
      ['Store.lua', 'language not covered by every rule', true],
    ]);
    expect(accounting.analyzed).toBe(0);
    // Store.lua + Logic/Entries.lua, plus Mobster.toc: the module graph reads it.
    expect(skipped.find((f) => f.filePath.endsWith('Mobster.toc'))?.partial).toBe(true);
    expect(accounting.partiallyAnalyzed).toBe(3);

    // The console line counts them as partially analyzed and lists no .lua skip.
    expect(run.stdout).toMatch(/\b3 partially analyzed\b/);
    expect(run.stdout).not.toMatch(/\.lua \(\d+\)/);
  });

  it('Functions indexed: search "lang:lua" returns dotted and colon names', async () => {
    cpSync(path.join(FIXTURES, 'addon'), dir, { recursive: true });
    expect((await auditJson(dir)).run.exitCode).toBe(0);
    const search = await cli(['search', 'lang:lua', '--json', '--limit', '50'], dir);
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

  it('Broken file isolated: the broken file is reported at its line, the rest analyzed', async () => {
    cpSync(path.join(FIXTURES, 'broken'), dir, { recursive: true });
    const { run, report, accounting } = await auditJson(dir);
    // Spec 32: a run with an unparsed file is incomplete and exits non-zero.
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toMatch(/Broken\.lua — Lua syntax error at line 10:\d+/);

    const unparsed = report.metadata.unparsedFiles as Array<{ filePath: string; reason: string }>;
    expect(unparsed.map((u) => path.basename(u.filePath))).toEqual(['Broken.lua']);
    expect(unparsed[0].reason).toMatch(/^Lua syntax error at line 10:\d+: unexpected keyword "end"/);
    expect(accounting.reasons['parse failed']?.count).toBe(1);
    expect(accounting.partiallyAnalyzed).toBe(2); // Good.lua + Other.lua (parsed; some rules do not cover Lua yet)
  });
});
