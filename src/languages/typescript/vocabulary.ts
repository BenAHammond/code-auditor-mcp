/**
 * The TypeScript family's vocabulary (TypeScript, TSX, JavaScript): what the
 * shared readers ask of a file its adapter parses (see ../vocabulary.ts).
 */
import type { LanguageVocabulary } from '../vocabulary.js';
import { TS_STUB_SYNTAX } from './stubSyntax.js';
import { TS_LEFTOVER_SYNTAX } from './leftoverSyntax.js';
import { TS_SILENCE_SYNTAX } from './silenceSyntax.js';
import { TS_SHORT_CIRCUIT_SYNTAX } from './shortCircuitSyntax.js';
import { TS_SPECIAL_CASE_SYNTAX } from './specialCaseSyntax.js';
import { TS_PUBLISH_SYNTAX } from './publishSyntax.js';
import { TS_FILE_SYMBOL_SYNTAX } from './fileSymbolSyntax.js';
import { TS_FUNCTION_ROW_SYNTAX } from './functionRowSyntax.js';
import { TS_DATA_ACCESS } from './dataAccessSyntax.js';
import { resolveWhereBinding, whereTemplateColumns } from './whereBinding.js';
import { tsFileImports } from './fileImports.js';
import { tsPackageImports } from './packageImports.js';
import { tsTypeEscapes } from './typeEscapes.js';
import { findTsTampering } from './harnessTampering.js';
import { tsImportedCalls } from './importedCalls.js';
import { tsTestEnvironmentReads } from './testEnvironment.js';
import { extractTypeScriptSecurityCandidates } from './securityCandidates.js';
import { tsSecretCandidateFor } from './secretCandidates.js';
import { isAssertedExpectation } from './assertionExpectation.js';
import { tsBodyErrorHandlingShape } from './errorHandlingShape.js';
import { tsLibraryBindings } from './libraryBindings.js';
import { TS_FUNCTION_INDEXER } from './functionIndexer.js';
import { extractTsPropagationRules, buildTsAssignmentGraph, extractDBProvenancedImports, collectLocalFunctionNames, functionParameterNames, isBareCallableFunction, handleSinkParam } from './provenanceExtract.js';
import { tsInterfaceFields, tsEnclosingClassHeritage } from './tsDeclaredTypes.js';
import { typescriptResolution } from './handleResolution.js';
import { TS_HANDLE_CATALOG } from './tsEcosystem.js';

/** What the shared readers ask of a TypeScript, TSX or JavaScript file. */
export const TS_VOCABULARY: LanguageVocabulary = {
  stub: TS_STUB_SYNTAX,
  leftover: TS_LEFTOVER_SYNTAX,
  silence: TS_SILENCE_SYNTAX,
  shortCircuit: TS_SHORT_CIRCUIT_SYNTAX,
  specialCase: TS_SPECIAL_CASE_SYNTAX,
  publish: TS_PUBLISH_SYNTAX,
  fileSymbol: TS_FILE_SYMBOL_SYNTAX,
  functionRow: TS_FUNCTION_ROW_SYNTAX,
  dataAccess: TS_DATA_ACCESS,
  whereBinding: resolveWhereBinding,
  whereTemplateColumns,
  fileImports: tsFileImports,
  packageImports: tsPackageImports,
  typeEscapes: tsTypeEscapes,
  tampering: findTsTampering,
  importedCalls: tsImportedCalls,
  testEnvironment: tsTestEnvironmentReads,
  securityCandidates: extractTypeScriptSecurityCandidates,
  secretCandidate: tsSecretCandidateFor,
  assertedExpectation: isAssertedExpectation,
  errorHandlingShape: tsBodyErrorHandlingShape,
  libraryBindings: tsLibraryBindings,
  functionIndex: TS_FUNCTION_INDEXER,
  resolution: typescriptResolution,
  receiverInference: {
    fileLocal: true,
    propagationRules: extractTsPropagationRules,
    assignmentGraph: buildTsAssignmentGraph,
    interfaceFields: tsInterfaceFields,
    enclosingClassHeritage: tsEnclosingClassHeritage,
    importSeeds: extractDBProvenancedImports,
    localFunctionNames: collectLocalFunctionNames,
    handleCatalog: TS_HANDLE_CATALOG,
  },
  sqlForwarding: {
    parameterNames: functionParameterNames,
    bareCallable: isBareCallableFunction,
    sinkParam: handleSinkParam,
  },
};
