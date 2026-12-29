/**
 * Spec 68 §3.2 — the `function-index` FileProcessor extraction.
 *
 * Re-homes the function/method/component extraction from
 * `createFunctionIndexVisitor` (pipelineAdapters.ts) as a pure per-file
 * processor. The visitor did three jobs: extract function rows, emit DB
 * `indexFacts` (import_specifiers, function_calls rebuild), and extract
 * imports/exports for the invariants/conventions layers. The processor keeps
 * only the function-row extraction — the other two jobs belong to other facts,
 * and §3.2 is "one fact kind per producer". The DB-assigned `id` is dropped: a
 * function's identity is `(file, name, line)`, which is what the diff-scoped
 * content hash keys on.
 *
 * The three passes mirror the visitor exactly: (1) `function_declaration` and
 * `method_definition`, (2) `variable_declarator` → `arrow_function`, (3) React
 * component detection (which upgrades an existing pass-1/2 entry to
 * `entityType: 'component'` or appends a new one for class / wrapper
 * components).
 */

import type { ReaderFile } from '../readerFile.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import {
  getLineAndColumn,
} from '../adapterBridge.js';
import { walkASTNodes } from '../astWalk.js';
import { getLanguageFromPath } from '../../utils/fileDiscovery.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import { declaredFunctionCalls } from './localCallees.js';
import { callDischarges } from './callDischarges.js';
import { vocabularyOf, type FunctionIndexer } from '../vocabulary.js';
import type { ImportMapping } from '../../types.js';

/** Builds one function row from a function-like node; `exported` defaults to the node's own export status. */
export type RowFor = (
  node: ASTNode,
  name: string,
  entityType: FunctionIndexFact['entityType'],
  componentType: string | null,
  exported?: boolean,
) => FunctionIndexFact;

/** What a function row asks of the function's language beyond the shared walks. */
export interface FunctionRowSyntax {
  /** The method's receiver, or null (a language without receivers always answers null). */
  receiver(node: ASTNode): FunctionIndexFact['receiver'] | null;
  /** The function's typed locals, or null when the language records none. */
  locals(node: ASTNode): FunctionIndexFact['goLocals'] | null;
  /** The line after which a held value goes unchecked, or null. */
  heldValueLine(node: ASTNode): number | null;
  /** Releases the function defers (Go `defer x.Close()`); empty when the language has no defer. */
  deferredReleases(node: ASTNode, importNames: Set<string>): FunctionIndexFact['deferredReleases'];
  /** Whether the node is a call. */
  isCall(node: ASTNode): boolean;
  /** The leftmost name of a call's member callee (`tx.Commit()` → `tx`); null for a bare call or a non-name root. */
  callReceiverRoot(call: ASTNode, sourceCode: string): string | null;
  /** The names a call's result is bound to (`tx, _ := Begin()` → `tx`), skipping `_`; empty when it is not bound. */
  callResultNames(call: ASTNode, sourceCode: string): string[];
  /** The function's statement-body text, or undefined for a bodiless declaration or an expression body. */
  bodyText(node: ASTNode, sourceCode: string): string | undefined;
  /** The error-handling shape of the function's statement body, read on the
   *  file's own parse (readers/errorHandlingShape.ts names the shapes); null
   *  without a body, without error handling, or for a language without shapes. */
  errorHandlingShape(node: ASTNode): string | null;
  /** Whether the declaration is part of the module's exports, when the caller has not said. */
  isExported(node: ASTNode): boolean;
  /** The names a declaration exported only through its file's export clause is
   *  exported under (`export { get_user as getUser }`); absent otherwise. */
  exportedAs?(node: ASTNode): string[] | undefined;
}



/** The callees named only by calls after `line`. */
function onlyAfter(calls: ReadonlyArray<{ callee: string; line: number }>, line: number): string[] {
  const before = new Set(calls.filter((c) => c.line <= line).map((c) => c.callee));
  return [...new Set(calls.map((c) => c.callee))].filter((callee) => !before.has(callee));
}

/** Build one function-row fact from a function-like node. `exportedNode` is the
 *  node whose export status to read (the arrow's `variable_declarator`, not the
 *  arrow itself — matches the visitor's `isExported(node)` target). */
