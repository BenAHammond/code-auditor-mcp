/**
 * The seam's expression wrappers: `groupedExpression` opens parentheses,
 * `awaitedExpression` opens an await, and `indexedObject` names what an index
 * access reads from. Each adapter answers for its grammar; a language without
 * the construct answers null.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from './index.js';
import { parseOne } from '../phase/runner.js';
import type { AstFile } from '../phase/types.js';
import type { ASTNode, LanguageAdapter } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

type Probe = 'groupedExpression' | 'awaitedExpression' | 'indexedObject';

/** The text of every non-null answer the probe gives over the file, in walk order. */
async function answers(path: string, content: string, probe: Probe): Promise<string[]> {
  const file = (await parseOne({ path, content })) as AstFile;
  const adapter: LanguageAdapter = file.adapter;
  const out: string[] = [];
  const visit = (node: ASTNode): void => {
    const inner = adapter[probe](node);
    if (inner) out.push(adapter.getNodeText(inner, file.source));
    for (const child of adapter.getChildren(node)) visit(child);
  };
  visit(file.ast.root);
  return out;
}

describe('expression wrappers', () => {
  it('TypeScript opens parentheses, awaits and subscripts', async () => {
    const code = 'const a = (db);\nconst b = await load();\nconst c = rows[i];\n';
    expect(await answers('k.ts', code, 'groupedExpression')).toEqual(['db']);
    expect(await answers('k.ts', code, 'awaitedExpression')).toEqual(['load()']);
    expect(await answers('k.ts', code, 'indexedObject')).toEqual(['rows']);
  });

  it('Go opens parentheses and index expressions, and has no await', async () => {
    const code = 'package p\n\nfunc f() {\n\ta := (db)\n\tc := rows[i]\n\t_, _ = a, c\n}\n';
    expect(await answers('k.go', code, 'groupedExpression')).toEqual(['db']);
    expect(await answers('k.go', code, 'awaitedExpression')).toEqual([]);
    expect(await answers('k.go', code, 'indexedObject')).toEqual(['rows']);
  });

  it('Lua opens parentheses and bracket indexes, and has no await', async () => {
    const code = 'local a = (db)\nlocal c = rows[i]\n';
    expect(await answers('k.lua', code, 'groupedExpression')).toEqual(['db']);
    expect(await answers('k.lua', code, 'awaitedExpression')).toEqual([]);
    expect(await answers('k.lua', code, 'indexedObject')).toEqual(['rows']);
  });
});
