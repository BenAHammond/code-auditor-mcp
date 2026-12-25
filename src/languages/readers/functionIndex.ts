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

import { detectErrorHandlingShape } from './errorHandlingShape.js';
import type { ReaderFile } from '../readerFile.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import {
  getLineAndColumn,
} from '../adapterBridge.js';
import { isExported } from '../typescript/tsDeclarations.js';
import { buildImportMap, getImportsDetailed } from '../typescript/importMap.js';
import { walkASTNodes } from '../astWalk.js';
import { tsFunctionIndex, tsRenderedComponents } from '../typescript/functionIndexWalk.js';
import { getLanguageFromPath } from '../../utils/fileDiscovery.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import { findNodeOfKindByLocation } from '../locationIndex.js';
import { declaredFunctionCalls } from './localCallees.js';
import { buildGoImportMap } from '../go/goResolution.js';
import { callDischarges } from './callDischarges.js';
import { GO_FUNCTION_ROW_SYNTAX } from '../go/functionRowSyntax.js';
import { TS_FUNCTION_ROW_SYNTAX } from '../typescript/functionRowSyntax.js';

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
  /** Whether the declaration is part of the module's exports, when the caller has not said. */
  isExported(node: ASTNode): boolean;
}

/** Each language's row syntax; a language with none of its own is read as TypeScript. */
const ROW_SYNTAX: Readonly<Record<string, FunctionRowSyntax>> = { go: GO_FUNCTION_ROW_SYNTAX };

/** Languages whose error-handling shape detectErrorHandlingShape reads. */
const ERROR_HANDLING_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'javascript', 'go']);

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
    importMap: ReturnType<typeof buildImportMap>;
    importNames: Set<string>;
    adapter: LanguageAdapter;
  },
  exported?: boolean,
): FunctionIndexFact {
  const { filePath, sourceCode, lang, importMap, importNames } = ctx;
  const syntax = ROW_SYNTAX[lang] ?? TS_FUNCTION_ROW_SYNTAX;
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
  return {
    file: filePath,
    name,
    line,
    endLine: node.location.end.line,
    entityType,
    componentType,
    isExported: exported ?? syntax.isExported(node),
    // The language's own count: the one solid/method-complexity reads.
    complexity: ctx.adapter.getComplexity(node),
    body: body ?? null,
    errorHandlingShape: ERROR_HANDLING_LANGUAGES.has(lang) ? detectErrorHandlingShape(body, lang) : null,
    functionCalls: [...new Set(calls.map((c) => c.callee))],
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

/** The per-file context `row` reads. The import local-name set is the one
 *  `usedImportNames` keys on (Item 4 2b), built once per file from
 *  `getImportsDetailed` exactly as `functionScanner.ts` builds it. */
function scanContext(file: ReaderFile, lang: string): Parameters<typeof row>[4] {
  const root = file.ast.root;
  return {
    filePath: file.file,
    sourceCode: file.source,
    lang,
    importMap: buildImportMap(root, file.source),
    importNames: new Set(getImportsDetailed(root, file.source).map((imp) => imp.localName)),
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
  const lang = getLanguageFromPath(file.file);
  const extract = FUNCTION_INDEXERS[lang];
  return extract ? extract(file, lang) : [];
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
 * @returns The file-level root, or nothing for a language without one.
 */
export function extractTestFileRoot(file: ReaderFile): FunctionIndexFact[] {
  const lang = getLanguageFromPath(file.file);
  if (!TEST_FILE_ROOT_LANGUAGES.has(lang)) return [];
  const root = file.ast.root;
  const entry = row(root, '<test file>', 'function', null, scanContext(file, lang), false);
  // A rendered component is used, not called: `render(<Price n={2} />)` reaches
  // `Price` the way `priceOf(2)` reaches `priceOf`.
  return [{ ...entry, functionCalls: [...new Set([...entry.functionCalls, ...tsRenderedComponents(root, file.source)])] }];
}

/**
 * Go's function index: every function and method the adapter reads (Go code
 * lives mostly in methods, so unlike the TypeScript pass, methods are rows).
 * Export state is Go's capitalisation, from the adapter. usedImports are the
 * imported package names the function references (`fmt` in `fmt.Println`).
 */
function extractGoFunctionIndex(file: ReaderFile): FunctionIndexFact[] {
  const { ast, adapter, source } = file;
  const importNames = new Set(buildGoImportMap(ast, adapter).keys());
  const ctx = { filePath: file.file, sourceCode: source, lang: 'go', importMap: new Map(), importNames, adapter };
  const out: FunctionIndexFact[] = [];
  for (const fn of adapter.extractFunctions(ast)) {
    const node = findNodeOfKindByLocation(ast.root, fn.location.start, (n) => adapter.isFunction(n));
    if (!node) continue;
    out.push(row(node, fn.name, fn.isMethod ? 'method' : 'function', null, ctx, fn.isExported));
  }
  return out;
}

/** TypeScript / JavaScript: the language's walk, rows built here. */
function tsIndex(file: ReaderFile, lang: string): FunctionIndexFact[] {
  const ctx = scanContext(file, lang);
  const importsReact = [...ctx.importMap.values()].some((v) => v.modulePath === 'react');
  return tsFunctionIndex(file, (node, name, entityType, componentType, exported) => row(node, name, entityType, componentType, ctx, exported), importsReact);
}

/** Each language's function indexer; a language with none is not indexed. */
const FUNCTION_INDEXERS: Readonly<Record<string, (file: ReaderFile, lang: string) => FunctionIndexFact[]>> = {
  go: (file) => extractGoFunctionIndex(file),
  typescript: tsIndex,
  javascript: tsIndex,
};

/**
 * Whether the function index reads this language's functions.
 *
 * @param language - The language id.
 * @returns True when the language has a function indexer.
 */
export function indexesFunctions(language: string): boolean {
  return language in FUNCTION_INDEXERS;
}

/** Languages whose test files run top-level code worth a file-level root (describe/it at module scope). */
const TEST_FILE_ROOT_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'javascript']);
