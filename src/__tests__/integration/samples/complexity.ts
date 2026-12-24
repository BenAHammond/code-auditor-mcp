/**
 * Cyclomatic complexity per TypeScript function shape, read end to end: each
 * case sets maxMethodComplexity one below the shape's complexity, so exactly
 * one finding fires and its message names the complexity. They replace the
 * spec-19 complexity-per-shape unit test of the adapter's getComplexity().
 */
import type { CaseSample, CaseSamples } from './types.js';

/** A case for a module whose one function has cyclomatic complexity `complexity`. */
const shape = (name: string, complexity: number, code: string): CaseSample => ({
  name: `${name}: complexity ${complexity}`,
  path: 'shape.ts',
  code: `${code}\n`,
  ownProject: true,
  config: { solid: { maxMethodComplexity: complexity - 1 } },
  count: 1,
  mentions: [`cyclomatic complexity ${complexity},`],
});

/** A Go `shape`: the same case, read from a .go file (gocyclo's count). */
const goShape = (name: string, complexity: number, code: string): CaseSample => ({
  ...shape(`Go: ${name}`, complexity, `package k\n\n${code}`),
  path: 'shape.go',
});

/** `n` sequential `if v == i { return … }` guards, one decision each. */
const goGuards = (n: number, first?: string): string =>
  Array.from({ length: n }, (_, i) => `\tif ${i === 0 && first ? first : `a == ${i}`} {\n\t\treturn ${i}, "", nil\n\t}`).join('\n');

/** A Go function over function-size's parameter (6) and return (2) limits, with `body` deciding its complexity. */
const goSized = (body: string): string => `package p

func Kitchen(a, b, c, d, e, f, g int) (int, string, error) {
${body}
\treturn 0, "", nil
}
`;

/** function-size cases: Go complexity is gocyclo's count, the number every other rule reads. */
const FUNCTION_SIZE_CASES: CaseSamples = {
  'function-size': {
    valid: [{
      name: 'Go: a switch statement and its default clause add nothing (gocyclo 20, at the limit)',
      path: 'kitchen.go',
      code: goSized(`${goGuards(18)}\n\tswitch b {\n\tcase 1:\n\t\treturn 1, "", nil\n\tdefault:\n\t}`),
      ownProject: true,
    }],
    invalid: [{
      name: 'Go: && is a decision point (gocyclo 21, over the limit)',
      path: 'kitchen.go',
      code: goSized(goGuards(19, 'a == 0 && b == 0')),
      ownProject: true,
      count: 1,
      mentions: ['cyclomatic complexity 21;'],
    }],
  },
};

/** method-complexity cases, one per function shape. */
export const COMPLEXITY_CASES: CaseSamples = {
  'solid/method-complexity': {
    invalid: [
      shape('if / else if / else', 3, `export function branched(a: number): string {
  if (a > 0) {
    return 'positive';
  } else if (a < 0) {
    return 'negative';
  } else {
    return 'zero';
  }
}`),
      shape('a ternary', 2, `export function ternary(n: number): string {
  return n % 2 === 0 ? 'even' : 'odd';
}`),
      shape('a for…of loop', 2, `export function withLoop(items: number[]): number {
  let sum = 0;
  for (const item of items) {
    sum += item;
  }
  return sum;
}`),
      shape('a while loop', 2, `export function whileLoop(n: number): number {
  let i = 0;
  while (i < n) {
    i++;
  }
  return i;
}`),
      shape('&& and ||', 3, `export function logicalOps(a: boolean, b: boolean, c: boolean): boolean {
  return (a && b) || c;
}`),
      shape('a switch with two cases and a default', 3, `export function switcher(x: string): number {
  switch (x) {
    case 'a':
      return 1;
    case 'b':
      return 2;
    default:
      return 0;
  }
}`),
      shape('a plain function', 1, `export function simple(a: number, b: number): number {
  return a + b;
}`),
      shape('an expression arrow', 1, 'export const arrow = (a: number, b: number): number => a + b;'),
      {
        ...shape('a block arrow and its branchless .map callback, each its own function', 1, `export const blockArrow = (items: string[]): string[] => {
  return items.map((i) => i.trim());
};`),
        count: 2,
      },
      shape('an async function', 1, `export async function fetcher(url: string): Promise<string> {
  const resp = await fetch(url);
  return resp.text();
}`),
      shape('a generator', 1, `export function* gen(): Generator<number> {
  yield 1;
  yield 2;
}`),
      shape('a class method', 1, `export class Calc {
  add(a: number, b: number): number {
    return a + b;
  }
}`),
      shape('object spread assembly', 1, `export function assemble(record: { id: string; fields: Record<string, string> }) {
  const { id, fields } = record;
  const attrs = { ...fields, source: 'engine' };
  return { id, attrs, normalized: true };
}`),
      {
        ...shape('an inner arrow owns its own branch, not the outer function', 2, `export function outer(items: Array<{ a: number }>): string[] {
  return items.map((item) => {
    if (item.a > 0) {
      return 'positive';
    }
    return 'zero';
  });
}`),
        // Threshold 1: the inner arrow (2) fires; the outer function (1) must not.
        config: { solid: { maxMethodComplexity: 1 } },
      },
      goShape('a switch with two cases and a default: the switch and default add nothing', 3, `func Kind(x int) string {
	switch x {
	case 1:
		return "a"
	case 2:
		return "b"
	default:
		return "z"
	}
}`),
      goShape('range, two select comm cases, an if, && and ||', 7, `func Pump(in <-chan int, out chan<- int, done <-chan struct{}, a, b, c bool) {
	for range in {
		select {
		case v := <-in:
			out <- v
		case <-done:
			return
		default:
		}
	}
	if a && b || c {
		return
	}
}`),
      goShape('a func literal counts toward its enclosing function', 4, `func Run(a, b, c bool) {
	if a {
	}
	f := func() {
		if b {
		}
		if c {
		}
	}
	f()
}`),
      // .mts/.cts are TypeScript and .mjs/.cjs JavaScript: each is parsed, not read as an empty file.
      ...([
        ['mts', 'export function pick(n: number): string {\n  return n > 0 ? "up" : "down";\n}'],
        ['cts', 'function pick(n: number): string {\n  return n > 0 ? "up" : "down";\n}\nexport = pick;'],
        ['mjs', 'export function pick(n) {\n  return n > 0 ? "up" : "down";\n}'],
        ['cjs', 'function pick(n) {\n  return n > 0 ? "up" : "down";\n}\nmodule.exports = { pick };'],
      ] as const).map(([extension, code]) => ({ ...shape(`a ternary in a .${extension} file`, 2, code), path: `shape.${extension}` })),
      // A 20,000-term concatenation is converted without overflowing the stack, so the function is still read.
      shape('a ternary beside a 20,000-term concatenation', 2,
        `export function joined(n: number): string {\n  const all = ${Array.from({ length: 20_000 }, (_, i) => `"t${i}"`).join(' + ')};\n  return n > 0 ? all : "";\n}`),
      // The same for Go (20,000 terms is past any recursive walker's stack): every
      // Go reader walks the deep tree without recursion.
      goShape('an if beside a 20,000-term concatenation', 2,
        `func Joined(n int) string {\n\tall := ${Array.from({ length: 20_000 }, (_, i) => `"t${i}"`).join(' + ')}\n\tif n > 0 {\n\t\treturn all\n\t}\n\treturn ""\n}`),
    ],
  },
};

export { FUNCTION_SIZE_CASES };
