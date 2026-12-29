/**
 * Provenance Resolver — Spec 21
 *
 * Language-neutral DB and validator receiver detection through
 * provenance tracking instead of English name matching.
 *
 * "Where did this variable's value come from?" rather than
 * "Is this variable named 'db'?"
 *
 * ─── Architecture ───
 *   1. receiverInference.importSeeds → seed identifiers from known package imports
 *   2. propagateProvenance           → follow assignments, destructuring, params
 *   3. buildProvenanceContext        → combine seeds + propagation + fallbacks (R3)
 *   4. isDBProvenanced               → answer: is this call-expression DB-bound?
 *
 * ─── Modes (R3) ───
 *   hybrid     (default) — provenance-primary + conjunctive name-fallback
 *   provenance            — strict provenance only, never consults name lists
 *   names                 — legacy English-only name matching (opt-in escape hatch)
 */

import type { AST, LanguageAdapter, ASTNode } from '../types.js';
import type { Dialect } from '../../facts/sql.js';
import { dialectForPackage } from '../sql/dialectDetection.js';
import { receiverIsThisRooted } from '../readers/dataAccessSyntax.js';
import { buildBindingEnv, extractInterfaceFields, resolveReceiverRoot, findEnclosingClassHeritage, getCallExpressionCallee } from './receiverRoot.js';
import { classifyRootIdentifier, type RootResolutionEnv, type Binding } from '../../core/provenance/rootClassification.js';
export { getCallExpressionCallee } from './receiverRoot.js';
import { DEFAULT_VALIDATOR_PACKAGES } from '../../config/defaults.js';
import { propagateProvenanceFromExtract } from '../../core/provenance/fileScopedProvenance.js';

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

// The evidence types live under languages/ so a language module (Go
// resolution) can carry provenance without importing the analyzers layer.
export type { ProvenanceReason, ProvenanceEvidence } from '../../facts/provenanceEvidence.js';
import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';
import { extractProvenancedImports } from './importSeeds.js';
import { walkAST } from '../astWalk.js';
import { classifyBuildProvenance, seededPropagation } from './receiverModel.js';
import { extractMemberExpressionProperty } from '../memberProperty.js';
import { vocabularyOf } from '../vocabulary.js';
export { extractMemberExpressionProperty } from '../memberProperty.js';
import type { R3Site } from './sqlArgumentCredit.js';
export { creditSqlArgumentRoot, type R3Site } from './sqlArgumentCredit.js';

/**
 * How the schema analyzer finds database code: `provenance` uses import and
 * declaration provenance, `names` uses the legacy name-based detection, and
 * `hybrid` uses provenance with the name-based fallback.
 */
export type DetectionMode = 'hybrid' | 'provenance' | 'names';

/**
 * The schema analyzer's detection settings; currently only the
 * `DetectionMode`.
 */
export interface DetectionConfig {
  mode: DetectionMode;
}

/**
 * Per-file provenance facts for the schema and data-access analyzers: which
 * identifiers come from database or validator packages, the receivers of
 * DB-shaped calls, and the active detection mode.
 */
export interface ProvenanceContext {
  /** All DB-provenanced identifiers in the current file */
  dbProvenanced: Map<string, ProvenanceEvidence>;
  /** All validator-provenanced identifiers in the current file */
  validatorProvenanced: Map<string, ProvenanceEvidence>;
  /** Active detection mode */
  mode: DetectionMode;
  /**
   * Receiver roots of DB-shaped call sites (a DB/ORM method call), *proven or
   * unproven*. This is the file-gate signal: a file whose only DB signal is a
   * type-annotated handle with a non-literal SQL argument (unproven under
   * criterion 9, no dialect to parse) still passes the gate so `dynamic-sql-
   * construction` / `unresolved-query` can report the site rather than drop it.
   * It is *not* a handle decision — `identifyHandle` is the only thing that is.
   */
  dbActivity: Set<string>;
}

/**
 * Identifiers that `inferReceivers` concluded are database receivers by
 * following assignments from already-provenanced names, with the reason for
 * each.
 */
