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

import path from 'node:path';
import { DEFAULT_SCHEMA_CONFIG } from '../analyzers/universal/schema/config.js';
import { supportForFile, receiverModelFor, importedGuardSurface, resolvesReceiversByPackage, type LanguageSupport } from './languageSupport.js';
import { judgeQuerySecurity } from '../core/querySecurity.js';
import { repeatsPerItem, statementIsABatch } from '../languages/dataAccess/loopRepetition.js';
import type { GuardSurface, ImportAliases } from '../languages/languageSupportTypes.js';
import type { LoopQueryFact, ReceiverProvenanceFact, ResolvedQuery, UnresolvedQuerySite } from './types.js';
import type { DataAccessCallCandidate, LoopQueryRawCandidate, GoCallOnResult } from '../facts/dataAccess.js';
import type { DbCallCandidate, FunctionSpanFact, SchemaUsageCandidatesFact, SchemaUsageFact, SqlArgReading, SqlTemplatePart, StringFragmentFact, TableReference } from '../facts/schema.js';
import type { ExportSymbolFact } from '../facts/imports.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { QuerySiteCandidatesFact, QuerySiteFact, QuerySiteHandle, Dialect, WarehouseDialect } from '../facts/sql.js';
import type { ReceiverActivityFact, WithinFileProvenanceFact } from '../facts/provenance.js';
import type { ProvenanceEvidence, R3Site } from '../languages/provenance/provenance.js';
import { barePackageName, type Binding, type RootResolutionEnv, type SpecifierResolution, type HeritageFieldResolver } from '../core/provenance/rootClassification.js';
import type { FileScopedProvenanceExtract } from '../core/provenance/fileScopedProvenance.js';
import { evidenceFromFact, fileScopedProjection, fileScopedExtract, packageScopedExtract, groupPackageBindingsByScope } from './receiverProvenance.js';
import { scopeSurfaceByFile, settledBySiblingConstants, type ScopeSurface } from '../core/scopeSurface.js';
import { identifyHandle, admitsDbCallSite, type HandleVerdict, type PackageScopedProvenanceExtract } from '../languages/provenance/handleIdentification.js';
import { parseSqlTables, sqlAtPositions, querySqlTexts, isLearnedSqlParameter, mergeTextReadings, type UnparseableSql } from '../analyzers/universal/schema/codeAnalysis.js';
import type { UnresolvedQuery } from '../languages/readers/tableReferences.js';
import { SQL_READER } from '../languages/index.js';
import { describeUnprovenReceiver, inRepoFileSet, type UnprovenQueryReceiver } from '../languages/receiverResolution.js';
import { SpecifierResolver, FileReceiverEnv, rehydrateReceiverActivity, NonDbProof, HandleIdentity, dialectForEvidence, resolveSiteDialectFromReceiver, classifyCallType, nextSymbol, ReceiverModel, classifyBuildProvenance, FoldResult } from '../languages/provenance/receiverModel.js';

/** The SQL questions this module asks, from the shared SQL reader. */
const { parseSql, isSqlEvidence, DEFAULT_SQL_DIALECT, extractTableNames, maxJoinedTables, selectedColumns, whereFacts, isWriteStatement, isMassWriteStatement, isUpsertStatement, whereColumnRefs, whereKeyPlaceholders, whereBindsCallerValue, insertTargetTable, isDdlStatementKind, rawInsertColumnsFromAst } = SQL_READER;

/** Paths always in database context, whatever their content. */
const FILE_GATE_GLOBS: readonly string[] = DEFAULT_SCHEMA_CONFIG.fileGateGlobs ?? ['**/*.sql', '**/migrations/**'];

// ── Specifier resolution (Spec 70 B1) ────────────────────────────────────────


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
  packageBindingFacts: readonly GoPackageBindingFact[];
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
  /** The warehouse dialect the project declares a driver for: a statement the
   *  main grammar rejects is retried under it (see `parseSqlTables`). */
  sqlWarehouse?: WarehouseDialect | null;
  declaredTypePackages?: ReadonlySet<string>;
  /** Spec 70 criterion 9 (Item 4) — the corpus-wide ambient interface-field map:
   *  global-script `interface` declarations (e.g. `worker-configuration.d.ts`
   *  generated by `wrangler types`) gathered once and merged under each file's
   *  local `interfaceFields`. Without it, a handler typed `env: Env` where `Env`
   *  is declared in a sibling global script can never resolve its `env.DB` member
   *  to `handle`, because `interfaceFields` is per-file only. */
  ambientInterfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  projectRoot?: string;
  tsconfig?: ImportAliases;
  /** True for a scoped (changed/files/git) run (`PhaseInfra.scoped`): relative
   *  and alias specifiers resolve against the repository on disk, not just the
   *  parsed scope, so an import of an in-repo file outside the diff is not
   *  described as naming "no module in this tree". */
  scoped?: boolean;
  verdictCache?: Map<string, HandleVerdict | null>;
}


