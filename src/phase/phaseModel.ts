/**
 * Spec 68 §11.1 — the general phase-model runner behind the both-paths split.
 *
 * `runPhaseModel` drives Parse → Process → Analyze over `MIGRATED_RULES`. The
 * three-phase ordering and the "rules read facts, never ASTs" property are
 * fixed here; §6's fan-out is realized as a bounded in-process work queue over
 * one task per file (`workerCount` on {@link PhaseInfra}), with a deterministic
 * file-sorted fact merge so `workerCount` is a tuning threshold, never a source
 * of output reordering (§6.4). Tree-sitter `parse()` is synchronous CPU-bound
 * work in one JS thread, so the queue is a structural unit rather than a
 * wall-clock parallelizer; the guarantees §6 exists to deliver — per-file
 * isolation (§3.3), byte-identical output across worker counts (§6.4), and a
 * bounded in-flight window (§6.5) — are what land here.
 *
 * The fact set is *derived* from the migrated rules' `needs`: the union of every
 * declared fact kind, transitively widened by corpus processors' upstream
 * `needs` (today that is the one `ddl-declarations → resolution` edge). File
 * facts are built by parsing each file once and running every matching
 * per-(kind, format) producer over it; corpus facts are reduced in dependency
 * order. Each rule then runs against exactly the facts it declared — no more,
 * no less — which is what makes a rule's coverage state computable (§8).
 *
 * Thresholds are resolved by the caller (§10's config surface) and passed as a
 * per-rule map; a rule with no entry reads its documented fallback. The rule's
 * own `analyze` never reaches a tree, an adapter, or a source string.
 */

import { tailwindClassesFor } from './tailwindClasses.js';
import { analyzeRule } from './analyzeRule.js';
import { promises as fs } from 'fs';
import { MIGRATED_RULES } from './rules/registry.js';
import { fileProducerFor, PRODUCERS, CORPUS_PRODUCERS } from './producers.js';
import { oracleShortfall } from './oracles.js';
import { parseOne, type InputFile } from './parseFile.js';
import { coverageFormatFor, formatFor, formatTraits } from './formats.js';
import type { AST, LanguageAdapter } from '../languages/types.js';
import { besideEditedTests, collectTestFunctions, collectTestSupportModules } from './testFunctions.js';
import { logMcp } from '../mcpDiagnostics.js';
import { DEFAULT_TEST_GLOBS } from '../config/defaults.js';
import { loadTailwindConfig, tokensToStyleTokens } from '../styles/tailwindConfigLoader.js';
import { projectRootOf } from '../utils/installedPackage.js';
import { findFiles, UNREAD_STYLE_EXTENSIONS, getSourceExtensions, sourceExtensionOf } from '../utils/fileDiscovery.js';
import type { CandidateSite, CorpusContext, ParsedFile, ExternalTableDecl, FactKind, FileFactKind, Finding, OracleShortfall, ReachabilityFact, ReceiverProvenanceFact, RuleDefinition, ThresholdValues, UnprovenModule, UnresolvedImportFact, UnresolvedQuerySite, TestFunctionsFact, SchemaDeclaration } from './types.js';
import { groupThresholds, switchedOn, type ProfileGroup } from './profileThresholds.js';
import type { DataAccessCallCandidate } from '../facts/dataAccess.js';
import type { ExportSymbolFact, FileImportsFact, ImportSpecifiersFact } from '../facts/imports.js';
import type { FileDiff } from '../facts/edits.js';
import type { Format } from '../facts/format.js';
import type { ReceiverActivityFact, WithinFileProvenanceFact } from '../facts/provenance.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { SchemaUsageCandidatesFact } from '../facts/schema.js';
import type { StyleDeclarationsFile, UnreadStyleSourceFact } from '../facts/styles.js';
import type { CoverageDiagnostic, IndexHandle } from '../types.js';
import type { UnprovenQueryReceiver } from '../languages/receiverResolution.js';
import type { UnparseableSql } from '../analyzers/universal/schema/codeAnalysis.js';
import type { HandleVerdict } from '../languages/provenance/handleIdentification.js';
import type { Dialect, WarehouseDialect } from '../facts/sql.js';
import type { VendorSurfaces } from '../languages/dataAccess/vendorSets.js';
import { classifyUnprovenQueryReceivers, classifyUnresolvedQuerySites, classifyUnparseableSql } from './receiverConsumers.js';
import { withholdLifecycleOverUnparsed, withholdUnknownOverUnparsedDdl } from './lifecycleUnparsed.js';
import { computeAmbientInterfaceFields } from './receiverProvenance.js';
import { computeUnprovenModules } from './reachability.js';
import { formatsReading } from './languageCoverage.js';
import { withRuleTiming, withRuleTimingAsync } from '../analyzers/ruleTiming.js';
import { onAddedLine } from '../editLines.js';

/**
 * The project's Tailwind theme as a declaration-free `style-declarations`
 * fragment, tagged with the package of the config that declares it (a v3 JS
 * config, or the stylesheet holding `@theme`), so the rules that scope tokens
 * by package (off-scale, token-bypass) offer the theme to that package's files.
 *
 * @param projectRoot - The project root the config is looked up from.
 * @returns The fragment, or null when the project declares no theme tokens.
 */
export function tailwindThemeFragment(projectRoot: string): StyleDeclarationsFile | null {
  const config = loadTailwindConfig(projectRoot);
  const tokens = tokensToStyleTokens(config);
  if (tokens.length === 0) return null;
  const configProject = config.configPath ? projectRootOf(config.configPath) : null;
  return { declarations: [], tokens, classUsage: [], definedClasses: [], unreadSources: [], projectRoot: configProject };
}

/**
 * The result of a phase-model run: the migrated rules' findings plus the
 * per-file fact completeness map that feeds §8's fifth coverage state
 * (`incomplete`). A file is recorded against a fact kind when its parse failed
 * (no producer for that kind could run on it) or a producer threw on it (§3.3).
 */
