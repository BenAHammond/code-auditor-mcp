/**
 * Type definitions for the code auditor
 * Generic types that work with any TypeScript/JavaScript project
 */

import type { FileAccounting } from './services/fileAccounting.js';

/**
 * Severity is consequence, not urgency (Spec 54, recalibrated). Three levels:
 *   - `critical` — already wrong in production, or will fail when the code runs
 *     (dropped table, unescaped SQL injection, a live tenant-isolation breach).
 *   - `severe`   — a real defect that has not bitten yet (dead code, unfiltered
 *     writes, missing alt text, an N+1 query, a 250-line function).
 *   - `high` — the code is correct but does not match a convention (off-scale
 *     spacing, token bypass, missing JSDoc). Not the bottom of a defect ladder —
 *     a separate class.
 */
export type Severity = 'critical' | 'severe' | 'high';

/** Rank order, high → low. Used for ordering, `minSeverity` filters, and `--fail-on`. */
export const SEVERITY_RANK: Record<Severity, number> = { critical: 3, severe: 2, high: 1 };

/** Every severity, in urgency order (highest first). */
export const SEVERITIES: Severity[] = ['critical', 'severe', 'high'];

/**
 * Spec 54 R3 — the blocking gate is a fixed all-three set. There is no
 * configurable gate and nothing below `high`: every level still blocks (the
 * recalibration re-labels the bottom tier, it does not stop it from gating).
 * `excludeFromGate` scopes files *out* of the gate; that is a scope decision, not
 * a severity re-label.
 */
export const BLOCKING_SEVERITIES: ReadonlySet<Severity> = new Set(SEVERITIES);

/**
 * Output formats a finished audit can be rendered to; passed to
 * `generateReport` (reporting/reportGenerator.ts) to pick the HTML, JSON, CSV
 * or SARIF writer.
 */
export type ReportFormat = 'html' | 'json' | 'csv' | 'sarif';

/**
 * Where a component renders (client, server, or not determined), as recorded on
 * a `ComponentAnalysis`.
 */
export type RenderType = 'client' | 'server' | 'unknown';

/**
 * How a component fetches its data (server side, client side, or not at all),
 * as recorded on a `ComponentAnalysis`.
 */
export type DataFetchingMethod = 'server' | 'client' | 'none';

/**
 * One database query found in source: its kind, the tables it touches, its
 * line, and optional join, complexity and organization-filter flags. Listed in
 * `DataAccessPattern.queries`.
 */
export interface QueryInfo {
  type: string;
  tables: string[];
  line: number;
  hasJoins?: boolean;
  complexity?: 'simple' | 'moderate' | 'complex';
  hasOrganizationFilter?: boolean;
}

/**
 * Spec 37 R1 — the structured next action a gating finding carries.
 *
 * A resolution is not prose appended to the message: consumers route on
 * `action`, and every field it names (symbols/files/lines) is something the
 * analyzer already computed. Where an analyzer cannot produce one for a given
 * occurrence, it emits the finding non-blocking (Spec 36 R6) and records the
 * gap rather than inventing a plan.
 */
export interface Resolution {
  /** Machine-actionable verb the consumer routes on (e.g. `split-class`, `parameterize`). */
  action: string;
  /** One-sentence specific next step naming concrete symbols/files/lines. */
  summary: string;
  /** Concrete symbols the analyzer identified. */
  symbols?: string[];
  /** Concrete files the analyzer identified. */
  files?: string[];
  /** Concrete lines the analyzer identified. */
  lines?: number[];
}

/**
 * Audit scope applied to a result.
 * - `full` – a complete audit (scope was `all`)
 * - `scoped` – audit was scoped to a subset of files; the result does NOT
 *   replace the most recent full-audit result in storage.
 */
export type AuditResultScope = 'full' | 'scoped';

/**
 * One finding an analyzer reports: the file and position, the canonical rule
 * ID, severity, message, and the identity fields the fingerprint, baseline,
 * dismissals and gate read. Every analyzer result carries a list of these in
 * `AnalyzerResult.violations`.
 */
export interface Violation {
  file: string;
  /** The canonical rule ID this violation represents (one emitter per ID — see ruleRegistry). */
  rule: string;
  line?: number;
  column?: number;
  severity: Severity;
  message: string;
  details?: string | Record<string, any>;
  snippet?: string;
  suggestion?: string;
  /** Path profile that matched this file (last matching profile wins). */
  profile?: string;
  /**
   * Reachability score for the finding's file — 1.0 = framework entry point
   * (live), 0.5 = imported by another file (live), 0.0 = referenced by nothing
   * (dead code). Derived from the phase `reachability` fact (reverse import
   * adjacency + package entry points) and used to rank findings within a
   * severity tier: dead code sinks, live code rises.
   */
  reachability?: number;

  // ── Identity-bearing fields (previously leaked via [key: string]: any) ──
  /**
   * Analyzer bucket this finding belongs to. Component 1 of the fingerprint
   * tuple (`buildFingerprintInput`, fingerprint.ts) — keys SARIF
   * `partialFingerprints`, every baseline entry, and every dismissal. Stamped
   * by the auditRunner normalization block from the result key, and
   * intentionally diverges from `AnalyzerResult.analyzerName` via
   * `analyzerFieldOverride` (`data-access-org-filter` → `'data-access'`).
   * Load-bearing: do not rename, remove, or "finish" into `analyzerName` — it
   * would re-key every finding.
   */
  analyzer?: string;
  /**
   * Rule-identity fallback for SARIF `resolveRuleId` — precedence 4, after
   * `rule` → `principle` → `details.rule` and before `schemaType` →
   * `violationType`. The legacy rule-identity field carried by the DRY, Data
   * Access, and Dependency Graph analyzers (see `resolveRuleId`).
   */
  type?: string;
  /** Alternate suggestion field — prefer `suggestion`. */
  recommendation?: string;
  /** Scratch flag for diff/new detection. */
  new?: boolean;
  /**
   * Spec 36 R4 — true when the file matched a path profile that excludes it
   * from the blocking gate. The finding still appears in reports at its real
   * severity; it is simply never blocking. This replaces the removed
   * `severityCap` soften-in-place mechanism.
   */
  gateExcluded?: boolean;
  /**
   * Spec 57 — true when a committed dismissal matches this finding's
   * fingerprint. A dismissed finding never blocks the gate, but it is still
   * counted in `summary.totalViolations` — dismissal never silently reduces the
   * total; the reduced count is reported separately as `summary.dismissed`.
   */
  dismissed?: boolean;
  violationType?: string;
  /**
   * Spec 68 §7 — one symbol. The single identity-bearing symbol field, set by
   * the processor/analyzer that located the finding. The pre-§7 symbol-bearing
   * fields (`functionName`, `className`, `componentName`, `methodName`,
   * `hookName`, `interfaceName`, `name`, `enclosingSymbol`) are consolidated
   * here. See `extractSymbol` (symbols.ts).
   */
  symbol?: string;
  principle?: string;
  /** Estimated effort to fix (e.g. "5min", "1h"). */
  estimatedEffort?: string;
  /** Cross-domain: coverage basis (measured, static-reach, etc.). */
  basis?: string;
  /** Invariant rule: banned import specifier. */
  importSpecifier?: string;
  /** Schema violation type (also on SchemaViolation, read via base in SARIF). */
  schemaType?: string;
  /** Violation category (e.g. "security", "architecture", "style"). */
  category?: string;
  /** Source format for migration/compat violations. */
  sourceFormat?: string;
  /** Callee function/symbol name for call-graph violations. */
  callee?: string;
  /** Caller function/symbol name for call-constraint violations. */
  caller?: string;
  /** Suggested fix — either a string description or a structured {oldText, newText} patch. */
  fix?: string | { oldText: string; newText: string };
  /**
   * Spec 37 R1 — structured next action for a finding the rule can make
   * actionable. Present when the rule is `resolvable` and computed a next step;
   * absent otherwise. Every rule gates (Spec 45 R1), but a rule that cannot
   * name a resolution still blocks and records the gap.
   */
  resolution?: Resolution;
}

/**
 * A coverage diagnostic — a per-occurrence record that the analyzer could not
 * *see* a region of the code, as distinct from a {@link Violation}, which says
 * the code is wrong. Diagnostics are never blocking: the gate only ever reads
 * violations. They are surfaced (counted, with file + line) in the report's
 * coverage section and in the `metadata.diagnostics` channel alongside
 * `zero-files` / `no-result` ("the tool couldn't do its job").
 */
export interface CoverageDiagnostic {
  /** Owning analyzer (e.g. `schema`, `dependency-graph`). */
  analyzerName: string;
  /** The diagnostic kind — `unresolved-query` / `unresolved-dynamic-import`
   *  (the analyzer couldn't see a region), `partial-table-lifecycle` (a scoped run
   *  read only the scoped files' table usages, so `read-never-written` /
   *  `written-never-read` cannot establish that the other side is absent), or
   *  `config-error` / `engine-error` /
   *  `undefined-class-disabled` (the tool failed or skipped a check), or
   *  `cannot-fire` (a project config could not be read statically — Spec 61 R3),
   *  or `config-key-rejected` (a file-sourced config key was dropped — Spec 61 R1), or
   *  `likely-build-output` (an analyzed file looks minified — a hint pointing at
   *  `excludePaths`, never an exclusion). */
  kind: 'likely-build-output' | 'unresolved-query' | 'unresolved-dynamic-import' | 'partial-table-lifecycle' | 'partial-table-catalog' | 'config-error' | 'engine-error' | 'undefined-class-disabled' | 'undefined-class-not-found' | 'cannot-fire' | 'config-key-rejected';
  /** Human-readable explanation of what could not be resolved. */
  message: string;
  /** File the unresolved construct is in. */
  file: string;
  /** 1-based line of the unresolved construct. */
  line: number;
  /** Kind-specific detail (e.g. `{ identifier }` or `{ expression }`). */
  details?: Record<string, unknown>;
}

/**
 * Per-rule coverage classification — emitted on every audit.
 * Derived coverage (Spec 68 §8): a rule's `needs` declaration is the whole
 * story. @see phase/coverage.ts
 */
export type RuleCoverageState = 'fired' | 'clean' | 'notApplicable' | 'unsupported' | 'cannot-fire' | 'incomplete';

/**
 * Coverage verdict for one rule on one audit run: which analyzer owns it, its
 * `RuleCoverageState`, how many findings it produced, and why it did not run
 * when it did not. Listed in `AuditResult.metadata.coverage`.
 */
export interface RuleCoverage {
  ruleId: string;
  analyzer: string;
  state: RuleCoverageState;
  /** Violation count for this rule (0 for notApplicable/incomplete/clean/cannot-fire). */
  count: number;
  /** For notApplicable: what input was missing. For unsupported: which present
   *  language the rule does not cover yet. For cannot-fire: why the rule is
   *  broken in the tool (a declared fact has no producer for its format). For
   *  incomplete, and for fired when some files' facts were missing (the count
   *  is then a floor): which declared fact was missing for which files. */
  reason?: string;
  /** For unsupported: the present languages the rule does not cover yet. */
  uncoveredLanguages?: string[];
}

