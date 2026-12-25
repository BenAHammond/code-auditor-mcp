/**
 * AST Utility Functions
 * Provides helper functions for working with tree-sitter AST nodes
 *
 * ## Migration: TypeScript Compiler API → tree-sitter
 *
 * All functions now use tree-sitter `ASTNode` via the `adapterBridge` facade.
 * The `ts.SourceFile` parameter has been replaced with `ASTNode` (root node).
 * For source-code-dependent operations, `sourceCode: string` is passed separately.
 */

import type { ASTNode, AST, ImportInfo, ImportSpecifier } from './types.js';
import { ExportInfo, ImportMapping } from '../types.js';
import {
  findNodes,
  getNodeText,
  getLineAndColumn as bridgeGetLineAndColumn,
  isExported as bridgeIsExported,
  calculateComplexity as bridgeCalculateComplexity,
  hasModifier,
} from './adapterBridge.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Find the first child of a given type. */
function findChildOfType(node: ASTNode, type: string): ASTNode | undefined {
  return node.children?.find(c => c.type === type);
}

// ---------------------------------------------------------------------------
// Node finding (re-exports from adapterBridge)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Text extraction (re-exports from adapterBridge)
// ---------------------------------------------------------------------------

/**
 * Get the text content of a node.
 * Uses sourceCode if provided; falls back to raw tree-sitter text.
 */
export { getNodeText };

// ---------------------------------------------------------------------------
// Position helpers (re-exports from adapterBridge)
// ---------------------------------------------------------------------------

/**
 * Get line and column number for a tree-sitter ASTNode.
 */
export { bridgeGetLineAndColumn as getLineAndColumn };

// ---------------------------------------------------------------------------
// Export checks (re-exports from adapterBridge)
// ---------------------------------------------------------------------------

export { bridgeIsExported as isExported };

// ---------------------------------------------------------------------------
// Complexity (re-exports from adapterBridge)
// ---------------------------------------------------------------------------

export { bridgeCalculateComplexity as calculateComplexity };

// ---------------------------------------------------------------------------
// Import extraction
// ---------------------------------------------------------------------------

/**
 * Extract import statements from an AST root node.
 * Uses tree-sitter import_statement structure:
 *   import_statement → import_clause? → (identifier | named_imports) → string
 *
 * @param root - The root AST node to search for import statements.
 * @param sourceCode - The original source text for name extraction.
 * @returns The list of extracted imports.
 */
