/**
 * conditional-assertion: an assertion that runs only on some paths of a test
 * (eslint-plugin-jest / @vitest/eslint-plugin no-conditional-expect).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { findConditionalAssertions } from './conditionalAssertions.js';
import { detectConditionalAssertions } from '../../phase/rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Parse `source` as a test file and list its conditional assertions as `line:guard:call`.
 * @param source - The test source.
 * @returns One entry per assertion.
 */
async function conditional(source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('a.test.ts');
  if (!adapter) throw new Error('no adapter');
  const ast = await adapter.parse('a.test.ts', source);
  return findConditionalAssertions(ast.root, source).map((c) => `${c.line}:${c.guard}:${c.call}`);
}

describe('conditional-assertion', () => {
  it('reports an expect in a catch, under an if, in a ternary, after && and in a .catch callback', async () => {
    expect(await conditional([
      "it('charges', async () => {",
      "  try { await charge() } catch (e) { expect(e.code).toBe('DECLINED') }",
      '  const res = await get();',
      '  if (res.ok) expect(res.body).toEqual(order)',
      '  res.ok ? expect(res.status).toBe(200) : null;',
      '  res.ok && assert.equal(res.status, 200);',
      '  await charge().catch((e) => expect(e).toBeDefined());',
      '});',
    ].join('\n'))).toEqual(['2:catch:expect', '4:if:expect', '5:ternary:expect', '6:logical:assert.equal', '7:promise-catch:expect']);
  });

  it('does not report rejects, finally, loops, helpers, or assertions outside a test', async () => {
    expect(await conditional([
      "test('charges', async () => {",
      "  await expect(charge()).rejects.toThrow('DECLINED')",
      '  try { await charge() } finally { expect(spy).toHaveBeenCalled() }',
      '  for (const r of rows) expect(r.id).toBeDefined();',
      '  const check = (r) => { if (r) expect(r).toBeTruthy() };',
      '  expect(total).toBe(3);',
      "  if (res.status === 200) { expect(body.ok).toBe(true) } else { expect(res.status).toBeGreaterThanOrEqual(400) }",
      "  try { await charge(); throw new Error('should have thrown') } catch (e) { expect(e.code).toBe('DECLINED') }",
      "  try { await charge(); expect.fail('should reject') } catch (e) { expect(e.code).toBe('DECLINED') }",
      "  expect(ctx.actor.type).toBe('mcp');",
      "  if (ctx.actor.type === 'mcp') { expect(ctx.actor.keyId).toBe('k1') }",
      '});',
      'function helper(x) { if (x) expect(x).toBe(1) }',
    ].join('\n'))).toEqual([]);
  });

  it('the rule reports each as a conditional-assertion finding on the expect line', () => {
    const findings = detectConditionalAssertions([{ file: 'a.test.ts', line: 2, column: 38, call: 'expect', guard: 'catch' }]);
    expect(findings.map((f) => f.ruleId)).toEqual(['conditional-assertion']);
    expect(findings[0].line).toBe(2);
  });
});