/**
 * Spec 60 R1 — per-module test-coverage classification, computed off the
 * file-level import edges (`importersOf`) rather than `function_dependencies`.
 *
 * A non-test source module is `tested` (a test file imports it directly),
 * `untested-live` (imported by something, or a framework entry point), or
 * `untested-dead` (imported by nothing and not an entry point). `untestedDead`
 * is the *post*-exception dead count — entry points (filename heuristic +
 * package-manifest entries) are pulled out of the dead bucket; `deadPreException`
 * is the count before that exception, and `deadDrop` attributes the difference.
 */
export interface TestCoverageReport {
  tested: number;
  untestedLive: number;
  /** Post-exception dead count — entry points excluded. */
  untestedDead: number;
  /** tested + untestedLive + untestedDead (non-test source modules). */
  total: number;
  /** Empty-importers count before the entry-point exception was applied. */
  deadPreException: number;
  /** = untestedDead. Present for an explicit pre/post pairing in the report. */
  deadPostException: number;
  /** deadPreException - deadPostException (the entry points exempted from dead). */
  deadDrop: number;
  /** The entry points exempted from the dead bucket, attributed by kind. */
  entryPointExemptions: Array<{ file: string; kind: 'entry-point' | 'package-entry' }>;
  testedFiles: string[];
  untestedLiveFiles: string[];
  untestedDeadFiles: string[];
}

/**
 * Spec 60 R3 — a cluster of unreferenced modules that share a basename across
 * sibling directories (e.g. three `services.ts` across `reports` folders).
 */
export interface DeadCluster {
  basename: string;
  count: number;
  files: string[];
}

/**
 * Spec 60 R2 — one size measure's distribution over a corpus. `maxEntry` annotates
 * the tail (largest sample) with its entity type and file type so a reader can
 * tell a reducer (function) from a mega-component (class).
 */
export interface SizeDistribution {
  measure: 'function-length' | 'parameter-count' | 'complexity' | 'class-size' | 'interface-size';
  /** The exact population `count` enumerates, so the denominator is defined when
   *  the number is read later. Function-like measures are "named functions +
   *  methods, anonymous excluded"; class/interface-size are "all classes"/"all
   *  interfaces". */
  population: string;
  count: number;
  median: number;
  p95: number;
  max: number;
  maxEntry?: { entityType: string; fileType: string; file: string; name: string };
  /** Tail entries (value ≥ p95, capped) annotated so a reader can tell a reducer
   *  from a mega-component. */
  tail?: Array<{ value: number; entityType: string; fileType: string; file: string; name: string }>;
}

/**
 * Spec 33 Item 14 — per-rule input presence, computed once per pipeline run.
 *
 * A rule's `input` (see {@link RuleRegistryEntry.input}) names one or more input
 * sources: the literal `'files'` (the analyzer ran on ≥1 parsed source file), a
 * fact-key (a visitor/reducer name whose per-file facts were non-empty this run),
 * or an index table (a table that held ≥1 row when coverage was built).
 *
 * Legacy per-rule input presence — superseded by derived coverage (Spec 68 §8),
 * which resolves a zero-violation rule to `clean` / `notApplicable` / `cannot-fire`
 * / `incomplete` from its `needs` declaration, not a hand-maintained `input` list.
 */
export interface InputPresence {
  /** Fact-keys (visitor/reducer names) that emitted ≥1 non-empty per-file fact this run. */
  factKeys: string[];
  /** Index tables that contained ≥1 row at coverage-build time. */
  indexTables: string[];
}

/**
 * Discriminable status union for pipeline consumers.
 * `visitor-ran` → visitor result with filesProcessed.
 * `reducer-ran` → reducer/derived-reducer result with factsConsumed.
 * `notRun` → analyzer was skipped or errored.
 */
export interface AnalyzerVisitorStatus {
  status: 'visitor-ran';
  filesProcessed: number;
}

/**
 * `AnalyzerStatus` variant for a stage-3/4 reducer that ran, with the number of
 * facts it consumed.
 */
export interface AnalyzerReducerStatus {
  status: 'reducer-ran';
  factsConsumed: number;
}

/**
 * `AnalyzerStatus` variant for an analyzer that was skipped or errored, with
 * the reason. Distinct from a run that found nothing.
 */
export interface AnalyzerNotRunStatus {
  status: 'notRun';
  reason: string;
}

/**
 * How an analyzer's run went: a visitor that ran, a reducer that ran, or one
 * that did not run. Carried on every `AnalyzerResult.status` so "not run" is
 * never mistaken for "ran and found zero".
 */
export type AnalyzerStatus = AnalyzerVisitorStatus | AnalyzerReducerStatus | AnalyzerNotRunStatus;

/**
 * What one analyzer returns for an audit run: its findings, run time, run
 * status, per-file errors, coverage diagnostics and optional metrics.
 * `AuditResult.analyzerResults` maps analyzer names to these.
 */
export interface AnalyzerResult {
  violations: Violation[];
  executionTime: number;
  status: AnalyzerStatus;
  analyzerName: string;
  errors?: Array<{ file: string; error: string }>;
  /** Per-occurrence coverage diagnostics (non-blocking). */
  diagnostics?: CoverageDiagnostic[];
  /** Arbitrary metrics bag — used by cross-domain, visualizations, etc. */
  metrics?: Record<string, unknown>;
}

/** A file that was successfully parsed into an AST by a LanguageAdapter. */
export interface ParsedFileASTTuple {
  kind: 'parsed';
  file: string;
  ast: unknown;
  adapter: unknown;
  sourceCode: string;
}

/** A file with no matching LanguageAdapter — included as raw source for visitors
 *  that declare support for its extension (e.g. .sql, .toml, .prisma, .json). */
export interface RawFileASTTuple {
  kind: 'raw';
  file: string;
  ast: null;
  adapter: null;
  sourceCode: string;
}

/**
 * One file streamed from stage 1 to the stage-2 visitors: either parsed by a
 * language adapter or passed through as raw source.
 */
export type FileASTTuple = ParsedFileASTTuple | RawFileASTTuple;

/** Context passed to per-file visitors in stage 2. */
export interface VisitorContext {
  projectRoot: string;
  filePath: string;
  config: Record<string, unknown>;
  abortSignal?: AbortSignal;
  /** The file is taken out of analysis by a path profile (`excludeFromAnalysis`):
   *  only a visitor that `feedsInvariants` sees it, to give the invariants what
   *  they read, which ignore path profiles. */
  analysisExcluded?: boolean;
}

/** Context passed to reducers in stages 3 and 4. */
export interface ReducerContext {
  projectRoot: string;
  config: Record<string, unknown>;
  indexHandle?: IndexHandle;
  abortSignal?: AbortSignal;
  /** On-demand source reader — lets reducers pull file text lazily instead of
   *  retaining every file's full source as a fact through stage 4. */
  readSource?: (filePath: string) => string | undefined;
  /** True when this run is scoped (changed/path-filtered), not a full audit. */
  isScoped?: boolean;
}

/** Return type from stage-2 visitor visit(). */
export interface VisitorResult {
  violations: Violation[];
  facts: Record<string, unknown>;
  indexFacts?: IndexFactsEntry[];
  /** Per-occurrence coverage diagnostics (non-blocking). Collected into
   *  `metadata.diagnostics` by the pipeline. */
  diagnostics?: CoverageDiagnostic[];
}

/** Return type from stage-3/4 reducer reduce(). */
export interface ReducerResult {
  violations: Violation[];
  facts: Record<string, unknown>;
  factsConsumed?: number;
  /** When set, the pipeline records this reducer as notRun with this reason
   *  instead of reducer-ran. Used for runtime auto-disable (e.g. invariants
   *  with no rules configured). */
  notRunReason?: string;
  /**
   * File paths this reducer read *directly* (not via the `readSource` closure,
   * which the pipeline already instruments). The pipeline unions these into the
   * run's consumed set for Spec 44 reclassification. Reducers that read through
   * `context.readSource` do not need to report here.
   */
  consumedFiles?: string[];
  /** Per-occurrence coverage diagnostics (non-blocking). Collected into
   *  `metadata.diagnostics` by the pipeline. */
  diagnostics?: CoverageDiagnostic[];
}

/** Per-file visitor — runs on every AST in stage 2. */
export interface Stage2Visitor {
  name: string;
  stage: 'visitor';
  /** File extensions this visitor consumes (e.g. ['.ts', '.tsx']).
   *  Undefined = backward-compat: receives all parsed tuples, skips raw tuples.
   *  Set to e.g. ['.sql'] to receive raw tuples for .sql files. */
  extensions?: string[];
  /** The visitor supplies facts the invariants read (imports, exports), so it
   *  also runs on a file a path profile takes out of analysis, with
   *  `context.analysisExcluded` set: invariants ignore path profiles. */
  feedsInvariants?: true;
  visit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string): Promise<VisitorResult>;
  getRuleIds(): string[];
  defaultConfig: Record<string, unknown>;
  description: string;
  category: string;
}

/** Corpus reducer — accumulates facts in stage 3. Consumes only from stage 2 visitors. */
export interface Stage3Reducer {
  name: string;
  stage: 'reducer';
  reduce(allFacts: Readonly<Record<string, unknown>>, context: ReducerContext): Promise<ReducerResult>;
  getRuleIds(): string[];
  consumes: string[];
  defaultConfig: Record<string, unknown>;
  description: string;
  category: string;
}

/** Derived reducer — reduces over stage 3 reducers + stage 2 visitors in stage 4.
 *  Spec 68 §15 — `consumes` is deleted: the phase model derives fact dependencies
 *  from producer declarations, not a hand-maintained string array. */
export interface Stage4Reducer {
  name: string;
  stage: 'derivedReducer';
  reduce(allFacts: Record<string, unknown>, context: ReducerContext): Promise<ReducerResult>;
  getRuleIds(): string[];
  defaultConfig: Record<string, unknown>;
  description: string;
  category: string;
}

/**
 * DB handle abstraction for reducers.
 * Reducers call query/count/tableHasRows instead of opening CodeIndexDB directly.
 */
