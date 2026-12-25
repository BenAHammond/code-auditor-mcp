/**
 * The fact kinds Go supplies (see ../languageFacts.ts). An empty entry takes
 * the kind's shared reader and default oracle.
 */
import type { LanguageFacts } from '../languageFacts.js';
import { inCluster } from '../languageFacts.js';
import { GO_SYNTAX_COUNTS as C } from './syntaxCounts.js';
import { countGoDynamicSql } from '../syntaxCounts.js';
import { extractGoImports } from './imports.js';
import { readGoEntities } from './entities.js';
import { goPackageOf } from './modulePackage.js';
import { readGoWireSchemas } from './wireSchemas.js';
import { extractGoLoopCalls } from './loopCalls.js';
import { readGoFileHeader } from './fileHeader.js';
import { extractTypeDeclarations } from './typeDeclarations.js';
import { extractGoDeclarationDocs, countGoDeclarations } from './declarationDocs.js';
import { extractGoFunctions } from './functionSignals.js';
import { extractGoSqlWrappers } from './sqlWrappers.js';
import { extractGoSwitches } from './switches.js';
import { extractGoPackageBindings } from './packageBindings.js';
import { extractErrorBindings, extractConcurrencyPrimitives, extractChannelOperations } from './functionAnalysis.js';
import { findNilErrReturns } from './nilErrReturns.js';

/** The fact kinds Go supplies, assembled into the producer table by src/phase/producers.ts. */
export const GO_FACTS = {
  formats: ['go'],
  supplies: {
    'file-symbols': { count: C.fileSymbols, measure: 'declarations' },
    'function-index': { count: C.functionIndex },
    'query-site-candidates': {},
    'imports': { read: extractGoImports, count: C.imports },
    'string-literals': {},
    'secret-candidates': {},
    'security-candidates': { count: C.securityCandidates },
    // Go migrations (goose Go migrations, `db.Exec(\`CREATE TABLE …\`)` at
    // startup) carry DDL in raw or interpreted string literals.
    'ddl-declarations': {},
    'schema-usage-candidates': { count: C.schemaUsage },
    'cross-language-entities': { read: inCluster((f) => readGoEntities(f.ast, f.file, f.source), goPackageOf), count: C.crossLanguageEntities },
    'wire-schemas': { read: (f) => [readGoWireSchemas(f.ast.root, f.file, f.source)] },
    'data-access-calls-candidates': { count: C.dataAccessCalls },
    'loop-query-candidates': { count: C.loopQueries },
    'loop-calls': { read: extractGoLoopCalls },
    'dynamic-sql': { count: countGoDynamicSql },
    'file-header': { read: readGoFileHeader },
    'silenced-checks': {},
    'type-escapes': {},
    leftovers: {},
    'stub-bodies': {},
    'test-environment': {},
    'short-circuits': {},
    'code-block': { count: C.codeBlocks },
    'file-imports': { count: C.fileImports },
    'type-declarations': { read: extractTypeDeclarations, count: C.typeDeclarations },
    'declaration-docs': { read: extractGoDeclarationDocs, count: countGoDeclarations },
    'function-signals': { read: extractGoFunctions, count: C.functions },
    'go-sql-wrappers': {
      read: extractGoSqlWrappers,
      none: 'a call is kept only when an argument reads as built SQL, which no independent count states',
    },
    'switches': { read: extractGoSwitches, count: C.switches },
    'special-cases': {},
    'imported-calls': {},
    'harness-tampering': {},
    'package-imports': {},
    'nil-error-returns': {
      read: (f) => findNilErrReturns(f.ast.root, f.source).map((r) => ({ file: f.file, ...r })),
      none: 'emits the subset of `if err != nil` blocks that return nil without using the error; nearly all do not, so no node count bounds the emitted count from below',
    },
    'error-bindings': { read: extractErrorBindings, count: C.functions },
    'concurrency-primitives': { read: extractConcurrencyPrimitives, count: C.functions },
    'channel-operations': { read: extractChannelOperations, count: C.functions },
    // The per-file package-scope symbol table; the count is the pre-dedup
    // binding-declaration count, which bounds the deduped bindings exactly.
    'go-package-bindings': { read: extractGoPackageBindings, count: C.packageBindings },
    'within-file-provenance': {},
    'batch-functions': {},
  },
} as const satisfies LanguageFacts;
