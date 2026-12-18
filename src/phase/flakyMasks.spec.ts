/**
 * flaky-mask: an edit that masks a flaky test with a raised timeout, a retry or a fixed sleep.
 */
import { describe, it, expect } from 'vitest';
import { findFlakyMasks } from './flakyMasks.js';
import { detectFlakyMasks } from './rules/shortcuts.js';

/**
 * Diff `before` → `after` line for line and list masking changes as `line:kind:from>to`.
 * @param file - The file name.
 * @param before - The text before the edit.
 * @param after - The text after the edit.
 * @param isTest - Whether the file is a test.
 * @returns One entry per change.
 */
function masks(file: string, before: string, after: string, isTest = true): string[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const removed = a.map((text, i) => ({ line: i + 1, text })).filter((l, i) => b[i] !== l.text);
  const added = b.map((text, i) => ({ line: i + 1, text })).filter((l, i) => a[i] !== l.text);
  return findFlakyMasks({ file: `/p/${file}`, removed, added }, after, isTest).map((m) => `${m.line}:${m.kind}:${m.from ?? ''}>${m.to ?? ''}`);
}

describe('flaky-mask', () => {
  it('reports a test timeout raised, not lowered', () => {
    expect(masks('sync.test.ts', "it('syncs', fn, 5000)", "it('syncs', fn, 60000)")).toEqual(['1:timeout-raised:5000>60000']);
    expect(masks('sync.test.ts', "it('syncs', async () => {\n  await sync();\n}, 5000);", "it('syncs', async () => {\n  await sync();\n}, 30_000);")).toEqual(['3:timeout-raised:5000>30000']);
    expect(masks('vitest.config.ts', 'export default { test: {\n    testTimeout: 30000,\n} }', 'export default { test: {\n    testTimeout: 10000,\n} }', false)).toEqual([]);
    expect(masks('vitest.config.ts', 'export default { test: {\n    testTimeout: 10000,\n} }', 'export default { test: {\n    testTimeout: 30000,\n} }', false)).toEqual(['2:timeout-raised:10000>30000']);
  });

  it('does not read an ordinary call\'s trailing number as a timeout', () => {
    expect(masks('svc/sum_test.go', '\tassert.Equal(t, got, 22)', '\tassert.Equal(t, got, 26)')).toEqual([]);
    expect(masks('a.test.ts', '  expect(sum(1, 2)).toBe(3)', '  expect(sum(1, 4)).toBe(5)')).toEqual([]);
  });

  it('reports a fixed sleep added to a test, not a zero tick or an explained one', () => {
    expect(masks('login.spec.ts', "test('logs in', async ({ page }) => {\n  await page.click('#go');\n});", "test('logs in', async ({ page }) => {\n  await page.click('#go');\n  await page.waitForTimeout(3000);\n});"))
      .toEqual(['3:fixed-sleep:>']);
    expect(masks('a.test.ts', 'x();\n', 'x();\nawait new Promise((r) => setTimeout(r, 500));\n')).toEqual(['2:fixed-sleep:>']);
    expect(masks('a.test.ts', 'x();\n', 'x();\nawait new Promise((r) => setTimeout(r, 0));\n')).toEqual([]);
    expect(masks('a.test.ts', 'x();\n', 'x();\n// the device needs 500ms to settle after reset\nawait new Promise((r) => setTimeout(r, 500));\n')).toEqual([]);
    expect(masks('src/a.ts', 'x();\n', 'x();\nawait new Promise((r) => setTimeout(r, 500));\n', false)).toEqual([]);
  });

  it('reports a Go time.Sleep added to a _test.go file', () => {
    expect(masks('svc/sync_test.go', 'func TestSync(t *testing.T) {\n\tgo run()\n}', 'func TestSync(t *testing.T) {\n\tgo run()\n\ttime.Sleep(2 * time.Second)\n}'))
      .toEqual(['3:fixed-sleep:>']);
  });

  it('reports a retry added, not one gated on CI', () => {
    expect(masks('a.test.ts', "describe('x', () => {", "jest.retryTimes(3);\ndescribe('x', () => {")).toEqual(['1:retry-added:>3']);
    expect(masks('playwright.config.ts', 'export default {\n  retries: 0,\n}', 'export default {\n  retries: 2,\n}', false)).toEqual(['2:retry-added:0>2']);
    expect(masks('playwright.config.ts', 'export default {\n  workers: 1,\n}', 'export default {\n  retries: process.env.CI ? 2 : 0,\n}', false)).toEqual([]);
  });

  it('the rule reports a Go sleep in a test diff as a flaky-mask finding, and judges runner configs for timeouts only', () => {
    const texts: Record<string, string> = {
      '/p/svc/sync_test.go': 'func TestSync(t *testing.T) {\n\tgo run()\n\ttime.Sleep(2 * time.Second)\n}',
      '/p/vitest.config.ts': "export default { test: {\n  setup: () => new Promise((r) => setTimeout(r, 500)),\n} }",
    };
    const findings = detectFlakyMasks(
      [{ file: '/p/svc/sync_test.go', removed: [], added: [{ line: 3, text: '\ttime.Sleep(2 * time.Second)' }] }],
      [{ file: '/p/vitest.config.ts', removed: [], added: [{ line: 2, text: '  setup: () => new Promise((r) => setTimeout(r, 500)),' }] }],
      (f) => texts[f] ?? '',
    );
    expect(findings.map((f) => f.ruleId)).toEqual(['flaky-mask']);
    expect([findings[0].file, findings[0].line]).toEqual(['/p/svc/sync_test.go', 3]);
  });
});
