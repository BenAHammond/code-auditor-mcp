/**
 * Dependency extraction utilities for function-level dependency tracking
 *
 * ## Migration: TypeScript Compiler API → tree-sitter
 *
 * All `ts.Node`/`ts.SourceFile` parameters have been replaced with `ASTNode`.
 * TS-specific type guards (`ts.is*`) replaced with `node.type` string checks.
 */

import { CALL_RESULT_RECEIVER } from '../core/callTargets.js';
import type { ASTNode } from './types.js';
import { walkAST, getLineAndColumn, getNodeText } from './adapterBridge.js';
import { FunctionCall, ImportMapping } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------



// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Extract all function calls within a given AST node
 *
 * @param node - The AST node to scan for call expressions.
 * @param sourceCode - The original source text for name extraction.
 * @param importMap - Map of local names to their import mappings.
 * @returns The function calls found within the node.
 */
export function extractFunctionCalls(
  node: ASTNode,
  sourceCode: string,
  importMap: Map<string, ImportMapping>
): FunctionCall[] {
  const calls: FunctionCall[] = [];

  walkAST(node, (n) => {
    if (n.type === 'call_expression') {
      const callInfo = resolveCallExpression(n, importMap, sourceCode);
      if (callInfo) {
        calls.push(callInfo);
      }
    }
  });

  return calls;
}


/**
 * Resolve a call expression to get call information
 *
 * @param callExpr - The call expression node to resolve.
 * @param importMap - Map of local names to their import mappings.
 * @param sourceCode - The original source text for name extraction.
 * @returns The resolved function call, or undefined when unresolved.
 */
export function resolveCallExpression(
  callExpr: ASTNode,
  importMap: Map<string, ImportMapping>,
  sourceCode: string
): FunctionCall | undefined {
  const expr = callExpr.children?.[0]; // expression being called
  if (!expr) return undefined;

  const { line, column } = getLineAndColumn(callExpr);

  let callee: string | undefined;
  let callType: 'direct' | 'method' | 'dynamic' = 'direct';

  if (expr.type === 'identifier') {
    // Direct function call: functionName()
    callee = getNodeText(expr, sourceCode);
    callType = 'direct';
  } else if (expr.type === 'member_expression') {
    // Method call: object.method()
    callee = resolvePropertyAccess(expr, importMap, sourceCode);
    callType = 'method';
  } else if (expr.type === 'selector_expression') {
    // Go: pkg.Func() or recv.Method(); the selector text is the callee.
    callee = getNodeText(expr, sourceCode);
    callType = 'method';
  } else if (expr.type === 'subscript_expression') {
    // Dynamic call: object[property]()
    callee = '[dynamic]';
    callType = 'dynamic';
  }

  if (callee) {
    // Count arguments: find 'arguments' child in callExpr
    const argsNode = callExpr.children?.find(c => c.type === 'arguments' || c.type === 'argument_list');
    const argCount = argsNode?.children?.filter(c => c.type !== '(' && c.type !== ')').length ?? 0;

    return {
      callee,
      callType,
      // getLineAndColumn now returns 1-based via toSourceLocation — no compensation needed.
      line,
      column,
      arguments: argCount
    };
  }

  return undefined;
}


/**
 * Resolve property access expressions to a string representation
 */
function resolvePropertyAccess(
  expr: ASTNode,
  importMap: Map<string, ImportMapping>,
  sourceCode: string
): string {
  // member_expression: [object, '.', property_identifier]
  const children = expr.children ?? [];
  const propNode = children[children.length - 1]; // property_identifier is last child
  const objNode = children[0];                    // object is first child

  const parts: string[] = [propNode ? getNodeText(propNode, sourceCode) : ''];

  let current = objNode;
  while (current?.type === 'member_expression') {
    const cc = current.children ?? [];
    parts.unshift(getNodeText(cc[cc.length - 1], sourceCode));
    current = cc[0];
  }

  if (current?.type === 'call_expression') {
    // A method of a call's result (`db.prepare(sql).bind(x).run()`): `()`
    // marks the receiver as a value, so `run` here is never read as a call
    // to the project's own function named `run`.
    parts.unshift(CALL_RESULT_RECEIVER);
  } else if (current?.type === 'identifier') {
    const baseName = getNodeText(current, sourceCode);
    const importInfo = importMap.get(baseName);

    if (importInfo) {
      // Imported module method call
      parts.unshift(`${importInfo.modulePath}#${baseName}`);
    } else {
      // Local object method call
      parts.unshift(baseName);
    }
  }

  return parts.join('.');
}