export interface IndexHandle {
  query(sql: string, params?: unknown[]): unknown[];
  count(table: string): number;
  tableHasRows(table: string): boolean;
  run(sql: string, params?: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  exec(sql: string): void;
  getMeta(key: string): unknown;
  getUntestedTopDecile(decile: number): unknown[];
  rawDb?: unknown;
}

/** Deferred DB write record collected in stage 2, persisted post-pipeline. */
export interface IndexFactsEntry {
  table: string;
  data: Record<string, unknown>;
  conflictKey?: string;
}

/** Pipeline configuration passed to runPipeline(). */
export interface PipelineConfig {
  projectRoot: string;
  visitors?: Stage2Visitor[];
  /** Called once per parsed file in stage 2, while its parse is alive, after
   *  the visitors: another pass (the phase model) reads the same parse here
   *  instead of parsing the file again. A throw is logged and ignored — that
   *  pass then parses the file itself. */
  onParsedFile?: (file: string, sourceCode: string, ast: unknown, adapter: unknown) => Promise<void>;
  reducers?: Stage3Reducer[];
  derivedReducers?: Stage4Reducer[];
  explicitFiles?: string[];
  /**
   * Namespaced analyzer configs.
   * Each key is an analyzer name, value is its config bag.
   * The `_infra` key holds shared infrastructure config (projectRoot,
   * pathProfiles, _provenanceTiming) that every visitor/reducer receives alongside its
   * own namespace.
   */
  config?: Record<string, Record<string, unknown>>;
  /**
   * Optional hook that fires after Stage 2 visitors complete and before Stage 3
   * reducers run. Used for DB setup that depends on Stage 2 output (e.g.
   * rebuilding function_calls from the functions table, mining conventions).
   */
  onStage2Complete?: (ctx: { allFacts: Map<string, Record<string, unknown>> }) => Promise<void>;
  abortSignal?: AbortSignal;
  progressCallback?: (progress: AuditProgress) => void;
  isScoped?: boolean;
  /** Spec 44: file accounting accumulator owned by the run. */
  fileAccounting?: FileAccounting;
  /**
   * Spec 44: file paths consumed outside stage 2's visitors (the phase model's
   * read of each text-only file — markup, SQL, env — at the end of stage 2). The
   * pipeline unions these with the paths it observed `readSource` consume, then
   * reclassifies any stage-2 `no adapter`/`no visitor matched` drop in the union
   * as `partially analyzed`.
   */
  consumedFilePaths?: string[];
}

/**
 * Spec 31 — orphan files (no language adapter, e.g. `.sql` data dumps) larger
 * than this are not materialized into a `sourceCode` string during stage 1.
 * The consuming visitor streams them on demand instead, avoiding OOM on e.g. a
 * 257 MB `snapshots/data.sql`. Real migrations/schemas are orders of magnitude
 * below this; only data dumps cross it.
 */
export const MAX_ORPHAN_SOURCE_BYTES = 8 * 1024 * 1024; // 8 MB

/**
 * Spec 44 — File Accounting. The eight named reasons a file can be dropped from
 * analysis. Every touched file lands in exactly one terminal state: `analyzed`
 * (reached >= 1 stage-2 visitor), `partially analyzed` (dropped at stage 2 as
 * `no adapter` / `no visitor matched` but still reached by a stage-3/4 layer),
 * or `dropped` (with one of these reasons). Reason 8 (`unsupported dialect`) is
 * a sub-layer: a style-level unread source that does NOT affect the file-level
 * `analyzed + partiallyAnalyzed + dropped === touched` balance.
 */
export type FileDropReason =
  | 'directory pruned'
  | 'extension not known'
  | 'no adapter'
  | 'parse failed'
  | 'no visitor matched'
  | 'size threshold'
  | 'path profile excluded'
  | 'unsupported dialect'
  /** Analyzed, but some enabled rules declare the file's language unsupported
   *  (not covered yet), so only part of the rule set examined it. */
  | 'language not covered by every rule';

/** One dropped file in the per-reason lists (everything except the filePath). */
export interface FileAccountingFileEntry {
  filePath: string;
  /** True when the file was dropped at stage 2 (`no adapter` / `no visitor
   *  matched`) yet still *consumed* (read) by a later layer — the phase model
   *  reads each text-only file, stage-3 reducers pull source via
   *  `readSource`. Such a file is "partially analyzed": reached by some layer,
   *  not others, regardless of whether it happened to produce findings. The drop
   *  reason still explains why it wasn't *fully* analyzed. */
  partial?: boolean;
  /** Reason 1: the matched directory name (e.g. `docs`) and the rule that
   *  pruned it (e.g. `DEFAULT_EXCLUDED_DIRS` or a user glob). */
  directory?: string;
  rule?: string;
  /** Reason 2: the extension that was skipped (e.g. `.mdx`). */
  ext?: string;
  /** Reason 2 sub-classification: a known source extension that was not in the
   *  discovery set, vs. an entirely unknown extension. */
  kind?: 'known-but-not-discovered' | 'unknown';
  /** Reason 7: the matched path profile name. */
  profile?: string;
  /** Reason 8: why the embedded style dialect could not be read. */
  reason?: string;
  /** Reason 6: the size of the oversized file in bytes. */
  bytes?: number;
}

/** Spec 44 — per-run file accounting summary (surfaced in metadata). */
export interface FileAccountingSummary {
  /** Every candidate file the discovery walk enumerated plus every dropped file. */
  touched: number;
  /** Files whose tuple reached >= 1 stage-2 visitor. */
  analyzed: number;
  /** Files dropped at stage 2 (`no adapter` / `no visitor matched`) that still
   *  produced findings at a later layer — "partially analyzed". Included in
   *  `reasons` under their drop reason with `partial: true` on each file entry. */
  partiallyAnalyzed: number;
  /** Files dropped with one of the eight reasons (never reached any layer). */
  dropped: number;
  /** Aggregate infrastructure-directory prunes (not per-file — node_modules is
   *  not enumerable at scale). `directories` is a directory-basename match
   *  count, NOT a file count (Spec 45 R3): `node_modules: 2` means two
   *  directories matched (`./node_modules` and `./infra/node_modules`), not two
   *  files. Sorted by directories desc, then directory asc. */
  infraPruned: Array<{ directory: string; rule: string; directories: number }>;
  /** Per-reason file lists (complete in the JSON report). */
  reasons: Partial<Record<FileDropReason, { count: number; files: FileAccountingFileEntry[] }>>;
}

/** Pipeline output — merged results from all four stages. */
export interface PipelineResult {
  analyzerResults: Record<string, AnalyzerResult>;
  metadata: {
    auditDuration: number;
    filesAnalyzed: number;
    stageTiming: Record<string, number>;
    scoped?: boolean;
    diagnostics?: Array<{ analyzerName: string; kind: string; message: string; file?: string; line?: number; details?: Record<string, unknown> }>;
    coverage?: RuleCoverage[];
    /** Spec 29: Per-table provenance catalog from schema reducer */
    tableCatalog?: Array<{ table: string; sources: Array<{ table: string; tier: string; sourceFile?: string; description?: string }> }>;
    /** Spec 31: oversized orphan files skipped by stage-1 streaming. Surfaced in
     *  metadata (not violations) so baseline counts are preserved. */
    skippedFiles?: Array<{ filePath: string; bytes: number; reason: string }>;
    /** Spec 32: files that failed to parse (or to be read) during stage 1, with
     *  the reason. A non-empty list means the audit was incomplete — consumers
     *  must surface it and exit non-zero rather than report a plausible-but-wrong
     *  result. */
    unparsedFiles?: Array<{ filePath: string; reason: string }>;
    /** Spec 43 R5 follow-up: extensions present on disk that discovery skipped
     *  (not in the discovery extension set). Informational — surfaces "what isn't
     *  being analyzed here" rather than silently dropping unlisted extensions at
     *  discovery. Sorted by count descending. */
    skippedExtensions?: Array<{ ext: string; count: number }>;
    /** Spec 33 Item 14: per-rule input presence snapshot (legacy pipeline
     *  metadata). Derived coverage (Spec 68 §8) supersedes it. */
    inputPresence?: InputPresence;
    /** Spec 38 R2: per-rule wall-clock timing, slowest first, gating path only.
     *  Present only when CODE_AUDITOR_RULE_TIMING=1. */
    ruleTiming?: Array<{ ruleId: string; totalMs: number; calls: number }>;
    /** Spec 39: per-rule derived applicability evaluated over the pipeline's
     *  computed inputs (legacy pipeline metadata). Derived coverage (Spec 68 §8)
     *  supersedes it. */
    ruleApplicability?: Array<{ ruleId: string; applicable: boolean; reason?: string; kind?: 'notApplicable' | 'cannot-fire' }>;
    /** Spec 44: per-file accounting (analyzed vs. dropped, with reasons). */
    fileAccounting?: FileAccountingSummary;
    /** Spec 60 R1: per-module tested/untested/dead classification. */
    testCoverage?: TestCoverageReport;
    /** Spec 60 R3: unreferenced modules clustered by basename. */
    deadClusters?: DeadCluster[];
    /** Spec 60 R2: per-size-measure distributions (median/p95/max). */
    sizeDistributions?: SizeDistribution[];
  };
  indexFacts?: IndexFactsEntry[];
}

/**
 * Basic options for an audit run: which paths and extensions to include or
 * exclude, the minimum severity to report, index-only mode, output directory,
 * verbosity and config file. `AuditRunnerOptions` extends it with the runner's
 * own settings.
 */
export interface AuditOptions {
  includePaths?: string[];
  excludePaths?: string[];
  /** See ProjectFileConfig.excludeGenerated. Undefined means true. */
  excludeGenerated?: boolean;
  fileExtensions?: string[]; // Override file extensions to analyze
  minSeverity?: Severity;
  /** Spec 68 §15 — run the index-only harness (no analysis phases). Replaces the
   *  deleted `enabledAnalyzers: []` "select nothing" idiom. */
  indexOnly?: boolean;
  outputDir?: string;
  verbose?: boolean;
  configFile?: string;
  unusedImportsConfig?: {
    checkLevel?: 'function' | 'file';
    includeTypeOnlyImports?: boolean;
    ignorePatterns?: string[];
  };
}

/**
 * Callback an analyzer calls to report progress (files done out of total, the
 * analyzer, and optionally the current file and phase). The fourth argument of
 * an `AnalyzerFunction`.
 */
export interface ProgressCallback {
  (progress: {
    current: number;
    total: number;
    analyzer: string;
    file?: string;
    phase?: string;
  }): void;
}

// Pure functional analyzer type
/**
 * Signature of a standalone analyzer: takes the files, its config, audit
 * options and an optional progress callback, and resolves to an
 * `AnalyzerResult`. The invariants analyzer (`analyzeInvariants`) conforms to
 * it.
 */
export type AnalyzerFunction = (
  files: string[],
  config: any,
  options?: AuditOptions,
  progressCallback?: ProgressCallback
) => Promise<AnalyzerResult>;

/**
 * Headline totals for an audit run: file and finding counts, per-severity and
 * per-category counts, top issues, a per-analyzer rollup, dismissed and held-
 * out counts, and the unproven-site totals. Stored as `AuditResult.summary` and
 * shown at the top of reports.
 */
export interface AuditSummary {
  totalFiles: number;
  totalViolations: number;
  criticalIssues: number;
  severe: number;
  high: number;
  violationsByCategory: Record<string, number>;
  topIssues: Array<{ type: string; count: number }>;
  /**
   * Spec 69 §10 R4 — per-analyzer rollup of the run's findings and coverage.
   * `unprovenSites` is the count of query-shaped call sites whose DB receiver
   * could not be resolved to a handle or a provable non-handle (the §10
   * `cannot-fire` surface); those sites are the ones table-reference and
   * data-access rules may have under-reported on.
   */
  byAnalyzer: Record<string, {
    violations: number;
    filesProcessed: number;
    fatalErrors: number;
    unprovenSites: number;
  }>;
  /**
   * Spec 57 — number of findings cleared by a committed dismissal. Reported
   * alongside `totalViolations` ("43 findings, 3 dismissed"), never subtracted
   * from it. Absent/0 when no dismissals apply.
   */
  dismissed?: number;
  /**
   * Spec 69 §10 R4 follow-up — the corpus-wide site-level cannot-fire total
   * (sum of `byAnalyzer[].unprovenSites`), so the report headline can state
   * findings, unproven sites, and held-out readings together.
   */
  unprovenSites: number;
  /**
   * Spec 69 §10 R4 (K9) — the site-level cannot-fire surface broken down by the
   * *rule* each unproven site renders unreadable, with the cause. `byAnalyzer`
   * answers "which analyzer produced these?"; this answers "which rule may have
   * under-reported?" — the missing discriminant the 465 raw total hid. A site
   * affects every rule in its `affectedRules` list (one unparseable SQL string
   * blanks `unknown-table`, `stale-table-reference` *and*
   * `table-naming-convention`), so a rule's `count` is the number of unproven
   * sites that could have produced a finding under it, and `causes` tallies
   * which of the three emission paths (`parse-failure`,
   * `dialect-undetermined`, `unresolved-import`, `unproven-receiver`) drove
   * them.
   */
  unprovenSitesByRule: Record<string, {
    count: number;
    causes: Record<string, number>;
  }>;
  /**
   * Number of readings excluded from the blocking gate by a path profile
   * (the built-in "scripts-and-tests" profile, or any user profile with
   * `excludeFromGate`). Named "held out by profile" in the headline — these
   * findings still count in `totalViolations` but do not block the gate.
   */
  heldOut: number;
}

/**
 * Every finding in an audit result, across its analyzers, in analyzer order.
 * @param result - The audit result.
 * @returns The findings.
 */
export function allViolations(result: Pick<AuditResult, 'analyzerResults'>): Violation[] {
  return Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);
}

