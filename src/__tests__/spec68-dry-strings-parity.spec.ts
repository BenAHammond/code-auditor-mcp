/**
 * Spec 68 §3.2 — the `duplicate-string-literal` rule through the pipeline's DRY
 * slice (with `checkStrings: true`, which gates it on): what fires, where it is
 * anchored, the length and count floors, and the per-file grouping.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDrySlice } from '../phase/runner.js';
import { dryRules } from '../phase/rules/dry.js';


beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The identity tuple a parity test pins — file, line, column, rule, severity. */
function key(f: { file: string; line?: number; column?: number; rule: string; severity: string }): string {
  return `${f.file}:${f.line ?? 0}:${f.column ?? 0}:${f.rule}:${f.severity}`;
}

/** Run the DRY slice with strings on; return the duplicate-string identity multiset and raw findings. */
async function parity(source: string) {
  const fresh = await runDrySlice([{ path: 'parity.ts', content: source }], { checkStrings: true });
  const nu = fresh
    .filter((f) => f.ruleId === 'duplicate-string-literal')
    .map((f) => key({ file: f.file, line: f.line, column: f.column, rule: f.ruleId, severity: f.severity }))
    .sort();

  return { nu, fresh };
}

/** The first line of most literal cases: a non-trivial string assigned once. */
const FOX_A = "const a = 'the quick brown fox jumps over';";

describe('Spec 68 duplicate-string-literal', () => {
  it('covers exactly the six import/string/code-block/history-servable DRY rules', () => {
    expect(dryRules.map((r) => r.id)).toEqual([
      'duplicate-import',
      'duplicate-string-literal',
      'dry/duplicate',
      'dry/structural-similarity',
      'dry/similar-expression',
      'dry/diverging-clone',
    ]);
  });

  it('three identical string literals fire once, anchored at the first occurrence', async () => {
    const source = [
      FOX_A,
      "const b = 'the quick brown fox jumps over';",
      "const c = 'the quick brown fox jumps over';",
      '',
    ].join('\n');
    const { nu, fresh } = await parity(source);
    expect(nu.length).toBe(1);
    // `value` is the raw getNodeText (quotes included) — the same key the legacy
    // detector grouped and the same text its message/symbol substrings sliced.
    const value = "'the quick brown fox jumps over'";
    const dup = fresh.filter((f) => f.ruleId === 'duplicate-string-literal')[0];
    expect(dup).toMatchObject({
      line: 1,
      column: 11,
      symbol: value.substring(0, 50),
      message: `String literal ${value} appears 3 times in this file, on lines 1, 2 and 3`,
      severity: 'high',
    });
    // No fake fix (it used to "replace" the literal with a comment); the
    // suggestion says what to do instead.
    expect(dup.fix).toBeUndefined();
    expect(dup.suggestion).toBe('Declare it once as a named constant that says what the value means, and use the constant on lines 1, 2 and 3. If the copies only happen to share text and mean different things, keep them and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).');
  });

  it('two identical string literals do not fire (needs >2)', async () => {
    const source = [
      FOX_A,
      "const b = 'the quick brown fox jumps over';",
      '',
    ].join('\n');
    const { nu } = await parity(source);
    expect(nu.length).toBe(0);
  });

  it('short literals (length <= 10) never fire', async () => {
    const source = [
      "const a = 'short';",
      "const b = 'short';",
      "const c = 'short';",
      "const d = 'short';",
      '',
    ].join('\n');
    const { nu } = await parity(source);
    expect(nu.length).toBe(0);
  });

  it('distinct literals do not fire', async () => {
    const source = [
      FOX_A,
      "const b = 'the lazy dog sleeps all day';",
      "const c = 'the very different string here';",
      '',
    ].join('\n');
    const { nu } = await parity(source);
    expect(nu.length).toBe(0);
  });

  it('does not collapse single-file occurrences across different files (per-file grouping)', async () => {
    // Each file contains the literal twice — within each file that is 2 (not >2).
    const fresh = await runDrySlice([
      { path: 'a.ts', content: "const a = 'the quick brown fox jumps over';\nconst b = 'the quick brown fox jumps over';\n" },
      { path: 'b.ts', content: "const a = 'the quick brown fox jumps over';\nconst b = 'the quick brown fox jumps over';\n" },
    ], { checkStrings: true });
    expect(fresh.filter((f) => f.ruleId === 'duplicate-string-literal')).toEqual([]);
  });

  it('does not fire on a repeated CLI option spec (a flag name, not a value)', async () => {
    const thrice = (line: string): string[] => [line, line, line];
    const source = [
      ...thrice("program.option('-p, --path <path>');"),
      ...thrice("program.option('--overwrite');"),
      ...thrice("program.option('--limit <n>');"),
      '',
    ].join('\n');
    const fresh = await runDrySlice([{ path: 'cli.ts', content: source }], { checkStrings: true });
    expect(fresh.filter((f) => f.ruleId === 'duplicate-string-literal')).toEqual([]);
  });

  it('does not fire on a repeated decorative separator (no alphanumeric content)', async () => {
    const source = [
      "const a = '═════════════════════════';",
      "const b = '═════════════════════════';",
      "const c = '═════════════════════════';",
      "const d = '──────────────────────────';",
      "const e = '──────────────────────────';",
      "const f = '──────────────────────────';",
      '',
    ].join('\n');
    const fresh = await runDrySlice([{ path: 'sep.ts', content: source }], { checkStrings: true });
    expect(fresh.filter((f) => f.ruleId === 'duplicate-string-literal')).toEqual([]);
  });

  it('does not fire on a repeated dotted filename or IP literal (a name, not a value)', async () => {
    const source = [
      "const a = '.codeauditor.json';",
      "const b = '.codeauditor.json';",
      "const c = '.codeauditor.json';",
      "const d = '127.0.0.1';",
      "const e = '127.0.0.1';",
      "const f = '127.0.0.1';",
      '',
    ].join('\n');
    const fresh = await runDrySlice([{ path: 'names.ts', content: source }], { checkStrings: true });
    expect(fresh.filter((f) => f.ruleId === 'duplicate-string-literal')).toEqual([]);
  });
});

describe('duplicate-string-literal — a long literal is cut inside its quotes', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('shows the first 40 characters and keeps the closing quote', async () => {
    const long = "'" + 'a long status message that keeps going and going' + "'";
    const fresh = await runDrySlice([{ path: 'long.ts', content: [`const a = ${long};`, `const b = ${long};`, `const c = ${long};`, ''].join('\n') }]);
    const [dup] = fresh.filter((f) => f.ruleId === 'duplicate-string-literal');
    expect(dup.message).toBe(`String literal ${long.slice(0, 40)}…' appears 3 times in this file, on lines 1, 2 and 3`);
  });
});
