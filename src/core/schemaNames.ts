/**
 * Judging table names a query refers to: system tables, table-valued functions, nearest known names, and the dynamic-SQL message.
 */
import type { TableReference } from '../facts/schema.js';

/**
 * Return known table names within edit distance ≤ maxDist.
 *
 * @param name The candidate table name to match.
 * @param knownTables The known-table catalog.
 * @param maxDist Maximum Levenshtein edit distance to include.
 * @returns Up to three known tables within the distance, quoted, nearest first.
 */
export function getNearestTableSuggestions(
  name: string,
  knownTables: Set<string>,
  maxDist: number
): string[] {
  const results: Array<{ table: string; distance: number }> = [];
  for (const known of knownTables) {
    const dist = levenshteinDistance(name.toLowerCase(), known.toLowerCase());
    if (dist <= maxDist) {
      results.push({ table: known, distance: dist });
    }
  }
  // Sort by distance ascending
  results.sort((a, b) => a.distance - b.distance);
  return results.slice(0, 3).map(r => `'${r.table}'`);
}

/**
 * Levenshtein edit distance between two strings.
 *
 * @param a First string.
 * @param b Second string.
 * @returns The edit distance, or Infinity when length difference exceeds 3.
 */
export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  // Optimize: early exit if length difference exceeds threshold
  if (Math.abs(m - n) > 3) return Infinity;

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1];
      } else {
        dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
  }
  return dp[m][n];
}

/**
 * The dynamic-sql-construction message: which spliced value could not be
 * proven safe, why that matters, and the two fixes (a parameter for a value; an
 * allowlist or quoting call for an identifier, which cannot be a parameter).
 *
 * @param c The candidate.
 * @returns The message.
 */
export function dynamicSqlMessage(c: { enclosingFn: string; unproven?: readonly string[] }): string {
  const quoted = (c.unproven ?? []).map((v) => `\`${v}\``);
  const named = quoted.length === 0 ? null
    : quoted.length === 1 ? quoted[0]
    : `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
  const what = named
    ? `SQL text in ${c.enclosingFn} is built from ${named}, which could not be proven to carry no caller value`
    : `SQL text in ${c.enclosingFn} is built by interpolation or concatenation from a value not proven safe`;
  return `${what}. A spliced value is not escaped, so a value containing a quote can change the statement. ${DYNAMIC_SQL_FIX}`;
}

/** The fix for dynamic SQL: a parameter for a value; an allowlist or identifier quoting for a name. */
export const DYNAMIC_SQL_FIX =
  'If it is a value, pass it as a query parameter instead. If it is an identifier (a table or column name, which cannot be a parameter), ' +
  'check it against a fixed list of allowed names, or quote it with the driver\'s identifier quoting, before building the query.';

/** The dynamic-sql-construction suggestion: the fix, then the dismiss path for a value fixed in code. */
export const DYNAMIC_SQL_SUGGESTION = `${DYNAMIC_SQL_FIX} If every spliced value is fixed in this program (a constant or an allowlisted name), or is checked against a pattern that admits no quote, whitespace or comment marker (an identifier regex, a character allowlist), by a check this audit could not follow, keep it and dismiss this finding with that reason (\`code-audit dismiss <fingerprint> --reason "…"\`).`;

/** Name prefixes the engines reserve for their own catalogs: every PostgreSQL
 *  system catalog and view (`pg_class`, `pg_namespace`, `pg_stat_activity`) is
 *  `pg_`-named and always on the search path; SQLite reserves `sqlite_`. */
const SYSTEM_TABLE_PREFIXES = ['pg_', 'sqlite_'];

/**
 * True when `table` is a well-known system table/schema name, or carries a
 * prefix an engine reserves for its catalogs.
 *
 * @param table The candidate table name.
 * @returns True for system schemas/tables (information_schema, pg_catalog, pg_class, …).
 */
export function isSystemTable(table: string): boolean {
  const systemTables = [
    'information_schema',
    'pg_catalog',
    'mysql',
    'performance_schema',
    'sys',
  ];
  const name = table.toLowerCase();
  return systemTables.some(st => name === st || name.startsWith(st + '.')) ||
    SYSTEM_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const TABLE_VALUED_FUNCTIONS: ReadonlySet<string> = new Set([
  // SQLite
  'json_each', 'json_tree',
  // PostgreSQL
  'unnest', 'generate_series', 'generate_subscripts',
  'json_array_elements', 'jsonb_array_elements',
  'json_array_elements_text', 'jsonb_array_elements_text',
  'json_each_text', 'jsonb_each_text', 'jsonb_each',
  'json_object_keys', 'jsonb_object_keys',
  'regexp_split_to_table', 'string_to_table',
  // DuckDB / ClickHouse-ish readers
  'read_csv', 'read_csv_auto', 'read_parquet', 'read_json', 'read_json_auto',
  'parquet_scan', 'csv_scan', 'glob', 'range',
]);

/**
 * True when `name` is a SQL table-valued function rather than a real table.
 * These appear after FROM/JOIN (`FROM json_each(...)`, `FROM generate_series(...)`)
 * so the keyword-anchored patterns capture them, but they are functions, not
 * tables — flagging them as unknown-table is a false positive.
 *
 * Covers the well-known SQLite (json_each/json_tree) and PostgreSQL
 * (unnest/generate_series/json_array_elements/...) set, plus DuckDB's
 * read_csv/read_parquet/parquet_scan families. Not exhaustive by design:
 * these are the function names that appear in real SELECT ... FROM fn(...).
 *
 * @param name The candidate identifier.
 * @returns True when `name` is a known table-valued function.
 */
export function isTableValuedFunction(name: string): boolean {
  return TABLE_VALUED_FUNCTIONS.has(name.toLowerCase());
}

/**
 * Whether a reference's table is judged against the project's own schema (its
 * migration catalog and naming convention). A fluent query-builder reference
 * carries a dynamic scratch name, and a warehouse reference (a statement parsed
 * under the project's warehouse dialect) names a table the warehouse holds:
 * neither is a project-schema name.
 * @param origin The reference's origin.
 * @returns Whether the catalog and naming checks judge it.
 */
export function inCatalogScope(origin: TableReference['origin']): boolean {
  return origin !== 'query-builder' && origin !== 'warehouse';
}
