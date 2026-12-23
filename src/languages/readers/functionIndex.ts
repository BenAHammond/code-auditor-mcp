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
  walkAST,
  isExported,
  getNodeText,
  getFieldNode,
  getLineAndColumn,
  calculateComplexity,
  getFunctionBody,
} from '../adapterBridge.js';
import { buildImportMap, extractIdentifierUsage } from '../dependencyExtractor.js';
import { getImportsDetailed } from '../astUtils.js';
import { isReactComponent, detectComponentType, getComponentName } from '../typescript/reactDetection.js';
import { getLanguageFromPath } from '../../utils/fileDiscovery.js';
import type { ASTNode } from '../types.js';
import { findNodeOfKindByLocation } from '../locationIndex.js';
import { declaredFunctionCalls } from './localCallees.js';
import { buildGoImportMap } from '../go/goResolution.js';
import { callDischarges } from './callDischarges.js';
import { GO_FUNCTION_ROW_SYNTAX } from '../go/functionRowSyntax.js';
import { tsClassMethod } from '../typescript/tsClassMethod.js';
import { TS_FUNCTION_ROW_SYNTAX } from '../typescript/functionRowSyntax.js';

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
  /** The leftmost name of a call's member callee (`tx.Commit()` → `tx`); null for a bare call or a non-name root. */
  callReceiverRoot(call: ASTNode, sourceCode: string): string | null;
  /** The names a call's result is bound to (`tx, _ := Begin()` → `tx`), skipping `_`; empty when it is not bound. */
  callResultNames(call: ASTNode, sourceCode: string): string[];
}

/** Each language's row syntax; a language with none of its own is read as TypeScript. */
const ROW_SYNTAX: Readonly<Record<string, FunctionRowSyntax>> = { go: GO_FUNCTION_ROW_SYNTAX };

/** Languages whose error-handling shape detectErrorHandlingShape reads. */
const ERROR_HANDLING_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'javascript', 'go']);

/** A function/method node's name — `name` field first (works for both
 *  `function_declaration` and `method_definition`, whose name is a
 *  `property_identifier`, not an `identifier`), then the identifier children.
 *  Mirrors `clNodeName` in pipelineAdapters.ts. */
