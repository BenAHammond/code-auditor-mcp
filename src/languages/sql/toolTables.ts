/**
 * Tables a project's tools create for themselves. A migration runner keeps its
 * own bookkeeping table (`schema_migrations`, `goose_db_version`) and a job
 * queue its own job tables, created by the tool at run time — never by a
 * migration in the repository. A dependency on the tool in the manifest is the
 * declaration that those tables exist, so a query reading one is not a
 * reference to an unknown table.
 */
import { TOOL_SOURCE_PREFIX } from '../../core/toolTables.js';
export { isToolOwnedSource } from '../../core/toolTables.js';
import { manifestDependencies } from './dialectDetection.js';

/** One tool-owned table and the dependency that declares it. */
export interface ToolTable {
  readonly name: string;
  /** Provenance label: `tool: <package>` (see {@link isToolOwnedSource}). */
  readonly source: string;
}


/**
 * The tables the project's directly-required tools create for themselves.
 *
 * @param projectRoot The project directory containing package.json.
 * @param corpusFiles The corpus files (absolute paths); their Go modules' go.mod files are read.
 * @returns Each tool-owned table once, labelled with the dependency that declares it.
 */
export function toolOwnedTables(projectRoot: string, corpusFiles: readonly string[] = []): ToolTable[] {
  const deps = manifestDependencies(projectRoot, corpusFiles);
  const out = new Map<string, ToolTable>();
  const add = (pkg: string, tables: readonly string[] | undefined): void => {
    for (const name of tables ?? []) if (!out.has(name)) out.set(name, { name, source: `${TOOL_SOURCE_PREFIX}${pkg}` });
  };
  for (const { ecosystem, names } of deps) for (const name of names) add(name, ecosystem.toolTablesOf(name));
  return [...out.values()];
}
