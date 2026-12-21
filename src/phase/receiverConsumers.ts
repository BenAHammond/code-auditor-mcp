/**
 * Spec 70 Item 4 (step 3) — the corpus-side reductions for the four receiver
 * consumers, over the `receiver-activity` file fact + the `receiver-provenance`
 * fixed point.
 *
 * The collapse makes each receiver consumer a corpus producer: it reads (a) a raw
 * file fact extracted while the AST lived, and (b) the provenance fixed point, and
 * re-derives the file's `buildProvenanceContext().dbProvenanced` with no AST via
 * `classifyBuildProvenance`. This module holds the shared rehydration + the gate
 * mirror those reductions need, so each consumer's `process` is a thin projection
 * over pre-rehydrated provenance. The rehydrators are the inverse of the file
 * producers' serialization: `evidenceFromFact`/`tsExtractFromFact` rebuild the
 * `ProvenanceEvidence`/`FileScopedProvenanceExtract` the classify seam reads, and
 * `rehydrateReceiverActivity` rebuilds the `Binding`/`R3Site` inputs
 * `classifyBuildProvenance` folds R3 over.
 */

import { supportForFile } from './languageSupport.js';
import { policyForLanguage, type LanguagePolicy } from '../languages/policies.js';
import { judgeQuerySecurity } from '../core/querySecurity.js';
import { repeatsPerItem, statementIsABatch } from '../languages/dataAccess/loopRepetition.js';
import { fillGoPackageNames } from '../languages/go/goSqlSafety.js';
import { tsGuardSurface, type TsGuardSurface } from '../languages/typescript/importedGuards.js';
import type { LoopQueryFact, ReceiverProvenanceFact, ResolvedQuery, UnresolvedQuerySite } from './types.js';
import type { DataAccessCallCandidate, LoopQueryRawCandidate, GoCallOnResult } from '../facts/dataAccess.js';
import type { DbCallCandidate, FunctionSpanFact, SchemaUsageCandidatesFact, SchemaUsageFact, StringFragmentFact, TableReference } from '../facts/schema.js';
import type { ExportSymbolFact } from '../facts/imports.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { QuerySiteCandidatesFact, QuerySiteFact, Dialect } from '../facts/sql.js';
import type { ReceiverActivityFact, WithinFileProvenanceFact } from '../facts/provenance.js';
import type { ProvenanceEvidence, R3Site } from '../languages/provenance/provenance.js';
import { barePackageName, classifyRootIdentifier, type Binding, type RootResolutionEnv, type SpecifierResolution, type HeritageFieldResolver } from '../languages/provenance/receiverRoot.js';
import type { FileScopedProvenanceExtract } from '../languages/provenance/tsExpressionDescriptor.js';
import { classifyBuildProvenance, evidenceFromFact, fileScopedProjection, fileScopedExtract, packageScopedExtract, bindingFromFact, goPackageBindingsByDir } from './receiverProvenance.js';
import { scopeSurfaceByFile, settledBySiblingConstants, type ScopeSurface } from '../core/scopeSurface.js';
import { DEFAULT_SCHEMA_CONFIG } from '../analyzers/universal/schema/config.js';
import { identifyHandle, admitsDbCallSite, type HandleVerdict, type PackageScopedProvenanceExtract } from '../languages/provenance/handleIdentification.js';
import { handleTypesForPackage } from '../languages/provenance/tsEcosystem.js';
import { parseSqlTables, sqlAtPositions, querySqlTexts, isLearnedSqlParameter, mergeTextReadings, type UnparseableSql } from '../analyzers/universal/schema/codeAnalysis.js';
import type { UnresolvedQuery } from '../languages/readers/tableReferences.js';
import { dialectForPackage } from '../languages/sql/dialectDetection.js';
import {
  parseSql,
  isSqlEvidence,
  DEFAULT_SQL_DIALECT,
  extractTableNames,
  whereFacts,
  isWriteStatement,
  isMassWriteStatement,
  isUpsertStatement,
  whereColumnRefs,
  insertTargetTable,
  isDdlStatementKind,
} from '../languages/sql/sqlAst.js';
import { rawInsertColumnsFromAst } from '../analyzers/universal/UniversalDataAccessAnalyzer.js';
import type { GoResolutionEnv, GoBinding } from '../languages/go/goResolution.js';
import { goCallValue } from '../languages/go/goResolution.js';
import { describeUnprovenReceiver, resolveSpecifier, inRepoFileSet, makeHeritageResolver, type TsconfigPathMap, type UnprovenQueryReceiver } from '../languages/receiverResolution.js';
import { matchesAnyGlob } from '../utils/globMatch.js';

// ── Specifier resolution (Spec 70 B1) ────────────────────────────────────────

/** A resolver bound to one importing file, threaded into the TS resolution env. */
type SpecifierResolver = (source: string) => SpecifierResolution | null;

/**
 * The per-corpus resolution inputs the five receiver consumers share: the raw
 * facts that rehydrate to the per-file environment each consumer folds, plus the
 * dialect and project tail that build the specifier/heritage resolvers. Bundling
 * them here (rather than threading eight positional parameters) keeps each
 * consumer's signature about its own fact kind, not the shared plumbing — the
 * `parameter-count` smell is the resolution environment spread into positional
 * params, and the remedy is one context object, not a suppression.
 */
export interface ReceiverResolution {
  withinFacts: readonly WithinFileProvenanceFact[];
  /** Go package-scope declarations, one fact per file: a receiver's struct
   *  declared in a sibling file, and a SQL argument built from a sibling file's
   *  constant, are read through them. */
  goPackageFacts: readonly GoPackageBindingFact[];
  /** TypeScript's export-symbols, when the consumer settles SQL values checked
   *  by an imported validator (data-access-calls); absent elsewhere. */
  exportFacts?: readonly ExportSymbolFact[];
  provenance: ReceiverProvenanceFact;
  activityFacts: readonly ReceiverActivityFact[];
  sqlDialect: Dialect | null;
  /** Spec 70 R2 — the corpus's dialect-detection reason (non-null only when
   *  `sqlDialect` is null), threaded so an unparseable SQL argument in a
   *  dialect-undetermined corpus reports the *why* (`dialect undetermined …
   *  or ambiguous`) rather than the generic fallback string. Mirrors the legacy
   *  `schema-code` visitor's `config.sqlDialectReason` → `parseSqlTables`. */
  sqlDialectReason?: string | null;
  declaredTypePackages?: ReadonlySet<string>;
  /** Spec 70 criterion 9 (Item 4) — the corpus-wide ambient interface-field map:
   *  global-script `interface` declarations (e.g. `worker-configuration.d.ts`
   *  generated by `wrangler types`) gathered once and merged under each file's
   *  local `interfaceFields`. Without it, a handler typed `env: Env` where `Env`
   *  is declared in a sibling global script can never resolve its `env.DB` member
   *  to `handle`, because `interfaceFields` is per-file only. */
  ambientInterfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  projectRoot?: string;
  tsconfig?: TsconfigPathMap;
  /** True for a scoped (changed/files/git) run (`PhaseInfra.scoped`): relative
   *  and alias specifiers resolve against the repository on disk, not just the
   *  parsed scope, so an import of an in-repo file outside the diff is not
   *  described as naming "no module in this tree". */
  scoped?: boolean;
  verdictCache?: Map<string, HandleVerdict | null>;
}

/**
 * The per-file receiver environment the fold helpers thread: the receiver model's `fold`'s
 * provenance output plus the resolution tail `identifyHandle` needs to build its
 * `RootResolutionEnv` (`sqlDialect`, `declaredTypePackages`, `resolveImport`,
 * `resolveHeritageField`). One object instead of the nine positional parameters the
 * helpers used to thread.
 */
interface FileReceiverEnv {
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, Binding>;
  bindingsByScope: ReadonlyMap<string, ReadonlyMap<number, Binding>>;
  goEnv: GoResolutionEnv | undefined;
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
  sqlDialect: Dialect | null;
  declaredTypePackages: ReadonlySet<string> | undefined;
  resolveImport: SpecifierResolver | undefined;
  resolveHeritageField: HeritageFieldResolver | undefined;
}

/** The provenance half of a per-file receiver environment — what
 *  the receiver model's `fold` returns and the three TS-only consumers re-derive
 *  inline from `classifyBuildProvenance` + `rehydrateReceiverActivity`. */
interface FileReceiverFold {
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, Binding>;
  bindingsByScope: ReadonlyMap<string, ReadonlyMap<number, Binding>>;
  goEnv: GoResolutionEnv | undefined;
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
}

/** The resolution tail every consumer threads into `FileReceiverEnv` — the
 *  corpus-wide dialect/project inputs shared across all files. */
interface ResolutionTail {
  sqlDialect: Dialect | null;
  declaredTypePackages: ReadonlySet<string> | undefined;
  ambientInterfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
  resolveImport: SpecifierResolver | undefined;
  resolveHeritageField: HeritageFieldResolver | undefined;
}

/** Merge a file's local `interfaceFields` with the corpus-wide ambient map:
 *  local declarations win, and ambient (global-script) declarations fill in only
 *  the names the file does not itself declare. Ordering is name-level, not
 *  field-level — a name the file declares is used whole, so an `interface Env`
 *  declared in-file shadows the global-script `Env` rather than being merged
 *  field-by-field (that is how TypeScript's own declaration merging resolves a
 *  local declaration against an ambient one in practice). */
function mergeInterfaceFields(
  local: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  ambient: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
): ReadonlyMap<string, ReadonlyMap<string, string>> | undefined {
  if (!local) return ambient;
  if (!ambient || ambient.size === 0) return local;
  const merged = new Map<string, ReadonlyMap<string, string>>(ambient);
  for (const [name, fields] of local) merged.set(name, fields);
  return merged;
}

