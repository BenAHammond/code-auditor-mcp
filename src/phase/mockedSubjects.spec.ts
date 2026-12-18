/**
 * mocked-subject: a test that replaces the module it is named after.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { findMockedSubjects, subjectOf } from './mockedSubjects.js';
import { detectMockedSubjects } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Parse `source` as the test file `file` and list its subject mocks as `line:call:specifier`.
 * @param file - The test file's absolute path.
 * @param source - The test source.
 * @returns One entry per mock of the subject.
 */
async function mocked(file: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error('no adapter');
  const ast = await adapter.parse(file, source);
  return findMockedSubjects(ast.root, source, file).map((m) => `${m.line}:${m.call}:${m.specifier}`);
}

describe('mocked-subject', () => {
  it('names the subject by the test stem, beside it or above __tests__', () => {
    expect(subjectOf('/p/src/price.test.ts')).toBe('/p/src/price');
    expect(subjectOf('/p/src/price.spec.tsx')).toBe('/p/src/price');
    expect(subjectOf('/p/src/__tests__/price.ts')).toBe('/p/src/price');
    expect(subjectOf('/p/src/price.ts')).toBeUndefined();
  });

  it('reports the subject automocked or replaced by a factory', async () => {
    expect(await mocked('/p/src/price.test.ts', [
      "import { total } from './price';",
      "vi.mock('./price')",
      "jest.mock('./price.ts', () => ({ total: () => 0 }))",
      "vi.doMock('../src/price', () => ({ total: vi.fn() }))",
    ].join('\n'))).toEqual(['2:vi.mock:./price', '3:jest.mock:./price.ts', '4:vi.doMock:../src/price']);
    expect(await mocked('/p/src/__tests__/price.ts', "vi.mock('../price/index')")).toEqual(['1:vi.mock:../price/index']);
  });

  it('does not report a partial mock, a spy mock, another module, or a package', async () => {
    expect(await mocked('/p/src/price.test.ts', [
      "vi.mock('./price', async (importActual) => ({ ...(await importActual()), now: () => 0 }))",
      "vi.mock('./price', async (orig) => ({ ...(await orig()), now: () => 0 }))",
      "jest.mock('./price', () => ({ ...jest.requireActual('./price'), now: () => 0 }))",
      "vi.mock('./price', { spy: true })",
      "vi.mock('./tax')",
      "vi.mock('price')",
    ].join('\n'))).toEqual([]);
  });

  it('the rule reports each as a mocked-subject finding on the mock line', () => {
    const findings = detectMockedSubjects([{ file: 'src/price.test.ts', line: 2, column: 1, call: 'vi.mock', specifier: './price' }]);
    expect(findings.map((f) => f.ruleId)).toEqual(['mocked-subject']);
    expect(findings[0].line).toBe(2);
  });
});
