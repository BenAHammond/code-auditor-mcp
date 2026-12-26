/**
 * A language's vocabulary: every syntax table and reader the shared readers
 * (src/languages/readers) ask of a language, in one typed bundle its adapter
 * carries (`LanguageAdapter.vocabulary`). A shared reader asks the file's
 * adapter, never a per-reader `{ go: … }` table with a TypeScript fallback, so a
 * new language plugs in through its adapter alone, and a language asked for an
 * entry it never declared fails loudly instead of being read as TypeScript.
 *
 * Two kinds of entry:
 *  - a reader's syntax or reader function: required of every language that
 *    supplies a fact read through it (`vocabularyOf` throws when it is absent);
 *  - a hook for a form only some languages have (`dynamicSql`,
 *    `leadingSqlArgument`, `errorHandlingShape`): absent means the language has
 *    no such form, and the shared reader takes its common path.
 */
import type { HandleCatalog } from '../core/provenance/handleCatalog.js';
import type { ProvenanceEvidence } from '../facts/provenanceEvidence.js';
import type { AST, ASTNode, LanguageAdapter } from './types.js';
import type { ReaderFile } from './readerFile.js';
import type { StubSyntax } from './readers/stubBodies.js';
import type { LeftoverSyntax } from './readers/leftovers.js';
import type { SilenceSyntax } from './readers/silencedChecks.js';
import type { ShortCircuitSyntax } from './readers/shortCircuits.js';
import type { SpecialCaseSyntax } from './readers/specialCases.js';
import type { PublishSyntax } from './readers/publishedValues.js';
import type { FileSymbolSyntax } from './readers/fileSymbols.js';
import type { FunctionRowSyntax, RowFor } from './readers/functionIndex.js';
import type { DataAccessSyntax } from './readers/dataAccessSyntax.js';
import type { TypeEscape } from './readers/typeEscapes.js';
import type { DynamicSqlCandidate, InjectionCheckContext } from './readers/dynamicSqlCandidates.js';
import type { FileImportsFact, PackageImport } from '../facts/imports.js';
import type { ResolvedWhere } from '../facts/queries.js';
import type { Tampering } from '../facts/tampering.js';
import type { ImportedCall } from '../facts/calls.js';
import type { TestEnvironmentRead } from '../facts/shortcuts.js';
import type { SecurityCandidate, SecretCandidate } from '../facts/security.js';
import type { PropagationRule } from '../facts/provenance.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { ImportMapping, EnhancedFunctionMetadata } from '../types.js';
import type { SyntaxNode } from './tree-sitter/syntaxTree.js';
import type { ResolutionImplementation } from './provenance/handleIdentification.js';

