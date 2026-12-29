/**
 * How a language resolves a query site's receiver to a database handle: the
 * ReceiverModel interface each language implements (src/languages/<language>/
 * receiverModel.ts) and the provenance rehydration the models share.
 */
import type { HandleCatalog } from '../../core/provenance/handleCatalog.js';
import type { TsBindingFact, ReceiverActivityFact } from '../../facts/provenance.js';
import type { Dialect } from '../../facts/sql.js';
import type { GoCallOnResult } from '../../facts/dataAccess.js';
import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';
import { creditSqlArgumentRoot, type R3Site } from './sqlArgumentCredit.js';
import { identifyHandle, type HandleVerdict, type PackageScopedProvenanceExtract } from './handleIdentification.js';
import { propagateProvenanceFromExtract, detectDbWrapperFunctionsFromExtract, type FileScopedProvenanceExtract } from '../../core/provenance/fileScopedProvenance.js';
import { type Binding, type RootResolutionEnv, type SpecifierResolution, type HeritageFieldResolver } from '../../core/provenance/rootClassification.js';
import { dialectForPackage } from '../sql/dialectDetection.js';
import type { PackageBinding as PackageBindingShape, PackageResolutionEnv } from './packageBindings.js';

/** A binding visible across its package scope (Go: a package-level declaration
 *  in any file of the package), as the package-scoped receiver model reads it. */
export type PackageBinding = PackageBindingShape;

/** Rehydrate a `TsBindingFact` back to the `Binding` interface. Exported so the
 *  `receiver-activity` rehydrator (receiverConsumers.ts) reads bindings through the
 *  *same* mapping — one rehydration, not two that could drift. The two are
 *  structurally identical (`TsBindingFact` is the §4 projection of `Binding`, whose
 *  `value` is already the serializable `ValueDescriptor`), so the reconstruction is
 *  lossless.
 *
 * @param b the serialized `TsBindingFact` to rehydrate
 * @returns the rehydrated `Binding` interface value */
export function bindingFromFact(b: TsBindingFact): Binding {
  return {
    kind: b.kind,
    ...(b.source !== undefined ? { source: b.source } : {}),
    ...(b.importKind !== undefined ? { importKind: b.importKind } : {}),
    ...(b.importedName !== undefined ? { importedName: b.importedName } : {}),
    ...(b.typeText !== undefined ? { typeText: b.typeText } : {}),
    ...(b.typePath !== undefined ? { typePath: b.typePath } : {}),
    ...(b.value !== undefined ? { value: b.value } : {}),
    ...(b.returnTypeText !== undefined ? { returnTypeText: b.returnTypeText } : {}),
    ...(b.scope !== undefined ? { scope: b.scope } : {}),
  };
}

/** The project's declared packages and the language's handle catalog, which the receiver folds read together. */
export interface DeclaredEcosystem {
  /** The project's declared dependency packages, when known. */
  readonly declaredTypePackages: ReadonlySet<string> | undefined;
  /** What the language's ecosystem proves about imported and ambient names. */
  readonly catalog: HandleCatalog;
}

/**
 * Re-derive `buildProvenanceContext`'s `dbProvenanced` — the seeded map the four
 * receiver consumers actually read — from the within-file extract + the cross-file
 * seed + the receiver-activity fact, with no AST. This is the *build-side* mirror,
 * distinct from `classifyFileScopedProvenance` (the classify side): the build
 * side runs R3 (sql-argument) and stops at *function* wrappers (no classes, no
 * returning functions), while the classify side scans classes and returning
 * functions and skips R3. `propagateProvenanceFromExtract` +
 * `detectDbWrapperFunctionsFromExtract` mirror steps 2 and 4; `applyR3FromSites`
 * mirrors step 3.
 *
 * @param extract the file's rehydrated within-file extract (seeds + propagation
 *   rules + function wrappers)
 * @param seedProvenance the file's cross-file provenanced names (from the
 *   `receiver-provenance` fixed point's `files[file].provenance`)
 * @param bindings the file's rehydrated binding environment
 * @param r3Sites the file's R3 sites (from the `receiver-activity` fact)
 * @param sqlDialect the corpus's named dialect, or null to parse under the default
 * @param ecosystem the project's declared dependency packages (so an import from a
 *   declared non-DB package is not seeded as a handle by its SQL argument) and the
 *   language's handle catalog
 * @returns the file's DB-provenanced name map after the within-file fixed point
 */