function row(
  node: ASTNode,
  name: string,
  entityType: FunctionIndexFact['entityType'],
  componentType: string | null,
  ctx: {
    filePath: string;
    sourceCode: string;
    lang: string;
    importMap: Map<string, ImportMapping>;
    importNames: Set<string>;
    adapter: LanguageAdapter;
  },
  exported?: boolean,
): FunctionIndexFact {
  const { filePath, sourceCode, lang, importMap, importNames } = ctx;
  const syntax = vocabularyOf(ctx.adapter, 'functionRow');
  const { line } = getLineAndColumn(node);
  const body = syntax.bodyText(node, sourceCode);
  // A bare call of a parameter or local (`cancel()`) calls a function value,
  // not the declared function that happens to share its name.
  const calls = declaredFunctionCalls(node, sourceCode, importMap, ctx.adapter);
  // Item 4 2b — the phase-parse equivalent of `functions.used_imports`: the
  // file's import local names the function's node references, in first-use order.
  const receiver = syntax.receiver(node);
  const locals = syntax.locals(node);
  const missAfter = syntax.heldValueLine(node);
  const usedImports = usedImportNames(node, ctx.adapter, sourceCode, importNames);
  const doc = ctx.adapter.getDocumentation(node);
  return {
    file: filePath,
    name,
    line,
    endLine: node.location.end.line,
    entityType,
    componentType,
    isExported: exported ?? syntax.isExported(node),
    ...withExportedAs(syntax.exportedAs?.(node)),
    // The language's own count: the one solid/method-complexity reads.
    complexity: ctx.adapter.getComplexity(node),
    body: body ?? null,
    parameters: ctx.adapter.functionParameters(node),
    ...withReturnType(ctx.adapter.functionReturnType?.(node)),
    ...(doc ? { doc } : {}),
    errorHandlingShape: syntax.errorHandlingShape(node),
    functionCalls: [...new Set(calls.map((c) => c.callee))],
    callSites: calls.map((c) => ({ callee: c.callee, line: c.line })).sort((a, b) => a.line - b.line),
    usedImports,
    deferredReleases: syntax.deferredReleases(node, importNames),
    callDischarges: callDischarges(node, sourceCode, calls, importNames, syntax),
    ...(receiver ? { receiver } : {}),
    ...(locals ? { goLocals: locals } : {}),
    ...(missAfter ? { onMiss: { after: missAfter, calls: onlyAfter(calls, missAfter) } } : {}),
    language: lang,
  };
}

/**
 * The import local names a node references, in first-use order: every name
 * reference (`adapter.isIdentifier`) under the node whose text is one of the
 * file's import names. Language-neutral: the adapter decides what a name
 * reference is (a type name, property name or keyword is not one).
 *
 * @param node - The function (or file) node to scan.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param importNames - The file's import local names.
 * @returns The referenced import names, each once, in first-use order.
 */
function usedImportNames(node: ASTNode, adapter: LanguageAdapter, sourceCode: string, importNames: ReadonlySet<string>): string[] {
  const used = new Set<string>();
  if (importNames.size === 0) return [];
  walkASTNodes(node, (n) => {
    if (!adapter.isIdentifier(n)) return;
    const name = adapter.getNodeText(n, sourceCode);
    if (importNames.has(name)) used.add(name);
  });
  return [...used];
}

/** The per-file context `row` reads: the file's import map and import local
 *  names (which `usedImportNames` keys on), from the language's indexer. */
/** `exportedAs` only when the declaration is exported under clause names. */
function withExportedAs(names: string[] | undefined): { exportedAs?: string[] } {
  return names ? { exportedAs: names } : {};
}

/** The fact's `returnType` field: absent when the function declares none. */
function withReturnType(type: string | undefined): { returnType?: string } {
  return type ? { returnType: type } : {};
}

function scanContext(file: ReaderFile, lang: string, indexer: FunctionIndexer): Parameters<typeof row>[4] {
  return {
    filePath: file.file,
    sourceCode: file.source,
    lang,
    importMap: indexer.importMap(file),
    importNames: indexer.importNames(file),
    adapter: file.adapter,
  };
}

/**
 * Extract every function/method/component from one parsed file.
 *
 * @param file - The parsed file whose functions are indexed.
 * @returns One `FunctionIndexFact` per function, arrow, or React component.
 */
export function extractFunctionIndex(file: ReaderFile): FunctionIndexFact[] {
  const indexer = file.adapter.vocabulary?.functionIndex;
  if (!indexer) return [];
  const ctx = scanContext(file, getLanguageFromPath(file.file), indexer);
  return indexer.rows(file, (node, name, entityType, componentType, exported) => row(node, name, entityType, componentType, ctx, exported), ctx.importMap);
}

/**
 * The reach roots of one TypeScript/JavaScript test file: a single file-level
 * entry carrying every call the file makes. A jest/vitest/mocha test body is an
 * anonymous callback (`it('…', () => priceOf(2))`), which the function index
 * never rows, so without this a test file supplies no root and every function
 * it calls reads as unreached. The entry is named after no declared function
 * (`<test file>`), so no call resolves to it; it is a walk root only.
 *
 * @param file - The parsed test file.
 * @returns The file-level root, or nothing for a language without one (its indexer has no `testFileCalls`).
 */
export function extractTestFileRoot(file: ReaderFile): FunctionIndexFact[] {
  const indexer = file.adapter.vocabulary?.functionIndex;
  if (!indexer?.testFileCalls) return [];
  const entry = row(file.ast.root, '<test file>', 'function', null, scanContext(file, getLanguageFromPath(file.file), indexer), false);
  return [{ ...entry, functionCalls: [...new Set([...entry.functionCalls, ...indexer.testFileCalls(file)])] }];
}
