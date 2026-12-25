/**
 * A TypeScript / JavaScript file's re-exports: `export { x } from 'm'`,
 * `export * from 'm'`, `export * as ns from 'm'` and their `export type`
 * forms. Each is a dependency on `m` exactly as an import of it is.
 */

import { getFieldNode, getNodeText } from '../adapterBridge.js';
import type { AST, LanguageAdapter } from '../types.js';
import type { DynamicImport } from './dynamicImports.js';

/**
 * The modules the file re-exports from, one entry per re-export statement.
 *
 * @param adapter - The file's language.
 * @param ast - The parsed file.
 * @param sourceCode - The file's source text.
 * @returns One static entry per `export … from` with a string specifier.
 */
export function tsReExports(adapter: LanguageAdapter, ast: AST, sourceCode: string): DynamicImport[] {
  const out: DynamicImport[] = [];
  for (const node of adapter.findNodes(ast, { type: 'export_statement' })) {
    const source = getFieldNode(node, 'source');
    if (!source) continue;
    const text = getNodeText(source, sourceCode);
    if (text.length < 2) continue;
    out.push({ moduleSpecifier: text.slice(1, -1), isStatic: true, isDynamic: false, isRequire: false, line: node.location.start.line });
  }
  return out;
}
