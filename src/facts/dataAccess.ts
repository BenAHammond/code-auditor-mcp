/**
 * Plain facts about database calls and loop queries, as the data-access readers project them per file.
 */

import type { ResolvedWhere } from './queries.js';

/** What a loop repeats over: a collection written in the code (`literal`),
 *  data (`data`), nothing (`none`), or rows read as one batch (`batch`). */
export type LoopWalks = 'literal' | 'data' | 'none' | 'batch';

/** One loop around a query, as far as repetition goes. Serializable: the raw
 *  loop-query fact carries it to the corpus stage, where the SQL dialect is known. */
export interface LoopPass {
  /** What the loop repeats over (see `LoopShape.walks`). */
  readonly walks: LoopWalks;
  /** Its body always ends by leaving it: a retry. */
  readonly endsInExit: boolean;
  /** One of the query's arguments is a value the loop advances (a cursor, an offset). */
  readonly advancesArgument: boolean;
  /** The call can differ from pass to pass: its arguments or its callee chain
   *  (the receiver, a chained `.bind(id)`) name a value the loop writes or
   *  declares, or an argument makes a call. False means it asks the same thing
   *  every pass. */
  readonly argumentsVary: boolean;
  /** It leaves when a fetched page comes back empty (see `LoopShape.drainsPages`). */
  readonly drainsPages?: boolean;
  /** It waits at the top of every pass: a poll (see `LoopShape.waitsEachPass`). */
  readonly waitsEachPass?: boolean;
}

/**
 * One un-gated, un-deduped loop-query candidate — the raw projection of one
 * in-loop DB call, pre-`isDbCallNode`-filter and pre-loop-dedup. The corpus
 * `loop-queries` producer re-folds the strict-handle verdict (`isDbCallNode`'s
 * `identifyHandle`), drops non-handles, dedups by loop byte-offset (one finding
 * per loop), and assigns the stable symbol — the three steps that depend on the
 * cross-file `dbProvenanced` seed, which the raw producer (empty seed) cannot
 * see. The provenance-free discriminators (statement-construction, for-of-iterable,
 * hoisted-reuse, batch-argument, LLM/queue suppression) already ran here while
 * the AST lived.
 */
export type LoopQueryRawCandidate = {
  /** The loops around the query, innermost first: whether it repeats per item
   *  is settled at the corpus stage, where the statement's dialect is known. */
  readonly loops: readonly LoopPass[];
  readonly file: string;
  /** Which resolver re-folds the handle verdict: Go reads struct field types
   *  and the package's bindings, the TS family its own provenance. */
  readonly format: 'typescript' | 'go';
  /** 1-based line/column of the resolved query-call anchor (`getCallExpressionCallee`). */
  readonly line: number;
  readonly column: number;
  /** The enclosing-function identity label the symbol is keyed on. */
  readonly enclosingFunction: string;
  /** The enclosing loop's start byte offset — the dedup key (one finding per loop). */
  readonly loopStartOffset: number;
  /** 1-based line of the enclosing loop's opening token. */
  readonly loopLine: number;
  readonly depth: number;
  // `handleVerdictForCall`'s CallSite identity (the node's own callee — templates
  // are skipped), so the corpus producer can re-fold the strict-handle filter.
  readonly handleCalleeType: 'identifier' | 'member' | null;
  readonly handleName: string | null;
  readonly handleRoot: string | null;
  readonly handleReceiver: string | null;
  readonly handleMethod: string | null;
  readonly handleThisField: boolean;
  /** The enclosing class's base-class heritage text (`WorkflowEntrypoint<Env>`),
   *  or null when not `this`-rooted or the class has no base class (Spec 70 Q3).
   *  Resolved at fold time via the env's `resolveHeritageField`. */
  readonly handleThisHeritage: string | null;
  /** The handle verdict's site-dialect receiver (raw nullable
   *  `getMemberExpressionReceiver` of the callee) — `resolveSiteDialect` reads
   *  the nullable raw, distinct from `handleReceiver` (`receiver ?? root`). */
  readonly handleSiteReceiver: string | null;
  /** The static SQL argument (unquoted), or null — feeds the handle verdict's
   *  sql-argument source. */
  readonly sqlArg: string | null;
  /** The handle verdict's binding scope (enclosing function start offset) — the
   *  corpus-side fold resolves the handle root's binding name in this scope so two
   *  same-named bindings in different functions disambiguate (Spec 70 §6). */
  readonly handleRootScope?: number;
  /** Go: the call whose returned value receives the method
   *  (`db.QueryRowContext(…).Scan(…)` → `{receiver: 'db', method:
   *  'QueryRowContext'}`), or null when the receiver is not a call. A call on a
   *  value that is no handle (a row, a result) is no database call. */
  readonly handleResultOf?: GoCallOnResult | null;
};