function nodeName(node: ASTNode, sourceCode: string): string | undefined {
  const field = getFieldNode(node, 'name');
  if (field) {
    const text = getNodeText(field, sourceCode);
    if (text) return text;
  }
  const id = node.children?.find((c) => c.type === 'identifier')
    ?? node.children?.find((c) => c.type === 'property_identifier');
  return id ? getNodeText(id, sourceCode) : undefined;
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
    importMap: ReturnType<typeof buildImportMap>;
    importNames: Set<string>;
  },
  exported: boolean = isExported(node),
): FunctionIndexFact {
  const { filePath, sourceCode, lang, importMap, importNames } = ctx;
  const { line } = getLineAndColumn(node);
  const body = getFunctionBody(node, sourceCode);
  // A bare call of a parameter or local (`cancel()`) calls a function value,
  // not the declared function that happens to share its name.
  const calls = declaredFunctionCalls(node, sourceCode, importMap);
  // Item 4 2b — the phase-parse equivalent of `functions.used_imports`. Same
  // derivation as `functionScanner.ts` (the sync path that used to be the only
  // writer of that column): the identifier-usage walk over the function's full
  // node, keyed by the file's import local names. `extractIdentifierUsage` keys
  // its map on the imported local name, so `.keys()` is the used-import list in
  // first-use order.
  const syntax = ROW_SYNTAX[lang] ?? TS_FUNCTION_ROW_SYNTAX;
  const receiver = syntax.receiver(node);
  const locals = syntax.locals(node);
  const missAfter = syntax.heldValueLine(node);
  const usedImports = Array.from(extractIdentifierUsage(node, sourceCode, importNames).keys());
  return {
    file: filePath,
    name,
    line,
    endLine: node.location.end.line,
    entityType,
    componentType,
    isExported: exported,
    complexity: calculateComplexity(node),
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

/** The per-file context `row` reads. The import local-name set is the one
 *  `extractIdentifierUsage` keys on (Item 4 2b), built once per file from
 *  `getImportsDetailed` exactly as `functionScanner.ts` builds it. */
function scanContext(file: ReaderFile, lang: string): Parameters<typeof row>[4] {
  const root = file.ast.root;
  return {
    filePath: file.file,
    sourceCode: file.source,
    lang,
    importMap: buildImportMap(root, file.source),
    importNames: new Set(getImportsDetailed(root, file.source).map((imp) => imp.localName)),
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

/** TypeScript / JavaScript functions, arrows, class methods and React components. */
function tsFunctionIndex(file: ReaderFile, lang: string): FunctionIndexFact[] {
  const root = file.ast.root;
  const filePath = file.file;
  const sourceCode = file.source;

  const scanCtx = scanContext(file, lang);
  const entries: FunctionIndexFact[] = [];

  // Pass 1 — named function declarations and class methods.
  walkAST(root, (node) => {
    if (node.type === 'function_declaration') {
      const name = nodeName(node, sourceCode);
      if (!name) return;
      entries.push(row(node, name, 'function', null, scanCtx));
    } else if (node.type === 'method_definition') {
      // A class method is a row, named by the method and carrying its class as
      // the receiver, so a call through `this` follows it (as a Go method does).
      // It is not a module export — the module exports the class — so the
      // export-reading rules (naming, export-shape) never count it.
      const method = tsClassMethod(node);
      if (!method) return;
      const entry = row(node, method.name, 'method', null, scanCtx, false);
      entries.push({ ...entry, receiver: { name: 'this', type: method.owner } });
    }
  });

  // Pass 2 — arrow functions assigned to variables. The export status is read
  // from the `variable_declarator`, not the arrow (matches the visitor).
  walkAST(root, (node) => {
    if (node.type !== 'variable_declarator') return;
    const nameNode = node.children?.find((c) => c.type === 'identifier');
    const arrowFunc = node.children?.find((c) => c.type === 'arrow_function');
    if (!nameNode || !arrowFunc) return;
    const name = getNodeText(nameNode, sourceCode);
    if (!name) return;
    entries.push(row(arrowFunc, name, 'function', null, scanCtx, isExported(node)));
  });

  // Pass 3 — React component detection. Upgrade an existing entry (function /
  // arrow declared with the component's name) or append a new one (class
  // component, function_expression, memo/forwardRef wrapper).
  const hasReactImport = [...scanCtx.importMap.values()].some((v) => v.modulePath === 'react');
  if (
    filePath.endsWith('.tsx') ||
    filePath.endsWith('.jsx') ||
    (filePath.endsWith('.js') && hasReactImport)
  ) {
    walkAST(root, (node) => {
      if (!isReactComponent(node, sourceCode)) return;
      const ct = detectComponentType(node, sourceCode);
      if (!ct) return;
      const cName = getComponentName(node, sourceCode);
      if (!cName || cName === 'AnonymousComponent') return;

      const existing = entries.find((f) => f.name === cName);
      if (existing) {
        existing.entityType = 'component';
        existing.componentType = ct;
      } else {
        entries.push(row(node, cName, 'component', ct, scanCtx));
      }
    });
  }

  return entries;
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
  return [{ ...entry, functionCalls: [...new Set([...entry.functionCalls, ...renderedComponents(root, file.source)])] }];
}

/** The capitalised JSX element names a tree renders (`<Price/>`, `<Price>`). */
function renderedComponents(root: ASTNode, sourceCode: string): string[] {
  const names: string[] = [];
  walkAST(root, (node) => {
    if (node.type !== 'jsx_self_closing_element' && node.type !== 'jsx_opening_element') return;
    const tag = node.children?.find((c) => c.type === 'identifier' || c.type === 'member_expression');
    const name = tag ? getNodeText(tag, sourceCode).split('.').pop() : undefined;
    if (name && /^[A-Z]/.test(name)) names.push(name);
  });
  return names;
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
  const ctx = { filePath: file.file, sourceCode: source, lang: 'go', importMap: new Map(), importNames };
  const out: FunctionIndexFact[] = [];
  for (const fn of adapter.extractFunctions(ast)) {
    const node = findNodeOfKindByLocation(ast.root, fn.location.start, (n) => adapter.isFunction(n));
    if (!node) continue;
    out.push(row(node, fn.name, fn.isMethod ? 'method' : 'function', null, ctx, fn.isExported));
  }
  return out;
}

/** Each language's function indexer; a language with none is not indexed. */
const FUNCTION_INDEXERS: Readonly<Record<string, (file: ReaderFile, lang: string) => FunctionIndexFact[]>> = {
  go: (file) => extractGoFunctionIndex(file),
  typescript: tsFunctionIndex,
  javascript: tsFunctionIndex,
};

/** Languages whose test files run top-level code worth a file-level root (describe/it at module scope). */
const TEST_FILE_ROOT_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'javascript']);
