/**
 * weakened-test judges only test files that existed before the edit: a test
 * file the edit creates held no check before, so nothing in it was weakened,
 * even when its fixture text contains a `try { … } catch { … }`.
 */

import { describe, expect, it } from 'vitest';
import { detectWeakenedTests } from './rules/shortcuts.js';

const ROOT = '/repo';
const SOURCE = '/repo/src/loop.ts';
const TEST = '/repo/src/loop.spec.ts';
const isTest = (f: string): boolean => f.endsWith('.spec.ts');

/** A test diff that adds a `try {` and a `catch` that asserts nothing. */
const silentCatch = {
  file: TEST,
  removed: [],
  added: [
    { line: 10, text: '    try {' },
    { line: 11, text: '      await db.prepare(sql).first();' },
    { line: 12, text: '    } catch {' },
    { line: 13, text: '      await sleep(100);' },
    { line: 14, text: '    }' },
  ],
};

describe('weakened-test: only a test that existed can be weakened', () => {
  it('a new test file is not weakened', () => {
    const found = detectWeakenedTests([silentCatch], { [SOURCE]: [3], [TEST]: 'whole' }, isTest, ROOT);
    expect(found).toEqual([]);
  });

  it('an existing test wrapped in a silent catch is still reported', () => {
    const found = detectWeakenedTests([silentCatch], { [SOURCE]: [3], [TEST]: [10, 11, 12, 13, 14] }, isTest, ROOT);
    expect(found.map((f) => f.ruleId)).toEqual(['weakened-test']);
  });
});
