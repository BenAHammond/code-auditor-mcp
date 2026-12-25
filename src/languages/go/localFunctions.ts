/**
 * The functions a Go file declares that a bare call reaches by name.
 */

import type { AST, LanguageAdapter } from '../types.js';
import { walkASTNodes } from '../astWalk.js';

/**
 * The names of the file's plain functions (`function_declaration`). A method is
 * reached through its receiver and a function literal has no name, so neither
 * is reachable by a bare call.
 *
 * @param ast - The file's parsed AST.
 * @param adapter - The Go adapter.
 * @returns The declared function names.
 */
export function goLocalFunctionNames(ast: AST, adapter: LanguageAdapter): Set<string> {
  const names = new Set<string>();
  walkASTNodes(ast.root, (node) => {
    if (node.type !== 'function_declaration') return;
    const name = adapter.getNodeName(node);
    if (name) names.add(name);
  });
  return names;
}
