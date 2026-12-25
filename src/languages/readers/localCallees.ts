/**
 * Names a function binds to values of its own — parameters and local
 * variables, in Go and TypeScript. A call through one (`ctx, cancel :=
 * context.WithCancel(ctx); defer cancel()`) calls whatever function value the
 * name holds, not a declared function of that name, so it is no call-graph
 * edge and no evidence of a usage pair.
 */

import type { ASTNode, LanguageAdapter } from '../types.js';
import { extractFunctionCalls } from '../dependencyExtractor.js';
import type { FunctionCall, ImportMapping } from '../../types.js';

/**
 * The calls a function makes to declared functions: every call
 * extractFunctionCalls finds, less bare calls of the function's own
 * parameters and locals. The one call list for the function index, the code
 * index and the scanner, so they can't disagree about what a function calls.
 *
 * @param fn - The function node (its parameters are part of it).
 * @param sourceCode - The file's text.
 * @param importMap - The file's import map.
 * @param adapter - The file's language, which says what its scopes bind.
 * @param scope - The node whose bindings shadow (defaults to `fn`).
 * @returns The calls.
 */
export function declaredFunctionCalls(
  fn: ASTNode,
  sourceCode: string,
  importMap: Map<string, ImportMapping>,
  adapter: LanguageAdapter,
  scope: ASTNode = fn,
): FunctionCall[] {
  const bound = adapter.localBindingNames(scope);
  return extractFunctionCalls(fn, sourceCode, importMap, adapter).filter((c) => c.callee.includes('.') || !bound.has(c.callee));
}
