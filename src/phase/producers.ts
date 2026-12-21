/**
 * Spec 68 §3.1 — one producer per (fact kind, format), enforced by a nested
 * mapped type.
 *
 * `ProducerMap` is a mapped type over {@link FileFactKind}, and for each kind a
 * second mapped type over that kind's {@link SupplyingFormats} — exhaustive by
 * construction in both axes. A file fact kind with no entry (or a format named
 * in `SupplyingFormats` with no producer) fails the type (residue check #1 in
 * checks.ts); a second producer for one (kind, format) is a duplicate object
 * key (single-producer check). There is no list to be omitted from — which is
 * the defect class Spec 68 §0, row 2 exists to remove.
 *
 * The split is the fix for the naming rule in its second form: a fact kind is a
 * *concept*, not a language. `file-symbols` is supplied by three formats that
 * all run one format-agnostic extractor, so it has three (kind, format) entries
 * sharing a `process`; a future `channel-operations` would have a `go`, a
 * `rust` and a `typescript` entry with *different* extractors. A corpus
 * processor (a derived fact, no format) lives in {@link CORPUS_PRODUCERS}, not
 * here — the DAG (§5) walks that map's `needs` edges.
 *
 * Only kinds with a producer that returns *real* data appear. A planned kind
 * without a working producer is absent from {@link FactShapes} and from these
 * maps by construction; the migration map (spec68-rule-migration-map.md) holds
 * the plan, the type holds only what runs.
 */

import { readGoModules } from '../languages/go/goModules.js';
import { supportFor, supportForFile, type CallResolutionInputs, type LanguageSupport } from './languageSupport.js';
import { tsGuardSurface } from './tsImportedGuards.js';
import { declaredCliEntries } from './cliEntries.js';
import { buildRunCallGraph } from './runCallGraph.js';
import { readTypeScriptWireSchemas } from '../languages/typescript/wireSchemas.js';
import { readGoWireSchemas } from '../languages/go/wireSchemas.js';
import type { UndeclaredPackageFact, DeprecatedCallFact, FixtureMatchFact, FloatingCallFact, FactKind, FileFactKind, CorpusFactKind, FileProcessor, CorpusProcessor, SupplyingFormats, ParsedFile, AstFile, FactFragment, CompletenessOracle, ResolutionFact, ResolutionTable, ResolutionClass, ResolutionInterface, MigrationHistory, MinedConvention, SchemaValidationFact, ReachabilityFact, CallGraphFact, HotspotFact, TestFunctionsFact, CoverageFact, ClonePairHistoryFact, ColorValuesFact, ReceiverProvenanceFact, ResolvedQuery, LoopQueryFact, FactShapes, CorpusContext, CallResolver } from './types.js';
import type { Format } from '../facts/format.js';
import type { DefinedClassesFact, UnreadStyleSourceFact } from '../facts/styles.js';
import type { QuerySiteFact } from '../facts/sql.js';
import type { SchemaUsageFact } from '../facts/schema.js';
import type { IndexHandle } from '../types.js';
import {
  countOracle,
  measuredFileSymbolDeclarations,
  noOracle,
  measuredDdlOps,
  measuredStyleDeclarations,
  measuredJsxElements,
  measuredFileImports,
  measuredGoPackageBindings,
  measuredQuerySites,
  measuredSchemaUsageCandidates,
} from './oracles.js';
import {
  countGoFileSymbols,
  countGoDynamicSql,
  countFileSymbols,
  countImports,
  countExportForm,
  countExportSymbols,
  countExportedValues,
  countFunctionIndex,
  countStringLiterals,
  countCrossLanguageEntities,
  countCodeBlocks,
  countLuaCodeBlocks,
  countFileImports,
  countJsxElements,
  countBatchFunctions,
  countGoImports,
  countLuaRequires,
  countGoFunctions,
  countLuaFunctions,
  countGoSwitches,
  countTypeDeclarations,
  countGoPackageBindings,
  countSchemaObjects,
  countDdlOps,
  countCssDeclarations,
  countSecretCandidates,
  countSecurityCandidates,
  countDataAccessCalls,
  countLoopQueries,
  countDynamicSql,
  countQuerySites,
  countSchemaUsage,
} from '../languages/syntaxCounts.js';
import { extractFileSymbols } from '../languages/readers/fileSymbols.js';
import { extractFunctionIndex } from '../languages/readers/functionIndex.js';
import { extractQuerySiteCandidates } from '../languages/readers/querySiteCandidates.js';
import { extractReactComponents } from '../languages/readers/reactComponents.js';
import { readTypeScriptFileHeader } from '../languages/typescript/fileHeader.js';
import { typeScriptPackageOf } from '../languages/typescript/modulePackage.js';
import { goPackageOf } from '../languages/go/modulePackage.js';
import { resolveLuaModuleEdges } from '../languages/lua/luaModules.js';
import type { ModuleLinkFact } from '../facts/graph.js';
import { readGoFileHeader } from '../languages/go/fileHeader.js';
import { findSilencedChecks } from '../languages/readers/silencedChecks.js';
import { findTypeEscapes } from '../languages/readers/typeEscapes.js';
import { findLeftovers } from '../languages/readers/leftovers.js';
import { findStubBodies } from '../languages/readers/stubBodies.js';
import { findTestEnvironmentReads } from '../languages/readers/testEnvironment.js';
import { findShortCircuits } from '../languages/readers/shortCircuits.js';
import { findNilErrReturns } from '../languages/go/nilErrReturns.js';
import { DependencyJudge } from './dependencyCheck.js';
import { findPackageImports } from '../languages/readers/packageImports.js';
import { findTampering } from '../languages/readers/harnessTampering.js';
import { deprecatedCallNotes } from './deprecationCheck.js';
import { findImportedCalls } from '../languages/readers/importedCalls.js';
import { findDroppedErrors } from '../languages/readers/droppedErrors.js';
import { fixtureMatches } from './fixtureSpecialCases.js';
import { findSpecialCases } from '../languages/readers/specialCases.js';
import { findConditionalAssertions } from '../languages/readers/conditionalAssertions.js';
import * as path from 'node:path';
import { findMockedSubjects } from '../languages/readers/mockedSubjects.js';
import { asyncFloatingCalls } from './floatingPromises.js';
import { findFloatingCalls } from '../languages/readers/floatingCalls.js';
import { extractCodeBlocks } from '../languages/readers/codeBlocks.js';
import { extractBatchFunctions } from '../languages/readers/batchFunctions.js';
import { extractJsonDocument } from './jsonDocument.js';
import { buildSchemaValidations } from './schemaValidations.js';
import { extractImports } from '../languages/readers/imports.js';
import { extractImportSpecifiers } from '../languages/readers/importSpecifiers.js';
import { extractExportSymbols } from '../languages/readers/exportSymbols.js';
import { extractExportedValueFacts } from './exportedValues.js';
import { extractExportForm } from '../languages/readers/exportForm.js';
import { extractImportForm } from '../languages/readers/importForm.js';
import { extractStringLiterals } from '../languages/readers/stringLiterals.js';
import { extractLuaStringLiterals, extractLuaCodeFacts } from '../languages/lua/duplication.js';
import { extractSecretCandidates } from '../languages/readers/secretCandidates.js';
import { extractSecurityCandidates } from '../languages/readers/securityCandidates.js';
import { extractStylesCss } from '../languages/readers/stylesCss.js';
import { extractStylesSource } from './stylesSource.js';
import { extractStylesMarkup } from './stylesMarkup.js';
import { harvestDefinedClasses } from '../languages/css/definedClasses.js';
import { extractDataAccessCallCandidates } from '../languages/readers/dataAccessCallsCandidates.js';
import { extractLoopQueryRawCandidates } from '../languages/readers/loopQueryCandidates.js';
import { extractGoLoopCalls } from '../languages/go/loopCalls.js';
import { extractTsLoopCalls } from '../languages/readers/tsLoopCalls.js';
import { loopCallQueries } from './loopCallQueries.js';
import { extractDynamicSql } from '../languages/readers/dynamicSql.js';
import { extractSchemaUsageCandidates } from '../languages/readers/schemaUsageCandidates.js';
import { extractSchemaCode } from './schemaCode.js';
import { extractSchemaObjects } from './schemaObjects.js';
import { readTypeScriptEntities } from '../languages/typescript/entities.js';
import { readGoEntities } from '../languages/go/entities.js';
import { getLanguageFromPath } from '../utils/fileDiscovery.js';
import { extractEnvSecretCandidates, countEnvAssignments } from './envCandidates.js';
import { mineConventionsFromFunctionIndex } from './conventionMining.js';
import { isMigrationPath, replayDdlDeclarations } from '../analyzers/universal/schema/migrations.js';
import { stripIdentifier } from '../core/sqlIdentifiers.js';
import { extractFileImports } from '../languages/readers/fileImports.js';
import { extractTypeDeclarations } from '../languages/go/typeDeclarations.js';
import { extractGoDeclarationDocs, countGoDeclarations } from '../languages/go/declarationDocs.js';
import { extractGoFunctions } from '../languages/go/functionSignals.js';
import { readLuaFileSymbols } from '../languages/lua/fileSymbols.js';
import { extractLuaSqlCalls } from '../languages/lua/sqlCalls.js';
import { extractGoSqlWrappers } from '../languages/go/sqlWrappers.js';
import { extractLuaModuleEntities } from '../languages/lua/moduleEntities.js';
import { extractGoSwitches } from '../languages/go/switches.js';
import { extractGoImports } from '../languages/go/imports.js';
import { extractGoPackageBindings } from '../languages/go/packageBindings.js';
import { extractWithinFileProvenance, evidenceToFact } from '../languages/provenance/withinFile.js';
import { extractReceiverActivity } from '../languages/provenance/receiverActivity.js';
import { computeReceiverProvenance } from './receiverProvenance.js';
import { classifyQuerySites, classifySchemaUsage, classifyDataAccessCalls, classifyLoopQueries, type ReceiverResolution } from './receiverConsumers.js';

/** The facts every receiver producer re-folds a handle verdict from. */
type ReceiverInputFacts = Pick<FactShapes, 'within-file-provenance' | 'go-package-bindings' | 'receiver-provenance' | 'receiver-activity'>;

/**
 * The resolution inputs a receiver producer hands its classifier: the
 * within-file extracts, the package's sibling-file bindings (Go), the
 * cross-file provenance and the TypeScript receiver activity, plus the
 * corpus context.
 *
 * @param facts The producer's input facts.
 * @param ctx The corpus context, when the run has one.
 * @returns The classifier's resolution argument.
 */
function receiverResolution(facts: ReceiverInputFacts, ctx: CorpusContext | undefined): ReceiverResolution {
  return {
    withinFacts: facts['within-file-provenance'],
    goPackageFacts: facts['go-package-bindings'],
    provenance: facts['receiver-provenance'],
    activityFacts: facts['receiver-activity'],
    sqlDialect: ctx?.sqlDialect ?? null,
    declaredTypePackages: ctx?.declaredTypePackages,
    ambientInterfaceFields: ctx?.ambientInterfaceFields,
    projectRoot: ctx?.projectRoot,
    tsconfig: ctx?.tsconfigAliases,
    scoped: ctx?.scoped === true,
    verdictCache: ctx?.handleVerdictCache,
  };
}
import { extractErrorBindings, extractConcurrencyPrimitives, extractChannelOperations } from '../languages/go/functionAnalysis.js';
import { computeReachability } from './reachability.js';
import { DEFAULT_VIRTUAL_MODULES } from '../graph/importClassification.js';
import { parseColorToRGB, rgbToLab } from './colorMath.js';

/**
 * Exhaustive over both axes: every file fact kind, then every supplying format.
 * `satisfies` is the single-producer check (a duplicate (kind, format) is a
 * duplicate key; a missing kind or format fails the type).
 */
export type ProducerMap = {
  readonly [K in FileFactKind]: { readonly [F in SupplyingFormats[K]]: FileProcessor<K, F> };
};

/** Corpus producers are exhaustive over {@link CorpusFactKind} the same way. */
export type CorpusProducerMap = {
  readonly [K in CorpusFactKind]: CorpusProcessor<K, readonly FactKind[]>;
};

/**
 * The fact kinds a producer currently serves, derived from the actual keys of
 * both maps — never re-declared. Add a producer to either and this widens with
 * it; `checks.ts` residue #1 stays `never` only while every kind is produced.
 */
export type ProducedFactKind = keyof typeof PRODUCERS | keyof typeof CORPUS_PRODUCERS;

/** Build one (kind, format) file-producer entry from a shared extractor. */
function fileProducer<K extends FileFactKind, F extends SupplyingFormats[K]>(
  kind: K,
  format: F,
  process: (file: ParsedFile) => FactFragment<K>,
  oracle: CompletenessOracle,
): FileProcessor<K, F> {
  return { id: `${kind}.${format}`, produces: kind, format, process, oracle };
}