/** A Go call whose returned value receives a method: its receiver text and method. */
export interface GoCallOnResult {
  readonly receiver: string;
  readonly method: string;
}

/**
 * What a reader finds about how one database call's SQL is built: the
 * evidence src/core/querySecurity.ts decides injection risk from. Reading
 * stops at the first proof of binding, so when either binding flag is set the
 * parts are empty.
 */
export interface QuerySqlEvidence {
  /** Bound through a parameterizing chain (`.prepare().bind()`, a spread of
   *  binds, an eager method with bind arguments) or a known binding wrapper. */
  readonly boundByChain: boolean;
  /** A SQL tagged template, which turns each interpolation into a placeholder. */
  readonly parameterizingTag: boolean;
  /** The value parts of SQL text built from values that nothing in the file
   *  proves safe, each with whether it is quote-escaped by hand. Empty when
   *  the SQL is not built from values, or the language cannot read the parts. */
  readonly unprovenParts: readonly { readonly text: string; readonly escaped: boolean }[];
  /** Go: names from sibling files of the package that settle every unproven
   *  part if each is a package-level `const` there; empty when none would. */
  readonly siblingConstants: readonly string[];
  /** The team recorded a reviewed suppression for this splice in the
   *  language's own syntax (Go: gosec's `#nosec G201/G202`, `//nolint:gosec`)
   *  on the statement that builds the SQL or the call that runs it. */
  readonly reviewed?: boolean;
}

/**
 * One un-gated data-access-call candidate — the raw, provenance-free projection
 * of `buildDatabaseCall`'s AST-derived fields plus the two identities the corpus
 * `data-access-calls` producer re-folds over the re-derived `dbProvenanced`. The
 * split mirrors `schema-usage-candidates`: the provenance-free half (text-derived
 * shape, static security arms 1–3, organization filter, enclosing identity,
 * resolved WHERE) is computed here while the AST lives; the provenance-dependent
 * half (the handle verdict → admission + injection-risk gate, and the site
 * dialect → the SQL parse) is re-derived by `classifyDataAccessCalls` once
 * `classifyBuildProvenance` supplies `dbProvenanced`.
 *
 * `handle*` is the identity of `handleVerdictForCall`'s `CallSite` — the
 * *enclosing call* callee for a template-string candidate, the node's own callee
 * otherwise — because the admission verdict and the injection-risk gate fold over
 * it. `site*` is the identity of `resolveSiteDialect`'s input — the node's *own*
 * callee, null for a template string — because the parse dialect follows it. The
 * two diverge for a template argument, which is why both travel.
 */
