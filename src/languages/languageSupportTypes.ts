/**
 * The interfaces each language implements for the phase's per-language
 * concerns (see `phase/languageSupport.ts`, the one table that picks an
 * implementation by language). Types only.
 */
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { ImportedCall } from '../facts/calls.js';
import type { PackageImport } from '../facts/imports.js';

/** Resolve a call a function makes to the functions it reaches (by declared
 *  types and imports, per language: `buildGoCallResolver`, `buildTsCallResolver`). */
export type CallResolver = (call: string, caller: FunctionIndexFact) => readonly FunctionIndexFact[];

/** One language's reader of the deprecation notes imported calls resolve to. */
export interface DeprecationNotes {
  /**
   * The deprecation note of the declaration an imported call resolves to.
   * @param file - The calling file's absolute path.
   * @param call - The imported call.
   * @returns The note (possibly empty), or null when the declaration is not deprecated.
   */
  noteFor(file: string, call: ImportedCall): string | null;
}

/** One language's judge of package imports against the manifests that govern them. */
export interface DependencyJudgement {
  /**
   * The package an import names that its manifest does not declare, with the
   * manifest that was read (null when the language has one manifest per module
   * and the message need not name it), or null when the import is declared,
   * exempt, or cannot be judged.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @param projectRoot - The audited root, for naming the manifest relative to it.
   * @returns The undeclared package and its manifest, else null.
   */
  undeclared(file: string, imp: PackageImport, projectRoot: string): { name: string; manifest: string | null } | null;
}

/** What a language proves about a SQL site's unproven values from validators
 *  imported from other modules. */
export interface GuardSurface {
  /**
   * @param file - The file of the SQL site.
   * @param names - The site's unproven-value tokens.
   * @returns True when every token names an imported validator.
   */
  settles(file: string, names: readonly string[]): boolean;
}

/**
 * A language's package ecosystem, as the manifest staleness self-check reads
 * it: the manifest a project declares its dependencies in, how to read the
 * names out of it, and the database packages our resolution lists name.
 */
export interface PackageEcosystem {
  /** A short id for the ecosystem (`ts`, `go`), reported with each stale entry. */
  readonly id: string;
  /** The manifest's file name at the project root (`package.json`, `go.mod`). */
  readonly manifest: string;
  /**
   * The dependency names a manifest declares.
   * @param text - The manifest's text.
   * @returns The declared names; throws when the text is not a manifest.
   */
  dependencies(text: string): string[];
  /** The database packages the language's resolution lists name. */
  readonly databasePackages: ReadonlySet<string>;
  /**
   * Whether the manifest's declared names provide a package: a package built
   * into the toolchain needs no declaration, and a package inside a declared
   * module is provided by that module. Absent: the package must be declared by
   * its own name.
   * @param pkg - A package name or import path from {@link databasePackages}.
   * @param declared - The names the manifest declares.
   * @returns True when the project has the package without naming it.
   */
  providedBy?(pkg: string, declared: ReadonlySet<string>): boolean;
  /**
   * The packages the project depends on directly, across every manifest that
   * owns a corpus file (npm: the root and each workspace package; Go: each
   * module). A missing or unreadable manifest declares nothing.
   * @param projectRoot - The project root.
   * @param corpusFiles - Every file of the tree (absolute).
   * @returns Each dependency once.
   */
  projectDependencies(projectRoot: string, corpusFiles: readonly string[]): string[];
  /**
   * The SQL dialect a dependency implies: drivers only (an ORM or query
   * builder targets any dialect).
   * @param dependency - A package name or module path.
   * @returns The dialect, or null.
   */
  dialectOf(dependency: string): import('../facts/sql.js').Dialect | null;
  /**
   * The warehouse SQL dialect a dependency implies (a warehouse driver).
   * @param dependency - A package name or module path.
   * @returns The warehouse dialect, or null.
   */
  warehouseOf?(dependency: string): import('../facts/sql.js').WarehouseDialect | null;
  /**
   * The tables a tool creates for itself (a migration runner's bookkeeping
   * table, a job queue's tables).
   * @param dependency - A package name or module path.
   * @returns The tables; none for a package that creates none.
   */
  toolTablesOf(dependency: string): readonly string[];
  /** Whether a source file is one whose imports name this ecosystem's packages. */
  ownsSource(file: string): boolean;
  /**
   * Whether a source file's text imports a package or a subpath of it.
   * @param text - The file's text.
   * @param dependency - The package name or module path.
   * @returns Whether it is imported.
   */
  importsPackage(text: string, dependency: string): boolean;
  /**
   * The member surfaces of the database vendor types the project's installed
   * declarations define; absent for an ecosystem without installed declarations.
   * @param projectRoot - The project root (its installed packages are read).
   * @returns Every surface, resolved or null with a reason.
   */
  vendorSurfaces?(projectRoot: string): import('./dataAccess/vendorSets.js').VendorSurfaces;
}