/**
 * The full result of one audit run: when it ran, the summary, every analyzer's
 * result, recommendations, and run metadata (timing, scope, coverage, baseline,
 * file accounting and more). Returned by the audit runner and consumed by
 * reports, the gate and storage.
 */
export interface AuditResult {
  timestamp: Date;
  summary: AuditSummary;
  analyzerResults: Record<string, AnalyzerResult>;
  recommendations: Recommendation[];
  metadata: {
    auditDuration: number;
    /** CPU time (user + system) the audit consumed, in ms — the load-independent
     *  counterpart to `auditDuration` (wall clock). The gate-budget check asserts
     *  on this so a slow *rule* is caught while a slow *machine* is not. */
    auditCpuMs?: number;
    /** Directive J — the number of distinct receiver resolutions the phase
     *  pipeline performed (the `handleVerdictCache` size after the pass). This is
     *  the deterministic-work proxy the gate-budget check asserts on: a fixed file
     *  folds `identifyHandle` a fixed number of times regardless of machine load,
     *  so a regression that re-derives provenance or widens the candidate set
     *  moves this count deterministically, where CPU time only jitters. */
    receiverResolutions?: number;
    filesAnalyzed: number;
    analyzersRun: string[];
    /** Absolute paths of every file this run analyzed. Populated for scoped
     *  runs; the `changed` command feeds it to the diff gate (Spec 36 R2). */
    analyzedFiles?: string[];
    configUsed?: AuditOptions;
    collectedFunctions?: FunctionMetadata[]; // Functions collected during audit
    fileToFunctionsMap?: Record<string, FunctionMetadata[]>; // Functions per file for sync
    scope?: AuditResultScope; // Whether this was a full or scoped audit
    /** Milliseconds spent inside buildProvenanceContext() across all files (Spec 21 — hook-latency measurement). */
    provenanceResolutionMs?: number;
    /** Blast radius impact for changed functions (Spec 14 R6 — scoped audits only). */
    blastRadius?: BlastRadiusImpact;
    /** Zero-files / missing-result diagnostics plus per-occurrence coverage
     *  diagnostics (unresolved SQL/specifier). Non-blocking — see CoverageDiagnostic. */
    diagnostics?: Array<{analyzerName: string; kind: string; message: string; file?: string; line?: number; details?: Record<string, unknown>}>;
    baseline?: {
      present: boolean;
      hash?: string;
      newCount: number;
      fixedCount: number;
      knownCount: number;
      previousKnownCount?: number;
    };
    coverage?: RuleCoverage[];
    /** Spec 29: Per-table provenance catalog from schema reducer */
    tableCatalog?: Array<{ table: string; sources: Array<{ table: string; tier: string; sourceFile?: string; description?: string }> }>;
    /** Spec 31: oversized orphan files skipped by stage-1 streaming. */
    skippedFiles?: Array<{ filePath: string; bytes: number; reason: string }>;
    /** Spec 32: files that failed to parse (or to be read) during stage 1, with
     *  the reason. Non-empty means the audit was incomplete. */
    unparsedFiles?: Array<{ filePath: string; reason: string }>;
    /** Spec 43 R5 follow-up: extensions present on disk that discovery skipped.
     *  Informational — surfaces "what isn't being analyzed here" rather than
     *  silently dropping unlisted extensions at discovery. */
    skippedExtensions?: Array<{ ext: string; count: number }>;
    /** Spec 33 Item 14: per-rule input presence snapshot (legacy pipeline
     *  metadata). Derived coverage (Spec 68 §8) supersedes it. */
    inputPresence?: InputPresence;
    /** Spec 44: per-file accounting (analyzed vs. dropped, with reasons). */
    fileAccounting?: FileAccountingSummary;
    /** Spec 50 R2 — which config layer supplied each size threshold (default,
     *  project-config, project-lint-config, preset:<id>). */
    thresholdSources?: ThresholdSource[];
    /** Spec 60 R1: per-module tested/untested/dead classification. */
    testCoverage?: TestCoverageReport;
    /** Spec 60 R3: unreferenced modules clustered by basename. */
    deadClusters?: DeadCluster[];
    /** Spec 60 R2: per-size-measure distributions (median/p95/max). */
    sizeDistributions?: SizeDistribution[];
    /** Directive H item 2 — candidate sites the migrated rules emitted through
     *  the phase candidate channel, carried out to the CLI for the
     *  `--emit-candidates` artifact writer. Each records the rule id, file,
     *  span, and the disposition the rule assigned (including `clean`). This is
     *  the audit's only dependency on `app/`; nothing here reaches a model. */
    candidates?: readonly {
      ruleId: string;
      file: string;
      span: { line: number; column?: number };
      disposition: string;
    }[];
    /**
     * Directive K10 — what the cache GC collected on this run, so the audit
     * output can state it rather than a silent delete. `removedCliVersions`
     * are superseded `cli/<version>` runtime copies; `removedProjects` are
     * abandoned `projects/<hash>` indexes (each > the age threshold). Absent
     * when the GC removed nothing (or never ran — process-scoped, suppressed
     * under a test harness).
     */
    cacheGc?: {
      removedCliVersions: string[];
      removedProjects: string[];
    };
  };
}

/** Thrown when an in-process audit is stopped via AbortSignal (parent cancel or soft budget). */
export class AuditAbortedError extends Error {
  override readonly name = 'AuditAbortedError';
  /**
   * Create an audit-aborted error.
   *
   * @param message - Error message (defaults to `Audit aborted`).
   */
  constructor(message = 'Audit aborted') {
    super(message);
  }
}

/**
 * Legacy per-file record of a UI component's analysis: render type, error
 * boundary, data fetching, findings, suggestions, imports and exports. Also
 * exported under the alias `PageAnalysis`.
 */
export interface ComponentAnalysis {
  filePath: string;
  renderType: RenderType;
  hasErrorBoundary: boolean;
  dataFetchingMethod?: DataFetchingMethod;
  violations: Violation[];
  suggestions: string[];
  imports: string[];
  exports: string[];
  hasAppShell?: boolean;
  hasPageHeader?: boolean;
}

/**
 * Legacy per-file record of an API route's security analysis: HTTP methods,
 * auth pattern and wrapper, rate limiting, error handling, organization
 * filtering and findings. Also exported under the alias `RouteAnalysis`.
 */
export interface SecurityAnalysis {
  filePath: string;
  httpMethods: string[];
  authPattern?: string;
  authWrapper?: string;
  rateLimiting?: boolean;
  hasErrorHandling: boolean;
  usesStandardResponses?: boolean;
  organizationFiltering?: boolean;
  violations: Violation[];
}

/**
 * A SOLID finding: a `Violation` that names which of the five principles it
 * breaks, with optional class and method names. Re-exported from the package
 * entry point.
 */
export interface SOLIDViolation extends Violation {
  principle: 'single-responsibility' | 'open-closed' | 'liskov-substitution' | 'interface-segregation' | 'dependency-inversion';
  className?: string;
  methodName?: string;
}

/**
 * A duplication finding: a `Violation` with the duplication kind, similarity
 * score, the other locations involved, and duplicate-line metrics. Re-exported
 * from the package entry point.
 */
export interface DRYViolation extends Violation {
  type: 'exact-duplicate' | 'pattern-duplication' | 'similar-logic';
  similarity?: number;
  locations?: Array<{ file: string; line: number }>;
  metrics?: {
    duplicateLines: number;
    totalLines: number;
  };
}

/**
 * Summary of how one file reaches the database: whether it is a component, API
 * or service, which database and tables it uses, the queries found, a
 * performance-risk level, and organization-filter and SQL-injection flags. Re-
 * exported from the package entry point.
 */
export interface DataAccessPattern {
  source: 'component' | 'api' | 'service';
  filePath: string;
  database?: string;
  databaseType?: string;
  tables: string[];
  queries: QueryInfo[];
  performanceRisk: 'low' | 'medium' | 'high';
  hasOrganizationFilter?: boolean;
  hasSqlInjectionRisk?: boolean;
}

/**
 * An auth/security pattern finding: a `Violation` naming the pattern problem
 * (missing or inconsistent auth, missing validation, bypass) and the pattern
 * expected. Also exported under the alias `AuthPatternIssue`.
 */
export interface SecurityPatternIssue extends Violation {
  pattern: 'missing-auth' | 'inconsistent-auth' | 'missing-validation' | 'security-bypass';
  expectedPattern?: string;
}

/**
 * Interface for an object that renders an `AuditResult` as a report string in a
 * given `ReportFormat`. Re-exported from the package entry point; the built-in
 * generator lives in reporting/reportGenerator.ts.
 */
export interface ReportGenerator {
  generate(result: AuditResult, format: ReportFormat): string;
}

/**
 * A suggested improvement attached to an audit result: title, description,
 * priority, effort, category, affected files and an optional example. Listed in
 * `AuditResult.recommendations`.
 */
export interface Recommendation {
  title: string;
  description: string;
  priority: 'high' | 'medium' | 'low';
  effort: 'small' | 'medium' | 'large';
  category: string;
  affectedFiles: string[];
  exampleImplementation?: string;
}

/**
 * A named set of glob paths and the analyzer config overrides applied to files
 * that match them. Listed in `AuditConfig.pathProfiles`; built-in profiles can
 * be replaced by name.
 */
export interface PathProfile {
  /** Unique name for this profile (used in attribution and built-in replacement). */
  name: string;
  /** Glob patterns matching file paths relative to project root. */
  paths: string[];
  /** Analyzer config overrides applied to files matching this profile. */
  overrides: Record<string, unknown>;
  /** Set to false to replace a built-in profile of the same name. */
  builtin?: boolean;
}

