/**
 * The project-resolution environment — a single constructor over a project root
 * that produces every root-derived input the import / symbol / SQL resolution
 * surfaces consume.
 *
 * Before this module, the same derivation was duplicated in two places with two
 * different shapes: `auditRunner.buildPipelineAnalyzerConfig` read tsconfig
 * aliases, package entry points, declared type packages, the SQL dialect, and the
 * virtual-module list inline into `_infra`, while each measurement script
 * re-derived a *subset* of the same environment (`detectDialect(projectRoot).dialect`,
 * sometimes `readDeclaredTypePackages`) ad hoc. A script that forgot a field
 * silently measured a thinner environment than the runner ships — the same
 * drift class the declared-input discipline exists to prevent. One constructor
 * closes it: every consumer names the same inputs, from the same root.
 *
 * The environment is entirely sync and parser-free — it reads `tsconfig.json`,
 * `package.json`, `wrangler.toml` (for a D1 binding) and WoW addon `.toc` files
 * (with the `.xml` files they list) from disk, none of
 * which need tree-sitter. Callers still run `initializeLanguages()` +
 * `initParsers()` + `discoverFiles()` themselves; those are language init and
 * file discovery, not resolution, and this module does not own them.
 */

import { normalizeDialect } from '../mcp-tools/discoveryQueries.js';
import type { Dialect, WarehouseDialect } from '../facts/sql.js';
import { SQL_READER } from '../languages/index.js';
import type { PathAliases } from '../languages/languageSupportTypes.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';

/** The SQL questions this module asks, from the shared SQL reader. */
const { detectDialect, detectWarehouseDialect } = SQL_READER;

/** Every registered language's entry points, merged (see `entryPoints` on the adapter). */
function entryPoints(projectRoot: string, corpusFiles: readonly string[]): { loaded: string[]; manifests: string[] } {
  const loaded: string[] = [];
  const manifests: string[] = [];
  for (const adapter of LanguageRegistry.getInstance().getAllAdapters()) {
    const entries = adapter.entryPoints?.(projectRoot, corpusFiles);
    if (entries) { loaded.push(...entries.loaded); manifests.push(...entries.manifests); }
  }
  return { loaded, manifests };
}

/** Every registered module system's project environment, merged. */
function moduleEnvironment(projectRoot: string): { pathAliases: PathAliases; declaredTypePackages: ReadonlySet<string> } {
  let pathAliases: PathAliases = { pathPatterns: [], paths: {}, hasTsconfig: false };
  const declaredTypePackages = new Set<string>();
  for (const adapter of LanguageRegistry.getInstance().getAllAdapters()) {
    const env = adapter.moduleSystem?.readEnvironment(projectRoot);
    if (env?.pathAliases) pathAliases = env.pathAliases;
    for (const pkg of env?.declaredTypePackages ?? []) declaredTypePackages.add(pkg);
  }
  return { pathAliases, declaredTypePackages };
}

/** The complete project-resolution environment, derived from one project root. */
export interface ResolutionEnvironment {
  /** tsconfig `paths` + `baseUrl` for alias classification + resolution. */
  tsconfigAliases: PathAliases;
  /** package.json entry points (facade-expanded), plus the Lua files a WoW
   *  addon's `.toc` loads (when `corpusFiles` is given), absolute. */
  packageEntryPoints: string[];
  /** The project's declared type packages (the ambient-type gate). */
  declaredTypePackages: ReadonlySet<string>;
  /** The corpus's named SQL dialect, or null when undetermined/ambiguous. */
  sqlDialect: Dialect | null;
  /** The named reason when `sqlDialect` is null (used in cannot-fire messages). */
  sqlDialectReason: string | null;
  /** The warehouse dialect the project declares a driver for, or null. */
  sqlWarehouse: WarehouseDialect | null;
  /** Virtual-module specifiers (config); absent means each module system's default. */
  importVirtualModules?: readonly string[];
  /** Loader files read to find entry points (a WoW addon's `.toc`/`.xml`),
   *  absolute. No adapter reads them, but they are consumed. */
  loaderManifests: string[];
}

/** Config-level overrides that layer over the root-derived resolution inputs. */
export interface ResolutionEnvironmentOptions {
  /** Explicit dialect config (`databaseType`); overrides manifest detection. */
  databaseType?: string;
  /** Virtual-module list override; absent means each module system's default. */
  importVirtualModules?: readonly string[];
  /** The tree's files. When it holds Lua files, the `.toc` manifests beside them
   *  are read and the files they load join the entry points. */
  corpusFiles?: readonly string[];
}

/**
 * Build the complete resolution environment for a project root.
 *
 * The dialect is the same honest gate as the runner: explicit `databaseType`
 * overrides detection, and an unsupported `databaseType` (or a manifest naming
 * zero / more than one dialect) yields a null dialect with a named reason —
 * never a guessed default. Absent/malformed manifests degrade exactly as their
 * individual readers document (empty aliases, empty entry points, empty declared
 * types, null dialect with a reason).
 *
 * @param projectRoot The absolute project root whose tsconfig/package/wrangler are read.
 * @param options     Optional config overrides (`databaseType`, `importVirtualModules`).
 * @returns The complete resolution environment.
 */
export function buildResolutionEnvironment(
  projectRoot: string,
  options: ResolutionEnvironmentOptions = {},
): ResolutionEnvironment {
  const detection = options.databaseType
    ? (() => {
        const explicit = normalizeDialect(options.databaseType);
        return explicit
          ? { dialect: explicit, reason: null as string | null }
          : { dialect: null as Dialect | null, reason: `dialect undetermined (unsupported databaseType '${options.databaseType}')` };
      })()
    : detectDialect(projectRoot, options.corpusFiles ?? []);

  const entries = entryPoints(projectRoot, options.corpusFiles ?? []);
  const modules = moduleEnvironment(projectRoot);
  return {
    tsconfigAliases: modules.pathAliases,
    packageEntryPoints: entries.loaded,
    declaredTypePackages: modules.declaredTypePackages,
    sqlDialect: detection.dialect,
    sqlDialectReason: detection.reason,
    sqlWarehouse: detectWarehouseDialect(projectRoot, options.corpusFiles ?? []),
    importVirtualModules: options.importVirtualModules,
    loaderManifests: entries.manifests,
  };
}
