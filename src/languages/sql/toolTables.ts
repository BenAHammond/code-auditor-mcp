/**
 * Tables a project's tools create for themselves. A migration runner keeps its
 * own bookkeeping table (`schema_migrations`, `goose_db_version`) and a job
 * queue its own job tables, created by the tool at run time — never by a
 * migration in the repository. A dependency on the tool in the manifest is the
 * declaration that those tables exist, so a query reading one is not a
 * reference to an unknown table.
 */
import { manifestDependencies } from './dialectDetection.js';

/** Go modules (any `/vN` suffix) → the tables the tool creates. */
const GO_TOOL_TABLES: Readonly<Record<string, readonly string[]>> = {
  'github.com/golang-migrate/migrate': ['schema_migrations'],
  'github.com/pressly/goose': ['goose_db_version'],
  'github.com/amacneil/dbmate': ['schema_migrations'],
  'github.com/riverqueue/river': ['river_job', 'river_leader', 'river_migration', 'river_queue', 'river_client', 'river_client_queue'],
};

/** npm packages → the tables the tool creates. */
const NPM_TOOL_TABLES: Readonly<Record<string, readonly string[]>> = {
  knex: ['knex_migrations', 'knex_migrations_lock'],
  prisma: ['_prisma_migrations'],
  'node-pg-migrate': ['pgmigrations'],
  dbmate: ['schema_migrations'],
};

/** One tool-owned table and the dependency that declares it. */
export interface ToolTable {
  readonly name: string;
  /** Provenance label: `tool: <package>` (see {@link isToolOwnedSource}). */
  readonly source: string;
}

const TOOL_SOURCE_PREFIX = 'tool: ';

/** True when a catalog table's provenance label says a tool creates and
 *  maintains it, so the application neither owns its writes nor its reads. */
export function isToolOwnedSource(source: string | undefined): boolean {
  return source?.startsWith(TOOL_SOURCE_PREFIX) ?? false;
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
  for (const mod of deps.go) add(mod, GO_TOOL_TABLES[mod.replace(/\/v\d+$/, '')]);
  for (const pkg of deps.npm) add(pkg, NPM_TOOL_TABLES[pkg]);
  return [...out.values()];
}