/** The provenance half of a per-file receiver environment — what
 *  the receiver model's `fold` returns and the three TS-only consumers re-derive
 *  inline from `classifyBuildProvenance` + `rehydrateReceiverActivity`. */
type FileReceiverFold = FoldResult;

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

/**
 * The one candidate a line keeps when several sit on it. A line holds two
 * readings of one query (a tagged call and its template), a builder chain whose
 * every link is a call (`db.select().from(t).where(sql`…`)`), or a query passed
 * in another call's arguments (`schedule(async () => pool.query(…))`). The
 * query is the call made on a database handle: a template first, then the first
 * call on a proven handle (in pre-order, a chain's outermost link, never the
 * `schedule(…)` around it nor a `sql` fragment inside it), then the first.
 *
 * @param items - The line's candidates, in pre-order.
 * @returns The candidate the line is judged by.
 */
function lineRepresentative<T extends { cand: DataAccessCallCandidate; verdict: HandleVerdict | null }>(items: readonly T[]): T {
  if (items.length === 1) return items[0];
  return items.find((it) => it.cand.isTemplateLiteral)
    ?? items.find((it) => it.verdict?.kind === 'handle')
    ?? items[0];
}

/** Assemble a `FileReceiverEnv` from the per-file fold and the resolution tail.
 *  Single constructor — the five consumers previously each built a near-identical
 *  nine-field literal, which `dry/similar-expression` flagged as the same object
 *  built five times. */
function fileReceiverEnv(fold: FileReceiverFold, tail: ResolutionTail): FileReceiverEnv {
  const { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields } = fold;
  const { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField } = tail;
  const mergedFields = mergeInterfaceFields(interfaceFields, ambientInterfaceFields);
  return { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields: mergedFields, sqlDialect, declaredTypePackages, resolveImport, resolveHeritageField };
}

/**
 * The run's heritage-field resolvers, one per language support and built on
 * first use: a file's class fields inherited from outside the repository are
 * read by its own language's reader (TypeScript reads `.d.ts` declarations).
 * @param projectRoot - The project root, when known.
 * @param declaredTypePackages - The project's declared packages.
 * @returns The resolver for a file, or undefined when its language has none.
 */
function heritageResolverFor(
  projectRoot: string | undefined,
  declaredTypePackages: ReadonlySet<string> | undefined,
): (file: string) => HeritageFieldResolver | undefined {
  const built = new Map<LanguageSupport, HeritageFieldResolver | undefined>();
  return (file) => {
    const support = supportForFile(file);
    if (!built.has(support)) built.set(support, support.heritageFields?.(projectRoot, declaredTypePackages) ?? undefined);
    return built.get(support);
  };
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
  tsconfig: ImportAliases | undefined,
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
    const resolve = supportForFile(importerPath).resolveImport;
    const resolved = resolve ? resolve(source, importerPath, filesByPath, projectRoot, tsconfig) : null;
    cache.set(key, resolved);
    return resolved;
  };
}

// ── Rehydrators — fact → the corpus-side classify input, no translation ──────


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
export function rehydrateFileScopedExtracts(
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
export function rehydratePackageScopedExtracts(
  withinFacts: readonly WithinFileProvenanceFact[],
): Map<string, PackageScopedProvenanceExtract> {
  const byFile = new Map<string, PackageScopedProvenanceExtract>();
  for (const fact of withinFacts) {
    const extract = packageScopedExtract(fact);
    if (extract) byFile.set(fact.file, extract);
  }
  return byFile;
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




/** The analyzed TS-family files and the functions each declares. */
function analyzedFunctionsOf(withinFacts: readonly WithinFileProvenanceFact[]): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const fact of withinFacts) {
    const fileScoped = fileScopedProjection(fact);
    if (fileScoped) out.set(fact.file, new Set(fileScoped.localFunctions));
  }
  return out;
}







