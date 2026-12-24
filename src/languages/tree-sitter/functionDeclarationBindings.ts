/**
 * Declared bindings for grammars whose only declaration the binding
 * environment reads is a named function (Go, Lua): each named function, scoped
 * to the function declaration enclosing it, else the file. The grammar's
 * adapter says which node is a function declaration.
 */

import type { AST, ASTNode, LanguageAdapter, DeclaredBinding } from '../types.js';

/**
 * Every named function declaration in the file as a function binding.
 *
 * @param ast - The parsed file.
 * @param adapter - The file's adapter.
 * @param isFunctionDeclaration - The grammar's test for a named function declaration node.
 * @returns One entry per named function declaration.
 */
export function functionDeclarationBindings(
  ast: AST,
  adapter: LanguageAdapter,
  isFunctionDeclaration: (node: ASTNode) => boolean,
): DeclaredBinding[] {
  const out: DeclaredBinding[] = [];
  for (const node of adapter.findNodes(ast, { custom: isFunctionDeclaration })) {
    const name = adapter.getNodeName(node);
    if (!name) continue;
    let scope = 0;
    for (let parent = adapter.getParent(node); parent; parent = adapter.getParent(parent)) {
      if (isFunctionDeclaration(parent)) { scope = parent.range[0]; break; }
    }
    out.push({ name, binding: { kind: 'function', scope } });
  }
  return out;
}