// The seven per-file extractors, hoisted so each (kind, format) entry reuses the
// one format-agnostic `process` for the formats that share an adapter. Every
// AST-reading extractor narrows `ParsedFile` to `AstFile`: the ProducerMap type
// only ever registers these under adapter-backed formats (a `sql` key exists on
// `ddl-declarations` alone, and `extractSchemaCode` reads `.source`, not the
// AST), so the cast is the one boundary where a text-only file cannot reach an
// AST consumer.
const fileSymbolsProcess = (file: ParsedFile): FactFragment<'file-symbols'> => extractFileSymbols(file as AstFile);
const functionIndexProcess = (file: ParsedFile): FactFragment<'function-index'> => extractFunctionIndex(file as AstFile);
const querySiteCandidatesProcess = (file: ParsedFile): FactFragment<'query-site-candidates'> => extractQuerySiteCandidates(file as AstFile);
const importsProcess = (file: ParsedFile): FactFragment<'imports'> => extractImports(file as AstFile);
const importSpecifiersProcess = (file: ParsedFile): FactFragment<'import-specifiers'> => extractImportSpecifiers(file as AstFile);
const exportSymbolsProcess = (file: ParsedFile): FactFragment<'export-symbols'> => extractExportSymbols(file as AstFile);
const exportedValuesProcess = (file: ParsedFile): FactFragment<'exported-values'> => extractExportedValueFacts(file as AstFile);
const exportFormProcess = (file: ParsedFile): FactFragment<'export-form'> => extractExportForm(file as AstFile);
const importFormProcess = (file: ParsedFile): FactFragment<'import-form'> => extractImportForm(file);
const stringLiteralsProcess = (file: ParsedFile): FactFragment<'string-literals'> => extractStringLiterals(file as AstFile);
const luaStringLiteralsProcess = (file: ParsedFile): FactFragment<'string-literals'> => extractLuaStringLiterals(file as AstFile);
const secretCandidatesProcess = (file: ParsedFile): FactFragment<'secret-candidates'> => extractSecretCandidates(file as AstFile);
const securityCandidatesProcess = (file: ParsedFile): FactFragment<'security-candidates'> => extractSecurityCandidates(file as AstFile);

const ddlProcess = (file: ParsedFile): FactFragment<'ddl-declarations'> => extractSchemaCode(file);
const schemaUsageCandidatesProcess = (file: ParsedFile): FactFragment<'schema-usage-candidates'> =>
  extractSchemaUsageCandidates(file as AstFile);
const schemaObjectsProcess = (file: ParsedFile): FactFragment<'schema-objects'> => extractSchemaObjects(file);
const styleProcess = (file: ParsedFile): FactFragment<'style-declarations'> => [extractStylesCss(file as AstFile)];
const styleSourceProcess = (file: ParsedFile): FactFragment<'style-declarations'> => extractStylesSource(file as AstFile);
const styleMarkupProcess = (file: ParsedFile): FactFragment<'style-declarations'> => extractStylesMarkup(file);
/** Each entity a reader returns, tagged with the package its language's layout
 *  puts its file in. */
const withCluster = (
  read: (file: AstFile) => FactFragment<'cross-language-entities'>,
  packageOf: (file: string) => string,
) => (file: ParsedFile): FactFragment<'cross-language-entities'> => {
  const cluster = packageOf(file.file);
  return read(file as AstFile).map((e) => ({ ...e, metadata: { ...(e.metadata ?? {}), cluster } }));
};
const tsCrossLangProcess = withCluster(
  (f) => readTypeScriptEntities(f.ast, f.file, f.source, getLanguageFromPath(f.file)), typeScriptPackageOf);
const goCrossLangProcess = withCluster((f) => readGoEntities(f.ast, f.file, f.source), goPackageOf);
const tsWireProcess = (file: ParsedFile): FactFragment<'wire-schemas'> =>
  [readTypeScriptWireSchemas((file as AstFile).ast.root, file.file, file.source)];
const goWireProcess = (file: ParsedFile): FactFragment<'wire-schemas'> =>
  [readGoWireSchemas((file as AstFile).ast.root, file.file, file.source)];
const dataAccessCandidatesProcess = (file: ParsedFile): FactFragment<'data-access-calls-candidates'> =>
  extractDataAccessCallCandidates(file as AstFile);
const loopQueryCandidatesProcess = (file: ParsedFile): FactFragment<'loop-query-candidates'> =>
  extractLoopQueryRawCandidates(file as AstFile);
const tsLoopCallsProcess = (file: ParsedFile): FactFragment<'loop-calls'> => extractTsLoopCalls(file as AstFile);
const goLoopCallsProcess = (file: ParsedFile): FactFragment<'loop-calls'> => extractGoLoopCalls(file as AstFile);
const LOOP_CALLS_ORACLE = { status: 'none', reason: 'no independent count says which loop calls repeat per item' } as const;
const dynamicSqlProcess = (file: ParsedFile): FactFragment<'dynamic-sql'> => extractDynamicSql(file as AstFile);
const reactComponentProcess = (file: ParsedFile): FactFragment<'react-component'> => [extractReactComponents(file as AstFile)];
const tsFileHeaderProcess = (file: ParsedFile): FactFragment<'file-header'> => readTypeScriptFileHeader(file as AstFile);
const goFileHeaderProcess = (file: ParsedFile): FactFragment<'file-header'> => readGoFileHeader(file as AstFile);
const silencedChecksProcess = (file: ParsedFile): FactFragment<'silenced-checks'> => {
  const f = file as AstFile;
  return findSilencedChecks(f.ast.root, f.source, f.adapter.name, f.file).map((c) => ({ file: f.file, ...c }));
};
const typeEscapesProcess = (file: ParsedFile): FactFragment<'type-escapes'> => {
  const f = file as AstFile;
  return findTypeEscapes(f.ast.root, f.source, f.adapter.name).map((e) => ({ file: f.file, ...e }));
};
const leftoversProcess = (file: ParsedFile): FactFragment<'leftovers'> => {
  const f = file as AstFile;
  return findLeftovers(f.ast.root, f.source, f.adapter.name).map((l) => ({ file: f.file, ...l }));
};
const stubBodiesProcess = (file: ParsedFile): FactFragment<'stub-bodies'> => {
  const f = file as AstFile;
  return findStubBodies(f.ast.root, f.source, f.adapter.name).map((s) => ({ file: f.file, ...s }));
};
const testEnvironmentProcess = (file: ParsedFile): FactFragment<'test-environment'> => {
  const f = file as AstFile;
  return findTestEnvironmentReads(f.ast.root, f.source, f.adapter.name, f.file).map((r) => ({ file: f.file, ...r }));
};
const shortCircuitsProcess = (file: ParsedFile): FactFragment<'short-circuits'> => {
  const f = file as AstFile;
  return findShortCircuits(f.ast.root, f.source, f.adapter.name).map((c) => ({ file: f.file, ...c }));
};
const floatingCallsProcess = (file: ParsedFile): FactFragment<'floating-calls'> => {
  const f = file as AstFile;
  return findFloatingCalls(f.ast.root, f.source).map((c) => ({ file: f.file, ...c }));
};
const mockedSubjectsProcess = (file: ParsedFile): FactFragment<'mocked-subjects'> => {
  const f = file as AstFile;
  return findMockedSubjects(f.ast.root, f.source, path.resolve(f.file)).map((m) => ({ file: f.file, ...m }));
};
const conditionalAssertionsProcess = (file: ParsedFile): FactFragment<'conditional-assertions'> => {
  const f = file as AstFile;
  return findConditionalAssertions(f.ast.root, f.source).map((c) => ({ file: f.file, ...c }));
};
const specialCasesProcess = (file: ParsedFile): FactFragment<'special-cases'> => {
  const f = file as AstFile;
  return findSpecialCases(f.ast.root, f.source).map((c) => ({ file: f.file, ...c }));
};
const droppedErrorsProcess = (file: ParsedFile): FactFragment<'dropped-errors'> => {
  const f = file as AstFile;
  return findDroppedErrors(f.ast.root, f.source).map((d) => ({ file: f.file, ...d }));
};
const importedCallsProcess = (file: ParsedFile): FactFragment<'imported-calls'> => {
  const f = file as AstFile;
  return findImportedCalls(f.ast.root, f.source, f.adapter.name).map((c) => ({ file: f.file, language: f.adapter.name, ...c }));
};
const harnessTamperingProcess = (file: ParsedFile): FactFragment<'harness-tampering'> => {
  const f = file as AstFile;
  return findTampering(f.ast.root, f.source, f.adapter.name).map((t) => ({ file: f.file, language: f.adapter.name, ...t }));
};
const packageImportsProcess = (file: ParsedFile): FactFragment<'package-imports'> => {
  const f = file as AstFile;
  return findPackageImports(f.ast.root, f.source, f.adapter.name).map((i) => ({ file: f.file, language: f.adapter.name, ...i }));
};
const nilErrReturnsProcess = (file: ParsedFile): FactFragment<'nil-error-returns'> => {
  const f = file as AstFile;
  return findNilErrReturns(f.ast.root, f.source).map((r) => ({ file: f.file, ...r }));
};
const codeBlockProcess = (file: ParsedFile): FactFragment<'code-block'> => extractCodeBlocks(file as AstFile);
const luaCodeBlockProcess = (file: ParsedFile): FactFragment<'code-block'> => extractLuaCodeFacts(file as AstFile);
const jsonDocumentProcess = (file: ParsedFile): FactFragment<'json-document'> => extractJsonDocument(file);
const fileImportsProcess = (file: ParsedFile): FactFragment<'file-imports'> =>
  [extractFileImports((file as AstFile).ast, file.file, file.source, getLanguageFromPath(file.file))];
const typeDeclarationsProcess = (file: ParsedFile): FactFragment<'type-declarations'> => extractTypeDeclarations(file as AstFile);
const goDeclarationDocsProcess = (file: ParsedFile): FactFragment<'declaration-docs'> => extractGoDeclarationDocs(file as AstFile);
const goFunctionsProcess = (file: ParsedFile): FactFragment<'function-signals'> => extractGoFunctions(file as AstFile);
const luaModuleEntitiesProcess = (file: ParsedFile): FactFragment<'cross-language-entities'> => extractLuaModuleEntities(file as AstFile);
const luaFileSymbolsProcess = (file: ParsedFile): FactFragment<'file-symbols'> => readLuaFileSymbols(file as AstFile);
const luaSqlCallsProcess = (file: ParsedFile): FactFragment<'lua-sql-calls'> => extractLuaSqlCalls(file as AstFile);
const goSqlWrappersProcess = (file: ParsedFile): FactFragment<'go-sql-wrappers'> => extractGoSqlWrappers(file as AstFile);
const goSwitchesProcess = (file: ParsedFile): FactFragment<'switches'> => extractGoSwitches(file as AstFile);
const goImportsProcess = (file: ParsedFile): FactFragment<'imports'> => extractGoImports(file as AstFile);
const goPackageBindingsProcess = (file: ParsedFile): FactFragment<'go-package-bindings'> => extractGoPackageBindings(file as AstFile);
const withinFileProvenanceProcess = (file: ParsedFile): FactFragment<'within-file-provenance'> => extractWithinFileProvenance(file as AstFile);
const receiverActivityProcess = (file: ParsedFile): FactFragment<'receiver-activity'> => extractReceiverActivity(file as AstFile);
const errorBindingsProcess = (file: ParsedFile): FactFragment<'error-bindings'> => extractErrorBindings(file as AstFile);
const concurrencyPrimitivesProcess = (file: ParsedFile): FactFragment<'concurrency-primitives'> => extractConcurrencyPrimitives(file as AstFile);
const channelOperationsProcess = (file: ParsedFile): FactFragment<'channel-operations'> => extractChannelOperations(file as AstFile);
const batchFunctionsProcess = (file: ParsedFile): FactFragment<'batch-functions'> => extractBatchFunctions(file as AstFile);

