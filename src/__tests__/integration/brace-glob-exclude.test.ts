/**
 * A brace-alternation glob in `.codeauditor.json` `excludePaths` excludes what
 * it names. `globToRegex` once escaped `{`/`}` as literals, so
 * `**\/*.spec.{ts,js}` (and the default `**\/*.test.{ts,tsx,js,jsx}` /
 * `**\/*.spec.{ts,tsx,js,jsx}`) matched no file and the files were analyzed.
 *
 * Integration suite — real runAudit() + WASM.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { join, basename } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('brace alternation in configured excludePaths', () => {
  it('excludes a.spec.ts and b.spec.js and records both as excluded by configuration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ca-brace-glob-'));
    const xdg = await mkdtemp(join(tmpdir(), 'ca-brace-glob-xdg-'));
    const origXdg = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = xdg;
      await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ excludePaths: ['**/*.spec.{ts,js}'] }));
      await writeFile(join(dir, 'a.spec.ts'), 'export function a(): number { return 1; }\n');
      await writeFile(join(dir, 'b.spec.js'), 'export function b() { return 2; }\n');
      await writeFile(join(dir, 'main.ts'), 'export function main(): number { return 3; }\n');

      const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
      const accounting = result.metadata.fileAccounting!;
      expect(accounting).toBeDefined();

      // Non-vacuous: exactly two files reached analysis — main.ts, the one
      // source file the glob does not name, and the fixture's own
      // `.codeauditor.json` (default includePaths derive from discovery's
      // extension set, which includes `.json`, so every discovered JSON file is
      // analyzed — the config file is no exception). Neither spec file did …
      expect(accounting.analyzed).toBe(2);
      expect(result.metadata.filesAnalyzed).toBe(2);
      const cited = new Set(
        Object.values(result.analyzerResults).flatMap((r) => r.violations.map((v) => basename(v.file))),
      );
      expect(cited.has('a.spec.ts')).toBe(false);
      expect(cited.has('b.spec.js')).toBe(false);
      // … and both are recorded as excluded by the configured glob.
      const pruned = accounting.reasons['directory pruned']?.files ?? [];
      const byConfig = pruned
        .filter((f) => typeof f.rule === 'string' && f.rule.endsWith('**/*.spec.{ts,js}'))
        .map((f) => basename(f.filePath))
        .sort();
      expect(byConfig).toEqual(['a.spec.ts', 'b.spec.js']);
    } finally {
      if (origXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = origXdg;
      await rm(dir, { recursive: true, force: true });
      await rm(xdg, { recursive: true, force: true });
    }
  });
});