export type DataAccessCallCandidate = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  /** 'typescript' covers tsx/javascript; 'go' is the Go family (selector callee). */
  readonly format: 'typescript' | 'go';
  /** The comment-stripped node text (`queryText`). */
  readonly nodeText: string;
  /** `extractMethodName` — the resolved method/property label, or null when the
   *  callee shape cannot be walked to a name (no method name, never a guess). */
  readonly method: string | null;
  /** The static SQL argument (unquoted), or null when absent/interpolated. */
  readonly sqlArg: string | null;
  /** Go: the SQL argument with each name a sibling file declares kept as a
   *  mark, for the corpus stage to fill from the package's constants; null
   *  when it names none (`goBuiltSqlTemplate`). */
  readonly sqlTemplate: string | null;
  /** `isOrmPattern(nodeText)` — an ORM-shaped text, not necessarily SQL. */
  readonly isOrmCall: boolean;
  /** `isTaggedTemplateSqlCall` — a tagged-template SQL call (discovery path c). */
  readonly isTaggedSqlCall: boolean;
  /** `isQueryBuilderShape` — a query-builder chain (discovery path b). */
  readonly isQueryBuilderShape: boolean;
  /** `isVariableAssignment && extractStaticSql !== null` (discovery path d). */
  readonly isVariableAssignmentSql: boolean;
  /** `isTemplateLiteral(node)` — the dedup preference (template over declaration). */
  readonly isTemplateLiteral: boolean;
  // `handleVerdictForCall`'s CallSite identity (the enclosing-call callee).
  readonly handleCalleeType: 'identifier' | 'member' | null;
  readonly handleName: string | null;
  readonly handleRoot: string | null;
  readonly handleReceiver: string | null;
  readonly handleMethod: string | null;
  readonly handleThisField: boolean;
  /** The enclosing class's base-class heritage text (`WorkflowEntrypoint<Env>`),
   *  or null when not `this`-rooted or the class has no base class (Spec 70 Q3).
   *  Resolved at fold time via the env's `resolveHeritageField`. */
  readonly handleThisHeritage: string | null;
  /** `extractStaticSql(callNode)` — the handle verdict's SQL argument (the
   *  enclosing-call first arg for a template, the node's own arg otherwise).
   *  Distinct from `sqlArg` (`extractStaticSql(node)`) for a template that is a
   *  *later* argument of its enclosing call. */
  readonly handleSqlArg: string | null;
  /** The handle verdict's site-dialect receiver — the raw nullable
   *  `getMemberExpressionReceiver` of `callNode`'s callee. Distinct from
   *  `handleReceiver` (`receiver ?? root`) because `resolveSiteDialect` reads the
   *  nullable raw (`this.db.prepare` → `db`, not `this.db`). */
  readonly handleSiteReceiver: string | null;
  /** The handle verdict's binding scope (enclosing function start offset) — the
   *  corpus-side fold resolves the handle root's binding name in this scope so two
   *  same-named bindings in different functions disambiguate (Spec 70 §6). */
  readonly handleRootScope?: number;
  /** Go: the call whose returned value receives the method
   *  (`db.QueryRowContext(…).Scan(…)` → `{receiver: 'db', method:
   *  'QueryRowContext'}`), or null when the receiver is not a call. A call on a
   *  value that is no handle (a row, a result) is no database call. */
  readonly handleResultOf?: GoCallOnResult | null;
  /** Per value the call binds after its SQL (`$1`, `$2`, …), the lines of the
   *  earlier calls in the same function whose result scan is its only
   *  assignment, or null when anything else assigns it. Absent when the
   *  language cannot tell or the call binds nothing (Go: `goBindArgOrigins`). */
  readonly bindArgOrigins?: readonly (readonly number[] | null)[];
  /** For each origin line in bindArgOrigins that is the result of a call to
   *  another function rather than a `.Scan` (`entry, err := r.base.CreateInTx(…)`),
   *  that function's name. Absent when no origin is a call result. */
  readonly bindOriginCalls?: Readonly<Record<number, string>>;
  /** The source text of each value the call binds after its SQL, in order
   *  (`tenant`, `entry.ID`). Absent when the language cannot tell. */
  readonly bindArgTexts?: readonly string[];
  /** The parameter (and receiver) names of the function around the call:
   *  whether a tenant value is in scope. Absent when the language does not
   *  record them (Go: `goEnclosingParameters`). */
  readonly enclosingParameters?: readonly string[];
  /** `shouldSkipCallForTemplateArg` — drop a call rediscovered via its template
   *  argument (a multi-line template starts on a later line than its call, so the
   *  line dedup does not collapse them). */
  readonly skipCallForTemplateArg: boolean;
  // `resolveSiteDialect`'s identity (the node's own callee; null for template).
  readonly siteCalleeType: 'identifier' | 'member' | null;
  readonly siteName: string | null;
  readonly siteReceiver: string | null;
  // Provenance-free derived fields.
  readonly hasOrganizationFilter: boolean;
  readonly enclosingFunction: string;
  readonly resolvedWhere: ResolvedWhere | null;
  /** The columns a raw SQL-template `.where` names; null when the call has none. */
  readonly templateWhereColumns: readonly string[] | null;
  readonly ormTables: readonly string[];
  readonly builderVerb: 'insert' | 'update' | 'delete' | null;
  readonly ormHasFilter: boolean;
  /** How the call's SQL is built, as read in its file; the verdict, with the
   *  corpus corrections (learned wrappers, settling files), is decided by
   *  src/core/querySecurity.ts. */
  readonly querySql: QuerySqlEvidence;
  /** TypeScript: the SQL argument's literal pieces with `?` for each value
   *  (`'… id = ' + id` → `… id = ?`), when the static check found it built by
   *  interpolation; the evidence that the call sends SQL. Null otherwise (Go
   *  reads built SQL into `sqlArg` already). */
  readonly interpolatedSqlText: string | null;
  readonly arm4CalleeName: string | null;
};