export function classifyBuildProvenance(
  extract: FileScopedProvenanceExtract,
  seedProvenance: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
  r3Sites: readonly R3Site[],
  sqlDialect: Dialect | null,
  ecosystem: DeclaredEcosystem,
): Map<string, ProvenanceEvidence> {
  // 1 + 1a + 2. Seeds, then propagation through assignments.
  let prov = seededPropagation(extract, seedProvenance);

  // 3. R3 — runs even without a named dialect: `identifyHandle` parses the
  //    literal under DEFAULT_SQL_DIALECT when the dialect is null (Spec 70 R2).
  prov = applyR3FromSites(r3Sites, bindings, prov, sqlDialect, extract.interfaceFields, ecosystem);

  // 4. Function wrappers only (mirror of `detectDbWrappers` without classes).
  prov = detectDbWrapperFunctionsFromExtract(extract, prov, ecosystem.catalog);

  return prov;
}

/**
 * The first two steps of {@link classifyBuildProvenance}: the file's own seeds
 * joined with the cross-file seed (the file's own win), then propagated through
 * its assignments. This map, before R3 and wrappers, is what the file's DB
 * activity is judged against.
 *
 * @param extract - The file's within-file extract.
 * @param seedProvenance - The file's cross-file provenanced names.
 * @returns The seeded, propagated provenance map.
 */
export function seededPropagation(
  extract: FileScopedProvenanceExtract,
  seedProvenance: ReadonlyMap<string, ProvenanceEvidence>,
): Map<string, ProvenanceEvidence> {
  const prov = new Map(extract.seeds);
  for (const [name, evidence] of seedProvenance) {
    if (!prov.has(name)) prov.set(name, evidence);
  }
  return propagateProvenanceFromExtract(extract, prov);
}

/**
 * Corpus-side mirror of `applySqlArgumentInference` (R3): fold `identifyHandle`
 * over the serialized R3 sites with the seeded provenance + rehydrated bindings.
 * The `adapter`/`sourceCode` fields of the `RootResolutionEnv` are never read by
 * `classifyRootIdentifier` (it reads only `provenance` + `bindings` + optional
 * `resolveImport`, and `typescriptResolution.resolveRoot` passes no `resolveImport`),
 * so the mirror leaves them unset via a cast — the classification is byte-identical
 * to the build-side step that had the live adapter. Site order is the walk pre-order,
 * preserved by `extractR3Sites`, so each verdict reads the same progressively-grown
 * map the build-side walk did.
 *
 * @param r3Sites - The file's receiver sites, in walk order.
 * @param bindings - The file's bindings.
 * @param dbProvenanced - The file's DB-provenanced names; grown in place.
 * @param sqlDialect - The run's SQL dialect, if known.
 * @param interfaceFields - The file's interface/type-alias field types.
 * @param ecosystem - The project's declared dependency packages and the language's handle catalog.
 * @returns `dbProvenanced`, with each site proven a handle added.
 */