/** Assemble a `FileReceiverEnv` from the per-file fold and the resolution tail.
 *  Single constructor — the five consumers previously each built a near-identical
 *  nine-field literal, which `dry/similar-expression` flagged as the same object
 *  built five times. */
function fileReceiverEnv(fold: FileReceiverFold, tail: ResolutionTail): FileReceiverEnv {
  const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = fold;
  const { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField } = tail;
  const mergedFields = mergeInterfaceFields(interfaceFields, ambientInterfaceFields);
  return { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields: mergedFields, sqlDialect, declaredTypePackages, resolveImport, resolveHeritageField };
}

/**
 * Build the single specifier-resolution seam the consumers thread into
 * `identifyHandle`'s TS env: one `filesByPath` set derived once from the
 * within-file facts, so the four specifier kinds (relative, tsconfig-`paths`,
 * bare vendor, and the `@/`/`~/` fallback) all answer through `resolveSpecifier`
 * (Spec 70 B1). Returns null when there is no project root to resolve against —
 * the env's `resolveImport` stays undefined and the classifier abstains as it did
 * before the seam was threaded.
 */
function makeSpecifierResolver(
  withinFacts: readonly WithinFileProvenanceFact[],
  projectRoot: string | undefined,
  tsconfig: TsconfigPathMap | undefined,
  scoped: boolean | undefined,
): ((source: string, importerPath: string) => SpecifierResolution | null) | null {
  if (!projectRoot) return null;
  const filesByPath = inRepoFileSet(withinFacts.map((f) => f.file), { scoped, projectRoot });
  // Memoize the resolution keyed on (source, importerPath) so a specifier that
  // resolved once in the run is never re-probed. `resolveSpecifier`'s vendor arm
  // walks up from the importer's directory doing `readFileSync`/`existsSync`
  // probes, and the same bare import is resolved once per candidate that
  // references it; without the cache that filesystem work is repeated for every
  // candidate across every file. The importer is part of the key because the
  // relative arm (and a monorepo's nested `node_modules`) resolve per-directory.
  const cache = new Map<string, SpecifierResolution | null>();
  return (source, importerPath) => {
    const key = `${source}\u0000${importerPath}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const resolved = resolveSpecifier(source, importerPath, filesByPath, projectRoot, tsconfig);
    cache.set(key, resolved);
    return resolved;
  };
}

// ── Rehydrators — fact → the corpus-side classify input, no translation ──────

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

/** Rehydrate the `receiver-provenance` fact's `files` back to a per-file seed
 *  map — the exact `FileProvenance[file]` the legacy `file.receiverProvenance`
 *  carried, keyed by file path so a consumer can look up its seed.
 * @param fact - The serialized `receiver-provenance` fixed point.
 * @returns A per-file map of provenanced-name → evidence. */
export function rehydrateReceiverProvenance(fact: ReceiverProvenanceFact): Map<string, Map<string, ProvenanceEvidence>> {
  const byFile = new Map<string, Map<string, ProvenanceEvidence>>();
  for (const f of fact.files) {
    byFile.set(
      f.file,
      new Map(f.provenance.map((e) => [e.identifier, evidenceFromFact(e)])),
    );
  }
  return byFile;
}

/** Rehydrate the TS-family `within-file-provenance` facts back to a per-file
 *  `FileScopedProvenanceExtract` map (Go facts are skipped — the receiver
 *  consumers are TS-family-only).
 * @param withinFacts - The `within-file-provenance` facts (TS-family + Go).
 * @returns A per-file map of rehydrated `FileScopedProvenanceExtract` (Go skipped). */
export function rehydrateWithinTsExtracts(
  withinFacts: readonly WithinFileProvenanceFact[],
): Map<string, FileScopedProvenanceExtract> {
  const byFile = new Map<string, FileScopedProvenanceExtract>();
  for (const fact of withinFacts) {
    const extract = fileScopedExtract(fact);
    if (extract) byFile.set(fact.file, extract);
  }
  return byFile;
}

/** Rehydrate the Go `within-file-provenance` facts back to a per-file
 *  `PackageScopedProvenanceExtract` map (TS facts are skipped). The Go extract is
 *  the binding + import env the Go arm of `identifyHandle` reads — `data-access-calls`
 *  is the one receiver consumer that runs for the `go` format, so its corpus
 *  producer needs the Go extracts in addition to the TS ones.
 * @param withinFacts - The `within-file-provenance` facts (TS-family + Go).
 * @returns A per-file map of rehydrated `PackageScopedProvenanceExtract` (TS skipped). */
export function rehydrateWithinGoExtracts(
  withinFacts: readonly WithinFileProvenanceFact[],
): Map<string, PackageScopedProvenanceExtract> {
  const byFile = new Map<string, PackageScopedProvenanceExtract>();
  for (const fact of withinFacts) {
    const extract = packageScopedExtract(fact);
    if (extract) byFile.set(fact.file, extract);
  }
  return byFile;
}

/** Re-fold one file's DB-receiver environment from the rehydrated within-file
 *  extracts + the cross-file seed — the shared setup for the `data-access-calls`
 *  and `unproven-query-receivers` consumers. Go: the seed is the provenanced set
 *  and the extract supplies the binding/import env. TS: `classifyBuildProvenance`
 *  folds the seed + activity R3 sites + function wrappers into `dbProvenanced`,
 *  and the activity supplies the bindings. */
type FoldOptions = {
  file: string;
  tsExtracts: ReadonlyMap<string, FileScopedProvenanceExtract>;
  goExtracts: ReadonlyMap<string, PackageScopedProvenanceExtract>;
  /** Package-scope bindings by package directory (sibling-file declarations). */
  goPackages: ReadonlyMap<string, ReadonlyMap<string, GoBinding>>;
  seeds: ReadonlyMap<string, Map<string, ProvenanceEvidence>>;
  activityByFile: ReadonlyMap<string, ReceiverActivityFact>;
  sqlDialect: Dialect | null;
  /** The project's declared dependency packages. Required (not optional) so no
   *  caller can forget it: without it, the SQL-argument pass cannot see that an
   *  import from a declared non-DB package (`vitest`'s `expect`) is not a handle,
   *  and would seed it as one. */
  declaredTypePackages: ReadonlySet<string> | undefined;
};

type FoldResult = {
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, Binding>;
  bindingsByScope: ReadonlyMap<string, ReadonlyMap<number, Binding>>;
  goEnv: GoResolutionEnv | undefined;
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
};

/** Go's model: bindings are shared across a package, so the cross-file seed is
 *  the provenanced set and the extract supplies the binding/import env. */
function foldGoReceiverEnvironment(opts: FoldOptions): FoldResult {
  const { file, goExtracts, goPackages, seeds } = opts;
  const seed = seeds.get(file) ?? new Map<string, ProvenanceEvidence>();
  const goExtract = goExtracts.get(file);
  return {
    dbProvenanced: seed,
    bindings: new Map(),
    bindingsByScope: new Map(),
    goEnv: {
      provenance: seed,
      bindings: goExtract?.bindings ?? new Map<string, GoBinding>(),
      imports: goExtract?.imports ?? new Map<string, string>(),
      packageBindings: goPackages.get(bindingScopeOf(file) ?? file),
    },
    interfaceFields: undefined,
  };
}

/** TypeScript's model: bindings are per file, so the seed, the activity's R3
 *  sites and its function wrappers fold into the provenanced set. */
function foldTsReceiverEnvironment(opts: FoldOptions): FoldResult {
  const { file, tsExtracts, seeds, activityByFile, sqlDialect, declaredTypePackages } = opts;
  const extract = tsExtracts.get(file);
  const activity = rehydrateReceiverActivity(activityByFile.get(file));
  return {
    dbProvenanced: extract
      ? classifyBuildProvenance(extract, seeds.get(file) ?? new Map(), activity.bindings, activity.r3Sites, sqlDialect, declaredTypePackages)
      : new Map<string, ProvenanceEvidence>(),
    bindings: activity.bindings,
    bindingsByScope: activity.bindingsByScope,
    goEnv: undefined,
    interfaceFields: extract?.interfaceFields,
  };
}

/** The binding scope a file belongs to (its language's `bindingScope`), or
 *  null when its bindings are its own. */
const bindingScopeOf = (file: string): string | null => supportForFile(file).bindingScope(file);

/** The binding scopes holding any DB-provenanced name. Where a language's files
 *  share bindings (`r.db` in one Go file is the `*sql.DB` field declared in
 *  another), DB context is a property of the scope, not the file. */
function dbBindingScopes(seeds: ReadonlyMap<string, ReadonlyMap<string, ProvenanceEvidence>>): Set<string> {
  const scopes = new Set<string>();
  for (const [file, seed] of seeds) {
    const scope = bindingScopeOf(file);
    if (scope !== null && seed.size > 0) scopes.add(scope);
  }
  return scopes;
}

/**
 * Does this file show database context — the one gate every receiver consumer
 * applies before reading a file's query candidates?
 *
 * TypeScript: the per-file provenance/activity mirror of `passesFileGate`.
 * Go: its package holds a DB-provenanced name (see `goDbPackages`), or an SQL tag.
 */
/** Resolve an import specifier from an importing file, or null when unresolvable. */
type RunSpecifierResolver = (source: string, importerPath: string) => SpecifierResolution | null;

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
interface NonDbProof {
  /** The run's specifier resolver, or null when there is no project root. */
  readonly resolve: RunSpecifierResolver | null;
  /** Each TS-family file this run analyzed, with the functions it declares.
   *  Only a declared function can be judged by the wrapper provenance: an
   *  exported value (`export const db = getDB()`) may be a handle the
   *  provenance could not establish, so its absence there proves nothing. */
  readonly analyzedFunctions: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The analyzed TS-family files and the functions each declares. */
function analyzedFunctionsOf(withinFacts: readonly WithinFileProvenanceFact[]): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const fact of withinFacts) {
    const fileScoped = fileScopedProjection(fact);
    if (fileScoped) out.set(fact.file, new Set(fileScoped.localFunctions));
  }
  return out;
}

/**
 * A file's DB-activity roots, less those proven not to be database receivers.
 * The per-file activity set counts any receiver handed a SQL literal, because
 * the per-file producer cannot see the project's packages or the cross-file
 * provenance; here both are known. A root is removed only on proof:
 *   - it is imported from a declared package that is not a database client
 *     (`expect` from `vitest`), or
 *   - it is imported from an in-repo module this run analyzed and the
 *     cross-file provenance did not credit it (a parser such as
 *     `extractTableNames` from `./sqlAst.js` runs no statement), or
 *   - it is a local assigned from a call to such a function.
 * A root the environment merely cannot bind (`trxClient` reached through
 * `this`, an ambient name), or an import that does not resolve to an analyzed
 * file, keeps its activity.
 *
 * @param file - The file whose roots these are.
 * @param roots - The file's DB-activity roots.
 * @param fileEnv - The file's bindings, DB-provenanced names (cross-file seeds
 *   included) and local interface fields.
 * @param declaredTypePackages - The project's declared packages.
 * @param proof - The run's import resolver and analyzed files.
 * @returns The roots that remain evidence of DB activity.
 */
export function provenDbActivity(
  file: string,
  roots: ReadonlySet<string>,
  fileEnv: FileRootEnv,
  declaredTypePackages: ReadonlySet<string> | undefined,
  proof: NonDbProof,
): Set<string> {
  const { bindings, dbProvenanced, interfaceFields } = fileEnv;
  const env = { provenance: dbProvenanced, bindings, interfaceFields, declaredTypePackages, adapter: undefined, sourceCode: '' } as unknown as RootResolutionEnv;
  const fromNonDbPackage = (root: string): boolean => {
    env.importNotHandleReason = undefined;
    return classifyRootIdentifier(root, env) === 'not-handle' && env.importNotHandleReason !== undefined;
  };
  const uncreditedInRepoImport = (name: string): boolean => {
    if (dbProvenanced.has(name) || proof.resolve === null) return false;
    const binding = bindings.get(name) as { kind?: string; source?: string; importKind?: string; importedName?: string } | undefined;
    if (binding?.kind !== 'import' || !binding.source || (binding.importKind ?? 'named') !== 'named') return false;
    const target = proof.resolve(binding.source, file);
    if (target?.kind !== 'in-repo') return false;
    return proof.analyzedFunctions.get(target.path)?.has(binding.importedName ?? name) === true;
  };
  const assignedFromUncredited = (name: string): boolean => {
    if (dbProvenanced.has(name)) return false;
    const binding = bindings.get(name) as { kind?: string; value?: { kind?: string; calleeKind?: string; calleeName?: string } } | undefined;
    const value = binding?.kind === 'variable' ? binding.value : undefined;
    return value?.kind === 'call' && value.calleeKind === 'identifier' && !!value.calleeName && uncreditedInRepoImport(value.calleeName);
  };
  return new Set([...roots].filter((root) => !fromNonDbPackage(root) && !uncreditedInRepoImport(root) && !assignedFromUncredited(root)));
}

interface DbContextEvidence {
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

function goPassesDbContext(file: string, hasSqlTag: boolean, evidence: DbContextEvidence): boolean {
  return hasSqlTag || evidence.dbPackages.has(bindingScopeOf(file) ?? file);
}

function tsPassesDbContext(file: string, hasSqlTag: boolean, evidence: DbContextEvidence): boolean {
  const { dbProvenanced, interfaceFields, activityByFile, declaredTypePackages, proof } = evidence;
  const activity = rehydrateReceiverActivity(activityByFile.get(file));
  const dbActivity = provenDbActivity(file, activity.dbActivity, { bindings: activity.bindings, dbProvenanced, interfaceFields }, declaredTypePackages, proof);
  return passesFileGateRehydrated(file, hasSqlTag, dbProvenanced as Map<string, ProvenanceEvidence>, dbActivity);
}

/**
 * How one language resolves a query site's receiver to a database handle:
 * how it folds a file's binding environment, and when a file is in database
 * context at all. Each language whose query sites reach the receiver
 * consumers has one model; the consumers call the model and name no language.
 */
interface ReceiverModel {
  /** The language the unproven-receiver wording names. */
  readonly language: 'go' | 'typescript';
  fold(opts: FoldOptions): FoldResult;
  passesDbContext(file: string, hasSqlTag: boolean, evidence: DbContextEvidence): boolean;
  /** Whether an identified call site's receiver is a database handle. */
  verdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null;
}

const PACKAGE_SCOPED_MODEL: ReceiverModel = {
  language: 'go', fold: foldGoReceiverEnvironment, passesDbContext: goPassesDbContext, verdict: packageScopedHandleVerdict,
};
const FILE_SCOPED_MODEL: ReceiverModel = {
  language: 'typescript', fold: foldTsReceiverEnvironment, passesDbContext: tsPassesDbContext, verdict: fileScopedHandleVerdict,
};

/** The two receiver models, by the resolution a language's policy names. */
const RECEIVER_MODELS: Readonly<Record<LanguagePolicy['receiverModel'], ReceiverModel>> = {
  'package-scoped': PACKAGE_SCOPED_MODEL,
  'file-scoped': FILE_SCOPED_MODEL,
};

/** A format's receiver model, as its language policy names it (a format
 *  with no policy of its own resolves the file-scoped way). */
function receiverModelFor(format: string): ReceiverModel {
  return RECEIVER_MODELS[policyForLanguage(format).receiverModel];
}

// ── The gate mirror ──────────────────────────────────────────────────────────

/**
 * The corpus-side mirror of `passesFileGate` for `mode !== 'names'` (the
 * producers always build `mode: 'hybrid'`). The `names` arm never runs, and
 * `hasSqlTag` — the one input the corpus producer cannot re-derive (it scans
 * source text) — arrives pre-extracted in the raw fact. The glob + provenance +
 * activity arms are byte-identical to the legacy gate.
 */
function passesFileGateRehydrated(
  filePath: string,
  hasSqlTag: boolean,
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>,
  dbActivity: ReadonlySet<string>,
): boolean {
  const gateGlobs = DEFAULT_SCHEMA_CONFIG.fileGateGlobs ?? ['**/*.sql', '**/migrations/**'];
  if (matchesAnyGlob(filePath, gateGlobs)) return true;
  if (dbProvenanced.size > 0) return true;
  if (dbActivity.size > 0) return true;
  return hasSqlTag;
}

// ── `query-sites` reduction ──────────────────────────────────────────────────

/**
 * The corpus `query-sites` producer: re-derive each file's gate (glob ||
 * dbProvenanced || dbActivity || hasSqlTag) from the raw `query-site-candidates`
 * fact + the provenance fixed point, and emit the sites of the files that pass.
 *
 * A file's `dbProvenanced` is re-derived by `classifyBuildProvenance` from its
 * within-file extract, its cross-file seed (`receiver-provenance`), and its
 * `receiver-activity` inputs. Files are iterated in the raw fact's (file-sorted)
 * order, so the emitted site array — and every finding derived from it — is
 * byte-identical to the legacy gated extraction.
 *
 * @param candidates the raw `query-site-candidates` facts (one per TS-family file)
 * @param resolution the receiver-resolution inputs: within-file provenance, the
 *   `receiver-provenance` fixed point, receiver activity, Go package bindings,
 *   the SQL dialect (null skips R3) and the declared packages
 * @returns the classified query-site facts (one per admitted TS-family site)
 */
export function classifyQuerySites(
  candidates: readonly QuerySiteCandidatesFact[],
  resolution: ReceiverResolution,
): QuerySiteFact[] {
  const { withinFacts, provenance, activityFacts, goPackageFacts, sqlDialect, declaredTypePackages, projectRoot, tsconfig } = resolution;
  const tsExtracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const dbPackages = dbBindingScopes(seeds);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));

  const out: QuerySiteFact[] = [];
  const proof: NonDbProof = { resolve: makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped), analyzedFunctions: analyzedFunctionsOf(withinFacts) };
  for (const cand of candidates) {
    const model = receiverModelFor(cand.format);
    const { dbProvenanced, interfaceFields } = model.fold({
      file: cand.file, tsExtracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages,
    });
    if (model.passesDbContext(cand.file, cand.hasSqlTag, { dbProvenanced, interfaceFields, activityByFile, dbPackages, declaredTypePackages, proof })) {
      out.push(...cand.sites);
    }
  }
  return out;
}

// ── `schema-usage` reduction ─────────────────────────────────────────────────

/** True when `loc` falls inside the span [start, end] (all 1-based line/column). */
function contains(
  start: { line: number; column: number },
  end: { line: number; column: number },
  loc: { line: number; column: number },
): boolean {
  const afterStart =
    start.line < loc.line || (start.line === loc.line && start.column <= loc.column);
  const beforeEnd = end.line > loc.line || (end.line === loc.line && end.column >= loc.column);
  return afterStart && beforeEnd;
}

/** True when `a` starts at or after `b` — the "innermost wins" tiebreak. */
function startsAtOrAfter(
  a: { line: number; column: number },
  b: { line: number; column: number },
): boolean {
  return a.line > b.line || (a.line === b.line && a.column >= b.column);
}

/** The corpus-side mirror of `dialectForEvidence` (private in provenance.ts):
 *  the SQL dialect a DB-driver package's evidence names, or null. */
function dialectForEvidence(evidence: ProvenanceEvidence | undefined): Dialect | null {
  if (!evidence?.packageName) return null;
  return dialectForPackage(evidence.packageName);
}

/** The corpus-side mirror of `resolveSiteDialect`'s member arm (provenance.ts):
 *  the receiver text's package, then each dotted segment, first non-null wins. */
function resolveSiteDialectFromReceiver(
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
 * The corpus-side mirror of `findClosestNodeAt` + `findEnclosingFunctionIdentity`
 * (the legacy re-home), over the projected spans. For an in-function reference
 * the identity is the innermost enclosing function (the containing span with the
 * latest start); for a top-level reference it is the `string_fragment` containing
 * the reference — the deepest node `findClosestNodeAt` returns for a table name
 * inside a SQL string — whose start becomes the coordinate.
 */
function rehomeReference(
  ref: TableReference,
  filePath: string,
  functions: readonly FunctionSpanFact[],
  stringFragments: readonly StringFragmentFact[],
): SchemaUsageFact {
  const loc = ref.location;
  let fn: FunctionSpanFact | null = null;
  for (const f of functions) {
    const start = { line: f.startLine, column: f.startColumn };
    if (
      contains(start, { line: f.endLine, column: f.endColumn }, loc) &&
      (fn === null || startsAtOrAfter(start, { line: fn.startLine, column: fn.startColumn }))
    ) {
      fn = f;
    }
  }
  if (fn) {
    return {
      tableName: ref.table,
      filePath,
      functionName: fn.name,
      functionStartLine: fn.startLine,
      functionStartColumn: fn.startColumn,
      usageType: ref.type,
      line: loc.line,
      column: loc.column,
      rawQuery: ref.context,
      origin: ref.origin,
      ...(ref.schema ? { schemaName: ref.schema } : {}),
    };
  }

  let frag: StringFragmentFact | null = null;
  for (const fr of stringFragments) {
    const start = { line: fr.startLine, column: fr.startColumn };
    if (
      contains(start, { line: fr.endLine, column: fr.endColumn }, loc) &&
      (frag === null || startsAtOrAfter(start, { line: frag.startLine, column: frag.startColumn }))
    ) {
      frag = fr;
    }
  }
  return {
    tableName: ref.table,
    filePath,
    functionName: 'top-level',
    functionStartLine: frag?.startLine ?? null,
    functionStartColumn: frag?.startColumn ?? null,
    usageType: ref.type,
    line: loc.line,
    column: loc.column,
    rawQuery: ref.context,
    origin: ref.origin,
    ...(ref.schema ? { schemaName: ref.schema } : {}),
  };
}

/**
 * The corpus-side mirror of `dbCallVerdict`'s provenance-dependent admission
 * (`identifyHandle`). The raw producer already applied the structural gates
 * (callee shape, method gate, root gate, resolvable SQL); this re-folds the
 * handle verdict over the re-derived `dbProvenanced` + rehydrated bindings and
 * drops `not-handle` (and, for a bare-identifier call, a name that is neither
 * provenanced nor type-annotated). Returns the verdict plus the site dialect the
 * caller's `parseSqlTables` needs, or null when the call is not admitted.
 */
function admitDbCall(
  call: DbCallCandidate,
  env: FileReceiverEnv,
  sqlText: string | null = call.sqlText,
  bareCall = call.calleeType === 'identifier',
): { dialect: Dialect | null } | null {
  const { dbProvenanced, bindings, sqlDialect, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField } = env;
  // A Go call resolves through the Go package bindings, exactly as a
  // data-access-calls candidate does (foldHandleVerdict's Go branch).
  if (env.goEnv) {
    if (call.calleeType !== 'member') return null;
    const verdict = foldHandleVerdict({
      format: 'go', calleeType: 'member', name: null, root: call.root, receiver: call.receiver,
      method: call.method, thisField: false, thisHeritage: null, sqlArg: sqlText, siteReceiver: null, scope: 0, resultOf: null,
    }, env);
    const dialect = sqlDialect ?? null;
    return verdict && admitsDbCallSite(verdict, sqlText, dialect, bareCall) ? { dialect } : null;
  }
  const siteDialect =
    call.calleeType === 'identifier'
      ? dialectForEvidence(dbProvenanced.get(call.name))
      : resolveSiteDialectFromReceiver(call.receiver, dbProvenanced);
  const dialect = siteDialect ?? sqlDialect ?? null;

  const resolutionEnv = { provenance: dbProvenanced, bindings, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField, adapter: undefined, sourceCode: '' } as unknown as RootResolutionEnv;
  const facts = {
    imports: new Map(),
    typeAnnotations: new Map(),
    bindings: new Map(),
    withinFileProvenance: new Map(),
    sqlDialect: dialect,
    resolution: { dialect: 'ts' as const, env: resolutionEnv },
  };

  if (call.calleeType === 'identifier') {
    const binding = bindings.get(call.name);
    const isProvenanced = dbProvenanced.has(call.name);
    const isTypeAnnotated = !!binding && !!binding.typeText;
    // A named import from a manifest DB package is a DB *signal* even when the
    // name isn't a handle — admit it so `identifyHandle` proves `not-handle`
    // rather than dropping the site for want of evidence (Spec 70).
    const isDbPackageImport =
      !!binding && binding.kind === 'import' && handleTypesForPackage(binding.source ?? '') !== undefined;
    if (!isProvenanced && !isTypeAnnotated && !isDbPackageImport) return null;
    const verdict = identifyHandle(
      {
        format: 'typescript',
        root: call.name,
        receiver: call.name,
        method: call.name,
        sqlArgument: call.sqlArgument,
        thisField: false,
      },
      facts,
    );
    return admitsDbCallSite(verdict, sqlText, dialect, bareCall) ? { dialect } : null;
  }

  const verdict = identifyHandle(
    {
      format: 'typescript',
      root: call.root,
      receiver: call.receiver ?? call.root,
      method: call.method,
      sqlArgument: call.sqlArgument,
      thisField: call.thisField,
    },
    facts,
  );
  return admitsDbCallSite(verdict, sqlText, dialect, bareCall) ? { dialect } : null;
}

/**
 * A bare call to a wrapper whose SQL parameter positions are learned
 * (`ProvenanceEvidence.sqlParams`) is read at those positions only — the
 * corpus-side mirror of the legacy `extractDbCallRefs` positional arm. Returns
 * the admitted texts (with their dialect) to parse and the admitted unresolved
 * records, or null when the call is not such a wrapper call (the caller then
 * reads the candidate's first-argument `sqlText` / `unresolved` as before).
 */
function wrapperCallSql(
  call: DbCallCandidate,
  env: FileReceiverEnv,
  sourceCode: string,
): { texts: { text: string; dialect: Dialect | null }[]; unresolved: UnresolvedQuery[] } | null {
  if (call.calleeType !== 'identifier') return null;
  const positions = env.dbProvenanced.get(call.name)?.sqlParams;
  if (!positions || positions.length === 0) return null;
  const at = sqlAtPositions(call.args, positions, sourceCode, call.location);
  const texts: { text: string; dialect: Dialect | null }[] = [];
  for (const text of at.texts) {
    const admitted = admitDbCall(call, env, text, true);
    if (admitted) texts.push({ text, dialect: admitted.dialect });
  }
  // The learned position is the evidence the argument is SQL: admitted as a
  // receiver call is (bareCall false), on a proven handle.
  const unresolved = at.unresolved.length > 0 && admitDbCall(call, env, null, false) ? at.unresolved : [];
  return { texts, unresolved };
}

/** The admitted SQL texts of one DB-call candidate, each with the dialect it
 *  parses under: a wrapper call's texts at its learned positions, otherwise the
 *  candidate's first-argument text(s) (`querySqlTexts`) when admitted. */
function admittedSqlTexts(
  call: DbCallCandidate,
  env: FileReceiverEnv,
  sourceCode: string,
): { text: string; dialect: Dialect | null }[] {
  const positional = wrapperCallSql(call, env, sourceCode);
  if (positional) return positional.texts;
  // A conditional of literals is each of its branches: each is admitted and parsed.
  const texts: { text: string; dialect: Dialect | null }[] = [];
  for (const text of querySqlTexts(call)) {
    const admitted = admitDbCall(call, env, text);
    if (admitted) texts.push({ text, dialect: admitted.dialect });
  }
  return texts;
}

/**
 * The corpus `schema-usage` producer: re-derive each file's gate and its
 * `dbProvenanced` from the raw `schema-usage-candidates` fact + the provenance
 * fixed point, then re-admit and re-home the provenance-dependent references
 * (tagged-template + DB-call) and append the provenance-free references the raw
 * producer already re-homed (ORM / query-builder / collection-adapter).
 *
 * The emitted array is the legacy `extractSchemaUsage` output, byte-identical:
 * strategy (1) tagged, (2) DB-call, (4) ORM, (5) query-builder, (6)
 * collection-adapter — in that order, gated the same way, re-homed the same way.
 *
 * @param candidates the raw `schema-usage-candidates` facts (one per TS-family file)
 * @param resolution the per-corpus resolution inputs (facts + dialect/project tail)
 * @param tableOf the table an ORM table object names (`monitorTable` → `monitor`),
 *   from the run's ORM schema declarations; a binding it does not know is kept
 * @returns the classified schema-usage facts (strategies 1/2/4/5/6, in order)
 */
export function classifySchemaUsage(
  candidates: readonly SchemaUsageCandidatesFact[],
  resolution: ReceiverResolution,
  tableOf: Readonly<Record<string, string>> = {},
): SchemaUsageFact[] {
  const { withinFacts, provenance, activityFacts, sqlDialect, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig } = resolution;
  const extracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(resolution.goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const dbPackages = dbBindingScopes(seeds);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = makeHeritageResolver(projectRoot, declaredTypePackages) ?? undefined;

  const out: SchemaUsageFact[] = [];
  const proof: NonDbProof = { resolve: resolver, analyzedFunctions: analyzedFunctionsOf(withinFacts) };
  const named = (u: SchemaUsageFact) => (u.tableName in tableOf ? { ...u, tableName: tableOf[u.tableName] } : u);
  // A relation's target is read when any relational query asks for its key.
  const askedFor = new Set(candidates.flatMap((c) => c.ormWithKeys ?? []));
  for (const cand of candidates) {
    for (const r of cand.ormRelations ?? []) {
      if (askedFor.has(r.key) && r.read.tableName in tableOf) out.push(named(r.read));
    }
  }
  for (const cand of candidates) {
    const model = receiverModelFor(cand.format);
    const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = model.fold({
      file: cand.file, tsExtracts: extracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages,
    });
    // A builder call on a table object the run's ORM schema declares proves its
    // own access (`db.insert(monitorTable)`), whatever the file's receivers show.
    const declared = [...cand.ormRefs, ...cand.ormObjectRefs].filter((u) => u.tableName in tableOf).map(named);
    if (!model.passesDbContext(cand.file, cand.hasSqlTag, { dbProvenanced, interfaceFields, activityByFile, dbPackages, declaredTypePackages, proof })) {
      out.push(...declared);
      continue;
    }

    const sourceCode = cand.sourceCode;
    const resolveImport = resolver ? (source: string) => resolver(source, cand.file) : undefined;
    const env = fileReceiverEnv(
      { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver },
    );

    // (1) Tagged-template SQL — re-admit by the tag's package dialect, parse.
    for (const t of cand.tagged) {
      const siteDialect = dialectForEvidence(dbProvenanced.get(t.tagName));
      const dialect = siteDialect ?? sqlDialect ?? null;
      const parsed = parseSqlTables(t.templateText, t.location, sourceCode, undefined, dialect, null);
      for (const ref of parsed.references) {
        out.push(rehomeReference(ref, cand.file, cand.functions, cand.stringFragments));
      }
    }

    // (2) DB-call patterns — re-admit via `identifyHandle`, then parse. An
    // unresolved candidate (`sqlText === null`) contributes no table references
    // here; its `unresolved` record is re-derived by `classifyUnresolvedQuerySites`.
    for (const call of cand.dbCalls) {
      // A composed value's texts share their source pieces: a shared reference is one.
      const parsed = admittedSqlTexts(call, env, sourceCode).map(({ text, dialect }) =>
        parseSqlTables(text, call.location, sourceCode, undefined, dialect, null).references,
      );
      for (const ref of mergeTextReadings(parsed)) {
        out.push(rehomeReference(ref, cand.file, cand.functions, cand.stringFragments));
      }
    }

    // (4)(5)(6) ORM / query-builder / collection-adapter — re-homed raw-side.
    const orm = [...cand.ormRefs.filter((u) => !(u.tableName in tableOf)), ...declared];
    out.push(...orm, ...cand.queryBuilderRefs, ...cand.collectionAdapterRefs);
  }
  return out;
}

/**
 * Spec 70 1b — the corpus `unresolved-query` reduction. The legacy `schema-code`
 * visitor emitted `checkUnresolvedQueries` for DB-calls `findTableReferences`
 * admitted via `dbCallVerdict` (i.e. `identifyHandle` said "DB handle") but whose
 * SQL argument was held in an unresolvable identifier. The collapse re-derives
 * that surface with no AST: for each raw `schema-usage-candidates` fact, re-derive
 * `dbProvenanced` (as `classifySchemaUsage` does), re-apply the file gate, then
 * re-admit every `unresolved` candidate via `identifyHandle` — dropping any that
 * are not DB handles — and emit the `unresolved-query` site record.
 *
 * @param candidates the raw `schema-usage-candidates` facts (one per TS-family file)
 * @param resolution the per-corpus resolution inputs (facts + dialect/project tail)
 * @returns the unresolved-query site records re-admitted via `identifyHandle`
 */
export function classifyUnresolvedQuerySites(
  candidates: readonly SchemaUsageCandidatesFact[],
  resolution: ReceiverResolution,
): UnresolvedQuerySite[] {
  const { withinFacts, provenance, activityFacts, sqlDialect, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig } = resolution;
  const extracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(resolution.goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const dbPackages = dbBindingScopes(seeds);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = makeHeritageResolver(projectRoot, declaredTypePackages) ?? undefined;

  const out: UnresolvedQuerySite[] = [];
  const proof: NonDbProof = { resolve: resolver, analyzedFunctions: analyzedFunctionsOf(withinFacts) };
  for (const cand of candidates) {
    const model = receiverModelFor(cand.format);
    const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = model.fold({
      file: cand.file, tsExtracts: extracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages,
    });
    if (!model.passesDbContext(cand.file, cand.hasSqlTag, { dbProvenanced, interfaceFields, activityByFile, dbPackages, declaredTypePackages, proof })) {
      continue;
    }

    const resolveImport = resolver ? (source: string) => resolver(source, cand.file) : undefined;
    const env = fileReceiverEnv(
      { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver },
    );
    for (const call of cand.dbCalls) {
      const positional = wrapperCallSql(call, env, cand.sourceCode);
      if (positional) {
        for (const u of positional.unresolved) out.push({ file: cand.file, identifier: u.identifier, location: u.location, ...(u.reason ? { reason: u.reason } : {}) });
        continue;
      }
      if (call.unresolved === null) continue;
      // The enclosing wrapper's own SQL parameter, learned from this very call:
      // a pass-through, checked where the wrapper is called.
      if (call.calleeType === 'member' && isLearnedSqlParameter(call.sqlParamOf, env.dbProvenanced)) continue;
      // Re-admit via `identifyHandle` — mirror the legacy `dbCallVerdict` gate so
      // a non-DB receiver (`page.$`, `$('.foo')`) never emits `unresolved-query`.
      // With no SQL text, `admitsDbCallSite` admits only a proven handle: an
      // identifier argument (`seeds.get(file)`) is not evidence of a DB call.
      const admitted = admitDbCall(call, env);
      if (!admitted) continue;
      out.push({
        file: cand.file,
        identifier: call.unresolved.identifier,
        location: call.unresolved.location,
        ...(call.unresolved.reason ? { reason: call.unresolved.reason } : {}),
      });
    }
  }
  return out;
}

/**
 * Spec 70 R2 — the corpus `unparseable` reduction. The legacy `schema-code`
 * visitor emitted `checkUnparseableSql` for every DB-call / tagged-template SQL
 * argument `findTableReferences` admitted but whose static text the named
 * dialect could not parse (e.g. SQLite `PRAGMA`/`VACUUM`/`ANALYZE`). The collapse
 * re-derives that surface with no AST: for each raw `schema-usage-candidates`
 * fact, re-derive `dbProvenanced` (as `classifySchemaUsage` does), re-apply the
 * file gate, then re-admit and re-parse every tagged template and DB-call
 * candidate — collecting `parseSqlTables().unparseable` (which
 * `classifySchemaUsage` discards) instead of its references. This is the
 * `unparseable` sibling of {@link classifyUnresolvedQuerySites} (the
 * `unresolved` half): the same re-derivation shape, a distinct output record.
 *
 * @param candidates the raw `schema-usage-candidates` facts (one per TS-family file)
 * @param resolution the per-corpus resolution inputs (facts + dialect/project tail)
 * @returns the unparseable-SQL records re-admitted via `identifyHandle`, each
 *   stamped with its `file` (the legacy visitor emitted `checkUnparseableSql`
 *   per-file, so the caller must be able to re-group by file)
 */
export function classifyUnparseableSql(
  candidates: readonly SchemaUsageCandidatesFact[],
  resolution: ReceiverResolution,
): Array<UnparseableSql & { file: string }> {
  const { withinFacts, provenance, activityFacts, sqlDialect, sqlDialectReason, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig } = resolution;
  const extracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(resolution.goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const dbPackages = dbBindingScopes(seeds);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = makeHeritageResolver(projectRoot, declaredTypePackages) ?? undefined;

  const out: Array<UnparseableSql & { file: string }> = [];
  const proof: NonDbProof = { resolve: resolver, analyzedFunctions: analyzedFunctionsOf(withinFacts) };
  for (const cand of candidates) {
    const model = receiverModelFor(cand.format);
    const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = model.fold({
      file: cand.file, tsExtracts: extracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages,
    });
    if (!model.passesDbContext(cand.file, cand.hasSqlTag, { dbProvenanced, interfaceFields, activityByFile, dbPackages, declaredTypePackages, proof })) {
      continue;
    }

    const sourceCode = cand.sourceCode;
    const resolveImport = resolver ? (source: string) => resolver(source, cand.file) : undefined;
    const env = fileReceiverEnv(
      { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver },
    );

    // (1) Tagged-template SQL — re-admit by the tag's package dialect, parse.
    for (const t of cand.tagged) {
      const siteDialect = dialectForEvidence(dbProvenanced.get(t.tagName));
      const dialect = siteDialect ?? sqlDialect ?? null;
      const parsed = parseSqlTables(t.templateText, t.location, sourceCode, undefined, dialect, sqlDialectReason ?? null);
      for (const u of parsed.unparseable) out.push({ ...u, file: cand.file });
    }

    // (2) DB-call patterns — re-admit via `identifyHandle`, then parse. An
    // unresolved candidate (`sqlText === null`) contributes no unparseable record
    // here; its `unresolved` record is re-derived by `classifyUnresolvedQuerySites`.
    for (const call of cand.dbCalls) {
      const parsed = admittedSqlTexts(call, env, sourceCode).map(({ text, dialect }) =>
        parseSqlTables(text, call.location, sourceCode, undefined, dialect, sqlDialectReason ?? null).unparseable,
      );
      for (const u of mergeTextReadings(parsed)) out.push({ ...u, file: cand.file });
    }
  }
  return out;
}

// ── `data-access-calls` + `loop-queries` reductions ──────────────────────────

/** The handle-verdict identity shared by both remaining receiver consumers —
 *  the corpus-side mirror of `handleVerdictForCall`'s `CallSite`, folded from the
 *  raw candidate's `handle*` fields. `format` is carried (loop candidates are
 *  TS-only; data-access candidates carry the raw producer's `format`). */
interface HandleIdentity {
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

/** The `handle*` identity fields shared by both receiver-consumer candidates.
 *  `dataAccessCallCandidate` and `LoopQueryRawCandidate` carry the same
 *  provenance-free handle identity; this structural type names the overlap so the
 *  two projections below stay one function, not two near-identical copies. */
type HandleIdentitySource = {
  readonly handleCalleeType: 'identifier' | 'member' | null;
  readonly handleName: string | null;
  readonly handleRoot: string | null;
  readonly handleReceiver: string | null;
  readonly handleMethod: string | null;
  readonly handleThisField: boolean;
  readonly handleThisHeritage: string | null;
  readonly handleSiteReceiver: string | null;
  readonly handleRootScope?: number;
  readonly handleResultOf?: GoCallOnResult | null;
};

/** Project a candidate's `handle*` fields into the corpus-side `HandleIdentity`.
 *  The two candidates differ only in `format` (data-access carries the raw
 *  producer's format; loop-query is TS-only) and which field is the handle SQL
 *  argument (`handleSqlArg` vs `sqlArg`) — everything else is the shared shape. */
function handleIdentity(source: HandleIdentitySource, format: 'typescript' | 'go', sqlArg: string | null): HandleIdentity {
  return {
    format,
    calleeType: source.handleCalleeType,
    name: source.handleName,
    root: source.handleRoot,
    receiver: source.handleReceiver,
    method: source.handleMethod,
    thisField: source.handleThisField,
    thisHeritage: source.handleThisHeritage,
    sqlArg,
    siteReceiver: source.handleSiteReceiver,
    scope: source.handleRootScope ?? 0,
    resultOf: source.handleResultOf ?? null,
  };
}

/** The identity of one data-access-call candidate (the `handle*` fields). */
function dataAccessIdentity(cand: DataAccessCallCandidate): HandleIdentity {
  return handleIdentity(cand, cand.format, cand.handleSqlArg);
}

/** The identity of one loop-query candidate (`sqlArg` is the handle
 *  SQL-argument source, `handleSiteReceiver` the site-dialect receiver). */
function loopQueryIdentity(cand: LoopQueryRawCandidate): HandleIdentity {
  return handleIdentity(cand, cand.format, cand.sqlArg);
}

/**
 * The corpus-side mirror of `handleVerdictForCall` — re-fold `identifyHandle`
 * over the re-derived `dbProvenanced` + rehydrated bindings (TS) or the Go
 * resolution env (Go). The raw producer already applied every structural gate
 * (callee shape, method/root gate, template → enclosing-call resolution), so the
 * identity is already narrowed to a query-shaped call; what remains is the
 * provenance-dependent gate the identifier arm alone carries (a bare name that is
 * neither provenanced nor type-annotated is rejected before `identifyHandle`) and
 * the verdict itself. Returns the tri-state verdict, or null when the shape is
 * not query-shaped.
 */
/** A stable string key for one candidate's handle identity, for the shared
 *  verdict cache. `sqlArg` and `siteReceiver` are part of the key because both
 *  feed `identifyHandle` (the SQL-argument parse and the site-dialect parse). */
function handleIdentityKey(id: HandleIdentity): string {
  return [
    id.format,
    id.calleeType ?? '',
    id.name ?? '',
    id.root ?? '',
    id.receiver ?? '',
    id.method ?? '',
    id.thisField ? '1' : '0',
    id.thisHeritage ?? '',
    id.sqlArg ?? '',
    id.siteReceiver ?? '',
    String(id.scope),
    id.resultOf ? `${id.resultOf.receiver}.${id.resultOf.method}()` : '',
  ].join('\u0000');
}

function reFoldHandleVerdict(
  id: HandleIdentity,
  env: FileReceiverEnv,
  file: string,
  verdictCache: Map<string, HandleVerdict | null> | undefined,
): HandleVerdict | null {
  const key = verdictCache ? `${file}\u0000${handleIdentityKey(id)}` : null;
  if (key !== null) {
    const hit = verdictCache!.get(key);
    if (hit !== undefined) return hit;
  }
  const result = foldHandleVerdict(id, env);
  if (key !== null) verdictCache!.set(key, result);
  return result;
}

/** A handle's verdict, from its format's receiver model. */
function foldHandleVerdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null {
  return receiverModelFor(id.format).verdict(id, env);
}

/** The package-scoped model's verdict: a member call on a root bound anywhere in
 *  the package, at the call's function scope. */
function packageScopedHandleVerdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null {
  const { goEnv, sqlDialect } = env;
  if (!goEnv || id.calleeType !== 'member' || !id.root || !id.method) return null;
  // Scope 0 is package level: no function's locals apply.
  const scoped = id.scope > 0 ? { ...goEnv, scope: id.scope } : goEnv;
  if (id.resultOf && goCallValue(id.resultOf.receiver, id.resultOf.method, scoped) === 'not-handle') return null;
  return identifyHandle(
    {
      format: 'go',
      root: id.root,
      receiver: id.receiver ?? id.root,
      method: id.method,
      sqlArgument: id.sqlArg,
      thisField: false,
    },
    {
      imports: new Map(),
      typeAnnotations: new Map(),
      bindings: new Map(),
      withinFileProvenance: new Map(),
      sqlDialect: sqlDialect ?? null,
      resolution: { dialect: 'go', env: scoped },
    },
  );
}

/** The file-scoped model's verdict: an identifier or member call whose root is
 *  provenanced or type-annotated in the file's own bindings. */
function fileScopedHandleVerdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null {
  const { dbProvenanced, bindings, bindingsByScope, sqlDialect, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField } = env;
  if (id.calleeType === 'identifier') {
    const name = id.name;
    if (!name) return null;
    const binding = bindings.get(name);
    const isProvenanced = dbProvenanced.has(name);
    const isTypeAnnotated =
      !!binding &&
      (binding.kind === 'variable' || binding.kind === 'field' || binding.kind === 'parameter') &&
      !!binding.typeText;
    if (!isProvenanced && !isTypeAnnotated) return null;
    const dialect = dialectForEvidence(dbProvenanced.get(name)) ?? sqlDialect ?? null;
    const resolutionEnv = { provenance: dbProvenanced, bindings, bindingsByScope, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField, adapter: undefined, sourceCode: '' } as unknown as RootResolutionEnv;
    return identifyHandle(
      {
        format: 'typescript',
        root: name,
        receiver: name,
        method: name,
        sqlArgument: id.sqlArg,
        thisField: false,
        scope: id.scope,
      },
      {
        imports: new Map(),
        typeAnnotations: new Map(),
        bindings: new Map(),
        withinFileProvenance: new Map(),
        sqlDialect: dialect,
        resolution: { dialect: 'ts', env: resolutionEnv },
      },
    );
  }

  if (id.calleeType === 'member') {
    if (!id.root || !id.method) return null;
    const dialect = resolveSiteDialectFromReceiver(id.siteReceiver, dbProvenanced) ?? sqlDialect ?? null;
    const resolutionEnv = { provenance: dbProvenanced, bindings, bindingsByScope, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField, adapter: undefined, sourceCode: '' } as unknown as RootResolutionEnv;
    return identifyHandle(
      {
        format: 'typescript',
        root: id.root,
        receiver: id.receiver ?? id.root,
        method: id.method,
        sqlArgument: id.sqlArg,
        thisField: id.thisField,
        thisHeritage: id.thisHeritage,
        scope: id.scope,
      },
      {
        imports: new Map(),
        typeAnnotations: new Map(),
        bindings: new Map(),
        withinFileProvenance: new Map(),
        sqlDialect: dialect,
        resolution: { dialect: 'ts', env: resolutionEnv },
      },
    );
  }

  return null;
}

/** The corpus-side mirror of `classifyCallType` (private in the analyzer): a
 *  non-decision label — `sql` for a raw SQL query, `orm` for a query-builder
 *  shape, `unknown` otherwise. No rule reads it. */
function classifyCallType(isSqlQuery: boolean, isOrmCall: boolean): string {
  if (isSqlQuery) return 'sql';
  if (isOrmCall) return 'orm';
  return 'unknown';
}

/** The corpus-side mirror of `nextSymbol` (private in the analyzer): the next
 *  stable per-file symbol key for a (function, method) pair. */
function nextSymbol(fnName: string, method: string, ordinals: Map<string, number>): string {
  const base = `${fnName}:${method}`;
  const ordinal = (ordinals.get(base) ?? 0) + 1;
  ordinals.set(base, ordinal);
  return ordinal > 1 ? `${base}:${ordinal}` : base;
}

/** What other files prove about a SQL site's unproven values: the Go
 *  package surfaces, and TypeScript's imported validators (null without a
 *  project root to resolve imports from). */
interface SiblingSurfaces {
  readonly go: ReadonlyMap<string, ScopeSurface>;
  readonly ts: TsGuardSurface | null;
}

/** Re-fold one candidate into a resolved query, mirroring `buildDatabaseCall`
 *  byte-identically over the pre-extracted provenance-free fields plus the
 *  already-re-folded handle verdict. */
function buildDataAccessCall(
  cand: DataAccessCallCandidate,
  verdict: HandleVerdict | null,
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>,
  sqlDialect: Dialect | null,
  learnedWrappers: ReadonlySet<string>,
  siblings: SiblingSurfaces,
): ResolvedQuery | null {
  const surfaceByFile = siblings.go;
  // A call_expression rediscovered via its template argument is dropped in favour
  // of the template (path 2).
  if (cand.skipCallForTemplateArg) return null;

  // Go: a name a sibling file declares reads as that package constant's text.
  const sqlArg = cand.sqlTemplate
    ? fillGoPackageNames(cand.sqlTemplate, surfaceByFile.get(cand.file)?.constantSql ?? new Map())
    : cand.sqlArg;
  // `resolveSiteDialect` reads the node's *own* callee — the `site*` identity —
  // distinct from the handle verdict's enclosing-call identity.
  const siteDialect =
    cand.siteCalleeType === 'identifier'
      ? cand.siteName
        ? dialectForEvidence(dbProvenanced.get(cand.siteName))
        : null
      : resolveSiteDialectFromReceiver(cand.siteReceiver, dbProvenanced);
  const dialect = siteDialect ?? sqlDialect ?? null;
  const parsed = sqlArg !== null ? parseSql(sqlArg, dialect ?? DEFAULT_SQL_DIALECT) : null;
  const sqlOk = parsed && parsed.ok ? parsed : null;

  // DDL statements (CREATE/ALTER/DROP/USE) are schema definition, not a
  // row-level data-access query: they carry no rows to filter and no tenant
  // predicate to check. A variable assignment holding a migration body
  // (`const up = \`CREATE TABLE …\``) must not surface as a data-access call —
  // schema is read separately by the `.sql` visitor and Durable Object DDL.
  if (sqlOk && isDdlStatementKind(sqlOk.kind)) return null;

  const isOrmCall = cand.isOrmCall;
  const isTaggedSqlCall = cand.isTaggedSqlCall;
  const handleAdmits = verdict !== null && verdict.kind !== 'not-handle';
  const isSqlPosition = handleAdmits || cand.isQueryBuilderShape;
  const isSqlQuery = sqlOk !== null || isSqlPosition || isTaggedSqlCall;

  if (!isSqlQuery && !isOrmCall) return null;

  const sqlAstNode = sqlOk ? sqlOk.ast : null;
  const builderVerb = sqlAstNode ? null : cand.builderVerb;

  const sqlTables = sqlAstNode ? extractTableNames(sqlAstNode) : [];
  const ormTables = isOrmCall ? cand.ormTables : [];
  const tables = [...new Set([...sqlTables, ...ormTables])];

  const facts = sqlAstNode ? whereFacts(sqlAstNode) : null;
  const hasFilter =
    (facts
      ? (facts.hasWhere && !facts.whereIsTautology) || facts.hasHaving || facts.hasLimit
      : false) ||
    (isOrmCall && cand.ormHasFilter);

  // Security: the file's evidence, corrected by what only the corpus knows — a
  // learned DB wrapper carrying bind params (arm 4), and unproven parts another
  // file settles (Go: names a sibling file proves value-free; TypeScript:
  // values an imported validator checks).
  const security = judgeQuerySecurity(cand.querySql, {
    boundByLearnedWrapper: !!cand.arm4CalleeName && learnedWrappers.has(cand.arm4CalleeName),
    settledElsewhere: (names) => settledBySiblingConstants(cand.file, names, surfaceByFile)
      || siblings.ts?.settles(cand.file, names) === true,
  });
  const injectionRisk = security.injectionRisk && verdict?.kind === 'handle';

  return {
    type: classifyCallType(isSqlQuery, isOrmCall),
    method: cand.method,
    file: cand.file,
    line: cand.line,
    column: cand.column,
    tables,
    queryText: cand.nodeText,
    hasOrganizationFilter: cand.hasOrganizationFilter,
    hasFilter,
    isWrite: sqlAstNode ? isWriteStatement(sqlAstNode) : builderVerb !== null,
    isMassWrite: sqlAstNode ? isMassWriteStatement(sqlAstNode) : builderVerb === 'update',
    isUpsert: sqlAstNode
      ? isUpsertStatement(sqlAstNode) || sqlOk?.conflictClauseTruncated === true
      : false,
    isRawInsert: sqlAstNode ? (sqlAstNode.type === 'insert' || sqlAstNode.type === 'replace') : false,
    insertColumns: sqlAstNode ? rawInsertColumnsFromAst(sqlAstNode) : null,
    insertTable: sqlAstNode ? insertTargetTable(sqlAstNode) : null,
    sqlWhereColumns: sqlAstNode ? [...whereColumnRefs(sqlAstNode)] : null,
    hasParameterizedQuery: security.parameterized,
    hasSqlInjectionRisk: injectionRisk,
    sqlEscaped: security.escaped,
    enclosingFunction: cand.enclosingFunction,
    resolvedWhere: cand.resolvedWhere ?? undefined,
    handleVerdict: verdict ?? undefined,
  };
}