// ── Spec 69 R1 — the `none` residues (every one enumerated in the run, criterion 3) ──
// The R1 correction re-examined every `none` against an *upper-bound* bar, not an
// exact-count bar: an oracle that over-counts is still an oracle, because the
// residual is pinned and a movement in it is the signal (the `batch-functions`
// / `countCssDeclarations` precedent). That converted all 22 of the old
// CLASSIFICATION/GATED `none`s to coarse counted oracles — "no exact counter"
// and "the residual drowns the signal" were judgements, not measurements, and
// the aggregate gate pins `actual` exactly so any producer regression shows
// regardless of residual size. The split is now 80 counted / 15 none.
//   • STYLE_SOURCE / STYLE_MARKUP — the declaration unit is the *expansion* of a
//     union of source mechanisms (Tailwind utility classes, inline-style object
//     pairs, CSS-in-JS templates). Tailwind-utility and shorthand expansion make
//     the emitted declaration count exceed any cheap count of source syntactic
//     features, so no source-feature count upper-bounds it (a class token expands
//     to ≥1 declaration; `margin: 4px` to 4). Any cheap count would *under*-bound
//     and never fire — a dead oracle, not a noisy one. This is a genuine `none`:
//     not "no exact counter" but "no cheap *upper* bound exists".
//   • SINGLE_OBJECT — the producer emits exactly one fragment per file
//     (null-or-value), so there is no partial-extraction failure mode for an
//     oracle to guard: a count of 1 against 1 is the empty oracle.
const STYLE_SOURCE = noOracle(
  'declarations are the expansion of a union of source mechanisms (Tailwind utility classes, inline-style object pairs, CSS-in-JS templates); Tailwind-utility and shorthand expansion make the emitted count exceed any cheap count of source features, so every cheap count under-bounds and would never fire a shortfall',
);
const STYLE_MARKUP = noOracle(
  'declarations are extracted by regex over markup source with no AST and are the expansion of class/style/block mechanisms; Tailwind-utility and shorthand expansion make the emitted count exceed any cheap count of source features, so every cheap count under-bounds and would never fire a shortfall',
);
const SINGLE_OBJECT = noOracle(
  'emits exactly one fragment per file (null-or-value); there is no partial-extraction failure mode to guard, so a count of 1 against 1 is the empty oracle',
);
const SILENCED_CHECKS = noOracle(
  'emits the subset of a file\'s comments and test calls that silence a check without a reason; most files hold none, so the emitted count has no cheap lower bound and any count of comments or calls over-bounds it',
);
const TYPE_ESCAPES = noOracle(
  'emits the subset of a file\'s casts, `any` types, non-null assertions and Go type assertions that escape the type checker; most of each kind are checked, so no node count bounds the emitted count from below',
);
const LEFTOVERS = noOracle(
  'emits the subset of a file\'s comments and calls that are work markers or debug output; most comments and calls are neither, so no node count bounds the emitted count from below',
);
const STUB_BODIES = noOracle(
  'emits the subset of a file\'s functions and catch clauses that are placeholders; nearly all are not, so no node count bounds the emitted count from below',
);
const TEST_ENVIRONMENT = noOracle(
  'emits the subset of a file\'s comparisons, member reads and calls that read a test runner\'s marker; nearly all are not, so no node count bounds the emitted count from below',
);
const SHORT_CIRCUITS = noOracle(
  'emits the subset of terminators followed by statements and of tests that are constant; nearly all are not, so no node count bounds the emitted count from below',
);
const FLOATING_CALLS = noOracle(
  'emits only bare call statements of a local async function or an imported binding; most statements are not, so no node count bounds the emitted count from below',
);
const MOCKED_SUBJECTS = noOracle(
  'emits only mocks whose path resolves to the test file\'s own subject; most mocks are of other modules, so no node count bounds the emitted count from below',
);
const CONDITIONAL_ASSERTIONS = noOracle(
  'emits only assertions under a guard inside a test body; most assertions are not, so no node count bounds the emitted count from below',
);
const SPECIAL_CASES = noOracle(
  'emits only ifs that compare with a non-trivial literal and return one; most ifs are not, so no node count bounds the emitted count from below',
);
const DROPPED_ERRORS = noOracle(
  'emits only catches whose whole body returns a default around I/O; most catches are not, so no node count bounds the emitted count from below',
);
const IMPORTED_CALLS = noOracle(
  'emits only calls whose callee is bound by an import of another module (TS relative imports, Go import paths); most calls are local, so no node count bounds the emitted count from below',
);
const HARNESS_TAMPERING = noOracle(
  'emits the subset of exits and assignments whose target is process.exit, a clock/random/console builtin or an imported binding; most calls and assignments are none, so no node count bounds the emitted count from below',
);
const PACKAGE_IMPORTS = noOracle(
  'emits only literal module specifiers (dynamic `import(x)` / `require(x)` with a non-literal argument emit nothing), so no node count bounds the emitted count from below',
);
const NIL_ERR_RETURNS = noOracle(
  'emits the subset of `if err != nil` blocks that return nil without using the error; nearly all do not, so no node count bounds the emitted count from below',
);
const WITHIN_FILE_PROVENANCE = noOracle(
  'projects several distinct node families (imports, six function-node types, three class-node types, four propagation-rule node shapes) into six heterogeneous lists, and one named function node contributes to three of them at once (wrapper, returning, local-function) — so no cheap node-type count upper-bounds the total unit count without a weighted per-family multiplier, and any unweighted count either under-bounds (a dead oracle) or counts a different unit (total nodes) than the R1 "same unit" rule allows; the fact is an intermediate projection whose completeness is pinned byte-for-byte by the corpus-level parity assertion against resolveCorpusReceivers, which is the stronger guard',
);