export interface PhaseModelResult {
  findings: Finding[];
  /** §15 — coverage diagnostics a rule emitted through `ctx.emitDiagnostic`
   *  when it could not run (fail-open, missing dependency, unreadable project
   *  config). Off-ladder: never counted in finding totals, never gated. Merged
   *  into the run's receiver diagnostics by the caller. */
  diagnostics: readonly CoverageDiagnostic[];
  /** Fact kind → the built fact array, the raw producer output before rules
   *  classify it into findings. Exposed so tests can assert a producer still
   *  emits (or, for a rejected candidate, does not emit) a fact at a site drawn
   *  from source. */
  facts: ReadonlyMap<FactKind, unknown>;
  /** Fact kind → files whose fact is incomplete (parse dropped or producer threw). */
  incompleteFacts: ReadonlyMap<FactKind, ReadonlySet<string>>;
  /** Spec 69 R1 — per-file completeness shortfalls: a counted oracle whose
   *  processor emitted fewer fragments than expected. Each record names the
   *  file, the processor, and both numbers. An empty list means every counted
   *  oracle met its expected count for every file. */
  oracleShortfalls: readonly OracleShortfall[];
  /** Spec 70 2c — the unproven query-shaped DB-call sites, re-derived corpus-side
   *  from the `data-access-calls-candidates` fact + the `receiver-provenance` fixed
   *  point with no AST. Replaces the pre-pass's `unprovenQueryReceivers` half; the
   *  `cannot-fire` coverage diagnostic is re-derived from these in the caller. Empty
   *  when `receiver-provenance` was not needed (no receiver-consuming rule active). */
  unprovenQueryReceivers: readonly UnprovenQueryReceiver[];
  /** The `receiver-provenance` fixed point's unresolved DB-looking imports — the
   *  pre-pass's `unresolvedImports` half, carried on the fact itself (never a
   *  separate pre-pass field). Empty when `receiver-provenance` was not needed. */
  unresolvedImports: readonly UnresolvedImportFact[];
  /** Spec 70 1b — the re-admitted DB-calls whose SQL argument is held in an
   *  unresolvable identifier, re-derived corpus-side from the raw
   *  `schema-usage-candidates` fact + the `receiver-provenance` fixed point with
   *  no AST (`identifyHandle` re-admits each, so only DB handles qualify). Feeds
   *  the caller's `unresolved-query` coverage diagnostic. Empty when
   *  `schema-usage` was not needed. */
  unresolvedQuerySites: readonly UnresolvedQuerySite[];
  /** Spec 70 R2 — the re-admitted tagged-template/DB-call SQL arguments whose
   *  static text the named dialect could not parse, re-derived corpus-side from
   *  the raw `schema-usage-candidates` fact + the `receiver-provenance` fixed
   *  point with no AST (`classifyUnparseableSql` mirrors
   *  `classifyUnresolvedQuerySites`, collecting `parseSqlTables().unparseable`
   *  that `classifySchemaUsage` discards). Feeds the caller's `unparseable` cannot-fire
   *  diagnostic; each record is stamped with its `file` so the caller can group
   *  per file. Empty when
   *  `schema-usage` was not needed. */
  unparseableSql: readonly (UnparseableSql & { file: string })[];
  /** Spec 68 §8 — the modules `unreferenced-module` could not prove dead: no
   *  resolved importer while the graph carries a computed-specifier dynamic import.
   *  Surfaced as an `unresolved-dynamic-import` coverage diagnostic in the caller
   *  (never a dead-code finding — the rule withholds those when this is non-empty).
   *  Empty when `unreferenced-module` was not active or the graph has no computed
   *  specifier. */
  unprovenModules: readonly UnprovenModule[];
  /** Directive H — candidate sites emitted by rules through `ctx.emitCandidate`,
   *  keyed by rule id with the file, span, and the disposition the rule assigned
   *  (including `clean`). This is the app/'s only dependency on the sampled audit:
   *  the caller serializes these to the diagnostic artifact; nothing here reaches
   *  a model. */
  candidates: readonly CandidateSite[];
  /** Directive J — the number of distinct receiver resolutions this pass folded
   *  (the `handleVerdictCache` size). The deterministic-work metric the
   *  gate-budget check asserts on; load-independent where CPU time is not. */
  receiverResolutions: number;
}

/**
 * The corpus-level inputs the phase model needs beyond the file list. §8's
 * `reachability` processor reads the discovery list, virtual-module list,
 * tsconfig aliases and package.json entry points — all derived from the
 * project root — so the runner threads them here rather than leaking config
 * into the fact shapes. Every field is optional: the slice tests run a single
 * fixture with none of this, and the processor falls back to the same defaults
 * the legacy reducer did.
 */
export interface PhaseInfra {
  /** Absolute project root (Tailwind config + alias/entry resolution). Required:
   *  the compiler must find every construction site, so a caller that forgets the
   *  root is a type error rather than a silent `undefined` reaching a rule's
   *  config loader. */
  projectRoot: string;
  /** True for a scoped (changed/files/git) run. Gates the full-project unread
   *  dialect walk (`.less`/`.styl`/`.sass`) to full runs only — the same
   *  `if (!scoped)` the legacy `findUnreadStyleFiles` walk carried. Absent in
   *  the slice tests (no project root, so the walk is skipped regardless). */
  scoped?: boolean;
  /** Full corpus discovery list (unfiltered) for alias resolution. */
  corpusFiles?: readonly string[];
  /** The coverage `testGlobs`: the files `test-functions` reads for reach. */
  testGlobs?: readonly string[];
  /** Files grouped by their path profiles' overrides: a rule whose thresholds a
   *  group changes runs again for it (profileThresholds.ts). */
  profileGroups?: readonly ProfileGroup[];
  /** Virtual-module specifiers (config, default DEFAULT_VIRTUAL_MODULES). */
  importVirtualModules?: readonly string[];
  /** tsconfig `paths` + `baseUrl` for alias classification + resolution. */
  tsconfigAliases?: { pathPatterns?: readonly string[]; paths?: Readonly<Record<string, readonly string[]>>; baseUrl?: string };
  /** package.json entry points (facade-expanded), absolute. */
  packageEntryPoints?: readonly string[];
  /** The read-only code-index handle the index-backed corpus producers
   *  (`call-graph`) read their facts from. Optional: the slice tests run a
   *  single fixture with no index, and the producer degrades to an empty fact
   *  (matching the legacy graceful-degradation). */
  indexHandle?: IndexHandle;
  /** The migrated rule ids to run (already filtered to the enabled analyzers).
   *  Undefined runs every migrated rule — the slice-test / full-pipeline path.
   *  A scoped, analyzer-restricted audit passes its subset so disabled analyzers'
   *  facts (e.g. cross-domain's `call-graph` whole-table `functions` read) are
   *  never built. */
  enabledRules?: ReadonlySet<string>;
  /** The lines the audited edit adds, per absolute file path: an edit-scoped
   *  rule's (`judgesEdits`) findings are kept only on these lines. */
  editLines?: Readonly<Record<string, import('../facts/edits.js').AddedLines>>;
  /** Both sides of every test file the audited edit changes (matched by the
   *  coverage `testGlobs`), read whether or not the audit judges the test. */
  testDiffs?: readonly FileDiff[];
  /** The lines the audited edit removed from and added to each audited source
   *  file it changes (not tests or configs), by absolute path. */
  sourceEdits?: Readonly<Record<string, import('../facts/edits.js').SourceEdit>>;
  /** Both sides of every checker config file (tsconfig, ESLint, Biome, golangci,
   *  Vitest/Jest/nyc) the audited edit changes. */
  configDiffs?: readonly FileDiff[];
  /** Every file the audited edit deletes (absolute). */
  deletedFiles?: readonly string[];
  /** §16.8 fault injection — a hook invoked (and awaited) before each (kind,
   *  file) producer runs. If it throws, the run treats it as that producer
   *  throwing: the file is recorded `incomplete` for `kind` and the run
   *  continues. Real runs pass none; the per-file-failure-isolation test passes
   *  a hook that throws for one file to prove a single failure does not abort
   *  the run or poison its neighbors. It may be async — the §16.5 ordering test
   *  awaits a delay for one file to seed a slow processor. */
  beforeProcess?: (kind: FactKind, file: string) => void | Promise<void>;
  /** Files whose facts were already produced from another pass's parse of the
   *  same text (the pipeline's stage 2; see {@link produceFromParse}). A file
   *  is taken from here only when its recorded source equals the text this
   *  run read; any other file is parsed here as before. Entries are removed
   *  as they are read, and the rest when the file facts are built, so the
   *  store never outlives the merge. */
  preProduced?: Map<string, PreProducedFile>;
  /** §16.5 ordering seam — invoked (and awaited) once, before the first rule's
   *  `analyze` runs. The ordering test uses it to observe that analysis does not
   *  begin until every file has been parsed and every processor level has
   *  completed: a slow `beforeProcess` must finish before this fires. */
  beforeAnalyze?: () => void | Promise<void>;
  /** Spec 70 2b — invoked once after every file fact is merged (so the
   *  `code-block` fact is assembled) and before any corpus fact is reduced (so
   *  the `clone-pair-history` read sees the write). Named for its one job, not
   *  its timing: it persists the dry-pair history to the index. Persisting the
   *  `dry_pair_history` write (`seedDryPairs` over the `code-block` fact → the
   *  `dry_pair_history` table) is its ONLY legitimate use — a general-purpose
   *  "after file facts" hook is how declared-input discipline erodes, so this
   *  seam is deliberately single-purpose and single-consumer. Absent in the
   *  slice tests (single fixture, no index). */
  persistDryPairHistory?: (facts: ReadonlyMap<FactKind, unknown>) => void | Promise<void>;
  /** Config-declared external tables (schema analyzer's `knownTables` +
   *  `schemas`), threaded to the `resolution` corpus producer so its
   *  known-table set matches the legacy reducer (see {@link ExternalTableDecl}). */
  externalTables?: ReadonlyArray<ExternalTableDecl>;
  /** The corpus's Prisma models (accessor → table), threaded to the
   *  `resolution` corpus producer's alias map. */
  prismaModels?: CorpusContext['prismaModels'];
  /** §6.6 — the bounded work queue's width: how many files parse/process
   *  concurrently. Defaults to 1 (serial) at this seam; the entry point sizes
   *  the pool to `max(1, cpus - 1)`. A threshold, not a selection gate: the
   *  fact merge is file-sorted, so the value never reorders findings (§6.4). */
  workerCount?: number;
  /** Spec 70 R1 — the corpus's named SQL dialect (or null when unnamed). Threaded
   *  to every parsed file so the `data-access-calls` producer parses SQL-content
   *  facts rather than regex. Absent in the slice tests (single fixture). */
  sqlDialect?: Dialect | null;
  /** Spec 70 R2 — the corpus's dialect-detection reason (non-null only when
   *  `sqlDialect` is null), threaded to the `unparseable` re-derivation so an
   *  unparseable SQL argument in a dialect-undetermined corpus reports the *why*
   *  rather than the generic fallback string (mirrors the legacy `schema-code`
   *  visitor's `config.sqlDialectReason`). */
  sqlDialectReason?: string | null;
  /** The warehouse dialect the project declares a driver for: a statement the
   *  main grammar rejects is retried under it. */
  sqlWarehouse?: WarehouseDialect | null;
  /** The project's convention-mining thresholds, passed to the
   *  `mined-conventions` producer. Absent → the miner's defaults. */
  conventionMining?: import('../types.js').ConventionMiningConfig;
  /** Spec 70 criterion 9 (Item 3) — the project's declared type packages
   *  (package.json `dependencies`/`devDependencies` ∪ tsconfig `compilerOptions.types`),
   *  the ambient-arm gate for an unbound handle-type name. Absent (undefined) the
   *  gate abstains: an unbound `D1Database` without a declared dependency stays
   *  `unproven` rather than being credited `handle`. */
  declaredTypePackages?: ReadonlySet<string>;
  /** Item B (reissued) — the vendor method surfaces resolved once per run from
   *  the tree under analysis. The entry point resolves them (via
   *  {@link resolveVendorSurfaces}) and threads them here; every parsed file
   *  receives the same resolved set, and the loop-query / data-access producers
   *  read it rather than a committed replica. Absent (the slice tests, or a
   *  caller that forgets to resolve) the producers run on the empty surface —
   *  unproven, never a fallback list. */
  vendorSurfaces?: VendorSurfaces;
}

