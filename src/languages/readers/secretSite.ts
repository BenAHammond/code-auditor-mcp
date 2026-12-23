/**
 * What the per-language secret-candidate readers share: a candidate's site,
 * a string literal's text, and the argument-list tokens that are not arguments.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';

/** Argument-list children that are not arguments. */
export const ARGUMENT_PUNCTUATION = new Set(['(', ')', ',', 'comment']);

/**
 * The raw text of a string literal: its literal pieces (the content without
 * quotes) when the grammar names them, else the text with one pair of matching
 * quote or backtick delimiters stripped.
 * @param node - A string literal node.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns The literal's content; the empty string for an empty literal.
 */
export function stringValue(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string {
  const pieces = adapter.literalPieces(node)?.filter((p): p is string => p !== null);
  if (pieces && pieces.length > 0) return pieces.join('');
  let text = adapter.getNodeText(node, sourceCode).trim();
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1);
  }
  return text;
}

/** Where a candidate sits: its node's start, and its last line (a value may
 *  sit below the name, `const KEY =\n  "…"`). */
export function siteOf(node: ASTNode, filePath: string): { file: string; line: number; column: number; endLine: number } {
  const { start, end } = node.location;
  return { file: filePath, line: start.line, column: start.column, endLine: end.line };
}
