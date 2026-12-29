/**
 * The `functions` index rows for one parsed file — the single producer behind
 * the audit's index write and `index.sync` / `changed`.
 *
 * Every language reads its functions through the same function index the phase
 * rules read ({@link extractFunctionIndex}); a language with its own reader
 * (Lua: qualified names, `---` docs) reads through that. On top of each
 * function this adds what only the index stores: the file's module
 * dependencies, its unused imports, and a component's props, hooks and child
 * elements (from the adapter, where the language has components). Nothing here
 * names a grammar node: imports, identifiers and exports come from the adapter.
 */

import path from 'node:path';
import type { AuditOptions, EnhancedFunctionMetadata, FunctionMetadata } from '../types.js';
import type { ComponentDetail, ImportInfo, LanguageAdapter } from '../languages/types.js';
import type { ReaderFile } from '../languages/readerFile.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import { extractFunctionIndex } from '../languages/readers/functionIndex.js';
import { walkASTNodes } from '../languages/astWalk.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { formatFor } from '../phase/formats.js';

/**
 * One `functions` row as the writers store it: the function's metadata plus
 * the index-only fields a language may supply (complexity, parameters and
 * docs; a component's props, hooks and child elements).
 */
export type FunctionRow = FunctionMetadata & Partial<Pick<EnhancedFunctionMetadata, 'complexity' | 'parameters' | 'returnType' | 'jsDoc'>> & {
  props?: readonly unknown[];
  hooks?: readonly unknown[];
  jsxElements?: readonly string[];
};

/** Options that shape a file's rows. */
export interface FunctionRowOptions {
  unusedImportsConfig?: AuditOptions['unusedImportsConfig'];
}

/**
 * Whether this file's language has `functions` rows at all: its vocabulary
 * reads them, through the function index or its own row reader.
 *
 * @param filePath - The file's path.
 * @returns True when the file's functions are indexed.
 */
export function hasFunctionRows(filePath: string): boolean {
  const vocabulary = LanguageRegistry.getInstance().getAdapterForFile(filePath)?.vocabulary;
  return Boolean(vocabulary?.functionIndex || vocabulary?.ownFunctionRows);
}

/**
 * One parsed file's `functions` rows.
 *
 * @param file - The parsed file.
 * @param options - Unused-import configuration.
 * @returns One row per indexed function, method, arrow or component.
 */
export function functionRows(file: ReaderFile, options: FunctionRowOptions = {}): FunctionRow[] {
  const ownReader = file.adapter.vocabulary?.ownFunctionRows;
  if (ownReader) return ownReader(file.ast, file.file);
  const facts = extractFunctionIndex(file);
  if (facts.length === 0) return [];

  const imports = file.adapter.extractImports(file.ast);
  const dependencies = [...new Set(imports.map((imp) => imp.source).filter((s) => !s.startsWith('.') && !s.startsWith('/')))];
  const unused = unusedImports(file, imports, options.unusedImportsConfig);
  const details = facts.some((f) => f.entityType === 'component') ? componentDetailsByKey(file) : new Map<string, ComponentDetail>();
  const context = `Located in ${path.basename(file.file)}`;
  return facts.map((fact) => rowOf(fact, file.file, dependencies, unused, details.get(`${fact.name}@${fact.line}`), context));
}

/**
 * Parse one file's source and read its `functions` rows, for the paths that
 * index outside an audit (`index.sync`, `changed`'s change detection).
 *
 * @param content - The file's source text.
 * @param filePath - The file's path (selects the adapter).
 * @param options - Unused-import configuration.
 * @returns The file's rows; empty when no adapter reads it or it does not parse.
 */
export async function functionRowsForSource(content: string, filePath: string, options: FunctionRowOptions = {}): Promise<FunctionRow[]> {
  if (!hasFunctionRows(filePath)) return [];
  const adapter: LanguageAdapter | null = LanguageRegistry.getInstance().getAdapterForFile(filePath);
  if (!adapter) return [];
  const ast = await adapter.parse(filePath, content);
  try {
    return functionRows({ file: filePath, format: formatFor(filePath), source: content, ast, adapter }, options);
  } finally {
    ast.dispose?.();
  }
}

