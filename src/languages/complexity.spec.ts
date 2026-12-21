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
