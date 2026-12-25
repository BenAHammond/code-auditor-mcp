/**
 * TypeScript / JavaScript import readings over the raw tree: the local name →
 * module map call resolution uses (`buildImportMap`, covering `import` and
 * `require`), and each named binding with its kind (`getImportsDetailed`).
 */

import type { ASTNode } from '../types.js';
import { walkAST, getNodeText, findNodes } from '../adapterBridge.js';
import { hasModifier } from './tsDeclarations.js';
import type { ImportMapping } from '../../types.js';

/** Strip quotes from a string literal node. */
function getStringValue(node: ASTNode, sourceCode: string): string {
  const text = getNodeText(node, sourceCode);
  return text.replace(/^["']|["']$/g, '');
}

/** Find the first child of a given type. */
function findChildOfType(node: ASTNode, type: string): ASTNode | undefined {
  return node.children?.find(c => c.type === type);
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
        importType: 'namespace', // side-effect imports treated as namespace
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