/**
 * The project's audit configuration, as read from `.codeauditor.json` and
 * merged with defaults: include/exclude paths, output, severity floor, health
 * threshold, path profiles, per-feature configs and analyzer options.
 */
export interface AuditConfig {
  includePaths?: string[];
  excludePaths?: string[];
  excludeGenerated?: boolean;
  outputDir?: string;
  outputDirectory?: string;
  minSeverity?: Severity;
  /**
   * The health-score pass/fail floor — the config half of the `audit.health` /
   * `audit_health` MCP tools' `threshold` parameter. Precedence: per-call
   * `threshold` arg → this → `DEFAULT_HEALTH_SCORE_THRESHOLD` (70). The removed
   * sibling keys `maxSevere` / `maxCritical` / `maxHigh` are gone for good
   * (vestigial — the severity gate was replaced by "every finding blocks",
   * Spec 54 R3); only `minHealthScore` is restored because it names a live floor.
   */
  thresholds?: {
    minHealthScore?: number;
  };
  /** Per-directory config overrides. Ordered array — later matching profiles win on merge. */
  pathProfiles?: PathProfile[];
  /** Set to false to disable all built-in profiles. */
  builtin?: boolean;
  /** Spec 13 — Churn extraction config. */
  churn?: ChurnConfig;
  /** Spec 13 — Diverging-clone detection config. */
  divergence?: DivergenceConfig;
  /** Spec 15 — Cross-domain analysis config. */
  crossDomain?: CrossDomainConfig;
  // Analyzer-specific configurations
  analyzerOptions?: Record<string, any>;
  /** Per-analyzer config overrides keyed by analyzer namespace (e.g. `solid.maxLinesPerMethod`). */
  analyzerConfigs?: Record<string, any>;
  /** Spec 36 R5 — written justifications for each non-default threshold, keyed `"<analyzer>.<key>"`. */
  rationales?: Record<string, string>;
  /**
   * Spec 60.1 — virtual-module specifiers (exact match) classified as
   * `unresolved-virtual` instead of `internal-broken`. Defaults to `['.blitz']`.
   */
  importVirtualModules?: string[];
  /**
   * Spec 50 — daemon behaviour. The daemon is never a dependency (R2); these
   * keys only tune when it is (optionally) started and how long it lingers.
   */
  daemon?: DaemonConfig;
}

/**
 * The set of keys a `.codeauditor.json` may set, from the config half of the
 * file. Values of this type are untrusted: they originate from a repository
 * that may not be the operator's. (The invariant-rules half — `rules` and
 * `$schema` — is also whitelisted here because `loadConfig` merges both halves
 * into one object; see those fields below.)
 *
 * `scope` is deliberately absent. It was never declared on `AuditConfig`; it
 * reached `execSync(\`git diff --name-only ${ref}\`)` only because `mergeConfig`
 * iterated raw JSON keys. `scope` remains available on `AuditRunnerOptions` for
 * CLI, MCP and programmatic callers, unchanged.
 */
export interface ProjectFileConfig {
  includePaths?: string[];
  excludePaths?: string[];
  /** Leave out files whose header declares them generated
   *  (`// Code generated … DO NOT EDIT.`). Default true. */
  excludeGenerated?: boolean;
  outputDir?: string;
  outputDirectory?: string;
  minSeverity?: Severity;
  thresholds?: AuditConfig['thresholds'];
  pathProfiles?: PathProfile[];
  builtin?: boolean;
  churn?: ChurnConfig;
  divergence?: DivergenceConfig;
  crossDomain?: CrossDomainConfig;
  analyzerOptions?: Record<string, any>;
  analyzerConfigs?: Record<string, any>;
  rationales?: Record<string, string>;
  importVirtualModules?: string[];
  daemon?: DaemonConfig;
  /**
   * Spec 70 R1 — the corpus's named SQL dialect, as a free-form string
   * (`postgresql` | `mysql` | `sqlite`). Normalized to {@link Dialect} (or null)
   * at exactly one point (`normalizeDialect`), then threaded to the data-access
   * analyzer and to DB-receiver resolution. Absent → no dialect is named and the
   * SQL-content facts `cannot-fire` rather than guessing at text. A plain string
   * key, not a path or process sink, so no containment applies.
   */
  databaseType?: string;
  /** Invariant rules — the other half of `.codeauditor.json`, read by the
   *  invariants analyzer via the merged config. Passed through untouched
   *  (validated by `validateRulesConfig`, not the config loader). Not a path
   *  or process sink, so no containment applies. */
  rules?: unknown[];
  /** JSON Schema pointer (editor validation only). Harmless; whitelisted so a
   *  schema pointer is not reported as an unknown key on every audit. */
  $schema?: string;
}

/**
 * The exact set of keys a project file may set. `sanitizeProjectFileConfig`
 * copies only these; every other key is dropped and reported. The
 * exhaustiveness assertion below makes adding a key to `ProjectFileConfig`
 * without adding it here a compile error — a whitelist someone has to remember
 * to update is the same bug with an extra step.
 */
export const PROJECT_FILE_CONFIG_KEYS = [
  'includePaths', 'excludePaths', 'excludeGenerated',
  'outputDir', 'outputDirectory', 'minSeverity',
  'pathProfiles', 'builtin', 'churn', 'thresholds',
  'divergence', 'crossDomain', 'analyzerOptions', 'analyzerConfigs',
  'rationales', 'importVirtualModules', 'daemon', 'databaseType', 'rules', '$schema',
] as const satisfies readonly (keyof ProjectFileConfig)[];

// Compile-time proof the array covers the type exhaustively. Removing a key
// from the array (or adding one to the interface without adding it here)
// changes `_MissingKey` to a non-`never` type, so `true` no longer satisfies
// the check and `tsc --noEmit` fails.
type _MissingKey = Exclude<keyof ProjectFileConfig, typeof PROJECT_FILE_CONFIG_KEYS[number]>;
true satisfies _MissingKey extends never ? true : never;

/**
 * Spec 50 R5 — daemon lifecycle config.
 *
 * `autoStart` (default `false`): NOT IMPLEMENTED — declared, defaulted, and
 * validated, but never read by any entry point. Setting it to `true` is rejected
 * by config validation rather than silently ignored. A daemon is started by
 * `code-audit daemon start`, or by a hook's `changed` when none is running.
 *
 * `idleTimeoutMs` (default 5 min): once its first audit has finished, the daemon
 * exits after this much time with no client contact (a hook's request, a socket or
 * LSP connection). File changes the watcher re-audits are not contact, so a daemon
 * nobody asks never outlives this. Recorded decision: exit-after-inactivity beats
 * a lingering process the user forgot; the next hook or editor request starts it.
 *
 * `seedTimeoutMs` (default 15 min): the longest the first full audit may run. A
 * seed past it is abandoned and recorded as a stall, so hooks report it (naming
 * the project root and how to narrow it) instead of a daemon spinning for days
 * over a root far larger than the project.
 */
export interface DaemonConfig {
  autoStart?: boolean;
  idleTimeoutMs?: number;
  seedTimeoutMs?: number;
}

// Legacy type aliases for backward compatibility
/** Legacy alias for `ComponentAnalysis`, kept for backward compatibility. */
export type PageAnalysis = ComponentAnalysis;
/** Legacy alias for `SecurityAnalysis`, kept for backward compatibility. */
export type RouteAnalysis = SecurityAnalysis;
/** Legacy alias for `SecurityPatternIssue`, kept for backward compatibility. */
export type AuthPatternIssue = SecurityPatternIssue;
// Additional types
/**
 * Alias for `Severity`, kept for callers that use the older name (analyzerUtils
 * and the package exports).
 */
export type SeverityLevel = Severity;
/** Priority of a `Recommendation`: high, medium or low. */
export type RecommendationPriority = 'high' | 'medium' | 'low';

/**
 * Run metadata for an audit: duration, files analyzed, analyzers run, config
 * used, report paths, the schema table catalog, per-stage timing and threshold
 * changes and sources. Re-exported from the package entry point.
 */
export interface AuditMetadata {
  auditDuration: number;
  filesAnalyzed: number;
  analyzersRun: string[];
  configUsed?: AuditOptions;
  reports?: string[];
  /** Spec 29: Per-table provenance catalog from the schema reducer */
  tableCatalog?: Array<{ table: string; sources: Array<{ table: string; tier: string; sourceFile?: string; description?: string }> }>;
  /** Spec 30: Per-stage wall-clock timing for the streaming pipeline */
  stageTiming?: Record<string, number>;
  /** Spec 36 R5 — thresholds the run changed from default, with the delta. */
  thresholdChanges?: Array<{ key: string; defaultValue: unknown; effectiveValue: unknown }>;
  /** Spec 50 R2 — which config layer supplied each size threshold. */
  thresholdSources?: ThresholdSource[];
}

/**
 * Spec 50 R2 — a size threshold and the config layer that supplied its value.
 * Surfaces in audit metadata and `print-config` so a threshold that came from
 * the project's ESLint config (vs. a default or an explicit .codeauditor.json)
 * is named, not archaeology.
 */
export interface ThresholdSource {
  /** Dot-notation key within the analyzer namespace, e.g. `solid.maxLinesPerMethod`. */
  key: string;
  /** The effective value the run used. */
  value: unknown;
  /** Where the value came from: `default`, `project-config`, `project-lint-config`, `preset:<id>`, `path-profile:<name>`. */
  source: string;
  /** The analyzer's runtime default (for the `[differs from default]` display). */
  defaultValue: unknown;
}

/**
 * Options every analyzer accepts: verbose logging and a config file path. Re-
 * exported from the package entry point.
 */
export interface BaseAnalyzerOptions {
  verbose?: boolean;
  configFile?: string;
}

/**
 * Basic facts about a file on disk: its path, size in bytes and last-modified
 * time. Re-exported from the package entry point.
 */
export interface FileInfo {
  path: string;
  size: number;
  lastModified: Date;
}

/**
 * One export of a module: its name, whether it is the default export or type-
 * only, and its line. Re-exported from the package entry point (the language
 * layer has its own `ExportInfo` in languages/types.ts).
 */
export interface ExportInfo {
  name: string;
  isDefault: boolean;
  isTypeOnly: boolean;
  line: number;
}

/**
 * A progress update from a running audit: position out of total, the current
 * analyzer, file, phase and an optional message. Sent to
 * `AuditRunnerOptions.progressCallback`; the daemon uses it to track its seed
 * audit.
 */
export interface AuditProgress {
  current: number;
  total: number;
  analyzer: string;
  file?: string;
  phase?: string;
  message?: string;
}

/**
 * Audit scope — controls which files are analyzed.
 *
 * - `all`       – default; discover and analyze everything
 * - `changed`   – re-parse indexed files and only analyze functions whose
 *                 content_hash differs from stored, plus new/deleted functions
 * - `git:<ref>` – git diff --name-only <ref> (plus untracked), then
 *                 function-level narrowing as in `changed`
 * - `string[]`  – explicit list of file paths/globs (the `files` scope)
 */
export type AuditScope = 'all' | 'changed' | `git:${string}` | string[];