/**
 * Run the full phase model over the given absolute file paths and return the
 * migrated rules' findings. A no-op while `MIGRATED_RULES` is empty (the legacy
 * pipeline serves everything, so the tool is functionally unchanged).
 *
 * @param filePaths - The absolute file paths to read and run through the model.
 * @param thresholdsByRule - The resolved per-rule threshold map.
 * @param infra - The corpus-level inputs (project root, index, workers).
 * @returns The migrated rules' findings and the per-file fact completeness map.
 */
export async function runPhaseModel(
  filePaths: readonly string[],
  thresholdsByRule: ReadonlyMap<string, ThresholdValues>,
  infra: PhaseInfra,
): Promise<PhaseModelResult> {
  if (MIGRATED_RULES.length === 0) return { findings: [], diagnostics: [], facts: new Map(), incompleteFacts: new Map(), oracleShortfalls: [], unprovenQueryReceivers: [], unresolvedImports: [], unresolvedQuerySites: [], unparseableSql: [], unprovenModules: [], candidates: [], receiverResolutions: 0 };

  const active = activeRules(infra?.enabledRules);
  if (active.length === 0) return { findings: [], diagnostics: [], facts: new Map(), incompleteFacts: new Map(), oracleShortfalls: [], unprovenQueryReceivers: [], unresolvedImports: [], unresolvedQuerySites: [], unparseableSql: [], unprovenModules: [], candidates: [], receiverResolutions: 0 };

  const neededFormats = new Set<string>();
  for (const rule of active) {
    for (const f of rule.needs.formats) neededFormats.add(f);
  }
  // Widen to the formats that supply the transitively-needed *file* facts: a
  // rule names only the formats it evaluates (`needs.formats`), not the formats
  // its facts come from. `unknown-table` declares `resolution`, whose
  // upstream `ddl-declarations` is supplied by `sql` (migration files) as well
  // as TS/JS — so `.sql` files must be read even though no rule declares `sql`.
  const neededKinds = neededFactKinds(active);
  for (const kind of neededKinds) {
    const producers = (PRODUCERS as Partial<Record<FactKind, Record<string, unknown>>>)[kind];
    if (producers) for (const format of Object.keys(producers)) neededFormats.add(format);
  }

  // Spec 70 — the traverse phase is now the source of the three *walk-level*
  // unread reasons (`unsupported style dialect`, `read failed`, `unsupported
  // source extension`), each byte-identical to the legacy string it replaces.
  // The content-level `<style lang="…">` reason still comes from the index
  // table (via the corpus producer), so the fact is their merge in `buildFacts`.
  const unread: UnreadStyleSourceFact[] = [];

  // Dialect walk (`.less`/`.styl`/`.sass`) — full runs only, matching the legacy
  // `if (!scoped)` around `findUnreadStyleFiles`.
  if (infra?.projectRoot && !infra.scoped && neededKinds.has('unread-style-sources')) {
    for (const p of await findFiles(infra.projectRoot, { extensions: UNREAD_STYLE_EXTENSIONS })) {
      const ext = p.slice(p.lastIndexOf('.') + 1);
      unread.push({ filePath: p, reason: `unsupported style dialect: ${ext}` });
    }
  }

  const files: InputFile[] = [];
  for (const p of filePaths) {
    // Unknown source extension → unread (the legacy `extractForFile` backstop),
    // and skip the parse — `formatFor` would map it to `typescript` and mis-parse
    // it as TS rather than leaving it unhandled.
    const ext = sourceExtensionOf(p);
    if (ext && !getSourceExtensions().has(ext)) {
      unread.push({ filePath: p, reason: `unsupported source extension: ${ext}` });
      continue;
    }
    if (!neededFormats.has(formatFor(p))) continue;
    try {
      files.push({ path: p, content: await fs.readFile(p, 'utf8') });
    } catch (err) {
      // Unreadable: record the reason; skip, don't fail.
      unread.push({ filePath: p, reason: `read failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  return runPhaseModelOverFiles(files, thresholdsByRule, infra, unread);
}

/**
 * The file/corpus-pipeline half, exposed for the slice tests.
 *
 * @param files - The already-read input files to parse, process, and analyze.
 * @param thresholdsByRule - The resolved per-rule threshold map.
 * @param infra - The corpus-level inputs (project root, index, workers).
 * @param unread - The traverse phase's walk-level unread-source reasons (dialect,
 *   read-failure, unknown-extension), merged into the `unread-style-sources`
 *   fact ahead of the corpus producer's table-derived content-level reasons.
 * @returns The migrated rules' findings and the per-file fact completeness map.
 */
export async function runPhaseModelOverFiles(
  files: readonly InputFile[],
  thresholdsByRule: ReadonlyMap<string, ThresholdValues>,
  infra: PhaseInfra,
  unread: readonly UnreadStyleSourceFact[] = [],
): Promise<PhaseModelResult> {
  const { facts, itemFormats, incompleteFacts, oracleShortfalls, unprovenQueryReceivers, unresolvedImports, unresolvedQuerySites, unparseableSql, unprovenModules, receiverResolutions } = await buildFacts(files, infra, unread);
  infra.preProduced?.clear();
  const analyzed = await analyzeAll(facts, itemFormats, thresholdsByRule, infra);
  const { candidates } = analyzed;
  // A table an unparsed statement may touch has no lifecycle verdict.
  const withheld = withholdLifecycleOverUnparsed(analyzed.findings, unparseableSql);
  // A table a rejected CREATE TABLE declares has no unknown-table verdict.
  const ddl = withholdUnknownOverUnparsedDdl(withheld.findings, (facts.get('ddl-declarations') as SchemaDeclaration[] | undefined) ?? []);
  const findings = ddl.findings;
  const diagnostics = [...analyzed.diagnostics, ...withheld.diagnostics, ...ddl.diagnostics];
  // Spec 61 R3.4 — a Tailwind config that exists but cannot be read statically
  // leaves the style facts without its theme: say so once per run.
  const tailwindGap = infra.projectRoot && facts.has('style-declarations') ? loadTailwindConfig(infra.projectRoot).diagnostic : undefined;
  if (tailwindGap) diagnostics.push(tailwindGap);
  return {
    findings,
    diagnostics,
    facts,
    incompleteFacts,
    oracleShortfalls,
    unprovenQueryReceivers,
    unresolvedImports,
    unresolvedQuerySites,
    unparseableSql,
    unprovenModules,
    candidates,
    receiverResolutions,
  };
}

const NO_FILES: ReadonlySet<string> = new Set();

/**
 * An edit-scoped rule's findings on the lines the edit changed (none without an
 * edit): a line it added, or, for a rule that judges removals, a line of a test
 * file the edit deleted or only removed lines from, which has no added line to sit on.
 * @param found - The rule's findings.
 * @param lines - The lines the edit adds per file.
 * @param unanchored - The absolute paths of test files the edit deletes or only removes lines from.
 * @returns The findings inside the edit.
 */
function onEditLines(found: readonly Finding[], lines: PhaseInfra['editLines'], unanchored: ReadonlySet<string>): readonly Finding[] {
  if (!lines) return [];
  return found.filter((f) => onAddedLine(lines, f.file, f.line) || unanchored.has(f.file));
}

/** The migrated rules this run should serve: all, or the enabled subset. */
function activeRules(enabledRules?: ReadonlySet<string>): readonly RuleDefinition<any>[] {
  if (!enabledRules) return MIGRATED_RULES;
  return MIGRATED_RULES.filter((r) => enabledRules.has(r.id));
}

/** The fact kinds the migrated rules read, transitively closed over corpus `needs`. */
function neededFactKinds(active: readonly RuleDefinition<any>[] = MIGRATED_RULES): Set<FactKind> {
  const needed = new Set<FactKind>();
  for (const rule of active) {
    for (const f of rule.needs.facts) needed.add(f);
  }
  // Corpus producers pull in their upstream facts (ddl-declarations → resolution).
  let grew = true;
  while (grew) {
    grew = false;
    for (const producer of Object.values(CORPUS_PRODUCERS)) {
      if (!needed.has(producer.produces)) continue;
      for (const upstream of producer.needs) {
        if (!needed.has(upstream)) {
          needed.add(upstream);
          grew = true;
        }
      }
    }
  }
  // Spec 70 2c — `classifyUnprovenQueryReceivers` (the fifth receiver consumer)
  // reads the raw `data-access-calls-candidates` fact, which is only an upstream
  // of `data-access-calls`. When `receiver-provenance` is needed through another
  // consumer (e.g. a `loop-queries`-only run) but `data-access-calls` is not, that
  // candidate fact would be absent and the cannot-fire surface would silently read
  // empty — matching the pre-pass, which always scanned for unproven receivers
  // whenever any receiver consumer was present.
  if (needed.has('receiver-provenance')) needed.add('data-access-calls-candidates');
  return needed;
}

/** The source format of each item in a merged file fact, index-aligned with
 *  the fact array. Items appended after the merge (the synthetic Tailwind
 *  token fragment) have no entry and are format-neutral. */
type ItemFormats = Map<FileFactKind, Format[]>;

/**
 * A rule sees a file fact's items only from the formats it reads. A shared
 * fact (`file-symbols` is produced for TypeScript and Go) otherwise carries
 * every language's items into a rule whose arm for that language is
 * `inapplicable`, `coveredBy` or `unsupported`, and the rule reports there.
 * Corpus facts (no per-item format) and format-neutral items pass through.
 *
 * @param fact The merged file fact.
 * @param formats The source format of each merged item, by index.
 * @param readable The formats the rule reads.
 * @returns The fact with other formats' items removed.
 */
export function scopeToFormats(
  fact: unknown,
  formats: readonly Format[] | undefined,
  readable: readonly Format[],
): unknown {
  if (!Array.isArray(fact) || !formats) return fact;
  const allowed = new Set(readable);
  return fact.filter((_, i) => i >= formats.length || allowed.has(formats[i]));
}

/** Process: build every needed fact kind (file facts, then corpus facts in order). */
async function buildFacts(
  files: readonly InputFile[],
  infra?: PhaseInfra,
  unread: readonly UnreadStyleSourceFact[] = [],
): Promise<{ facts: Map<FactKind, unknown>; itemFormats: ItemFormats; incompleteFacts: Map<FactKind, Set<string>>; oracleShortfalls: OracleShortfall[]; unprovenQueryReceivers: UnprovenQueryReceiver[]; unresolvedImports: UnresolvedImportFact[]; unresolvedQuerySites: UnresolvedQuerySite[]; unparseableSql: Array<UnparseableSql & { file: string }>; unprovenModules: UnprovenModule[]; receiverResolutions: number }> {
  const projectRoot = infra?.projectRoot;
  const active = activeRules(infra?.enabledRules);
  const needed = neededFactKinds(active);
  const facts = new Map<FactKind, unknown>();
  const itemFormats: ItemFormats = new Map();
  const incompleteFacts = new Map<FactKind, Set<string>>();
  const oracleShortfalls: OracleShortfall[] = [];

  const fileKinds = fileFactKindsFor(needed);

  // Every needed file fact starts empty so a corpus producer whose upstream
  // no file produced sees `[]`, not `undefined` (resolution's
  // ddl-declarations edge on a corpus with no code DDL — e.g. a styles-only
  // audit, or DDL declared in .sql migrations the code parser never sees).
  for (const kind of fileKinds) {
    facts.set(kind, []);
  }

  /** Record `file` against `kind` in the per-file completeness map (§3.3). */
  const markIncomplete = (kind: FactKind, file: string) => {
    let set = incompleteFacts.get(kind);
    if (!set) {
      set = new Set();
      incompleteFacts.set(kind, set);
    }
    set.add(file);
  };

  // §6.1 — one parse + per-file process is a single task per file. Each task
  // returns that file's fact fragments (and its incomplete (kind) list); the
  // parent merges them in file order. A bounded queue runs at most `workerCount`
  // files in flight (§6.5). `workerCount` is a threshold, not a selection gate:
  // the merge is file-sorted, so the fact arrays — and every finding derived
  // from them — are byte-identical regardless of how wide the queue is (§6.4).
  //
  // §3.3 per-file failure isolation: a failed parse marks every file fact kind
  // that would have been produced from this file's format `incomplete`; a
  // throwing producer marks just that (kind, file) pair. Either way the run
  // continues — the failure is observable in §8's coverage, not a dropped file
  // (which would read `clean`, a false negative) and not an aborted run.
  const workerCount = Math.max(1, infra?.workerCount ?? 1);
  const perFile = await mapWithConcurrency(
    files,
    (input) => processFile(input, fileKinds, projectRoot, infra),
    workerCount,
  );

  // Deterministic merge: file-sorted so the parent's write order (and thus every
  // rule's input and output) never depends on completion order.
  const ordered = [...perFile].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const r of ordered) {
    const format = formatFor(r.file);
    for (const [kind, items] of r.fragments) {
      const acc = (facts.get(kind) as unknown[] | undefined) ?? [];
      appendAll(acc, items);
      facts.set(kind, acc);
      // The source format of every merged item, index-aligned with `acc`, so a
      // rule is handed only the items from the languages it declares.
      const fmts = itemFormats.get(kind as FileFactKind) ?? [];
      for (let i = 0; i < items.length; i++) fmts.push(format);
      itemFormats.set(kind as FileFactKind, fmts);
    }
    for (const kind of r.incomplete) markIncomplete(kind, r.file);
    oracleShortfalls.push(...r.shortfalls);
  }

  // Corpus-level Tailwind theme tokens (Spec 68 §3.2): the legacy pipeline
  // stores these in `style_tokens` alongside the per-file CSS custom properties
  // during index sync. The phase fact has no index, so merge them here as a
  // synthetic declaration-free fragment. `tokensToStyleTokens` on a project with
  // no Tailwind config yields `filePath: BUILT_IN_TAILWIND_TOKENS`, which
  // `buildTokenValueMap` / `buildDeclaredScale` both exclude — so the merge is a
  // no-op for plain-CSS projects and load-bearing only when a real config
  // declares a color/spacing/font-size scale.
  if (projectRoot && needed.has('style-declarations')) {
    const theme = tailwindThemeFragment(projectRoot);
    if (theme) {
      const acc = (facts.get('style-declarations') as StyleDeclarationsFile[] | undefined) ?? [];
      acc.push(theme);
      facts.set('style-declarations', acc);
    }
  }

  // Spec 70 2b — the dry-pair seed write: after the file facts are merged (the
  // `code-block` fact is complete) but before the corpus facts reduce (so
  // `clone-pair-history` reads the freshly-written `dry_pair_history` rows, the
  // same write-before-read ordering `persistDryPairs`-then-`runPhaseModel` had).
  await infra?.persistDryPairHistory?.(facts);

  // Corpus facts, reduced from upstream facts (single shallow level today).
  const corpusKinds = [...needed].filter(
    (k): k is keyof typeof CORPUS_PRODUCERS =>
      Object.prototype.hasOwnProperty.call(CORPUS_PRODUCERS, k),
  );
  // Shared `identifyHandle` verdict cache (Spec 70) — one map per `buildFacts`
  // pass, threaded through `corpusCtx` to the four receiver consumers and reused
  // by the post-loop classifiers below. The verdict is a pure function of
  // (file, handle identity) within a single pass, so a cache hit is byte-identical
  // to a re-fold; it just avoids folding `data-access-calls-candidates` twice
  // (once in `data-access-calls`, once in the cannot-fire reduction).
  const handleVerdictCache = new Map<string, HandleVerdict | null>();

  // Spec 70 criterion 9 (Item 4) — the ambient interface-field map (global script
  // interfaces) is computed once here, where the import/export facts are present,
  // and threaded through `corpusCtx` to the receiver consumers and the cannot-fire
  // reduction below. This is what lets a Workers `env: Env` resolve `Env` from
  // `worker-configuration.d.ts` (a global script) even though the handler file
  // itself never declares the interface.
  const ambientInterfaceFields = computeAmbientInterfaceFields(
    (facts.get('within-file-provenance') as WithinFileProvenanceFact[] | undefined) ?? [],
    (facts.get('import-specifiers') as ImportSpecifiersFact[] | undefined) ?? [],
    (facts.get('export-symbols') as ExportSymbolFact[] | undefined) ?? [],
  );

  const testFunctions = needed.has('test-functions') ? await readTestRoots(files, infra) : undefined;
  const corpusCtx: CorpusContext = {
    projectRoot: infra?.projectRoot,
    scoped: infra?.scoped,
    corpusFiles: infra?.corpusFiles,
    testFunctions,
    virtualModules: infra?.importVirtualModules,
    tsconfigAliases: infra?.tsconfigAliases,
    packageEntryPoints: infra?.packageEntryPoints,
    indexHandle: infra?.indexHandle,
    externalTables: infra?.externalTables,
    prismaModels: infra?.prismaModels,
    sqlDialect: infra?.sqlDialect,
    sqlDialectReason: infra?.sqlDialectReason,
    sqlWarehouse: infra?.sqlWarehouse,
    declaredTypePackages: infra?.declaredTypePackages,
    ambientInterfaceFields,
    handleVerdictCache,
    conventionMining: infra?.conventionMining,
  };
  // §5 DAG — topological sort. A corpus producer's `needs` may reference other
  // corpus kinds (e.g. the four receiver consumers depend on `receiver-provenance`,
  // which itself depends on file facts). File-fact needs are already satisfied by
  // the per-file pass above; only the corpus→corpus edges require ordering, so the
  // sort runs over `corpusKinds` alone (a `needs` entry naming a file fact is
  // simply already present in `facts`). Kahn's algorithm; a cycle falls back to
  // the unsorted order rather than looping (no cycle exists in the declared DAG).
  const sortedCorpusKinds = topoSortCorpusKinds(corpusKinds);
  for (const kind of sortedCorpusKinds) {
    const producer = CORPUS_PRODUCERS[kind];
    const upstream = Object.fromEntries(producer.needs.map((n) => [n, facts.get(n)]));
    const output = withRuleTiming(`producer:${producer.id}`, () => producer.process(upstream as never, corpusCtx));
    facts.set(kind, output);
    const judge = (producer as { incomplete?: (o: unknown, f: unknown) => string | null }).incomplete;
    const reason = judge?.call(producer, output, upstream) ?? null;
    if (reason) markIncomplete(kind, reason);
    // A fact built from an incomplete fact is incomplete for the same files: a
    // rule reading `data-access-calls` must not read "judged clean" where the
    // `go-package-bindings` it was settled against never got built.
    for (const need of producer.needs) {
      for (const file of incompleteFacts.get(need) ?? []) markIncomplete(kind, file);
    }
  }

  // Spec 70 — merge the traverse phase's walk-level unread reasons ahead of the
  // corpus producer's fact-derived content-level reasons (`<style lang>`). The
  // walk-level half is the traverse's own read/dialect record; the content-level
  // half is what the `unread-style-sources` producer flattens from the markup
  // `style-declarations` fact (`extractStylesMarkup` collects it during its
  // `extractDeclarations` pass — no `style_unread_sources` table re-read).
  if (needed.has('unread-style-sources')) {
    const content = (facts.get('unread-style-sources') as UnreadStyleSourceFact[] | undefined) ?? [];
    facts.set('unread-style-sources', [...unread, ...content]);
  }

  const coverage = deriveCoverageDiagnostics(facts, infra, handleVerdictCache, ambientInterfaceFields);

  // Spec 68 §8 — the `unreferenced-module` unproven surface: modules with no
  // resolved importer while the graph has a computed-specifier dynamic import.
  // Derived from the same facts the rule reads, so it stays consistent with the
  // rule's withhold-the-finding half. Absent facts degrade to `[]`.
  const unprovenModules = computeUnprovenModules(
    (facts.get('file-imports') as FileImportsFact[] | undefined) ?? [],
    (facts.get('reachability') as ReachabilityFact | undefined) ?? { importersOf: {}, packageEntryPoints: [], scoped: infra?.scoped === true },
  );

  return {
    facts,
    itemFormats,
    incompleteFacts,
    oracleShortfalls,
    unprovenQueryReceivers: coverage.unprovenQueryReceivers,
    unresolvedImports: coverage.unresolvedImports,
    unresolvedQuerySites: coverage.unresolvedQuerySites,
    unparseableSql: coverage.unparseableSql,
    unprovenModules,
    receiverResolutions: handleVerdictCache.size,
  };
}

/**
 * Spec 70 2c — the fifth receiver consumer (a plain reduction, not a registry
 * fact kind): re-derive the coverage diagnostics from the raw facts + the
 * `receiver-provenance` fixed point. All four halves exist only to feed the
 * caller's `cannot-fire` coverage diagnostic, never a rule's
 * declared facts.
 */
function deriveCoverageDiagnostics(
  facts: Map<FactKind, unknown>,
  infra: PhaseInfra | undefined,
  handleVerdictCache: Map<string, HandleVerdict | null>,
  ambientInterfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
): {
  unprovenQueryReceivers: UnprovenQueryReceiver[];
  unresolvedImports: UnresolvedImportFact[];
  unresolvedQuerySites: UnresolvedQuerySite[];
  unparseableSql: Array<UnparseableSql & { file: string }>;
} {
  let unprovenQueryReceivers: UnprovenQueryReceiver[] = [];
  let unresolvedImports: UnresolvedImportFact[] = [];
  let unresolvedQuerySites: UnresolvedQuerySite[] = [];
  let unparseableSql: Array<UnparseableSql & { file: string }> = [];
  const receiverProvenanceFact = facts.get('receiver-provenance') as ReceiverProvenanceFact | undefined;
  if (!receiverProvenanceFact) {
    return { unprovenQueryReceivers, unresolvedImports, unresolvedQuerySites, unparseableSql };
  }
  unresolvedImports = [...receiverProvenanceFact.unresolvedImports];
  // The shared resolution tail the three corpus reductions below rehydrate from.
  const resolutionBase = {
    withinFacts: (facts.get('within-file-provenance') as WithinFileProvenanceFact[] | undefined) ?? [],
    provenance: receiverProvenanceFact,
    activityFacts: (facts.get('receiver-activity') as ReceiverActivityFact[] | undefined) ?? [],
    packageBindingFacts: (facts.get('go-package-bindings') as GoPackageBindingFact[] | undefined) ?? [],
    sqlDialect: infra?.sqlDialect ?? null,
    sqlWarehouse: infra?.sqlWarehouse ?? null,
    declaredTypePackages: infra?.declaredTypePackages,
    ambientInterfaceFields,
    projectRoot: infra?.projectRoot,
    tsconfig: infra?.tsconfigAliases,
    scoped: infra?.scoped === true,
  };
  unprovenQueryReceivers = classifyUnprovenQueryReceivers(
    (facts.get('data-access-calls-candidates') as DataAccessCallCandidate[] | undefined) ?? [],
    { ...resolutionBase, verdictCache: handleVerdictCache },
  );
  // Spec 70 1b — the `unresolved-query` half (a third coverage signal, alongside
  // the two above): re-derive the re-admitted unresolvable-SQL DB-calls from the
  // raw `schema-usage-candidates` fact + the provenance fixed point. Only runs
  // when `schema-usage` was needed (its raw fact is present); otherwise empty.
  const schemaUsageCandidates = facts.get('schema-usage-candidates') as SchemaUsageCandidatesFact[] | undefined;
  if (schemaUsageCandidates) {
    unresolvedQuerySites = classifyUnresolvedQuerySites(schemaUsageCandidates, resolutionBase);
    // Spec 70 R2 — the `unparseable` half (the `unresolved-query` sibling):
    // re-derive the re-admitted static-SQL arguments the named dialect could not
    // parse, from the same raw fact + fixed point. Threads `sqlDialectReason` so
    // a dialect-undetermined corpus reports the legacy `why`, not the generic
    // fallback string.
    unparseableSql = classifyUnparseableSql(schemaUsageCandidates, {
      ...resolutionBase,
      sqlDialectReason: infra?.sqlDialectReason ?? null,
    });
  }
  return { unprovenQueryReceivers, unresolvedImports, unresolvedQuerySites, unparseableSql };
}

/**
 * §5 DAG — topological sort over the corpus kinds requested, so a corpus producer
 * whose `needs` names another corpus kind runs after it. A `needs` entry naming a
 * file fact is ignored here (file facts are already in `facts` by the time corpus
 * producers run). Kahn's algorithm keyed on the `CORPUS_PRODUCERS[].needs` edges;
 * the result preserves the input order among independent kinds (the determinism
 * anchor), and a cycle (none exists in the declared DAG) falls back to the input
 * order rather than looping forever.
 */
function topoSortCorpusKinds(
  kinds: readonly (keyof typeof CORPUS_PRODUCERS)[],
): (keyof typeof CORPUS_PRODUCERS)[] {
  const corpusSet = new Set<string>(kinds as readonly string[]);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const kind of kinds) inDegree.set(kind, 0);
  for (const kind of kinds) {
    for (const need of CORPUS_PRODUCERS[kind].needs) {
      if (!corpusSet.has(need)) continue; // file fact — already satisfied.
      inDegree.set(kind, (inDegree.get(kind) ?? 0) + 1);
      const list = dependents.get(need) ?? [];
      list.push(kind);
      dependents.set(need, list);
    }
  }

  // Seed the queue with the zero-in-degree kinds in input order (stability).
  const queue: string[] = kinds.filter((k) => (inDegree.get(k) ?? 0) === 0);
  const sorted: string[] = [];
  while (queue.length > 0) {
    const kind = queue.shift()!;
    sorted.push(kind);
    for (const dep of dependents.get(kind) ?? []) {
      const next = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, next);
      if (next === 0) queue.push(dep);
    }
  }
  // A cycle leaves some kinds unsorted; fall back to the input order for them.
  if (sorted.length !== kinds.length) return [...kinds];
  return sorted as (keyof typeof CORPUS_PRODUCERS)[];
}

/**
 * The project's test files, read for reach only (`collectTestFunctions`). They
 * are parsed here, once, because parsing is async and corpus producers are not.
 *
 * @param files - The run's files (a Go test among them is already indexed).
 * @param infra - The run's infrastructure: corpus files, test globs, root, and
 *   the edited tests, whose neighbours are read too (a helper they now call).
 * @returns The `test-functions` fact.
 */
async function readTestRoots(files: readonly InputFile[], infra: PhaseInfra | undefined): Promise<TestFunctionsFact> {
  const edited = (infra?.testDiffs ?? []).map((d) => d.file);
  const beside = await besideEditedTests(edited);
  const corpus = [...new Set([...(infra?.corpusFiles ?? []), ...beside])];
  const fact = await collectTestFunctions(corpus, new Set(files.map((f) => f.path)), infra?.testGlobs ?? DEFAULT_TEST_GLOBS, infra?.projectRoot);
  if (edited.length === 0) return fact;
  return { ...fact, supportModules: await collectTestSupportModules(edited, corpus, infra?.projectRoot) };
}

/**
 * Append `items` to `target` one by one. `target.push(...items)` passes every
 * item as a call argument, and a large generated file (tens of thousands of
 * string literals) overflows the call stack that way: the producer then reads
 * as having thrown, and its fact goes incomplete for the file.
 *
 * @param target - The array appended to.
 * @param items - The items to append, in order.
 */
export function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

/** §6.5 — bounded work queue: run `fn` over `items` with at most `limit` in
 *  flight, returning results in input order. With `limit === 1` this is exactly
 *  a serial loop; with `limit > 1` the queue never holds more than `limit`
 *  in-flight tasks, so a huge repository does not materialize a wall of
 *  concurrent parses. Input order is preserved in the result array, so the
 *  caller's file-sorted merge is the single determinism anchor. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  limit: number,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** §6.1 — one task per file: parse once, run every matching per-(kind, format)
 *  producer, free the tree, and return the file's fact fragments plus its
 *  incomplete (kind) list. The tree never leaves this function (Fact 8), and a
 *  parse failure or throwing producer is scoped to this file — the parent
 *  records `incomplete` rather than aborting (§3.3). */
async function processFile(
  input: InputFile,
  fileKinds: readonly FileFactKind[],
  projectRoot: string | undefined,
  infra?: PhaseInfra,
): Promise<{ file: string; fragments: Map<FileFactKind, unknown[]>; incomplete: FileFactKind[]; shortfalls: OracleShortfall[] }> {
  const pre = infra?.beforeProcess ? undefined : infra?.preProduced?.get(input.path);
  infra?.preProduced?.delete(input.path);
  if (pre && pre.source === input.content) return pre.result;
  const parsed = withRunInputs(await parseOne(input, projectRoot), infra);
  try {
    return await produceFileFacts(input.path, parsed, fileKinds, infra);
  } finally {
    parsed?.ast?.dispose?.();
  }
}

/** One file's produced facts: its fragments per kind, the kinds it left
 *  incomplete, and its oracle shortfalls. */
export interface FileFactsResult {
  file: string;
  fragments: Map<FileFactKind, unknown[]>;
  incomplete: FileFactKind[];
  shortfalls: OracleShortfall[];
}

/** A file's facts produced from another pass's parse, with the text parsed. */
export interface PreProducedFile {
  readonly source: string;
  readonly result: FileFactsResult;
}

/** The run inputs the producers read off every parsed file: the corpus SQL
 *  dialect (Spec 70 R1: SQL facts parse rather than regex) and the vendor
 *  surfaces resolved once per run (Item B: loop-query / data-access read the
 *  installed vendor's own declarations; absent, the empty surface). */
function withRunInputs(parsed: ParsedFile | null, infra: Pick<PhaseInfra, 'sqlDialect' | 'vendorSurfaces'> | undefined): ParsedFile | null {
  let out = parsed;
  if (out && infra?.sqlDialect) out = { ...out, sqlDialect: infra.sqlDialect };
  if (out && infra?.vendorSurfaces) out = { ...out, vendorSurfaces: infra.vendorSurfaces };
  return out;
}

/** The file fact kinds a set of needed kinds names (those a file producer makes). */
function fileFactKindsFor(needed: Iterable<FactKind>): FileFactKind[] {
  return [...needed].filter((k): k is FileFactKind => Object.prototype.hasOwnProperty.call(PRODUCERS, k));
}

/**
 * Produce one file's facts from a parse another pass already made — the
 * pipeline's stage 2 parses every file once, and the phase model reads that
 * parse instead of parsing again. Exactly what this run's own parse would
 * produce: the same parsed-file shape (format, source, AST, adapter, project
 * root, run inputs) through the same producers. Text-only formats (parsed
 * here from source, with no AST) are left to the phase model.
 *
 * @param file - The file's path, as the run lists it.
 * @param source - The text that was parsed.
 * @param ast - The parse.
 * @param adapter - The language adapter that made it.
 * @param infra - The run's phase inputs (enabled rules, dialect, vendor surfaces).
 * @returns The file's facts, or null for a text-only format.
 */
export async function produceFromParse(
  file: string,
  source: string,
  ast: AST,
  adapter: LanguageAdapter,
  infra: Pick<PhaseInfra, 'projectRoot' | 'enabledRules' | 'sqlDialect' | 'vendorSurfaces'>,
): Promise<PreProducedFile | null> {
  const format = formatFor(file);
  if (formatTraits(format).textOnly) return null;
  const parsed = withRunInputs({ file, format, source, ast, adapter, ...(infra.projectRoot ? { projectRoot: infra.projectRoot } : {}) }, infra);
  const fileKinds = fileFactKindsFor(neededFactKinds(activeRules(infra.enabledRules)));
  return { source, result: await produceFileFacts(file, parsed, fileKinds, undefined) };
}

/**
 * Produce a text-only file's phase facts (markup, SQL, env: no grammar, no
 * AST) from its source, for the phase run to reuse rather than read it again.
 *
 * @param file - The file path.
 * @param source - The file's text.
 * @param infra - The run inputs the producers read.
 * @returns The file's facts, or null when its format parses a grammar.
 */
export async function produceTextFile(
  file: string,
  source: string,
  infra: Pick<PhaseInfra, 'projectRoot' | 'enabledRules' | 'sqlDialect' | 'vendorSurfaces'>,
): Promise<PreProducedFile | null> {
  const format = formatFor(file);
  if (!formatTraits(format).textOnly) return null;
  const parsed = withRunInputs({ file, format, source, ...(infra.projectRoot ? { projectRoot: infra.projectRoot } : {}) }, infra);
  const fileKinds = fileFactKindsFor(neededFactKinds(activeRules(infra.enabledRules)));
  return { source, result: await produceFileFacts(file, parsed, fileKinds, undefined) };
}

/** Run every needed file producer over one parsed file (null: it did not parse). */
async function produceFileFacts(
  file: string,
  parsed: ParsedFile | null,
  fileKinds: readonly FileFactKind[],
  infra: Pick<PhaseInfra, 'beforeProcess'> | undefined,
): Promise<FileFactsResult> {
  const input = { path: file };
  const fragments = new Map<FileFactKind, unknown[]>();
  const incomplete: FileFactKind[] = [];
  const shortfalls: OracleShortfall[] = [];

  if (!parsed) {
    // A file whose extension names no format (`.toml`) supplies no fact, so it
    // leaves none incomplete; `formatFor`'s `typescript` fallback would mark
    // every TypeScript fact incomplete for it.
    const format = coverageFormatFor(input.path);
    for (const kind of fileKinds) {
      if (format && fileProducerFor(kind, format)) incomplete.push(kind);
    }
    if (incomplete.length > 0) logMcp('warn', 'phase', 'file did not parse; its facts are incomplete', { file: input.path });
    return { file: input.path, fragments, incomplete, shortfalls };
  }

  for (const kind of fileKinds) {
    const producer = fileProducerFor(kind, parsed.format);
    if (!producer) continue;
    try {
      await infra?.beforeProcess?.(kind, input.path);
      // Spec 38 R2 — per-producer timing on the phase path. The legacy
      // `withRuleTiming` only wrapped the `Universal*Analyzer` visitors, so
      // after the migration the gate's per-rule breakdown reported rule cost
      // (~20 ms) against a ~320 ms gate with the producer cost invisible.
      // Timing each producer's `process` under `producer:<id>` surfaces the
      // fact-build cost in the same slowest-first breakdown as the rules.
      const emitted = withRuleTiming(`producer:${producer.id}`, () => producer.process(parsed)) as unknown[];
      const acc = fragments.get(kind) ?? [];
      appendAll(acc, emitted);
      fragments.set(kind, acc);
      const sf = oracleShortfall(producer.oracle, parsed, emitted, producer.id);
      if (sf) shortfalls.push(sf);
    } catch (error) {
      // The fact is marked incomplete for this file (rules reading it say so);
      // which producer failed, where and why is logged, not swallowed.
      incomplete.push(kind);
      logMcp('warn', 'phase', 'producer threw; its fact is incomplete for this file', {
        producer: producer.id,
        file: input.path,
        error: error instanceof Error ? error.message : String(error),
        at: error instanceof Error ? error.stack?.split('\n').slice(1, 6).map((l) => l.trim()) : undefined,
      });
    }
  }
  return { file: input.path, fragments, incomplete, shortfalls };
}

/**
 * The edit's diffs the rules can judge. A file whose text after the edit
 * could not be read is withheld, with one cannot-fire diagnostic naming it,
 * so its empty text never reads as "everything was removed".
 * @param diffs - The edit's diffs, when the edit is known.
 * @param rules - The rules that judge these diffs.
 * @param diagnostics - The run's diagnostics, appended to.
 * @returns The readable diffs.
 */
function readableDiffs(
  diffs: readonly FileDiff[] | undefined,
  rules: readonly string[],
  diagnostics: CoverageDiagnostic[],
): readonly FileDiff[] | undefined {
  if (!diffs) return undefined;
  for (const d of diffs) {
    if (d.unreadable === undefined) continue;
    diagnostics.push({
      analyzerName: 'shortcuts',
      kind: 'cannot-fire',
      message: `${d.file} is part of the edit but could not be read (${d.unreadable}): ${rules.join(' and ')} could not judge it.`,
      file: d.file,
      line: 1,
      details: { affectedRules: [...rules], cause: 'unreadable-edit' },
    });
  }
  return diffs.filter((d) => d.unreadable === undefined);
}

/** Analyze: run every active migrated rule against exactly its declared facts.
 *  `beforeAnalyze` fires once before the first rule, after `buildFacts` has
 *  completed for every file and every processor level — the §16.5 ordering
 *  observation point. */
async function analyzeAll(
  facts: Map<FactKind, unknown>,
  itemFormats: ItemFormats,
  thresholdsByRule: ReadonlyMap<string, ThresholdValues>,
  infra: PhaseInfra,
): Promise<{ findings: Finding[]; diagnostics: CoverageDiagnostic[]; candidates: CandidateSite[] }> {
  await infra?.beforeAnalyze?.();
  const findings: Finding[] = [];
  const diagnostics: CoverageDiagnostic[] = [];
  const candidates: CandidateSite[] = [];
  const testDiffs = readableDiffs(infra?.testDiffs, ['weakened-test', 'flaky-mask'], diagnostics);
  const configDiffs = readableDiffs(infra?.configDiffs, ['weakened-config', 'flaky-mask'], diagnostics);
  // Test files an edit deletes, or only removes lines from: no added line to sit on.
  const unanchoredTests = new Set((testDiffs ?? []).filter((d) => d.deleted || (d.added.length === 0 && d.removed.length > 0)).map((d) => d.file));
  for (const rule of activeRules(infra?.enabledRules)) {
    const ruleFacts = Object.fromEntries(
      rule.needs.facts.map((f: FactKind) => [f, scopeToFormats(facts.get(f), itemFormats.get(f as FileFactKind), formatsReading(rule.needs.languages, f))]),
    );
    /** Run the rule with these thresholds; keep what it reports on the files `keep` accepts. */
    const runWith = async (thresholds: ThresholdValues, keep: (file: string | undefined) => boolean): Promise<void> => {
      const ctx = {
        facts: ruleFacts,
        formats: rule.needs.formats,
        thresholds,
        projectRoot: infra.projectRoot,
        scoped: infra?.scoped === true,
        editLines: infra?.editLines,
        testDiffs,
        configDiffs,
        sourceEdits: infra?.sourceEdits,
        deletedFiles: infra?.deletedFiles,
        testGlobs: infra?.testGlobs ?? DEFAULT_TEST_GLOBS,
        // §15 — a rule that cannot run pushes its coverage diagnostic onto the
        // run's single diagnostic channel; collected here and carried out on the
        // result rather than left to each rule's private return shape.
        emitDiagnostic: (diagnostic: CoverageDiagnostic) => {
          if (keep(diagnostic.file)) diagnostics.push(diagnostic);
        },
        // Directive H — candidate emission is the audit's only dependency on app/.
        // A rule that declares `dispositions` selects sites *before* its classifier
        // runs and emits each through this channel with the disposition it assigned
        // (including `clean`). Collected here and carried out for the artifact writer.
        emitCandidate: (candidate: CandidateSite) => {
          if (keep(candidate.file)) candidates.push(candidate);
        },
      };
      // Spec 38 R2 — per-rule timing on the phase path (the legacy `withRuleTiming`
      // wrappers no longer run for migrated rules). Records the full async analyze
      // under the rule's ID so the gate's per-rule breakdown reports the dominant
      // rule again, not `(no rules recorded)`.
      const ruleFindings = (await withRuleTimingAsync(rule.id, () => analyzeRule(rule, ctx as never, { tailwindClasses: tailwindClassesFor(infra.projectRoot) })) as readonly Finding[])
        .filter((f) => keep(f.file));
      appendAll(findings, rule.judgesEdits ? onEditLines(ruleFindings, infra?.editLines, rule.judgesRemovals ? unanchoredTests : NO_FILES) : ruleFindings);
    };

    // The run's thresholds judge every file except those a path profile gives
    // other thresholds for this rule; each such group is judged with its own.
    const base = thresholdsByRule.get(rule.id) ?? {};
    const overridden = (infra?.profileGroups ?? [])
      .map((group) => ({ files: group.files, thresholds: groupThresholds(rule, base, group.overrides) }))
      .filter((g): g is { files: ReadonlySet<string>; thresholds: ThresholdValues } => g.thresholds !== undefined);
    const inGroup = (file: string | undefined): boolean => file !== undefined && overridden.some((g) => g.files.has(file));
    if (switchedOn(rule, base)) await runWith(base, (file) => !inGroup(file));
    for (const group of overridden) {
      if (switchedOn(rule, group.thresholds)) await runWith(group.thresholds, (file) => file !== undefined && group.files.has(file));
    }
  }
  return { findings, diagnostics, candidates };
}
