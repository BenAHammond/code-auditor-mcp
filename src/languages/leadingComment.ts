/**
 * The leading documentation comment of a parsed file, as every language's
 * file-header reader finds it: the file's first node when that node is itself
 * a comment (looking for a comment *preceding* it would wrongly find none),
 * otherwise the doc comment the adapter attaches to the first node.
 */

import type { AST, ASTNode, LanguageAdapter } from './types.js';

/** A parsed file, as a header reader needs it. */
export interface HeaderSource {
  readonly file: string;
  readonly ast: AST;
  readonly adapter: LanguageAdapter;
  readonly source: string;
}

/**
 * The file's leading documentation comment, trimmed, or null.
 *
 * @param file - The parsed file.
 * @returns The comment text, or null when the file has none.
 */
export function leadingComment(file: HeaderSource): string | null {
  const firstChild: ASTNode | undefined = file.ast.root.children?.[0];
  if (!firstChild) return null;
  if (file.adapter.isComment(firstChild)) {
    const text = file.adapter.getNodeText(firstChild, file.source);
    return text ? text.trim() : null;
  }
  return file.adapter.getDocumentation(firstChild);
}