/**
 * Everything the audit runner accepts on top of `AuditOptions`: callbacks,
 * project root, rules override, SQL dialect, analyzer configs, presets, scope
 * and explicit files, path profiles, cancellation, and whether to write the
 * findings ledger.
 */
export interface AuditRunnerOptions extends AuditOptions {
  progressCallback?: (progress: AuditProgress) => void;
  errorCallback?: (error: Error, context: string) => void;
  outputDirectory?: string;
  configName?: string;
  projectRoot?: string;
  /** Invariant rules to run in place of the `rules` in .codeauditor.json
   *  (`conventions propose` checks its candidates this way). */
  rules?: unknown[];
  /**
   * Spec 70 R1 — the corpus's named SQL dialect, as a free-form string
   * (`postgresql` | `mysql` | `sqlite`). Normalized to {@link Dialect} (or null)
   * at exactly one point (`normalizeDialect`), then threaded to the data-access
   * analyzer and to DB-receiver resolution. Absent → no dialect is named and the
   * SQL-content facts `cannot-fire` rather than guessing at text.
   */
  databaseType?: string;
  analyzerConfigs?: Record<string, any>;
  /** Spec 36 R5 — written justifications for non-default thresholds, keyed `"<analyzer>.<key>"`. */
  rationales?: Record<string, string>;
  /** Shareable presets to apply (Spec 38 R4) — resolved by id via `getPreset`. */
  presets?: string[];
  /** Spec 60.1 — virtual-module specifiers (exact match), default `['.blitz']`. */
  importVirtualModules?: string[];
  indexFunctions?: boolean; // Whether to index functions during audit
  /** Cooperative cancel (MCP parent or worker soft budget). Checked between analyzers and on progress. */
  abortSignal?: AbortSignal;
  /** Skip glob discovery; analyze exactly these absolute paths. */
  explicitFiles?: string[];
  /** Audit scope: controls which files are analyzed. Default: 'all'. */
  scope?: AuditScope;
  /** Path profiles from config (Spec-20). */
  pathProfiles?: PathProfile[];
  /**
   * Write the run to the findings ledger on completion (Spec 41). Defaults to
   * true. Forked shard workers set this false: the parent run is the single
   * ledger writer — a worker writing the ledger concurrently contends with the
   * parent's `syncFileIndex` (SQLITE_BUSY) and pollutes `listRuns` with stray
   * `completed` rows.
   */
  writeToLedger?: boolean;
}

// Code Index Types
/**
 * A function as stored in the code index: name, file, line range, language,
 * dependencies, purpose and context text, and optional body and metadata.
 * Collected during audits and synced to the index.
 */
export interface FunctionMetadata {
  name: string;
  filePath: string;
  lineNumber?: number;
  startLine?: number;
  endLine?: number;
  language?: string;
  dependencies: string[];
  purpose: string;
  context: string;
  body?: string;
  metadata?: Record<string, any>;
}

// Enhanced function metadata with additional searchable fields
/**
 * A `FunctionMetadata` with the extra fields code search reads: parameters,
 * return type, JSDoc, type info, complexity, tokens, content hash, and
 * component, call-graph, import-usage and content-match metadata.
 */
export interface EnhancedFunctionMetadata extends FunctionMetadata {
  parameters: Array<{
    name: string;
    type?: string;
    description?: string;
    optional?: boolean;
    defaultValue?: string;
  }>;
  returnType?: string;
  jsDoc?: {
    description?: string;
    examples?: string[];
    tags?: Record<string, string[]>;
  };
  typeInfo?: {
    generics?: string[];
    interfaces?: string[];
    types?: string[];
  };
  complexity?: number;
  tokens?: string[];
  tokenizedName?: string;
  lastModified?: Date;
  body?: string;  // Actual function body content for content search
  content_hash?: string;  // SHA-256 of normalized body for incremental re-audit
  metadata?: {
    // Existing metadata fields
    entityType?: 'function' | 'component';
    componentType?: 'functional' | 'class' | 'memo' | 'forwardRef';
    hooks?: HookUsage[];
    props?: PropDefinition[];
    
    // New dependency fields
    functionCalls?: string[];        // Functions this calls
    calledBy?: string[];            // Functions that call this
    usedImports?: string[];         // Actually used imports
    unusedImports?: string[];       // Imported but not used
    importUsage?: ImportUsageInfo[];
    dependencyDepth?: number;       // Max depth in call chain
    body?: string;                  // Function body content
    
    // Content search fields
    contentMatches?: Array<{ term: string; line: number; column: number }>;  // Matches found during content search
    matchContexts?: Array<{  // Context around matches
      match: { term: string; line: number; column: number };
      context: { before: string[]; line: string; after: string[] };
    }>;
  };
}

// Parsed search query structure
/**
 * A code-search query after parsing: the search terms, quoted phrases, excluded
 * terms, and the filters (path, file type, language, JSDoc, export, complexity,
 * dates, metadata and style operators) plus fuzzy/stemming flags. Produced by
 * the query parser in src/search/ and used by codeIndex/search.ts.
 */
export interface ParsedQuery {
  terms: string[];
  originalTerms?: string[]; // Original terms before synonym expansion
  phrases: string[];
  excludedTerms: string[];
  filters: {
    filePath?: string;
    fileType?: string;
    language?: string;
    hasJsDoc?: boolean;
    isExported?: boolean;
    complexity?: {
      min?: number;
      max?: number;
    };
    dateRange?: {
      start?: Date;
      end?: Date;
    };
    metadata?: {
      entityType?: string;
      componentType?: string;
      hasHook?: string;
      hasProp?: string;
      // New dependency filters
      usesDependency?: string;
      callsFunction?: string;
      calledByFunction?: string;
      dependsOnModule?: string;
      hasUnusedImports?: boolean;
      // Style intelligence operators (Spec 10)
      cssProperty?: string;
      cssValue?: string;
      styleMechanism?: string;
      styleToken?: string;
    };
  };
  fuzzy?: boolean;
  stemming?: boolean;
  searchFields?: string[];
}

/**
 * Options for a code-index search: the query text or a parsed query, filters,
 * strategy, fields to search, metadata/content mode, scoring weights, paging
 * and snippet/highlight flags. Passed to `searchFunctions` and the index's
 * search methods.
 */
export interface SearchOptions {
  query?: string;
  parsedQuery?: ParsedQuery;
  filters?: {
    language?: string;
    filePath?: string;
    hasAnyDependency?: string[];
    fileType?: string;
    hasJsDoc?: boolean;
    isExported?: boolean;
    complexity?: {
      min?: number;
      max?: number;
    };
    dateRange?: {
      start?: Date;
      end?: Date;
    };
    metadata?: {
      entityType?: string;
      componentType?: string;
      hasHook?: string;
      hasProp?: string;
      // New dependency filters
      usesDependency?: string;
      callsFunction?: string;
      calledByFunction?: string;
      dependsOnModule?: string;
      hasUnusedImports?: boolean;
    };
  };
  searchStrategy?: 'exact' | 'fuzzy' | 'semantic';
  searchFields?: Array<'name' | 'jsDoc' | 'parameters' | 'returnType' | 'purpose' | 'context'>;
  searchMode?: 'metadata' | 'content' | 'both';  // New field for content search
  scoringWeights?: {
    nameMatch?: number;
    jsDocMatch?: number;
    parameterMatch?: number;
    purposeMatch?: number;
    contextMatch?: number;
  };
  limit?: number;
  offset?: number;
  includeSnippets?: boolean;
  highlightMatches?: boolean;
}

/**
 * Outcome of registering functions in the code index: whether it succeeded, how
 * many were registered and failed, and per-function errors. Returned by
 * codeIndexService.ts.
 */
export interface RegisterResult {
  success: boolean;
  registered: number;
  failed: number;
  errors?: Array<{ function: string; error: string }>;
}

/**
 * Result of a code-index search: the matching functions with score, highlights
 * and content matches, the total count, the query, execution time, facets and
 * suggestions. Returned by `searchFunctions`.
 */
export interface SearchResult {
  functions: Array<EnhancedFunctionMetadata & {
    score: number;  // Required for relevance ranking
    highlights?: {
      name?: string[];
      jsDoc?: string[];
      parameters?: string[];
      purpose?: string[];
      context?: string[];
    };
    matchedFields?: string[];
    // Content search results
    contentMatches?: Array<{ term: string; line: number; column: number }>;
    matchContexts?: Array<{
      match: { term: string; line: number; column: number };
      context: { before: string[]; line: string; after: string[] };
    }>;
  }>;
  totalCount: number;
  query?: string;
  parsedQuery?: ParsedQuery;
  executionTime: number;
  facets?: {
    languages?: Record<string, number>;
    fileTypes?: Record<string, number>;
    complexityRanges?: Record<string, number>;
  };
  suggestions?: string[];
}

// React Component Types
/**
 * A React component as stored in the code index: a `FunctionMetadata` with
 * component kind, props, hooks, JSX elements and their details, imports, error-
 * boundary and props-validation info, complexity, export flag and full body.
 * Read by the React rules.
 */
export interface ComponentMetadata extends FunctionMetadata {
  entityType: 'component';  // Distinguishes from 'function'
  componentType: 'functional' | 'class' | 'memo' | 'forwardRef';
  /** A lowercase function that returns JSX (`renderCell`): React treats only
   *  capitalised names as components (react.dev), so component-level rules
   *  judge it as a function, while element-level rules still read its JSX. */
  renderHelper?: boolean;
  props?: PropDefinition[];
  hooks?: HookUsage[];
  jsxElements?: string[];  // Direct child elements used
  /** Structured JSX elements with tag name + line + attributes, for per-element
   *  accessibility/performance checks that anchor to the element's own line and
   *  never read markup out of comments/strings. See {@link JsxElementDetail}. */
  jsxElementDetails?: JsxElementDetail[];
  /** JSX elements returned from an array-iterator callback without a `key` prop. */
  unkeyedListElements?: UnkeyedListElement[];
  imports?: ComponentImport[];  // Component dependencies
  hasErrorBoundary?: boolean;
  /** How the component's props are validated, as its language's reader judged it: it takes
   *  none, they are typed, `propTypes` declares them, or nothing does. Absent: not judged. */
  propsValidation?: 'no-props' | 'typed' | 'prop-types' | 'unvalidated';
  complexity?: number;
  isExported: boolean;
  /** Full source text of the component node (untruncated), so per-element
   *  JSX checks (accessibility/performance) can inspect each element's own
   *  attributes rather than a 500-char context window. */
  body?: string;
}

/**
 * One prop a React component declares: its name, type, whether it is required
 * and whether it has a default.
 */
export interface PropDefinition {
  name: string;
  type?: string;
  required: boolean;
  hasDefault: boolean;
}

/**
 * One React hook call inside a component: the hook's name, its line, and
 * whether it is a custom hook.
 */
export interface HookUsage {
  name: string;
  line: number;
  customHook: boolean;
}

/**
 * One import in a component file: local name, module path, default-or-named,
 * and for resolution the candidate files, whether the specifier is bare, and
 * the imported name when it differs. Listed on `ComponentMetadata.imports` and
 * `ComponentScanResult.imports`.
 */
