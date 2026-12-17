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

import type { AstFile, FunctionIndexFact } from './types.js';
import {
  walkAST,
  isExported,
  getNodeText,
  getFieldNode,
  getLineAndColumn,
  calculateComplexity,
  getFunctionBody,
} from '../languages/adapterBridge.js';
import { buildImportMap, extractIdentifierUsage } from '../utils/dependencyExtractor.js';
import { getImportsDetailed } from '../utils/astUtils.js';
import { isReactComponent, detectComponentType, getComponentName } from '../utils/reactDetection.js';
import { getLanguageFromPath } from '../utils/fileDiscovery.js';
import type { ASTNode } from '../languages/types.js';
import { findNodeOfKindByLocation } from '../languages/locationIndex.js';
import { declaredFunctionCalls } from './localCallees.js';
import { buildGoImportMap } from '../languages/go/goResolution.js';
import { goDeferredReleases } from '../languages/go/goDeferredReleases.js';
import { callDischarges } from './callDischarges.js';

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
    functionCalls: [...new Set(calls.map((c) => c.callee))],
    usedImports,
    deferredReleases: lang === 'go' ? goDeferredReleases(node, importNames) : [],
    callDischarges: callDischarges(node, sourceCode, calls, importNames),
    language: lang,
  };
}

/**
 * Extract every function/method/component from one parsed file.
 *
 * @param file - The parsed file whose functions are indexed.
 * @returns One `FunctionIndexFact` per function, arrow, or React component.
 */
export function extractFunctionIndex(file: AstFile): FunctionIndexFact[] {
  const root = file.ast.root;
  const filePath = file.file;
  const sourceCode = file.source;

  const lang = getLanguageFromPath(filePath);
  if (lang === 'go') return extractGoFunctionIndex(file);
  if (lang !== 'typescript' && lang !== 'javascript') return [];

  const importMap = buildImportMap(root, sourceCode);
  // Item 4 2b — the import local-name set `extractIdentifierUsage` keys on,
  // built once per file from `getImportsDetailed` exactly as `functionScanner.ts`
  // builds it (`new Set(detailedImports.map(imp => imp.localName))`).
  const importNames = new Set(getImportsDetailed(root, sourceCode).map((imp) => imp.localName));
  const scanCtx = { filePath, sourceCode, lang, importMap, importNames };
  const entries: FunctionIndexFact[] = [];

  // Pass 1 — named function declarations and class methods.
  walkAST(root, (node) => {
    if (node.type === 'function_declaration') {
      const name = nodeName(node, sourceCode);
      if (!name) return;
      entries.push(row(node, name, 'function', null, scanCtx));
    } else if (node.type === 'method_definition') {
      // Methods are NOT in the legacy `functions` table. The legacy
      // `createFunctionIndexVisitor` resolved a method's name with
      // `node.children.find(c => c.type === 'identifier')`, but a
      // `method_definition`'s name field is a `property_identifier`, so the
      // match always failed and the method was skipped. Re-homing that behavior
      // means the `function-index` fact omits methods too — a method that reached
      // the phase fact but not the DB index would over-fire the function-index-
      // servable conventions rules (see §13 error-handling divergence).
      return;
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
  const hasReactImport = [...importMap.values()].some((v) => v.modulePath === 'react');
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
 * Go's function index: every function and method the adapter reads (Go code
 * lives mostly in methods, so unlike the TypeScript pass, methods are rows).
 * Export state is Go's capitalisation, from the adapter. usedImports are the
 * imported package names the function references (`fmt` in `fmt.Println`).
 */
function extractGoFunctionIndex(file: AstFile): FunctionIndexFact[] {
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
