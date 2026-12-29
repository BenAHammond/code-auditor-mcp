/**
 * Audit Runner (Functional)
 * Main orchestrator for running code audits
 */

import { resolvesReceiversByPackage } from './phase/languageSupport.js';
import { promises as fs, readFileSync, realpathSync } from 'fs';
import path from 'path';
import { runGit, withGitMemo } from './git.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { AuditResult, AuditRunnerOptions, AnalyzerResult, Violation, AuditProgress, FunctionMetadata, AuditResultScope, AuditScope, AuditAbortedError, type RuleCoverage, type InputPresence, type FileAccountingSummary, type PipelineConfig, type IndexHandle, type Stage2Visitor, type Stage3Reducer, type Stage4Reducer, type TestCoverageReport, type DeadCluster, type SizeDistribution, type CoverageDiagnostic, type ConventionMiningConfig, allViolations } from './types.js';
import { discoverFiles, discoverFilesDetailed, getSourceExtensions, sourceExtensionOf } from './utils/fileDiscovery.js';
import { compileGlobList } from './utils/globLists.js';
import { FileAccounting } from './services/fileAccounting.js';
import { findLikelyBuildOutput } from './utils/likelyBuildOutput.js';
import { partitionGenerated, gitattributesLines, noteUndeclaredGenerated, collapseClaimedGenerated } from './utils/generatedFiles.js';
import { loadConfig, resolveProjectConfig, type RejectedConfigEntry } from './config/configLoader.js';
import { mergePathProfiles, DEFAULT_TEST_GLOBS } from './config/defaults.js';
import { resolvePathProfile } from './config/pathProfiles.js';
import { profileGroups, type ProfileGroup } from './phase/profileThresholds.js';
import { checkThresholdRationales } from './config/thresholdRationales.js';
import { readProjectLintThresholds, thresholdsToAnalyzerConfig } from './config/lintConfigReader.js';
import { computeThresholdSources } from './config/effectiveConfig.js';
import { applyPresets, getPreset, type Preset } from './presets/presets.js';
import { generateReport } from './reporting/reportGenerator.js';
import { functionRowsForSource, hasFunctionRows } from './codeIndex/functionRows.js';
import { isMcpDebugEnabled, logMcpDebug, logMcpInfo } from './mcpDiagnostics.js';
import { loadBaseline, matchFindings, hashBaseline } from './baseline.js';
import { applyDismissals } from './dismissals.js';
import { fingerprintCandidates } from './fingerprint.js';
import { computeImpact, LATENCY_BUDGET_MS } from './graph/blastRadius.js';
import { buildResolutionEnvironment } from './graph/resolutionEnvironment.js';
import type { Dialect } from './facts/sql.js';

// Import universal analyzers
import { initializeLanguages, SQL_READER } from './languages/index.js';
import { initializeOrmAdapters } from './languages/orm/index.js';
import { writeStyleIndex } from './styles/styleIndexer.js';

import { CodeIndexDB } from './codeIndexDB.js';
import { notifyLegacyIndexLocation } from './legacyIndexNotice.js';
import { gcStaleCacheDirsOnce, type CacheGcResult } from './cacheGc.js';
import { writeAuditToLedger, detectRunInput } from './ledger.js';

// Pipeline imports (Spec 25 — pipeline replaces hand-rolled analyzer loop)
import { runPipeline, makeVisitorStatus, getFilesProcessed, isVisitorStatus } from './pipeline.js';
import { getRuleTimingSortedDesc } from './analyzers/ruleTiming.js';
import {
  createFunctionIndexVisitor,
  createInvariantsReducer,
  createSchemaCodeVisitor,
} from './pipelineAdapters.js';
import { produceFromParse, produceTextFile, runPhaseModel, tailwindThemeFragment, type PhaseInfra, type PreProducedFile } from './phase/phaseModel.js';
import type { SqliteDatabase } from './sqlite/types.js';
import type { StyleDeclarationsFile } from './facts/styles.js';
import { findingSuggestion } from './phase/findingSuggestion.js';
import { enabledPhaseRules, resolvePhaseThresholds } from './phase/config.js';
import { scopedImportCorpus } from './graph/scopedCorpus.js';
import { deletedFiles, editLines, editedFileDiffs, workTreeChangedFiles } from './editLines.js';
import type { EditLines, FileDiff, SourceEdit } from './facts/edits.js';
import { configKind } from './phase/weakenedConfig.js';
import { deriveCoverage, presentFormatsOf, languagesPartlyCovered, analyzersNotRunForLanguage } from './phase/coverage.js';
import { coverageFormatFor, formatFor, formatTraits } from './phase/formats.js';
import { languageOfFormat } from './phase/languageCoverage.js';
import { MIGRATED_RULES, RULE_ANALYZER } from './phase/rules/registry.js';
import type { Finding, FactKind, ReachabilityFact, CandidateSite, UnprovenModule } from './phase/types.js';
import type { CodeBlockFact } from './facts/codeBlocks.js';
import type { FileImportsFact } from './facts/imports.js';
import { computeReachabilityScores } from './phase/reachability.js';
import { seedDryPairs, resolveBlockConfig, type DryPairSeed } from './phase/rules/dry.js';
import { checkUnresolvedReceiverImports, checkUnprovenQueryReceivers, checkUnresolvedQueries, checkUnparseableSql, dedupeCannotFireByReceiver, type UnparseableSql } from './analyzers/universal/schema/codeAnalysis.js';

// Package version — stamped into the build (see constants.ts), not read from
// package.json at runtime, so a stale binary reports the version it was built as.
import { PACKAGE_VERSION } from './constants.js';
import { prismaModelsInCorpus } from './languages/orm/prismaSchema.js';
import type { AST, LanguageAdapter } from './languages/types.js';
import type { VendorSurfaces } from './languages/dataAccess/vendorSets.js';
import { LanguageRegistry } from './languages/LanguageRegistry.js';
import { initParsers } from './languages/tree-sitter/parser.js';
import { escapeRegExp } from './core/regex.js';
import { mergeAnalyzerConfigs } from './config/analyzerConfigLayers.js';
import { pushTo } from './core/collections.js';
const TOOL_VERSION = PACKAGE_VERSION;

// Initialize the canonical language system once
initializeLanguages();

// Initialize ORM adapters for cross-domain schema extraction (Spec 15 R2)
initializeOrmAdapters();

/** Schema sub-visitor names — shown as separate rows in the CLI table. */
const SCHEMA_SUB_VISITORS = ['schema-sql', 'schema-code', 'schema-prisma', 'schema-json'];

/**
 * CPU time consumed since `start` (a prior `process.cpuUsage()` snapshot), in
 * milliseconds. Load-independent: wall clock measures how long the run took on
 * the wall (inflated by co-tenant load), CPU time measures how much processor
 * the run's rules actually burned. The gate-budget check asserts on this.
 */
function cpuDurationMs(start: NodeJS.CpuUsage): number {
  const cpu = process.cpuUsage(start);
  return (cpu.user + cpu.system) / 1000;
}

/** An empty visitor result for an analyzer that emitted nothing this run. The
 *  call sites below shared the same four-field object literal (violations,
 *  status, executionTime, analyzerName); this factory keeps the shape in one
 *  place so a new field can't drift between them. */
function makeEmptyAnalyzerResult(analyzerName: string, filesProcessed: number): AnalyzerResult {
  return {
    violations: [],
    status: makeVisitorStatus(filesProcessed),
    executionTime: 0,
    analyzerName,
  };
}

/**
 * Account for languages some rule declares it does not cover yet: their files
 * were examined by part of the rule set (partially analyzed), and an analyzer
 * none of whose rules covers any present file did not run on them (notRun,
 * naming the language) instead of reading as ran-and-clean.
 *
 * @param files - The run's files.
 * @param fileAccounting - The run's accounting, reclassified in place.
 * @param enabledRules - The enabled rule subset.
 * @param coverage - The run's per-rule coverage.
 * @param analyzerResults - The run's analyzer results, statuses corrected in place.
 * @returns The new accounting summary when any file was reclassified, else undefined.
 */
function accountUncoveredLanguages(
  files: readonly string[],
  fileAccounting: FileAccounting,
  enabledRules: ReadonlySet<string> | undefined,
  coverage: readonly RuleCoverage[],
  analyzerResults: Record<string, AnalyzerResult>,
): FileAccountingSummary | undefined {
  for (const [group, reason] of analyzersNotRunForLanguage(coverage)) {
    const result = analyzerResults[group];
    if (result && result.status.status === 'visitor-ran' && result.violations.length === 0) {
      result.status = { status: 'notRun', reason };
    }
  }
  const partlyCovered = languagesPartlyCovered(MIGRATED_RULES, enabledRules);
  if (partlyCovered.size === 0) return undefined;
  for (const file of files) {
    const format = coverageFormatFor(file);
    const language = format ? languageOfFormat(format) : undefined;
    if (language && partlyCovered.has(language)) fileAccounting.reclassifyAnalyzedToPartiallyAnalyzed(file);
  }
  return fileAccounting.summary();
}

/**
 * Spec 68 §15 — the full pipeline stage set, always run. Derived from the
 * migrated rules' own `analyzer` labels (each `RuleDefinition` carries the
 * namespace it re-emits into) plus the pipeline-only `invariants` reducer
 * (user-defined rules from `.codeauditor.json`; it auto-disables when none are
 * configured). No selection remains: `indexOnly` skips analysis wholesale, but
 * config cannot pick a subset of analyzers.
 */
const RUN_ANALYZERS: string[] = [
  ...new Set(MIGRATED_RULES.map((r) => r.analyzer)),
  'invariants',
].sort();

/**
 * §6.6 — the phase-model pool size. Defaults to `max(1, cpus - 1)` and is a
 * config threshold (env `CODE_AUDITOR_WORKERS`), never a selection gate: the
 * fact merge is file-sorted, so the value never reorders findings (§6.4).
 * `CODE_AUDITOR_WORKERS=1` is the determinism-test escape hatch that forces the
 * serial path for byte-identical-report comparisons.
 */
function resolveWorkerCount(): number {
  const env = Number(process.env.CODE_AUDITOR_WORKERS);
  if (Number.isInteger(env) && env > 0) return env;
  return Math.max(1, os.cpus().length - 1);
}

/**
 * Resolve the effective run configuration: load `.codeauditor.json` (walking up
 * from the audit path so a scoped `--path src` still finds project-root config),
 * enforce the Spec 36 R5 threshold-rationale guard, merge the project's own lint
 * thresholds as a base layer, apply shareable presets, and merge built-in path
 * profiles. Returns everything `run` needs to proceed plus the diagnostics that
 * surface in result metadata (`rejected`, `lintConfigDiagnostics`).
 */
async function resolveRunConfig(
  baseOptions: AuditRunnerOptions,
  runOptions?: AuditRunnerOptions,
) {
  const rootForConfig = runOptions?.projectRoot || baseOptions.projectRoot || process.cwd();
  // Defaults apply with or without a config file — the same resolution
  // `print-config` reports (resolveProjectConfig is the single path).
  const resolved = await resolveProjectConfig(rootForConfig);
  const configPath = resolved.configPath;
  const fileConfig: Partial<AuditRunnerOptions> = resolved.config;
  const rejected: RejectedConfigEntry[] = resolved.rejected;
  const mergedOptions: AuditRunnerOptions = {
    ...fileConfig,
    ...baseOptions,
    ...runOptions,
    // A threshold or rationale written in the project config still counts when
    // a caller passes its own (an MCP audit's stored ones): merged per analyzer
    // and per key, not replaced.
    analyzerConfigs: mergeAnalyzerConfigs(fileConfig.analyzerConfigs, baseOptions.analyzerConfigs, runOptions?.analyzerConfigs),
    rationales: { ...fileConfig.rationales, ...baseOptions.rationales, ...runOptions?.rationales },
  };

  // Spec 36 R5 — a threshold change needs a written rationale. Check the
  // user-facing analyzerConfigs layer (project config + inline options)
  // BEFORE presets merge in, so curated presets never trip the guard. Any
  // changed threshold without a rationale is a config error, not a warning.
  const thresholdCheck = checkThresholdRationales(
    mergedOptions.analyzerConfigs as Record<string, unknown> | undefined,
    mergedOptions.rationales,
  );
  if (thresholdCheck.errors.length > 0) {
    const message = [
      'Configuration error — threshold changes require a rationale (Spec 36 R5):',
      ...thresholdCheck.errors.map((e) => `  - ${e}`),
    ].join('\n');
    throw new Error(message);
  }
  const thresholdChanges = thresholdCheck.changes.map((c) => ({
    key: c.key,
    defaultValue: c.defaultValue,
    effectiveValue: c.effectiveValue,
  }));

  // ── Spec 50 R2 — project lint config as threshold authority ──────────
  // Read the project's own ESLint config (flat or legacy) and merge its size
  // thresholds (max-lines-per-function, max-params, complexity) as a base layer
  // UNDER the user's analyzerConfigs. Because we only fill keys the project did
  // not set, `.codeauditor.json` always wins. Runs AFTER checkThresholdRationales
  // so lint-sourced values never trip the Spec 36 R5 guard. Fail-open: no config,
  // or an unloadable config, is absent — defaults, not an error.
  const projectAnalyzerConfigs = (mergedOptions.analyzerConfigs ?? {}) as Record<string, unknown>;
  const lintRoot = path.resolve(mergedOptions.projectRoot || process.cwd());
  const lintResult = await readProjectLintThresholds(lintRoot);
  const lintThresholds: Record<string, number> = lintResult?.thresholds ?? {};
  // Spec 61 R3.2 — an ESLint config that exists but could not be read
  // statically is a `cannot-fire` coverage diagnostic, surfaced (never
  // silently treated as "no config").
  const lintConfigDiagnostics = lintResult?.diagnostic ? [lintResult.diagnostic] : [];
  if (Object.keys(lintThresholds).length > 0) {
    mergedOptions.analyzerConfigs = mergeLintUnderProject(
      thresholdsToAnalyzerConfig(lintThresholds),
      projectAnalyzerConfigs,
    );
  }

  // Resolve shareable presets (Spec 38 R4). Unknown ids are dropped (matching
  // mergePresets semantics); the merged preset layer becomes the base under
  // the project config / run options already present in mergedOptions.
  const presetIds = Array.isArray(mergedOptions.presets) ? mergedOptions.presets : [];
  if (presetIds.length > 0) {
    mergedOptions.analyzerConfigs = applyPresets(presetIds, mergedOptions.analyzerConfigs);
  }

  // Spec 50 R2 — which config layer supplied each size threshold (coverage output).
  const resolvedPresets: Preset[] = presetIds
    .map((id) => getPreset(id))
    .filter((p): p is Preset => p !== undefined);
  const thresholdSources = computeThresholdSources({
    projectConfig: projectAnalyzerConfigs,
    lintThresholds,
    presets: resolvedPresets,
  });

  // Always merge built-in path profiles (none ship today — the compiled-in
  // "scripts-and-tests" gate exemption was removed). This stays as the seam
  // that would apply any future built-in profile to corpus audits and to
  // projects without a .codeauditor.json.
  mergedOptions.pathProfiles = mergePathProfiles(
    mergedOptions.pathProfiles,
    (mergedOptions as any).builtin
  );

  return {
    mergedOptions,
    configPath,
    rejected,
    lintConfigDiagnostics,
    thresholdChanges,
    thresholdSources,
  };
}

/**
 * Resolve the audit's file set from the configured scope (`all`, `git:<ref>`,
 * `changed`, or an explicit files array), detect changed functions for scoped
 * runs, compute blast-radius impact for those functions, and re-walk discovery
 * for the unfiltered corpus file list (the import classifier's input — see the
 * Spec 60.1 Correction 1 comment below). Returns everything `run` needs to
 * build the pipeline, plus `scope`/`isScoped`/`scopeResultType` for downstream
 * metadata and the ledger.
 */
async function discoverAuditFiles(
  mergedOptions: AuditRunnerOptions,
  root: string,
  fileAccounting: FileAccounting,
) {
  const scope = mergedOptions.scope ?? 'all';
  const isScoped = scope !== 'all';
  const scopeResultType: AuditResultScope = isScoped ? 'scoped' : 'full';

  reportProgress(mergedOptions, {
    phase: 'discovery',
    message: `Discovering files... (scope: ${scopeResultType})`
  });

  const { files, skippedExtensions, changedScopeNoBaseline, changedScopeNoGit, generatedFiles, undeclaredGeneratedFiles } = await resolveDiscoveryScope(mergedOptions, scope, fileAccounting);

  throwIfAborted(mergedOptions.abortSignal);

  // Detect changed functions for non-all scopes
  let changedFunctions: FunctionMetadata[] | undefined;
  if (isScoped && files.length > 0) {
    changedFunctions = await detectChangedFunctionsForScope(mergedOptions, files);
  }

  let blastRadius: import('./types.js').BlastRadiusImpact | undefined;
  if (isScoped && changedFunctions && changedFunctions.length > 0) {
    blastRadius = await computeBlastRadiusForScope(mergedOptions, changedFunctions);
  }

  const corpusFiles = await buildImportClassifierCorpus(mergedOptions, root, files, isScoped);

  logMcpInfo('discovery', 'file discovery finished', {
    projectRoot: path.resolve(root),
    totalFiles: files.length,
    corpusFiles: corpusFiles.length,
    scope: scopeResultType,
    indexFunctions: !!mergedOptions.indexFunctions
  });

  return {
    files,
    changedFunctions,
    skippedExtensions,
    blastRadius,
    corpusFiles,
    scope,
    isScoped,
    scopeResultType,
    changedScopeNoBaseline,
    changedScopeNoGit,
    generatedFiles,
    undeclaredGeneratedFiles,
  };
}

