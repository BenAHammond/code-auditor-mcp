/**
 * `declaredValues` is the seam a reader splits one declaration node through:
 * the plain names it binds, each with its initializer. TypeScript answers for
 * `variable_declarator`; Go for `x := e`, `var x = e` and `const x = e`,
 * pairing names with values by position.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from './index.js';
import { parseOne } from '../phase/runner.js';
import type { AstFile } from '../phase/types.js';
import type { ASTNode } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** Every declaration in the file, as `name=<initializer text>` (`name=∅` when it has none). */
async function bindings(path: string, content: string): Promise<string[]> {
  const file = (await parseOne({ path, content })) as AstFile;
  const out: string[] = [];
  const visit = (node: ASTNode): void => {
    for (const { name, value } of file.adapter.declaredValues(node)) {
      out.push(`${name}=${value ? file.adapter.getNodeText(value, file.source) : '∅'}`);
    }
    for (const child of file.adapter.getChildren(node)) visit(child);
  };
  visit(file.ast.root);
  return out;
}

describe('declaredValues', () => {
  it('TypeScript gives each plain declarator its initializer', async () => {
    const code = `const stmt = db.prepare(sql);
let count: number = 0;
let pending;
const { a, b } = pair;
`;
    expect(await bindings('k.ts', code)).toEqual(['stmt=db.prepare(sql)', 'count=0', 'pending=∅']);
  });

  it('Go pairs names with values, and a lone call initializes every name', async () => {
    const code = `package p

const limit = 10

func run() {
	var total = 0
	a, b := 1, 2
	stmt, err := db.Prepare(query)
	_ = err
}
`;
    expect(await bindings('k.go', code)).toEqual([
      'limit=10', 'total=0', 'a=1', 'b=2', 'stmt=db.Prepare(query)', 'err=db.Prepare(query)',
    ]);
  });

  it('a node that declares nothing binds nothing', async () => {
    const file = (await parseOne({ path: 'k.ts', content: 'f(x);\n' })) as AstFile;
    expect(file.adapter.declaredValues(file.ast.root)).toEqual([]);
  });
});
