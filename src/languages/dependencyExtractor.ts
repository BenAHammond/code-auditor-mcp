/**
 * The calls a function makes, as callee names: one generic reading over the
 * adapter's call and member shapes (`callTarget`, `memberAccess`,
 * `indexedObject`), so every language names its callees the same way.
 *
 * A callee is `name` for a plain call, `a.b.name` for a member chain (its base
 * written `module#base` when the base is an imported binding), `().name` when
 * the chain starts at a call's result, and `[dynamic]` for a call through an
 * index. The chain's base is read through grouping, await and type assertions
 * (`(db as Db).query()` is `db.query`); a base on the language's self keyword
 * (`this.x()`) is dropped, and any other base is a value nobody named
 * (`arr[0].run()`, `'a'.repeat()`), written `()` like a call's result.
 */

import { CALL_RESULT_RECEIVER } from '../core/callTargets.js';
import type { ASTNode, LanguageAdapter } from './types.js';
import { walkAST, getLineAndColumn, getNodeText } from './adapterBridge.js';
import type { FunctionCall, ImportMapping } from '../types.js';

/**
 * Extract all function calls within a given AST node.
 *
 * @param node - The AST node to scan for calls.
 * @param sourceCode - The original source text for name extraction.
 * @param importMap - Map of local names to their import mappings.
 * @param adapter - The file's language.
 * @returns The function calls found within the node.
 */
export function extractFunctionCalls(
  node: ASTNode,
  sourceCode: string,
  importMap: Map<string, ImportMapping>,
  adapter: LanguageAdapter,
): FunctionCall[] {
  const calls: FunctionCall[] = [];
  walkAST(node, (n) => {
    const call = resolveCallExpression(n, importMap, sourceCode, adapter);
    if (call) calls.push(call);
  });
  return calls;
}

/**
 * One call's callee name and kind.
 *
 * @param callExpr - Any node; only a call resolves.
 * @param importMap - Map of local names to their import mappings.
 * @param sourceCode - The original source text for name extraction.
 * @param adapter - The file's language.
 * @returns The resolved call, or undefined for a non-call or a callee with no
 *   name (`(make())()`).
 */
export function resolveCallExpression(
  callExpr: ASTNode,
  importMap: Map<string, ImportMapping>,
  sourceCode: string,
  adapter: LanguageAdapter,
): FunctionCall | undefined {
  const target = adapter.callTarget(callExpr);
  if (!target?.callee) return undefined;
  const callee = calleeOf(target.callee, importMap, sourceCode, adapter);
  if (!callee) return undefined;
  const { line, column } = getLineAndColumn(callExpr);
  return { callee: callee.name, callType: callee.type, line, column, arguments: adapter.callArguments(callExpr).length };
}

/**
 * The name and kind a callee expression gives.
 *
 * @param expr - The callee expression.
 * @param importMap - Map of local names to their import mappings.
 * @param sourceCode - The original source text.
 * @param adapter - The file's language.
 * @returns The name and kind, or undefined for a callee that is no name, member or index.
 */
function calleeOf(
  expr: ASTNode,
  importMap: Map<string, ImportMapping>,
  sourceCode: string,
  adapter: LanguageAdapter,
): { name: string; type: FunctionCall['callType'] } | undefined {
  if (adapter.isIdentifier(expr)) return { name: getNodeText(expr, sourceCode), type: 'direct' };
  if (adapter.memberAccess(expr)) return { name: memberChain(expr, importMap, sourceCode, adapter), type: 'method' };
  if (adapter.indexedObject(expr)) return { name: '[dynamic]', type: 'dynamic' };
  return undefined;
}

/**
 * A member chain written as dotted names: `a.b.c`, its base as described in
 * this module's header.
 *
 * @param expr - The member access the call goes through.
 * @param importMap - Map of local names to their import mappings.
 * @param sourceCode - The original source text.
 * @param adapter - The file's language.
 * @returns The dotted callee name.
 */
function memberChain(
  expr: ASTNode,
  importMap: Map<string, ImportMapping>,
  sourceCode: string,
  adapter: LanguageAdapter,
): string {
  const parts: string[] = [];
  let base = expr;
  for (;;) {
    const member = adapter.memberAccess(base);
    if (member) {
      parts.unshift(member.property);
      base = member.object;
      continue;
    }
    const inner = adapter.groupedExpression(base) ?? adapter.awaitedExpression(base) ?? adapter.assertedExpression(base);
    if (!inner) break;
    base = inner;
  }
  if (adapter.isIdentifier(base)) {
    const name = getNodeText(base, sourceCode);
    const imported = importMap.get(name);
    parts.unshift(imported ? `${imported.modulePath}#${name}` : name);
  } else if (!adapter.isSelfReference(base)) {
    // A method of a value nobody named (`db.prepare(sql).bind(x).run()`,
    // `rows[0].map()`): `()` marks the receiver as a value, so `run` here is
    // never read as a call to the project's own function named `run`.
    parts.unshift(CALL_RESULT_RECEIVER);
  }
  return parts.join('.');
}
