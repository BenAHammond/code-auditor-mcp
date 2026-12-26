/**
 * Go's vocabulary: what the shared readers ask of a Go file (see ../vocabulary.ts).
 */
import { EMPTY_HANDLE_CATALOG } from '../../core/provenance/handleCatalog.js';
import { type LanguageVocabulary } from '../vocabulary.js';
import { GO_STUB_SYNTAX } from './stubSyntax.js';
import { GO_LEFTOVER_SYNTAX } from './leftoverSyntax.js';
import { GO_SILENCE_SYNTAX } from './silenceSyntax.js';
import { GO_SHORT_CIRCUIT_SYNTAX } from './shortCircuitSyntax.js';
import { GO_SPECIAL_CASE_SYNTAX } from './specialCaseSyntax.js';
import { GO_PUBLISH_SYNTAX } from './publishSyntax.js';
import { GO_FILE_SYMBOL_SYNTAX } from './fileSymbolSyntax.js';
import { GO_FUNCTION_ROW_SYNTAX } from './functionRowSyntax.js';
import { GO_DATA_ACCESS } from './dataAccessSyntax.js';
import { goFileImports } from './fileImports.js';
import { goPackageImports } from './packageImports.js';
import { goTypeEscapes } from './typeEscapes.js';
import { findGoTampering } from './harnessTampering.js';
import { goImportedCalls } from './importedCalls.js';
import { goTestEnvironmentReads } from './testEnvironment.js';
import { extractGoSecurityCandidates } from './securityCandidates.js';
import { goSecretCandidateFor } from './secretCandidates.js';
import { collectGoDynamicSqlCandidates } from './dynamicSqlCandidates.js';
import { goSqlArgument } from './goSqlSafety.js';
import { goBodyErrorHandlingShape } from './errorHandlingShape.js';
import { goLibraryBindings } from './libraryBindings.js';
import { GO_FUNCTION_INDEXER } from './functionIndexer.js';
import { goResolution } from './handleResolution.js';
import { goLocalFunctionNames } from './localFunctions.js';
import { GO_SQL_FORWARDING } from './sqlForwarding.js';

/** What the shared readers ask of a Go file. */
export const GO_VOCABULARY: LanguageVocabulary = {
  stub: GO_STUB_SYNTAX,
  leftover: GO_LEFTOVER_SYNTAX,
  silence: GO_SILENCE_SYNTAX,
  shortCircuit: GO_SHORT_CIRCUIT_SYNTAX,
  specialCase: GO_SPECIAL_CASE_SYNTAX,
  publish: GO_PUBLISH_SYNTAX,
  fileSymbol: GO_FILE_SYMBOL_SYNTAX,
  functionRow: GO_FUNCTION_ROW_SYNTAX,
  dataAccess: GO_DATA_ACCESS,
  // The spread-binding `.where(and(...conditions))` shape is Drizzle's; Go has none.
  whereBinding: () => null,
  // Go builds SQL as strings, read by the SQL parser; it has no tagged-template predicate.
  whereTemplateColumns: () => null,
  fileImports: goFileImports,
  packageImports: goPackageImports,
  typeEscapes: goTypeEscapes,
  tampering: findGoTampering,
  importedCalls: goImportedCalls,
  testEnvironment: goTestEnvironmentReads,
  securityCandidates: extractGoSecurityCandidates,
  secretCandidate: goSecretCandidateFor,
  // goconst's duplicate-literal positions never include a call argument, where an
  // assertion's expected value sits: no Go literal is one.
  assertedExpectation: () => false,
  errorHandlingShape: goBodyErrorHandlingShape,
  libraryBindings: goLibraryBindings,
  functionIndex: GO_FUNCTION_INDEXER,
  resolution: goResolution,
  // Go's receivers resolve across files through its own receiver model (package
  // bindings), so it has no file-local inference: no rules, graph or declared types.
  receiverInference: {
    fileLocal: false,
    propagationRules: () => [],
    assignmentGraph: () => new Map(),
    interfaceFields: () => new Map(),
    enclosingClassHeritage: () => null,
    importSeeds: () => new Map(),
    localFunctionNames: goLocalFunctionNames,
    handleCatalog: EMPTY_HANDLE_CATALOG,
  },
  dynamicSql: collectGoDynamicSqlCandidates,
  leadingSqlArgument: goSqlArgument,
  sqlForwarding: GO_SQL_FORWARDING,
};
