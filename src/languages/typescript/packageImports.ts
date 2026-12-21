/**
 * The module specifiers a TypeScript/JavaScript file imports: `import … from`,
 * `export … from`, and `require('x')` / `import('x')` with a literal argument.
 */

import type { ASTNode } from '../types.js';
import type { PackageImport } from '../../facts/imports.js';
import { nodeText, stringLiteralValue } from '../astText.js';

/** The single string argument of a call, when it is a literal. */
function soleStringArgument(call: ASTNode, source: string): string | undefined {
  const args = call.children?.find((c) => c.type === 'arguments');
  const values = (args?.children ?? []).filter((c) => !['(', ')', ','].includes(c.type));
  return values.length === 1 ? stringLiteralValue(values[0], source) : undefined;
}

/**
 * Every module specifier one TypeScript/JavaScript file imports.
 *
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The specifiers, in source order.
 */
export function tsPackageImports(root: ASTNode, source: string): PackageImport[] {
  const out: PackageImport[] = [];
  const add = (n: ASTNode, specifier: string | undefined, typeOnly = false): void => {
    if (specifier) out.push({ specifier, line: n.location.start.line, column: n.location.start.column + 1, typeOnly });
  };
  const visit = (n: ASTNode): void => {
    if (n.type === 'import_statement' || n.type === 'export_statement') {
      const from = n.children?.find((c) => c.type === 'string');
      const typeOnly = /^(import|export)\s+type\b/.test(nodeText(source, n));
      add(n, stringLiteralValue(from, source), typeOnly);
    } else if (n.type === 'call_expression') {
      const callee = n.children?.[0];
      if (callee && (callee.type === 'import' || (callee.type === 'identifier' && nodeText(source, callee) === 'require'))) {
        add(n, soleStringArgument(n, source));
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return out;
}