/** How an import specifier relates to the project: a package, an alias the
 *  project's path mappings name but nothing resolves, a project file (found or
 *  missing), or a module the build provides. */
export type SpecifierClassification =
  | 'package'
  | 'unresolved-alias'
  | 'internal-resolved'
  | 'internal-broken'
  | 'unresolved-virtual';

/** One classified import specifier. */
export interface ClassifiedSpecifier {
  classification: SpecifierClassification;
  /** Absolute path when `classification` is 'internal-resolved'; undefined otherwise. */
  resolvedPath?: string;
}

/** A project's path aliases: mapping patterns to target patterns (tsconfig `paths`). */
/** A module system's import aliases: pattern → target patterns, resolved from `baseUrl`. */
export interface ImportAliases {
  baseUrl?: string;
  paths?: Readonly<Record<string, readonly string[]>>;
}

export interface PathAliases {
  /** The mapping patterns (e.g. `['@/*']`). */
  pathPatterns: string[];
  /** The directory targets resolve from, as written in the config. */
  baseUrl?: string;
  /** Whether a readable config declaring them existed. */
  hasTsconfig: boolean;
  /** Pattern → target patterns. */
  paths: Record<string, string[]>;
  /** Absolute directory targets resolve from. */
  pathsBase?: string;
}

/** What a language's module system reads once from the project root. */
export interface ModuleEnvironment {
  /** Path aliases the project declares; absent when the language has none. */
  pathAliases?: PathAliases;
  /** Packages whose types the project declares globally; absent when the language has none. */
  declaredTypePackages?: ReadonlySet<string>;
}

/** The run inputs a specifier is classified against. */
export interface ClassifyContext {
  /** Every file of the tree (absolute). */
  corpusFiles: ReadonlySet<string>;
  /** The project root. */
  projectRoot?: string;
  /** Module names the build provides (config `importVirtualModules`); the language's default when absent. */
  virtualModules?: readonly string[];
  /** The project's path aliases. */
  pathAliases?: { pathPatterns?: readonly string[]; paths?: Readonly<Record<string, readonly string[]>>; baseUrl?: string };
}

/** One load a file makes outside its static imports (`import('x')`, `require('x')`). */
export interface DynamicLoad {
  moduleSpecifier: string;
  isStatic: boolean;
  isDynamic: boolean;
  isRequire: boolean;
  line: number;
}

/**
 * A language's module system, for languages whose imports are module
 * specifiers resolved against files: how a specifier is classified, which
 * paths a file's relative imports could name, the loads beyond static
 * imports, and what the project root declares about modules.
 */
export interface ModuleSystem {
  /**
   * Classify one import specifier.
   * @param specifier - The specifier as written.
   * @param sourceFile - The importing file (absolute).
   * @param context - The run's files and the project's module settings.
   * @returns The classification, with the resolved file when internal.
   */
  classify(specifier: string, sourceFile: string, context: ClassifyContext): ClassifiedSpecifier;
  /**
   * The paths a file's relative imports could resolve to.
   * @param text - The file's text.
   * @param file - The file (absolute).
   * @returns The candidate paths.
   */
  relativeImportCandidates(text: string, file: string): string[];
  /**
   * The loads a parsed file makes beyond its static imports.
   * @param adapter - The file's adapter.
   * @param ast - The parsed file.
   * @param source - The file's text.
   * @returns One entry per load with a literal specifier.
   */
  dynamicLoads(adapter: import('./types.js').LanguageAdapter, ast: import('./types.js').AST, source: string): DynamicLoad[];
  /**
   * The modules a parsed file re-exports from (`export … from 'm'`): each is a
   * dependency on `m`, judged by the invariants exactly as an import is.
   * @param adapter - The file's adapter.
   * @param ast - The parsed file.
   * @param source - The file's text.
   * @returns One static entry per re-export with a literal specifier.
   */
  reExports(adapter: import('./types.js').LanguageAdapter, ast: import('./types.js').AST, source: string): DynamicLoad[];
  /**
   * What the project root declares about modules.
   * @param projectRoot - The project root.
   * @returns The environment.
   */
  readEnvironment(projectRoot: string): ModuleEnvironment;
}

/** A module's export reduced to a literal value, or why it could not be
 *  (`call-expression`, `imported-spread`, `computed-key`, `function-value`,
 *  `template-substitution`, `dynamic-export`, `parse-error`). */
export type StaticExtractResult =
  | { resolved: true; value: unknown }
  | { resolved: false; reason: string; node?: { line: number; column: number } };