export function applyR3FromSites(
  r3Sites: readonly R3Site[],
  bindings: ReadonlyMap<string, Binding>,
  dbProvenanced: Map<string, ProvenanceEvidence>,
  sqlDialect: Dialect | null,
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  ecosystem: DeclaredEcosystem,
): Map<string, ProvenanceEvidence> {
  const { catalog, declaredTypePackages } = ecosystem;
  const env: RootResolutionEnv = { catalog, provenance: dbProvenanced, bindings, interfaceFields, declaredTypePackages };

  for (const site of r3Sites) {
    const verdict = identifyHandle(
      {
        format: 'typescript',
        root: site.root,
        receiver: site.receiver,
        method: site.method,
        sqlArgument: site.sqlArgument,
        thisField: site.thisField,
        thisHeritage: site.thisHeritage,
      },
      {
        imports: new Map(),
        typeAnnotations: new Map(),
        bindings: new Map(),
        withinFileProvenance: new Map(),
        sqlDialect,
        resolution: { dialect: 'file-scoped', env },
      },
    );

    if (verdict.kind === 'handle') creditSqlArgumentRoot(dbProvenanced, site.root, site.receiver, site.thisField);
  }

  return dbProvenanced;
}

/** A resolver bound to one importing file, threaded into the TS resolution env. */
export type SpecifierResolver = (source: string) => SpecifierResolution | null;

/**
 * The per-file receiver environment the fold helpers thread: the receiver model's `fold`'s
 * provenance output plus the resolution tail `identifyHandle` needs to build its
 * `RootResolutionEnv` (`sqlDialect`, `declaredTypePackages`, `resolveImport`,
 * `resolveHeritageField`). One object instead of the nine positional parameters the
 * helpers used to thread.
 */
export interface FileReceiverEnv {
  /** The language whose receiver model folded this environment. */
  language: ReceiverModel['language'];
  /** What the language's ecosystem proves about imported and ambient names. */
  catalog: HandleCatalog;
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, Binding>;
  bindingsByScope: ReadonlyMap<string, ReadonlyMap<number, Binding>>;
  packageEnv: PackageResolutionEnv | undefined;
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
  sqlDialect: Dialect | null;
  declaredTypePackages: ReadonlySet<string> | undefined;
  resolveImport: SpecifierResolver | undefined;
  resolveHeritageField: HeritageFieldResolver | undefined;
}

/** Rehydrate one file's `receiver-activity` fact back to the three provenance
 *  inputs `classifyBuildProvenance` reads: the `Binding` map (`identifyHandle`'s
 *  declaration resolution), the `R3Site[]` (`applyR3FromSites`), and the DB-shaped
 *  activity set (`passesFileGate`'s `dbActivity` signal).
 * @param fact - The serialized `receiver-activity` fact (may be absent).
 * @returns The rehydrated bindings, R3 sites, and DB-activity set. */
export function rehydrateReceiverActivity(fact: ReceiverActivityFact | undefined): {
  bindings: Map<string, Binding>;
  bindingsByScope: Map<string, Map<number, Binding>>;
  r3Sites: R3Site[];
  dbActivity: Set<string>;
} {
  if (!fact) return { bindings: new Map(), bindingsByScope: new Map(), r3Sites: [], dbActivity: new Set() };
  const bindings = new Map<string, Binding>();
  const bindingsByScope = new Map<string, Map<number, Binding>>();
  for (const b of fact.bindings) {
    const binding = bindingFromFact(b);
    // First wins (fact order == declaration order) — the flat map matches the
    // legacy `buildBindingEnv` collapse for scope-agnostic consumers.
    if (!bindings.has(b.name)) bindings.set(b.name, binding);
    const scope = binding.scope ?? 0;
    let byScope = bindingsByScope.get(b.name);
    if (!byScope) {
      byScope = new Map();
      bindingsByScope.set(b.name, byScope);
    }
    if (!byScope.has(scope)) byScope.set(scope, binding);
  }
  return {
    bindings,
    bindingsByScope,
    r3Sites: fact.r3Sites.map((s) => ({
      root: s.root,
      receiver: s.receiver,
      method: s.method,
      sqlArgument: s.sqlArgument,
      thisField: s.thisField,
      thisHeritage: s.thisHeritage,
    })),
    dbActivity: new Set(fact.dbActivity),
  };
}

