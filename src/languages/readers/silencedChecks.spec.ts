/**
 * silenced-check: a focused or skipped test, or a suppression without the
 * reason its authority requires (ESLint no-only-tests, jest no-disabled-tests,
 * ban-ts-comment allow-with-description, eslint-comments/require-description,
 * golangci nolintlint require-specific).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { findSilencedChecks, testFocusKind, unexplainedSuppression } from './silencedChecks.js';
import { detectSilencedChecks } from '../../phase/rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Parse `source` as `file` and list its silencing constructs as `line:construct`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One `line:construct` per construct.
 */
async function silenced(file: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file)!;
  const ast = await adapter.parse(file, source);
  return findSilencedChecks(ast.root, source, adapter.name, file).map((c) => `${c.line}:${c.construct}`);
}

describe('silenced-check — tests', () => {
  it('reports a focused test, which skips every other test in the file', async () => {
    expect(await silenced('a.spec.ts', [
      "describe('cart', () => {",
      "  it.only('charges the card', () => {});",
      "  it('refunds', () => {});",
      '});',
    ].join('\n'))).toEqual(['2:it.only']);
  });

  it('reports a skipped test unless a comment says why', async () => {
    expect(await silenced('a.spec.ts', [
      "it.skip('refunds', () => {});",
      '// flaky against the sandbox clock; tracked in the payments board',
      "it.skip('retries', () => {});",
      "xit('voids', () => {}); // needs the void endpoint, not deployed yet",
    ].join('\n'))).toEqual(['1:it.skip']);
  });

  it('reads the aliases and leaves ordinary calls alone', () => {
    expect(testFocusKind('fit')).toBe('focused-test');
    expect(testFocusKind('describe.only')).toBe('focused-test');
    expect(testFocusKind('xdescribe')).toBe('skipped-test');
    expect(testFocusKind('test.skip.each')).toBe('skipped-test');
    expect(testFocusKind('it.each')).toBeNull();
    expect(testFocusKind('list.only')).toBeNull();
    expect(testFocusKind('skip')).toBeNull();
  });
});

describe('silenced-check — Go skips and inverted tests', () => {
  it('reports an unconditional Go t.Skip / t.SkipNow in a _test.go file, not a conditional or explained one', async () => {
    const src = [
      'package svc',
      '',
      'import "testing"',
      '',
      'func TestFee(t *testing.T) {',
      '\tt.Skip("flaky")',
      '}',
      '',
      'func TestSlow(t *testing.T) {',
      '\tif testing.Short() {',
      '\t\tt.Skip("slow")',
      '\t}',
      '\t// needs a live database',
      '\tt.SkipNow()',
      '}',
      '',
      'func TestGone(t *testing.T) {',
      '\tt.SkipNow()',
      '}',
    ].join('\n');
    expect(await silenced('fee_test.go', src)).toEqual(['6:t.Skip', '18:t.SkipNow']);
    expect(await silenced('fee.go', src)).toEqual([]);
  });

  it('reports a Vitest test.fails / it.fails unless a comment says why', async () => {
    expect(await silenced('a.spec.ts', [
      "it.fails('totals', () => { expect(total()).toBe(3); });",
      '// known bug #12: rounding',
      "test.fails('rounds', () => { expect(round(1.5)).toBe(2); });",
    ].join('\n'))).toEqual(['1:it.fails']);
  });
});

describe('silenced-check — suppression comments', () => {
  it('reports @ts-ignore with no text after it, and accepts a described one', async () => {
    expect(await silenced('a.ts', [
      '// @ts-ignore',
      'const a: number = "x";',
      '// @ts-expect-error -- upstream types omit this field',
      'const b = row.legacyId;',
      '/* @ts-expect-error */',
      'const c = row.other;',
    ].join('\n'))).toEqual(['1:@ts-ignore', '5:@ts-expect-error']);
  });

  it('requires a `-- reason` on an eslint-disable directive', () => {
    expect(unexplainedSuppression('// eslint-disable-next-line no-console', 'typescript')?.construct).toBe('eslint-disable-next-line');
    expect(unexplainedSuppression('/* eslint-disable */', 'typescript')?.construct).toBe('eslint-disable');
    expect(unexplainedSuppression('// eslint-disable-line no-console -- CLI output', 'typescript')).toBeNull();
  });

  it('does not read ordinary comments as directives', () => {
    expect(unexplainedSuppression('// we ignore @ts errors here only in prose', 'typescript')).toBeNull();
    expect(unexplainedSuppression('// see eslint docs for disable comments', 'typescript')).toBeNull();
  });

  it('reports a Go //nolint that names no linter, and accepts a named one', async () => {
    expect(await silenced('a.go', [
      'package a',
      '',
      'func f() {',
      '\tg() //nolint',
      '\th() //nolint:errcheck // best-effort cleanup',
      '}',
    ].join('\n'))).toEqual(['4://nolint']);
  });

  it('the rule reports the Go //nolint as a silenced-check finding on its line', async () => {
    const file = 'svc.go';
    const source = ['package svc', '', 'func f() {', '\tg() //nolint', '}'].join('\n');
    const adapter = LanguageRegistry.getInstance().getAdapterForFile(file)!;
    const ast = await adapter.parse(file, source);
    const facts = findSilencedChecks(ast.root, source, adapter.name).map((c) => ({ ...c, file }));
    const findings = detectSilencedChecks(facts);
    expect(findings.map((f) => f.ruleId)).toEqual(['silenced-check']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['svc.go:4']);
  });
});
