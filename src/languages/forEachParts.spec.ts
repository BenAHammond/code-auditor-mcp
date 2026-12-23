/**
 * `forEachParts` splits a for-each loop into the element(s) it binds per pass,
 * the collection it iterates and its body: TypeScript `for…of`/`for…in`, and
 * Go's `for … range`. Other loops, and other nodes, answer null.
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

/** Each for-each loop in the file as `elements | iterable | body-first-line`. */
async function loops(path: string, content: string): Promise<string[]> {
  const file = (await parseOne({ path, content })) as AstFile;
  const text = (n: ASTNode): string => file.adapter.getNodeText(n, file.source) ?? '';
  const out: string[] = [];
  const visit = (node: ASTNode): void => {
    const parts = file.adapter.forEachParts(node);
    if (parts) out.push(`${parts.elements.map(text).join(',')} | ${text(parts.iterable)} | ${text(parts.body).split('\n')[0]}`);
    for (const child of file.adapter.getChildren(node)) visit(child);
  };
  visit(file.ast.root);
  return out;
}

describe('forEachParts', () => {
  it('TypeScript for…of gives its element, iterable and body; a counted for gives none', async () => {
    const code = 'for (const row of load(db)) { save(row); }\nfor (let i = 0; i < n; i++) { f(i); }\n';
    expect(await loops('k.ts', code)).toEqual(['row | load(db) | { save(row); }']);
  });

  it('Go for…range gives each bound name; a condition loop gives none', async () => {
    const code = 'package p\n\nfunc f() {\n\tfor _, row := range load(db) {\n\t\tsave(row)\n\t}\n\tfor i < n {\n\t\ti++\n\t}\n}\n';
    expect(await loops('k.go', code)).toEqual(['_,row | load(db) | {']);
  });
});
