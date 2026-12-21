/** Template-tag names whose tagged templates are read as SQL. */
export const SQL_TAG_NAMES = ['sql', 'db'] as const;

/**
 * Single-source constants for SQL context detection.
 *
 * These are the ground-truth defaults. DEFAULT_SCHEMA_CONFIG references them,
 * and every inline fallback dereferences them directly — so ?? narrowing works
 * (TypeScript infers `string[]`, not `string[] | undefined` from the optional
 * SchemaAnalyzerConfig fields).
 *
 * Spec 69 §10 — there is deliberately NO receiver name list here. DB receivers
 * are provenanced by declaration (package import, handle-type annotation,
 * wrapper, or cross-file import resolution), never by their English name.
 */
export const DB_BINDING_NAMES = ['env.DB'] as const;
/** Function names that wrap a D1 query or exec, read as database calls. */
export const DB_WRAPPER_NAMES = ['d1Query', 'd1Exec'] as const;

/** Regex-escape a literal string. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether the source uses any of the SQL template tags (`sql\`…\``).
 * @param sourceCode - The file's text.
 * @param sqlTags - The tag names, default {@link SQL_TAG_NAMES}.
 * @returns True when a tagged template with one of the names appears.
 */
export function hasSqlTag(sourceCode: string, sqlTags: readonly string[] = SQL_TAG_NAMES): boolean {
  for (const tag of sqlTags) {
    const pattern = new RegExp(`\\b${escapeRegex(tag)}\``, 'i');
    if (pattern.test(sourceCode)) return true;
  }
  return false;
}
