/**
 * weakened-test: an edit that changes code and, in the same edit, removes or
 * loosens an assertion in its test.
 */
import { describe, it, expect } from 'vitest';
import { parseDiffSides, type FileDiff } from '../editLines.js';
import { findWeakenings, codeUnderTest } from './weakenedTests.js';
import { detectWeakenedTests } from './rules/shortcuts.js';

const ROOT = '/repo';
const isTest = (f: string): boolean => /\.(spec|test)\.ts$|_test\.go$/.test(f);

/**
 * A one-file diff from removed and added line texts.
 * @param file - The file's absolute path.
 * @param removed - Removed lines' text, numbered from 10.
 * @param added - Added lines' text, numbered from 10.
 * @returns The file's diff.
 */
function diffOf(file: string, removed: string[], added: string[]): FileDiff {
  return { file, removed: removed.map((text, i) => ({ line: 10 + i, text })), added: added.map((text, i) => ({ line: 10 + i, text })) };
}

describe('parseDiffSides', () => {
  it('reads both sides of a zero-context diff with line numbers and text', () => {
    const diff = [
      'diff --git a/src/price.spec.ts b/src/price.spec.ts',
      '--- a/src/price.spec.ts',
      '+++ b/src/price.spec.ts',
      '@@ -4,2 +4 @@ describe',
      "-  expect(price(2)).toBe(4);",
      "-  expect(price(0)).toBe(0);",
      "+  expect(price(2)).toBeDefined();",
      'diff --git a/src/old.spec.ts b/src/old.spec.ts',
      '--- a/src/old.spec.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      "-expect(x).toBe(1);",
    ].join('\n');
    const sides = parseDiffSides(diff, ROOT);
    expect(sides.get('/repo/src/price.spec.ts')).toEqual({
      file: '/repo/src/price.spec.ts',
      removed: [{ line: 4, text: '  expect(price(2)).toBe(4);' }, { line: 5, text: '  expect(price(0)).toBe(0);' }],
      added: [{ line: 4, text: '  expect(price(2)).toBeDefined();' }],
    });
    expect(sides.get('/repo/src/old.spec.ts')?.removed).toEqual([{ line: 1, text: 'expect(x).toBe(1);' }]);
  });
});

describe('findWeakenings', () => {
  it('reports removed assertions in excess of added ones', () => {
    expect(findWeakenings(diffOf('/repo/src/price.spec.ts', ['  expect(price(2)).toBe(4);', '  const x = 1;'], [])))
      .toEqual([{ kind: 'assertion-removed', testFile: '/repo/src/price.spec.ts', text: 'expect(price(2)).toBe(4);', testLine: 10 }]);
  });

  it('names the assertion nothing replaced, not the one rewritten', () => {
    expect(findWeakenings(diffOf('/repo/a.spec.ts', ['expect(price(2)).toBe(4);', 'expect(price(0)).toBe(0);'], ['expect(price(0)).toBe(1);'])).map((w) => w.text))
      .toEqual(['expect(price(2)).toBe(4);']);
  });

  it('does not report a rewritten assertion (one removed, one added)', () => {
    expect(findWeakenings(diffOf('/repo/a.spec.ts', ['expect(f(1)).toBe(2);'], ['expect(f(1)).toEqual(2);']))).toEqual([]);
  });

  it('reports a value matcher loosened to an existence check on the same subject, once', () => {
    expect(findWeakenings(diffOf('/repo/a.spec.ts', ['expect(order.total).toEqual(42);'], ['expect(order.total).toBeDefined();'])))
      .toEqual([{ kind: 'matcher-loosened', testFile: '/repo/a.spec.ts', text: 'expect(order.total).toEqual(42); → expect(order.total).toBeDefined();', testLine: 10 }]);
  });

  it('reports an added try whose catch asserts nothing, not one whose catch asserts the error', () => {
    expect(findWeakenings(diffOf('/repo/a.spec.ts', [], ['try {', '  run();', '} catch {', '  // ignore', '}'])).map((w) => w.kind))
      .toEqual(['catch-wrapped']);
    expect(findWeakenings(diffOf('/repo/a.spec.ts', [], ['try {', '  run();', '} catch (e) {', '  expect(e).toBeInstanceOf(Error);', '}']))).toEqual([]);
  });

  it('reads Go testing.T and testify assertions', () => {
    expect(findWeakenings(diffOf('/repo/fee_test.go', ['\tif got != 5 {', '\t\tt.Errorf("got %d", got)', '\t}', '\trequire.NoError(t, err)'], []))
      .map((w) => w.text)).toEqual(['t.Errorf("got %d", got)', 'require.NoError(t, err)']);
  });
});

describe('codeUnderTest', () => {
  it('prefers the changed source with the same name stem, else the first', () => {
    expect(codeUnderTest('/repo/src/price.spec.ts', ['/repo/src/cart.ts', '/repo/src/price.ts'])).toBe('/repo/src/price.ts');
    expect(codeUnderTest('/repo/svc/fee_test.go', ['/repo/svc/fee.go'])).toBe('/repo/svc/fee.go');
    expect(codeUnderTest('/repo/src/price.spec.ts', ['/repo/src/cart.ts'])).toBe('/repo/src/cart.ts');
    expect(codeUnderTest('/repo/src/price.spec.ts', [])).toBeUndefined();
  });
});

describe('detectWeakenedTests', () => {
  const removed = diffOf('/repo/src/price.spec.ts', ['  expect(price(2)).toBe(4);'], []);

  it('reports on the changed code under test, naming the test file and the removed assertion', () => {
    const findings = detectWeakenedTests([removed], new Map([['/repo/src/price.ts', new Set([3, 4])]]), isTest, ROOT);
    expect(findings.map((f) => [f.ruleId, f.file, f.line])).toEqual([['weakened-test', '/repo/src/price.ts', 3]]);
    expect(findings[0].message).toContain('src/price.spec.ts:10');
    expect(findings[0].message).toContain('expect(price(2)).toBe(4);');
  });

  it('reports nothing for a test-only edit', () => {
    expect(detectWeakenedTests([removed], new Map([['/repo/src/price.spec.ts', new Set([10])]]), isTest, ROOT)).toEqual([]);
    expect(detectWeakenedTests([removed], new Map([['/repo/src/price.ts', new Set<number>()]]), isTest, ROOT)).toEqual([]);
  });
});