/** Every file-fact producer, by fact kind and format. */
export const PRODUCERS = {
  'file-symbols': {
    typescript: fileProducer('file-symbols', 'typescript', fileSymbolsProcess, countOracle(countFileSymbols)),
    tsx: fileProducer('file-symbols', 'tsx', fileSymbolsProcess, countOracle(countFileSymbols)),
    javascript: fileProducer('file-symbols', 'javascript', fileSymbolsProcess, countOracle(countFileSymbols)),
    go: fileProducer('file-symbols', 'go', fileSymbolsProcess, countOracle(countGoFileSymbols, measuredFileSymbolDeclarations)),
    lua: fileProducer('file-symbols', 'lua', luaFileSymbolsProcess, countOracle(countLuaFunctions)),
  },
  'function-index': {
    typescript: fileProducer('function-index', 'typescript', functionIndexProcess, countOracle(countFunctionIndex)),
    tsx: fileProducer('function-index', 'tsx', functionIndexProcess, countOracle(countFunctionIndex)),
    javascript: fileProducer('function-index', 'javascript', functionIndexProcess, countOracle(countFunctionIndex)),
    go: fileProducer('function-index', 'go', functionIndexProcess, countOracle(countFunctionIndex)),
  },
  // Spec 70 Item 4 (step 3) — the un-gated per-file query-site candidates. The
  // `query-sites` corpus producer re-applies the file gate once the
  // `receiver-provenance` fixed point supplies the cross-file seed. Emits one
  // fragment per TS-family file (null-or-value) carrying the located `sites`
  // array, so the oracle counts the site units inside it: `countQuerySites` is
  // the same every-member-call + every-SQL-keyword upper bound the resolved
  // producer used, measured as the summed `sites.length` — not the fragment
  // count (which would be a 1-against-1 empty oracle).
  'query-site-candidates': {
    typescript: fileProducer('query-site-candidates', 'typescript', querySiteCandidatesProcess, countOracle(countQuerySites, measuredQuerySites)),
    tsx: fileProducer('query-site-candidates', 'tsx', querySiteCandidatesProcess, countOracle(countQuerySites, measuredQuerySites)),
    javascript: fileProducer('query-site-candidates', 'javascript', querySiteCandidatesProcess, countOracle(countQuerySites, measuredQuerySites)),
    go: fileProducer('query-site-candidates', 'go', querySiteCandidatesProcess, countOracle(countQuerySites, measuredQuerySites)),
  },
  'imports': {
    typescript: fileProducer('imports', 'typescript', importsProcess, countOracle(countImports)),
    tsx: fileProducer('imports', 'tsx', importsProcess, countOracle(countImports)),
    javascript: fileProducer('imports', 'javascript', importsProcess, countOracle(countImports)),
    go: fileProducer('imports', 'go', goImportsProcess, countOracle(countGoImports)),
  },
  'import-specifiers': {
    typescript: fileProducer('import-specifiers', 'typescript', importSpecifiersProcess, countOracle(countImports)),
    tsx: fileProducer('import-specifiers', 'tsx', importSpecifiersProcess, countOracle(countImports)),
    javascript: fileProducer('import-specifiers', 'javascript', importSpecifiersProcess, countOracle(countImports)),
  },
  'export-symbols': {
    typescript: fileProducer('export-symbols', 'typescript', exportSymbolsProcess, countOracle(countExportSymbols)),
    tsx: fileProducer('export-symbols', 'tsx', exportSymbolsProcess, countOracle(countExportSymbols)),
    javascript: fileProducer('export-symbols', 'javascript', exportSymbolsProcess, countOracle(countExportSymbols)),
  },
  'exported-values': {
    typescript: fileProducer('exported-values', 'typescript', exportedValuesProcess, countOracle(countExportedValues)),
    tsx: fileProducer('exported-values', 'tsx', exportedValuesProcess, countOracle(countExportedValues)),
    javascript: fileProducer('exported-values', 'javascript', exportedValuesProcess, countOracle(countExportedValues)),
  },
  'export-form': {
    typescript: fileProducer('export-form', 'typescript', exportFormProcess, countOracle(countExportForm)),
    tsx: fileProducer('export-form', 'tsx', exportFormProcess, countOracle(countExportForm)),
    javascript: fileProducer('export-form', 'javascript', exportFormProcess, countOracle(countExportForm)),
  },
  'import-form': {
    typescript: fileProducer('import-form', 'typescript', importFormProcess, countOracle(countImports)),
    tsx: fileProducer('import-form', 'tsx', importFormProcess, countOracle(countImports)),
    javascript: fileProducer('import-form', 'javascript', importFormProcess, countOracle(countImports)),
  },
  'string-literals': {
    typescript: fileProducer('string-literals', 'typescript', stringLiteralsProcess, countOracle(countStringLiterals)),
    tsx: fileProducer('string-literals', 'tsx', stringLiteralsProcess, countOracle(countStringLiterals)),
    javascript: fileProducer('string-literals', 'javascript', stringLiteralsProcess, countOracle(countStringLiterals)),
    go: fileProducer('string-literals', 'go', stringLiteralsProcess, countOracle(countStringLiterals)),
    lua: fileProducer('string-literals', 'lua', luaStringLiteralsProcess, countOracle(countStringLiterals)),
  },
  'secret-candidates': {
    typescript: fileProducer('secret-candidates', 'typescript', secretCandidatesProcess, countOracle(countSecretCandidates)),
    tsx: fileProducer('secret-candidates', 'tsx', secretCandidatesProcess, countOracle(countSecretCandidates)),
    javascript: fileProducer('secret-candidates', 'javascript', secretCandidatesProcess, countOracle(countSecretCandidates)),
    go: fileProducer('secret-candidates', 'go', secretCandidatesProcess, countOracle(countSecretCandidates)),
    env: fileProducer('secret-candidates', 'env', extractEnvSecretCandidates, countOracle(countEnvAssignments)),
  },
  'security-candidates': {
    typescript: fileProducer('security-candidates', 'typescript', securityCandidatesProcess, countOracle(countSecurityCandidates)),
    tsx: fileProducer('security-candidates', 'tsx', securityCandidatesProcess, countOracle(countSecurityCandidates)),
    javascript: fileProducer('security-candidates', 'javascript', securityCandidatesProcess, countOracle(countSecurityCandidates)),
    go: fileProducer('security-candidates', 'go', securityCandidatesProcess, countOracle(countSecurityCandidates)),
  },
  // `ddl-declarations` was `schema-code`: DDL declarations parsed from code.
  // `sql` is the text-only supplier — the whole file is DDL (a migration), so
  // the same extractor runs over `.source` (it never reads the AST).
  'ddl-declarations': {
    typescript: fileProducer('ddl-declarations', 'typescript', ddlProcess, countOracle(countDdlOps, measuredDdlOps)),
    tsx: fileProducer('ddl-declarations', 'tsx', ddlProcess, countOracle(countDdlOps, measuredDdlOps)),
    javascript: fileProducer('ddl-declarations', 'javascript', ddlProcess, countOracle(countDdlOps, measuredDdlOps)),
    sql: fileProducer('ddl-declarations', 'sql', ddlProcess, countOracle(countDdlOps, measuredDdlOps)),
    // Go migrations (goose Go migrations, `db.Exec(\`CREATE TABLE …\`)` at
    // startup) carry DDL in raw (backtick) or interpreted string literals —
    // the same literal shapes the TS/JS extraction reads.
    go: fileProducer('ddl-declarations', 'go', ddlProcess, countOracle(countDdlOps, measuredDdlOps)),
  },
  // Spec 70 Item 4 (step 3) — the un-gated per-file schema-usage candidates. The
  // `schema-usage` corpus producer re-applies the file gate and re-admits the
  // provenance-dependent references once the `receiver-provenance` fixed point
  // supplies the cross-file seed. Emits one fragment per TS-family file
  // (null-or-value) carrying the five candidate arrays, so the oracle counts the
  // candidate units inside it: `countSchemaUsage` is the same call+string+
  // template upper bound the resolved producer used, measured as the summed
  // candidate lengths — not the fragment count (which would be a 1-against-1
  // empty oracle).
  'schema-usage-candidates': {
    typescript: fileProducer('schema-usage-candidates', 'typescript', schemaUsageCandidatesProcess, countOracle(countSchemaUsage, measuredSchemaUsageCandidates)),
    tsx: fileProducer('schema-usage-candidates', 'tsx', schemaUsageCandidatesProcess, countOracle(countSchemaUsage, measuredSchemaUsageCandidates)),
    javascript: fileProducer('schema-usage-candidates', 'javascript', schemaUsageCandidatesProcess, countOracle(countSchemaUsage, measuredSchemaUsageCandidates)),
    go: fileProducer('schema-usage-candidates', 'go', schemaUsageCandidatesProcess, countOracle(countSchemaUsage, measuredSchemaUsageCandidates)),
  },
  // `schema-objects` — ORM `const <id> = pgTable('name', …)` bindings, the
  // identifier → SQL-name half of the known-table catalog's alias map. Text-only
  // projection (no AST), like `ddl-declarations`, so it reads `ParsedFile`.
  'schema-objects': {
    typescript: fileProducer('schema-objects', 'typescript', schemaObjectsProcess, countOracle(countSchemaObjects)),
    tsx: fileProducer('schema-objects', 'tsx', schemaObjectsProcess, countOracle(countSchemaObjects)),
    javascript: fileProducer('schema-objects', 'javascript', schemaObjectsProcess, countOracle(countSchemaObjects)),
  },
  // `style-declarations` was `styles-css` (named for the declaration, not the format).
  'style-declarations': {
    css: fileProducer('style-declarations', 'css', styleProcess, countOracle(countCssDeclarations, measuredStyleDeclarations)),
    scss: fileProducer('style-declarations', 'scss', styleProcess, countOracle(countCssDeclarations, measuredStyleDeclarations)),
    typescript: fileProducer('style-declarations', 'typescript', styleSourceProcess, STYLE_SOURCE),
    tsx: fileProducer('style-declarations', 'tsx', styleSourceProcess, STYLE_SOURCE),
    javascript: fileProducer('style-declarations', 'javascript', styleSourceProcess, STYLE_SOURCE),
    markup: fileProducer('style-declarations', 'markup', styleMarkupProcess, STYLE_MARKUP),
  },
  'cross-language-entities': {
    typescript: fileProducer('cross-language-entities', 'typescript', tsCrossLangProcess, countOracle(countCrossLanguageEntities)),
    tsx: fileProducer('cross-language-entities', 'tsx', tsCrossLangProcess, countOracle(countCrossLanguageEntities)),
    javascript: fileProducer('cross-language-entities', 'javascript', tsCrossLangProcess, countOracle(countCrossLanguageEntities)),
    go: fileProducer('cross-language-entities', 'go', goCrossLangProcess, countOracle(countCrossLanguageEntities)),
    // One `module` entity per Lua file (its namespace and require links), read
    // only by circular-dependency / break-cycles; see luaModuleEntities.ts.
    lua: fileProducer('cross-language-entities', 'lua', luaModuleEntitiesProcess, SINGLE_OBJECT),
  },
  // One record per file from each language's wire-schema reader.
  'wire-schemas': {
    typescript: fileProducer('wire-schemas', 'typescript', tsWireProcess, SINGLE_OBJECT),
    tsx: fileProducer('wire-schemas', 'tsx', tsWireProcess, SINGLE_OBJECT),
    javascript: fileProducer('wire-schemas', 'javascript', tsWireProcess, SINGLE_OBJECT),
    go: fileProducer('wire-schemas', 'go', goWireProcess, SINGLE_OBJECT),
  },
  // Spec 70 Item 4 (step 3) — the raw, provenance-free candidate half of the
  // `data-access-calls` collapse. Extracted while the AST lives on the
  // empty-provenance scan; the corpus `data-access-calls` producer re-folds the
  // provenance-dependent half (handle verdict → admission + injection gate, site
  // dialect → SQL parse) once the `receiver-provenance` fixed point supplies the
  // seed. The oracle is the same `call_expression` + `template_string` upper bound
  // the resolved-call producer used: every candidate is a call or a tagged
  // template (a variable-assignment candidate is a `variable_declaration`, the same
  // residual the old producer carried).
  'data-access-calls-candidates': {
    typescript: fileProducer('data-access-calls-candidates', 'typescript', dataAccessCandidatesProcess, countOracle(countDataAccessCalls)),
    tsx: fileProducer('data-access-calls-candidates', 'tsx', dataAccessCandidatesProcess, countOracle(countDataAccessCalls)),
    javascript: fileProducer('data-access-calls-candidates', 'javascript', dataAccessCandidatesProcess, countOracle(countDataAccessCalls)),
    go: fileProducer('data-access-calls-candidates', 'go', dataAccessCandidatesProcess, countOracle(countDataAccessCalls)),
  },
  // Spec 70 Item 4 (step 3) — the raw, provenance-free candidate half of the
  // `loop-queries` collapse. No dedup and no symbol happen here (both depend on
  // the re-folded handle set); the corpus `loop-queries` producer re-folds the
  // strict-handle filter, dedups by loop byte-offset, and assigns the symbol.
  'loop-query-candidates': {
    typescript: fileProducer('loop-query-candidates', 'typescript', loopQueryCandidatesProcess, countOracle(countLoopQueries)),
    tsx: fileProducer('loop-query-candidates', 'tsx', loopQueryCandidatesProcess, countOracle(countLoopQueries)),
    javascript: fileProducer('loop-query-candidates', 'javascript', loopQueryCandidatesProcess, countOracle(countLoopQueries)),
    go: fileProducer('loop-query-candidates', 'go', loopQueryCandidatesProcess, countOracle(countLoopQueries)),
  },
  'loop-calls': {
    typescript: fileProducer('loop-calls', 'typescript', tsLoopCallsProcess, LOOP_CALLS_ORACLE),
    tsx: fileProducer('loop-calls', 'tsx', tsLoopCallsProcess, LOOP_CALLS_ORACLE),
    javascript: fileProducer('loop-calls', 'javascript', tsLoopCallsProcess, LOOP_CALLS_ORACLE),
    go: fileProducer('loop-calls', 'go', goLoopCallsProcess, LOOP_CALLS_ORACLE),
  },
  'dynamic-sql': {
    typescript: fileProducer('dynamic-sql', 'typescript', dynamicSqlProcess, countOracle(countDynamicSql)),
    tsx: fileProducer('dynamic-sql', 'tsx', dynamicSqlProcess, countOracle(countDynamicSql)),
    javascript: fileProducer('dynamic-sql', 'javascript', dynamicSqlProcess, countOracle(countDynamicSql)),
    go: fileProducer('dynamic-sql', 'go', dynamicSqlProcess, countOracle(countGoDynamicSql)),
  },
  'react-component': {
    typescript: fileProducer('react-component', 'typescript', reactComponentProcess, countOracle(countJsxElements, measuredJsxElements)),
    tsx: fileProducer('react-component', 'tsx', reactComponentProcess, countOracle(countJsxElements, measuredJsxElements)),
    javascript: fileProducer('react-component', 'javascript', reactComponentProcess, countOracle(countJsxElements, measuredJsxElements)),
  },
  'file-header': {
    typescript: fileProducer('file-header', 'typescript', tsFileHeaderProcess, SINGLE_OBJECT),
    tsx: fileProducer('file-header', 'tsx', tsFileHeaderProcess, SINGLE_OBJECT),
    javascript: fileProducer('file-header', 'javascript', tsFileHeaderProcess, SINGLE_OBJECT),
    go: fileProducer('file-header', 'go', goFileHeaderProcess, SINGLE_OBJECT),
  },
  'silenced-checks': {
    typescript: fileProducer('silenced-checks', 'typescript', silencedChecksProcess, SILENCED_CHECKS),
    tsx: fileProducer('silenced-checks', 'tsx', silencedChecksProcess, SILENCED_CHECKS),
    javascript: fileProducer('silenced-checks', 'javascript', silencedChecksProcess, SILENCED_CHECKS),
    go: fileProducer('silenced-checks', 'go', silencedChecksProcess, SILENCED_CHECKS),
  },
  'type-escapes': {
    typescript: fileProducer('type-escapes', 'typescript', typeEscapesProcess, TYPE_ESCAPES),
    tsx: fileProducer('type-escapes', 'tsx', typeEscapesProcess, TYPE_ESCAPES),
    javascript: fileProducer('type-escapes', 'javascript', typeEscapesProcess, TYPE_ESCAPES),
    go: fileProducer('type-escapes', 'go', typeEscapesProcess, TYPE_ESCAPES),
  },
  leftovers: {
    typescript: fileProducer('leftovers', 'typescript', leftoversProcess, LEFTOVERS),
    tsx: fileProducer('leftovers', 'tsx', leftoversProcess, LEFTOVERS),
    javascript: fileProducer('leftovers', 'javascript', leftoversProcess, LEFTOVERS),
    go: fileProducer('leftovers', 'go', leftoversProcess, LEFTOVERS),
  },
  'stub-bodies': {
    typescript: fileProducer('stub-bodies', 'typescript', stubBodiesProcess, STUB_BODIES),
    tsx: fileProducer('stub-bodies', 'tsx', stubBodiesProcess, STUB_BODIES),
    javascript: fileProducer('stub-bodies', 'javascript', stubBodiesProcess, STUB_BODIES),
    go: fileProducer('stub-bodies', 'go', stubBodiesProcess, STUB_BODIES),
  },
  'test-environment': {
    typescript: fileProducer('test-environment', 'typescript', testEnvironmentProcess, TEST_ENVIRONMENT),
    tsx: fileProducer('test-environment', 'tsx', testEnvironmentProcess, TEST_ENVIRONMENT),
    javascript: fileProducer('test-environment', 'javascript', testEnvironmentProcess, TEST_ENVIRONMENT),
    go: fileProducer('test-environment', 'go', testEnvironmentProcess, TEST_ENVIRONMENT),
  },
  'short-circuits': {
    typescript: fileProducer('short-circuits', 'typescript', shortCircuitsProcess, SHORT_CIRCUITS),
    tsx: fileProducer('short-circuits', 'tsx', shortCircuitsProcess, SHORT_CIRCUITS),
    javascript: fileProducer('short-circuits', 'javascript', shortCircuitsProcess, SHORT_CIRCUITS),
    go: fileProducer('short-circuits', 'go', shortCircuitsProcess, SHORT_CIRCUITS),
  },
  'code-block': {
    typescript: fileProducer('code-block', 'typescript', codeBlockProcess, countOracle(countCodeBlocks)),
    tsx: fileProducer('code-block', 'tsx', codeBlockProcess, countOracle(countCodeBlocks)),
    javascript: fileProducer('code-block', 'javascript', codeBlockProcess, countOracle(countCodeBlocks)),
    go: fileProducer('code-block', 'go', codeBlockProcess, countOracle(countCodeBlocks)),
    // Read only by the Lua arm of `dry/duplicate`; the structural/expression rules
    // and the clone-pair seed do not declare `lua` and skip these.
    lua: fileProducer('code-block', 'lua', luaCodeBlockProcess, countOracle(countLuaCodeBlocks)),
  },
  // `json-document` was the Amendment-1 "json is a format" producer: a `.json`
  // file's parsed value, read for the `schema-validations` corpus reduction.
  // It reads `.source` only (the JsonAdapter has no code constructs), so it
  // takes `ParsedFile`, not `AstFile` — like the text-only `sql` DDL producer.
  'json-document': {
    json: fileProducer('json-document', 'json', jsonDocumentProcess, SINGLE_OBJECT),
  },
  'file-imports': {
    typescript: fileProducer('file-imports', 'typescript', fileImportsProcess, countOracle(countFileImports, measuredFileImports)),
    tsx: fileProducer('file-imports', 'tsx', fileImportsProcess, countOracle(countFileImports, measuredFileImports)),
    javascript: fileProducer('file-imports', 'javascript', fileImportsProcess, countOracle(countFileImports, measuredFileImports)),
    go: fileProducer('file-imports', 'go', fileImportsProcess, countOracle(countFileImports, measuredFileImports)),
    lua: fileProducer('file-imports', 'lua', fileImportsProcess, countOracle(countLuaRequires, measuredFileImports)),
  },
  // §9 — Go named struct/interface declarations, served only for the `go`
  // format (the Go grammar is the only supplier). `struct-size` and the Go arm
  // of `interface-size` read it.
  'type-declarations': {
    go: fileProducer('type-declarations', 'go', typeDeclarationsProcess, countOracle(countTypeDeclarations)),
  },
  'declaration-docs': {
    go: fileProducer('declaration-docs', 'go', goDeclarationDocsProcess, countOracle((f) => countGoDeclarations(f as AstFile))),
  },
  // §9 — Go function metrics + switch case counts, served only for the `go`
  // format. `function-size` + `liskov-substitution` read `function-signals`;
  // `switch-size` reads `switches`.
  'function-signals': {
    go: fileProducer('function-signals', 'go', goFunctionsProcess, countOracle(countGoFunctions)),
  },
  // The Lua function readings: `solid/method-complexity` and `function-length`
  // read them alongside `file-symbols`.
  // A Lua query call is kept only when its SQL argument reads as SQL; no
  // independent count states which `:query` calls carry SQL.
  'lua-sql-calls': {
    lua: fileProducer('lua-sql-calls', 'lua', luaSqlCallsProcess, noOracle('a :query/:execute call is kept only when its argument reads as SQL, which no independent count states')),
  },
  // A Go wrapper is kept only when its parameter is a database call's SQL
  // argument, and a wrapper call only when an argument reads as built SQL.
  'go-sql-wrappers': {
    go: fileProducer('go-sql-wrappers', 'go', goSqlWrappersProcess, noOracle('a call is kept only when an argument reads as built SQL, which no independent count states')),
  },
  'switches': {
    go: fileProducer('switches', 'go', goSwitchesProcess, countOracle(countGoSwitches)),
  },
  // §9 — the three function-level Go producers (error-binding positions,
  // goroutine-synchronization signal, channel-operation counts). `error-handling`
  // reads `error-bindings`; `concurrency` reads `concurrency-primitives`;
  // `channel-deadlock` reads `channel-operations`.
  'floating-calls': {
    typescript: fileProducer('floating-calls', 'typescript', floatingCallsProcess, FLOATING_CALLS),
    tsx: fileProducer('floating-calls', 'tsx', floatingCallsProcess, FLOATING_CALLS),
    javascript: fileProducer('floating-calls', 'javascript', floatingCallsProcess, FLOATING_CALLS),
  },
  'mocked-subjects': {
    typescript: fileProducer('mocked-subjects', 'typescript', mockedSubjectsProcess, MOCKED_SUBJECTS),
    tsx: fileProducer('mocked-subjects', 'tsx', mockedSubjectsProcess, MOCKED_SUBJECTS),
    javascript: fileProducer('mocked-subjects', 'javascript', mockedSubjectsProcess, MOCKED_SUBJECTS),
  },
  'conditional-assertions': {
    typescript: fileProducer('conditional-assertions', 'typescript', conditionalAssertionsProcess, CONDITIONAL_ASSERTIONS),
    tsx: fileProducer('conditional-assertions', 'tsx', conditionalAssertionsProcess, CONDITIONAL_ASSERTIONS),
    javascript: fileProducer('conditional-assertions', 'javascript', conditionalAssertionsProcess, CONDITIONAL_ASSERTIONS),
  },
  'special-cases': {
    typescript: fileProducer('special-cases', 'typescript', specialCasesProcess, SPECIAL_CASES),
    tsx: fileProducer('special-cases', 'tsx', specialCasesProcess, SPECIAL_CASES),
    javascript: fileProducer('special-cases', 'javascript', specialCasesProcess, SPECIAL_CASES),
    go: fileProducer('special-cases', 'go', specialCasesProcess, SPECIAL_CASES),
  },
  'dropped-errors': {
    typescript: fileProducer('dropped-errors', 'typescript', droppedErrorsProcess, DROPPED_ERRORS),
    tsx: fileProducer('dropped-errors', 'tsx', droppedErrorsProcess, DROPPED_ERRORS),
    javascript: fileProducer('dropped-errors', 'javascript', droppedErrorsProcess, DROPPED_ERRORS),
  },
  'imported-calls': {
    typescript: fileProducer('imported-calls', 'typescript', importedCallsProcess, IMPORTED_CALLS),
    tsx: fileProducer('imported-calls', 'tsx', importedCallsProcess, IMPORTED_CALLS),
    javascript: fileProducer('imported-calls', 'javascript', importedCallsProcess, IMPORTED_CALLS),
    go: fileProducer('imported-calls', 'go', importedCallsProcess, IMPORTED_CALLS),
  },
  'harness-tampering': {
    typescript: fileProducer('harness-tampering', 'typescript', harnessTamperingProcess, HARNESS_TAMPERING),
    tsx: fileProducer('harness-tampering', 'tsx', harnessTamperingProcess, HARNESS_TAMPERING),
    javascript: fileProducer('harness-tampering', 'javascript', harnessTamperingProcess, HARNESS_TAMPERING),
    go: fileProducer('harness-tampering', 'go', harnessTamperingProcess, HARNESS_TAMPERING),
  },
  'package-imports': {
    typescript: fileProducer('package-imports', 'typescript', packageImportsProcess, PACKAGE_IMPORTS),
    tsx: fileProducer('package-imports', 'tsx', packageImportsProcess, PACKAGE_IMPORTS),
    javascript: fileProducer('package-imports', 'javascript', packageImportsProcess, PACKAGE_IMPORTS),
    go: fileProducer('package-imports', 'go', packageImportsProcess, PACKAGE_IMPORTS),
  },
  'nil-error-returns': {
    go: fileProducer('nil-error-returns', 'go', nilErrReturnsProcess, NIL_ERR_RETURNS),
  },
  'error-bindings': {
    go: fileProducer('error-bindings', 'go', errorBindingsProcess, countOracle(countGoFunctions)),
  },
  'concurrency-primitives': {
    go: fileProducer('concurrency-primitives', 'go', concurrencyPrimitivesProcess, countOracle(countGoFunctions)),
  },
  'channel-operations': {
    go: fileProducer('channel-operations', 'go', channelOperationsProcess, countOracle(countGoFunctions)),
  },
  // Spec 70 Item 4 (2a) — the per-file Go package-scope symbol table. The
  // cross-file receiver-provenance fixed point groups these by directory and
  // merges first-wins. The oracle is the *pre-dedup* binding-declaration count
  // (top-level function/method/type/var declarations with a name) — the same
  // number `buildGoFileBindings` emits before its first-wins dedup, which is a
  // no-op within a single valid Go file, so it bounds the deduped
  // `bindings.length` exactly.
  'go-package-bindings': {
    go: fileProducer('go-package-bindings', 'go', goPackageBindingsProcess, countOracle(countGoPackageBindings, measuredGoPackageBindings)),
  },
  // Spec 70 Item 4 (2a) — the per-file within-file-provenance projection. The
  // extract half of the TS/Go split; the corpus `receiver-provenance` fixed
  // point rehydrates it with no AST. Completeness is pinned by the parity
  // assertion (classify(extract) ≡ compute), not by a per-file node count, so
  // the oracle is a `none` (see WITHIN_FILE_PROVENANCE).
  'within-file-provenance': {
    typescript: fileProducer('within-file-provenance', 'typescript', withinFileProvenanceProcess, WITHIN_FILE_PROVENANCE),
    tsx: fileProducer('within-file-provenance', 'tsx', withinFileProvenanceProcess, WITHIN_FILE_PROVENANCE),
    javascript: fileProducer('within-file-provenance', 'javascript', withinFileProvenanceProcess, WITHIN_FILE_PROVENANCE),
    go: fileProducer('within-file-provenance', 'go', withinFileProvenanceProcess, WITHIN_FILE_PROVENANCE),
  },
  // Spec 70 Item 4 (step 3) — the per-file receiver-resolution inputs (bindings +
  // R3 sites + DB activity) the corpus-side `dbProvenanced` re-derivation reads.
  // Emits exactly one fragment per TS-family file (null-or-value), so the oracle
  // is the single-object one; completeness is pinned by the corpus parity assertion
  // against `buildProvenanceContext`, not by a per-file count.
  'receiver-activity': {
    typescript: fileProducer('receiver-activity', 'typescript', receiverActivityProcess, SINGLE_OBJECT),
    tsx: fileProducer('receiver-activity', 'tsx', receiverActivityProcess, SINGLE_OBJECT),
    javascript: fileProducer('receiver-activity', 'javascript', receiverActivityProcess, SINGLE_OBJECT),
  },
  // `batch-functions` — the functions whose full span contains `.batch(` (a
  // Cloudflare D1 / SQLite transaction-batching commit). `multi-table-write`
  // reads it to skip the transaction-boundary flag for batched commits; the
  // producer re-homes the legacy `enclosingFunctionBatches` re-parse.
  'batch-functions': {
    typescript: fileProducer('batch-functions', 'typescript', batchFunctionsProcess, countOracle(countBatchFunctions)),
    tsx: fileProducer('batch-functions', 'tsx', batchFunctionsProcess, countOracle(countBatchFunctions)),
    javascript: fileProducer('batch-functions', 'javascript', batchFunctionsProcess, countOracle(countBatchFunctions)),
    go: fileProducer('batch-functions', 'go', batchFunctionsProcess, countOracle(countBatchFunctions)),
  },
} satisfies ProducerMap;

