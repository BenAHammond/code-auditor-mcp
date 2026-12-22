/**
 * Is a call chain's receiver root (`tx` in `tx.insert(t).values(v)` or
 * `tx.ExecContext(ctx, q)`) a handle the enclosing function was handed by its
 * caller? The language judges the binding (see LanguageAdapter.handedHandle);
 * this only finds the root identifier.
 */
import type { ASTNode, LanguageAdapter } from './types.js';

/** Syntax that can lead a chain without being its receiver. */
const LEADING_NOISE = new Set(['await', '(', 'comment']);

/**
 * @param node - A call, or a member/selector expression, whose leftmost identifier is the receiver root.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The source text.
 * @returns True when the root is an identifier the enclosing function was handed.
 */
export function chainRootHanded(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean {
  if (!adapter.handedHandle) return false;
  let root: ASTNode | undefined = node;
  while (root && root.type !== 'identifier') {
    root = adapter.getChildren(root).find((c) => !LEADING_NOISE.has(c.type));
  }
  return !!root && adapter.handedHandle(root, sourceCode);
}
