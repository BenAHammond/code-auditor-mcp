/**
 * The property a member access names, read through the adapter's shape
 * interface, so it holds for every language's member syntax.
 */

import type { ASTNode, LanguageAdapter } from './types.js';

/**
 * Extract the property name from a member expression node.
 * For `db.prepare` → "prepare", for `db.sql.prepare` → "prepare"
 *
 * @param node the member/selector expression node
 * @param adapter the language adapter, whose memberAccess reads the shape
 * @param _sourceCode unused: the syntax tree carries the property text; kept so existing callers need no change
 * @returns the property name, or `null` for anything that is not a member access
 */
export function extractMemberExpressionProperty(
  node: ASTNode,
  adapter: LanguageAdapter,
  _sourceCode: string,
): string | null {
  return adapter.memberAccess(node)?.property ?? null;
}