/**
 * Resolve the audit scope into a concrete file list. This is the dispatch the
 * orchestrator used to hold inline: `git:<ref>` diffs the worktree, `changed`
 * reads the index's modified-file set, an array of paths/globs is an explicit
 * files scope, and anything else is the full discovery walk.
 */
async function resolveDiscoveryScope(
  mergedOptions: AuditRunnerOptions,
  scope: AuditScope,
  fileAccounting: FileAccounting,
): Promise<{
  files: string[];
  skippedExtensions: Array<{ ext: string; count: number }> | undefined;
  changedScopeNoBaseline: boolean;
  /** A bare `changed` outside a git work tree: new files could not be told apart. */
  changedScopeNoGit: boolean;
  /** Files whose header declares them generated: read as context, their
   *  findings not reported (`excludeGenerated`). */
  generatedFiles: string[];
  /** Audited files whose header says they are generated in words no marker
   *  recognises: named, with how to declare them. */
  undeclaredGeneratedFiles: string[];
}> {
  let files: string[];
  let generatedFiles: string[] = [];
  let undeclaredGeneratedFiles: string[] = [];
  // True when a bare `changed` scope found no baseline in the index to diff
  // against (an empty `functions` table). That is "the diff cannot be computed",
  // not "nothing changed" — surfaced as a diagnostic so the run never reports a
  // false clean. Explicit-files and all/other scopes leave this false.
  let changedScopeNoBaseline = false;
  let changedScopeNoGit = false;
  // Extensions present on disk that discovery skipped (Spec 43 R5 follow-up).
  // Populated only for the `all` scope — scoped runs are explicitly scoped by
  // the user, so "what wasn't analyzed" there is the scope itself, not the
  // extension filter.
  let skippedExtensions: Array<{ ext: string; count: number }> | undefined;

  if (typeof scope === 'string' && scope.startsWith('git:')) {
    // git:<ref> scope
    const gitRef = scope.slice(4);
    files = resolveGitScopeFiles(mergedOptions, gitRef);
    logMcpInfo('discovery', 'git scope resolved', {
      ref: gitRef,
      fileCount: files.length
    });
  } else if (scope === 'changed') {
    // Changed scope: detect modified files. Fail open on an unavailable index
    // (a future schema version is the sharpest case): when the caller pinned
    // explicit files we audit those without touching the index; otherwise there
    // is nothing to diff against, so the run degrades to zero files and the
    // analyze phase reports the index skip as a coverage diagnostic (never a
    // fatal — the hook must complete with the exit code it would otherwise have).
    let db: CodeIndexDB | undefined;
    try {
      db = CodeIndexDB.getInstance(undefined, mergedOptions.projectRoot || process.cwd());
      await db.initialize();
    } catch (err) {
      logMcpInfo('discovery', 'changed scope index unavailable (continuing)', {
        error: err instanceof Error ? err.message : String(err)
      });
    }
    let modifiedFiles: string[];
    if (mergedOptions.explicitFiles !== undefined) {
      modifiedFiles = mergedOptions.explicitFiles;
    } else if (db) {
      // `undefined` here means *no baseline* (an empty `functions` table) — a
      // different answer from `[]` ("baseline present, nothing modified"). The
      // former is reported as an uncomputable diff, never as a clean run. The
      // `db`-unavailable case (init threw, e.g. a future schema version) keeps
      // its existing fail-open zero-file path and the later engine-error
      // diagnostic.
      const root = path.resolve(mergedOptions.projectRoot || process.cwd());
      // Files git sees as new or changed, kept to the project's own scope
      // (include/exclude paths, analyzable extensions): the ones the index never
      // recorded are changed too, or a file the edit created is never judged.
      const fromGit = workTreeChangedFiles(root);
      if (fromGit === null) changedScopeNoGit = true;
      let candidates: string[] = [];
      if (fromGit && fromGit.length > 0) {
        const inScope = new Set((await discoverProjectFiles({ ...mergedOptions, explicitFiles: undefined })).files);
        candidates = fromGit.filter((f) => inScope.has(f));
      }
      const detected = await db.detectModifiedFiles(candidates, fromGit !== null);
      if (detected === undefined) changedScopeNoBaseline = true;
      modifiedFiles = detected ?? [];
    } else {
      modifiedFiles = [];
    }
    files = [...new Set(modifiedFiles.map((f) => path.resolve(f)))].sort();
    logMcpInfo('discovery', 'changed scope resolved', {
      fileCount: files.length,
      noBaseline: changedScopeNoBaseline
    });
  } else if (Array.isArray(scope)) {
    // files scope: explicit file paths/globs
    files = await resolveFilesScope(mergedOptions, scope);
    logMcpInfo('discovery', 'files scope resolved', {
      fileCount: files.length
    });
  } else {
    // all scope: current behavior
    const discovered = await discoverProjectFiles(mergedOptions, fileAccounting);
    files = discovered.files;
    skippedExtensions = discovered.skippedExtensions;
  }

  // Generated files (header `// Code generated … DO NOT EDIT.`, or the repo's
  // own `linguist-generated` attribute) stay in the run as context — a
  // generated `wire_gen.go` imports every provider package, sqlc's `db.go`
  // declares the DB handle hand-written queries use — but with
  // `excludeGenerated` on (the default) their own findings are not reported.
  if (mergedOptions.excludeGenerated !== false && files.length > 0) {
    const partition = await partitionGenerated(files, path.resolve(mergedOptions.projectRoot || process.cwd()));
    generatedFiles = partition.generated;
    undeclaredGeneratedFiles = partition.undeclared;
  }

  return { files, skippedExtensions, changedScopeNoBaseline, changedScopeNoGit, generatedFiles, undeclaredGeneratedFiles };
}

/**
 * Detect changed functions for a scoped run via the code index (Spec 60.1).
 * Returns `undefined` when the index is unavailable — the caller treats that as
 * "no diff to report", never a fatal.
 */
async function detectChangedFunctionsForScope(
  mergedOptions: AuditRunnerOptions,
  files: string[],
): Promise<FunctionMetadata[] | undefined> {
  try {
    const db = CodeIndexDB.getInstance(undefined, mergedOptions.projectRoot || process.cwd());
    await db.initialize();
    const detection = await db.detectChangedFunctions(files);
    logMcpInfo('discovery', 'changed function detection', {
      changedFunctionCount: detection.changedFunctions.length,
      deletedCount: detection.deletedFunctions.length,
      errors: detection.errors.length
    });
    return detection.changedFunctions;
  } catch (err) {
    logMcpInfo('discovery', 'changed function detection failed (continuing)', {
      error: err instanceof Error ? err.message : String(err)
    });
    return undefined;
  }
}

/**
 * Compute transitive-caller impact for changed functions (Spec 14 R6). Advisory:
 * on error, or when the 100ms budget is exceeded, this returns `undefined` and
 * the feature is disabled for the run — never a fatal.
 */
async function computeBlastRadiusForScope(
  mergedOptions: AuditRunnerOptions,
  changedFunctions: FunctionMetadata[],
): Promise<import('./types.js').BlastRadiusImpact | undefined> {
  try {
    const db = CodeIndexDB.getInstance(undefined, mergedOptions.projectRoot || process.cwd());
    const rawDb = db.rawDb;
    const functionIds: number[] = [];
    // One batched query per chunk of changed functions, not one query per
    // function (loop-query). `changedFunctions` can be large, so chunk to the
    // SQLite bind-parameter cap; `ORDER BY id` + first-wins by (name, file_path)
    // reproduces the old `.get` (first matching row) semantics exactly.
    const idByKey = new Map<string, number>();
    const BATCH = 900;
    for (let i = 0; i < changedFunctions.length; i += BATCH) {
      const chunk = changedFunctions.slice(i, i + BATCH);
      const orClause = chunk.map(() => '(name = ? AND file_path = ?)').join(' OR ');
      const params = chunk.flatMap((fn) => [fn.name, fn.filePath]);
      const rows = rawDb.prepare(
        `SELECT id, name, file_path FROM functions WHERE ${orClause} ORDER BY id`
      ).all(...params) as Array<{ id: number; name: string; file_path: string }>;
      for (const r of rows) {
        const key = `${r.name}\0${r.file_path}`;
        if (!idByKey.has(key)) idByKey.set(key, r.id);
      }
    }
    for (const fn of changedFunctions) {
      const id = idByKey.get(`${fn.name}\0${fn.filePath}`);
      if (id != null) functionIds.push(id);
    }

    if (functionIds.length === 0) return undefined;

    const impact = computeImpact(rawDb, functionIds);
    if (impact.latencyMs > LATENCY_BUDGET_MS) {
      logMcpInfo('blast-radius',
        `latency ${impact.latencyMs}ms exceeds ${LATENCY_BUDGET_MS}ms budget — blast radius disabled for this run`,
        {}
      );
      return undefined;
    }
    logMcpInfo('blast-radius', 'computed', {
      editedFunctionCount: impact.editedFunctionCount,
      transitiveCallers: impact.transitiveCallers,
      reachableExports: impact.reachableExports,
      latencyMs: impact.latencyMs,
    });
    return impact;
  } catch (err) {
    // Blast radius is advisory — non-fatal
    logMcpInfo('blast-radius', 'computation failed (continuing)', {
      error: err instanceof Error ? err.message : String(err)
    });
    return undefined;
  }
}

/**
 * Build the import classifier's corpus file set (Spec 60.1 Correction 1). The
 * classifier's corpus must be the UNFILTERED stage-1 discovery list, not the
 * audit's `files` list, which is narrowed at two points before `_infra` is
 * built:
 *   1. The polyglot dispatch narrows `files` to the per-language list it
 *      actually hands to the TypeScript analyzer — files with no detectable
 *      language (`.json`, `.sql`) drop out here.
 *   2. `filterFiles` (fileDiscovery.ts, called from `findFiles`) applies
 *      `includePaths` as a positive-selection glob filter — a `.json` file that
 *      survives step 1 is dropped here (or by the default `includePaths` from
 *      config/defaults.ts, which omits `.json`).
 * Either way `_infra.files` no longer contains `.json`, so a real
 * `./invariant-rules.schema.json` import classifies `internal-broken`.
 * Classification answers "does this import resolve to a real file", independent
 * of what the audit chooses to analyze.
 *
 * For a full (`all`) audit the corpus is the unfiltered discovery walk. For a
 * scoped run that walk is the defect Spec 68 §hook-contract names: a
 * single-file scope must not enumerate the whole project. A scoped run's corpus
 * is instead "the files in scope + whatever the index already holds about the
 * rest" — the indexed source files (`functions.file_path`) plus every file the
 * index has ever resolved an import to (`import_specifiers.resolved_path`, which
 * is how non-function import targets like `.json`/`.css`/`.sql` stay classifiable
 * without a walk). The index is as of its last sync, so the paths the in-scope
 * files' relative imports could resolve to are then probed one by one
 * (`scopedImportCorpus`): a file added since resolves, a file deleted since no
 * longer does. If the index is unavailable the in-scope files and what they
 * import remain; an unresolved import reads `internal-broken`, never a fatal.
 */
async function buildImportClassifierCorpus(
  mergedOptions: AuditRunnerOptions,
  root: string,
  files: string[],
  isScoped: boolean,
): Promise<string[]> {
  if (!isScoped) {
    return discoverFiles(root);
  }

  const known = new Set<string>();
  try {
    const db = CodeIndexDB.getInstance(undefined, mergedOptions.projectRoot || process.cwd());
    await db.initialize();
    const indexed = db.rawDb
      .prepare('SELECT DISTINCT file_path AS p FROM functions')
      .all() as Array<{ p: string }>;
    for (const { p } of indexed) known.add(p);
    const resolved = db.rawDb
      .prepare('SELECT DISTINCT resolved_path AS p FROM import_specifiers WHERE resolved_path IS NOT NULL')
      .all() as Array<{ p: string }>;
    for (const { p } of resolved) known.add(p);
  } catch {
    // Index unavailable — the in-scope files and what they import remain.
  }
  // The index is as of its last sync: probe what the in-scope files import.
  return scopedImportCorpus(files, known, {
    // A changed file may be a deletion: missing reads as null, any other
    // failure is the run's to report.
    read: (file) => fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    }),
    exists: (file) => fs.stat(file).then((s) => s.isFile(), () => false),
  });
}

/**
 * Collect per-file function metadata for the index (Spec 44 / Spec 60.1). Only
 * script files are extracted here; Go files are indexed by the SOLID analyzer
 * directly. Threads the abort signal and a progress callback so a long extraction
 * stays cancellable and observable.
 */