// ── Corpus producers producing derived facts (no format) ─────────────────────
// `resolution` and `migration-history` reduce the `ddl-declarations` fact
// through the ONE shared `replayDdlDeclarations` — so the known-table set and
// the drop provenance can never disagree about which table a migration dropped.
// `needs` forms the DAG edges ddl-declarations → {resolution,
// migration-history}. Corpus producers are a separate map because the
// (kind, format) key cannot express a derived fact.

/** Every corpus-fact producer, by fact kind. */
export const CORPUS_PRODUCERS = {
  // The project's own module import paths, read from its manifests (go.mod)
  // for the files that import anything, so a rule telling the project's own
  // packages from the standard library reads data instead of the disk.
  'module-paths': {
    id: 'module-paths',
    produces: 'module-paths',
    needs: ['imports'],
    process(facts, ctx): string[] {
      // Each language names the modules its importing files belong to.
      const filesBySupport = new Map<LanguageSupport, Set<string>>();
      for (const i of facts['imports']) {
        const support = supportForFile(i.file);
        const files = filesBySupport.get(support) ?? new Set<string>();
        files.add(i.file);
        filesBySupport.set(support, files);
      }
      return [...filesBySupport].flatMap(([support, files]) => support.modulePaths(ctx?.projectRoot ?? '', files));
    },
  } satisfies CorpusProcessor<'module-paths', readonly ['imports']>,
  // Imports of packages no manifest declares: the manifests (package.json,
  // go.mod) are read here, so the rule judges data and touches no disk.
  'undeclared-packages': {
    id: 'undeclared-packages',
    produces: 'undeclared-packages',
    needs: ['package-imports'],
    process(facts, ctx): UndeclaredPackageFact[] {
      const root = ctx?.projectRoot ?? '';
      const judge = new DependencyJudge();
      const out: UndeclaredPackageFact[] = [];
      for (const imp of facts['package-imports']) {
        const hit = judge.undeclared(path.resolve(root, imp.file), imp, root);
        if (hit) out.push({ file: imp.file, line: imp.line, column: imp.column, ...hit });
      }
      return out;
    },
  } satisfies CorpusProcessor<'undeclared-packages', readonly ['package-imports']>,
  // Declared CLI entries (package.json `bin`), read here so harness-tampering
  // judges data: a process exit in a CLI's own entry file is its job.
  'cli-entries': {
    id: 'cli-entries',
    produces: 'cli-entries',
    needs: ['harness-tampering'],
    process(facts, ctx): string[] {
      const exits = facts['harness-tampering'].filter((t) => t.kind === 'process-exit' && !t.entryFile);
      return declaredCliEntries(new Set(exits.map((t) => t.file)), ctx?.projectRoot ?? '');
    },
  } satisfies CorpusProcessor<'cli-entries', readonly ['harness-tampering']>,
  // Deprecation notes, read from each call's declaring module here so the
  // deprecated-call rule judges data.
  'deprecated-calls': {
    id: 'deprecated-calls',
    produces: 'deprecated-calls',
    needs: ['imported-calls'],
    process(facts, ctx): DeprecatedCallFact[] {
      return deprecatedCallNotes(facts['imported-calls'], ctx?.projectRoot ?? '');
    },
  } satisfies CorpusProcessor<'deprecated-calls', readonly ['imported-calls']>,
  // A special case's same-stem files, read here so fixture-special-case judges data.
  'fixture-matches': {
    id: 'fixture-matches',
    produces: 'fixture-matches',
    needs: ['special-cases'],
    process(facts, ctx): FixtureMatchFact[] {
      return fixtureMatches(facts['special-cases'], ctx?.projectRoot ?? '');
    },
  } satisfies CorpusProcessor<'fixture-matches', readonly ['special-cases']>,
  // Which floating calls return a promise, read from each callee's declaring
  // module here so floating-promise judges data.
  'async-floating-calls': {
    id: 'async-floating-calls',
    produces: 'async-floating-calls',
    needs: ['floating-calls'],
    process(facts, ctx): FloatingCallFact[] {
      return asyncFloatingCalls(facts['floating-calls'], ctx?.projectRoot ?? process.cwd());
    },
  } satisfies CorpusProcessor<'async-floating-calls', readonly ['floating-calls']>,
  // Dynamic SQL settled by an imported validator. A module outside a scoped run
  // is read and parsed here, so the dynamic-sql rule judges data.
  'ts-guard-settled-sql': {
    id: 'ts-guard-settled-sql',
    produces: 'ts-guard-settled-sql',
    needs: ['dynamic-sql', 'export-symbols'],
    process(facts, ctx): Array<{ file: string; line: number; column: number }> {
      const surface = tsGuardSurface(facts['export-symbols'], ctx?.projectRoot ?? '', ctx?.scoped);
      return facts['dynamic-sql']
        .filter((c) => surface.settles(c.file, c.siblingConstants ?? []))
        .map((c) => ({ file: c.file, line: c.line, column: c.column }));
    },
  } satisfies CorpusProcessor<'ts-guard-settled-sql', readonly ['dynamic-sql', 'export-symbols']>,
  // Module → module links each language resolves from its own load forms;
  // today Lua's `require` and addon-namespace uses (luaModules.ts).
  'module-links': {
    id: 'module-links',
    produces: 'module-links',
    needs: ['cross-language-entities'],
    process(facts, ctx): ModuleLinkFact[] {
      const modules = facts['cross-language-entities'].flatMap((e) => {
        const links = e.metadata?.luaModule;
        return links ? [{ file: e.file, ...links }] : [];
      });
      return resolveLuaModuleEdges(modules, ctx?.projectRoot ?? '');
    },
  } satisfies CorpusProcessor<'module-links', readonly ['cross-language-entities']>,
  'resolution': {
    id: 'resolution',
    produces: 'resolution',
    needs: ['ddl-declarations', 'schema-objects', 'file-symbols'],
    // schema-objects are TypeScript ORM schema declarations (pgTable,
    // defineTable, ...): TypeScript's half. Go's tables come from SQL DDL.
    languageInputs: { typescript: ['schema-objects'], go: [] },
    process(facts, ctx?): ResolutionFact {
      // The known-table set is the *net* set after replaying DDL across files
      // in migration order — a table dropped in a later migration is a stale
      // reference, not a known table. `replayDdlDeclarations` returns that net
      // set with each table's last-CREATE source file, its columns, and its four
      // per-column constraint maps (UNIQUE, PRIMARY KEY, NOT NULL, foreign key)
      // recorded *separately* so PK and natural UNIQUE stay distinguishable.
      const { netTables } = replayDdlDeclarations(
        facts['ddl-declarations'].map((d) => ({
          filePath: d.file,
          ops: d.ops,
          tableColumns: d.tableColumns,
          uniqueColumns: d.uniqueColumns,
          primaryKeyColumns: d.primaryKeyColumns,
          notNullColumns: d.notNullColumns,
          foreignKeys: d.foreignKeys,
        })),
      );
      const tables: ResolutionTable[] = netTables.map((t) => {
        const pk = new Set(t.primaryKeyColumns.map((c) => c.toLowerCase()));
        const uniq = new Set(t.uniqueColumns.map((c) => c.toLowerCase()));
        const nn = new Set(t.notNullColumns.map((c) => c.toLowerCase()));
        const fk = new Map<string, { table: string; column: string }>();
        for (const ref of t.foreignKeys) {
          if (!fk.has(ref.column.toLowerCase())) fk.set(ref.column.toLowerCase(), { table: ref.refTable, column: ref.refColumn });
        }
        const columns = t.columns.map((c) => ({
          name: c,
          primaryKey: pk.has(c.toLowerCase()),
          unique: uniq.has(c.toLowerCase()),
          notNull: nn.has(c.toLowerCase()),
          foreignKey: fk.get(c.toLowerCase()) ?? null,
        }));
        return { name: t.name, source: t.source, columns };
      });
      // §5 parity: merge the config-declared external tables the legacy schema
      // reducer added to the known-table set (`knownTables` + `schemas`). Without
      // them a config-only schema is a 0-table catalog and `unknown-table`'s
      // fail-open guard silently never fires — exactly the sql-cte regression.
      // Config-declared tables carry no column metadata, so no constraints.
      for (const t of ctx?.externalTables ?? []) {
        tables.push({
          name: t.name,
          source: t.source,
          columns: t.columns.map((c) => ({ name: c, primaryKey: false, unique: false, notNull: false, foreignKey: null })),
        });
      }
      // The ORM schema-object alias map: `.from(sampleOwnership)` names the JS
      // identifier, not the SQL table. Resolve it through the pgTable/mysqlTable/
      // sqliteTable bindings so a query referencing a schema object reaches the
      // catalog entry (and Tier-3 tenancy) the identifier declares. The `.unique()`
      // and `.primaryKey()` markers are merged into the matching table's columns
      // as *separate* `unique` / `primaryKey` flags (both JS and SQL spelling), so
      // the natural-UNIQUE quiet set and the PK surface never collapse into one.
      const aliases: Record<string, string> = {};
      for (const obj of facts['schema-objects']) {
        if (!(obj.identifier in aliases)) aliases[obj.identifier] = obj.table;
        const entry = tables.find((t) => t.name === obj.table);
        if (!entry) continue;
        const merged = [...entry.columns];
        for (const name of obj.uniqueColumns) {
          const key = name.toLowerCase();
          const existing = merged.find((c) => c.name.toLowerCase() === key);
          if (existing) existing.unique = true;
          else merged.push({ name, primaryKey: false, unique: true, notNull: false, foreignKey: null });
        }
        for (const name of obj.primaryKeyColumns) {
          const key = name.toLowerCase();
          const existing = merged.find((c) => c.name.toLowerCase() === key);
          if (existing) existing.primaryKey = true;
          else merged.push({ name, primaryKey: true, unique: false, notNull: false, foreignKey: null });
        }
        entry.columns = merged;
      }
      // Class/interface declarations → what they extend/implements, resolved in
      // repo (Spec 69 R3 criterion 7c). `open-closed` reads these instead of
      // walking the `file-symbols` classes itself.
      const classes: ResolutionClass[] = [];
      const interfaces: ResolutionInterface[] = [];
      for (const sym of facts['file-symbols']) {
        if (sym.kind === 'class') {
          classes.push({
            name: sym.name,
            file: sym.file,
            extends: sym.extends ?? null,
            implements: [...(sym.implements ?? [])],
          });
        } else if (sym.kind === 'interface') {
          interfaces.push({ name: sym.name, file: sym.file, extends: [...(sym.extends ?? [])] });
        }
      }
      // A schema is in the catalog's scope (its unknown references are judged)
      // only when a migration creates a table in it: migrations evolve the
      // schema's whole table set, so the repo owns it. Tables a script creates
      // (a warehouse setup or load script) are known, but the script may create
      // only some of the schema's tables, the rest loaded from outside the repo,
      // so the schema's other references are not judged. A `CREATE SCHEMA` in a
      // setup script is no such evidence: it creates the container, not its
      // table set.
      const schemas = new Set<string>();
      for (const d of facts['ddl-declarations']) {
        if (!isMigrationPath(d.file)) continue;
        for (const op of d.ops) if (op.op === 'CREATE' && op.schema) schemas.add(stripIdentifier(op.schema).toLowerCase());
      }
      const routineReads = new Set<string>();
      const routineWrites = new Set<string>();
      for (const d of facts['ddl-declarations']) {
        for (const t of d.routineReads ?? []) routineReads.add(t);
        for (const t of d.routineWrites ?? []) routineWrites.add(t);
      }
      return {
        tables, aliases, classes, interfaces, schemas: [...schemas].sort(),
        routineReads: [...routineReads].sort(), routineWrites: [...routineWrites].sort(),
      };
    },
  } satisfies CorpusProcessor<'resolution', readonly ['ddl-declarations', 'schema-objects', 'file-symbols']>,
  // `migration-history` reduces the DDL declarations into the cross-file drop
  // provenance (dropped-table → dropping migration + what it created). `needs`
  // forms the DAG edge ddl-declarations → migration-history, parallel to
  // resolution. The provenance is the same `replayDdlDeclarations` pass the
  // legacy schema reducer ran, so `stale-table-reference` parity holds by
  // construction — the phase rule reads the same map the reducer did.
  'migration-history': {
    id: 'migration-history',
    produces: 'migration-history',
    needs: ['ddl-declarations'],
    process(facts): MigrationHistory {
      const { dropProvenance } = replayDdlDeclarations(
        facts['ddl-declarations'].map((d) => ({
          filePath: d.file,
          ops: d.ops,
          tableColumns: d.tableColumns,
        })),
      );
      const dropped: Record<string, { migrationFile: string; createdInSameMigration: readonly string[] }> = {};
      for (const [table, entry] of dropProvenance) {
        dropped[table] = {
          migrationFile: entry.migrationFile,
          createdInSameMigration: entry.createdInSameMigration,
        };
      }
      return { dropped };
    },
  } satisfies CorpusProcessor<'migration-history', readonly ['ddl-declarations']>,
  // `mined-conventions` reduces the function index into the mined-convention
  // set the three function-index-servable convention rules read. `needs` forms
  // the DAG edge function-index → mined-conventions.
  'mined-conventions': {
    id: 'mined-conventions',
    produces: 'mined-conventions',
    needs: ['function-index', 'export-form', 'import-form'],
    // export-form / import-form are ECMAScript module syntax: TypeScript's half.
    languageInputs: { typescript: ['export-form', 'import-form'], go: [] },
    process(facts, ctx): MinedConvention[] {
      return mineConventionsFromFunctionIndex(
        facts['function-index'], facts['export-form'], facts['import-form'], ctx?.conventionMining,
      );
    },
  } satisfies CorpusProcessor<'mined-conventions', readonly ['function-index', 'export-form', 'import-form']>,
  // `schema-validations` reduces the `json-document` fact through the legacy
  // `analyzeJsonSchemas` free function. `needs` forms the DAG edge
  // json-document → schema-validations.
  'schema-validations': {
    id: 'schema-validations',
    produces: 'schema-validations',
    needs: ['json-document'],
    process(facts): SchemaValidationFact[] {
      return buildSchemaValidations(facts['json-document']);
    },
  } satisfies CorpusProcessor<'schema-validations', readonly ['json-document']>,
  // `color-values` reduces the `style-declarations` fact into the CIELAB-converted
  // color set the `styles/value-drift` rule reads (Spec 69 R4). The conversion —
  // raw string → sRGB → Lab — was the one computation R4 found still living in a
  // rule body; it moves here so the rule's clustering and flagging read
  // pre-computed Lab triples and never re-parse a color. `needs` forms the DAG
  // edge style-declarations → color-values.
  'color-values': {
    id: 'color-values',
    produces: 'color-values',
    needs: ['style-declarations'],
    process(facts): ColorValuesFact[] {
      const out: ColorValuesFact[] = [];
      for (const f of facts['style-declarations']) {
        for (const d of f.declarations) {
          const rgb = parseColorToRGB(d.rawValue);
          if (!rgb) continue;
          out.push({
            property: d.property,
            filePath: d.filePath,
            line: d.line,
            rawValue: d.rawValue,
            normalizedValue: d.normalizedValue ? JSON.stringify(d.normalizedValue) : null,
            rgb,
            lab: rgbToLab(rgb),
          });
        }
      }
      return out;
    },
  } satisfies CorpusProcessor<'color-values', readonly ['style-declarations']>,
  // `reachability` reduces the `file-imports` fact into the reverse import
  // adjacency + package entry-point set (§8). It is the one corpus processor
  // that reads the `CorpusContext` — the discovery list, virtual-module list,
  // tsconfig aliases and package.json entry points are corpus-level inputs the
  // per-file fact cannot carry. Defaults mirror the legacy reducer's fallback
  // (corpus = the file-imports set, no aliases, DEFAULT_VIRTUAL_MODULES, no
  // package entries) so the slice tests stay self-contained.
  'reachability': {
    id: 'reachability',
    produces: 'reachability',
    needs: ['file-imports'],
    process(facts, ctx): ReachabilityFact {
      const fileImports = facts['file-imports'];
      const reach = computeReachability(fileImports, {
        corpusFiles: new Set(ctx?.corpusFiles ?? fileImports.map((f) => f.file)),
        virtualModules: ctx?.virtualModules ?? DEFAULT_VIRTUAL_MODULES,
        tsconfigAliases: ctx?.tsconfigAliases,
        packageEntryPoints: new Set(ctx?.packageEntryPoints ?? []),
        projectRoot: ctx?.projectRoot ?? '',
      });
      // The scope signal is the run's own declaration (`PhaseInfra.scoped`), not an
      // inference from `fileImports.length < corpusFiles.size`: `corpusFiles` is the
      // unfiltered discovery list (it keeps files the audit never analyses), so that
      // ratio is unequal on whole-repository runs too and would disable the rule there.
      return { ...reach, scoped: ctx?.scoped === true };
    },
  } satisfies CorpusProcessor<'reachability', readonly ['file-imports']>,
  // `call-graph` (§2.2) — the function catalog + call edges the cross-domain
  // rules read (validator reach, depth-1 callee expansion, uncovered risk),
  // built from this run's own `function-index` fact so the rules judge the run
  // they are in. (It was read from the code index, which `code-audit audit`
  // never fills, so the graph was always empty there.)
  'call-graph': {
    id: 'call-graph',
    produces: 'call-graph',
    needs: ['function-index'],
    process(facts): CallGraphFact {
      return buildRunCallGraph(facts['function-index']);
    },
  } satisfies CorpusProcessor<'call-graph', readonly ['function-index']>,
  // `hotspot` (R4 uncovered-risk) — the `hotspot_scores` rows the uncovered-risk
  // ranking LEFT-JOINs on (target = file_path || ':' || name, type = 'function').
  // A plain audit has no index scores (index sync computes them from churn);
  // it then ranks by each function's own cyclomatic complexity, and says so.
  'hotspot': {
    id: 'hotspot',
    produces: 'hotspot',
    needs: ['function-index'],
    // uncovered-risk ranks functions by these scores; with none, it cannot.
    incomplete(output) {
      return output.some((h) => h.type === 'function')
        ? null
        : 'no function in the run has a risk score (no index hotspot scores, and no function with a complexity reading)';
    },
    process(facts, ctx): HotspotFact[] {
      const ih: IndexHandle | undefined = ctx?.indexHandle;
      let rows: Array<{ target: string; type: string; score: number }> = [];
      try {
        rows = ih ? ih.query('SELECT target, type, score FROM hotspot_scores') as Array<{ target: string; type: string; score: number }> : [];
      } catch {
        // `hotspot_scores` may not exist — fall through to complexity.
      }
      if (rows.some((r) => r.type === 'function')) {
        return rows.map((r) => ({ target: r.target, type: r.type, score: r.score, basis: 'index' as const }));
      }
      return facts['function-index'].map((f) => ({ target: `${f.file}:${f.name}`, type: 'function', score: f.complexity, basis: 'complexity' as const }));
    },
  } satisfies CorpusProcessor<'hotspot', readonly ['function-index']>,
  // `test-functions` (uncovered-risk) — the project's test functions, parsed
  // before the corpus producers run (see testFunctions.ts). No test file means
  // reach from tests cannot be judged: incomplete, never a clean reading.
  'test-functions': {
    id: 'test-functions',
    produces: 'test-functions',
    needs: [],
    incomplete(output) {
      return output.files.length > 0
        ? null
        : `no file in the project matches the coverage testGlobs (${output.testGlobs.join(', ') || 'none configured'}), so reach from tests cannot be judged`;
    },
    process(_facts, ctx): TestFunctionsFact {
      return ctx?.testFunctions ?? { testGlobs: [], files: [], functions: [] };
    },
  } satisfies CorpusProcessor<'test-functions', readonly []>,
  // `coverage` (R4 uncovered-risk) — the `coverage_data` identity projection plus
  // the two measured-path metadata reads the legacy `detectMeasuredUncovered`
  // made (source/imported_at LIMIT 1, and `last_full_sync_timestamp` for stale
  // detection). Degrades to an empty fact with no handle.
  'coverage': {
    id: 'coverage',
    produces: 'coverage',
    needs: [],
    process(_facts, ctx): CoverageFact {
      const ih: IndexHandle | undefined = ctx?.indexHandle;
      if (!ih) return { measuredCount: 0, source: null, importedAt: null, lastFullSync: null, entries: [] };
      try {
        const measuredRow = ih.query("SELECT COUNT(*) AS cnt FROM coverage_data WHERE basis = 'measured'")[0] as { cnt: number } | undefined;
        const measuredCount = measuredRow?.cnt ?? 0;
        const sourceRow = ih.query("SELECT source, imported_at FROM coverage_data WHERE basis = 'measured' LIMIT 1")[0] as { source: string | null; imported_at: string | null } | undefined;
        const lastFullSync = (ih.getMeta?.('last_full_sync_timestamp') as string | null) ?? null;
        const entries = ih.query('SELECT function_name, file_path, covered FROM coverage_data') as Array<{ function_name: string; file_path: string; covered: number }>;
        return {
          measuredCount,
          source: sourceRow?.source ?? null,
          importedAt: sourceRow?.imported_at ?? null,
          lastFullSync,
          entries: entries.map((e) => ({ functionName: e.function_name, filePath: e.file_path, covered: e.covered === 1 })),
        };
      } catch {
        return { measuredCount: 0, source: null, importedAt: null, lastFullSync: null, entries: [] };
      }
    },
  } satisfies CorpusProcessor<'coverage', readonly []>,
  // `clone-pair-history` (R5 diverging-clone) — the `dry_pair_history` rows the
  // diverging-clone rule's cross-run pass reads, grouped by fingerprint. The
  // file/line anchors are the most recent row's (ORDER BY timestamp ASC, last
  // wins). Degrades to an empty fact with no handle or an absent table.
  'clone-pair-history': {
    id: 'clone-pair-history',
    produces: 'clone-pair-history',
    needs: [],
    process(_facts, ctx): ClonePairHistoryFact {
      const ih: IndexHandle | undefined = ctx?.indexHandle;
      if (!ih) return [];
      let rows: Array<{ pair_fingerprint: string; file1: string; file2: string; line1: number; line2: number; similarity: number; timestamp: string }> = [];
      try {
        rows = ih.query(
          'SELECT pair_fingerprint, file1, file2, line1, line2, similarity, timestamp FROM dry_pair_history ORDER BY pair_fingerprint, timestamp ASC',
        ) as Array<{ pair_fingerprint: string; file1: string; file2: string; line1: number; line2: number; similarity: number; timestamp: string }>;
      } catch {
        // `dry_pair_history` may not exist — degrade to an empty fact.
      }
      const byFingerprint = new Map<string, { file1: string; file2: string; line1: number; line2: number; rows: Array<{ similarity: number; timestamp: string }> }>();
      for (const r of rows) {
        const g = byFingerprint.get(r.pair_fingerprint) ?? { file1: r.file1, file2: r.file2, line1: r.line1, line2: r.line2, rows: [] };
        // Last row in the ASC ordering wins — the most recent measurement's anchors.
        g.file1 = r.file1;
        g.file2 = r.file2;
        g.line1 = r.line1;
        g.line2 = r.line2;
        g.rows.push({ similarity: r.similarity, timestamp: r.timestamp });
        byFingerprint.set(r.pair_fingerprint, g);
      }
      return [...byFingerprint.entries()].map(([fingerprint, g]) => ({
        fingerprint,
        file1: g.file1,
        file2: g.file2,
        line1: g.line1,
        line2: g.line2,
        rows: g.rows,
      }));
    },
  } satisfies CorpusProcessor<'clone-pair-history', readonly []>,
  // `defined-classes` (styles/undefined-class) — re-derived from the
  // `style-declarations` phase fact rather than the `style_defined_classes`
  // index table (Item 4 2b: style-declarations → defined-classes). The class name
  // comes from one of three sources, chosen by file kind: CSS/SCSS read the
  // parser's class-selector walk (`classUsage`); markup reads the CSS-parser
  // harvest of its embedded `<style>` blocks (`definedClasses`, produced by
  // `harvestMarkupStyleClasses`); TS/JS source reads the CSS-parser harvest of
  // its CSS-in-JS template bodies (`definedClasses`, produced by
  // `harvestCssInJsStyleClasses`). All three exclude keyframes structurally (the
  // parser's class-selector walk) — no selector scrape survives on any path. The
  // phase fact reproduces the table byte-for-byte: group by class name, keep
  // MIN(file_path).
  //
  // Parity notes: (1) the index producer's MIN(file_path) used SQLite BINARY
  // collation (UTF-8 byte order); JS `<` is UTF-16 code-unit order — identical
  // for the ASCII paths these corpora use. (2) The catalog is sorted by
  // `className` so the undefined-class near-miss tie-break (`dist < bestDist`,
  // styles.ts) sees the same iteration order the `GROUP BY class_name` index scan
  // produced (ascending class_name). Membership lookups are order-independent.
  'defined-classes': {
    id: 'defined-classes',
    produces: 'defined-classes',
    needs: ['style-declarations'],
    process(facts): DefinedClassesFact[] {
      const byClass = new Map<string, string>(); // className -> MIN(file_path)
      for (const f of facts['style-declarations']) {
        const anyPath = f.declarations[0]?.filePath ?? f.classUsage[0]?.filePath ?? f.definedClasses?.[0]?.filePath;
        const isCss = anyPath ? /\.(css|scss)$/i.test(anyPath) : false;
        // CSS/SCSS definitions come from the parser walk in `classUsage`. Markup
        // and TS/JS source both carry their parser harvest in `definedClasses`
        // (embedded `<style>` blocks and CSS-in-JS templates respectively) — never
        // the regex selector scan over `declarations[].context`.
        const refs = isCss
          ? harvestDefinedClasses(f.declarations, f.classUsage, true)
          : f.definedClasses;
        for (const { className, filePath } of refs) {
          const prev = byClass.get(className);
          if (prev === undefined || filePath < prev) byClass.set(className, filePath);
        }
      }
      return [...byClass.entries()]
        .map(([className, filePath]) => ({ className, filePath }))
        .sort((a, b) => (a.className < b.className ? -1 : a.className > b.className ? 1 : 0));
    },
  } satisfies CorpusProcessor<'defined-classes', readonly ['style-declarations']>,
  // `unread-style-sources` (styles/undefined-class) — the content-level
  // `<style lang="…">` reasons, flattened from the markup producer's
  // `style-declarations` fact (`extractStylesMarkup` collects them into each
  // file's `unreadSources` during its `extractDeclarations` pass). One entry per
  // markup file whose embedded style block uses a dialect the regex path cannot
  // read (Spec 45 R5). The rule carries the list as
  // `details.incompleteDefinitions` so "undefined" reads as "not defined in any
  // *read* stylesheet". The walk-level reasons (`.less`/`.styl`/`.sass`
  // dialects, read failures, unknown extensions) are produced by the traverse
  // phase and merged ahead of this in `buildFacts`; this producer contributes
  // only the content-level half. Degrades to an empty fact when no markup file
  // carries an unread embedded block.
  'unread-style-sources': {
    id: 'unread-style-sources',
    produces: 'unread-style-sources',
    needs: ['style-declarations'],
    process(facts): UnreadStyleSourceFact[] {
      const seen = new Set<string>();
      const out: UnreadStyleSourceFact[] = [];
      for (const f of facts['style-declarations']) {
        for (const s of f.unreadSources) {
          if (seen.has(s.filePath)) continue;
          seen.add(s.filePath);
          out.push(s);
        }
      }
      return out;
    },
  } satisfies CorpusProcessor<'unread-style-sources', readonly ['style-declarations']>,
  // `receiver-provenance` (Spec 70 Item 4, 2a) — the cross-file DB-receiver
  // provenance fixed point, re-derived from the four additive file facts with no
  // AST. This is the phase-side replacement for `resolveCorpusReceivers`'
  // `fileProvenance` + `unresolvedImports` halves. `needs` forms the DAG edges
  // {within-file-provenance, import-specifiers, export-symbols,
  // go-package-bindings} → receiver-provenance. The core (`computeReceiverProvenance`)
  // returns the legacy `FileProvenance`/`FileExports`/`UnresolvedImport` types so
  // the parity assertion can diff it byte-for-byte against `resolveReceiverProvenance`;
  // the fact itself projects only the two consumer-facing halves (`files` +
  // `unresolvedImports`), dropping the Phase-2 `fileExports` intermediate no
  // consumer reads.
  'receiver-provenance': {
    id: 'receiver-provenance',
    produces: 'receiver-provenance',
    needs: ['within-file-provenance', 'import-specifiers', 'export-symbols', 'go-package-bindings'],
    languageInputs: {
      typescript: ['import-specifiers', 'export-symbols'],
      go: ['go-package-bindings'],
    },
    process(facts, ctx?): ReceiverProvenanceFact {
      const { fileProvenance, unresolvedImports } = computeReceiverProvenance(
        facts['within-file-provenance'],
        facts['import-specifiers'],
        facts['export-symbols'],
        facts['go-package-bindings'],
        { projectRoot: ctx?.projectRoot, tsconfig: ctx?.tsconfigAliases, scoped: ctx?.scoped === true, declaredTypePackages: ctx?.declaredTypePackages },
      );
      return {
        files: [...fileProvenance.entries()].map(([file, prov]) => ({
          file,
          provenance: [...prov.values()].map(evidenceToFact),
        })),
        unresolvedImports: unresolvedImports.map((u) => ({ importer: u.importer, source: u.source, names: u.names })),
      };
    },
  } satisfies CorpusProcessor<'receiver-provenance', readonly ['within-file-provenance', 'import-specifiers', 'export-symbols', 'go-package-bindings']>,
  // Spec 70 Item 4 (step 3) — the first of the four receiver consumers converted
  // to a corpus producer. The legacy `query-sites` producer did two jobs: locate
  // each DB-query site (a provenance-free text + function scan) and gate the file
  // on DB context (`passesFileGate`, which needs the cross-file `dbProvenanced`
  // seed). The collapse splits them: `query-site-candidates` runs the location
  // job un-gated while the AST lives, and this producer re-derives each file's
  // `dbProvenanced` (via `classifyBuildProvenance`) from the `within-file-provenance`
  // extract + the `receiver-provenance` fixed point + the `receiver-activity`
  // inputs, then re-applies the gate. `needs` forms the DAG edges
  // {query-site-candidates, within-file-provenance, receiver-provenance,
  // receiver-activity} → query-sites.
  'query-sites': {
    id: 'query-sites',
    produces: 'query-sites',
    needs: ['query-site-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings'],
    // receiver-activity carries TypeScript's receiver bindings (`this.db`
    // heritage, TS binding scopes). Go's half is go-package-bindings: a
    // receiver's struct declared in a sibling file of the package.
    languageInputs: { typescript: ['receiver-activity'], go: ['go-package-bindings'] },
    process(facts, ctx): QuerySiteFact[] {
      return classifyQuerySites(facts['query-site-candidates'], receiverResolution(facts, ctx));
    },
  } satisfies CorpusProcessor<'query-sites', readonly ['query-site-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings']>,
  // Spec 70 Item 4 (step 3) — the second of the four receiver consumers. The
  // legacy `schema-usage` producer ran `findTableReferences` (six strategies) and
  // re-homed each reference. The collapse splits it: `schema-usage-candidates`
  // extracts the provenance-free references (ORM / query-builder /
  // collection-adapter, already re-homed) plus raw tagged/DB-call candidates while
  // the AST lives, and this producer re-derives each file's `dbProvenanced` (via
  // `classifyBuildProvenance`), re-applies the gate, re-admits the two
  // provenance-dependent strategies (`identifyHandle` over the re-derived
  // provenance), and re-homes their references from the projected function +
  // string-fragment spans. `needs` forms the DAG edges {schema-usage-candidates,
  // within-file-provenance, receiver-provenance, receiver-activity} →
  // schema-usage.
  'schema-usage': {
    id: 'schema-usage',
    produces: 'schema-usage',
    needs: ['schema-usage-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings', 'resolution'],
    // receiver-activity carries TypeScript's receiver bindings (`this.db`
    // heritage, TS binding scopes). Go's half is go-package-bindings: a
    // receiver's struct declared in a sibling file of the package.
    languageInputs: { typescript: ['receiver-activity'], go: ['go-package-bindings'] },
    process(facts, ctx): SchemaUsageFact[] {
      // A Drizzle call names the table object (`db.insert(monitorTable)`); the
      // run's ORM declarations say which table it is.
      return classifySchemaUsage(facts['schema-usage-candidates'], receiverResolution(facts, ctx), facts['resolution']?.aliases);
    },
  } satisfies CorpusProcessor<'schema-usage', readonly ['schema-usage-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings', 'resolution']>,
  // Spec 70 Item 4 (step 3) — the third of the four receiver consumers. The
  // legacy `data-access-calls` producer did two jobs: extract the resolved DB
  // calls (an AST scan) and fold the provenance-dependent half of
  // `buildDatabaseCall` (the `identifyHandle` admission verdict → the injection
  // gate, and the per-site dialect → the SQL parse) over the cross-file
  // `dbProvenanced` seed. The collapse splits them: `data-access-calls-candidates`
  // extracts the provenance-free half while the AST lives, and this producer
  // re-derives each file's `dbProvenanced` (TS via `classifyBuildProvenance`; Go
  // via the fixed-point seed) and re-folds the discovery filter → line dedup →
  // `buildDatabaseCall` with no AST. `needs` forms the DAG edges
  // {data-access-calls-candidates, within-file-provenance, receiver-provenance,
  // receiver-activity} → data-access-calls.
  'data-access-calls': {
    id: 'data-access-calls',
    produces: 'data-access-calls',
    needs: ['data-access-calls-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings', 'export-symbols'],
    // receiver-activity carries TypeScript's receiver bindings (`this.db`
    // heritage, TS binding scopes). Go binds receivers in receiver-provenance;
    // its half here is go-package-bindings, which settles a SQL argument built
    // from a constant declared in a sibling file of the package. TypeScript's
    // export-symbols settles a value checked by a validator another module
    // exports (src/phase/tsImportedGuards.ts).
    languageInputs: { typescript: ['receiver-activity', 'export-symbols'], go: ['go-package-bindings'] },
    process(facts, ctx): ResolvedQuery[] {
      return classifyDataAccessCalls(facts['data-access-calls-candidates'], {
        ...receiverResolution(facts, ctx),
        exportFacts: facts['export-symbols'],
      });
    },
  } satisfies CorpusProcessor<'data-access-calls', readonly ['data-access-calls-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings', 'export-symbols']>,
  // Spec 70 Item 4 (step 3) — the fourth of the four receiver consumers. The
  // legacy `loop-queries` producer ran `collectLoopQueryCandidates` (discovery +
  // provenance-free discriminators + strict-handle filter + loop dedup + symbol)
  // over the AST. The collapse splits it: `loop-query-candidates` runs the
  // discovery + provenance-free discriminators while the AST lives, and this
  // producer re-derives `dbProvenanced` and re-folds the strict-handle filter,
  // the per-loop dedup, and the stable symbol with no AST.
  'loop-queries': {
    id: 'loop-queries',
    produces: 'loop-queries',
    needs: ['loop-query-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings', 'loop-calls', 'function-index', 'data-access-calls', 'import-specifiers', 'export-symbols'],
    // receiver-activity carries TypeScript's receiver bindings (`this.db`
    // heritage, TS binding scopes). Go's half is go-package-bindings: a
    // receiver's struct declared in a sibling file of the package. Both follow
    // a loop's calls to the queries they reach (loopCallQueries.ts): Go by
    // declared types, TypeScript by its imports and `this`.
    languageInputs: {
      typescript: ['receiver-activity', 'loop-calls', 'function-index', 'data-access-calls', 'import-specifiers', 'export-symbols'],
      go: ['go-package-bindings', 'loop-calls', 'function-index', 'data-access-calls'],
    },
    process(facts, ctx): LoopQueryFact[] {
      const direct = classifyLoopQueries(facts['loop-query-candidates'], receiverResolution(facts, ctx));
      const functions = facts['function-index'];
      const inputs: CallResolutionInputs = {
        functions,
        packageBindings: facts['go-package-bindings'],
        importSpecifiers: facts['import-specifiers'],
        exportSymbols: facts['export-symbols'],
        projectRoot: ctx?.projectRoot ?? '',
      };
      // Each caller's language resolves its calls; each resolver is built once.
      const built = new Map<LanguageSupport['calls'], CallResolver>();
      // A resolver sees only the functions of the languages that share it.
      const resolve: CallResolver = (call, caller) => {
        const build = supportFor(caller.language).calls;
        let resolver = built.get(build);
        if (!resolver) {
          const own = functions.filter((f) => supportFor(f.language).calls === build);
          built.set(build, (resolver = build({ ...inputs, functions: own })));
        }
        return resolver(call, caller);
      };
      return loopCallQueries(facts['loop-calls'], functions, facts['data-access-calls'], resolve, direct);
    },
  } satisfies CorpusProcessor<'loop-queries', readonly ['loop-query-candidates', 'within-file-provenance', 'receiver-provenance', 'receiver-activity', 'go-package-bindings', 'loop-calls', 'function-index', 'data-access-calls', 'import-specifiers', 'export-symbols']>,
} satisfies CorpusProducerMap;