/** Re-fold one file's DB-receiver environment from the rehydrated within-file
 *  extracts + the cross-file seed — the shared setup for the `data-access-calls`
 *  and `unproven-query-receivers` consumers. Go: the seed is the provenanced set
 *  and the extract supplies the binding/import env. TS: `classifyBuildProvenance`
 *  folds the seed + activity R3 sites + function wrappers into `dbProvenanced`,
 *  and the activity supplies the bindings. */
export type FoldOptions = {
  file: string;
  fileScopedExtracts: ReadonlyMap<string, FileScopedProvenanceExtract>;
  packageScopedExtracts: ReadonlyMap<string, PackageScopedProvenanceExtract>;
  /** Package-scope bindings by package directory (sibling-file declarations). */
  packageBindingsByScope: ReadonlyMap<string, ReadonlyMap<string, PackageBinding>>;
  seeds: ReadonlyMap<string, Map<string, ProvenanceEvidence>>;
  activityByFile: ReadonlyMap<string, ReceiverActivityFact>;
  sqlDialect: Dialect | null;
  /** The project's declared dependency packages. Required (not optional) so no
   *  caller can forget it: without it, the SQL-argument pass cannot see that an
   *  import from a declared non-DB package (`vitest`'s `expect`) is not a handle,
   *  and would seed it as one. */
  declaredTypePackages: ReadonlySet<string> | undefined;
};

/**
 * What folding one file's receiver environment produces in a language's receiver model:
 * the DB-provenanced names, bindings and package and type environments that receiver
 * classification reads.
 */
export type FoldResult = {
  /** The language whose receiver model folded this result. */
  language: ReceiverModel['language'];
  /** What the language's ecosystem proves about imported and ambient names. */
  catalog: HandleCatalog;
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, Binding>;
  bindingsByScope: ReadonlyMap<string, ReadonlyMap<number, Binding>>;
  packageEnv: PackageResolutionEnv | undefined;
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
};

/** Resolve an import specifier from an importing file, or null when unresolvable. */
export type RunSpecifierResolver = (source: string, importerPath: string) => SpecifierResolution | null;