async function collectIndexedFunctions(
  mergedOptions: AuditRunnerOptions,
  files: string[],
): Promise<{
  collectedFunctions: FunctionMetadata[];
  fileToFunctionsMap: Map<string, FunctionMetadata[]>;
}> {
  let collectedFunctions: FunctionMetadata[] = [];
  const fileToFunctionsMap = new Map<string, FunctionMetadata[]>(); // Track functions per file for sync

  if (mergedOptions.indexFunctions) {
    reportProgress(mergedOptions, {
      phase: 'function-indexing',
      message: 'Collecting functions from files...'
    });

    // Every file of a language whose functions are indexed, read by the same
    // row builder the audit's own index write uses.
    const scriptFiles = files.filter((f) => hasFunctionRows(f));

    logMcpInfo('function-indexing', 'extracting functions from script files', {
      scriptFileCount: scriptFiles.length
    });

    for (let i = 0; i < scriptFiles.length; i++) {
      try {
        if (i % 10 === 0) {
          throwIfAborted(mergedOptions.abortSignal);
        }
        if (i > 0 && i % 50 === 0) {
          logMcpInfo('function-indexing', 'progress', {
            current: i,
            total: scriptFiles.length
          });
        }
        const fileFunctions = await functionRowsForSource(await fs.readFile(scriptFiles[i], 'utf8'), scriptFiles[i], {
          unusedImportsConfig: mergedOptions.unusedImportsConfig
        });
        collectedFunctions.push(...fileFunctions);
        fileToFunctionsMap.set(scriptFiles[i], fileFunctions); // Store for sync

        reportProgress(mergedOptions, {
          phase: 'function-indexing',
          current: i + 1,
          total: scriptFiles.length,
          message: `Collected ${fileFunctions.length} items from ${scriptFiles[i]}`
        });
        if (isMcpDebugEnabled()) {
          logMcpDebug('function-indexing', scriptFiles[i], {
            symbols: fileFunctions.length
          });
        }
      } catch (error) {
        logMcpInfo('function-indexing', 'extract failed (continuing)', {
          file: scriptFiles[i],
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  return { collectedFunctions, fileToFunctionsMap };
}

/** Everything the pipeline stage produces that `run` folds into the result. */
interface PipelineRunResult {
  analyzerResults: Record<string, AnalyzerResult>;
  phaseFindings: Finding[];
  phaseIncompleteFacts: ReadonlyMap<FactKind, ReadonlySet<string>>;
  phaseReachability: Map<string, number> | undefined;
  /** Directive H — candidate sites emitted by the migrated rules, for the
   *  `--emit-candidates` artifact writer. */
  phaseCandidates: CandidateSite[];
  /** Directive J — number of distinct receiver resolutions the phase pipeline
   *  performed (the `handleVerdictCache` size after the pass). */
  receiverResolutions: number;
  pipelineCoverage: RuleCoverage[] | undefined;
  pipelineTableCatalog: Array<{ table: string; sources: any[] }> | undefined;
  pipelineStageTiming: Record<string, number> | undefined;
  pipelineSkippedFiles: Array<{ filePath: string; bytes: number; reason: string }> | undefined;
  pipelineUnparsedFiles: Array<{ filePath: string; reason: string }> | undefined;
  pipelineInputPresence: InputPresence | undefined;
  pipelineRuleTiming: Array<{ ruleId: string; totalMs: number; calls: number }> | undefined;
  pipelineFileAccounting: FileAccountingSummary | undefined;
  pipelineDiagnostics: Array<{ analyzerName: string; kind: string; message: string; file?: string; line?: number; details?: Record<string, unknown> }> | undefined;
  pipelineTestCoverage: TestCoverageReport | undefined;
  pipelineDeadClusters: DeadCluster[] | undefined;
  pipelineSizeDistributions: SizeDistribution[] | undefined;
  indexFactsWritten: number;
  writeIndexFactsMs: number;
  /** The index this run wrote to, when it could open one; reported findings are recorded in it. */
  auditIndex: CodeIndexDB | undefined;
}

/** The visitor/reducer/bundle set produced by the pipeline-adapter assembly. */
interface PipelineAdapterBundle {
  pipelineVisitors: Stage2Visitor[];
  pipelineReducers: Stage3Reducer[];
  pipelineDerivedReducers: Stage4Reducer[];
}

/**
 * Assemble the Stage-2 visitors / Stage-3 reducers / Stage-4 derived reducers
 * for this run. Spec 68 §15 — once every registry rule is migrated, the legacy
 * pipeline's rule-emitting visitors/reducers are skipped (their findings are
 * stripped to zero at the both-paths split); only the infrastructure with a
 * side-effect the phase model reads from the index keeps running.
 */
function buildPipelineAdapters(analyzers: string[]): PipelineAdapterBundle {
  const pipelineVisitors: Stage2Visitor[] = [];
  const pipelineReducers: Stage3Reducer[] = [];
  const pipelineDerivedReducers: Stage4Reducer[] = [];

  // Always-on infrastructure: function-index visitor populates the
  // `functions` table so conventions + cross-domain reducers have data
  // even on a cold run with no prior index sync.
  pipelineVisitors.push(createFunctionIndexVisitor());

  // The invariant reducer is pipeline-only (its rules come from
  // `.codeauditor.json`, not the registry), so it always runs; it is the only
  // pipeline stage that emits findings.
  if (analyzers.includes('invariants')) pipelineReducers.push(createInvariantsReducer());
  // The schema-code visitor emits no findings; it runs for the ORM/DDL table
  // catalog it builds.
  if (analyzers.includes('schema')) pipelineVisitors.push(createSchemaCodeVisitor());

  return {
    pipelineVisitors,
    pipelineReducers,
    pipelineDerivedReducers,
  };
}

/**
 * Build the per-analyzer namespaced config passed to every pipeline stage. Each
 * analyzer gets its own namespace; `_infra` holds shared infrastructure keys.
 */
function buildPipelineAnalyzerConfig(
  analyzers: string[],
  mergedOptions: AuditRunnerOptions,
  root: string,
  files: string[],
  corpusFiles: string[],
  provenanceTiming: { totalMs: number },
): Record<string, Record<string, unknown>> {
  const pipelineAnalyzerConfig: Record<string, Record<string, unknown>> = {};
  for (const name of analyzers) {
    pipelineAnalyzerConfig[name] = { ...(mergedOptions.analyzerConfigs?.[name] ?? {}) };
  }
  // The function-index visitor writes each row's unused imports under the
  // audit's unused-import settings.
  pipelineAnalyzerConfig['function-index'] = { unusedImportsConfig: mergedOptions.unusedImportsConfig };
  // Spec 70 R1 — the corpus's dialect is threaded to the data-access analyzer
  // (whose SQL-content facts parse rather than regex) and to DB-receiver
  // resolution. Explicit config (`databaseType`) overrides detection; otherwise
  // the dialect is *detected* from the dependency manifest (pg/neon → postgres,
  // better-sqlite3/D1 → sqlite, mysql2 → mysql). A null dialect means the SQL
  // facts `cannot-fire` — and `sqlDialectReason` names *why* (undetermined or
  // ambiguous) so the abstention is visible rather than silent.
  const resolution = buildResolutionEnvironment(root, {
    databaseType: mergedOptions.databaseType as string | undefined,
    importVirtualModules: mergedOptions.importVirtualModules,
    corpusFiles,
  });
  const sqlDialect: Dialect | null = resolution.sqlDialect;
  const sqlDialectReason: string | null = resolution.sqlDialectReason;
  // Spec 62 Amendment B — the missing-org-filter Stage-4 reducer reads the
  // data-access config namespace, so it inherits the data-access analyzer's
  // config rather than a fresh empty namespace.
  if (analyzers.includes('data-access')) {
    pipelineAnalyzerConfig['data-access'] = {
      ...(pipelineAnalyzerConfig['data-access'] ?? {}),
      dialect: sqlDialect,
    };
    pipelineAnalyzerConfig['data-access-org-filter'] = { ...(pipelineAnalyzerConfig['data-access'] ?? {}) };
  }
  // Pass invariant rules from .codeauditor.json into the invariants pipeline config.
  if (analyzers.includes('invariants') && (mergedOptions as any).rules) {
    pipelineAnalyzerConfig['invariants'] = {
      ...(pipelineAnalyzerConfig['invariants'] ?? {}),
      rules: (mergedOptions as any).rules,
    };
  }
  // Cross-domain config lives at the top level (not analyzerConfigs)
  if (analyzers.includes('cross-domain') && (mergedOptions as any).crossDomain) {
    pipelineAnalyzerConfig['cross-domain'] = {
      ...(pipelineAnalyzerConfig['cross-domain'] ?? {}),
      ...(mergedOptions as any).crossDomain,
    };
  }
  // Schema config: all table discovery flows through visitors and facts.
  if (analyzers.includes('schema')) {
    const scConfig = mergedOptions.analyzerConfigs?.schema ?? {};
    const schemaConfig = {
      ...(pipelineAnalyzerConfig['schema'] ?? {}),
      sqlTagNames: scConfig.sqlTagNames ?? ['sql', 'db'],
      dbBindingNames: scConfig.dbBindingNames ?? ['env.DB'],
      fileGateGlobs: scConfig.fileGateGlobs,
      maxQueriesPerFunction: scConfig.maxQueriesPerFunction,
      validateQueryPatterns: scConfig.validateQueryPatterns,
      checkNamingConventions: scConfig.checkNamingConventions,
      tableSources: scConfig.tableSources,
      dbWrapperNames: scConfig.dbWrapperNames,
      detection: scConfig.detection,
      schemas: scConfig.schemas,
      knownTables: scConfig.knownTables,
      // Spec 70 R2 — thread the corpus's named dialect so a provenanced static
      // SQL argument that the dialect cannot parse (PRAGMA/VACUUM/ANALYZE) is
      // reported as unreadable (cannot-fire), not silently "no tables".
      sqlDialect,
      // Spec 70 (detection) — the named reason when the dialect is null, so an
      // undetermined/ambiguous corpus emits a "dialect undetermined" cannot-fire
      // rather than reading the empty reference set as clean.
      sqlDialectReason,
    };
    pipelineAnalyzerConfig['schema'] = schemaConfig;
    // Pipeline resolves config by visitor name; the schema-* sub-visitors need
    // the same namespace as the schema reducer.
    for (const sub of ['schema-code', 'schema-sql', 'schema-prisma', 'schema-json']) {
      pipelineAnalyzerConfig[sub] = schemaConfig;
    }
  }
  // Global/infrastructure settings passed to all pipeline stages
  pipelineAnalyzerConfig['_infra'] = {
    pathProfiles: mergedOptions.pathProfiles,
    projectRoot: root,
    _provenanceTiming: provenanceTiming,
    files,
    corpusFiles,
    importVirtualModules: resolution.importVirtualModules,
    tsconfigAliases: resolution.tsconfigAliases,
    packageEntryPoints: resolution.packageEntryPoints,
    declaredTypePackages: resolution.declaredTypePackages,
    loaderManifests: resolution.loaderManifests,
    // Spec 70 R1 — surfaced under `_infra` so `runPipeline` can hand the named
    // dialect to the phase model's data-access producer without reading the
    // data-access namespace.
    sqlDialect,
    // Spec 70 (detection) — the named reason when `sqlDialect` is null.
    sqlDialectReason,
    // The warehouse dialect a statement the main grammar rejects is retried under.
    sqlWarehouse: resolution.sqlWarehouse,
  };

  return pipelineAnalyzerConfig;
}

/**
 * Assemble the `PipelineConfig` handed to `runPipeline`.
 */
function buildPipelineConfig(inputs: {
  mergedOptions: AuditRunnerOptions;
  root: string;
  files: string[];
  isScoped: boolean;
  fileAccounting: FileAccounting;
  analyzers: string[];
  auditIndex: CodeIndexDB | undefined;
  pipelineAnalyzerConfig: Record<string, Record<string, unknown>>;
  pipelineVisitors: Stage2Visitor[];
  pipelineReducers: Stage3Reducer[];
  pipelineDerivedReducers: Stage4Reducer[];
}): PipelineConfig {
  const {
    mergedOptions, root, files, isScoped, fileAccounting,
    analyzers,
    auditIndex, pipelineAnalyzerConfig, pipelineVisitors, pipelineReducers,
    pipelineDerivedReducers,
  } = inputs;

  return {
    projectRoot: root,
    explicitFiles: files,
    visitors: pipelineVisitors,
    reducers: pipelineReducers,
    derivedReducers: pipelineDerivedReducers,
    config: pipelineAnalyzerConfig,
    abortSignal: mergedOptions.abortSignal,
    progressCallback: (progress) => {
      throwIfAborted(mergedOptions.abortSignal);
      reportProgress(mergedOptions, progress);
    },
    isScoped,
    fileAccounting,
    consumedFilePaths: [],
    onStage2Complete: async () => {
      // Post-stage-2 setup: rebuild the call-graph from the functions table
      // (populated by the function-index visitor).
      if (auditIndex && analyzers.includes('conventions')) {
        try {
          await auditIndex.graph.updateDependencyGraph();
        } catch (err) {
          logMcpInfo('analysis', 'updateDependencyGraph failed (non-fatal)', {
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
      // A full run persists the conventions it mined, so `conventions list`
      // and `conventions propose` see them without a separate `index sync`.
      // Scoped (edit-hook) runs skip it: the functions table changes on every
      // edit, so the content-hash skip would not save the re-mine.
      if (auditIndex && !isScoped && analyzers.includes('conventions')) {
        auditIndex.conventions.mineAllConventions(root);
      }
    },
  };
}

/**
 * `unreferenced-module`'s unproven modules as coverage diagnostics: a module with
 * no resolved importer while the graph carries a computed-specifier dynamic
 * import. The rule withholds the finding for these; this surfaces the
 * disposition (with its reason) instead.
 *
 * @param m - An unproven module from the phase result.
 * @returns The coverage diagnostic that reports it.
 */
function unprovenModuleDiagnostic(m: UnprovenModule): CoverageDiagnostic {
  const at = { message: m.reason, file: m.file, line: m.line };
  return { analyzerName: 'dependency-graph', kind: 'unresolved-dynamic-import', ...at };
}

/**
 * The excludePaths list to write so a build-output file is left out without
 * losing anything: a project's `excludePaths` REPLACES the defaults, so "add
 * the directory" alone would silently drop the default test, `node_modules`
 * and `_next` excludes. Entries the config made absolute are written back
 * project-relative.
 *
 * @param rel - The build-output file, project-relative.
 * @param root - Project root.
 * @param excludePaths - The run's effective excludePaths.
 * @returns The list: every effective entry, then the file's directory.
 */
export function buildOutputExcludeList(rel: string, root: string, excludePaths: readonly string[] | undefined): string[] {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const relative = (glob: string): string => (glob.startsWith(prefix) ? glob.slice(prefix.length) : glob).split(path.sep).join('/');
  const dir = path.posix.dirname(rel.split(path.sep).join('/'));
  const added = dir === '.' ? rel.split(path.sep).join('/') : `${dir}/**`;
  const list = (excludePaths ?? []).map(relative);
  return list.includes(added) ? list : [...list, added];
}

/**
 * A discovered file that looks like minified build output, as a coverage hint.
 * The file is still analyzed; only `excludePaths` can take it out.
 *
 * @param file - Absolute path of the file.
 * @param root - Project root, for the message's relative path.
 * @param excludePaths - The run's effective excludePaths, for the list to write.
 * @returns The coverage diagnostic that names it.
 */
function likelyBuildOutputDiagnostic(file: string, root: string, excludePaths: readonly string[] | undefined): CoverageDiagnostic {
  const rel = path.relative(root, file) || file;
  const list = buildOutputExcludeList(rel, root, excludePaths);
  return {
    analyzerName: 'discovery',
    kind: 'likely-build-output',
    message: `${rel} looks minified (generated build output). It was analyzed; if it is build output, set excludePaths in .codeauditor.json to ${JSON.stringify(list)}. A project's excludePaths replaces the defaults, so this list keeps them and adds ${list[list.length - 1]}.`,
    file,
    line: 1,
  };
}

/**
 * The tables the project declares outside its own SQL, which the schema rules
 * treat as existing: `knownTables` and `schemas` from the schema config, plus
 * the tables the project's migration runner or job queue creates for itself.
 *
 * @param root The project root.
 * @param schemaConfig The `schema` analyzer config namespace.
 * @param infraConfig The `_infra` config namespace (its `corpusFiles`).
 * @returns Name, where it came from, and its columns (empty when unknown).
 */
function phaseExternalTables(
  root: string,
  schemaConfig: Record<string, unknown> | undefined,
  infraConfig: Record<string, unknown>,
): Array<{ name: string; source: string; columns: readonly string[] }> {
  const config = (schemaConfig ?? {}) as {
    knownTables?: readonly string[];
    schemas?: ReadonlyArray<{
      name: string;
      tables: ReadonlyArray<{ name: string; columns: ReadonlyArray<{ name: string; type: string }> }>;
    }>;
  };
  const externalTables: Array<{ name: string; source: string; columns: readonly string[] }> = [];
  for (const t of config.knownTables ?? []) {
    externalTables.push({ name: t, source: 'external-config', columns: [] });
  }
  for (const sch of config.schemas ?? []) {
    for (const t of sch.tables) {
      externalTables.push({ name: t.name, source: `Schema: ${sch.name}`, columns: t.columns.map((c) => c.name) });
    }
  }
  for (const t of SQL_READER.toolOwnedTables(root, (infraConfig.corpusFiles as string[] | undefined) ?? [])) {
    externalTables.push({ name: t.name, source: t.source, columns: [] });
  }
  return externalTables;
}

/**
 * Folds the duplication findings of each file whose header says it is
 * generated (without a recognised marker) to one per file and rule (see
 * {@link collapseClaimedGenerated}), then tells every finding in such a file
 * not to edit it (see {@link noteUndeclaredGenerated}).
 * @param results - The ordered analyzer results, changed in place.
 * @param undeclared - Absolute paths of the files that claim to be generated.
 * @param root - The project root.
 */
function warnOnClaimedGenerated(results: Record<string, AnalyzerResult>, undeclared: readonly string[], root: string): void {
  for (const ar of Object.values(results)) collapseClaimedGenerated(ar.violations, undeclared);
  noteUndeclaredGenerated(Object.values(results).flatMap((ar) => ar.violations), undeclared, root);
}

/** The most `.gitattributes` lines the generated-undeclared notice prints. */
const GITATTRIBUTES_LINES_SHOWN = 50;

/**
 * The diagnostic naming files whose header says they are generated but carries
 * no recognised marker: their findings are reported, and this says how to
 * declare them so the next run leaves those findings out.
 * @param relativePaths - The files, relative to the project root.
 * @returns One `generated-undeclared` diagnostic.
 */
export function undeclaredGeneratedDiagnostic(relativePaths: readonly string[]): AuditDiagnostic {
  const shown = relativePaths.slice(0, 5).join(', ');
  const more = relativePaths.length > 5 ? `, and ${relativePaths.length - 5} more` : '';
  const lines = gitattributesLines(relativePaths);
  // Every line is printed: the agent can only add lines it is shown.
  const block = lines.slice(0, GITATTRIBUTES_LINES_SHOWN).join('\n');
  const cut = lines.length > GITATTRIBUTES_LINES_SHOWN
    ? `\n(${lines.length - GITATTRIBUTES_LINES_SHOWN} more lines not shown: declare the rest the same way, one line per file or directory.)`
    : '';
  return {
    analyzerName: 'discovery',
    kind: 'generated-undeclared',
    message:
      `${relativePaths.length} file(s) say in their header that a tool generated them, but carry no marker the audit recognises, ` +
      `so their findings are reported: ${shown}${more}. If a tool does write them, declare it and their findings are left out. ` +
      'Either have the generator write `// Code generated by <tool>. DO NOT EDIT.` as the first line, ' +
      'or add these lines to .gitattributes (keep a directory line only if nothing under it is hand-written):\n' +
      `${block}${cut}`,
  };
}

/** Rules re-emitted into an analyzer other than their registry entry's. */
const RULE_ANALYZER_OVERRIDE: Record<string, string> = {
  'table-naming-convention': 'schema-code',
  'too-many-queries': 'schema-code',
};

/**
 * Text for the agent with every path under the project root written relative
 * to it: the agent reads it beside the project's files, and an absolute path
 * names this machine's checkout rather than the file.
 * @param text - A message, suggestion or summary.
 * @param projectRoot - The project root, or undefined to leave the text as is.
 * @returns The text with the root prefix removed from its paths.
 */
export function relativeToRoot(text: string, projectRoot: string | undefined): string {
  if (!projectRoot) return text;
  const prefix = projectRoot.endsWith(path.sep) ? projectRoot : projectRoot + path.sep;
  // Only where an absolute path starts: the root's text can recur inside a
  // path (root `/app`, file `/app/src/app/page.tsx`).
  return text.replace(new RegExp(`(?<![\\w./\\\\-])${escapeRegExp(prefix)}`, 'g'), '');
}

/**
 * A phase finding as the violation the audit result carries: bucketed by its
 * rule's analyzer, with its fix text, and the path profile that governs its file.
 * @param f - The phase finding.
 * @param profile - The path-profile resolution for its file.
 * @param profile.matchedProfileNames - The profiles that matched, last one governing.
 * @param profile.excludeFromGate - Whether the file is outside the gate.
 * @param projectRoot - The project root: paths under it in the message,
 *   suggestion and resolution summary are written relative to it.
 * @returns The violation, with its analyzer set.
 */
export function phaseFindingToViolation(
  f: Finding,
  profile: { matchedProfileNames: string[]; excludeFromGate?: boolean },
  projectRoot?: string,
): Violation & { analyzer: string } {
  const analyzer = RULE_ANALYZER_OVERRIDE[f.ruleId] ?? RULE_ANALYZER.get(f.ruleId) ?? 'phase';
  const profileName = profile.matchedProfileNames[profile.matchedProfileNames.length - 1];
  const found = findingSuggestion(f);
  const suggestion = found ? relativeToRoot(found, projectRoot) : undefined;
  const resolution = f.resolution && { ...f.resolution, summary: relativeToRoot(f.resolution.summary, projectRoot) };
  return {
    file: f.file,
    rule: f.ruleId,
    severity: f.severity,
    message: relativeToRoot(f.message, projectRoot),
    line: f.line,
    column: f.column,
    symbol: f.symbol,
    resolution,
    ...(suggestion ? { suggestion } : {}),
    analyzer,
    ...(f.fix ? { fix: f.fix } : {}),
    ...(f.details !== undefined ? { details: f.details } : {}),
    ...(profileName ? { profile: profileName } : {}),
    ...(profile.excludeFromGate ? { gateExcluded: true } : {}),
  };
}

/** What the phase run decides before any file is read. */
interface PhasePrep {
  thresholds: ReturnType<typeof resolvePhaseThresholds>;
  configDiffs: EditScope['configDiffs'];
  testDiffs: EditScope['testDiffs'];
  sourceEdits: EditScope['sourceEdits'];
  /** The test globs (`cross-domain.coverage.testGlobs`): weakened-test reads their diffs, uncovered-risk their reach. */
  testGlobs: readonly string[];
  deletedFiles: EditScope['deletedFiles'];
  edit: EditScope['edit'] | undefined;
  enabledRules: ReadonlySet<string>;
  resolveFileProfile: (file: string) => ReturnType<typeof resolvePathProfile>;
  /** The files grouped by their path profiles' threshold overrides. */
  profileGroups: readonly ProfileGroup[];
  vendorSurfaces: VendorSurfaces | undefined;
  /** Filled by the pipeline's stage 2: each file's facts, produced on its parse. */
  preProduced: Map<string, PreProducedFile>;
  /** The corpus's Prisma models, read once at the end of stage 2. */
  prismaModels?: PhaseInfra['prismaModels'];
}

/** The database vendor surfaces the first ecosystem with installed declarations resolves; undefined when none does. */
function installedVendorSurfaces(root: string): VendorSurfaces | undefined {
  for (const ecosystem of LanguageRegistry.getInstance().getEcosystems()) {
    const surfaces = ecosystem.vendorSurfaces?.(root);
    if (surfaces) return surfaces;
  }
  return undefined;
}

/**
 * The phase run's thresholds, edit scope, enabled rules, path profiles and
 * vendor surfaces — everything it decides before reading a file. Computed
 * once, before the pipeline runs, so the pipeline's stage 2 can produce each
 * file's phase facts on the parse it already holds (one parse per file).
 *
 * @param inputs - The run's options, root, files, scope and analyzer config.
 * @returns The phase run's prerequisites, with an empty pre-produced store.
 */
function preparePhaseRun(inputs: {
  mergedOptions: AuditRunnerOptions;
  root: string;
  files: string[];
  isScoped: boolean;
  pipelineAnalyzerConfig: Record<string, Record<string, unknown>>;
}): PhasePrep {
  const { mergedOptions, root, files, isScoped, pipelineAnalyzerConfig } = inputs;
  // The `dry/diverging-clone` rule reads its knobs from `dry.divergence`.
  const topLevelDivergence = (mergedOptions as { divergence?: Record<string, unknown> }).divergence;
  if (topLevelDivergence && !pipelineAnalyzerConfig['dry']?.divergence) {
    pipelineAnalyzerConfig['dry'] = { ...(pipelineAnalyzerConfig['dry'] ?? {}), divergence: topLevelDivergence };
  }
  const thresholds = resolvePhaseThresholds(pipelineAnalyzerConfig);
  // Edit-scoped rules judge the lines this run's edit adds: measured against
  // the scope's ref (`git:<ref>`) or HEAD; a full audit has no edit.
  const testGlobs = (pipelineAnalyzerConfig['cross-domain'] as { coverage?: { testGlobs?: string[] } } | undefined)?.coverage?.testGlobs ?? DEFAULT_TEST_GLOBS;
  const { configDiffs, testDiffs, sourceEdits, deletedFiles, edit } = isScoped
    ? editScope(root, files, mergedOptions.scope, compileGlobList(testGlobs, realRoot(root)))
    : { ...NO_EDIT, edit: undefined };
  const profiles = mergedOptions.pathProfiles;
  const profileByFile = new Map<string, ReturnType<typeof resolvePathProfile>>();
  const resolveFileProfile = (file: string) => {
    let resolved = profileByFile.get(file);
    if (!resolved) {
      resolved = profiles?.length
        ? resolvePathProfile(file, root, profiles)
        : { overrides: {}, excludeFromGate: false, excludeFromAnalysis: false, matchedProfileNames: [] };
      profileByFile.set(file, resolved);
    }
    return resolved;
  };
  const groups = profiles?.length ? profileGroups(files, (file) => resolveFileProfile(file).overrides) : [];
  return {
    thresholds,
    configDiffs,
    testDiffs,
    sourceEdits,
    testGlobs,
    deletedFiles,
    edit,
    enabledRules: enabledPhaseRules(thresholds, edit?.kind === 'known', isScoped, groups),
    resolveFileProfile,
    profileGroups: groups,
    vendorSurfaces: installedVendorSurfaces(root),
    preProduced: new Map(),
  };
}

/**
 * Stage 2's shared-parse hook for the phase run: each parsed file's phase
 * facts, produced on the pipeline's parse and kept for the phase run.
 *
 * @param prep - The phase run's prerequisites (its store is filled).
 * @param root - The project root.
 * @param sqlDialect - The corpus SQL dialect, as the phase run is given it.
 * @returns The hook.
 */
function phaseSharedParse(prep: PhasePrep, root: string, sqlDialect: Dialect | null | undefined): NonNullable<PipelineConfig['onParsedFile']> {
  return async (file, sourceCode, ast, adapter) => {
    if (prep.resolveFileProfile(file).excludeFromAnalysis) return;
    const produced = await produceFromParse(file, sourceCode, ast as AST, adapter as LanguageAdapter, {
      projectRoot: root, enabledRules: prep.enabledRules, sqlDialect: sqlDialect ?? undefined, vendorSurfaces: prep.vendorSurfaces,
    });
    if (produced) prep.preProduced.set(file, produced);
  };
}

/**
 * Prepare the phase run before the pipeline and attach its shared-parse hook,
 * so stage 2 produces each file's phase facts on the parse it holds — one
 * parse per file. None when no rule is migrated.
 *
 * @param pipelineConfig - The pipeline's config (its `onParsedFile` is set).
 * @param inputs - The run's options, root, files, scope and analyzer config.
 * @returns The phase run's prerequisites, or undefined.
 */
function phaseRunSharingParses(
  pipelineConfig: PipelineConfig,
  inputs: Parameters<typeof preparePhaseRun>[0],
  rawDb?: SqliteDatabase,
): PhasePrep | undefined {
  if (MIGRATED_RULES.length === 0) return undefined;
  const prep = preparePhaseRun(inputs);
  const sqlDialect = inputs.pipelineAnalyzerConfig._infra?.sqlDialect as Dialect | null | undefined;
  pipelineConfig.onParsedFile = phaseSharedParse(prep, inputs.root, sqlDialect);
  finishStage2Reads(pipelineConfig, prep, inputs, sqlDialect, rawDb);
  return prep;
}

/**
 * Extend stage 2's tail so that, before stage 3 runs:
 * 1. each text-only file (markup, SQL, env: no grammar, so stage 2 parsed
 *    none) is read and produced once, into the phase run's `preProduced`, and
 *    the corpus's `.prisma` schemas are read once for the phase run; every
 *    file read is counted as consumed for file accounting;
 * 2. the style index is written from every file's `style-declarations` fact
 *    plus the Tailwind theme, so the invariants reducer (stage 3), search and
 *    the code map read the same declarations the styles rules judge.
 *
 * @param pipelineConfig - The pipeline config whose stage-2 hook is extended.
 * @param prep - The phase run's prerequisites.
 * @param inputs - The run's root, files and scope.
 * @param sqlDialect - The corpus SQL dialect.
 * @param rawDb - The code index database, when one is open.
 */
function finishStage2Reads(
  pipelineConfig: PipelineConfig,
  prep: PhasePrep,
  inputs: Parameters<typeof preparePhaseRun>[0],
  sqlDialect: Dialect | null | undefined,
  rawDb: SqliteDatabase | undefined,
): void {
  const { root, files, isScoped } = inputs;
  const previous = pipelineConfig.onStage2Complete;
  const consumed = (pipelineConfig.consumedFilePaths ??= []);
  pipelineConfig.onStage2Complete = async (stage2) => {
    await previous?.(stage2);
    const infra = { projectRoot: root, enabledRules: prep.enabledRules, sqlDialect: sqlDialect ?? undefined, vendorSurfaces: prep.vendorSurfaces };
    for (const file of files) {
      if (prep.preProduced.has(file) || !formatTraits(formatFor(file)).textOnly) continue;
      if (prep.resolveFileProfile(file).excludeFromAnalysis) continue;
      let source: string;
      try {
        source = readFileSync(file, 'utf8');
      } catch {
        continue; // the phase run's own read records the failure
      }
      const produced = await produceTextFile(file, source, infra);
      if (!produced) continue;
      prep.preProduced.set(file, produced);
      consumed.push(file);
    }
    const corpusFiles = (inputs.pipelineAnalyzerConfig._infra?.corpusFiles as string[] | undefined) ?? [];
    const prisma = prismaModelsInCorpus(corpusFiles);
    prep.prismaModels = prisma.models;
    consumed.push(...prisma.readFiles);
    if (!rawDb) return;
    const fragments: StyleDeclarationsFile[] = [];
    for (const { result } of prep.preProduced.values()) {
      fragments.push(...((result.fragments.get('style-declarations') as StyleDeclarationsFile[] | undefined) ?? []));
    }
    const theme = tailwindThemeFragment(root);
    if (theme) fragments.push(theme);
    try {
      const written = writeStyleIndex(rawDb, fragments, files, isScoped);
      logMcpInfo('style-index', 'style index written from the style-declarations fact', { declarations: written, files: fragments.length });
    } catch (err) {
      logMcpInfo('style-index', 'style index write failed (continuing)', { error: err instanceof Error ? err.message : String(err) });
    }
  };
}

/**
 * Run the phase model — the single analysis path — and file its findings into
 * `analyzerResults` by analyzer (mutated in place). Without `prep`, prepares
 * the run here, which records dry's divergence setting on
 * `pipelineAnalyzerConfig`.
 */
async function runPhaseModelStage(inputs: {
  /** The phase run's prerequisites, computed before the pipeline (absent: computed here). */
  prep?: PhasePrep;
  mergedOptions: AuditRunnerOptions;
  root: string;
  files: string[];
  isScoped: boolean;
  pipelineAnalyzerConfig: Record<string, Record<string, unknown>>;
  analyzerResults: Record<string, AnalyzerResult>;
  pipelineIndexHandle: IndexHandle | undefined;
}): Promise<{
  phaseFindings: Finding[];
  phaseIncompleteFacts: ReadonlyMap<FactKind, ReadonlySet<string>>;
  /** The rules this run enabled (an opt-in rule only where configured). */
  phaseEnabledRules: ReadonlySet<string>;
  /** Why a changed audit could not measure its edit, when so. */
  editUnavailableReason: string | undefined;
  phaseReachability: Map<string, number> | undefined;
  /** The `cannot-fire` (unproven receivers + unresolved imports),
   *  `unresolved-query` and unparseable-SQL diagnostics, to be merged into the
   *  pipeline's metadata diagnostics. */
  receiverDiagnostics: CoverageDiagnostic[];
  /** Directive H — the candidate sites the migrated rules emitted, carried out
   *  to the runner for artifact serialization. */
  phaseCandidates: CandidateSite[];
  /** Directive J — distinct receiver resolutions folded this pass (the
   *  deterministic-work metric the gate-budget check asserts on). */
  receiverResolutions: number;
  /** Rows of the run's own `schema-usage` fact: the code-to-table references
   *  the cross-domain rules read. */
  schemaUsageCount: number;
}> {
  const { prep, mergedOptions, root, files, isScoped, pipelineAnalyzerConfig, analyzerResults, pipelineIndexHandle } = inputs;
  let phaseFindings: Finding[] = [];
  let phaseIncompleteFacts: ReadonlyMap<FactKind, ReadonlySet<string>> = new Map();
  let phaseEnabledRules: ReadonlySet<string> = new Set(MIGRATED_RULES.map((r) => r.id));
  let editUnavailableReason: string | undefined;
  let phaseReachability: Map<string, number> | undefined;
  let receiverDiagnostics: CoverageDiagnostic[] = [];
  let phaseCandidates: CandidateSite[] = [];
  let receiverResolutions = 0;
  let schemaUsageCount = 0;

  if (MIGRATED_RULES.length > 0) {
    const { thresholds, configDiffs, testDiffs, sourceEdits, testGlobs, deletedFiles, edit, enabledRules, resolveFileProfile, profileGroups: groups, vendorSurfaces, preProduced } = prep
      ?? preparePhaseRun({ mergedOptions, root, files, isScoped, pipelineAnalyzerConfig });
    if (edit?.kind === 'unavailable') editUnavailableReason = edit.reason;
    phaseEnabledRules = enabledRules;
    const phaseFiles = files.filter((f) => !resolveFileProfile(f).excludeFromAnalysis);
    const infraConfig = (pipelineAnalyzerConfig['_infra'] ?? {}) as Record<string, unknown>;
    const externalTables = phaseExternalTables(root, pipelineAnalyzerConfig['schema'], infraConfig);
    const phaseResult = await runPhaseModel(phaseFiles, thresholds, {
      projectRoot: root,
      scoped: isScoped,
      corpusFiles: infraConfig.corpusFiles as string[] | undefined,
      prismaModels: prep?.prismaModels ?? prismaModelsInCorpus((infraConfig.corpusFiles as string[] | undefined) ?? []).models,
      // uncovered-risk reads the test files these match for reach (never reports them).
      testGlobs,
      profileGroups: groups,
      importVirtualModules: infraConfig.importVirtualModules as string[] | undefined,
      tsconfigAliases: infraConfig.tsconfigAliases as PhaseInfra['tsconfigAliases'],
      packageEntryPoints: infraConfig.packageEntryPoints as string[] | undefined,
      indexHandle: pipelineIndexHandle,
      enabledRules: phaseEnabledRules,
      editLines: edit?.kind === 'known' ? edit.byFile : undefined,
      testDiffs: edit?.kind === 'known' ? testDiffs : undefined,
      sourceEdits: edit?.kind === 'known' ? sourceEdits : undefined,
      configDiffs: edit?.kind === 'known' ? configDiffs : undefined,
      deletedFiles: edit?.kind === 'known' ? deletedFiles : undefined,
      externalTables,
      workerCount: resolveWorkerCount(),
      sqlDialect: infraConfig.sqlDialect as Dialect | null | undefined,
      sqlDialectReason: infraConfig.sqlDialectReason as string | null | undefined,
      sqlWarehouse: infraConfig.sqlWarehouse as PhaseInfra['sqlWarehouse'],
      // The conventions namespace as the rules see it (defaults + project config),
      // so the miner and the rules read one set of thresholds.
      conventionMining: thresholds.get('conventions/usage-pair') as unknown as ConventionMiningConfig | undefined,
      declaredTypePackages: infraConfig.declaredTypePackages as ReadonlySet<string> | undefined,
      // Item B (reissued) — resolve each vendor's declaration from the tree under
      // analysis (its own node_modules / workspace path) once per run. The
      // loop-query / data-access producers read these resolved surfaces; nothing
      // about a vendor's API is committed and nothing is fetched at analysis time.
      vendorSurfaces,
      // Facts the pipeline's stage 2 already produced on its own parse of a file.
      preProduced,
      // Spec 70 2b — the diverging-clone write: seed `dry_pair_history` from the
      // phase `code-block` fact (replacing `createDryVisitor`/`persistDryPairs`).
      persistDryPairHistory: (facts) => {
        const dryCfg = resolveBlockConfig(thresholds.get('dry/duplicate') ?? {});
        const codeBlocks = (facts.get('code-block') as CodeBlockFact[] | undefined) ?? [];
        return persistDryPairs(seedDryPairs(codeBlocks, dryCfg, root), root);
      },
    });
    phaseFindings = phaseResult.findings;
    phaseIncompleteFacts = phaseResult.incompleteFacts;
    phaseCandidates = [...phaseResult.candidates];
    receiverResolutions = phaseResult.receiverResolutions;
    schemaUsageCount = ((phaseResult.facts.get('schema-usage') as unknown[] | undefined) ?? []).length;
    const reachabilityFact = phaseResult.facts.get('reachability') as ReachabilityFact | undefined;
    const fileImports = phaseResult.facts.get('file-imports') as FileImportsFact[] | undefined;
    phaseReachability = reachabilityFact && fileImports
      ? computeReachabilityScores(fileImports, reachabilityFact)
      : undefined;

    // Spec 69 §10 + Part 2b — re-home the pre-pass's diagnostics (deleted from
    // `pipeline.ts`) on the phase result. Cannot-fire: re-derive per file from
    // `phaseResult.unprovenQueryReceivers` + `phaseResult.unresolvedImports`, keyed
    // to the TS-family surface the legacy `schema-code` visitor covered (Go
    // receivers/imports never reached it). Manifest-stale: the ecosystem-list
    // self-check, unchanged from the deleted `buildPipelineResult` loop.
    receiverDiagnostics = buildReceiverDiagnostics(phaseResult.unprovenQueryReceivers, phaseResult.unresolvedImports, phaseResult.unresolvedQuerySites, phaseResult.unparseableSql);

    // Spec 68 §8 — `unreferenced-module`'s unproven modules, surfaced as coverage diagnostics.
    receiverDiagnostics.push(...phaseResult.unprovenModules.map(unprovenModuleDiagnostic));

    // Analyzed files that look like minified build output: a hint pointing at
    // `excludePaths`, never an exclusion (the files were analyzed above).
    receiverDiagnostics.push(...(await findLikelyBuildOutput(files)).map((f) => likelyBuildOutputDiagnostic(f, root, inputs.mergedOptions.excludePaths)));

    // §15 — a rule that could not run (fail-open, missing dependency) reported
    // itself on the phase result's diagnostic channel. Merge those alongside the
    // receiver diagnostics, so the styles `undefined-class-disabled` diagnostic
    // reaches the same off-ladder surface.
    receiverDiagnostics.push(...phaseResult.diagnostics);

    // Re-emit phase findings as violations, bucketed by the rule's analyzer.
    const byAnalyzer = new Map<string, Violation[]>();
    for (const f of phaseFindings) {
      const violation = phaseFindingToViolation(f, resolveFileProfile(f.file), root);
      pushTo(byAnalyzer, violation.analyzer, violation);
    }
    for (const [analyzer, violations] of byAnalyzer) {
      if (analyzerResults[analyzer]) {
        analyzerResults[analyzer].violations.push(...violations);
      } else {
        analyzerResults[analyzer] = {
          ...makeEmptyAnalyzerResult(analyzer, phaseFiles.length),
          violations,
        };
      }
    }

    // Every migrated analyzer must appear in the results map even when it
    // emitted nothing this run.
    for (const analyzer of new Set(RULE_ANALYZER.values())) {
      if (!analyzerResults[analyzer]) {
        analyzerResults[analyzer] = makeEmptyAnalyzerResult(analyzer, phaseFiles.length);
      }
    }
  }

  return { phaseFindings, phaseIncompleteFacts, phaseEnabledRules, editUnavailableReason, phaseReachability, receiverDiagnostics, phaseCandidates, receiverResolutions, schemaUsageCount };
}

/**
 * Spec 69 §10 + Part 2b — re-derive the pre-pass's coverage diagnostics from the
 * phase result: the `cannot-fire` surface (unproven query receivers + unresolved
 * DB-looking imports, keyed to the TS-family files the legacy `schema-code`
 * visitor covered).
 */
function buildReceiverDiagnostics(
  unprovenQueryReceivers: readonly { file: string; line: number; receiver: string; method: string; reason: string }[],
  unresolvedImports: readonly { importer: string; source: string; names: readonly string[] }[],
  unresolvedQuerySites: readonly { file: string; identifier: string; location: { line: number; column: number }; reason?: string }[],
  unparseableSql: readonly (UnparseableSql & { file: string })[],
): CoverageDiagnostic[] {
  const diagnostics: CoverageDiagnostic[] = [];

  // Group the two signals by file, then per-file dedup so the call-site signal
  // wins over the import-level signal — mirroring the deleted
  // `collectCannotFireDiagnostics` (which ran per TS-family file inside the
  // schema-code visitor, so Go files never reached it). These come from the
  // file-scoped receiver resolution; a package-scoped language has none.
  const fileScoped = (file: string): boolean => !resolvesReceiversByPackage(formatFor(file));
  const files = new Set<string>();
  for (const u of unprovenQueryReceivers) if (fileScoped(u.file)) files.add(u.file);
  for (const u of unresolvedImports) if (fileScoped(u.importer)) files.add(u.importer);
  for (const file of files) {
    const perFile: CoverageDiagnostic[] = [];
    const unresolvedHere = unresolvedImports.filter((u) => path.resolve(u.importer) === path.resolve(file));
    if (unresolvedHere.length > 0) {
      perFile.push(...checkUnresolvedReceiverImports(unresolvedHere.map((u) => ({ source: u.source, names: [...u.names] })), file));
    }
    const unprovenHere = unprovenQueryReceivers.filter((u) => path.resolve(u.file) === path.resolve(file));
    if (unprovenHere.length > 0) {
      perFile.push(...checkUnprovenQueryReceivers(unprovenHere.map((u) => ({ receiver: u.receiver, method: u.method, line: u.line, reason: u.reason })), file));
    }
    diagnostics.push(...dedupeCannotFireByReceiver(perFile));
  }

  // Spec 70 1b — the `unresolved-query` diagnostics (re-admitted DB-calls whose
  // SQL is held in an unresolvable identifier). Emitted separately from
  // `cannot-fire`: a distinct kind, never receiver-deduped (the legacy
  // `schema-code` visitor emitted them verbatim, per file, in visitor order).
  const unresolvedByFile = new Map<string, { file: string; identifier: string; location: { line: number; column: number }; reason?: string }[]>();
  // Every language: the query was admitted as a database call, so a statement
  // whose SQL cannot be read is a gap in the table rules wherever it is. Only
  // the receiver diagnostics above are per-file scoped.
  for (const site of unresolvedQuerySites) {
    let list = unresolvedByFile.get(site.file);
    if (!list) {
      list = [];
      unresolvedByFile.set(site.file, list);
    }
    list.push(site);
  }
  for (const [file, sites] of unresolvedByFile) {
    diagnostics.push(...checkUnresolvedQueries(sites.map((s) => ({ identifier: s.identifier, location: s.location, ...(s.reason ? { reason: s.reason } : {}) })), file));
  }

  // Spec 70 R2 — the `unparseable` cannot-fire diagnostics. Emitted per file in
  // fact order, mirroring the deleted legacy `schema-code` visitor, which ran
  // `checkUnparseableSql` over every admitted tag/DB-call parse within the file.
  const unparseableByFile = new Map<string, UnparseableSql[]>();
  for (const u of unparseableSql) {
    let list = unparseableByFile.get(u.file);
    if (!list) {
      list = [];
      unparseableByFile.set(u.file, list);
    }
    list.push(u);
  }
  for (const [file, records] of unparseableByFile) {
    diagnostics.push(...checkUnparseableSql(records, file));
  }

  return diagnostics;
}

/** What a scoped audit's edit is: its lines, and the diffs and deletions edit-scoped rules read. */
interface EditScope {
  configDiffs: FileDiff[];
  testDiffs: FileDiff[];
  /** The lines the edit removed from and added to each audited source file it changes (not tests or configs). */
  sourceEdits: Readonly<Record<string, SourceEdit>>;
  deletedFiles: string[];
  edit: EditLines;
}

/** No edit to read diffs from: an unscoped audit, or an edit git could not measure. */
const NO_EDIT = { configDiffs: [], testDiffs: [], sourceEdits: {}, deletedFiles: [] } as const satisfies Omit<EditScope, 'edit'>;

/**
 * The edit a scoped audit judges. Checker configs it changes (tsconfig, ESLint, golangci, runner configs) are
 * read as diffs, never parsed. One the scope names, or any a `changed`/`git:`
 * scope covers, joins the edit's lines so a finding on it survives edit
 * scoping; it does not join `files`, so a config-only edit never enters the
 * parse stage. Every diff is measured from the base the edit's lines were
 * (git's empty tree in a repository with no commit yet); when git cannot
 * produce one, the edit is unavailable with git's reason rather than
 * half-measured.
 * @param root - The project root.
 * @param files - The audited files.
 * @param scope - The audit's scope.
 * @param isTestFile - Which absolute paths are test files.
 * @returns The edit's lines, the config and test diffs, and the files it deletes.
 */
function editScope(root: string, files: readonly string[], scope: AuditRunnerOptions['scope'], isTestFile: (file: string) => boolean): EditScope {
  const edit = editLines(root, files, gitScopeRef(scope));
  // Diffing costs git spawns: only when the edit is known (the hook's latency budget).
  if (edit.kind !== 'known') return { ...NO_EDIT, edit };
  try {
    // git names files by their real path; the audit may name them through a symlink (/tmp → /private/tmp).
    const audited = new Set(files.flatMap((f) => [f, realRoot(f)]));
    const { configDiffs, testDiffs, sources } = editedFileDiffs(root, {
      configDiffs: (f) => configKind(f) !== undefined,
      testDiffs: isTestFile,
      // What the edit changed in the audited sources: weakened-test reads a
      // dependency the module under a removed test dropped (and did not re-add).
      sources: (f) => audited.has(f) && !isTestFile(f) && configKind(f) === undefined,
    }, edit.base, ['sources']);
    const sourceEdits = Object.fromEntries(sources.map((d) => [d.file, { removed: d.removed, added: d.added }]));
    const deleted = deletedFiles(root, edit.base);
    const named = Array.isArray(scope) ? new Set((scope as string[]).map((f) => path.resolve(root, f))) : undefined;
    const editedConfigs = configDiffs.map((d) => d.file).filter((f) => !files.includes(f) && (!named || named.has(f) || named.has(realRoot(f))));
    const withConfigs = editedConfigs.length > 0 ? editLines(root, [...files, ...editedConfigs], edit.base) : edit;
    return { configDiffs, testDiffs, sourceEdits, deletedFiles: deleted, edit: withConfigs };
  } catch (err) {
    const reason = `git could not diff the work tree against ${edit.base}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
    return { ...NO_EDIT, edit: { kind: 'unavailable', reason } };
  }
}

/** A directory's real path (git names files by it), or the path itself. */
function realRoot(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/**
 * Persist seeded DRY pairs into `dry_pair_history` (Spec 13 R5 Phase 1) so the
 * migrated `dry/diverging-clone` rule can read them through the index handle.
 * The pairs come from `seedDryPairs` over the phase `code-block` fact (Spec 70
 * 2b — the writer moved off the legacy DRY visitor). Runs BEFORE the phase
 * model's `clone-pair-history` read. Advisory — non-fatal on failure.
 * @param dryPairs The seeded DRY pairs to persist into `dry_pair_history`.
 * @param root The project root used to open the code-index database handle.
 * @returns Resolves when the advisory write completes (never rejects).
 */
export async function persistDryPairs(dryPairs: DryPairSeed[], root: string): Promise<void> {
  try {
    if (dryPairs.length > 0) {
      const indexDb = CodeIndexDB.getInstance(undefined, root);
      await indexDb.initialize();
      const dryPersistRunId = randomUUID();
      const insertStmt = indexDb.rawDb.prepare(`
        INSERT OR IGNORE INTO dry_pair_history
          (pair_fingerprint, file1, symbol1, line1, content_hash1,
           file2, symbol2, line2, content_hash2, similarity, timestamp, run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
      `);
      const tx = indexDb.rawDb.transaction(() => {
        for (const pair of dryPairs) {
          insertStmt.run(
            pair.pairFingerprint,
            pair.file1, pair.symbol1, pair.line1, pair.contentHash1,
            pair.file2, pair.symbol2, pair.line2, pair.contentHash2,
            pair.similarity,
            dryPersistRunId,
          );
        }
      });
      tx();
    }
  } catch {
    // dry_pair_history persistence is advisory — non-fatal
  }
}

/**
 * Drop a generated file's findings: generated files are read as context (a
 * generated `wire_gen.go` is what makes its provider packages reachable), but
 * their own findings are not reported. Done before coverage is derived, so a
 * rule that fired only in generated code reads `clean`.
 *
 * @param phaseFindings The phase model's findings.
 * @param analyzerResults Legacy analyzer results, filtered in place.
 * @param generatedFiles Paths declared generated (header or `linguist-generated`), absolute.
 * @param root The project root a finding's relative path (an invariant's) is read against.
 * @returns The phase findings outside generated files.
 */
function dropGeneratedFindings<F extends { file: string }>(
  phaseFindings: F[],
  analyzerResults: Record<string, AnalyzerResult>,
  generatedFiles: readonly string[],
  root: string,
): F[] {
  if (generatedFiles.length === 0) return phaseFindings;
  const generated = new Set(generatedFiles.map((f) => path.resolve(root, f)));
  const kept = (v: { file: string }): boolean => !generated.has(path.resolve(root, v.file));
  for (const ar of Object.values(analyzerResults)) {
    if (ar.violations?.length) ar.violations = ar.violations.filter(kept);
  }
  return phaseFindings.filter(kept);
}
/**
 * Build the pipeline, run it, and fold its outputs — plus the both-paths phase
 * split and derived coverage — into a single result bundle for `run`.
 */
async function runPipelineStage(inputs: {
  mergedOptions: AuditRunnerOptions;
  root: string;
  files: string[];
  corpusFiles: string[];
  /** Files read as context whose findings are not reported (excludeGenerated). */
  generatedFiles: readonly string[];
  isScoped: boolean;
  fileAccounting: FileAccounting;
  analyzers: string[];
  provenanceTiming: { totalMs: number };
}): Promise<PipelineRunResult> {
  const {
    mergedOptions, root, files, corpusFiles, generatedFiles, isScoped, fileAccounting,
    analyzers, provenanceTiming,
  } = inputs;

  const analyzerResults: Record<string, AnalyzerResult> = {};
  let indexFactsWritten = 0;
  let writeIndexFactsMs = 0;

  const { auditIndex, pipelineIndexHandle, indexSkipDiagnostic } = await initializeAuditIndex(root);

  const {
    pipelineVisitors, pipelineReducers, pipelineDerivedReducers,
  } = buildPipelineAdapters(analyzers);

  const hasPipelineAnalyzers = pipelineVisitors.length > 0
    || pipelineReducers.length > 0
    || pipelineDerivedReducers.length > 0;

  // Outputs hoisted so derived coverage (after the split) can read them.
  let phaseFindings: Finding[] = [];
  let phaseIncompleteFacts: ReadonlyMap<FactKind, ReadonlySet<string>> = new Map();
  let phaseEnabledRules: ReadonlySet<string> = new Set(MIGRATED_RULES.map((r) => r.id));
  let editUnavailableReason: string | undefined;
  let phaseReachability: Map<string, number> | undefined;
  let phaseCandidates: CandidateSite[] = [];
  let receiverResolutions = 0;
  let pipelineCoverage: RuleCoverage[] | undefined;
  let pipelineTableCatalog: Array<{ table: string; sources: any[] }> | undefined;
  let pipelineStageTiming: Record<string, number> | undefined;
  let pipelineSkippedFiles: Array<{ filePath: string; bytes: number; reason: string }> | undefined;
  let pipelineUnparsedFiles: Array<{ filePath: string; reason: string }> | undefined;
  let pipelineInputPresence: InputPresence | undefined;
  let pipelineRuleTiming: Array<{ ruleId: string; totalMs: number; calls: number }> | undefined;
  let pipelineFileAccounting: FileAccountingSummary | undefined;
  let pipelineDiagnostics: Array<{ analyzerName: string; kind: string; message: string; file?: string; line?: number; details?: Record<string, unknown> }> | undefined;
  let pipelineTestCoverage: TestCoverageReport | undefined;
  let pipelineDeadClusters: DeadCluster[] | undefined;
  let pipelineSizeDistributions: SizeDistribution[] | undefined;
  let receiverDiagnostics: CoverageDiagnostic[] = [];

  if (hasPipelineAnalyzers) {
    const pipelineAnalyzerConfig = buildPipelineAnalyzerConfig(analyzers, mergedOptions, root, files, corpusFiles, provenanceTiming);
    fileAccounting.reclassifyConsumedLoaderManifests((pipelineAnalyzerConfig._infra.loaderManifests as string[] | undefined) ?? []);
    const pipelineConfig = buildPipelineConfig({
      mergedOptions, root, files, isScoped, fileAccounting,
      analyzers,
      auditIndex, pipelineAnalyzerConfig, pipelineVisitors, pipelineReducers,
      pipelineDerivedReducers,
    });
    const phasePrep = phaseRunSharingParses(pipelineConfig, { mergedOptions, root, files, isScoped, pipelineAnalyzerConfig }, auditIndex?.rawDb);
    try {
      logMcpInfo('analysis', 'running pipeline', { visitorCount: pipelineVisitors.length, reducerCount: pipelineReducers.length, derivedReducerCount: pipelineDerivedReducers.length, fileCount: files.length });
      const pipelineResult = await runPipeline(pipelineConfig, pipelineIndexHandle);

      // §6.3 — the parent is the only index writer; surface its count and
      // wall-clock via stageTiming.
      const stageWriteCount = pipelineResult.metadata.stageTiming?.['index-fact-write-count'];
      const stageWriteMs = pipelineResult.metadata.stageTiming?.['index-fact-write'];
      if (typeof stageWriteCount === 'number') indexFactsWritten = stageWriteCount;
      if (typeof stageWriteMs === 'number') writeIndexFactsMs = stageWriteMs;

      // Pull in pipeline results
      for (const [name, ar] of Object.entries(pipelineResult.analyzerResults)) {
        analyzerResults[name] = ar;
        logMcpDebug('analysis', `pipeline: ${name} completed`, {
          violations: ar.violations?.length ?? 0,
          status: ar.status?.status,
        });
      }

      const split = await runPhaseModelStage({
        prep: phasePrep, mergedOptions, root, files, isScoped, pipelineAnalyzerConfig, analyzerResults, pipelineIndexHandle,
      });
      phaseFindings = dropGeneratedFindings(split.phaseFindings, analyzerResults, generatedFiles, root);
      phaseIncompleteFacts = split.phaseIncompleteFacts;
      phaseEnabledRules = split.phaseEnabledRules;
      editUnavailableReason = split.editUnavailableReason;
      phaseReachability = split.phaseReachability;
      receiverDiagnostics = split.receiverDiagnostics;
      phaseCandidates = split.phaseCandidates;
      receiverResolutions = split.receiverResolutions;
      // Decided from this run's own facts, not the index (which a fresh run
      // has not written yet at this point).
      if (analyzers.includes('cross-domain') && split.schemaUsageCount === 0) {
        console.warn('[code-audit] ⚠ cross-domain: this run found no SQL that reads or writes a table, '
          + 'so its table-level rules (read-never-written, written-never-read, multi-table-write, '
          + 'no-validator-reachable) had nothing to judge.');
      }

      // Spec 68 §8 — derived coverage, computed AFTER the split so phaseFindings
      // holds the migrated rules' re-emitted findings.
      pipelineCoverage = deriveCoverage({
        rules: MIGRATED_RULES,
        findings: phaseFindings,
        presentFormats: presentFormatsOf(files),
        enabledRules: phaseEnabledRules,
        editUnavailableReason,
        incompleteFacts: phaseIncompleteFacts,
        unjudgedSites: unprovenSitesPerRule(receiverDiagnostics),
        groupOf: (ruleId) => RULE_ANALYZER.get(ruleId) ?? ruleId,
      });

      // Spec 29: extract table catalog from pipeline metadata for audit report
      pipelineTableCatalog = pipelineResult.metadata?.tableCatalog as Array<{ table: string; sources: any[] }> | undefined;
      pipelineStageTiming = pipelineResult.metadata?.stageTiming;
      pipelineSkippedFiles = pipelineResult.metadata?.skippedFiles;
      pipelineUnparsedFiles = pipelineResult.metadata?.unparsedFiles;
      pipelineInputPresence = pipelineResult.metadata?.inputPresence;
      // Spec 38 R2 — read the live accumulator rather than the `runPipeline`
      // snapshot: the phase model's `analyzeAll` records its per-rule timing
      // after `runPipeline` already snapshotted (empty) `ruleTiming`. The
      // accumulator was reset at `runPipeline` entry, so this is legacy + phase.
      pipelineRuleTiming = getRuleTimingSortedDesc();
      pipelineFileAccounting = accountUncoveredLanguages(files, fileAccounting, phaseEnabledRules, pipelineCoverage, analyzerResults) ?? pipelineResult.metadata?.fileAccounting;
      pipelineDiagnostics = [
        ...(pipelineResult.metadata?.diagnostics ?? []),
        ...receiverDiagnostics,
      ];
      pipelineTestCoverage = pipelineResult.metadata?.testCoverage;
      pipelineDeadClusters = pipelineResult.metadata?.deadClusters;
    } catch (error) {
      if (error instanceof AuditAbortedError) {
        throw error;
      }
      // Pipeline failure — one error, reported once below. Populate a `notRun`
      // placeholder (NOT `visitor-ran` with zero files) for each pipeline analyzer
      // so the zero-files diagnostic does not fan this single failure out into N
      // "matched zero source files" warnings. Exclude infrastructure visitors
      // (function-index) that don't produce violations. The single `pipeline-error`
      // diagnostic below is the one signal the CLI gates on for a non-zero exit.
      const pipelineAnalyzerNames = new Set([
        ...pipelineVisitors.map(v => v.name),
        ...pipelineReducers.map(r => r.name),
        ...pipelineDerivedReducers.map(r => r.name),
      ]);
      pipelineAnalyzerNames.delete('function-index');
      for (const name of pipelineAnalyzerNames) {
        if (!analyzerResults[name]) {
          analyzerResults[name] = {
            violations: [],
            executionTime: 0,
            analyzerName: name,
            status: { status: 'notRun', reason: `pipeline error: ${(error as Error).message}` },
          };
        }
      }
      pipelineDiagnostics = [{
        analyzerName: 'pipeline',
        kind: 'pipeline-error',
        message: (error as Error).message,
      }];
      reportError(mergedOptions, error as Error, 'pipeline');
    }
  }

  // An unavailable index (e.g. a future schema version) is reported as a
  // coverage diagnostic — never raised as a fatal — so the run still completes
  // with the exit code it would otherwise have had.
  if (indexSkipDiagnostic) {
    pipelineDiagnostics = [...(pipelineDiagnostics ?? []), indexSkipDiagnostic];
  }

  return {
    analyzerResults,
    phaseFindings,
    phaseIncompleteFacts,
    phaseReachability,
    phaseCandidates,
    receiverResolutions,
    pipelineCoverage,
    pipelineTableCatalog,
    pipelineStageTiming,
    pipelineSkippedFiles,
    pipelineUnparsedFiles,
    pipelineInputPresence,
    pipelineRuleTiming,
    pipelineFileAccounting,
    pipelineDiagnostics,
    pipelineTestCoverage,
    pipelineDeadClusters,
    pipelineSizeDistributions,
    indexFactsWritten,
    writeIndexFactsMs,
    auditIndex,
  };
}

/**
 * Record the findings this run reported in the index, under every fingerprint
 * each is known by, so `dismiss` and `report-fp` find a printed fingerprint
 * without re-running an audit, even after its file is deleted. Advisory: a run
 * with no index records nothing, and a failed write is logged, never fatal.
 */
function recordReportedFindings(index: CodeIndexDB | undefined, result: AuditResult, projectRoot: string): void {
  if (!index) return;
  try {
    const findings = allViolations(result).map((v) => ({
      fingerprints: fingerprintCandidates(v),
      finding: { analyzer: v.analyzer, rule: v.rule, file: v.file, symbol: v.symbol, line: v.line, column: v.column, severity: v.severity },
    }));
    index.reportedFindings.record(projectRoot, findings);
  } catch (err) {
    logMcpInfo('analysis', 'reported findings not recorded', { error: (err as Error).message });
  }
}

/**
 * Initialize the analyzer-facing CodeIndexDB and build the `IndexHandle` the
 * pipeline reducers read through. Both are optional: a failed init degrades to
 * `undefined` and the pipeline continues without index-backed facts. Hoisted out
 * of `runPipelineStage` so its body stays under the `function-length` ceiling.
 */
async function initializeAuditIndex(root: string): Promise<{
  auditIndex: CodeIndexDB | undefined;
  pipelineIndexHandle: IndexHandle | undefined;
  indexSkipDiagnostic: AuditDiagnostic | undefined;
}> {
  let auditIndex: CodeIndexDB | undefined;
  let indexSkipDiagnostic: AuditDiagnostic | undefined;
  try {
    auditIndex = CodeIndexDB.getInstance(undefined, root);
    await auditIndex.initialize();
    logMcpInfo('analysis', 'code index initialized for analyzers', { isInitialized: (auditIndex as any).isInitialized, dbPath: (auditIndex as any).dbPath });
  } catch (err) {
    // Fail-open (Spec 71 R7 shape): a failed init — including a *future* index
    // schema version — must not crash the audit. Drop the half-built singleton
    // (its concern modules are undefined after a failed createSchema) so every
    // downstream `if (auditIndex)` guard reads "no index", and record the skip
    // as a coverage diagnostic naming the cause so "indexed analysis skipped"
    // is visible in the report, not raised as a fatal.
    auditIndex = undefined;
    const message = err instanceof Error ? err.message : String(err);
    const context = (err as { context?: Record<string, unknown> } | undefined)?.context;
    indexSkipDiagnostic = {
      analyzerName: 'code-index',
      kind: 'engine-error',
      message: `Indexed analysis skipped: ${message}`,
      ...(context && typeof context.storedSchemaVersion === 'number' && typeof context.supportedSchemaVersion === 'number'
        ? { details: { storedSchemaVersion: context.storedSchemaVersion, supportedSchemaVersion: context.supportedSchemaVersion } }
        : {}),
    };
    logMcpInfo('analysis', 'failed to initialize code index for analyzers (continuing)', { error: message });
  }

  // Build IndexHandle for pipeline reducers
  let pipelineIndexHandle: IndexHandle | undefined;
  if (auditIndex) {
    pipelineIndexHandle = {
      query: (sql, params) => auditIndex!.rawSql.query(sql, params),
      count: (table) => auditIndex!.rawSql.count(table),
      tableHasRows: (table) => auditIndex!.rawSql.tableHasRows(table),
      run: (sql, params) => auditIndex!.rawDb.prepare(sql).run(...(params ?? [])),
      exec: (sql) => auditIndex!.rawDb.exec(sql),
      getMeta: (key) => auditIndex!.meta.getMeta(key),
      getUntestedTopDecile: (td) => auditIndex!.coverage.getUntestedTopDecile(td),
      rawDb: auditIndex!.rawDb,
    };
  }
  return { auditIndex, pipelineIndexHandle, indexSkipDiagnostic };
}

/** Shape of a metadata diagnostic (zero-files, lint config, pipeline). */
type AuditDiagnostic = {
  analyzerName: string;
  kind: string;
  message: string;
  file?: string;
  line?: number;
  details?: Record<string, unknown>;
};

/**
 * Build the ordered analyzer-results map from the raw pipeline output: filter
 * to truthy entries (so downstream consumers never see undefineds), and insert
 * the schema sub-visitors and the auto-registered `data-access-org-filter`
 * reducer in their display positions.
 */
function buildOrderedAnalyzerResults(
  analyzers: string[],
  analyzerResults: Record<string, AnalyzerResult>,
): Record<string, AnalyzerResult> {
  const ordered: Record<string, AnalyzerResult> = {};
  for (const analyzerName of analyzers) {
    if (analyzerResults[analyzerName]) {
      ordered[analyzerName] = analyzerResults[analyzerName];
    }
    // When schema is enabled, insert sub-visitor rows after the schema entry
    // so the CLI table shows per-visitor file/fact counts.
    if (analyzerName === 'schema') {
      for (const subName of SCHEMA_SUB_VISITORS) {
        if (analyzerResults[subName]) {
          ordered[subName] = analyzerResults[subName];
        }
      }
    }
    // Spec 62 Amendment B — `data-access-org-filter` is auto-registered (never
    // in analyzers), so surface its Stage-4 row right after data-access.
    if (analyzerName === 'data-access' && analyzerResults['data-access-org-filter']) {
      ordered['data-access-org-filter'] = analyzerResults['data-access-org-filter'];
    }
  }
  return ordered;
}

/**
 * Stamp the `analyzer` field on every violation to its result key. Violations
 * are emitted by analyzers that don't always stamp `analyzer` correctly: the
 * react analyzer omits it entirely, schema sub-visitor helpers hardcode
 * `'schema'`, and the `data-access-org-filter` reducer deliberately labels
 * itself `data-access` to keep the ledger group stable. The result key is the
 * single source of truth.
 */
function stampAnalyzerFields(ordered: Record<string, AnalyzerResult>): void {
  const overrides: Record<string, string> = {
    'data-access-org-filter': 'data-access',
  };
  for (const [resultName, result] of Object.entries(ordered)) {
    const stamped = overrides[resultName] ?? resultName;
    for (const v of result.violations) {
      v.analyzer = stamped;
    }
  }
}

/**
 * Spec 13 R2 — attach a reachability score to every violation and reorder within
 * severity tiers (live code first: entry point → imported → dead), original
 * order as tiebreaker. Derived from the phase `reachability` fact (reverse
 * import adjacency + package entry points); no DB read. Advisory — a missing
 * fact (a run where the phase model produced no reachability) leaves every
 * finding at the neutral 0.5 and preserves original order.
 */
function applyReachabilityRanking(
  ordered: Record<string, AnalyzerResult>,
  reachabilityByFile: Map<string, number> | undefined,
): void {
  const severityOrder: Record<string, number> = {
    critical: 0,
    severe: 1,
    high: 2,
    info: 3,
  };

  for (const result of Object.values(ordered)) {
    const violations = result.violations;

    for (const v of violations) {
      // A file absent from the corpus graph gets a neutral 0.5 so we never
      // demote a finding we know nothing about.
      v.reachability = reachabilityByFile?.get(v.file as string) ?? 0.5;
    }

    const indexed = violations.map((v, i) => ({ v, i }));
    indexed.sort((a, b) => {
      const sevA = severityOrder[a.v.severity] ?? 99;
      const sevB = severityOrder[b.v.severity] ?? 99;
      if (sevA !== sevB) return sevA - sevB;
      const reachA = a.v.reachability ?? 0.5;
      const reachB = b.v.reachability ?? 0.5;
      if (reachA !== reachB) return reachB - reachA;
      return a.i - b.i;
    });

    result.violations = indexed.map((x) => x.v);
  }
}

/**
 * Spec 18 R1 — classify the ordered findings against the committed baseline,
 * tagging each violation new/known and computing the baseline metadata. Runs
 * after the hook-contract guard so it classifies exactly the set that reaches
 * the report.
 */
function classifyBaselineFindings(
  ordered: Record<string, AnalyzerResult>,
  mergedOptions: AuditRunnerOptions,
  files: string[],
  isScoped: boolean,
): { projectRoot: string; baselineMetadata: AuditResult['metadata']['baseline'] } {
  const projectRoot = path.resolve(mergedOptions.projectRoot || process.cwd());
  const baseline = loadBaseline(projectRoot);
  let baselineMetadata: AuditResult['metadata']['baseline'];

  if (baseline) {
    const allViolations = Object.values(ordered).flatMap((r) => r.violations);
    // For scoped runs, limit "fixed" to in-scope files
    const scopedFiles = isScoped ? files : undefined;
    const classified = matchFindings(allViolations, baseline, scopedFiles);

    // Tag violations with their baseline status
    for (const v of classified.new) {
      (v as any).new = true;
    }
    for (const v of classified.known) {
      (v as any).new = false;
    }

    baselineMetadata = {
      present: true,
      hash: hashBaseline(baseline),
      newCount: classified.new.length,
      fixedCount: classified.fixed.length,
      knownCount: classified.known.length,
      previousKnownCount: baseline.metadata.totalFindings,
    };

    logMcpInfo('baseline', 'baseline classification complete', {
      new: classified.new.length,
      fixed: classified.fixed.length,
      known: classified.known.length,
    });
  }

  return { projectRoot, baselineMetadata };
}

/** Inputs for the final result construction (post-processing → `AuditResult`). */
interface FinalizeInputs {
  ordered: Record<string, AnalyzerResult>;
  files: string[];
  analyzers: string[];
  mergedOptions: AuditRunnerOptions;
  isScoped: boolean;
  scopeResultType: AuditResultScope;
  indexFactsWritten: number;
  writeIndexFactsMs: number;
  startTime: number;
  startCpu: NodeJS.CpuUsage;
  provenanceTiming: { totalMs: number };
  blastRadius: import('./types.js').BlastRadiusImpact | undefined;
  changedScopeNoBaseline: boolean;
  changedScopeNoGit: boolean;
  generatedFiles: string[];
  undeclaredGeneratedFiles: string[];
  zeroFilesDiagnostics: DiagnosticWarning[];
  pipelineDiagnostics: AuditDiagnostic[] | undefined;
  rejected: RejectedConfigEntry[];
  lintConfigDiagnostics: AuditDiagnostic[];
  configPath: string | null;
  baselineMetadata: AuditResult['metadata']['baseline'];
  pipelineCoverage: RuleCoverage[] | undefined;
  pipelineTableCatalog: Array<{ table: string; sources: any[] }> | undefined;
  pipelineStageTiming: Record<string, number> | undefined;
  thresholdChanges: Array<{ key: string; defaultValue: unknown; effectiveValue: unknown }>;
  thresholdSources: import('./types.js').ThresholdSource[];
  pipelineSkippedFiles: Array<{ filePath: string; bytes: number; reason: string }> | undefined;
  pipelineUnparsedFiles: Array<{ filePath: string; reason: string }> | undefined;
  skippedExtensions: Array<{ ext: string; count: number }> | undefined;
  pipelineInputPresence: InputPresence | undefined;
  pipelineRuleTiming: Array<{ ruleId: string; totalMs: number; calls: number }> | undefined;
  pipelineFileAccounting: FileAccountingSummary | undefined;
  pipelineTestCoverage: TestCoverageReport | undefined;
  pipelineDeadClusters: DeadCluster[] | undefined;
  pipelineSizeDistributions: SizeDistribution[] | undefined;
  collectedFunctions: FunctionMetadata[];
  fileToFunctionsMap: Map<string, FunctionMetadata[]>;
  phaseCandidates: CandidateSite[];
  receiverResolutions: number;
  cacheGc: CacheGcResult;
}

/**
 * Build the final `AuditResult` from the ordered findings and the pipeline
 * bundle — summary, metadata assembly (coverage, baseline, diagnostics, the
 * Spec 60 size/test/distribution reports), and hook-contract-clean violations.
 */
function buildAuditResult(inputs: FinalizeInputs): AuditResult {
  const {
    ordered, files, analyzers, mergedOptions, isScoped, scopeResultType,
    indexFactsWritten, writeIndexFactsMs, startTime, startCpu, provenanceTiming,
    blastRadius, changedScopeNoBaseline, changedScopeNoGit, generatedFiles, undeclaredGeneratedFiles, zeroFilesDiagnostics, pipelineDiagnostics, rejected,
    lintConfigDiagnostics, configPath, baselineMetadata, pipelineCoverage,
    pipelineTableCatalog, pipelineStageTiming, thresholdChanges,
    thresholdSources, pipelineSkippedFiles, pipelineUnparsedFiles, skippedExtensions,
    pipelineInputPresence, pipelineRuleTiming, pipelineFileAccounting,
    pipelineTestCoverage, pipelineDeadClusters, pipelineSizeDistributions,
    collectedFunctions, fileToFunctionsMap, phaseCandidates, receiverResolutions,
    cacheGc,
  } = inputs;

  // Spec 69 §10 R4 — count query-shaped call sites whose DB receiver is
  // unproven, keyed by the analyzer that owns the receiver-resolution
  // instrument (`schema`). This is the site-level `cannot-fire` surface that
  // `summary.byAnalyzer[].unprovenSites` carries per analyzer.
  const unprovenSitesByAnalyzer = new Map<string, number>();
  // K9 — the same site-level `cannot-fire` surface, keyed by the *rule* each
  // unproven site renders unreadable (from `details.affectedRules`) and the
  // *cause* that produced it (`details.cause`). `byAnalyzer[].unprovenSites`
  // answers "which analyzer produced these?"; this answers "which rule may have
  // under-reported?" — the discriminant the raw 465-site total hid. One site
  // affects every rule in its `affectedRules` list, so the per-rule `count` is
  // the number of unproven sites that could have produced a finding under it.
  const unprovenSitesByRule = unprovenSitesPerRule(pipelineDiagnostics ?? []);
  for (const d of pipelineDiagnostics ?? []) {
    if (d.kind !== 'cannot-fire' || d.analyzerName !== 'schema') continue;
    unprovenSitesByAnalyzer.set(d.analyzerName, (unprovenSitesByAnalyzer.get(d.analyzerName) ?? 0) + 1);
  }

  // A bare `changed` scope that found no baseline to diff against (an empty
  // `functions` table) is reported as an uncomputable diff, never as a clean
  // run. The diagnostic names both possible causes: the index was never
  // populated, or it was discarded (e.g. after corruption).
  // Generated files are named, so a run whose only file was generated reads as
  // "its findings were not reported, and why", never as a clean result.
  const generatedDiagnostics: AuditDiagnostic[] = generatedFiles.length > 0
    ? [{
        analyzerName: 'discovery',
        kind: 'generated-excluded',
        message:
          `${generatedFiles.length} file(s) are declared generated (a \`// Code generated … DO NOT EDIT.\` header, or \`linguist-generated\` in .gitattributes): ` +
          'read as context for the rest of the code, their own findings not reported: ' +
          `${generatedFiles.slice(0, 5).map((f) => path.relative(mergedOptions.projectRoot || process.cwd(), f)).join(', ')}` +
          `${generatedFiles.length > 5 ? `, and ${generatedFiles.length - 5} more` : ''}. ` +
          'Set "excludeGenerated": false in .codeauditor.json to audit them.',
      }]
    : [];
  // Files that say they are generated in words no marker recognises keep
  // their findings (the oracle decides, not a guess at the wording), and are
  // named once with the two ways to declare them.
  const undeclaredGeneratedDiagnostics: AuditDiagnostic[] = undeclaredGeneratedFiles.length > 0
    ? [undeclaredGeneratedDiagnostic(undeclaredGeneratedFiles.map((f) => path.relative(mergedOptions.projectRoot || process.cwd(), f)))]
    : [];
  const noBaselineDiagnostics: AuditDiagnostic[] = changedScopeNoGit && !changedScopeNoBaseline
    ? [{
        analyzerName: 'code-index',
        kind: 'new-files-unknown',
        message:
          'Files created since the last audit are not judged: this project is not a git work tree, ' +
          'so a new file cannot be told from an unchanged one. Name the files (`changed <paths>`) ' +
          'or run a full audit.',
      }]
    : changedScopeNoBaseline
    ? [{
        analyzerName: 'code-index',
        kind: 'no-baseline',
        message:
          'Cannot determine what changed: this project is not a git work tree, and the code index ' +
          'holds no baseline to diff against (no indexed functions). Name the files to judge ' +
          '(`changed <paths>`), or run a full audit to build a baseline and re-run `changed`.',
      }]
    : [];

  const summary = generateSummary(ordered, files.length, unprovenSitesByAnalyzer, unprovenSitesByRule);

  return {
    timestamp: new Date(),
    summary,
    analyzerResults: ordered,
    recommendations: [],
    metadata: {
      auditDuration: Date.now() - startTime,
      auditCpuMs: cpuDurationMs(startCpu),
      receiverResolutions,
      filesAnalyzed: files.length,
      ...(indexFactsWritten > 0 && { indexFactsWritten, writeIndexFactsMs }),
      analyzersRun: analyzers,
      ...(isScoped && { analyzedFiles: files }),
      configUsed: mergedOptions,
      scope: scopeResultType,
      provenanceResolutionMs: provenanceTiming.totalMs,
      ...(blastRadius && { blastRadius }),
      ...((noBaselineDiagnostics.length > 0 || generatedDiagnostics.length > 0 || undeclaredGeneratedDiagnostics.length > 0 || zeroFilesDiagnostics.length > 0 || (pipelineDiagnostics?.length ?? 0) > 0 || rejected.length > 0 || lintConfigDiagnostics.length > 0) && {
        diagnostics: [
          ...noBaselineDiagnostics,
          ...generatedDiagnostics,
          ...undeclaredGeneratedDiagnostics,
          ...zeroFilesDiagnostics,
          ...(pipelineDiagnostics ?? []),
          ...lintConfigDiagnostics,
          ...rejected.map((entry) => ({
            analyzerName: 'config',
            kind: 'config-key-rejected',
            message: `${entry.key}: ${entry.value} (${entry.reason})`,
            ...(configPath ? { file: configPath } : {}),
            details: { key: entry.key, value: entry.value, reason: entry.reason },
          })),
        ],
      }),
      ...(baselineMetadata && { baseline: baselineMetadata }),
      ...(pipelineCoverage && { coverage: pipelineCoverage }),
      ...(pipelineTableCatalog && { tableCatalog: pipelineTableCatalog }),
      ...(pipelineStageTiming && { stageTiming: pipelineStageTiming }),
      ...(thresholdChanges.length > 0 && { thresholdChanges }),
      ...(thresholdSources.length > 0 && { thresholdSources }),
      ...(pipelineSkippedFiles && pipelineSkippedFiles.length > 0 && { skippedFiles: pipelineSkippedFiles }),
      ...(pipelineUnparsedFiles && pipelineUnparsedFiles.length > 0 && { unparsedFiles: pipelineUnparsedFiles }),
      ...(skippedExtensions && skippedExtensions.length > 0 && { skippedExtensions }),
      ...(pipelineInputPresence && { inputPresence: pipelineInputPresence }),
      ...(pipelineRuleTiming && { ruleTiming: pipelineRuleTiming }),
      ...(pipelineFileAccounting && { fileAccounting: pipelineFileAccounting }),
      ...(pipelineTestCoverage && { testCoverage: pipelineTestCoverage }),
      ...(pipelineDeadClusters && pipelineDeadClusters.length > 0 && { deadClusters: pipelineDeadClusters }),
      ...(pipelineSizeDistributions && pipelineSizeDistributions.length > 0 && { sizeDistributions: pipelineSizeDistributions }),
      ...(phaseCandidates.length > 0 && { candidates: phaseCandidates }),
      ...((cacheGc.removedCliVersions.length > 0 || cacheGc.removedProjects.length > 0) && { cacheGc }),
      ...(collectedFunctions.length > 0 && {
        collectedFunctions,
        fileToFunctionsMap: Object.fromEntries(fileToFunctionsMap)
      })
    }
  };
}

/**
 * Spec 11 R1 — fire-and-forget write to the findings ledger. Non-fatal: the
 * ledger is advisory, so a failed write never invalidates the audit result.
 * Forked shard workers set `writeToLedger:false` (handled by the caller's
 * guard here) so the parent run is the single writer.
 */
function fireLedgerWrite(inputs: {
  mergedOptions: AuditRunnerOptions;
  root: string;
  options: AuditRunnerOptions;
  scope: import('./types.js').AuditScope;
  ordered: Record<string, AnalyzerResult>;
  result: AuditResult;
  startTime: number;
}): void {
  if (inputs.mergedOptions.writeToLedger === false) {
    return;
  }
  void (async () => {
    try {
      const indexDb = CodeIndexDB.getInstance(undefined, inputs.root);
      await indexDb.initialize();
      const violations = Object.values(inputs.ordered).flatMap((ar) => ar.violations);
      const scopeStr = Array.isArray(inputs.scope) ? `files:${inputs.scope.length}` : (inputs.scope ?? 'all');
      return writeAuditToLedger(
        indexDb.rawDb,
        detectRunInput(
          process.argv.slice(2).join(' '),
          (inputs.options as any).surface ?? 'cli',
          scopeStr,
          inputs.root,
          TOOL_VERSION,
        ),
        violations,
        Date.now() - inputs.startTime,
        0, // exit status TBD — updateLedgerRunStatus by CLI after return
        { coverage: inputs.result.metadata.coverage },
      );
    } catch (_err) {
      // ledger write is non-fatal — audit result is still valid
      return null;
    }
  })();
}

/**
 * Create an audit runner with the given options
 *
 * @param options - Audit runner options (project root, analyzer config, thresholds).
 * @returns The runner: `loadConfiguration`, `run` (one audit, with git lookups memoized
 *   for its duration) and `generateReport`.
 */
export function createAuditRunner(options: AuditRunnerOptions = {}) {
  /**
   * Load configuration from file
   */
  async function loadConfiguration(configPath: string): Promise<AuditRunnerOptions> {
    const { config } = await loadConfig({ configPath, projectRoot: path.dirname(configPath) });
    return { ...options, ...config };
  }
  
  /**
   * Run the audit
   */
  async function run(runOptions?: AuditRunnerOptions): Promise<AuditResult> {
    await initParsers(); // WASM grammars: a library caller never loads them, and no file parses without them (no-op once loaded)
    const {
      mergedOptions,
      configPath,
      rejected,
      lintConfigDiagnostics,
      thresholdChanges,
      thresholdSources,
    } = await resolveRunConfig(options, runOptions);

    const startTime = Date.now();
    // CPU-time clock for the load-independent gate metric (Spec 38 R3 / Spec 43
    // R2-R3): wall clock conflates a slow rule with a slow machine; CPU time
    // isolates the rule cost. Captured alongside the wall clock so both stay in
    // the same scope (everything from scope resolution through result creation).
    const startCpu = process.cpuUsage();
    const root = path.resolve(mergedOptions.projectRoot || process.cwd());
    // One-time notice for a legacy in-repo index location (`.code-index` /
    // `node_modules/.cache/code-auditor`) left by a pre-move build — reported once,
    // never deleted (see legacyIndexNotice.ts).
    notifyLegacyIndexLocation(root);
    // Bound the growth of the tool's own fallback cache: superseded pinned-CLI
    // copies and abandoned project indexes. Process-scoped, never touches a user
    // CODE_AUDITOR_DATA_DIR or the consuming repo (see cacheGc.ts). The result is
    // captured (not fire-and-forget) so the audit output states what was collected
    // — a silent delete of a 132 MB index is exactly the defect K10 forbids.
    const cacheGc = gcStaleCacheDirsOnce();
    // Spec 44 — file accounting accumulator, owned by the run. Threaded through
    // discovery (full `all` scope) and the pipeline (stage 1/2) so every touched
    // file lands in exactly one terminal state and the balance can be asserted.
    const fileAccounting = new FileAccounting();

    const {
      files,
      changedFunctions,
      skippedExtensions,
      blastRadius,
      corpusFiles,
      scope,
      isScoped,
      scopeResultType,
      generatedFiles,
      // What discovery could not judge (no baseline, no git, undeclared
      // generated files): only reported, so passed straight to the result.
      ...discoveryNotices
    } = await discoverAuditFiles(mergedOptions, root, fileAccounting);

    const { collectedFunctions, fileToFunctionsMap } = await collectIndexedFunctions(mergedOptions, files);

    // Run analyzers
    // Spec 68 §15 — no selection model: the full pipeline always runs. `indexOnly`
    // skips analysis wholesale (the index-only harness); config cannot pick a subset.
    const analyzers: string[] = mergedOptions.indexOnly ? [] : [...RUN_ANALYZERS];

    logMcpInfo('analysis', 'enabled analyzers', {
      names: analyzers,
      fileCount: files.length,
      scope: scopeResultType
    });

    // Spec 21: Shared timing accumulator for provenance resolution.
    const provenanceTiming = { totalMs: 0 };

    const pipeline = await runPipelineStage({
      mergedOptions, root, files, corpusFiles, generatedFiles, isScoped, fileAccounting,
      analyzers, provenanceTiming,
    });
    const {
      analyzerResults, phaseReachability, phaseCandidates, receiverResolutions, pipelineCoverage,
      pipelineTableCatalog, pipelineStageTiming, pipelineSkippedFiles,
      pipelineUnparsedFiles, pipelineInputPresence, pipelineRuleTiming,
      pipelineFileAccounting, pipelineDiagnostics, pipelineTestCoverage,
      pipelineDeadClusters, pipelineSizeDistributions,
      indexFactsWritten, writeIndexFactsMs, auditIndex,
    } = pipeline;

    // ── Zero-files diagnostic ─────────────────────────────────────────────
    // Extracted to runZeroFilesDiagnostics() for testability. Runs against the
    // raw analyzerResults before truthiness filtering so the "no result" pass
    // catches analyzers skipped by the registry, abort, or handoff exceptions.
    // Only files that parsed can be matched: a run whose every file failed to
    // parse reports the parse failure, not a dark analyzer.
    const parsedFileCount = files.length - (pipelineUnparsedFiles?.length ?? 0);
    const zeroFilesDiagnostics = runZeroFilesDiagnostics(analyzers, analyzerResults, parsedFileCount);
    for (const w of zeroFilesDiagnostics) {
      console.warn(w.message);
    }
    // Build ordered results — filter to truthy entries so downstream consumers
    // (DRY pair persistence, baseline, report generation) don't see undefineds.
    const orderedAnalyzerResults = buildOrderedAnalyzerResults(analyzers, analyzerResults);

    // Normalize the analyzer field on every violation to its result key (the
    // single source of truth — see stampAnalyzerFields).
    stampAnalyzerFields(orderedAnalyzerResults);
    warnOnClaimedGenerated(orderedAnalyzerResults, discoveryNotices.undeclaredGeneratedFiles, mergedOptions.projectRoot || process.cwd());

    // Spec 13 R2 — reachability scoring & finding reordering (advisory).
    applyReachabilityRanking(orderedAnalyzerResults, phaseReachability);

    // Hook-contract guard: no violation may carry an empty file path, line 0, or
    // missing line. A sentinel violation with file:'' broke the Claude Code hook's
    // JSON consumer (Spec 15 regression); line:0 from CrossDomainAnalyzer broke it
    // again (Spec 22 alarm #1). Permanent — every analyzer code path must produce
    // properly anchored violations. Operates on the originals (via splice).
    for (const ar of Object.values(orderedAnalyzerResults)) {
      validateHookContract(ar.violations);
    }

    // Baseline classification (Spec 18 R1) — after the hook-contract guard so it
    // classifies exactly the violation set that reaches the report.
    const { projectRoot, baselineMetadata } = classifyBaselineFindings(
      orderedAnalyzerResults, mergedOptions, files, isScoped
    );

    const result = buildAuditResult({
      ordered: orderedAnalyzerResults,
      files,
      analyzers,
      mergedOptions,
      isScoped,
      scopeResultType,
      indexFactsWritten,
      writeIndexFactsMs,
      startTime,
      startCpu,
      provenanceTiming,
      blastRadius,
      ...discoveryNotices,
      generatedFiles,
      zeroFilesDiagnostics,
      pipelineDiagnostics,
      rejected,
      lintConfigDiagnostics,
      configPath,
      baselineMetadata,
      pipelineCoverage,
      pipelineTableCatalog,
      pipelineStageTiming,
      thresholdChanges,
      thresholdSources,
      pipelineSkippedFiles,
      pipelineUnparsedFiles,
      skippedExtensions,
      pipelineInputPresence,
      pipelineRuleTiming,
      pipelineFileAccounting,
      pipelineTestCoverage,
      pipelineDeadClusters,
      pipelineSizeDistributions,
      collectedFunctions,
      fileToFunctionsMap,
      phaseCandidates,
      receiverResolutions,
      cacheGc,
    });

    // Report completion
    reportProgress(mergedOptions, {
      phase: 'reporting',
      message: 'Generating reports...'
    });

    // Spec 57 — apply committed dismissals: mark matching findings dismissed
    // (they never gate) and record the dismissed count in the summary (never
    // subtracted from totalViolations).
    applyDismissals(result, projectRoot);
    recordReportedFindings(auditIndex, result, projectRoot);

    // Spec 11 R1 — write to findings ledger (non-fatal: ledger is advisory).
    fireLedgerWrite({ mergedOptions, root, options, scope, ordered: orderedAnalyzerResults, result, startTime });

    return result;
  }
  
  /**
   * Generate report in specified format
   */
  async function generateReportForResult(result: AuditResult, format: string): Promise<string> {
    return generateReport(result, format as any);
  }
  
  return {
    loadConfiguration,
    run: (runOptions?: AuditRunnerOptions) => withGitMemo(() => run(runOptions)),
    generateReport: generateReportForResult
  };
}

/**
 * Stop the run when its signal has been aborted: rethrow the abort reason when
 * it is an Error, else throw an AuditAbortedError carrying it.
 *
 * @param signal - The run's abort signal, when it has one.
 */
function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const r = signal.reason;
  if (r instanceof Error) {
    throw r;
  }
  throw new AuditAbortedError(String(r ?? 'Audit aborted'));
}

/**
 * Discover files to analyze
 */
async function discoverProjectFiles(
  options: AuditRunnerOptions,
  fileAccounting?: FileAccounting
): Promise<{ files: string[]; skippedExtensions: Array<{ ext: string; count: number }> }> {
  const rootDir = path.resolve(options.projectRoot || process.cwd());
  if (options.explicitFiles !== undefined) {
    // Explicitly scoped files — the user named them, so extension skipping is
    // not a silent drop (and discovery-by-extension never runs).
    return {
      files: [...new Set(options.explicitFiles.map((f) => path.resolve(f)))].sort(),
      skippedExtensions: []
    };
  }
  return discoverFilesDetailed(rootDir, {
    includePaths: options.includePaths,
    excludePaths: options.excludePaths,
    extensions: options.fileExtensions, // Use override if provided
    excludeDirs: undefined, // This will use DEFAULT_EXCLUDED_DIRS which includes node_modules
    ...(fileAccounting ? { fileAccounting } : {})
  });
}

/** The ref of a `git:<ref>` scope, else undefined (the edit is measured from HEAD). */
function gitScopeRef(scope: AuditRunnerOptions['scope']): string | undefined {
  return typeof scope === 'string' && scope.startsWith('git:') ? scope.slice(4) : undefined;
}

/**
 * Resolve git:<ref> scope: get files from `git diff --name-only <ref>`
 * plus untracked files. Requires a git worktree.
 */
function resolveGitScopeFiles(options: AuditRunnerOptions, ref: string): string[] {
  const rootDir = path.resolve(options.projectRoot || process.cwd());

  // Validate the ref before it reaches git. An argv array alone is not enough —
  // git accepts `--output=<file>`, so `git:--output=/etc/cron.d/x` is still a
  // write primitive through execFileSync. The leading character class rejects
  // anything beginning with `-`. `--end-of-options` below is the second guard;
  // neither suffices alone.
  const GIT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@{}^~:-]*(\.\.\.?[A-Za-z0-9][A-Za-z0-9._/@{}^~:-]*)?$/;
  if (!GIT_REF_PATTERN.test(ref)) {
    throw new Error(`Invalid git ref in scope: ${JSON.stringify(ref)}`);
  }

  // Verify git worktree
  try {
    runGit(['rev-parse', '--git-dir'], { cwd: rootDir });
  } catch {
    throw new Error(
      `git:<ref> scope requires a git worktree. "${rootDir}" is not a git repository.`
    );
  }

  const files = new Set<string>();

  // git diff --name-only <ref>
  try {
    const diffOutput = runGit(['diff', '--name-only', '--end-of-options', ref], { cwd: rootDir, maxBuffer: 10 * 1024 * 1024 });
    for (const line of diffOutput.trim().split('\n')) {
      const trimmed = line.trim();
      if (trimmed) files.add(path.resolve(rootDir, trimmed));
    }
  } catch (err) {
    throw new Error(
      `Failed to run git diff --name-only ${ref}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Untracked files
  try {
    const untrackedOutput = runGit(['ls-files', '--others', '--exclude-standard'], { cwd: rootDir });
    for (const line of untrackedOutput.trim().split('\n')) {
      const trimmed = line.trim();
      if (trimmed) files.add(path.resolve(rootDir, trimmed));
    }
  } catch {
    // No untracked files or git error — non-fatal
  }

  return [...files].sort();
}

/**
 * Resolve files scope: paths can be file paths or globs.
 * Absolute paths are used directly; relative paths are resolved
 * against the project root; globs use discoverFiles. A direct path whose
 * extension no analyzer claims (nor a raw/markup extension the pipeline reads
 * directly) is dropped — see `getSourceExtensions` — so a prose edit never
 * reaches the pipeline as a "dark analyzer" and trips the zero-files gate.
 *
 * @param options - The merged audit-runner options (`projectRoot`, `excludePaths`,
 *   `fileExtensions`).
 * @param scopeFiles - Candidate paths or globs to resolve into an absolute file
 *   set.
 * @returns The sorted set of absolute paths that are in audit scope.
 */
export async function resolveFilesScope(
  options: AuditRunnerOptions,
  scopeFiles: string[]
): Promise<string[]> {
  const rootDir = path.resolve(options.projectRoot || process.cwd());
  const result = new Set<string>();

  for (const item of scopeFiles) {
    if (item.includes('*') || item.includes('?') || item.includes('[')) {
      // Glob pattern
      const matches = await discoverFiles(rootDir, {
        includePaths: [item],
        excludePaths: options.excludePaths,
        extensions: options.fileExtensions,
        excludeDirs: undefined
      });
      for (const m of matches) result.add(m);
    } else {
      // Direct file path — skip files that don't exist, and files no analyzer
      // understands. A file whose extension is not claimed by the language
      // registry (nor a raw/markup extension the pipeline reads directly) was
      // never in scope: it must not enter `files` and trip the zero-files gate
      // as a "dark analyzer", which would turn a prose edit into an exit-2 hook
      // failure. The Spec 32 parse-failure gate is untouched — a claimed-but-
      // unparseable file (a `.ts` that fails to parse) still reaches the
      // pipeline and stays loud. The gate is the registry union (via
      // `getSourceExtensions`), not a hand-maintained extension list, so a parser
      // added to the registry is in scope here without a second edit.
      const resolved = path.isAbsolute(item) ? item : path.resolve(rootDir, item);
      // sourceExtensionOf, not path.extname: `.env.test` is a dotenv file
      // (`.env`), not a `.test` file, so a named env file stays in scope.
      const ext = sourceExtensionOf(resolved).toLowerCase();
      if (!getSourceExtensions().has(ext)) continue;
      try {
        await fs.stat(resolved);
        result.add(resolved);
      } catch {
        // File doesn't exist — skip silently
      }
    }
  }

  return [...result].sort();
}

/**
 * Generate audit summary.
 *
 * Exported for the Spec 69 §10 R4 pin: `summary.byAnalyzer[].unprovenSites`
 * must carry the site-level cannot-fire count per analyzer.
 *
 * @param analyzerResults per-analyzer results, keyed by analyzer name
 * @param filesAnalyzed total number of files processed this run
 * @param unprovenSitesByAnalyzer per-analyzer count of unproven (cannot-fire) sites
 * @param unprovenSitesByRule per-rule count + cause of unproven (cannot-fire) sites (K9)
 * @returns The run's totals by severity and category, and per-analyzer counts.
 */
export function generateSummary(
  analyzerResults: Record<string, AnalyzerResult>,
  filesAnalyzed: number,
  unprovenSitesByAnalyzer: ReadonlyMap<string, number> = new Map(),
  unprovenSitesByRule: ReadonlyMap<string, { count: number; causes: ReadonlyMap<string, number> }> = new Map(),
) {
  let totalViolations = 0;
  let criticalIssues = 0;
  let severe = 0;
  let high = 0;
  let heldOut = 0;
  const violationsByCategory: Record<string, number> = {};
  const byAnalyzer: Record<string, { violations: number; filesProcessed: number; fatalErrors: number; unprovenSites: number }> = {};

  for (const [analyzer, result] of Object.entries(analyzerResults)) {
    let analyzerViolations = 0;
    for (const violation of result.violations) {
      totalViolations++;
      analyzerViolations++;
      if (violation.gateExcluded) heldOut++;

      switch (violation.severity) {
        case 'critical':
          criticalIssues++;
          break;
        case 'severe':
          severe++;
          break;
        case 'high':
          high++;
          break;
      }

      const category = violation.rule;
      violationsByCategory[category] = (violationsByCategory[category] || 0) + 1;
    }

    byAnalyzer[analyzer] = {
      violations: analyzerViolations,
      filesProcessed: getFilesProcessed(result.status),
      fatalErrors: result.errors ? result.errors.length : 0,
      unprovenSites: unprovenSitesByAnalyzer.get(analyzer) ?? 0,
    };
  }

  // Compute top issues from violationsByCategory
  const topIssues = Object.entries(violationsByCategory)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([type, count]) => ({ type, count }));

  // Spec 69 §10 R4 follow-up — the site-level cannot-fire total, summed across
  // analyzers, so the headline can state findings + unproven sites + held-out
  // readings together without re-deriving from per-analyzer buckets.
  let unprovenSites = 0;
  for (const n of unprovenSitesByAnalyzer.values()) unprovenSites += n;

  // K9 — materialize the per-rule cannot-fire breakdown as a plain object so
  // the summary carries it through the JSON/HTML/report surfaces. Keys are the
  // affected rule ids; `count` is the number of unproven sites that could have
  // produced a finding under that rule, and `causes` names the emission path.
  const unprovenSitesByRuleOut: Record<string, { count: number; causes: Record<string, number> }> = {};
  for (const [rule, entry] of unprovenSitesByRule) {
    unprovenSitesByRuleOut[rule] = { count: entry.count, causes: Object.fromEntries(entry.causes) };
  }

  return {
    totalFiles: filesAnalyzed,
    totalViolations,
    criticalIssues,
    severe,
    high,
    violationsByCategory,
    byAnalyzer,
    topIssues,
    unprovenSites,
    unprovenSitesByRule: unprovenSitesByRuleOut,
    heldOut
  };
}

/**
 * Hook-contract regression guard.
 *
 * Every violation must carry a non-empty `file` path. A sentinel violation with
 * `file: ''` (Spec 15 regression, commit 3419ed0) broke the Claude Code hook's
 * JSON consumer, which expects every violation to anchor to a real file.
 *
 * When `line` is present, it must be > 0 — a zero line means the analyzer
 * failed to locate the finding and shipped an unactionable anchor.
 *
 * Contract violations are logged as warnings and dropped from the pipeline
 * (they are never written to the ledger or surfaced to the hook).
 *
 * This guard is permanent — no analyzer code path may produce violations with
 * empty file paths or line 0.
 */
function validateHookContract(violations: Violation[]): void {
  for (let i = violations.length - 1; i >= 0; i--) {
    const v = violations[i];
    let drop = false;
    if (!v.file || v.file.trim() === '') {
      drop = true;
    }
    if (v.line === undefined || v.line === null) {
      drop = true;
    }
    if (v.line !== undefined && v.line !== null && v.line < 1) {
      drop = true;
    }
    if (drop) {
      // Silent filter — no console output. The hook-audit.sh script does NOT
      // merge stderr into stdout, but any console.warn/console.error output
      // would still corrupt the JSON stream if it reached stdout.
      // The structured logger writes to stderr only, so it's safe.
      violations.splice(i, 1);
    }
  }
}

/**
 * Report progress
 */
function reportProgress(options: AuditRunnerOptions, progress: Partial<AuditProgress>): void {
  if (options.progressCallback) {
    options.progressCallback({
      current: 0,
      total: 0,
      analyzer: '',
      ...progress
    } as AuditProgress);
  }
}

/**
 * Report error
 */
function reportError(options: AuditRunnerOptions, error: Error, context: string): void {
  if (options.errorCallback) {
    options.errorCallback(error, context);
  } else {
    console.error(`Error in ${context}:`, error);
  }
}

/**
 * Merge lint-sourced thresholds (namespace-scoped fragments) as a base layer
 * under the project config, filling only keys the project did not set. The
 * lint fragment holds flat scalar keys (e.g. `solid.maxLinesPerMethod`), so a
 * shallow per-namespace merge is sufficient — project values win on collision,
 * and any other keys in the project's namespace survive untouched.
 */
function mergeLintUnderProject(
  lintFragment: Record<string, Record<string, number>>,
  projectConfig: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...projectConfig };
  for (const [namespace, fragment] of Object.entries(lintFragment)) {
    const existing = out[namespace];
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      out[namespace] = { ...fragment, ...(existing as Record<string, unknown>) };
    } else {
      out[namespace] = { ...fragment };
    }
  }
  return out;
}

// ── Zero-files diagnostic (extracted for testability) ───────────────────────

/**
 * A warning from `runZeroFilesDiagnostics` that an enabled analyzer produced no result
 * (`no-result`) or ran but matched zero files (`zero-files`).
 */
export interface DiagnosticWarning {
  analyzerName: string;
  kind: 'no-result' | 'zero-files';
  message: string;
}

/**
 * Runs post-audit diagnostics on enabled analyzers vs. results.
 *
 * Pass 1: Every enabled analyzer must appear in the results map. An absent entry
 * means the analyzer was skipped (unregistered, aborted, handoff-exception).
 *
 * Pass 2: Every analyzer with a result entry but filesProcessed === 0 and no
 * errors fires a warning — the analyzer ran but matched zero source files.
 *
 * @param analyzers - Names of the enabled analyzers to check against the results.
 * @param analyzerResults - Map of analyzer name to its audit result.
 * @param totalFiles - Files that parsed and could be matched; zero (none, or every one failed to parse) suppresses the warning.
 * @returns Diagnostic warnings for analyzers that produced no result or matched zero files.
 */
export function runZeroFilesDiagnostics(
  analyzers: string[],
  analyzerResults: Record<string, AnalyzerResult>,
  totalFiles?: number,
): DiagnosticWarning[] {
  // When there were zero files to process, zero-files is expected, not a bug.
  if (totalFiles === 0) return [];

  const warnings: DiagnosticWarning[] = [];

  // Pass 1: enabled but absent from results
  for (const analyzerName of analyzers) {
    if (!analyzerResults[analyzerName]) {
      warnings.push({
        analyzerName,
        kind: 'no-result',
        message:
          `⚠️  ${analyzerName} analyzer: enabled but produced no result. ` +
          `The analyzer may not be registered or may have been silently dropped.`,
      });
    }
  }

  // Pass 2: filesProcessed = 0 — a dark-analyzer failure. Visitors with declared
  // extensions that matched zero files in the corpus are benign (converted to
  // notRun by the pipeline), but a visitor that was dispatched files and still
  // shows visitor-ran + 0 files is broken. When it errored, name the file(s) and
  // error(s) — "check file extensions" is the wrong cause for a parse/visit error
  // and would send the reader to look at configuration when a file failed.
  for (const [analyzerName, result] of Object.entries(analyzerResults)) {
    if (
      isVisitorStatus(result.status) && getFilesProcessed(result.status) === 0
    ) {
      const errs = (result as any).errors as Array<{ file: string; error: string }> | undefined;
      const errDetail = errs && errs.length > 0
        ? ` — ${errs.length} file error(s): ${errs.slice(0, 3).map((e) => `${e.file}: ${e.error}`).join('; ')}${errs.length > 3 ? ' …' : ''}`
        : '';
      warnings.push({
        analyzerName,
        kind: 'zero-files',
        message: errDetail
          ? `⚠️  ${analyzerName} analyzer: filesProcessed = 0${errDetail}.`
          : `⚠️  ${analyzerName} analyzer: filesProcessed = 0. ` +
            `The analyzer ran but matched zero source files. Check file extensions, ` +
            `scanner configuration, and project structure.`,
      });
    }
  }

  return warnings;
}

/**
 * Run audit with default runner (convenience function)
 */
export async function runAudit(options?: AuditRunnerOptions): Promise<AuditResult> {
  const runner = createAuditRunner(options);
  return runner.run();
}

export type { AuditProgress, AuditRunnerOptions } from './types.js';

/**
 * The site-level `cannot-fire` diagnostics per rule each leaves unreadable
 * (`details.affectedRules`), with the cause that produced each
 * (`details.cause`): one unproven query site counts once under every rule it
 * could have produced a finding for.
 *
 * @param diagnostics - The run's diagnostics.
 * @returns Rule id → site count and per-cause counts.
 */
function unprovenSitesPerRule(
  diagnostics: readonly AuditDiagnostic[],
): Map<string, { count: number; causes: Map<string, number> }> {
  const byRule = new Map<string, { count: number; causes: Map<string, number> }>();
  for (const d of diagnostics) {
    if (d.kind !== 'cannot-fire' || d.analyzerName !== 'schema') continue;
    const affectedRules = d.details?.affectedRules;
    if (!Array.isArray(affectedRules)) continue;
    const cause = typeof d.details?.cause === 'string' ? d.details.cause : 'unknown';
    for (const rule of affectedRules) {
      if (typeof rule !== 'string') continue;
      let entry = byRule.get(rule);
      if (!entry) byRule.set(rule, (entry = { count: 0, causes: new Map() }));
      entry.count++;
      entry.causes.set(cause, (entry.causes.get(cause) ?? 0) + 1);
    }
  }
  return byRule;
}
