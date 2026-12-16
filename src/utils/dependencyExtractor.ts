/**
 * Dependency extraction utilities for function-level dependency tracking
 *
 * ## Migration: TypeScript Compiler API → tree-sitter
 *
 * All `ts.Node`/`ts.SourceFile` parameters have been replaced with `ASTNode`.
 * TS-specific type guards (`ts.is*`) replaced with `node.type` string checks.
 */

import type { ASTNode } from '../languages/types.js';
import { walkAST, getLineAndColumn, getNodeText } from '../languages/adapterBridge.js';
import { FunctionCall, ImportMapping, DependencyInfo, UsageInfo } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip quotes from a string literal node. */
function getStringValue(node: ASTNode, sourceCode: string): string {
  const text = getNodeText(node, sourceCode);
  return text.replace(/^["']|["']$/g, '');
}

/** Find the first child of a given type. */
function findChildOfType(node: ASTNode, type: string): ASTNode | undefined {
  return node.children?.find(c => c.type === type);
}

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
 * Build a map of imports from import statements
 *
 * @param root - The root AST node to scan for imports.
 * @param sourceCode - The original source text for name extraction.
 * @returns Map of local import name to its import mapping.
 */
export function buildImportMap(root: ASTNode, sourceCode: string): Map<string, ImportMapping> {
  const importMap = new Map<string, ImportMapping>();

  walkAST(root, (node) => {
    if (node.type === 'import_statement') {
      // Module specifier is the 'string' child
      const stringNode = findChildOfType(node, 'string');
      if (!stringNode) return;

      const moduleSpecifier = getStringValue(stringNode, sourceCode);
      const importClause = findChildOfType(node, 'import_clause');
      if (!importClause) return;

      // Find default import (first identifier child of import_clause before named_imports/namespace_import)
      for (const child of importClause.children ?? []) {
        if (child.type === 'identifier') {
          const localName = getNodeText(child, sourceCode);
          importMap.set(localName, {
            localName,
            importedName: 'default',
            modulePath: moduleSpecifier,
            importType: 'default',
            isTypeOnly: false
          });
        }

        // Named imports
        if (child.type === 'named_imports') {
          for (const spec of child.children ?? []) {
            if (spec.type !== 'import_specifier') continue;
            // import_specifier: [identifier (imported)] or [identifier (imported), 'as', identifier (local)]
            const identifiers = spec.children?.filter(c => c.type === 'identifier') ?? [];
            if (identifiers.length === 0) continue;
            const importedName = getNodeText(identifiers[0], sourceCode);
            const localName = identifiers.length >= 2 ? getNodeText(identifiers[1], sourceCode) : importedName;
            importMap.set(localName, {
              localName,
              importedName,
              modulePath: moduleSpecifier,
              importType: 'named',
              isTypeOnly: false
            });
          }
        }

        // Namespace import (import * as name from 'module')
        if (child.type === 'namespace_import') {
          // namespace_import: [*, 'as', identifier]
          const ident = child.children?.find(c => c.type === 'identifier');
          if (ident) {
            const localName = getNodeText(ident, sourceCode);
            importMap.set(localName, {
              localName,
              importedName: '*',
              modulePath: moduleSpecifier,
              importType: 'namespace',
              isTypeOnly: false
            });
          }
        }
      }
    }

    // Handle require() calls for CommonJS
    // lexical_declaration → variable_declarator → [identifier, call_expression(require, args: string)]
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
      const declarator = findChildOfType(node, 'variable_declarator');
      if (!declarator) return;

      const nameNode = findChildOfType(declarator, 'identifier');
      const init = declarator.children?.find(c => c.type === 'call_expression');
      if (!nameNode || !init) return;

      const callee = init.children?.[0];
      if (!callee || callee.type !== 'identifier' || getNodeText(callee, sourceCode) !== 'require') return;

      const args = findChildOfType(init, 'arguments');
      const firstArg = args?.children?.find(c => c.type === 'string');
      if (!firstArg) return;

      const modulePath = getStringValue(firstArg, sourceCode);
      const localName = getNodeText(nameNode, sourceCode);
      importMap.set(localName, {
        localName,
        importedName: 'default',
        modulePath,
        importType: 'default',
        isTypeOnly: false
      });
    }
  });

  return importMap;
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

/** The receiver part of a method called on a call's result (`().run`). */
const CALL_RESULT_RECEIVER = '()';

/**
 * Is this callee a method of a call's result (`db.prepare(sql).run()` ->
 * `().run`)? Its receiver is a value nobody named, so it is neither a project
 * function nor an obligation another function could meet.
 *
 * @param callee - A callee name as extractFunctionCalls records it.
 * @returns True for a method of a call's result.
 */
export function isMethodOfCallResult(callee: string): boolean {
  return callee.startsWith(`${CALL_RESULT_RECEIVER}.`);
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

/**
 * Extract identifier usage within a function to determine which imports are actually used
 *
 * @param node - The AST node to scan for identifier usage.
 * @param sourceCode - The original source text for name extraction.
 * @param importNames - Set of imported names to track usage for.
 * @returns Map of imported name to its usage information.
 */
export function extractIdentifierUsage(
  node: ASTNode,
  sourceCode: string,
  importNames: Set<string>
): Map<string, UsageInfo> {
  const usageMap = new Map<string, UsageInfo>();

  walkAST(node, (n) => {
    if (n.type !== 'identifier') return;

    // Skip identifiers that are property names in member expressions or property assignments
    const parent = n.parent;
    if (parent?.type === 'member_expression') {
      // Check if this identifier is the property part (last child)
      const lastChild = parent.children?.[parent.children.length - 1];
      if (lastChild === n) return;
    }
    if (parent?.type === 'pair' && parent.children?.indexOf(n) === 0) return;

    const name = getNodeText(n, sourceCode);

    if (!importNames.has(name)) return;

    const { line } = getLineAndColumn(n);
    const existing = usageMap.get(name) || {
      usageType: 'direct' as UsageInfo['usageType'],
      usageCount: 0,
      lineNumbers: [] as number[]
    };

    existing.usageCount++;
    // getLineAndColumn now returns 1-based via toSourceLocation — no compensation needed.
    existing.lineNumbers.push(line);

    // Determine usage type from parent context
    if (parent) {
      const parentType = parent.type;
      if (
        parentType === 'type_annotation' ||
        parentType === 'type_identifier' ||
        parentType === 'predefined_type' ||
        parentType === 'generic_type'
      ) {
        existing.usageType = 'type';
      } else if (parentType === 'export_specifier') {
        existing.usageType = 'reexport';
      }
    }

    usageMap.set(name, existing);
  });

  return usageMap;
}

/**
 * Get all local function names defined in the file
 *
 * @param root - The root AST node to scan for local declarations.
 * @param sourceCode - The original source text for name extraction.
 * @returns Set of local function and class-method names.
 */
export function getLocalFunctionNames(root: ASTNode, sourceCode: string): Set<string> {
  const functionNames = new Set<string>();

  walkAST(root, (node) => {
    // Function declaration: function_declaration → identifier
    if (node.type === 'function_declaration') {
      const nameNode = findChildOfType(node, 'identifier');
      if (nameNode) {
        functionNames.add(getNodeText(nameNode, sourceCode));
      }
      return;
    }

    // Variable declaration with function/arrow value
    if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
      for (const child of node.children ?? []) {
        if (child.type !== 'variable_declarator') continue;
        const nameNode = findChildOfType(child, 'identifier');
        const init = child.children?.find(c =>
          c.type === 'arrow_function' || c.type === 'function_expression');
        if (nameNode && init) {
          functionNames.add(getNodeText(nameNode, sourceCode));
        }
      }
      return;
    }

    // Class declaration
    if (node.type === 'class_declaration') {
      const nameNode = findChildOfType(node, 'identifier');
      if (nameNode) {
        const className = getNodeText(nameNode, sourceCode);
        functionNames.add(className);

        // Add class methods
        const body = findChildOfType(node, 'class_body');
        if (body) {
          for (const member of body.children ?? []) {
            if (member.type !== 'method_definition') continue;
            const mNameNode = findChildOfType(member, 'identifier');
            if (mNameNode) {
              functionNames.add(`${className}.${getNodeText(mNameNode, sourceCode)}`);
            }
          }
        }
      }
    }
  });

  return functionNames;
}

/**
 * Normalize a function call target for consistent naming
 *
 * @param callee - The callee name as written at the call site.
 * @param filePath - The file path the call occurs in.
 * @param localFunctions - Set of local function names to disambiguate.
 * @returns The normalized call target.
 */
export function normalizeCallTarget(
  callee: string,
  filePath: string,
  localFunctions: Set<string>
): string {
  // If it's a local function, prefix with file path for uniqueness
  if (localFunctions.has(callee)) {
    return `${filePath}#${callee}`;
  }

  // If it already has a module path, return as-is
  if (callee.includes('#')) {
    return callee;
  }

  // Otherwise, it's an unresolved external call
  return callee;
}