export interface ComponentImport {
  name: string;
  path: string;
  isDefault: boolean;
  /** For a relative specifier: the files it could name, in the language's resolution order (`./Row.js` → `Row.js`, `Row.ts`, `Row.tsx`, …). */
  candidates?: string[];
  /** A bare specifier: a package, or a tsconfig alias only a reader with the project can resolve. */
  bare?: boolean;
  /** The module's name for it when the file names it otherwise: `default` for a default import, `Button` for `{ Button as B }`. */
  imported?: string;
}

/** A single JSX attribute on an element, with its 1-based source line. */
export interface JsxAttributeDetail {
  name: string;
  line: number;
  /**
   * The attribute's value shape:
   *   - 'string'     — `alt="…"` / `title='…'`
   *   - 'arrow'      — `onClick={() => …}` (inline arrow function)
   *   - 'function'   — `onClick={function () { … }}` (inline function expression)
   *   - 'identifier' — `onClick={handleClick}` (bare reference, not inline)
   *   - 'other'      — any other `{…}` expression (ternary, call, member, …)
   *   - 'none'       — boolean attribute (`disabled`)
   */
  valueKind: 'string' | 'arrow' | 'function' | 'identifier' | 'other' | 'none';
  /** The text of a string value, unquoted (`role="button"` → `button`). */
  value?: string;
}

/** A JSX element an array-iterator callback returns (`xs.map(cb)`,
 *  `Array.from(xs, cb)`) with no `key` prop: eslint-plugin-react `jsx-key`. */
export interface UnkeyedListElement {
  tagName: string;
  line: number;
  column: number;
  /** The iterator whose callback returns it: `.map()` or `Array.from()`. */
  iterator: string;
}

/**
 * A JSX element (or self-closing element) with its tag name, opening-tag line,
 * and attributes. Extracted from the tree-sitter AST, so JSX text inside
 * comments or strings is never present — a commented-out `<img>` is a `comment`
 * node, not a `jsx_element`.
 */
export interface JsxElementDetail {
  tagName: string;
  line: number;
  attributes: JsxAttributeDetail[];
}

// Component Responsibility Types for SRP Detection
/**
 * Kinds of responsibility a React component can take on (data fetching, form
 * handling, routing and so on), used to describe a component's mixed
 * responsibilities for single-responsibility checks.
 */
export enum ResponsibilityType {
  DataFetching = 'data-fetching',
  FormHandling = 'form-handling',
  UIState = 'ui-state',
  BusinessLogic = 'business-logic',
  SideEffects = 'side-effects',
  EventHandling = 'event-handling',
  Routing = 'routing',
  Authentication = 'authentication',
  Layout = 'layout-styling',
  DataTransformation = 'data-transformation',
  Subscriptions = 'subscriptions',
  ErrorHandling = 'error-handling',
  StateManagement = 'state-management'
}

/**
 * A React finding: a `Violation` with the component name and the React check
 * that fired (props, hooks naming, error boundary, complexity, performance,
 * accessibility, raw element). Built by the React analyzer and rules.
 */
export interface ReactViolation extends Violation {
  componentName?: string;
  violationType: 'missing-props' | 'hooks-naming' | 'no-error-boundary' |
                 'complexity' | 'performance' | 'accessibility' | 'raw-element';
}

/**
 * Settings for the React analyzer: which quality, performance, accessibility
 * and key-prop checks run, complexity limits, and the raw-element wrapper
 * detection options.
 */
export interface ReactAnalyzerConfig {
  // Quality Checks
  requirePropTypes: boolean;
  requireErrorBoundaries: boolean;
  checkHooksRules: boolean;
  maxComponentComplexity: number;
  /** solid/method-complexity's limit, borrowed: a component over it is that
   *  rule's finding, so `complexity` leaves it alone. */
  maxMethodComplexity?: number;

  // Performance
  checkUnnecessaryRerenders: boolean;
  requireMemoization: boolean;

  // Best Practices
  checkAccessibility: boolean;
  requireKeyProps: boolean;

  // Raw Element Detection (Spec 10 R4)
  rawElementCheck?: boolean;
  /** Mapping of intrinsic element names to wrapper component names (e.g. {"button": "Button"}). */
  componentMap?: Record<string, string>;
  /** Minimum call sites before a raw-element usage becomes a finding. Default 5. */
  wrapperMinUsages?: number;
  /** In how many files other components must render an auto-detected wrapper
   *  before it counts as what this project uses for its element. Default 2. */
  wrapperMinRenders?: number;
  /** Intrinsic elements that trigger raw-element detection. Default ['button', 'input', 'select', 'textarea', 'table']. */
  rawElementWatchList?: string[];
}

// Component Scanner Types
/**
 * What scanning one file for React components yields: the components, the
 * file's imports, optional file hash and parse errors, and names wrapped in
 * `memo(...)`. Consumed by the React analyzer and rules.
 */
export interface ComponentScanResult {
  filePath: string;
  components: ComponentMetadata[];
  imports: ComponentImport[];
  fileHash?: string;
  parseErrors?: string[];
  /** Names wrapped in or bound to `memo(…)` in this file, scanned as components or not. */
  memoNames?: string[];
}

// Dependency Tracking Types
/**
 * One call made inside a function: the callee name, whether it is a direct,
 * method or dynamic call, its position and argument count. Produced by the
 * dependency extractor in the language layer.
 */
export interface FunctionCall {
  callee: string;           // Function being called
  callType: 'direct' | 'method' | 'dynamic';
  line: number;
  column: number;
  arguments?: number;       // Argument count
}

/**
 * One imported binding: the local name, the exported name it refers to, the
 * module path, the import kind (named, default, namespace) and whether it is
 * type-only. Built by the language layer's import maps and dependency
 * extractor.
 */
export interface ImportMapping {
  localName: string;        // Name used in code
  importedName: string;     // Original export name
  modulePath: string;       // Module/file path
  importType: 'named' | 'default' | 'namespace';
  isTypeOnly: boolean;
}

/**
 * A file's or function's dependency picture: its imports, the calls it makes,
 * and how each identifier is used.
 */
export interface DependencyInfo {
  imports: ImportMapping[];
  functionCalls: FunctionCall[];
  identifierUsage: Map<string, UsageInfo>;
}

/**
 * How one identifier is used: directly, as a type, or re-exported, with the
 * count and line numbers. Values of `DependencyInfo.identifierUsage`.
 */
export interface UsageInfo {
  usageType: 'direct' | 'type' | 'reexport';
  usageCount: number;
  lineNumbers: number[];
}

/**
 * How one import is used inside a function: the import path, the usage kind
 * (direct, type, re-export), the count and line numbers. Listed in
 * `EnhancedFunctionMetadata.metadata.importUsage`.
 */
export interface ImportUsageInfo {
  importPath: string;
  usageType: 'direct' | 'type' | 'reexport';
  usageCount: number;
  lineNumbers: number[];
}

// Database Schema Types
/**
 * One column (or document field) of a schema table: name, type, nullability,
 * key/unique/index flags, default, size and precision, description and enum
 * values.
 */
export interface SchemaColumn {
  name: string;
  type: string;
  nullable?: boolean;
  primaryKey?: boolean;
  defaultValue?: string | number | boolean | null;
  unique?: boolean;
  indexed?: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  description?: string;
  enum?: string[];
}

/**
 * A foreign-key reference from a column in one table to a column in another,
 * with optional on-delete/on-update actions.
 */
export interface SchemaReference {
  foreignKey: string;           // Column name in this table
  referencedTable: string;      // Target table name
  referencedColumn: string;     // Target column name
  onDelete?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION';
  onUpdate?: 'CASCADE' | 'SET NULL' | 'RESTRICT' | 'NO ACTION';
  description?: string;
}

/**
 * An index on a schema table: its name, columns, uniqueness, index type and
 * description.
 */
export interface SchemaIndex {
  name: string;
  columns: string[];
  unique?: boolean;
  type?: 'btree' | 'hash' | 'gin' | 'gist' | 'text' | 'compound';
  description?: string;
}

/**
 * A table, collection or view in a database schema: its columns, references,
 * indexes, constraints, tags and storage hints. Listed in
 * `DatabaseSchema.tables`.
 */
export interface SchemaTable {
  name: string;
  type: 'table' | 'collection' | 'view';
  database?: string;
  schema?: string;              // For SQL databases (public, private, etc.)
  columns: SchemaColumn[];
  references: SchemaReference[];
  indexes?: SchemaIndex[];
  constraints?: string[];       // Additional constraints
  description?: string;
  tags?: string[];             // Categories like 'user-data', 'audit', 'cache'
  estimatedRows?: number;
  isTemporary?: boolean;
  partitionKey?: string;       // For NoSQL/distributed databases
}

/**
 * One database in a schema definition: its engine type, connection details,
 * tables, relationships, description and environment metadata. Listed in
 * `SchemaDefinition.databases`.
 */
export interface DatabaseSchema {
  name: string;
  type: 'postgresql' | 'mysql' | 'mongodb' | 'sqlite' | 'redis' | 'dynamodb' | 'other';
  version?: string;
  host?: string;
  port?: number;
  database?: string;
  schemas?: string[];          // Schema namespaces for SQL databases
  tables: SchemaTable[];
  relationships?: SchemaRelationship[];
  description?: string;
  createdAt?: Date;
  updatedAt?: Date;
  metadata?: {
    environment?: 'development' | 'staging' | 'production';
    migrations?: string[];
    seeds?: string[];
    backupFrequency?: string;
  };
}

/**
 * A one-to-one, one-to-many or many-to-many relationship between two tables, by
 * the columns that join them.
 */
export interface SchemaRelationship {
  id: string;
  type: 'one-to-one' | 'one-to-many' | 'many-to-many';
  fromTable: string;
  toTable: string;
  fromColumn: string;
  toColumn: string;
  description?: string;
  bidirectional?: boolean;
}

/**
 * A complete schema document: version, name, its databases and global
 * references, and authoring metadata. Stored and loaded by codeIndex/schema.ts
 * (`storeSchema`).
 */
export interface SchemaDefinition {
  version: string;
  name: string;
  description?: string;
  databases: DatabaseSchema[];
  globalReferences?: SchemaReference[];
  metadata?: {
    author?: string;
    createdAt?: Date;
    updatedAt?: Date;
    tags?: string[];
    environment?: string;
  };
}

// Schema Analysis Types
/**
 * A schema finding: a `Violation` with the schema problem kind (missing
 * reference, orphaned table, naming, missing index, circular dependency) and
 * the table, column and schemas involved.
 */
export interface SchemaViolation extends Violation {
  schemaType: 'missing-reference' | 'orphaned-table' | 'table-naming-convention' | 'missing-index' | 'circular-dependency';
  tableName?: string;
  columnName?: string;
  expectedSchema?: string;
  actualSchema?: string;
}

/**
 * A table pattern detected in a schema (entity, junction, audit, lookup,
 * temporal table), with the tables that match it and a confidence score.
 */
export interface SchemaPattern {
  pattern: 'entity-table' | 'junction-table' | 'audit-table' | 'lookup-table' | 'temporal-table';
  tableNames: string[];
  confidence: number;
  description: string;
}

