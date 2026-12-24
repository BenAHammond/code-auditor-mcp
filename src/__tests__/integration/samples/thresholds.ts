/**
 * Threshold boundaries and wrapping contexts: a count rule fires exactly past
 * its maximum wherever the code sits (a method, an IIFE, a try block, a branch),
 * and a query in a loop is per item in each loop form and wrapper. They replace
 * the property-based-generators unit spec.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** A function of `n` parameters. */
const fnOf = (n: number): string => {
  const params = Array.from({ length: n }, (_, i) => `p${i}`);
  return `function f(${params.join(', ')}) {\n  return [${params.join(', ')}];\n}`;
};

/** A class of `m` one-line methods. */
const classOf = (m: number): string =>
  `class Big {\n${Array.from({ length: m }, (_, i) => `  m${i}() { return ${i}; }`).join('\n')}\n}`;

/** The contexts a declaration is wrapped in. */
const WRAPS: ReadonlyArray<[string, (s: string) => string]> = [
  ['a class method', (s) => `export class W {\n  m() {\n${s}\n    return f;\n  }\n}`],
  ['an IIFE', (s) => `(() => {\n${s}\n})();`],
  ['a try block', (s) => `export function wrapper() {\n  try {\n${s}\n  } catch (e) {\n    return e;\n  }\n}`],
  ['an if branch', (s) => `export function wrapper(x: boolean) {\n  if (x) {\n${s}\n  }\n}`],
];

/** One invalid case per wrap: `decl` inside each context still fires once. */
const wrapped = (what: string, decl: string): CaseSample[] =>
  WRAPS.map(([where, wrap]) => ({ name: `${what} inside ${where}`, path: 'wrapped.ts', code: wrap(decl), count: 1 }));

/** The D1 handle the loop cases query through. */
const D1 = 'const db: D1Database = getDb();\n';

/** The loop forms, each issuing one query per pass. */
const LOOPS: ReadonlyArray<[string, string]> = [
  ['a counting for', 'for (let i = 0; i < n; i++) { db.query("SELECT * FROM t WHERE id = ?", [i]); }'],
  ['a for…in', 'for (const k in obj) { db.query("SELECT * FROM t WHERE k = ?", [k]); }'],
  ['a while', 'while (cond()) { db.query("SELECT * FROM t WHERE x = ?", [next()]); }'],
];

/** Threshold-boundary and wrapping cases. */
export const THRESHOLD_CASES: CaseSamples = {
  'parameter-count': {
    valid: [{ name: 'exactly the maximum of 6 parameters', path: 'params.ts', code: fnOf(6) }],
    invalid: wrapped('7 parameters', fnOf(7)),
  },
  'solid/class-size': {
    valid: [{ name: 'exactly the maximum of 20 methods', path: 'big.ts', code: classOf(20) }],
    invalid: wrapped('21 methods', classOf(21)),
  },
  'loop-query': {
    invalid: [
      ...LOOPS.map(([form, loop]): CaseSample => ({
        name: `a query per pass of ${form}`,
        path: 'loops.ts',
        code: `${D1}export function run(n: number, obj: Record<string, unknown>, cond: () => boolean, next: () => number) {\n  ${loop}\n}\n`,
        count: 1,
      })),
      ...WRAPS.map(([where, wrap]): CaseSample => ({
        name: `a query per item inside ${where}`,
        path: 'wrapped.ts',
        code: D1 + wrap('    const f = 0;\n    for (const id of ids) { db.query("SELECT * FROM t WHERE id = ?", [id]); }'),
        count: 1,
      })),
    ],
  },
};