/** Every syntax table and reader a shared reader asks of a language. */
export interface LanguageVocabulary {
  /** Stub bodies (readers/stubBodies.ts). */
  readonly stub?: StubSyntax;
  /** Leftover debug calls and markers (readers/leftovers.ts). */
  readonly leftover?: LeftoverSyntax;
  /** Silenced checks: focused / skipped tests and suppressions (readers/silencedChecks.ts). */
  readonly silence?: SilenceSyntax;
  /** Constant conditions and unreachable code (readers/shortCircuits.ts). */
  readonly shortCircuit?: ShortCircuitSyntax;
  /** Special-cased fixture values (readers/specialCases.ts). */
  readonly specialCase?: SpecialCaseSyntax;
  /** Bindings published as HTTP response bodies (readers/publishedValues.ts). */
  readonly publish?: PublishSyntax;
  /** File symbols (readers/fileSymbols.ts). */
  readonly fileSymbol?: FileSymbolSyntax;
  /** Function-index rows (readers/functionIndex.ts). */
  readonly functionRow?: FunctionRowSyntax;
  /** Data-access call candidates (readers/dataAccessCandidates.ts). */
  readonly dataAccess?: DataAccessSyntax;
  /** A `.where(and(...conditions))` predicate resolved to its elements; null when the shape is not the language's. */
  readonly whereBinding?: (callNode: ASTNode, sourceCode: string, adapter: LanguageAdapter) => ResolvedWhere | null;
  /** The columns a raw SQL-template `.where` names (`${table.column}`); null when the call has no such predicate. */
  readonly whereTemplateColumns?: (callNode: ASTNode, sourceCode: string, adapter: LanguageAdapter) => string[] | null;
  /** The file's imports and export presence (readers/fileImports.ts). */
  readonly fileImports?: (ast: AST, filePath: string, sourceCode: string, lang: string) => FileImportsFact;
  /** The packages a file imports (readers/packageImports.ts). */
  readonly packageImports?: (root: ASTNode, source: string) => PackageImport[];
  /** Type escapes (readers/typeEscapes.ts). */
  readonly typeEscapes?: (root: ASTNode, source: string) => TypeEscape[];
  /** Test-harness tampering (readers/harnessTampering.ts). */
  readonly tampering?: (root: ASTNode, source: string) => Tampering[];
  /** Calls of imported functions (readers/importedCalls.ts). */
  readonly importedCalls?: (root: ASTNode, source: string) => ImportedCall[];
  /** Test-environment reads (readers/testEnvironment.ts). */
  readonly testEnvironment?: (root: ASTNode, source: string, file: string) => TestEnvironmentRead[];
  /** Security candidates (readers/securityCandidates.ts). */
  readonly securityCandidates?: (file: ReaderFile) => SecurityCandidate[];
  /** The secret candidate a node is, if any (readers/secretCandidates.ts). */
  readonly secretCandidate?: (node: ASTNode, adapter: LanguageAdapter, sourceCode: string, filePath: string) => SecretCandidate | null;
  /** Whether a string literal is an assertion's expected value (readers/stringLiterals.ts). */
  readonly assertedExpectation?: (node: ASTNode, adapter: LanguageAdapter, source: string, memo?: Map<ASTNode, (boolean | undefined)[]>) => boolean;
  /** Hook: the error-handling shape of a stored function body; absent → the language names none. */
  readonly errorHandlingShape?: (body: string) => string | null;
  /** The names a file binds to an imported package: a chain starting at one is that package's API (readers/codeBlocks.ts). */
  readonly libraryBindings?: (file: string, ast: AST, adapter: LanguageAdapter) => ReadonlySet<string>;
  /** How a file's database receivers are inferred within the file (provenance/). */
  readonly receiverInference?: ReceiverInference;
  /** Hook: how SQL is forwarded through a function's parameters (readers/tableReferences.ts); absent → never. */
  readonly sqlForwarding?: SqlForwarding;
  /** How the shared function index reads the language's functions (readers/functionIndex.ts). */
  readonly functionIndex?: FunctionIndexer;
  /** Hook: the language's own `functions` rows, read without the function index (codeIndex/functionRows.ts). */
  readonly ownFunctionRows?: (ast: AST, filePath: string) => EnhancedFunctionMetadata[];
  /** How a call's receiver is proven a database handle in this language (provenance/handleIdentification.ts). */
  readonly resolution?: ResolutionImplementation;
  /** Hook: the language's own dynamic-SQL reader; absent → the shared pattern scan. */
  readonly dynamicSql?: (ctx: InjectionCheckContext) => DynamicSqlCandidate[];
  /** Hook: where a query call's SQL argument is when leading arguments precede it
   *  (Go's `ctx`); absent → the SQL is the first argument. */
  readonly leadingSqlArgument?: (call: SyntaxNode) => { readonly startIndex: number } | null;
}

/** The vocabulary entries a language must declare when it supplies a fact read through them. */
type RequiredEntry = Exclude<keyof LanguageVocabulary, 'dynamicSql' | 'leadingSqlArgument' | 'errorHandlingShape' | 'ownFunctionRows'>;

/**
 * The adapter's vocabulary entry `key`. A language asked for an entry it never
 * declared is a wiring error (its facts declare a kind whose reader needs it),
 * reported loudly; the producer records the file's fact as incomplete.
 *
 * @param adapter - The file's language adapter.
 * @param key - The entry the reader needs.
 * @returns The entry.
 */
export function vocabularyOf<K extends RequiredEntry>(adapter: LanguageAdapter, key: K): NonNullable<LanguageVocabulary[K]> {
  const entry = adapter.vocabulary?.[key];
  if (entry === undefined) {
    throw new Error(`The ${adapter.name} adapter declares no '${key}' vocabulary, but a fact read through it was asked of a ${adapter.name} file: add '${key}' to the adapter's vocabulary.`);
  }
  return entry as NonNullable<LanguageVocabulary[K]>;
}

