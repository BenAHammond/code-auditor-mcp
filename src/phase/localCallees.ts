/**
 * Names a function binds to values of its own — parameters and local
 * variables, in Go and TypeScript. A call through one (`ctx, cancel :=
 * context.WithCancel(ctx); defer cancel()`) calls whatever function value the
 * name holds, not a declared function of that name, so it is no call-graph
 * edge and no evidence of a usage pair.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { ASTNode } from '../languages/types.js';
import { getRawNode } from '../languages/tree-sitter/rawNode.js';
import { extractFunctionCalls } from '../utils/dependencyExtractor.js';
import type { FunctionCall, ImportMapping } from '../types.js';

/** Node types whose `name`-ish children bind a value in the enclosing function. */
const BINDING_LISTS: Readonly<Record<string, (n: TreeSitterNode) => Array<TreeSitterNode | null>>> = {
  // Go
  parameter_declaration: (n) => n.childrenForFieldName('name'),
  variadic_parameter_declaration: (n) => [n.childForFieldName('name')],
  short_var_declaration: (n) => n.childForFieldName('left')?.namedChildren ?? [],
  var_spec: (n) => n.childrenForFieldName('name'),
  range_clause: (n) => n.childForFieldName('left')?.namedChildren ?? [],
  // TypeScript / JavaScript
  variable_declarator: (n) => [n.childForFieldName('name')],
  required_parameter: (n) => [n.childForFieldName('pattern')],
  optional_parameter: (n) => [n.childForFieldName('pattern')],
};

/**
 * The plain identifiers a function's node binds as parameters or locals,
 * including those of closures inside it.
 *
 * @param fn - A function, method or arrow function node.
 * @returns The bound names.
 */
export function locallyBoundNames(fn: TreeSitterNode): Set<string> {
  const names = new Set<string>();
  const visit = (n: TreeSitterNode): void => {
    const list = BINDING_LISTS[n.type];
    for (const target of list ? list(n) : []) {
      if (target?.type === 'identifier') names.add(target.text);
    }
    for (const child of n.namedChildren) if (child) visit(child);
  };
  visit(fn);
  return names;
}

/**
 * The calls a function makes to declared functions: every call
 * extractFunctionCalls finds, less bare calls of the function's own
 * parameters and locals. The one call list for the function index, the code
 * index and the scanner, so they can't disagree about what a function calls.
 *
 * @param fn - The function node (its parameters are part of it).
 * @param sourceCode - The file's text.
 * @param importMap - The file's import map.
 * @param scope - The node whose bindings shadow (defaults to `fn`).
 * @returns The calls.
 */
export function declaredFunctionCalls(
  fn: ASTNode,
  sourceCode: string,
  importMap: Map<string, ImportMapping>,
  scope: ASTNode = fn,
): FunctionCall[] {
  const bound = locallyBoundNames(getRawNode(scope));
  return extractFunctionCalls(fn, sourceCode, importMap).filter((c) => c.callee.includes('.') || !bound.has(c.callee));
}