export function getImports(root: ASTNode, sourceCode: string): ImportInfo[] {
  const imports: ImportInfo[] = [];
  const importNodes = findNodes(root, n => n.type === 'import_statement');

  for (const node of importNodes) {
    // Module specifier (the string literal at the end)
    const moduleNode = findChildOfType(node, 'string');
    if (!moduleNode) continue;
    const source = getNodeText(moduleNode, sourceCode).replace(/^["']|["']$/g, '');

    const specifiers: ImportSpecifier[] = [];
    const importClause = findChildOfType(node, 'import_clause');

    if (importClause) {
      // Default import (identifier child of import_clause that's not the `type` keyword)
      const defaultId = importClause.children?.find(
        c => c.type === 'identifier'
      );
      if (defaultId) {
        specifiers.push({
          name: getNodeText(defaultId, sourceCode),
          isDefault: true,
          isNamespace: false,
        });
      }

      // Named imports
      const namedImports = findChildOfType(importClause, 'named_imports');
      if (namedImports) {
        for (const child of namedImports.children ?? []) {
          if (child.type !== 'import_specifier') continue;
          // import { name } / { name as alias } / { default as name }
          const ids = child.children?.filter(c => c.type === 'identifier') ?? [];
          if (ids.length > 0) {
            const imported = getNodeText(ids[0], sourceCode);
            const local = getNodeText(ids[ids.length - 1], sourceCode);
            specifiers.push({
              name: local,
              alias: imported !== local ? imported : undefined,
              isDefault: imported === 'default',
              isNamespace: false,
            });
          }
        }
      }

      // Namespace import
      const namespaceImport = findChildOfType(importClause, 'namespace_import');
      if (namespaceImport) {
        const nsId = findChildOfType(namespaceImport, 'identifier');
        if (nsId) {
          specifiers.push({
            name: getNodeText(nsId, sourceCode),
            isDefault: false,
            isNamespace: true,
          });
        }
      }
    }

    imports.push({ source, specifiers, location: node.location });
  }

  return imports;
}

// ---------------------------------------------------------------------------
// Export extraction
// ---------------------------------------------------------------------------

/**
 * Extract export statements from an AST root node.
 * Uses tree-sitter export_statement structure.
 *
 * @param root - The root AST node to search for export statements.
 * @param sourceCode - The original source text for name extraction.
 * @returns The list of extracted exports.
 */
export function getExports(root: ASTNode, sourceCode: string): ExportInfo[] {
  const exports: ExportInfo[] = [];

  // export declarations: export { name1, name2 }
  const exportNodes = findNodes(root, n =>
    n.type === 'export_statement'
  );

  for (const node of exportNodes) {
    const { line } = bridgeGetLineAndColumn(node);

    // Check for type-only exports
    const isTypeOnly = hasModifier(node, 'type');

    // export clause with named exports (`export { a, b }`) — the `export_clause`
    // holds `export_specifier` children directly (no `named_exports` node).
    const exportClause = findChildOfType(node, 'export_clause');
    if (exportClause) {
      for (const child of exportClause.children ?? []) {
        if (child.type !== 'export_specifier') continue;
        const ids = child.children?.filter(c => c.type === 'identifier') ?? [];
        if (ids.length > 0) {
          exports.push({
            name: getNodeText(ids[ids.length - 1], sourceCode),
            isDefault: false,
            isTypeOnly,
            line
          });
        }
      }
    }

    // Check for `default` keyword — export default X
    const isDefault = hasModifier(node, 'default');
    if (isDefault) {
      const exported = node.children?.find(
        c => c.type === 'identifier' || c.type === 'function_declaration' ||
             c.type === 'class_declaration' || c.type === 'call_expression'
      );
      if (exported) {
        const nameNode = findChildOfType(exported, 'identifier');
        exports.push({
          name: nameNode ? getNodeText(nameNode, sourceCode) : 'default',
          isDefault: true,
          isTypeOnly,
          line
        });
      }
    }
  }

  return exports;
}

// ---------------------------------------------------------------------------
// Function finding
// ---------------------------------------------------------------------------

/**
 * Find all function declarations in the AST.
 */
export function findFunctions(root: ASTNode): ASTNode[] {
  return findNodes(root, n => n.type === 'function_declaration');
}

// ---------------------------------------------------------------------------
// Class finding
// ---------------------------------------------------------------------------

/**
 * Find all class declarations in the AST.
 */
export function findClasses(root: ASTNode): ASTNode[] {
  return findNodes(root, n => n.type === 'class_declaration');
}

// ---------------------------------------------------------------------------
// AST node inspection
// ---------------------------------------------------------------------------

/**
 * Get AST node for inspection/debugging.
 *
 * @param node - The AST node to inspect.
 * @param sourceCode - The original source text for text extraction.
 * @returns A plain-object snapshot of the node and its children.
 */
export function getASTNode(node: ASTNode, sourceCode: string): any {
  return {
    type: node.type,
    text: getNodeText(node, sourceCode),
    children: (node.children ?? []).map(child => getASTNode(child, sourceCode))
  };
}

// ---------------------------------------------------------------------------
// Decorator checks
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Class method extraction
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Line counting
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Variable declaration finding
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Async function check
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Parameter count
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Type alias finding
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Interface finding
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// File parsing
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Detailed imports
// ---------------------------------------------------------------------------

/**
 * Enhanced version of getImports that returns detailed ImportMapping[].
 * Uses tree-sitter import_statement traversal.
 *
 * @param root - The root AST node to search for import statements.
 * @param sourceCode - The original source text for name extraction.
 * @returns The detailed import mappings extracted from the file.
 */
export function getImportsDetailed(root: ASTNode, sourceCode: string): ImportMapping[] {
  const imports: ImportMapping[] = [];
  const importNodes = findNodes(root, n => n.type === 'import_statement');

  for (const node of importNodes) {
    const moduleNode = findChildOfType(node, 'string');
    if (!moduleNode) continue;

    const moduleSpecifier = getNodeText(moduleNode, sourceCode).replace(/^["']|["']$/g, '');

    const importClause = findChildOfType(node, 'import_clause');
    if (!importClause) {
      // Side-effect import (no import clause)
      imports.push({
        localName: `[side-effect]::${moduleSpecifier}`,
        importedName: '[side-effect]',
        modulePath: moduleSpecifier,
        importType: 'namespace' as any, // side-effect imports treated as namespace
        isTypeOnly: false
      });
      continue;
    }

    const isTypeOnly = hasModifier(importClause, 'type');

    // Default import
    const defaultId = importClause.children?.find(c => c.type === 'identifier');
    if (defaultId) {
      imports.push({
        localName: getNodeText(defaultId, sourceCode),
        importedName: 'default',
        modulePath: moduleSpecifier,
        importType: 'default',
        isTypeOnly: isTypeOnly || false
      });
    }

    // Named imports
    const namedImports = findChildOfType(importClause, 'named_imports');
    if (namedImports) {
      for (const child of namedImports.children ?? []) {
        if (child.type !== 'import_specifier') continue;
        const identifiers = child.children?.filter(c => c.type === 'identifier') ?? [];
        if (identifiers.length === 0) continue;

        const localName = getNodeText(identifiers[identifiers.length - 1], sourceCode);
        const importedName = identifiers.length > 1 ? getNodeText(identifiers[0], sourceCode) : localName;

        imports.push({
          localName,
          importedName,
          modulePath: moduleSpecifier,
          importType: 'named',
          isTypeOnly: isTypeOnly || false
        });
      }
    }

    // Namespace import
    const nsImport = findChildOfType(importClause, 'namespace_import');
    if (nsImport) {
      const nsId = findChildOfType(nsImport, 'identifier');
      if (nsId) {
        imports.push({
          localName: getNodeText(nsId, sourceCode),
          importedName: '*',
          modulePath: moduleSpecifier,
          importType: 'namespace',
          isTypeOnly: isTypeOnly || false
        });
      }
    }
  }

  return imports;
}

/**
 * Backward-compatible findNodesByKind.
 * For code that used `findNodesByKind<ts.CallExpression>(sourceFile, ts.SyntaxKind.CallExpression)`,
 * the equivalent is `findNodesByKind(root, 'call_expression')`.
 *
 * Note: the type parameter is retained only for backward compatibility with
 * the generic-based call pattern; tree-sitter uses string types, not SyntaxKind enums.
 *
 * @param root - The root AST node to search within.
 * @param nodeType - The tree-sitter node type to match.
 * @returns All matching AST nodes cast to the requested type.
 */
export function findNodesByKind<T extends ASTNode = ASTNode>(
  root: ASTNode,
  nodeType: string
): T[] {
  return findNodes(root, n => n.type === nodeType) as T[];
}
