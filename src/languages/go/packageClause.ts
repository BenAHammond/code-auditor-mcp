/**
 * A Go file's `package` clause.
 */
import type { ASTNode } from '../types.js';
import { getNodeText } from '../adapterBridge.js';

/**
 * The file's `package` clause and the package name it declares.
 *
 * @param root - The Go file's root node.
 * @param source - The file's source text.
 * @returns The clause node and its name, or null when the file has no clause.
 */
export function goPackageClause(root: ASTNode, source: string): { node: ASTNode; name: string } | null {
  const node = (root.children ?? []).find((c) => c.type === 'package_clause');
  if (!node) return null;
  const id = node.children?.find((c) => c.type === 'package_identifier');
  return id ? { node, name: getNodeText(id, source) } : null;
}
