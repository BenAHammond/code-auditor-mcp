/**
 * The fact kinds TypeScript and JavaScript supply (see ../languageFacts.ts).
 * An empty entry takes the kind's shared reader and default oracle.
 */
import * as path from 'node:path';
import type { LanguageFacts } from '../languageFacts.js';
import { inCluster } from '../languageFacts.js';
import { TS_SYNTAX_COUNTS as C } from './syntaxCounts.js';
import { countDynamicSql } from '../syntaxCounts.js';
import { extractExportSymbols } from './exportSymbols.js';
import { readTsTypeDeclarationDocs, countTsTypeDeclarations } from './typeDeclarationDocs.js';
import { readTypeScriptEntities } from './entities.js';
import { typeScriptPackageOf } from './modulePackage.js';
import { readTypeScriptWireSchemas } from './wireSchemas.js';
import { readTypeScriptFileHeader } from './fileHeader.js';
import { findFloatingCalls } from './floatingCalls.js';
import { findMockedSubjects } from './mockedSubjects.js';
import { findConditionalAssertions } from './conditionalAssertions.js';
import { findDroppedErrors } from './droppedErrors.js';
import { extractTsLoopCalls } from './loopCalls.js';
import { extractReactComponents } from './reactComponents.js';
import { getLanguageFromPath } from '../../utils/fileDiscovery.js';

/** The fact kinds the TypeScript family supplies, assembled into the producer table by src/phase/producers.ts. */
export const TYPESCRIPT_FACTS = {
  formats: ['typescript', 'tsx', 'javascript'],
  supplies: {
    'file-symbols': { count: C.fileSymbols },
    'function-index': { count: C.functionIndex },
    'query-site-candidates': {},
    'imports': { count: C.imports },
    'import-specifiers': { count: C.imports },
    'export-symbols': { read: extractExportSymbols, count: C.exportSymbols },
    'exported-values': { count: C.exportedValues },
    'declaration-docs': { read: readTsTypeDeclarationDocs, count: countTsTypeDeclarations },
    'export-form': { count: C.exportForm },
    'import-form': { count: C.imports },
    'string-literals': {},
    'secret-candidates': {},
    'security-candidates': { count: C.securityCandidates },
    'ddl-declarations': {},
    'schema-usage-candidates': { count: C.schemaUsage },
    'schema-objects': {},
    'style-declarations': {
      none: 'declarations are the expansion of a union of source mechanisms (Tailwind utility classes, inline-style object pairs, CSS-in-JS templates); Tailwind-utility and shorthand expansion make the emitted count exceed any cheap count of source features, so every cheap count under-bounds and would never fire a shortfall',
    },
    'cross-language-entities': {
      read: inCluster((f) => readTypeScriptEntities(f.ast, f.file, f.source, getLanguageFromPath(f.file)), typeScriptPackageOf),
      count: C.crossLanguageEntities,
    },
    'wire-schemas': { read: (f) => [readTypeScriptWireSchemas(f.ast.root, f.file, f.source)] },
    'data-access-calls-candidates': { count: C.dataAccessCalls },
    'loop-query-candidates': { count: C.loopQueries },
    'loop-calls': { read: extractTsLoopCalls },
    'dynamic-sql': { count: countDynamicSql },
    'react-component': { read: (f) => [extractReactComponents(f)], count: C.jsxElements },
    'file-header': { read: readTypeScriptFileHeader },
    'silenced-checks': {},
    'type-escapes': {},
    leftovers: {},
    'stub-bodies': {},
    'test-environment': {},
    'short-circuits': {},
    'code-block': { count: C.codeBlocks },
    'file-imports': { count: C.fileImports },
    'floating-calls': { read: (f) => findFloatingCalls(f.ast.root, f.source).map((c) => ({ file: f.file, ...c })) },
    'mocked-subjects': { read: (f) => findMockedSubjects(f.ast.root, f.source, path.resolve(f.file)).map((m) => ({ file: f.file, ...m })) },
    'conditional-assertions': { read: (f) => findConditionalAssertions(f.ast.root, f.source).map((c) => ({ file: f.file, ...c })) },
    'special-cases': {},
    'dropped-errors': { read: (f) => findDroppedErrors(f.ast.root, f.source).map((d) => ({ file: f.file, ...d })) },
    'imported-calls': {},
    'harness-tampering': {},
    'package-imports': {},
    'within-file-provenance': {},
    'receiver-activity': {},
    'batch-functions': {},
  },
} as const satisfies LanguageFacts;
