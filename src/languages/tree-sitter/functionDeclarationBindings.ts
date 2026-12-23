/**
 * Declared bindings for grammars whose only declaration node the binding
 * environment reads is `function_declaration` (Go, Lua): each named function,
 * scoped to the function declaration enclosing it, else the file.
 */

import type { AST, LanguageAdapter, DeclaredBinding } from '../types.js';

/**
 * Every named `function_declaration` in the file as a function binding.
 *
 * @param ast - The parsed file.
 * @param adapter - The file's adapter.
 * @returns One entry per named function declaration.
 */
export function functionDeclarationBindings(ast: AST, adapter: LanguageAdapter): DeclaredBinding[] {
  const out: DeclaredBinding[] = [];
  for (const node of adapter.findNodes(ast, { custom: (n) => n.type === 'function_declaration' })) {
    const name = adapter.getNodeName(node);
    if (!name) continue;
    let scope = 0;
    for (let parent = adapter.getParent(node); parent; parent = adapter.getParent(parent)) {
      if (parent.type === 'function_declaration') { scope = parent.range[0]; break; }
    }
    out.push({ name, binding: { kind: 'function', scope } });
  }
  return out;
}