// ── The gate mirror ──────────────────────────────────────────────────────────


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
  const { withinFacts, provenance, activityFacts, packageBindingFacts, sqlDialect, declaredTypePackages, projectRoot, tsconfig } = resolution;
  const fileScopedExtracts = rehydrateFileScopedExtracts(withinFacts);
  const packageScopedExtracts = rehydratePackageScopedExtracts(withinFacts);
  const packageBindingsByScope = groupPackageBindingsByScope(packageBindingFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const dbPackages = dbBindingScopes(seeds);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));

  const out: QuerySiteFact[] = [];
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const proof: NonDbProof = { resolve: resolver, analyzedFunctions: analyzedFunctionsOf(withinFacts) };
  const heritageResolver = heritageResolverFor(projectRoot, declaredTypePackages);
  for (const cand of candidates) {
    const model = receiverModelFor(cand.format);
    const folded = model.fold({
      file: cand.file, fileScopedExtracts, packageScopedExtracts, packageBindingsByScope, seeds, activityByFile, sqlDialect, declaredTypePackages,
    });
    const { dbProvenanced, interfaceFields } = folded;
    if (!model.passesDbContext(cand.file, cand.hasSqlTag, { dbProvenanced, interfaceFields, activityByFile, dbPackages, declaredTypePackages, proof, fileGateGlobs: FILE_GATE_GLOBS })) continue;
    // A SQL string counts as a round trip only when something can send it: a
    // string passed to no call or to a plain helper (null) is text, and so is
    // one passed to a method whose receiver is proven no database handle. A
    // bare call's verdict says only that the name is a function, not a handle
    // object, which every wrapper is; the plain-helper proof judges it.
    const resolveImport = resolver ? (source: string) => resolver(source, cand.file) : undefined;
    const env = fileReceiverEnv(
      { language: folded.language, catalog: folded.catalog, dbProvenanced, bindings: folded.bindings, bindingsByScope: folded.bindingsByScope, packageEnv: folded.packageEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields: resolution.ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver(cand.file) },
    );
    for (const site of cand.sites) {
      if (site.handle === undefined) {
        out.push(site);
        continue;
      }
      if (site.handle === null) continue;
      if (site.handle.calleeType === 'member' && reFoldHandleVerdict(querySiteIdentity(site.handle), env, cand.file, resolution.verdictCache)?.kind === 'not-handle') continue;
      const { handle: _handle, ...kept } = site;
      out.push(kept);
    }
  }
  return out;
}