/**
 * One place source code uses a database table: the table, file, enclosing
 * function (by name and start coordinate), the kind of use, its position, the
 * raw query and parameters, and which builder form produced it. Persisted to
 * the schema_usage table and read by the schema and cross-domain rules.
 */
export interface SchemaUsage {
  tableName: string;
  filePath: string;
  // Amendment A — identity is a coordinate, not a name. functionName holds the
  // declaration name when present, null for anonymous handlers; the coordinate
  // columns disambiguate when the name is null. 'top-level' is still a real
  // value for usages outside any function; those usages carry their own
  // coordinate (not NULL) so same-file top-level usages stay distinct keys.
  functionName: string | null;
  functionStartLine?: number | null;
  functionStartColumn?: number | null;
  usageType: 'select' | 'insert' | 'update' | 'delete' | 'create' | 'reference';
  line: number;
  column?: number;
  rawQuery?: string;
  parameters?: string[];
  /**
   * When set, the usage came from the knex-style fluent builder form
   * (`db('table').select(...)`). Persisted to schema_usage so the cross-domain
   * lifecycle rules can exempt a table whose usage is *entirely* query-builder —
   * a scratch/test table built and consumed through the fluent builder is not a
   * one-sided lifecycle defect. See `TableReference.origin`.
   */
  origin?: 'query-builder' | 'collection-adapter' | 'warehouse';
}

/**
 * What the code index records about one stored schema: ids and names, when it
 * was indexed, table and relationship counts, the usages, patterns and findings
 * found, and the last analysis time. Used by codeIndex/schema.ts.
 */
export interface SchemaIndexMetadata {
  schemaId: string;
  schemaName: string;
  indexedAt: Date;
  tableCount: number;
  relationshipCount: number;
  usagePatterns: SchemaUsage[];
  discoveredPatterns: SchemaPattern[];
  violations: SchemaViolation[];
  lastAnalyzed?: Date;
}

// Enhanced function metadata to include schema usage
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// Spec 10 — Style Intelligence Analyzer Config
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Thresholds for the styles analyzer (Spec 10): color-drift distance, scale
 * properties, z-index and mechanism limits, declaration-set similarity
 * settings, the off-scale usage floor and properties excluded from value drift.
 */
export interface StylesAnalyzerConfig {
  /** CIEDE2000 ΔE00 threshold for color drift detection. Default 1.0. */
  colorDeltaE: number;
  /** Properties that take scale-family values (margin, padding, gap, font-size). */
  scaleProperties: string[];
  /** Maximum distinct z-index values before flagging. Default 6. */
  zIndexMaxDistinct: number;
  /** Minimum number of mechanisms before fragmentation is flagged. Default 3. */
  mechanismFragmentationMinMechanisms: number;
  /** Minimum declarations in a rule block for similarity analysis. Default 5. */
  declarationSetMinDeclarations: number;
  /** Jaccard similarity threshold for declaration-set matching. Default 0.9. */
  declarationSetSimilarityThreshold: number;
  /** Usage floor for `off-scale`: a property with fewer than this many
   *  declarations is not a meaningful population to judge against the design
   *  scale. Default 20. (Spec 67 renamed `minCorpus`; value-drift no longer
   *  carries a corpus floor — drift is pairwise, not statistical.) */
  offScaleMinDeclarations: number;
  /** CSS properties excluded from value-drift detection (categorical domains). Spec 22 R3. */
  categoricalPropertyExclusions?: string[];
}

// ═══════════════════════════════════════════════════════════════════════════
// Spec 12 — Convention Mining Types
// ═══════════════════════════════════════════════════════════════════════════

/** A mined convention stored in the conventions table. */
export interface Convention {
  id?: number;
  domain: 'usage-pair' | 'import-form' | 'error-handling' | 'export-shape' | 'naming' | 'module-boundary';
  rule_id: string;
  antecedent: string | null;
  consequent: string | null;
  pattern: string | null;
  directory: string | null;
  file_path: string | null;
  line: number | null;
  support: number;
  total_cases: number;
  confidence: number;
  exemplar_file: string | null;
  exemplar_line: number | null;
  /** For naming conventions: the sub-population (react-component, hook, function). */
  export_kind?: string | null;
  hash: string | null;
  created_at?: string;
}

/** Thresholds for the convention miner. */
export interface ConventionMiningConfig {
  /** Minimum cases for a convention to be established. Default 20. */
  minCorpus: number;
  /** Usage-pair co-occurrence confidence threshold. Default 0.9. */
  pairConfidence: number;
  /** Minimum share for a mode to be considered dominant. Default 0.8. */
  modeShare: number;
  /** Cap to avoid unbounded output per domain. Default 200. */
  maxConventionsPerDomain: number;
}

/** Conventions mining thresholds (defaults in config/conventionsConfig.ts). */
export interface ConventionsAnalyzerConfig {
  minCorpus: number;
  pairConfidence: number;
  modeShare: number;
  maxConventionsPerDomain: number;
}

// Spec 13 — Hotspots & Temporal Analysis
// ═══════════════════════════════════════════════════════════════════════════

/** Config for git churn extraction. */
export interface ChurnConfig {
  /** Lookback window for git history in months. Default 12. */
  churnWindowMonths: number;
}

/** A single hotspot entry — file or function with its churn×complexity score. */
export interface HotspotEntry {
  /** File path (repo-relative) or function identifier. */
  target: string;
  /** Type discriminator: 'file' or 'function'. */
  type: 'file' | 'function';
  /** Hotspot score [0,1] — product of churn and complexity percentiles. */
  score: number;
  /** File churn percentile [0,1]. */
  churnPercentile: number;
  /** Complexity percentile [0,1]. */
  complexityPercentile: number;
  /** Number of commits touching this target. */
  commitCount: number;
  /** Number of distinct authors. */
  distinctAuthors: number;
  /** Author with the most commits. */
  dominantAuthor: string;
  /** Share of commits by the dominant author [0,1]. */
  dominantAuthorShare: number;
  /** Bus-factor risk: true if dominant_author_share ≥ 0.9. */
  busFactorRisk: boolean;
  /** Complexity value (raw, not percentile). */
  complexity: number;
}

/** Config for diverging-clone detection (R5). */
export interface DivergenceConfig {
  /** Minimum similarity drop to flag divergence. Default 0.05. */
  divergenceThreshold: number;
  /** Number of consecutive declining runs before flagging. Default 2. */
  divergenceRuns: number;
}

// Spec 21 — Language-Neutral Detection / Provenance
// ═══════════════════════════════════════════════════════════════════════════

/** Detection mode for DB/validator receiver identification (Spec 21 R3). */
export type DetectionMode = 'hybrid' | 'provenance' | 'names';

/** Shared detection config consumed by provenance module, schema, and data-access analyzers. */
export interface DetectionConfig {
  mode: DetectionMode;
}

// Spec 14 — Graph & Architecture Metrics
// ═══════════════════════════════════════════════════════════════════════════

/** Per-function risk ranking entry (Spec 14 R2). */
export interface RiskEntry {
  functionName: string;
  filePath: string;
  pageRankPercentile: number;
  betweennessPercentile: number;
  complexityPercentile: number;
  untested: boolean;
  riskScore: number;
}

/** Directory-level community purity (Spec 14 R3). */
export interface DirectoryPurity {
  directory: string;
  totalFiles: number;
  pluralityCommunity: number;
  pluralityCount: number;
  purity: number;
}

/** Martin metrics per directory/package (Spec 14 R4). */
export interface MartinEntry {
  directory: string;
  ce: number;
  ca: number;
  instability: number;
  abstractness: number;
  distanceFromMain: number;
}

/** Blast-radius impact estimate for hook path (Spec 14 R6). */
export interface BlastRadiusImpact {
  editedFunctionCount: number;
  transitiveCallers: number;
  reachableExports: number;
  depthReached: number;
  latencyMs: number;
}

/** Summarized graph statistics (Spec 14 R1). */
export interface GraphStats {
  callNodes: number;
  callEdges: number;
  unresolvedCalls: number;
  unresolvedShare: number;
  importNodes: number;
  importEdges: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Spec 15 — Cross-Domain Join Types
// ═══════════════════════════════════════════════════════════════════════════

/** Extracted table reference from ORM adapter (feeds schema_usage). */
export interface OrmTableReference {
  tableName: string;
  usageType: 'select' | 'insert' | 'update' | 'delete' | 'create' | 'reference';
  filePath: string;
  functionName?: string;
  line: number;
  column?: number;
  rawQuery?: string;
  parameters?: string[];
}

/** ORM adapter contract — same shape as LanguageAdapter registry. */
export interface OrmAdapter {
  /** Unique adapter name (e.g. "drizzle", "prisma"). */
  readonly name: string;
  /** File globs this adapter handles. */
  readonly filePatterns: string[];
  /** Extract table references from source code (query-builder patterns). */
  extractTableReferences(source: string, filePath: string): OrmTableReference[];
  /** Extract schema definitions from source code (schema/model declarations). */
  extractSchemaDefinitions(source: string, filePath: string): SchemaTable[];
}

/** Config for schema lifecycle detectors (R1). */
export interface SchemaLifecycleConfig {
  /** Enable written-never-read detection. Default true. */
  enableWrittenNeverRead: boolean;
  /** Enable read-never-written detection. Default true. */
  enableReadNeverWritten: boolean;
  /** Enable transaction-boundary risk detection. Default true. */
  enableTransactionBoundaryRisk: boolean;
  /** Max distinct tables a function can write before flagging txn-boundary risk. Default 4. */
  txnTableMax: number;
}

/** Config for the no-validator-reachable detector (R3, formerly validation-bypass). */
export interface ValidatorBypassConfig {
  /** User-configured validator function names or "path#name". */
  validators: string[];
  /**
   * The npm packages whose import marks an identifier validator-provenanced —
   * the step-1b provenance source for the rule. Defaults to
   * `DEFAULT_VALIDATOR_PACKAGES` (zod, joi, ajv, valibot, yup, superstruct,
   * arktype, @sinclair/typebox, class-validator). Override to admit a private
   * validation package the tool does not yet know.
   */
  validatorPackageList?: string[];
  /** Minimum share of peer writers that must reach a validator. Default 0.8. */
  modeShare: number;
  /** Minimum directory corpus size before detection activates. Default 20. */
  minCorpus: number;
  /** BFS depth limit in call graph for validator reach. Default 3. */
  depth: number;
}

/** Config for coverage-by-importance (R4). */
export interface CoverageConfig {
  /** Glob patterns identifying test files. Default ['**\/*.test.*', '**\/*.spec.*', '**\/__tests__/**']. */
  testGlobs: string[];
  /** BFS depth from test files for static-reach coverage. Default 2. */
  staticReachDepth: number;
  /** Fraction of top-risk functions to flag when untested. Default 0.1. */
  topRiskDecile: number;
}

/** Aggregate config for the cross-domain analyzer (R1+R3+R4). */
export interface CrossDomainConfig {
  schemaLifecycle: SchemaLifecycleConfig;
  validatorBypass: ValidatorBypassConfig;
  coverage: CoverageConfig;
}

// Re-export whitelist types
export * from './types/whitelist.js';