/** One file's inputs to root classification at the gate. */
export interface FileRootEnv {
  /** The file's receiver bindings. */
  readonly bindings: RootResolutionEnv['bindings'];
  /** The file's DB-provenanced names, cross-file seeds included. */
  readonly dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  /** The file's local interface / type-alias field types (`Props.form`). */
  readonly interfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** What proves a root is not a database receiver, beyond its own binding. */
export interface NonDbProof {
  /** The run's specifier resolver, or null when there is no project root. */
  readonly resolve: RunSpecifierResolver | null;
  /** Each TS-family file this run analyzed, with the functions it declares.
   *  Only a declared function can be judged by the wrapper provenance: an
   *  exported value (`export const db = getDB()`) may be a handle the
   *  provenance could not establish, so its absence there proves nothing. */
  readonly analyzedFunctions: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * What each language's database-context gate (`tsPassesDbContext`,
 * `goPassesDbContext`) reads to answer: does this file show database context?
 * Every receiver consumer applies that gate before reading a file's query
 * candidates.
 *
 * TypeScript: the per-file provenance/activity mirror of `passesFileGate`.
 * Go: its package holds a DB-provenanced name (see `goDbPackages`), or an SQL tag.
 */
export interface DbContextEvidence {
  /** Paths always in database context (the schema config's file-gate globs). */
  readonly fileGateGlobs: readonly string[];
  /** The corpus's DB-provenanced names. */
  readonly dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  /** Each TypeScript file's receiver-activity fact. */
  readonly activityByFile: ReadonlyMap<string, ReceiverActivityFact>;
  /** The binding scopes (Go: package directories) holding a DB-provenanced name. */
  readonly dbPackages: ReadonlySet<string>;
  /** The project's declared packages (dependencies and tsconfig types). */
  readonly declaredTypePackages: ReadonlySet<string> | undefined;
  /** What proves an in-repo import runs no statement. */
  readonly proof: NonDbProof;
  /** The file's local interface / type-alias field types. */
  readonly interfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** The handle-verdict identity shared by both remaining receiver consumers —
 *  the corpus-side mirror of `handleVerdictForCall`'s `CallSite`, folded from the
 *  raw candidate's `handle*` fields. `format` is carried (loop candidates are
 *  TS-only; data-access candidates carry the raw producer's `format`). */
export interface HandleIdentity {
  readonly format: 'typescript' | 'go';
  readonly calleeType: 'identifier' | 'member' | null;
  readonly name: string | null;
  readonly root: string | null;
  readonly receiver: string | null;
  readonly method: string | null;
  readonly thisField: boolean;
  readonly thisHeritage: string | null;
  readonly sqlArg: string | null;
  readonly siteReceiver: string | null;
  readonly scope: number;
  readonly resultOf: GoCallOnResult | null;
}

/** The corpus-side mirror of `dialectForEvidence` (private in provenance.ts):
 *  the SQL dialect a DB-driver package's evidence names, or null. */
export function dialectForEvidence(evidence: ProvenanceEvidence | undefined): Dialect | null {
  if (!evidence?.packageName) return null;
  return dialectForPackage(evidence.packageName);
}

/**
 * The corpus-side mirror of `resolveSiteDialect`'s member arm (provenance.ts):
 * the receiver text's package, then each dotted segment, first non-null wins.
 * @param receiver - The call's receiver text (`this.db.pool`).
 * @param dbProvenanced - The file's DB-provenanced names.
 * @returns The dialect its driver package names, or null.
 */
export function resolveSiteDialectFromReceiver(
  receiver: string | null,
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>,
): Dialect | null {
  if (!receiver) return null;
  for (const candidate of [receiver, ...receiver.split('.')]) {
    const dialect = dialectForEvidence(dbProvenanced.get(candidate));
    if (dialect) return dialect;
  }
  return null;
}

/**
 * The corpus-side mirror of `classifyCallType` (private in the analyzer): a
 * non-decision label. No rule reads it.
 * @param isSqlQuery - The call runs raw SQL.
 * @param isOrmCall - The call has a query-builder shape.
 * @returns `sql`, `orm`, or `unknown`.
 */
export function classifyCallType(isSqlQuery: boolean, isOrmCall: boolean): string {
  if (isSqlQuery) return 'sql';
  if (isOrmCall) return 'orm';
  return 'unknown';
}

/**
 * The corpus-side mirror of `nextSymbol` (private in the analyzer): the next
 * stable per-file symbol key for a (function, method) pair.
 * @param fnName - The enclosing function.
 * @param method - The called method.
 * @param ordinals - The file's counts so far; updated in place.
 * @returns `fn:method`, with `:n` from the second occurrence on.
 */
export function nextSymbol(fnName: string, method: string, ordinals: Map<string, number>): string {
  const base = `${fnName}:${method}`;
  const ordinal = (ordinals.get(base) ?? 0) + 1;
  ordinals.set(base, ordinal);
  return ordinal > 1 ? `${base}:${ordinal}` : base;
}

/**
 * How one language resolves a query site's receiver to a database handle:
 * how it folds a file's binding environment, and when a file is in database
 * context at all. Each language whose query sites reach the receiver
 * consumers has one model; the consumers call the model and name no language.
 */
export interface ReceiverModel {
  /** The language the unproven-receiver wording names. */
  readonly language: 'go' | 'typescript';
  fold(opts: FoldOptions): FoldResult;
  passesDbContext(file: string, hasSqlTag: boolean, evidence: DbContextEvidence): boolean;
  /** Whether an identified call site's receiver is a database handle. */
  verdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null;
  /** The clause naming an unproven receiver, its root and why it is unproven
   *  (`cause` is the combined verdict reason, passed through whole). */
  describeReceiver(receiver: string, root: string, cause: string): string;
}
