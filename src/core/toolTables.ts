/**
 * The provenance label a catalog table carries when a tool (a migration
 * framework, a job queue) creates and maintains it rather than the
 * application: `tool: <package>`. The SQL reader writes the label
 * (languages/sql/toolTables.ts); rules read it through isToolOwnedSource.
 */

/** The prefix of a tool-owned table's provenance label. */
export const TOOL_SOURCE_PREFIX = 'tool: ';

/**
 * Whether a catalog table's provenance label says a tool creates and
 * maintains it, so the application owns neither its writes nor its reads.
 *
 * @param source - The table's provenance label, if any.
 * @returns True for a `tool: <package>` label.
 */
export function isToolOwnedSource(source: string | undefined): boolean {
  return source?.startsWith(TOOL_SOURCE_PREFIX) ?? false;
}
