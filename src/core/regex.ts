/**
 * Escape every regular-expression metacharacter, so the text matches itself.
 * @param text - The literal text.
 * @returns The text with each metacharacter backslash-escaped.
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
