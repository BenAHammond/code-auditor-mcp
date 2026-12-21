/** Template-tag names whose tagged templates are read as SQL. */
export const SQL_TAG_NAMES = ['sql', 'db'] as const;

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
