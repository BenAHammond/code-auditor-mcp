/**
 * `assignedValues` is the seam a reader asks what a declaration, declarator or
 * assignment stores, whatever the target looks like (`obj.sql = …` included):
 * the SQL-literal readers use it to find a query held in a variable.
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

/** The outermost assignment-like nodes in the file, each as the texts of the values it stores. */
async function stored(path: string, content: string): Promise<string[][]> {
  const file = (await parseOne({ path, content })) as AstFile;
  const out: string[][] = [];
  const visit = (node: ASTNode): void => {
    const values = file.adapter.assignedValues(node);
    if (values) {
      out.push(values.map((v) => file.adapter.getNodeText(v, file.source)));
      return;
    }
    for (const child of file.adapter.getChildren(node)) visit(child);
  };
  visit(file.ast.root);
  return out;
}

describe('assignedValues', () => {
  it('TypeScript reads declarations, declaration groups and assignments', async () => {
    const code = `const q = "SELECT 1", n = 2;
obj.sql = \`SELECT 2\`;
run(q);
`;
    expect(await stored('k.ts', code)).toEqual([['"SELECT 1"', '2'], ['`SELECT 2`']]);
  });

  it('Go reads short declarations, var groups and assignments, with value lists opened', async () => {
    const code = `package p
func f() {
	a, b := "SELECT 1", 2
	var q = \`SELECT 2\`
	q = "SELECT 3"
	run(q)
}
`;
    expect(await stored('k.go', code)).toEqual([['"SELECT 1"', '2'], ['`SELECT 2`'], ['"SELECT 3"']]);
  });
});
