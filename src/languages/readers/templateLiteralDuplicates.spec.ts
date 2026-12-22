/** duplicate-string-literal: a template literal with a substitution is not a string constant. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { runDrySlice } from '../../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The duplicate-string-literal findings for four functions each holding `literal`. */
async function dupes(literal: string) {
  const content = [1, 2, 3, 4].map((i) => `export function f${i}(token: string) {\n  return ${literal};\n}\n`).join('');
  return (await runDrySlice([{ path: '/p/src/m.ts', content }])).filter((f) => f.ruleId === 'duplicate-string-literal');
}

describe('template with substitution not counted', () => {
  it('`Bearer ${token}` in 4 functions raises nothing', async () => {
    expect(await dupes('`Bearer ${token}`')).toEqual([]);
  });
});

describe('plain template still counted', () => {
  it('`Request failed, try again` 4 times is reported', async () => {
    const found = await dupes('`Request failed, try again`');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('appears 4 times');
  });
});
