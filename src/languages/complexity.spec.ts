/**
 * Go cyclomatic complexity is gocyclo's (fzipp/gocyclo complexity.go `Visit`),
 * and the two readers of it — the adapter's `getComplexity` (what
 * solid/method-complexity and the file-symbols fact read) and the
 * function-index fact — read the same number.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from './index.js';
import { parseOne } from '../phase/runner.js';
import { extractFunctionIndex } from './readers/functionIndex.js';
import type { AstFile } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** Both readers' complexity for the named function in a Go source. */
async function complexities(source: string, name: string): Promise<{ adapter: number; index: number }> {
  const file = (await parseOne({ path: 'k.go', content: source })) as AstFile;
  try {
    const node = file.adapter.findNodes(file.ast, { custom: (n) => n.type === 'function_declaration' })
      .find((n) => file.adapter.getNodeText(n, file.source).startsWith(`func ${name}(`))!;
    const index = extractFunctionIndex(file).find((f) => f.name === name)!.complexity;
    return { adapter: file.adapter.getComplexity(node), index };
  } finally {
    file.ast.dispose?.();
  }
}

describe('Go cyclomatic complexity (gocyclo)', () => {
  it('switch with default: 1 + two cases = 3; the switch and default add nothing', async () => {
    const src = `package k

func kind(x int) string {
	switch x {
	case 1:
		return "a"
	case 2:
		return "b"
	default:
		return "z"
	}
}
`;
    expect(await complexities(src, 'kind')).toEqual({ adapter: 3, index: 3 });
  });

  it('select, range and boolean operators: 1 + range + two comm cases + if + && + || = 7', async () => {
    const src = `package k

func pump(in <-chan int, out chan<- int, done <-chan struct{}, a, b, c bool) {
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
}
`;
    expect(await complexities(src, 'pump')).toEqual({ adapter: 7, index: 7 });
  });
});

/** The adapter's complexity for each function-like node of a source, by the name it declares or is bound to. */
async function complexitiesByName(path: string, source: string): Promise<Map<string, number>> {
  const file = (await parseOne({ path, content: source })) as AstFile;
  try {
    const out = new Map<string, number>();
    for (const fn of extractFunctionIndex(file)) out.set(fn.name, fn.complexity);
    return out;
  } finally {
    file.ast.dispose?.();
  }
}

describe('nested functions (TypeScript counts each function on its own, as ESLint does)', () => {
  const ifs = (n: number) => Array.from({ length: n }, (_, i) => `    if (x === ${i}) return ${i};`).join('\n');

  it('a nested arrow is not charged to the outer function', async () => {
    const src = `export function outer(flag: boolean) {
  if (flag) return null;
  const inner = (x: number) => {
${ifs(30)}
    return -1;
  };
  return inner;
}
`;
    const byName = await complexitiesByName('k.ts', src);
    expect(byName.get('outer')).toBe(2);
    expect(byName.get('inner')).toBe(31);
  });

  it('a Go func literal still counts toward its enclosing function', async () => {
    const src = `package k

func run(a, b, c bool) {
	if a {
	}
	f := func() {
		if b {
		}
		if c {
		}
	}
	f()
}
`;
    expect(await complexities(src, 'run')).toEqual({ adapter: 4, index: 4 });
  });
});