/** A function-index fact as an index row, with the index-only fields added. */
function rowOf(
  fact: FunctionIndexFact,
  filePath: string,
  dependencies: string[],
  unused: string[],
  detail: ComponentDetail | undefined,
  context: string,
): FunctionRow {
  const component = fact.entityType === 'component';
  const componentFields = detail
    ? { ...(detail.props ? { props: detail.props } : {}), ...(detail.hooks ? { hooks: detail.hooks } : {}), ...(detail.jsxElements ? { jsxElements: detail.jsxElements } : {}) }
    : {};
  return {
    name: fact.name,
    filePath,
    lineNumber: fact.line,
    startLine: fact.line,
    endLine: fact.endLine,
    language: fact.language,
    dependencies,
    purpose: component ? `React ${fact.componentType} component` : `Function ${fact.name} implementation`,
    context,
    body: fact.body ?? undefined,
    ...(fact.doc ? { jsDoc: { description: fact.doc } } : {}),
    complexity: fact.complexity,
    ...(fact.parameters ? { parameters: fact.parameters } : {}),
    ...(fact.returnType ? { returnType: fact.returnType } : {}),
    ...componentFields,
    metadata: {
      entityType: fact.entityType,
      componentType: fact.componentType,
      kind: fact.entityType,
      isExported: fact.isExported,
      complexity: fact.complexity,
      functionCalls: fact.functionCalls,
      ...(fact.callSites.length > 0 ? { callSites: fact.callSites } : {}),
      usedImports: fact.usedImports,
      errorHandlingShape: fact.errorHandlingShape,
      ...(unused.length > 0 ? { unusedImports: unused } : {}),
      dependencies,
      ...(fact.receiver ? { receiver: fact.receiver } : {}),
      ...componentFields,
    },
  };
}

/** The adapter's component details for the file, keyed `name@line`. */
function componentDetailsByKey(file: ReaderFile): Map<string, ComponentDetail> {
  const details = file.adapter.componentDetails?.(file.ast, file.source, file.file) ?? [];
  return new Map(details.map((d) => [`${d.name}@${d.line}`, d]));
}

/**
 * The file's imported names it never references: no token outside the import
 * statements spells the name (a value, a type, an element, a re-export), and
 * no export names it. A token is any leaf of the tree, so a name used only in
 * a type position counts as used; a property spelled the same also does, which
 * errs toward keeping an import, never toward flagging a used one.
 * Type-only imports count only when configured; names matching an ignore
 * pattern never count. Empty for a language whose adapter reports no import
 * names (an import that binds nothing is never unused).
 */
function unusedImports(file: ReaderFile, imports: readonly ImportInfo[], config: FunctionRowOptions['unusedImportsConfig']): string[] {
  const candidates = imports
    .filter((imp) => config?.includeTypeOnlyImports || !imp.isTypeOnly)
    .flatMap((imp) => imp.specifiers.map((s) => s.alias ?? s.name))
    .filter((name) => name && name !== '*');
  if (candidates.length === 0) return [];
  const names = new Set(candidates);
  const spans = imports.map((imp) => [imp.location.start.line, imp.location.end.line] as const);
  const inImport = (line: number) => spans.some(([a, b]) => line >= a && line <= b);
  const used = new Set<string>();
  walkASTNodes(file.ast.root, (n) => {
    if ((n.children?.length ?? 0) > 0 || inImport(n.location.start.line)) return;
    const text = file.adapter.getNodeText(n, file.source);
    if (names.has(text)) used.add(text);
  });
  for (const exp of file.adapter.extractExports(file.ast)) used.add(exp.local ?? exp.name);
  const ignore = (config?.ignorePatterns ?? []).map((p) => new RegExp(p));
  return [...new Set(candidates)].filter((name) => !used.has(name) && !ignore.some((re) => re.test(name)));
}