/**
 * How a language's database receivers are inferred within one file. A language
 * whose receivers resolve across files through its own receiver model (Go's
 * package bindings) has no file-local environment: `fileLocal` is false and its
 * readers return nothing.
 */
export interface ReceiverInference {
  /** Whether receivers resolve through the file's own bindings (a per-file root environment). */
  readonly fileLocal: boolean;
  /** The file's single-file provenance propagation rules. */
  readonly propagationRules: (ast: AST, adapter: LanguageAdapter, sourceCode: string) => PropagationRule[];
  /** The reverse assignment graph: each name to the node assigned to it. */
  readonly assignmentGraph: (ast: AST, adapter: LanguageAdapter, sourceCode: string) => Map<string, ASTNode>;
  /** Each declared interface's field types. */
  readonly interfaceFields: (ast: AST, adapter: LanguageAdapter, sourceCode: string) => Map<string, Map<string, string>>;
  /** The heritage of the class enclosing `node`, or null. */
  readonly enclosingClassHeritage: (ast: AST, adapter: LanguageAdapter, node: ASTNode, sourceCode: string) => string | null;
  /** The names the file imports from a database package, each seeded as provenanced. */
  readonly importSeeds: (ast: AST, adapter: LanguageAdapter) => Map<string, ProvenanceEvidence>;
  /** The names of the functions the file declares, reachable by a bare call. */
  readonly localFunctionNames: (ast: AST, adapter: LanguageAdapter, sourceCode: string) => Set<string>;
  /** What the language's ecosystem proves about imported and ambient names. */
  readonly handleCatalog: HandleCatalog;
}

/**
 * How a SQL argument is forwarded through a function's own parameters: a
 * function whose body sends parameter `i` as SQL is credited at its call sites.
 * Absent → the language forwards no SQL through parameters.
 */
export interface SqlForwarding {
  /** The function's parameter names in order; null for a position that binds no single name. */
  readonly parameterNames: (fn: ASTNode, adapter: LanguageAdapter, sourceCode: string) => (string | null)[];
  /** True when a bare call reaches `fn` by its name (not through a receiver). */
  readonly bareCallable: (fn: ASTNode) => boolean;
  /** The position among `params` that `call` sends as SQL to a handle, or null. */
  readonly sinkParam: (call: ASTNode, params: readonly (string | null)[], adapter: LanguageAdapter, sourceCode: string) => number | null;
  /** True when a bare call may reach a function declared in any file of the
   *  package, not only this file's or an import's: every bare call then carries
   *  its argument readings. */
  readonly packageScoped?: boolean;
  /** The type a method is reached through (`func (s *Store) run(…)` → `Store`),
   *  so a method forwarding its parameter is learned under
   *  {@link methodWrapperKey}; null for a function. Absent: methods are not learned. */
  readonly receiverType?: (fn: ASTNode) => string | null;
  /** The {@link methodWrapperKey} a member call reaches when its receiver's type
   *  is known (`s.run(…)` with `s` a `*Store` → `Store.run`), else null. */
  readonly memberCallKey?: (call: ASTNode) => string | null;
}

/** The name a method wrapper is learned under: its receiver type and its name. */
export function methodWrapperKey(receiverType: string, method: string): string {
  return `${receiverType}.${method}`;
}

/**
 * How the shared function index reads one language's functions: the language
 * finds its functions and its file's imports; the shared reader builds every row.
 */
export interface FunctionIndexer {
  /** The file's import map (local name → module), for resolving its calls; empty when calls resolve another way. */
  importMap(file: ReaderFile): Map<string, ImportMapping>;
  /** The file's import local names, which a function's usedImports are drawn from. */
  importNames(file: ReaderFile): Set<string>;
  /** Every function row of the file, each built by `rowFor`. */
  rows(file: ReaderFile, rowFor: RowFor, importMap: ReadonlyMap<string, ImportMapping>): FunctionIndexFact[];
  /** Hook: a test file's extra reach (components it renders); present when the language's test files run top-level code worth a file-level root. */
  testFileCalls?(file: ReaderFile): string[];
}
