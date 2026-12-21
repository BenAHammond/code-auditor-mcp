/**
 * Small text readers over adapter syntax nodes, shared by language readers.
 */

import type { ASTNode } from './types.js';

/**
 * The source text a node spans.
 *
 * @param source - The file's source text.
 * @param n - The node.
 * @returns The text between the node's start and end offsets.
 */
export const nodeText = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/**
 * The unquoted text of a string literal node.
 *
 * @param n - The node, if any.
 * @param source - The file's source text.
 * @returns The text without its surrounding quotes or backticks, or undefined
 *   when the node is not a string.
 */
export function stringLiteralValue(n: ASTNode | undefined, source: string): string | undefined {
  if (!n || !/string/.test(n.type)) return undefined;
  return nodeText(source, n).replace(/^[`'"]|[`'"]$/g, '');
}
