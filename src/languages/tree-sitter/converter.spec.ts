/**
 * toASTNode builds the tree iteratively: deep nesting (a long `+`
 * concatenation) no longer overflows the call stack, and the tree is the one
 * the former recursive walk produced. Sources are in-memory strings.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { initParsers, getParser } from './parser.js';
import { toASTNode, toSourceLocation, isSignificantAnonymous } from './converter.js';
import { getRawNode } from './rawNode.js';
import type { ASTNode } from '../types.js';

/** Parses in memory; a parser that returns no tree fails the test. */
function parse(language: 'go' | 'typescript', source: string) {
  const tree = getParser(language, false).parse(source);
  if (!tree) throw new Error(`${language} parser returned no tree`);
  return tree;
}

/** The former recursive conversion, kept here as the reference shape. */
function recursiveReference(node: TreeSitterNode, parent?: ASTNode): ASTNode {
  const astNode: ASTNode = { type: node.type, range: [node.startIndex, node.endIndex], location: toSourceLocation(node) };
  if (parent) astNode.parent = parent;
  const kids = node.children.filter((c) => c.isNamed || isSignificantAnonymous(c));
  if (kids.length > 0) astNode.children = kids.map((c) => recursiveReference(c, astNode));
  return astNode;
}

/** Walks both trees together, iteratively, asserting the same shape and links. */
function expectSameTree(actual: ASTNode, expected: ASTNode): number {
  let compared = 0;
  const work: Array<[ASTNode, ASTNode]> = [[actual, expected]];
  for (let item = work.pop(); item; item = work.pop()) {
    const [a, e] = item;
    compared++;
    expect([a.type, a.range, a.location, Object.keys(a)]).toEqual([e.type, e.range, e.location, Object.keys(e)]);
    expect((a.children ?? []).length).toBe((e.children ?? []).length);
    (a.children ?? []).forEach((child, i) => {
      expect(child.parent).toBe(a);
      const twin = e.children?.[i];
      if (twin) work.push([child, twin]);
    });
  }
  return compared;
}

const GO_SHALLOW = `package p

import "fmt"

// Greet says hello.
func Greet(name string) (string, error) {
\tif name == "" {
\t\treturn "", fmt.Errorf("empty")
\t}
\tfor i := 0; i < 3; i++ {
\t\tname += "!"
\t}
\treturn "hi " + name, nil
}
`;

describe('toASTNode', () => {
  beforeAll(async () => {
    await initParsers();
  });

  it('builds the same tree as the recursive walk: types, ranges, property order, child order, parent links', () => {
    for (const [language, source] of [
      ['go', GO_SHALLOW],
      ['typescript', 'export function f(a: number): string { return a > 1 ? `x${a}` : String(a); }\nclass C { m() { return [1, 2].map((x) => x * 2); } }\n'],
    ] as const) {
      const tree = parse(language, source);
      const converted = toASTNode(tree.rootNode, undefined, language);
      expect(expectSameTree(converted, recursiveReference(tree.rootNode))).toBeGreaterThan(20);
      expect(getRawNode(converted)?.type).toBe(tree.rootNode.type);
      tree.delete();
    }
  });

  it('converts a 20,000-term concatenation without overflowing the stack', () => {
    const terms = Array.from({ length: 20_000 }, (_, i) => `"s${i}"`).join(' + ');
    const tree = parse('go', `package p\n\nvar q = ${terms}\n`);
    const converted = toASTNode(tree.rootNode, undefined, 'go');
    let maxDepth = 0;
    let literals = 0;
    const work: Array<[ASTNode, number]> = [[converted, 1]];
    for (let item = work.pop(); item; item = work.pop()) {
      const [node, depth] = item;
      maxDepth = Math.max(maxDepth, depth);
      if (node.type === 'interpreted_string_literal') literals++;
      for (const child of node.children ?? []) work.push([child, depth + 1]);
    }
    expect(maxDepth).toBeGreaterThan(19_000);
    expect(literals).toBe(20_000);
    tree.delete();
  });
});
