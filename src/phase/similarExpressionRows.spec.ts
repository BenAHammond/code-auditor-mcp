/**
 * dry/similar-expression: object literals that share only their keys, with a
 * different plain literal in each shared field, are rows of one record shape
 * (a test helper's user table), not code written twice. A mapping repeated
 * with expression values is still reported. The `describe` blocks are the
 * card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDrySlice } from './runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The similar-expression findings for one TypeScript file. */
async function similar(lines: string[]) {
  const found = await runDrySlice([{ path: '/p/src/m.ts', content: lines.join('\n') + '\n' }]);
  return found.filter((f) => f.ruleId === 'dry/similar-expression');
}

describe('literal data rows not reported', () => {
  it('two rows of the same keys with all-different literal values raise nothing', async () => {
    expect(await similar([
      'export function pick(name: string) {',
      "  let row = { id: 1, name: 'a', email: 'a@x', role: 'r1' };",
      "  if (name === 'b') {",
      "    row = { id: 2, name: 'b', email: 'b@x', role: 'r2' };",
      '  }',
      '  return row;',
      '}',
    ])).toEqual([]);
  });
});

describe('repeated mapping still reported', () => {
  it('the same field mapping written twice is reported, listing the shared fields', async () => {
    const found = await similar([
      'export function reducer(state: any, p: any, kind: string) {',
      "  if (kind === 'login') {",
      '    state.user = { id: p.user.id, name: p.user.name, email: p.user.email, role: p.user.role, admin: false };',
      '  } else {',
      '    state.user = { id: p.user.id, name: p.user.name, email: p.user.email, role: p.user.role, admin: true };',
      '  }',
      '}',
    ]);
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(5);
    expect(found[0].message).toContain('(4 shared fields: id, name, email, role)');
  });
});