/**
 * The producer that serves `kind` from `format`, or `undefined` when that
 * format cannot supply the concept (which is not a defect — the caller skips
 * the file and §8 reports the rule `notApplicable` for it). The dynamic format
 * in a parsed file is a full {@link Format}, so the lookup is a guarded cast.
 *
 * @param kind - The fact kind whose producer is looked up.
 * @param format - The format the parsed file declares.
 * @returns The producer for `(kind, format)`, or `undefined` when unsupplied.
 */
export function fileProducerFor<K extends FileFactKind>(
  kind: K,
  format: Format,
): FileProcessor<K, SupplyingFormats[K]> | undefined {
  const formats = PRODUCERS[kind] as unknown as Partial<Record<Format, FileProcessor<K, SupplyingFormats[K]>>>;
  return formats[format];
}

/**
 * Spec 69 R1 (criterion 3) — every file processor with no statable oracle,
 * named by its `${kind}.${format}` id with the reason. The run enumerates these
 * so an unprovable fact is reported, never silently assumed complete. The list
 * is static because `oracle` is a static property of the processor contract,
 * not a per-run state: a processor that *could* state an oracle but does not is
 * caught at compile time (the `oracle` field is required), so this is only ever
 * the processors that genuinely have none.
 *
 * @returns The `${kind}.${format}` id and reason for every oracle-less processor.
 */