/**
 * The corpus `data-access-calls` producer: re-derive each file's `dbProvenanced`
 * (TS via `classifyBuildProvenance`; Go via the fixed-point seed) from the raw
 * `data-access-calls-candidates` fact + the provenance fixed point, then re-fold
 * the legacy `extractDatabaseCalls` pipeline — discovery filter (`isDbCallCandidate`)
 * → line dedup (template preferred, else first in pre-order) → `buildDatabaseCall`
 * — with no AST. The dedup runs on the *discovered* set, not the built set, so a
 * discovered-but-rejected node still shadows an admitted node on the same line
 * exactly as the legacy pass did.
 *
 * @param candidates the raw `data-access-calls-candidates` facts (one per file)
 * @param resolution the per-corpus resolution inputs (facts + dialect/project tail)
 * @returns the resolved DB calls, deduped and rebuilt with no AST
 */
export function classifyDataAccessCalls(
  candidates: readonly DataAccessCallCandidate[],
  resolution: ReceiverResolution,
): ResolvedQuery[] {
  const { withinFacts, provenance, activityFacts, sqlDialect, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig, verdictCache } = resolution;
  const tsExtracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(resolution.goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const surfaceByFile = scopeSurfaceByFile(resolution.goPackageFacts ?? []);
  const tsGuards = projectRoot ? tsGuardSurface(resolution.exportFacts ?? [], projectRoot, resolution.scoped) : null;
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = makeHeritageResolver(projectRoot, declaredTypePackages) ?? undefined;

  // Group candidates by file, preserving the raw fact's (input-file) order.
  const byFile = new Map<string, DataAccessCallCandidate[]>();
  for (const cand of candidates) {
    let list = byFile.get(cand.file);
    if (!list) {
      list = [];
      byFile.set(cand.file, list);
    }
    list.push(cand);
  }

  const out: ResolvedQuery[] = [];
  for (const [file, fileCands] of byFile) {
    const model = receiverModelFor(fileCands[0].format);
    const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = model.fold({
      file, tsExtracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages: resolution.declaredTypePackages,
    });

    const learnedWrappers = new Set(
      [...dbProvenanced.values()].filter((ev) => ev.reason === 'wrapper').map((ev) => ev.identifier),
    );

    const resolveImport = resolver ? (source: string) => resolver(source, file) : undefined;
    const env = fileReceiverEnv(
      { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver },
    );

    // 1. Discovery filter — `isDbCallCandidate`, re-folding the handle verdict.
    const discovered: { cand: DataAccessCallCandidate; verdict: HandleVerdict | null }[] = [];
    for (const cand of fileCands) {
      const verdict = reFoldHandleVerdict(dataAccessIdentity(cand), env, file, verdictCache);
      const handleAdmits = verdict !== null && verdict.kind !== 'not-handle';
      const isCandidate =
        handleAdmits || cand.isQueryBuilderShape || cand.isTaggedSqlCall || cand.isVariableAssignmentSql;
      if (isCandidate) discovered.push({ cand, verdict });
    }

    // 2. Line dedup — `dedupeCandidateNodes` (template preferred, else first).
    const byLine = new Map<number, { cand: DataAccessCallCandidate; verdict: HandleVerdict | null }[]>();
    for (const d of discovered) {
      const line = d.cand.line;
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line)!.push(d);
    }
    const unique: { cand: DataAccessCallCandidate; verdict: HandleVerdict | null }[] = [];
    for (const items of byLine.values()) {
      if (items.length === 1) {
        unique.push(items[0]);
      } else {
        unique.push(items.find((it) => it.cand.isTemplateLiteral) ?? items[0]);
      }
    }

    // 3. Build — `buildDatabaseCall` over the deduped set.
    for (const { cand, verdict } of unique) {
      const built = buildDataAccessCall(cand, verdict, dbProvenanced, sqlDialect, learnedWrappers, { go: surfaceByFile, ts: tsGuards });
      if (built) out.push(built);
    }
  }
  return out;
}