export interface InferredReceiverSet {
  identifiers: string[];
  evidence: Array<{ identifier: string; reason: string }>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Package matching
// ═══════════════════════════════════════════════════════════════════════════

/** Check if a module specifier matches a validator package. */
function matchesValidatorPackage(specifier: string, packages: readonly string[] = DEFAULT_VALIDATOR_PACKAGES): boolean {
  return packages.some(
    (pkg) => specifier === pkg || specifier.startsWith(pkg + '/'),
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// Import extraction (R1 seed phase)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Extract all validator-provenanced identifiers from a file's imports.
 *
 * @param ast the parsed source file
 * @param adapter the language adapter providing import extraction
 * @param packages optional explicit validator-package list to match against
 * @returns a map of local identifier → validator-provenance evidence
 */
export function extractValidatorProvenancedImports(
  ast: AST,
  adapter: LanguageAdapter,
  packages?: readonly string[],
): Map<string, ProvenanceEvidence> {
  return extractProvenancedImports(ast, adapter, (specifier) => matchesValidatorPackage(specifier, packages));
}

// ═══════════════════════════════════════════════════════════════════════════
// Provenance propagation (R1 core)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Propagate provenance through assignments, destructuring, default
 * parameters, and class-field initializers within a single file.
 *
 * The 7 single-file propagation rules (spec R1):
 *   1. new Expression → variable
 *   2. DB-provenanced call return → variable
 *   3. member expression on DB receiver → variable
 *   4. object destructuring from DB source
 *   5. array destructuring from DB source
 *   6. default parameter with DB value
 *   7. class field initialized with DB value
 * The rules come from the language's projection (typescript/provenanceExtract)
 * and run to a fixed point by the same plain-data function the phase path uses.
 * @param ast - The file's parsed AST.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param seedMap - The provenance seeded from imports and earlier inference.
 * @returns The seeds plus every name the rules propagate a handle to.
 */
export function propagateProvenance(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  seedMap: Map<string, ProvenanceEvidence>,
): Map<string, ProvenanceEvidence> {
  const readRules = vocabularyOf(adapter, 'receiverInference').propagationRules;
  return propagateProvenanceFromExtract(
    { propagationRules: readRules(ast, adapter, sourceCode), localFunctions: vocabularyOf(adapter, 'receiverInference').localFunctionNames(ast, adapter, sourceCode) },
    seedMap,
  );
}

/**
 * Resolve a member/selector chain's object child to its receiver text: a bare
 * identifier or nested member/selector returns its source text (so
 * `env.DB.prepare` yields "env.DB", not "env"); a `this`/`super` child returns
 * `thisSuperResult` (null for the receiver walker, 'this' for the root walker);
 * any other child returns null.
 *
 * A `call` child is the fluent/builder-chain case (`db.selectFrom(…)
 * .selectAll().execute()` — the object of `.execute` is a call): descend into
 * the call's *callee* and resolve that, so the root receiver is reached through
 * the chain rather than dropped. Without this, every ORM whose queries are
 * builder chains (kysely, drizzle, knex, prisma fluent API) resolves to `null`
 * at the first call boundary.
 */
function resolveReceiverText(
  firstChild: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  thisSuperResult: string | null,
): string | null {
  if (adapter.callTarget(firstChild) !== null) {
    const callee = getCallExpressionCallee(firstChild, adapter);
    if (!callee) return null;
    return resolveReceiverText(callee, adapter, sourceCode, thisSuperResult);
  }
  if (
    adapter.isIdentifier(firstChild) ||
    adapter.memberAccess(firstChild) !== null
  ) {
    return adapter.getNodeText(firstChild, sourceCode);
  }
  if (adapter.isSelfReference(firstChild)) {
    return thisSuperResult;
  }
  return null;
}

/**
 * The receiver text of a member access: its object's text, read through a call
 * (`a().b` → `a`) and with `this`/`super` alone giving null.
 * For `db.prepare` → "db"
 * For `this.db.prepare` → "this.db"
 *
 * @param node the member/selector expression node
 * @param adapter the language adapter used to walk child nodes
 * @param sourceCode the file source text for reading node text
 * @returns the receiver identifier text, or `null`
 */
export function getMemberExpressionReceiver(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  const object = adapter.memberAccess(node)?.object;
  return object ? resolveReceiverText(object, adapter, sourceCode, null) : null;
}

/**
 * Options for building a file's `ProvenanceContext`: the detection mode,
 * cross-file provenance seeds, and known DB binding and wrapper names.
 */
export interface BuildProvenanceContextOptions {
  mode: DetectionMode;
  /**
   * Cross-file resolution seeds — the per-file provenanced identifiers produced
   * by the phase model's `computeReceiverProvenance` (package import /
   * declaration / propagation / wrapper / cross-file import). Merged into the
   * import seeds before propagation; this is the declaration-based replacement
   * for the deleted name-list fallback (Spec 69 §10).
   */
  seedProvenance?: ReadonlyMap<string, ProvenanceEvidence>;
  dbBindingNames?: string[];
  /**
   * Known DB wrapper function names — e.g. d1Query, d1Exec.
   * These are project-specific functions that wrap D1/DB API calls
   * (e.g. function d1Query(sql) { return d1.prepare(sql).all(); }).
   * When imported from a local module (not a known DB package), provenance
   * can't trace through the import chain.  These names provide a hybrid-mode
   * fallback: any call to an identifier matching this list is treated as
   * DB-provenanced.
   */
  dbWrapperNames?: string[];
  /**
   * Validator package list override. When set, this list replaces the
   * {@link DEFAULT_VALIDATOR_PACKAGES} vocabulary for validator-provenance
   * matching — so a corpus whose validation lives behind a private package (or
   * a package this tool does not yet know) can still feed the cross-domain
   * validator rules. Defaults to {@link DEFAULT_VALIDATOR_PACKAGES}.
   */
  validatorPackageList?: string[];
  /**
   * The corpus's named SQL dialect for R3 (sql-argument) handle inference. When
   * non-null, a call whose argument parses as SQL under this dialect proves its
   * receiver a DB handle (Spec 70 criterion 8) — the replacement for the deleted
   * type-name handle tests (criterion 9). Absent (null/undefined), the R3 step
   * abstains: `identifyHandle` reports `unproven` rather than guessing a dialect.
   */
  sqlDialect?: Dialect | null;
  /**
   * The project's declared type packages, so a wrapper's handle sink can prove
   * its receiver by declared type (`db: D1Database`) — the mirror of the
   * `receiver-provenance` producer's input. Absent, the sink's receiver is
   * proven by provenance alone.
   */
  declaredTypePackages?: ReadonlySet<string>;
}

/**
 * Build a ProvenanceContext for a file.
 *
 * This is the main entry point — call once per file before analysis.
 * Combines import extraction, propagation, and mode-based fallback.
 * @param adapter
 * @param ast
 * @param options
 * @param sourceCode
 * @returns
 */
export function buildProvenanceContext(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  options: BuildProvenanceContextOptions,
): ProvenanceContext {
  const mode = options.mode;
  const validatorPackages = options.validatorPackageList ?? DEFAULT_VALIDATOR_PACKAGES;
  const validatorProvenanced = propagateProvenance(ast, adapter, sourceCode, extractValidatorProvenancedImports(ast, adapter, validatorPackages));

  // A language whose receivers resolve within the file (its handle resolution
  // extracts a file-scoped projection) computes dbProvenanced exactly as the
  // phase receiver model does: one computation, classifyBuildProvenance, over
  // the same extract. The DB-activity gate reads the map before R3 and
  // wrappers, from the same first steps (seededPropagation).
  const extract = adapter.vocabulary?.resolution?.extract(ast, adapter, sourceCode);
  if (extract?.kind === 'file-scoped') {
    const seedProvenance = options.seedProvenance ?? new Map<string, ProvenanceEvidence>();
    const propagated = seededPropagation(extract.projection, seedProvenance);
    const dbActivity = collectDbActivity(ast, adapter, sourceCode, propagated);
    const dbProvenanced = classifyBuildProvenance(
      extract.projection, seedProvenance, buildBindingEnv(ast, adapter, sourceCode), extractR3Sites(ast, adapter, sourceCode),
      options.sqlDialect ?? null,
      { declaredTypePackages: options.declaredTypePackages, catalog: vocabularyOf(adapter, 'receiverInference').handleCatalog },
    );
    return { dbProvenanced, validatorProvenanced, mode, dbActivity };
  }

  // A language whose receivers resolve across files (a package-scoped extract,
  // or none) has no file-local environment: within the file, its provenance is
  // its import seeds and the cross-file seed, propagated through assignments.
  // R3, wrapper learning and the DB-activity gate are all file-local steps.
  const dbSeeds = vocabularyOf(adapter, 'receiverInference').importSeeds(ast, adapter);
  if (options.seedProvenance) {
    for (const [name, evidence] of options.seedProvenance) {
      if (!dbSeeds.has(name)) dbSeeds.set(name, evidence);
    }
  }
  return {
    dbProvenanced: propagateProvenance(ast, adapter, sourceCode, dbSeeds),
    validatorProvenanced,
    mode,
    dbActivity: new Set<string>(),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// R3 — sql-argument handle inference (criterion 8)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Build the TS receiver-classification env each local fold constructs
 * (`collectDbActivity`, `applySqlArgumentInference`), so the classifier's
 * inputs live in one place. `interfaceFields` is omitted by the bare-root
 * callers that classify a receiver with no member chain (the B3 arm reads it
 * only for `env.DB`-shaped chains).
 */
function buildRootEnv(
  adapter: LanguageAdapter,
  provenance: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
  interfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>,
): RootResolutionEnv {
  return { catalog: vocabularyOf(adapter, 'receiverInference').handleCatalog, provenance, bindings, interfaceFields };
}

/**
 * Collect the receiver roots of DB-shaped call sites (a member/selector call
 * whose first argument is a static SQL string literal, or whose receiver root
 * resolves handle/unproven), *proven or unproven*. This is the file-gate signal
 * — see `ProvenanceContext.dbActivity` — not a handle decision (that is
 * `identifyHandle`'s job alone, criterion 2).
 *
 * The discriminator is the package discriminant — the receiver root's
 * disposition — not the method name: `join` is `Array.prototype.join` and also
 * `SQL JOIN`. A static SQL literal proves DB shape outright; a dynamic SQL
 * argument (`db.exec('DROP ' + x)`, `db.prepare(sql)`) is admitted by the
 * receiver's resolution (`db` → handle/unproven) while `array.join(',')` is
 * dropped because `array` resolves to a JS global (not-handle). Unlike R3
 * (`applySqlArgumentInference`) it needs no dialect. Runs unconditionally,
 * before R3's dialect gate.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (used for the callee walk and Go skip).
 * @param sourceCode - The file's source text (for node-text reads).
 * @param dbProvenanced - the propagated DB-provenanced map the receiver
 *   discriminant reads as its provenance seed.
 * @returns The set of DB-shaped receiver roots, or an empty set for Go.
 */
export function collectDbActivity(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence> = new Map(),
): Set<string> {
  const activity = new Set<string>();
  // Go resolves cross-file; a member-receiver root has no local binding to key
  // the gate on, and Go files are gated by their own import resolution instead.
  if (!vocabularyOf(adapter, 'receiverInference').fileLocal) return activity;

  const env = buildRootEnv(
    adapter,
    dbProvenanced,
    buildBindingEnv(ast, adapter, sourceCode),
    extractInterfaceFields(ast, adapter, sourceCode),
  );

  for (const node of adapter.nodesOfKind(ast.root, 'call')) {
    const callee = getCallExpressionCallee(node, adapter);
    if (!callee) continue;
    if (adapter.memberAccess(callee) === null) continue;
    const root = resolveReceiverRoot(callee, adapter, sourceCode);
    if (root === null) continue;
    // A static SQL literal proves DB shape regardless of the receiver's package
    // (`db.query('SELECT …')`). A dynamic SQL argument is admitted by the
    // package discriminant: the receiver's disposition — not the method name —
    // distinguishes `db.prepare(sql)` (handle/unproven) from `array.join(',')`
    // (root `Array` → not-handle).
    if (extractStaticSqlArgument(node, adapter) !== null) {
      activity.add(root);
      continue;
    }
    if (classifyRootIdentifier(root, env) !== 'not-handle') activity.add(root);
  }

  return activity;
}

/**
 * Extract the R3 sites of a TS-family file — the member calls whose static SQL
 * argument proves their receiver a handle (Spec 70 criterion 8). This is the
 * provenance-free extraction half of {@link applySqlArgumentInference}: the same
 * candidate filter (DB/ORM shape) and the same static-argument test, but it
 * records the site instead of folding `identifyHandle`. The corpus-side
 * `applyR3FromSites` mirror re-runs the verdict once the seeded provenance and
 * bindings are known.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (used for the callee walk and Go skip).
 * @param sourceCode - The file's source text (for static-argument reads).
 * @returns The recorded R3 sites, or `[]` for Go.
 */
export function extractR3Sites(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): R3Site[] {
  // A language resolving receivers across files has no file-local environment here.
  if (!vocabularyOf(adapter, 'receiverInference').fileLocal) return [];

  const sites: R3Site[] = [];
  for (const node of adapter.nodesOfKind(ast.root, 'call')) {
    const callee = getCallExpressionCallee(node, adapter);
    if (!callee) continue;

    // Only member-expression calls carry the receiver whose handle-ness R3
    // proves. A bare-identifier call (`query('…')`) has no receiver to add.
    if (adapter.memberAccess(callee) === null) continue;

    const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
    if (!method) continue;
    // The SQL argument — not the method name — is the admission proof. R3 folds
    // `identifyHandle` over every member call; a null static literal simply can't
    // prove a handle, so it falls through. No method-name set is consulted.
    const root = resolveReceiverRoot(callee, adapter, sourceCode);
    if (root === null) continue;
    const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode) ?? root;

    const sqlArgument = extractStaticSqlArgument(node, adapter);
    if (sqlArgument === null) continue;

    const thisField = receiverIsThisRooted(callee, adapter);
    const thisHeritage = thisField
      ? findEnclosingClassHeritage(ast, adapter, node, sourceCode)
      : null;

    sites.push({
      root,
      receiver,
      method,
      sqlArgument,
      thisField,
      thisHeritage,
    });
  }

  return sites;
}

/**
 * The statically-present SQL text of a call's first argument (string/template
 * literal), unquoted — or null when the first argument is not a literal or the
 * template carries a `${…}` substitution (dynamic). Mirrors the literal-argument
 * slice of the data-access analyzer's `extractStaticSql`; the tagged-template
 * and variable-assignment cases are not R3's concern here because a member
 * receiver already names the handle.
 */
function extractStaticSqlArgument(
  node: ASTNode,
  adapter: LanguageAdapter,
): string | null {
  const first = adapter.callArguments(node)[0];
  return first ? adapter.literalStringValue(first) : null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Wrapper detection — learn DB-wrapper function names from function bodies
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Learn DB-wrapper function names from function bodies and merge them into the
 * provenance map.
 *
 * A wrapper is a named function whose own body performs a DB operation — either
 * a `fetch` to the Cloudflare D1 HTTP query API, or a call that delegates to an
 * already DB-provenanced identifier/receiver. Adding the wrapper's name to
 * `dbProvenanced` lets `isDBProvenanced` treat a bare call like `d1(sql)` as a
 * DB call, so its SQL argument reaches the table rules (unknown-table /
 * stale-table-reference) and the data-access rules instead of bypassing them.
 *
 * This is structural evidence, not name matching — the function's body literally
 * talks to a database — so it is only run in hybrid mode (alongside the name
 * fallbacks), never strict `provenance`/`names` modes.
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param dbProvenanced The current provenance map (mutated in place and returned).
 * @returns The provenance map with any learned wrapper names added.
 */
// ═══════════════════════════════════════════════════════════════════════════
// Per-call-site dialect (Spec 70)
// ═══════════════════════════════════════════════════════════════════════════

/** The SQL dialect a DB-driver package's evidence names, or null when the
 *  evidence carries no package or the package names no single dialect. */
function dialectForEvidence(evidence: ProvenanceEvidence | undefined): Dialect | null {
  if (!evidence?.packageName) return null;
  return dialectForPackage(evidence.packageName);
}

/**
 * Resolve the SQL dialect a call site should parse its SQL argument under, from
 * the package its receiver traces to (Spec 70 — per-site dialect). The dialect
 * is a property of the *located fact*, not the repo: `pool.query(…)` where
 * `pool` resolves to `pg` is postgres, `conn.query(…)` where `conn` resolves to
 * `mysql2` is mysql. A repo with two drivers is therefore not "ambiguous" for a
 * site whose receiver resolves to one of them — that site names its dialect and
 * parses honestly.
 *
 * Returns null when the receiver carries no package (a wrapper, a type
 * annotation, an in-repo module, a cross-dialect ORM like `knex`) or when that
 * package names no single dialect — the caller then falls back to repo-level
 * detection (`detectDialect`), and abstains only when that is also null.
 *
 * @param node The call-expression node whose callee is under test.
 * @param adapter The language adapter for child traversal.
 * @param sourceCode The file source text (for reading node text).
 * @param provenanceContext The resolved provenance context for this file.
 * @returns The receiver's dialect, or null when the receiver doesn't resolve to one.
 */
export function resolveSiteDialect(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  provenanceContext: ProvenanceContext | undefined,
): Dialect | null {
  if (!provenanceContext) return null;
  const calleeNode = getCallExpressionCallee(node, adapter);
  if (!calleeNode) return null;

  // Bare-identifier call (a wrapper like `d1(sql)`) → the identifier's package.
  if (adapter.isIdentifier(calleeNode)) {
    const name = adapter.getNodeText(calleeNode, sourceCode);
    if (!name) return null;
    return dialectForEvidence(provenanceContext.dbProvenanced.get(name));
  }

  // Member-expression call (`pool.query(...)`) → the receiver's package. Match the
  // full receiver text and each dotted segment, mirroring
  // `isMemberExpressionDBProvenanced` (`env.DB` / `db.users` / `this.db`).
  if (adapter.memberAccess(calleeNode) !== null) {
    const receiver = getMemberExpressionReceiver(calleeNode, adapter, sourceCode);
    if (!receiver) return null;
    for (const candidate of [receiver, ...receiver.split('.')]) {
      const dialect = dialectForEvidence(provenanceContext.dbProvenanced.get(candidate));
      if (dialect) return dialect;
    }
  }

  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Inference (R2 — to be wired during R2 implementation)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Infer additional DB receivers by tracing identifiers that call DB methods
 * back through assignment chains to provenanced sources.
 *
 * This is the conjunctive inference guard in action: an identifier is only
 * inferred if it (a) appears as a receiver of a known DB call method AND
 * (b) can be traced back to a provenanced source through assignments.
 *
 * Deferred: full implementation in R2 step.
 * @param adapter
 * @param fileAst
 * @param provenancedSet
 * @param sourceCode
 * @returns
 */
export function inferReceivers(
  provenancedSet: Map<string, ProvenanceEvidence>,
  fileAst: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): InferredReceiverSet {
  const inferred: InferredReceiverSet = { identifiers: [], evidence: [] };
  const seen = new Set<string>();

  // Step 1: Build an assignment graph — name → source text of initializer
  const assignmentGraph = vocabularyOf(adapter, 'receiverInference').assignmentGraph(fileAst, adapter, sourceCode);

  const ctx: InferReceiverContext = {
    adapter, sourceCode, provenancedSet, assignmentGraph, seen, inferred,
  };

  // Step 2: Walk all call expressions whose callee is a member expression
  walkAST(fileAst.root, (node) => inferReceiverFromCall(node, ctx));

  return inferred;
}

/** Shared context threaded through the per-call receiver-inference walk. */
interface InferReceiverContext {
  adapter: LanguageAdapter;
  sourceCode: string;
  provenancedSet: Map<string, ProvenanceEvidence>;
  assignmentGraph: Map<string, ASTNode>;
  seen: Set<string>;
  inferred: InferredReceiverSet;
}

/** Infer a receiver from a single call node, if it qualifies. */
function inferReceiverFromCall(node: ASTNode, ctx: InferReceiverContext): void {
  const { adapter, sourceCode, provenancedSet, assignmentGraph, seen, inferred } = ctx;
  if (adapter.callTarget(node) === null) return;

  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || (adapter.memberAccess(callee) === null)) return;

  const methodName = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!methodName || extractStaticSqlArgument(node, adapter) === null) return;

  const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode);
  if (!receiver) return;

  // Already provenanced → first-class, not inferred; already added → skip
  if (provenancedSet.has(receiver) || seen.has(receiver)) return;

  // Step 3: Trace receiver through assignment chain to a provenanced source
  const traced = traceAssignmentChain(receiver, assignmentGraph, provenancedSet, adapter, sourceCode);

  if (traced.found) {
    seen.add(receiver);
    inferred.identifiers.push(receiver);
    inferred.evidence.push({
      identifier: receiver,
      reason: `calls .${methodName}() traced to ${traced.chains[0]} — ${traced.reason}`,
    });
  }
}

/**
 * Trace a receiver identifier through the assignment graph to see if it
 * ultimately resolves to a provenanced source.
 */
function traceAssignmentChain(
  receiver: string,
  assignmentGraph: Map<string, ASTNode>,
  provenancedSet: Map<string, ProvenanceEvidence>,
  adapter: LanguageAdapter,
  sourceCode: string,
): { found: boolean; chains: string[]; reason: string } {
  const visited = new Set<ASTNode>();
  const chain: string[] = [receiver];
  let current = receiver;
  let depth = 0;
  const MAX_DEPTH = 10;

  while (depth < MAX_DEPTH) {
    // Check if current is directly provenanced
    if (provenancedSet.has(current)) {
      return {
        found: true,
        chains: chain,
        reason: provenancedSet.get(current)!.source,
      };
    }

    const initNode = assignmentGraph.get(current);
    if (initNode) {
      const idents = extractTopLevelIdentifiers(initNode, adapter, sourceCode);
      for (const ident of idents) {
        if (provenancedSet.has(ident)) {
          chain.push(current);
          return {
            found: true,
            chains: chain,
            reason: provenancedSet.get(ident)!.source,
          };
        }
      }
    }

    if (!initNode || visited.has(initNode)) break;
    visited.add(initNode);

    const next = findNextTraceIdentifier(initNode, assignmentGraph, visited, adapter, sourceCode);
    if (!next) break;
    chain.push(next);
    current = next;
    depth++;
  }

  return { found: false, chains: [], reason: '' };
}

/** Find the next assignment-graph identifier to trace, if any. */
function findNextTraceIdentifier(
  initNode: ASTNode,
  assignmentGraph: Map<string, ASTNode>,
  visited: Set<ASTNode>,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  const idents = extractTopLevelIdentifiers(initNode, adapter, sourceCode);
  for (const ident of idents) {
    const nextNode = assignmentGraph.get(ident);
    if (nextNode && !visited.has(nextNode)) {
      return ident;
    }
  }
  return null;
}

/**
 * Extract the top-level identifier name from an initializer-expression node.
 * Walks the node structurally to its root identifier — through `await`,
 * parentheses, calls, member access, and subscripts — so `await db.connect()`
 * yields `db` rather than `await`, and `(db.prepare(sql))` yields `db`.
 * E.g., `db.prepare(sql)` → ["db"], `getConnection()` → ["getConnection"].
 *
 * @param node the initializer-expression node to walk from
 * @param adapter the language adapter used to walk child nodes
 * @param sourceCode the file source text for reading node text
 * @returns the root identifier name, or an empty array when there is none
 */
export function extractTopLevelIdentifiers(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string[] {
  const root = rootIdentifierNode(node, adapter);
  if (!root) return [];
  const name = adapter.getNodeText(root, sourceCode);
  return name ? [name] : [];
}

/**
 * The root identifier a value node resolves to, or null when the value is not a
 * bare identifier chain (e.g. a binary expression or literal). Descends through
 * awaits and parentheses, calls and constructions (via their callee), member
 * accesses (via their object) and index accesses (via the indexed object).
 */
function rootIdentifierNode(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  let current = node;
  for (let depth = 0; depth < 64; depth++) {
    if (adapter.isIdentifier(current)) return current;
    const next = adapter.awaitedExpression(current)
      ?? adapter.groupedExpression(current)
      ?? (adapter.callTarget(current) ? getCallExpressionCallee(current, adapter) : null)
      ?? adapter.constructedType(current)
      ?? adapter.memberAccess(current)?.object
      ?? adapter.indexedObject(current);
    if (!next) break;
    current = next;
  }
  return adapter.isIdentifier(current) ? current : null;
}

/**
 * Build the TypeScript binding environment `identifyHandle` reads for declaration
 * resolution, keyed to the file's own imports/declarations plus the within-file
 * provenance set.
 * @param ast - The parsed file.
 * @param adapter - Its language adapter.
 * @param sourceCode - The file source.
 * @param provenanceContext - The file's provenance context.
 * @returns The environment, or undefined for Go, which resolves cross-file and
 *          has no `RootResolutionEnv`.
 */
export function buildHandleEnv(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  provenanceContext: ProvenanceContext,
): RootResolutionEnv | undefined {
  if (!vocabularyOf(adapter, 'receiverInference').fileLocal) return undefined;
  return {
    catalog: vocabularyOf(adapter, 'receiverInference').handleCatalog,
    provenance: provenanceContext.dbProvenanced,
    bindings: buildBindingEnv(ast, adapter, sourceCode),
    interfaceFields: extractInterfaceFields(ast, adapter, sourceCode),
  };
}

