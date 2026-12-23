/**
 * fixture-special-case: code that returns a test's expected output for its input.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { tempDir } from '../__tests__/helpers/tempDir.js';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { fixtureMatches } from './fixtureSpecialCases.js';
import { findSpecialCases } from '../languages/readers/specialCases.js';
import { detectFixtureSpecialCases } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const isTest = (f: string): boolean => /\.(spec|test)\.[jt]sx?$|_test\.go$|\/__tests__\//.test(f);

/**
 * Write `files` under a temp root, then run the rule on `source` and list `line:message-test-ref`.
 * @param files - Relative path → content (the source and its tests).
 * @param source - The audited file's relative path.
 * @returns One `line:test:line` per finding.
 */
async function specialCased(files: Record<string, string>, source: string): Promise<string[]> {
  const root = tempDir('ca-fixture-');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(source);
  if (!adapter) throw new Error(`no adapter for ${source}`);
  const ast = await adapter.parse(source, files[source]);
  const facts = findSpecialCases(ast.root, files[source], adapter.name).map((c) => ({ ...c, file: source }));
  return detectFixtureSpecialCases(facts, fixtureMatches(facts, root), isTest, root).map((f) => `${f.ruleId}:${f.line}:${/in (\S+:\d+),/.exec(f.message)?.[1]}`);
}

describe('fixture-special-case', () => {
  it('reports a branch returning the expected output for the test input, naming the test line', async () => {
    expect(await specialCased({
      'src/tax.ts': "export function rate(zip: string): number {\n  if (zip === 'CA-94110') return 0.0863;\n  return lookup(zip);\n}\n",
      'src/tax.spec.ts': "import { rate } from './tax.js';\n\nit('rates', () => {\n  expect(rate('CA-94110')).toEqual(0.0863);\n});\n",
    }, 'src/tax.ts')).toEqual(['fixture-special-case:2:src/tax.spec.ts:4']);
  });

  it('reads a Go table row in the package test and the first non-nil result', async () => {
    expect(await specialCased({
      'svc/tax.go': 'package svc\n\nfunc Rate(zip string) (float64, error) {\n\tif zip == "CA-94110" {\n\t\treturn 0.0863, nil\n\t}\n\treturn lookup(zip)\n}\n',
      'svc/tax_test.go': 'package svc\n\nvar cases = []struct{ zip string; want float64 }{\n\t{"CA-94110", 0.0863},\n}\n',
    }, 'svc/tax.go')).toEqual(['fixture-special-case:5:svc/tax_test.go:4']);
  });

  it('does not report an identity return or a member of a declared literal union', async () => {
    expect(await specialCased({
      'src/status.ts': "export function label(s: 'open' | 'closed'): string {\n  if (s === 'open') return 'Open';\n  return 'Closed';\n}\nexport function norm(s: string): string {\n  if (s === 'error') return 'error';\n  return 'ok';\n}\n",
      'src/status.spec.ts': "expect(label('open')).toBe('Open');\nexpect(norm('error')).toBe('error');\n",
    }, 'src/status.ts')).toEqual([]);
  });

  it('does not report trivial literals, literals on different test lines, or another file\'s test', async () => {
    expect(await specialCased({
      'src/text.ts': "export function trim(s: string): string {\n  if (s === '') return '';\n  if (s === 'abc') return 'xyz';\n  return s.trim();\n}\n",
      'src/text.spec.ts': "it('t', () => {\n  expect(trim('')).toBe('');\n  const input = 'abc';\n  expect(trim(input)).toBe('xyz');\n});\n",
      'src/other.spec.ts': "expect(trim('abc')).toBe('xyz');\n",
    }, 'src/text.ts')).toEqual([]);
  });
});
