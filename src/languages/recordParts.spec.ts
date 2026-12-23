/**
 * `recordParts` reads a record literal through the seam: its entries as key /
 * value nodes, whether it states its own type, and the declared type it names.
 * The duplicate-shape fragments are built from it in every language.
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

/** Every assigned record in the file: `target: typed? Type? {key=value|key=∅ …}`. */
async function records(path: string, content: string): Promise<string[]> {
  const file = (await parseOne({ path, content })) as AstFile;
  const text = (n: ASTNode) => file.adapter.getNodeText(n, file.source);
  const out: string[] = [];
  const visit = (node: ASTNode): void => {
    const assignment = file.adapter.assignmentParts(node);
    const record = assignment?.values.length === 1 ? file.adapter.recordParts(assignment.values[0]) : null;
    if (assignment && record) {
      const entries = record.entries.map((e) => `${text(e.key)}=${e.value ? text(e.value) : '∅'}`).join(' ');
      out.push(`${text(assignment.targets[0])}: ${record.typed ? 'typed' : 'untyped'} ${record.namedType ? text(record.namedType) : '-'} {${entries}}`);
    }
    for (const child of file.adapter.getChildren(node)) visit(child);
  };
  visit(file.ast.root);
  return out;
}

describe('recordParts', () => {
  it('TypeScript objects take their target type; a method entry has no value', async () => {
    const code = `const cfg = { id: 1, "name": 'a', [key]: 2, model, run() {} };\n`;
    expect(await records('k.ts', code)).toEqual([`cfg: untyped - {id=1 "name"='a' [key]=2 model=model run=∅}`]);
  });

  it('Go composite literals state their type; a named type is kept, a map type is not, & is seen through', async () => {
    const code = `package p
func f() {
	c := &Config{Host: "h", Port: 1}
	var m = map[string]int{"a": 1}
}
`;
    expect(await records('k.go', code)).toEqual([
      'c: typed Config {Host="h" Port=1}',
      'm: typed - {"a"=1}',
    ]);
  });
});
