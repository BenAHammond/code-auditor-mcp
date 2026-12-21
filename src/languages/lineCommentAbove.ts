/**
 * Whether a plain line comment sits directly above a declaration: the line
 * before it, with no blank line between, is a `//` comment (and not a `///`
 * directive). Readers set it only when the declaration has no doc comment, so a
 * message can say "turn this comment into a doc comment" rather than "missing".
 */

/**
 * @param source - The file's text.
 * @param line - The declaration's 1-based start line.
 * @returns `{ lineCommentAbove: true }` when such a comment exists, else `{}`.
 */
export function lineCommentAbove(source: string, line: number): { lineCommentAbove?: true } {
  const above = source.split('\n')[line - 2];
  return above !== undefined && /^\s*\/\/(?!\/)/.test(above) ? { lineCommentAbove: true } : {};
}
