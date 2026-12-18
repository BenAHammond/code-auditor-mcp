/**
 * A test that mocks the module it is named after: `vi.mock('./price')` in
 * `src/price.test.ts`. The test then exercises the mock, not the code; it
 * passes whatever `price.ts` does. No jest or vitest lint rule judges which
 * module is mocked, so the shape follows the runners' documented semantics:
 * `vi.mock(path)` / `jest.mock(path)` with no factory automocks the module (or
 * loads its `__mocks__` file), and a factory replaces it. A factory that loads
 * the original (`importOriginal`, `vi.importActual`, `jest.requireActual`) is
 * a partial mock that keeps the real code, and `{ spy: true }` keeps it too;
 * neither is reported.
 *
 * The subject is the module with the test's name stem (`price.test.ts`,
 * `price.spec.ts`, `__tests__/price.ts` → `price`) in the test's directory, or
 * in the parent of a `__tests__` directory.
 */
import * as path from 'node:path';
import type { ASTNode } from '../languages/types.js';

/** One mock of the test's own subject. */
export interface MockedSubject {
  line: number;
  column: number;
  /** The mocking call, e.g. `vi.mock`. */
  call: string;
  /** The module specifier as written. */
  specifier: string;
}

const MOCK_CALLS = /^(vi|jest)\.(mock|doMock|unstable_mockModule)$/;
const ORIGINAL = /\b(importOriginal|importActual|requireActual|importMock|requireMock)\b/;
const FUNCTIONS = new Set(['arrow_function', 'function_expression']);
const STRINGS = new Set(['string', 'template_string']);

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** A path without its source extension and a trailing `/index`. */
const moduleKey = (p: string): string => p.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');

/**
 * The module a test file is named after, as an extensionless absolute path; undefined for a file that names none.
 * @param testFile - The test file's absolute path.
 * @returns The subject's module key.
 */
export function subjectOf(testFile: string): string | undefined {
  const dir = path.dirname(testFile);
  const name = path.basename(testFile).replace(/\.[cm]?[jt]sx?$/, '');
  const stem = name.replace(/[._](test|spec)$/, '');
  if (path.basename(dir) === '__tests__') return path.join(path.dirname(dir), stem);
  return stem === name ? undefined : path.join(dir, stem);
}

/** Whether a mock factory keeps the real module: it loads the original or its first parameter, or is `{ spy: true }`. */
function keepsOriginal(factory: ASTNode | undefined, source: string): boolean {
  if (!factory) return false;
  const text = textOf(source, factory);
  if (factory.type === 'object') return /\bspy\s*:\s*true\b/.test(text);
  if (!FUNCTIONS.has(factory.type)) return true;
  if (ORIGINAL.test(text)) return true;
  // `async (orig) => ({ ...(await orig()), now: () => 0 })`: the factory's argument is the original's loader.
  const params = factory.children?.find((c) => c.type === 'formal_parameters') ?? factory.children?.find((c) => c.type === 'identifier');
  const first = params?.type === 'identifier' ? params : params?.children?.find((c) => c.type === 'identifier' || c.type === 'required_parameter');
  const name = first ? textOf(source, first).split(/[:=\s]/)[0] : '';
  const body = factory.children?.[factory.children.length - 1];
  return name !== '' && body !== undefined && new RegExp(`\\b${name}\\b`).test(textOf(source, body));
}

/**
 * Every mock of a test file's own subject, replaced rather than kept.
 * @param root - The test file's AST root.
 * @param source - Its source text.
 * @param file - Its absolute path.
 * @returns The mocks, in source order.
 */
export function findMockedSubjects(root: ASTNode, source: string, file: string): MockedSubject[] {
  const subject = subjectOf(file);
  if (!subject) return [];
  const out: MockedSubject[] = [];
  const visit = (n: ASTNode): void => {
    if (n.type === 'call_expression') {
      const callee = n.children?.[0] ? textOf(source, n.children[0]) : '';
      const args = (n.children?.find((c) => c.type === 'arguments')?.children ?? []).filter((c) => !['(', ')', ','].includes(c.type));
      const [spec, factory] = args;
      if (MOCK_CALLS.test(callee) && spec && STRINGS.has(spec.type)) {
        const specifier = textOf(source, spec).slice(1, -1);
        const relative = specifier.startsWith('.');
        if (relative && moduleKey(path.resolve(path.dirname(file), specifier)) === moduleKey(subject) && !keepsOriginal(factory, source)) {
          out.push({ line: n.location.start.line, column: n.location.start.column + 1, call: callee, specifier });
        }
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return out;
}
