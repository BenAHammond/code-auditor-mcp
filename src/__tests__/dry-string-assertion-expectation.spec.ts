/**
 * `duplicate-string-literal` does not count a test assertion's expected value.
 *
 * Card `a-duplicate-literal-in-a-test-expectation-is-not-duplication`: seven
 * independent flows each asserting the refusal text `missing field "commit"`
 * were reported as one duplicated literal, and the recommended fix — extract a
 * shared constant — would collapse seven assertions into one editable
 * definition. The exemption turns on what the literal is FOR (the expected
 * position of an assertion), not on the file it sits in:
 *
 * 1. asserted expected values in tests are not reported;
 * 2. a literal repeated in tests that is NOT an asserted expected value (a
 *    fixture title, a setup input, an assertion's failure message) is still
 *    reported;
 * 3. source-code repetition is reported exactly as before.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { parseFile } from '../languages/adapterBridge.js';
import type { LanguageAdapter } from '../languages/types.js';
import { UniversalDRYAnalyzer } from '../analyzers/universal/UniversalDRYAnalyzer.js';
import { runDrySlice } from '../phase/runner.js';
import type { Violation } from '../types.js';

const RULE = 'duplicate-string-literal';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The pipeline's `duplicate-string-literal` findings for one file, as `line:symbol`. */
async function findings(path: string, source: string): Promise<string[]> {
  const out = await runDrySlice([{ path, content: source }], { checkStrings: true });
  return out.filter((f) => f.ruleId === RULE).map((f) => `${f.line}:${f.symbol}`);
}

/** The legacy per-AST detector's findings for the same file (parity). */
async function legacyFindings(path: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(path) as LanguageAdapter;
  const ast = parseFile(path, source);
  const raw = await (new UniversalDRYAnalyzer() as unknown as {
    analyzeAST(ast: unknown, a: LanguageAdapter, c: unknown, s: string): Promise<Violation[]>;
  }).analyzeAST(ast, adapter, { checkImports: false, checkStrings: true, checkExpressionSimilarity: false }, source);
  return raw.filter((v) => v.rule === RULE).map((v) => `${v.line}:${v.symbol}`);
}

/** Expect no finding from either path. */
async function expectNone(path: string, source: string): Promise<void> {
  expect(await findings(path, source)).toEqual([]);
  expect(await legacyFindings(path, source)).toEqual([]);
}

describe('criterion 1 — asserted expected values in tests are not reported', () => {
  it('the reproduction: assertTrue(warnings.some((w) => w.includes(…))) repeated across flows', async () => {
    await expectNone('e2e/src/flows/commit.ts', `
      export const a = step("one", async (ctx) => {
        assertTrue(res.warnings.some((w) => w.includes('missing field "commit"')), "the empty commit is named");
      });
      export const b = step("two", async (ctx) => {
        assertTrue(
          !res.warnings.some((w) => w.includes('missing field "commit"')),
          "a blocked exit does not warn",
        );
      });
      export const c = step("three", async (ctx) => {
        assertSome(res.warnings, (w) => w.includes('missing field "commit"'), "named on the proceed");
      });
      export const d = step("four", async (ctx) => {
        assertTrue(empty.warnings.some((w) => w === 'missing field "commit"'), "named exactly");
      });
    `);
  });

  it('Jest/Vitest matchers: toBe, not.toContain, toEqual objects, rejects.toThrow, toMatch', async () => {
    await expectNone('a.spec.ts', `
      it('a', () => { expect(run()).toBe('the refusal text here'); });
      it('b', () => { expect(run()).not.toContain('the refusal text here'); });
      it('c', () => { expect(run()).toEqual({ message: 'the refusal text here' }); });
      it('d', async () => { await expect(run()).rejects.toThrow('the refusal text here'); });
      it('e', () => { expect.soft(run()).toMatch('the refusal text here'); });
      it('f', () => { expect(run()).toEqual(expect.stringContaining('the refusal text here')); });
    `);
  });

  it('expect(<condition>) with an includes / === operand', async () => {
    await expectNone('b.spec.ts', `
      it('a', () => { expect(out.includes('the refusal text here')).toBe(true); });
      it('b', () => { expect(out === 'the refusal text here').toBe(true); });
      it('c', () => { expect(lines.some((l) => l.startsWith('the refusal text here'))).toBe(true); });
    `);
  });

  it('node:assert, chai assert/expect/should, ava t.*', async () => {
    await expectNone('c.test.ts', `
      test('a', () => { assert.equal(out, 'the refusal text here'); });
      test('b', () => { assert.strictEqual(out, 'the refusal text here', 'message one'); });
      test('c', () => { assert.deepStrictEqual(out, ['the refusal text here']); });
      test('d', () => { assert.match(out, /x/); assert.ok(out.includes('the refusal text here')); });
      test('e', () => { expect(out).to.equal('the refusal text here'); });
      test('f', () => { expect(out).to.include('the refusal text here'); });
      test('g', () => { out.should.equal('the refusal text here'); });
      test('h', (t) => { t.is(out, 'the refusal text here'); });
      test('i', () => { assertEqual(task.route, 'the refusal text here', 'the route comes back'); });
      test('j', () => { assertIncludes(res.text, 'the refusal text here', 'the text names it'); });
    `);
  });
});