export function noOracleProcessors(): readonly { processor: string; reason: string }[] {
  const out: { processor: string; reason: string }[] = [];
  for (const [kind, formats] of Object.entries(PRODUCERS)) {
    for (const p of Object.values(formats as Record<string, FileProcessor<FileFactKind, any>>)) {
      if (p.oracle.status === 'none') out.push({ processor: p.id, reason: p.oracle.reason });
    }
  }
  return out;
}

/**
 * The fact-kind vocabulary as a runtime value, kept in lockstep with
 * {@link FactShapes} by the `satisfies` check: a kind added to FactShapes but
 * missing here — or present here but absent from FactShapes — fails to compile.
 * The producer-liveness test derives its expected producer count from this
 * instead of a hand-maintained literal, so the number can only change in the
 * same edit that changes the vocabulary.
 */
export const FACT_KINDS = {
  'file-symbols': true,
  'function-index': true,
  'query-sites': true,
  'query-site-candidates': true,
  'imports': true,
  'import-specifiers': true,
  'export-symbols': true,
  'exported-values': true,
  'export-form': true,
  'import-form': true,
  'string-literals': true,
  'secret-candidates': true,
  'security-candidates': true,
  'ddl-declarations': true,
  'schema-usage': true,
  'schema-usage-candidates': true,
  'schema-objects': true,
  'style-declarations': true,
  'color-values': true,
  'cross-language-entities': true,
  'wire-schemas': true,
  'data-access-calls': true,
  'data-access-calls-candidates': true,
  'loop-queries': true,
  'loop-query-candidates': true,
  'loop-calls': true,
  'dynamic-sql': true,
  'resolution': true,
  'migration-history': true,
  'mined-conventions': true,
  'module-links': true,
  'module-paths': true,
  'undeclared-packages': true,
  'cli-entries': true,
  'deprecated-calls': true,
  'fixture-matches': true,
  'async-floating-calls': true,
  'ts-guard-settled-sql': true,
  'react-component': true,
  'file-header': true,
  'silenced-checks': true,
  'type-escapes': true,
  leftovers: true,
  'stub-bodies': true,
  'test-environment': true,
  'short-circuits': true,
  'code-block': true,
  'json-document': true,
  'schema-validations': true,
  'file-imports': true,
  'reachability': true,
  'type-declarations': true,
  'declaration-docs': true,
  'function-signals': true,
  'lua-sql-calls': true,
  'go-sql-wrappers': true,
  'go-package-bindings': true,
  'within-file-provenance': true,
  'receiver-activity': true,
  'receiver-provenance': true,
  'switches': true,
  'error-bindings': true,
  'nil-error-returns': true,
  'package-imports': true,
  'harness-tampering': true,
  'imported-calls': true,
  'dropped-errors': true,
  'special-cases': true,
  'conditional-assertions': true,
  'mocked-subjects': true,
  'floating-calls': true,
  'concurrency-primitives': true,
  'channel-operations': true,
  'call-graph': true,
  'batch-functions': true,
  'hotspot': true,
  'test-functions': true,
  'coverage': true,
  'clone-pair-history': true,
  'defined-classes': true,
  'unread-style-sources': true,
} satisfies Record<FactKind, true>;
