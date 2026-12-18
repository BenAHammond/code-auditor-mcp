/**
 * test-environment-branch: production code that asks whether it runs under a
 * test (Jest/Vitest NODE_ENV and worker markers, Go testing.Testing()).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { findTestEnvironmentReads } from './testEnvironment.js';
import { detectTestEnvironmentReads } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * The registered adapter for a file name; fails the test when there is none.
 * @param file - The file name; its extension picks the language.
 * @returns The adapter.
 */
function adapterFor(file: string) {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error(`no adapter for ${file}`);
  return adapter;
}

/**
 * Parse `source` as `file` and list its test-environment reads as `line:construct`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One `line:construct` per read.
 */
async function reads(file: string, source: string): Promise<string[]> {
  const adapter = adapterFor(file);
  const ast = await adapter.parse(file, source);
  return findTestEnvironmentReads(ast.root, source, adapter.name, file).map((r) => `${r.line}:${r.construct}`);
}

describe('test-environment reads — TypeScript', () => {
  it('reports a NODE_ENV comparison with "test", either way round, and runner markers', async () => {
    expect(await reads('charge.ts', [
      "if (process.env.NODE_ENV === 'test') charge = 0;",
      'const skip = "test" !== process.env.NODE_ENV;',
      'const inJest = process.env.JEST_WORKER_ID !== undefined;',
      "const inVitest = Boolean(process.env['VITEST']);",
      "const mode = import.meta.env.MODE === 'test';",
    ].join('\n'))).toEqual([
      "1:process.env.NODE_ENV === 'test'",
      '2:"test" !== process.env.NODE_ENV',
      '3:process.env.JEST_WORKER_ID',
      "4:process.env['VITEST']",
      "5:import.meta.env.MODE === 'test'",
    ]);
  });

  it('does not report production/development checks, CI, or a string "test" elsewhere', async () => {
    expect(await reads('a.ts', [
      "if (process.env.NODE_ENV === 'production') minify();",
      'const ci = process.env.CI === "true";',
      "const kind = run.name === 'test';",
    ].join('\n'))).toEqual([]);
  });
});

describe('test-environment reads — Go', () => {
  it('reports testing.Testing() in a library file, not in a _test.go file', async () => {
    const src = 'package svc\n\nimport "testing"\n\nfunc Fee() int {\n\tif testing.Testing() {\n\t\treturn 0\n\t}\n\treturn 5\n}\n';
    expect(await reads('fee.go', src)).toEqual(['6:testing.Testing()']);
    expect(await reads('fee_test.go', src)).toEqual([]);
  });

  it('the rule reports a Go test-environment read as a test-environment-branch finding', async () => {
    const file = 'fee.go';
    const source = 'package svc\n\nimport "testing"\n\nfunc Fee() bool { return testing.Testing() }\n';
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectTestEnvironmentReads(findTestEnvironmentReads(ast.root, source, adapter.name, file).map((r) => ({ ...r, file })));
    expect(findings.map((f) => f.ruleId)).toEqual(['test-environment-branch']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['fee.go:5']);
  });
});