describe('criterion 2 — a repeated test literal that is not an asserted expected value is still reported', () => {
  it('a fixture title repeated across tests', async () => {
    const got = await findings('e2e/src/flows/schemaRefusal.ts', `
      step("one", async (ctx) => { await ctx.hub.taskCreate({ task: a, title: "Filed once for good.", body: "x" }); });
      step("two", async (ctx) => { await ctx.hub.taskCreate({ task: b, title: "Filed once for good.", body: "y" }); });
      step("three", async (ctx) => { await ctx.hub.taskCreate({ task: c, title: "Filed once for good.", body: "z" }); });
    `);
    expect(got).toEqual(['2:"Filed once for good."']);
  });

  it('an assertion failure message repeated is a label, not an expectation', async () => {
    const got = await findings('d.ts', `
      assertTrue(a.ok, "the empty commit is named");
      assertTrue(b.ok, "the empty commit is named");
      assertEqual(c.value, 3, "the empty commit is named");
    `);
    expect(got).toEqual(['2:"the empty commit is named"']);
  });

  it('a setup input inside the asserted expression (expect(parse("…"))) is still reported', async () => {
    const got = await findings('e.spec.ts', `
      it('a', () => { expect(parse('some fixture input')).toBe(1); });
      it('b', () => { expect(parse('some fixture input')).toBe(2); });
      it('c', () => { assert.equal(parse('some fixture input'), 3); });
    `);
    expect(got).toEqual(["2:'some fixture input'"]);
  });

  it('only the assertion occurrences drop: three setup uses + one assertion still report three', async () => {
    const got = await findings('f.spec.ts', `
      const one = make('the settings profile');
      const two = make('the settings profile');
      const three = make('the settings profile');
      expect(route).toBe('the settings profile');
    `);
    expect(got).toEqual(["2:'the settings profile'"]);
    expect(await findings('f.spec.ts', `
      const one = make('the settings profile');
      const two = make('the settings profile');
      expect(route).toBe('the settings profile');
    `)).toEqual([]);
  });

  it('a literal computed into a variable before the assertion is not traced (conservative)', async () => {
    const got = await findings('g.spec.ts', `
      const a = out.includes('the refusal text here');
      const b = out.includes('the refusal text here');
      const c = out.includes('the refusal text here');
    `);
    expect(got).toEqual(["2:'the refusal text here'"]);
  });
});

describe('criterion 3 — source repetition is reported as before', () => {
  it('a value repeated in source is reported by both paths, identically', async () => {
    const src = `
      export function a() { return send('connection refused by host'); }
      export function b() { if (x === 'connection refused by host') return 1; return 0; }
      export function c() { log('connection refused by host'); }
    `;
    const nu = await findings('src/net.ts', src);
    expect(nu).toEqual(["2:'connection refused by host'"]);
    expect(await legacyFindings('src/net.ts', src)).toEqual(nu);
  });

  it('a non-assertion call named like a predicate does not exempt (checkValue / validate)', async () => {
    const got = await findings('src/v.ts', `
      validate(input, 'must be a valid email');
      validate(other, 'must be a valid email');
      checkValue(more, 'must be a valid email');
    `);
    expect(got).toEqual(["2:'must be a valid email'"]);
  });
});
