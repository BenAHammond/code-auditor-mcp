/**
 * SQL identifier text: quoting stripped, for comparing names.
 */

/**
 * Strip SQL identifier delimiters: backticks or double-quotes.
 *
 * @param name - The identifier as written.
 * @returns It without one pair of surrounding delimiters.
 */
export function stripIdentifier(name: string): string {
  if (
    (name.startsWith('`') && name.endsWith('`')) ||
    (name.startsWith('"') && name.endsWith('"'))
  ) {
    return name.slice(1, -1);
  }
  return name;
}
