/**
 * Directive items 2 + 3 — the two discriminants that resolve the 49 shipped
 * `hardcoded-secret` false positives.
 *
 * The §3.2 rework removed the legacy `UniversalSecretsAnalyzer` suppression
 * filters (minimum length, placeholder list, email/URL/camelCase shape, and a
 * test/fixture path skip) and kept only positive evidence. That shipped 49 wrong
 * answers: 48 hardcoded credentials *inside test files* (expected, must not block
 * the edit loop) and one UI display label (`apiKey: "API Key"`). Item 3 adds a
 * 49th shape — `token: "styleToken"`, an internal identifier — via the
 * `verify:self` scoped exemption that must be removed.
 *
 * Two discriminants fix all three shapes without restoring a suppression:
 *
 *   1. Value entropy — `looksLikeRealSecret` is `hasKnownTokenPrefix || hasDigit
 *      || hasHardSymbol`. An uppercase letter alone is not entropy, so `"API Key"`
 *      and `"styleToken"` (letters/space only) are rejected while a real
 *      credential (`'S0meVeryHardPassword'`, digit) still fires.
 *
 *   2. (Removed.) A test-program role skip once dropped candidates in the tree's
 *      declared test files. Test files are now excluded by `excludePaths` alone;
 *      the rule classifies every file that reaches it.
 *
 * Each test is the "one check that fails if the claim is false": it asserts the
 * detector's behaviour on a byte-exact fixture, so a future change that re-admits
 * a label as a secret, or skips a non-test credential, fails here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runSecretsSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** Write a file tree (path → content) under a fresh temp dir; return its root. */
async function tempTree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ca-secret-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

const trees: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await tempTree(files);
  trees.push(root);
  return root;
}

afterAll(async () => {
  for (const t of trees) await rm(t, { recursive: true, force: true });
});

/** Run the slice over `root`-relative paths, threading the root as projectRoot. */
async function audit(root: string, relPaths: string[]): Promise<{ ruleId: string; file: string }[]> {
  const inputs = relPaths.map((p) => ({ path: join(root, p), content: "const password = 'S0meVeryHardPassword';\n" }));
  const findings = await runSecretsSlice(inputs, undefined, root);
  return findings.filter((f) => f.ruleId === 'hardcoded-secret').map((f) => ({ ruleId: f.ruleId, file: f.file.replace(root + '/', '') }));
}

describe('value entropy — labels are not credentials, real credentials still fire', () => {
  it('rejects the UI label apiKey: "API Key" (no digit, no hard symbol)', async () => {
    const root = await tree({});
    const findings = await runSecretsSlice([
      { path: join(root, 'src/data-table.tsx'), content: "const LABELS = { apiKey: 'API Key' };\n" },
    ], undefined, root);
    expect(findings.filter((f) => f.ruleId === 'hardcoded-secret')).toEqual([]);
  });

  it('rejects the identifier token: "styleToken" (item 3 — no digit, no hard symbol)', async () => {
    const root = await tree({});
    const findings = await runSecretsSlice([
      { path: join(root, 'src/QueryParser.ts'), content: "const OPERATORS = { token: 'styleToken' };\n" },
    ], undefined, root);
    expect(findings.filter((f) => f.ruleId === 'hardcoded-secret')).toEqual([]);
  });

  it('still fires on a real credential (digit present)', async () => {
    const root = await tree({});
    const findings = await runSecretsSlice([
      { path: join(root, 'src/app.ts'), content: "const password = 'S0meVeryHardPassword';\n" },
    ], undefined, root);
    expect(findings.filter((f) => f.ruleId === 'hardcoded-secret').length).toBe(1);
  });
});

describe('no rule-level test-file skip — configuration alone decides', () => {
  // The rule used to skip a candidate in the tree's declared test program
  // (mocha's `test/`, deno/vitest `*.test.ts`, or a path heuristic). That was a
  // built-in exclusion no configuration controlled. Test files are now kept out
  // by `excludePaths` (discovery) alone, so a file that reaches the rule is
  // classified like any other — whatever its name or the runner declared.
  it('mocha-declared tree: a secret under test/ is reported', async () => {
    const root = await tree({
      'package.json': JSON.stringify({ scripts: { test: 'mocha --config test/mocha-all-config-test.js' } }),
    });
    const findings = await audit(root, ['test/unit/query/string.js', 'scripts/stress-test/knex-stress-test.js']);
    expect(findings.map((f) => f.file).sort()).toEqual(['scripts/stress-test/knex-stress-test.js', 'test/unit/query/string.js']);
  });

  it('no runner declared: a secret in *.test.ts that reaches the rule is reported', async () => {
    const root = await tree({ 'package.json': JSON.stringify({ scripts: {} }) });
    const findings = await audit(root, ['src/helper.test.ts', 'src/helper.ts']);
    expect(findings.map((f) => f.file).sort()).toEqual(['src/helper.test.ts', 'src/helper.ts']);
  });
});
