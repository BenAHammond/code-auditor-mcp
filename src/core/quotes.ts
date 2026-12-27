/**
 * Quoted text as written in source: string literals, import paths, keys.
 */

/**
 * The text inside one pair of matching quotes (`"`, `'` or a backtick).
 *
 * @param text - The literal as written, quotes included.
 * @returns The text between the quotes, or `text` unchanged when it is not wrapped in a matching pair.
 */
export function unquote(text: string): string {
  return text.length >= 2 && (text[0] === '"' || text[0] === "'" || text[0] === '`') && text[text.length - 1] === text[0]
    ? text.slice(1, -1)
    : text;
}
