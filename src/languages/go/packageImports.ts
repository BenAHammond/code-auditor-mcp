/**
 * The import paths a Go file imports: each `import_spec`'s path.
 */

import type { ASTNode } from '../types.js';
import type { PackageImport } from '../../facts/imports.js';
import { stringLiteralValue } from '../astText.js';

/**
 * Every import path one Go file imports.
 *
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The paths, in source order.
 */
export function goPackageImports(root: ASTNode, source: string): PackageImport[] {
  const out: PackageImport[] = [];
  const visit = (n: ASTNode): void => {
    if (n.type === 'import_spec') {
      const specifier = stringLiteralValue(n.children?.find((c) => /string/.test(c.type)), source);
      if (specifier) out.push({ specifier, line: n.location.start.line, column: n.location.start.column + 1, typeOnly: false });
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return out;
}