/** The corpus-side identity of the call that sends a TypeScript query site. */
function querySiteIdentity(handle: QuerySiteHandle): HandleIdentity {
  return { format: 'typescript', ...handle, resultOf: null };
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
      ...(ref.quoted ? { quoted: true } : {}),
      ...(ref.handedHandle ? { handedHandle: true } : {}),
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
    ...(ref.quoted ? { quoted: true } : {}),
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
  // A method call reaching a learned method wrapper is a database call.
  if (call.calleeType === 'member' && call.wrapperKey && dbProvenanced.get(call.wrapperKey)?.sqlParams?.length) {
    return { dialect: dialectForEvidence(dbProvenanced.get(call.wrapperKey)) ?? sqlDialect ?? null };
  }
  // A call in a package-scoped language resolves through its package's
  // bindings, exactly as a data-access-calls candidate does.
  if (env.packageEnv) {
    // A bare call is a database call when it reaches a wrapper the run's own
    // admitted calls taught (see learnedWrapperPositions).
    if (call.calleeType !== 'member') return dbProvenanced.get(call.name)?.sqlParams?.length ? { dialect: sqlDialect ?? null } : null;
    const verdict = foldHandleVerdict({
      format: env.language, calleeType: 'member', name: null, root: call.root, receiver: call.receiver,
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

  const resolutionEnv: RootResolutionEnv = { catalog: env.catalog, provenance: dbProvenanced, bindings, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField };
  const facts = {
    imports: new Map(),
    typeAnnotations: new Map(),
    bindings: new Map(),
    withinFileProvenance: new Map(),
    sqlDialect: dialect,
    resolution: { dialect: 'file-scoped' as const, env: resolutionEnv },
  };

  if (call.calleeType === 'identifier') {
    const binding = bindings.get(call.name);
    const isProvenanced = dbProvenanced.has(call.name);
    const isTypeAnnotated = !!binding && !!binding.typeText;
    // A named import from a manifest DB package is a DB *signal* even when the
    // name isn't a handle — admit it so `identifyHandle` proves `not-handle`
    // rather than dropping the site for want of evidence (Spec 70).
    const isDbPackageImport =
      !!binding && binding.kind === 'import' && env.catalog.handleTypesFor(binding.source ?? '') !== undefined;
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
  const key = call.calleeType === 'identifier' ? call.name : call.wrapperKey;
  if (key === undefined) return null;
  const positions = env.dbProvenanced.get(key)?.sqlParams;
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
 * An unresolved DB call's partial texts (`UnresolvedQuery.partialTexts`) that
 * the call's own admission accepts, for their table references alone.
 *
 * @param call The DB-call candidate.
 * @param env The file's receiver environment.
 * @returns Each admitted partial text with its dialect; empty when none.
 */
function admittedPartialTexts(call: DbCallCandidate, env: FileReceiverEnv): { text: string; dialect: Dialect | null }[] {
  const texts: { text: string; dialect: Dialect | null }[] = [];
  for (const text of call.unresolved?.partialTexts ?? []) {
    const admitted = admitDbCall(call, env, text);
    if (admitted) texts.push({ text, dialect: admitted.dialect });
  }
  return texts;
}

/** A schema-usage candidate with its receiver environment, or null when its
 *  file is not in database context. */
interface SchemaUsageFile {
  readonly cand: SchemaUsageCandidatesFact;
  readonly env: FileReceiverEnv | null;
}

/**
 * Every candidate's receiver environment, with the wrapper positions the run's
 * own admitted calls teach merged into its provenance (see
 * {@link learnedWrapperPositions}): the one setup the schema-usage,
 * unresolved-query and unparseable reductions share.
 *
 * @param candidates The raw schema-usage candidates.
 * @param resolution The run's receiver-resolution inputs.
 * @returns One entry per candidate, in order.
 */
function schemaUsageFiles(candidates: readonly SchemaUsageCandidatesFact[], resolution: ReceiverResolution): SchemaUsageFile[] {
  const { withinFacts, provenance, activityFacts, sqlDialect, declaredTypePackages, ambientInterfaceFields, projectRoot, tsconfig } = resolution;
  const extracts = rehydrateFileScopedExtracts(withinFacts);
  const packageScopedExtracts = rehydratePackageScopedExtracts(withinFacts);
  const packageBindingsByScope = groupPackageBindingsByScope(resolution.packageBindingFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const dbPackages = dbBindingScopes(seeds);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = heritageResolverFor(projectRoot, declaredTypePackages);
  const proof: NonDbProof = { resolve: resolver, analyzedFunctions: analyzedFunctionsOf(withinFacts) };
  const files = withPackageConstants(candidates).map((cand): SchemaUsageFile => {
    const model = receiverModelFor(cand.format);
    const { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields } = model.fold({
      file: cand.file, fileScopedExtracts: extracts, packageScopedExtracts, packageBindingsByScope, seeds, activityByFile, sqlDialect, declaredTypePackages,
    });
    if (!model.passesDbContext(cand.file, cand.hasSqlTag, { dbProvenanced, interfaceFields, activityByFile, dbPackages, declaredTypePackages, proof, fileGateGlobs: FILE_GATE_GLOBS })) {
      return { cand, env: null };
    }
    const resolveImport = resolver ? (source: string) => resolver(source, cand.file) : undefined;
    const env = fileReceiverEnv(
      { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver(cand.file) },
    );
    return { cand, env };
  });
  const learned = learnedWrapperPositions(files);
  return files.map((f) => (f.env ? { cand: f.cand, env: withLearnedWrappers(f.env, learned.get(nameScope(f.cand))) } : f));
}

/**
 * Each candidate with its statement templates filled from its name scope's
 * package constants: a call whose every hole names a constant of the package
 * reads as that statement, exactly as if the constant were in its own file. A
 * name two files of the scope set to different values fills nothing.
 *
 * @param candidates The raw schema-usage candidates.
 * @returns The candidates, each call with a filled template read as its SQL.
 */
function withPackageConstants(candidates: readonly SchemaUsageCandidatesFact[]): SchemaUsageCandidatesFact[] {
  const byScope = new Map<string, Map<string, string | null>>();
  for (const cand of candidates) {
    if (!cand.packageConstants) continue;
    const scope = byScope.get(nameScope(cand)) ?? new Map<string, string | null>();
    byScope.set(nameScope(cand), scope);
    for (const [name, value] of Object.entries(cand.packageConstants)) {
      scope.set(name, scope.has(name) && scope.get(name) !== value ? null : value);
    }
  }
  if (byScope.size === 0) return [...candidates];
  return candidates.map((cand) => {
    const constants = byScope.get(nameScope(cand));
    if (!constants) return cand;
    let changed = false;
    const dbCalls = cand.dbCalls.map((call) => {
      const filled = fillCall(call, constants);
      if (filled !== call) changed = true;
      return filled;
    });
    return changed ? { ...cand, dbCalls } : cand;
  });
}

/** A template's statement with every hole filled, recording each value used
 *  in `used`; null when a hole names no single known constant. */
function fillTemplate(template: readonly SqlTemplatePart[], constants: ReadonlyMap<string, string | null>, used: Set<string>): string | null {
  let text = '';
  const values: string[] = [];
  for (const part of template) {
    if (typeof part === 'string') { text += part; continue; }
    const value = constants.get(part.n);
    if (value === undefined || value === null) return null;
    text += value;
    values.push(value);
  }
  for (const v of values) if (v) used.add(v);
  return text;
}

/** The call with its own template and its arguments' templates filled. */
function fillCall(call: DbCallCandidate, constants: ReadonlyMap<string, string | null>): DbCallCandidate {
  const used = new Set<string>();
  let out = call;
  const own = call.unresolved?.template ? fillTemplate(call.unresolved.template, constants, used) : null;
  if (own !== null) out = { ...out, sqlText: own, unresolved: null };
  if (call.args?.some((a) => a?.k === 'expr' && a.tpl)) {
    const args = call.args.map((a): SqlArgReading | null => {
      if (a?.k !== 'expr' || !a.tpl) return a;
      const text = fillTemplate(a.tpl, constants, used);
      return text === null ? a : { k: 'sql', t: text };
    });
    out = { ...out, args } as DbCallCandidate;
  }
  return used.size > 0 ? ({ ...out, foreignTexts: [...used] } as DbCallCandidate) : out;
}

/** The scope a bare call's name resolves in: the package for a language whose
 *  calls reach any file of it, else the file. */
function nameScope(cand: SchemaUsageCandidatesFact): string {
  return resolvesReceiversByPackage(cand.format) ? path.dirname(cand.file) : cand.file;
}

/**
 * The SQL parameter positions each function's own admitted database calls
 * send (`func run(db *sql.DB, q string) { db.Exec(q) }` → run, position 1),
 * by name scope: a function whose body passes its parameter to a proven
 * handle as SQL is a wrapper at that position, whatever its language's
 * provenance learned.
 *
 * @param files The candidates with their receiver environments.
 * @returns Name scope → function name → positions.
 */
function learnedWrapperPositions(files: readonly SchemaUsageFile[]): Map<string, Map<string, Set<number>>> {
  const learned = new Map<string, Map<string, Set<number>>>();
  for (const { cand, env } of files) {
    if (!env) continue;
    for (const call of cand.dbCalls) {
      if (call.calleeType !== 'member' || !call.sqlParamOf || call.unresolved === null || !admitDbCall(call, env)) continue;
      const scope = learned.get(nameScope(cand)) ?? new Map<string, Set<number>>();
      learned.set(nameScope(cand), scope);
      const positions = scope.get(call.sqlParamOf.fn) ?? new Set<number>();
      scope.set(call.sqlParamOf.fn, positions.add(call.sqlParamOf.index));
    }
  }
  // A wrapper no call of its scope can be read through keeps its own record:
  // withholding it would leave the SQL its callers pass checked nowhere.
  const reached = reachedWrapperKeys(files);
  for (const [scopeName, scope] of learned) {
    for (const fn of [...scope.keys()]) if (!reached.get(scopeName)?.has(fn)) scope.delete(fn);
  }
  return learned;
}

/**
 * Per name scope, every name a call there could be read through at learned
 * positions: a bare call's name, and a method call's receiver-typed key, each
 * carrying its argument readings.
 *
 * @param files Every candidate with its environment.
 * @returns Name scope → reachable names.
 */
function reachedWrapperKeys(files: readonly SchemaUsageFile[]): Map<string, Set<string>> {
  const reached = new Map<string, Set<string>>();
  for (const { cand } of files) {
    const names = reached.get(nameScope(cand)) ?? new Set<string>();
    reached.set(nameScope(cand), names);
    for (const call of cand.dbCalls) {
      if (!call.args) continue;
      if (call.calleeType === 'identifier') names.add(call.name);
      else if (call.wrapperKey) names.add(call.wrapperKey);
    }
  }
  return reached;
}

/**
 * `env` with each learned wrapper in its provenance: added as wrapper
 * evidence, or its positions joined to the wrapper evidence already there. A
 * name the provenance proves as something else is left as it is.
 *
 * @param env A file's receiver environment.
 * @param learned The file's name scope's learned positions.
 * @returns The environment to read the file's calls with.
 */
function withLearnedWrappers(env: FileReceiverEnv, learned: ReadonlyMap<string, ReadonlySet<number>> | undefined): FileReceiverEnv {
  if (!learned || learned.size === 0) return env;
  const merged = new Map(env.dbProvenanced);
  for (const [fn, positions] of learned) {
    const prior = merged.get(fn);
    if (prior && prior.reason !== 'wrapper') continue;
    const sqlParams = [...new Set([...(prior?.sqlParams ?? []), ...positions])].sort((a, b) => a - b);
    merged.set(fn, { ...(prior ?? { identifier: fn, reason: 'wrapper', source: 'function body sends this parameter to a database handle as SQL', chain: [] }), sqlParams });
  }
  return { ...env, dbProvenanced: merged };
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
  const { sqlDialect, sqlWarehouse: warehouse = null } = resolution;
  const out: SchemaUsageFact[] = [];
  const named = (u: SchemaUsageFact): SchemaUsageFact => {
    const table = u.tableName in tableOf ? tableOf[u.tableName] : u.tableName;
    return table === u.tableName ? u : { ...u, tableName: table, writtenAs: u.tableName };
  };
  // A relation's target is read when any relational query asks for its key.
  const askedFor = new Set(candidates.flatMap((c) => c.ormWithKeys ?? []));
  for (const cand of candidates) {
    for (const r of cand.ormRelations ?? []) {
      if (askedFor.has(r.key) && r.read.tableName in tableOf) out.push(named(r.read));
    }
  }
  for (const { cand, env } of schemaUsageFiles(candidates, resolution)) {
    // A builder call on a table object the run's ORM schema declares proves its
    // own access (`db.insert(monitorTable)`), whatever the file's receivers show.
    const declared = [...cand.ormRefs, ...cand.ormObjectRefs].filter((u) => u.tableName in tableOf).map(named);
    if (!env) {
      out.push(...declared);
      continue;
    }

    const sourceCode = cand.sourceCode;
    const { dbProvenanced } = env;

    // (1) Tagged-template SQL — re-admit by the tag's package dialect, parse.
    for (const t of cand.tagged) {
      const siteDialect = dialectForEvidence(dbProvenanced.get(t.tagName));
      const dialect = siteDialect ?? sqlDialect ?? null;
      const parsed = parseSqlTables(t.templateText, t.location, sourceCode, undefined, { dialect, dialectReason: null, resultRead: !t.resultDiscarded, warehouse });
      for (const ref of parsed.references) {
        out.push(rehomeReference(ref, cand.file, cand.functions, cand.stringFragments));
      }
    }

    // (2) DB-call patterns — re-admit via `identifyHandle`, then parse. An
    // unresolved candidate (`sqlText === null`) contributes no table references
    // here; its `unresolved` record is re-derived by `classifyUnresolvedQuerySites`.
    for (const call of cand.dbCalls) {
      // A composed value's texts share their source pieces: a shared reference is one.
      // An unresolved call whose literal part reads (`… FROM t WHERE ` + where)
      // still uses the tables that part names: its partial texts give the
      // references, and its `unresolved-query` record stands (see below).
      const admitted = admittedSqlTexts(call, env, sourceCode);
      const texts = admitted.length > 0 ? admitted : admittedPartialTexts(call, env);
      const parsed = texts.map(({ text, dialect }) =>
        parseSqlTables(text, call.location, sourceCode, undefined, { dialect, dialectReason: null, resultRead: !call.resultDiscarded, foreign: call.foreignTexts, warehouse }).references,
      );
      const handed = call.calleeType === 'member' && call.handedHandle === true;
      for (const ref of mergeTextReadings(parsed)) {
        out.push(rehomeReference(handed ? { ...ref, handedHandle: true } : ref, cand.file, cand.functions, cand.stringFragments));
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
  const out: UnresolvedQuerySite[] = [];
  for (const { cand, env } of schemaUsageFiles(candidates, resolution)) {
    if (!env) continue;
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
  const { sqlDialect, sqlDialectReason, sqlWarehouse: warehouse = null } = resolution;

  const out: Array<UnparseableSql & { file: string }> = [];
  for (const { cand, env } of schemaUsageFiles(candidates, resolution)) {
    if (!env) continue;
    const sourceCode = cand.sourceCode;
    const { dbProvenanced } = env;

    // (1) Tagged-template SQL — re-admit by the tag's package dialect, parse.
    for (const t of cand.tagged) {
      const siteDialect = dialectForEvidence(dbProvenanced.get(t.tagName));
      const dialect = siteDialect ?? sqlDialect ?? null;
      const parsed = parseSqlTables(t.templateText, t.location, sourceCode, undefined, { dialect, dialectReason: sqlDialectReason ?? null, warehouse });
      for (const u of parsed.unparseable) out.push({ ...u, file: cand.file });
    }

    // (2) DB-call patterns — re-admit via `identifyHandle`, then parse. An
    // unresolved candidate (`sqlText === null`) contributes no unparseable record
    // here; its `unresolved` record is re-derived by `classifyUnresolvedQuerySites`.
    for (const call of cand.dbCalls) {
      const parsed = admittedSqlTexts(call, env, sourceCode).map(({ text, dialect }) =>
        parseSqlTables(text, call.location, sourceCode, undefined, { dialect, dialectReason: sqlDialectReason ?? null, foreign: call.foreignTexts, warehouse }).unparseable,
      );
      for (const u of mergeTextReadings(parsed)) out.push({ ...u, file: cand.file });
    }
  }
  return out;
}

// ── `data-access-calls` + `loop-queries` reductions ──────────────────────────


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





/** What other files prove about a SQL site's unproven values: each package's
 *  sibling-file surface, and the validators imported from other modules (null
 *  without a project root to resolve imports from). */
interface SiblingSurfaces {
  readonly go: ReadonlyMap<string, ScopeSurface>;
  readonly imported: GuardSurface | null;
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

  // A name a sibling file declares reads as that package constant's text.
  const sqlArg = cand.sqlTemplate
    ? supportForFile(cand.file).fillPackageConstants(cand.sqlTemplate, surfaceByFile.get(cand.file)?.constantSql ?? new Map())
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
      || siblings.imported?.settles(cand.file, names) === true,
  });
  const injectionRisk = security.injectionRisk && verdict?.kind === 'handle';

  return {
    type: classifyCallType(isSqlQuery, isOrmCall),
    method: cand.method,
    file: cand.file,
    line: cand.line,
    column: cand.column,
    tables,
    ...(() => {
      const joined = sqlAstNode ? maxJoinedTables(sqlAstNode) : { relations: tables.length, distinct: tables.length };
      return { joinedTables: joined.relations, joinedDistinctTables: joined.distinct };
    })(),
    queryText: cand.nodeText,
    hasOrganizationFilter: cand.hasOrganizationFilter,
    hasFilter,
    isWrite: sqlAstNode ? isWriteStatement(sqlAstNode) : builderVerb !== null,
    writesRows: sqlAstNode ? isWriteStatement(sqlAstNode) : builderVerb !== null || statementWritesRows(cand.sqlArg),
    isMassWrite: sqlAstNode ? isMassWriteStatement(sqlAstNode) : builderVerb === 'update',
    isUpsert: sqlAstNode
      ? isUpsertStatement(sqlAstNode) || sqlOk?.conflictClauseTruncated === true
      : false,
    isRawInsert: sqlAstNode ? (sqlAstNode.type === 'insert' || sqlAstNode.type === 'replace') : false,
    insertColumns: sqlAstNode ? rawInsertColumnsFromAst(sqlAstNode) : null,
    insertTable: sqlAstNode ? insertTargetTable(sqlAstNode) : null,
    // A parsed statement's WHERE columns; else a builder's raw `sql` template
    // predicate's interpolated columns; else unknown.
    sqlWhereColumns: sqlAstNode ? [...whereColumnRefs(sqlAstNode)] : cand.templateWhereColumns ? [...cand.templateWhereColumns] : null,
    sqlSelectedColumns: sqlAstNode ? [...selectedColumns(sqlAstNode)] : null,
    ...(sqlAstNode && cand.bindArgOrigins ? { whereKeyPlaceholders: whereKeyPlaceholders(sqlAstNode), bindArgOrigins: cand.bindArgOrigins } : {}),
    ...(sqlAstNode && cand.bindOriginCalls ? { bindOriginCalls: cand.bindOriginCalls } : {}),
    ...(sqlAstNode && cand.bindArgTexts ? { bindArgTexts: cand.bindArgTexts } : {}),
    ...(sqlAstNode && cand.enclosingParameters ? { enclosingParameters: cand.enclosingParameters, whereBindsCallerValue: whereBindsCallerValue(sqlAstNode) } : {}),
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
  const fileScopedExtracts = rehydrateFileScopedExtracts(withinFacts);
  const packageScopedExtracts = rehydratePackageScopedExtracts(withinFacts);
  const packageBindingsByScope = groupPackageBindingsByScope(resolution.packageBindingFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const surfaceByFile = scopeSurfaceByFile(resolution.packageBindingFacts ?? []);
  const importedGuards = projectRoot ? importedGuardSurface(resolution.exportFacts ?? [], projectRoot, resolution.scoped ?? false) : null;
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = heritageResolverFor(projectRoot, declaredTypePackages);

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
    const { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields } = model.fold({
      file, fileScopedExtracts, packageScopedExtracts, packageBindingsByScope, seeds, activityByFile, sqlDialect, declaredTypePackages: resolution.declaredTypePackages,
    });

    const learnedWrappers = new Set(
      [...dbProvenanced.values()].filter((ev) => ev.reason === 'wrapper').map((ev) => ev.identifier),
    );

    const resolveImport = resolver ? (source: string) => resolver(source, file) : undefined;
    const env = fileReceiverEnv(
      { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver(file) },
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
    const unique = [...byLine.values()].map(lineRepresentative);

    // 3. Build — `buildDatabaseCall` over the deduped set.
    for (const { cand, verdict } of unique) {
      const built = buildDataAccessCall(cand, verdict, dbProvenanced, sqlDialect, learnedWrappers, { go: surfaceByFile, imported: importedGuards });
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
  const fileScopedExtracts = rehydrateFileScopedExtracts(withinFacts);
  const packageScopedExtracts = rehydratePackageScopedExtracts(withinFacts);
  const packageBindingsByScope = groupPackageBindingsByScope(resolution.packageBindingFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = heritageResolverFor(projectRoot, declaredTypePackages);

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
    const { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields } = model.fold({
      file, fileScopedExtracts, packageScopedExtracts, packageBindingsByScope, seeds, activityByFile, sqlDialect, declaredTypePackages: resolution.declaredTypePackages,
    });

    const reported = new Set<string>();
    const loopOrdinals = new Map<string, number>();
    const resolveImport = resolver ? (source: string) => resolver(source, file) : undefined;
    const env = fileReceiverEnv(
      { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver(file) },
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
        writes: statementWritesRows(cand.sqlArg),
        invariant: cand.loops.length > 0 && !cand.loops[0].argumentsVary,
      });
    }
  }
  return out;
}

/** The opening verb of a statement that writes rows. */
const SQL_WRITE_VERB = /^\s*(?:INSERT|UPDATE|DELETE|MERGE|REPLACE|UPSERT)\b/i;

/** Does a static SQL argument open with a verb that writes rows? False for none. */
function statementWritesRows(sql: string | null): boolean {
  return sql !== null && SQL_WRITE_VERB.test(sql);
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
  const fileScopedExtracts = rehydrateFileScopedExtracts(withinFacts);
  const packageScopedExtracts = rehydratePackageScopedExtracts(withinFacts);
  const packageBindingsByScope = groupPackageBindingsByScope(resolution.packageBindingFacts);
  const seeds = rehydrateReceiverProvenance(provenance);
  const activityByFile = new Map(activityFacts.map((f) => [f.file, f]));
  const resolver = makeSpecifierResolver(withinFacts, projectRoot, tsconfig, resolution.scoped);
  const heritageResolver = heritageResolverFor(projectRoot, declaredTypePackages);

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
    const { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields } = model.fold({
      file, fileScopedExtracts, packageScopedExtracts, packageBindingsByScope, seeds, activityByFile, sqlDialect, declaredTypePackages: resolution.declaredTypePackages,
    });

    // Re-fold each member candidate to its unproven verdict, then line-dedup —
    // mirroring `classifyDataAccessCalls`'s step 2 (template preferred, else
    // first). The broadened discovery matches both the `call_expression` node and
    // its `template_string` child, so without the dedup one query-shaped site
    // emits two identical cannot-fire diagnostics and doubles the coverage count.
    const resolveImport = resolver ? (source: string) => resolver(source, file) : undefined;
    const env = fileReceiverEnv(
      { language, catalog, dbProvenanced, bindings, bindingsByScope, packageEnv, interfaceFields },
      { sqlDialect, declaredTypePackages, ambientInterfaceFields, resolveImport, resolveHeritageField: heritageResolver(file) },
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
    const unique = [...byLine.values()].map(lineRepresentative);

    for (const { cand, verdict } of unique) {
      const id = dataAccessIdentity(cand);
      const receiver = id.receiver ?? id.root ?? '(unknown)';
      const root = id.root ?? receiver;
      const method = id.method ?? '';
      const reason = describeUnprovenReceiver(method, cand.isQueryBuilderShape, model.describeReceiver(receiver, root, verdict.reason));
      out.push({ file, line: cand.line, receiver, root, method, reason });
    }
  }
  return out;
}
