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

/**
 * Whether a table reference points into the catalog the corpus describes: it is
 * unqualified, or qualified by a schema the corpus's DDL creates tables in. A
 * reference qualified by any other schema (`warehouse.events` beside migrations
 * that only build `public`) lives in a database the corpus does not describe,
 * so no catalog rule can judge it: it is neither known nor unknown, and whether
 * anything writes or reads it is not observable here.
 *
 * @param schemaName - The reference's schema qualifier, as written, if any.
 * @param declaredSchemas - The schemas the corpus's DDL creates tables in (lowercased).
 * @returns True when the reference is in the described catalog.
 */
export function inDescribedCatalog(schemaName: string | undefined, declaredSchemas: ReadonlySet<string>): boolean {
  return !schemaName || declaredSchemas.has(stripIdentifier(schemaName).toLowerCase());
}