/**
 * The corpus `loop-queries` producer: re-derive each file's `dbProvenanced` (TS
 * via `classifyBuildProvenance`), re-fold the strict-handle filter
 * (`isDbCallNode`'s `identifyHandle`), dedup by loop byte-offset (one finding per
 * loop, first wins), and assign the stable symbol. The provenance-free
 * discriminators already ran in the raw producer; only the three
 * provenance-dependent steps remain.
 *
 * @param candidates the raw `loop-query-candidates` facts (one per file)
 * @param resolution the per-corpus resolution inputs (facts + dialect/project tail)
 * @returns the resolved loop-query facts (deduped, stable symbols assigned)
 */
export function classifyLoopQueries(
  candidates: readonly LoopQueryRawCandidate[],
  resolution: ReceiverResolution,
): LoopQueryFact[] {
  const { withinFacts, provenance, activityFacts, sqlDialect, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig, verdictCache } = resolution;
  const tsExtracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(resolution.goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = makeHeritageResolver(projectRoot, declaredTypePackages) ?? undefined;

  const byFile = new Map<string, LoopQueryRawCandidate[]>();
  for (const cand of candidates) {
    let list = byFile.get(cand.file);
    if (!list) {
      list = [];
      byFile.set(cand.file, list);
    }
    list.push(cand);
  }

  const out: LoopQueryFact[] = [];
  for (const [file, fileCands] of byFile) {
    const model = receiverModelFor(fileCands[0].format);
    const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = model.fold({
      file, tsExtracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages: resolution.declaredTypePackages,
    });

    const reported = new Set<string>();
    const loopOrdinals = new Map<string, number>();
    const resolveImport = resolver ? (source: string) => resolver(source, file) : undefined;
    const env = fileReceiverEnv(
      { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver },
    );
    for (const cand of fileCands) {
      const verdict = reFoldHandleVerdict(loopQueryIdentity(cand), env, file, verdictCache);
      if (!verdict || verdict.kind !== 'handle') continue;
      // Pagination: a batch statement advanced by its loop (see repeatsPerItem).
      const dialect = resolveSiteDialectFromReceiver(cand.handleSiteReceiver, dbProvenanced) ?? sqlDialect ?? DEFAULT_SQL_DIALECT;
      if (!repeatsPerItem(cand.loops, statementIsABatch(cand.sqlArg, dialect))) continue;

      const dedupKey = String(cand.loopStartOffset);
      if (reported.has(dedupKey)) continue;
      reported.add(dedupKey);

      const symbol = nextSymbol(cand.enclosingFunction, 'loop-query', loopOrdinals);
      out.push({
        file: cand.file,
        line: cand.line,
        column: cand.column,
        symbol,
        loopLine: cand.loopLine,
        depth: cand.depth,
      });
    }
  }
  return out;
}

// ── `unproven-query-receivers` reduction (Spec 70 2c) ────────────────────────

/**
 * The corpus `unproven-query-receivers` reduction (Spec 70 2c) — the fifth
 * receiver consumer, re-derived from the raw `data-access-calls-candidates` fact
 * + the provenance fixed point with no AST. It re-folds `identifyHandle` per
 * member candidate and emits an `UnprovenQueryReceiver` when the verdict is
 * `unproven` and the call is query-shaped — mirroring the pre-pass's candidacy
 * filter (language-independent string-arg, the SQL literal as admission proof)
 * and its `root === null` skip (re-folded
 * via `reFoldHandleVerdict`'s null on a missing root). This is the source for the
 * `cannot-fire` coverage diagnostic, re-homed from `collectCannotFireDiagnostics`
 * (which read the pre-pass's `unprovenQueryReceivers`).
 *
 * @param candidates the raw `data-access-calls-candidates` facts (one per file)
 * @param resolution the per-corpus resolution inputs (facts + dialect/project tail)
 * @returns the unproven query-receiver records, deduped and rebuilt
 */
export function classifyUnprovenQueryReceivers(
  candidates: readonly DataAccessCallCandidate[],
  resolution: ReceiverResolution,
): UnprovenQueryReceiver[] {
  const { withinFacts, provenance, activityFacts, sqlDialect, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig, verdictCache } = resolution;
  const tsExtracts = rehydrateWithinTsExtracts(withinFacts);
  const goExtracts = rehydrateWithinGoExtracts(withinFacts);
  const goPackages = goPackageBindingsByDir(resolution.goPackageFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = makeHeritageResolver(projectRoot, declaredTypePackages) ?? undefined;

  const byFile = new Map<string, DataAccessCallCandidate[]>();
  for (const cand of candidates) {
    let list = byFile.get(cand.file);
    if (!list) {
      list = [];
      byFile.set(cand.file, list);
    }
    list.push(cand);
  }

  const out: UnprovenQueryReceiver[] = [];
  for (const [file, fileCands] of byFile) {
    const model = receiverModelFor(fileCands[0].format);
    const { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields } = model.fold({
      file, tsExtracts, goExtracts, goPackages, seeds, activityByFile, sqlDialect, declaredTypePackages: resolution.declaredTypePackages,
    });

    // Re-fold each member candidate to its unproven verdict, then line-dedup —
    // mirroring `classifyDataAccessCalls`'s step 2 (template preferred, else
    // first). The broadened discovery matches both the `call_expression` node and
    // its `template_string` child, so without the dedup one query-shaped site
    // emits two identical cannot-fire diagnostics and doubles the coverage count.
    const resolveImport = resolver ? (source: string) => resolver(source, file) : undefined;
    const env = fileReceiverEnv(
      { dbProvenanced, bindings, bindingsByScope, goEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver },
    );
    const admitted: { cand: DataAccessCallCandidate; verdict: Extract<HandleVerdict, { kind: 'unproven' }> }[] = [];
    for (const cand of fileCands) {
      const id = dataAccessIdentity(cand);
      // Candidacy filter only — mirror the pre-pass's member-callee gate (an
      // identifier callee is not a query-shaped *call site*). A member call is
      // *nominated* when it carries a static SQL argument (the sql-argument
      // evidence source, `handleSqlArg`) or is genuinely query-shaped (the real
      // `isQueryBuilderShape` test, carried on the candidate) — nomination is not
      // admission. `reFoldHandleVerdict` → `identifyHandle` re-folds the
      // discriminant over the re-derived provenance, so a null-arg `not-handle`
      // root resolves to `not-handle` below.
      if (id.calleeType !== 'member') continue;
      // SQL built by interpolation whose literal pieces read as SQL
      // (`isSqlEvidence` over `… id = ?`) is evidence on its own, like a static
      // SQL argument; a keyword inside prose (`Created ${path}`) is not.
      const interpolatedSql = cand.interpolatedSqlText !== null
        && isSqlEvidence(cand.interpolatedSqlText, sqlDialect ?? DEFAULT_SQL_DIALECT);
      if (cand.handleSqlArg === null && !cand.isQueryBuilderShape && !interpolatedSql) continue;
      const verdict = reFoldHandleVerdict(id, env, file, verdictCache);
      if (!verdict || verdict.kind !== 'unproven') continue;
      // Fix 1 — admission requires evidence; the evidence test is on the SITE,
      // not the receiver root. A candidate is a data-access site when it carries
      // a SQL argument (the sql-argument source, `handleSqlArg`) OR its receiver
      // is reached by declaration-resolution (a bare-package import). A SQL
      // argument qualifies the site on its own — whatever the receiver resolves
      // to, the site reports `unproven` (cannot-fire), never a silent clean.
      // A string argument is a SQL argument only when it is SQL evidence
      // (`isSqlEvidence`: it parses, or fails but leads with a statement keyword).
      // `headers.get("set-cookie")` / `ctx.scoped("x")` carry a string, not SQL,
      // so they are decided on receiver evidence alone, like a null argument.
      // Only a candidate with *neither* source — no SQL argument, and a receiver
      // root that does not reach a package (a local opaque type, an un-annotated
      // parameter/factory-return/field, or a relative in-repo re-export) — is
      // dropped as not-a-site.
      if (!interpolatedSql && (cand.handleSqlArg === null || !isSqlEvidence(cand.handleSqlArg, sqlDialect ?? DEFAULT_SQL_DIALECT))) {
        const rootBinding = id.root === null
          ? undefined
          : ((id.scope !== undefined ? bindingsByScope.get(id.root)?.get(id.scope) : undefined) ?? bindings.get(id.root));
        if (
          !rootBinding ||
          rootBinding.kind !== 'import' ||
          barePackageName(rootBinding.source ?? '') === null
        ) {
          continue;
        }
      }
      admitted.push({ cand, verdict });
    }

    const byLine = new Map<number, { cand: DataAccessCallCandidate; verdict: Extract<HandleVerdict, { kind: 'unproven' }> }[]>();
    for (const a of admitted) {
      const line = a.cand.line;
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line)!.push(a);
    }
    const unique: { cand: DataAccessCallCandidate; verdict: Extract<HandleVerdict, { kind: 'unproven' }> }[] = [];
    for (const items of byLine.values()) {
      unique.push(items.length === 1 ? items[0] : (items.find((it) => it.cand.isTemplateLiteral) ?? items[0]));
    }

    for (const { cand, verdict } of unique) {
      const id = dataAccessIdentity(cand);
      const receiver = id.receiver ?? id.root ?? '(unknown)';
      const root = id.root ?? receiver;
      const method = id.method ?? '';
      const reason = describeUnprovenReceiver(
        receiver,
        method,
        root,
        verdict.reason,
        cand.isQueryBuilderShape,
        model.language,
      );
      out.push({ file, line: cand.line, receiver, root, method, reason });
    }
  }
  return out;
}
