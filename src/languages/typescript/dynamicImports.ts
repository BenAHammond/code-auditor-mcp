/**
 * A TypeScript / JavaScript file's dynamic module loads: `import('x')` and
 * `require('x')` with a string literal specifier.
 */

import { getNodeText } from '../adapterBridge.js';
import type { AST, LanguageAdapter } from '../types.js';

/** One dynamic load and where it sits. */
export interface DynamicImport {
  moduleSpecifier: string;
  isStatic: boolean;
  isDynamic: boolean;
  isRequire: boolean;
  line: number;
}

/**
 * The file's `import('x')` and `require('x')` calls. The `import` keyword is
 * an anonymous tree-sitter node, so the callee is matched by type through a
 * custom predicate.
 *
 * @param adapter - The file's language.
 * @param ast - The parsed file.
 * @param sourceCode - The file's source text.
 * @returns One entry per load with a string literal specifier.
 */
export function tsDynamicImports(adapter: LanguageAdapter, ast: AST, sourceCode: string): DynamicImport[] {
  const dynamicCallNodes = adapter.findNodes(ast, {
    type: 'call_expression',
    custom: (node) => {
      const fn = node.children?.[0];
      return (fn?.type === 'import') ||
             (fn?.type === 'identifier' && getNodeText(fn, sourceCode) === 'require');
    },
  });

  const dynamicImports: DynamicImport[] = [];

  for (const node of dynamicCallNodes) {
    const fn = node.children?.[0];
    const isImport = fn?.type === 'import';
    const isRequire = !isImport && (fn?.type === 'identifier' && getNodeText(fn, sourceCode) === 'require');

    // Walk the AST children to find the string argument
    const argsNode = node.children?.find((c) => c.type === 'arguments');
    const stringNode = argsNode?.children?.find((c) => c.type === 'string');
    if (stringNode) {
      const text = getNodeText(stringNode, sourceCode);
      if (text.length >= 2) {
        dynamicImports.push({
          moduleSpecifier: text.slice(1, -1), // strip quotes
          isStatic: false,
          isDynamic: isImport,
          isRequire,
          line: node.location.start.line,
        });
      }
    }
  }
  return dynamicImports;
}
