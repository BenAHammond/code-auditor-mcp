/**
 * Pipeline adapter factories (Spec 24).
 *
 * Each factory converts an existing analyzer into a Stage2Visitor,
 * Stage3Reducer, or Stage4Reducer for the pipeline. Lazy-loads analyzer
 * classes via dynamic import() to avoid circular dependency issues.
 *
 * Key patterns:
 *   - Per-file (solid, data-access, doc, schema): wrap analyzeAST()
 *   - React: wraps scanFile() per file, accumulates scan results →
 *     factory returns { visitor, finalizeCrossComponent }
 *   - DB-based (styles, conventions, cross-domain): reducers call
 *     analyzer.analyze([]) with rawDb injected through config
 *   - Invariants: Stage 3 reducer — receives full file list, runs rule engine
 */

import { mayHoldJsx } from './languages/jsx.js';
import { resolvesReceiversByPackage } from './languages/policies.js';
import { declaredFunctionCalls } from './languages/readers/localCallees.js';
import { createHash } from 'crypto';
import path from 'path';
import { MIGRATED_RULES } from './phase/rules/registry.js';
import type {
  IndexHandle,
  IndexFactsEntry,
  Stage2Visitor,
  Stage3Reducer,
  Stage4Reducer,
  Violation,
  VisitorContext,
  ReducerContext,
  CoverageDiagnostic,
} from './types.js';
import type { AST, ASTNode, LanguageAdapter } from './languages/types.js';
import { collectLuaFunctions, luaDocTagRecord } from './languages/lua/luaSyntax.js';
import { readLuaModule, luaFunctionGraphMetadata } from './languages/lua/luaModules.js';
import { getRawNode } from './languages/tree-sitter/rawNode.js';
import { TYPESCRIPT_EXTENSIONS, JAVASCRIPT_EXTENSIONS, getLanguageFromPath } from './utils/fileDiscovery.js';
import { computeContentHash } from './utils/contentHash.js';
import { extensionsSupplying } from './phase/formatExtensions.js';
import {
  walkAST,
  isExported,
  hasModifier,
  getNodeName,
  getNodeText,
  getFieldNode,
  getLineAndColumn,
  calculateComplexity,
  getFunctionBody,
} from './languages/adapterBridge.js';
import {
  buildImportMap,
} from './languages/dependencyExtractor.js';
import { classifyImportSpecifier, DEFAULT_VIRTUAL_MODULES } from './graph/importClassification.js';
import {
  isReactComponent,
  detectComponentType,
  getComponentName,
} from './languages/typescript/reactDetection.js';
import {
  findTableReferences,
  checkNamingConventions,
  checkQueryPatterns,
  checkSQLInjection,
} from './analyzers/universal/schema/codeAnalysis.js';
import {
  passesFileGate,
  extractTablesFromRegistry,
} from './analyzers/universal/schema/discovery.js';
import { buildBindingEnv, type RootResolutionEnv } from './languages/provenance/receiverRoot.js';
import type { CrossLanguageEntity } from './facts/crossLanguage.js';
import type { Dialect } from './facts/sql.js';
import { harvestDefinedClasses } from './languages/css/definedClasses.js';
import { classifyExportKind } from './conventions/conventionMiner.js';

// ── Rule ID helpers ──────────────────────────────────────────────────────────

function getRuleIdsFor(name: string): string[] {
  return MIGRATED_RULES.filter((r) => r.analyzer === name).map((r) => r.id);
}

// ── Lazy import singleton ────────────────────────────────────────────────────

function lazySingleton<T>(loader: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | null = null;
  return () => {
    if (!promise) promise = loader();
    return promise;
  };
}

// ── Function-Index visitor (infrastructure) ──────────────────────────────────
// Always-on Stage 2 visitor that populates the `functions` table with
// per-file definitions so the conventions and cross-domain reducers have data
// to mine — even on a cold run with no prior `index sync`.
// The function_calls table is rebuilt post-pipeline after functions rows have
// their auto-increment IDs assigned.

/**
 * A single function/method/component row destined for the `functions` index
 * table. Built by `createFunctionIndexVisitor` from an ASTNode; the inline
 * anonymous record this replaced is now a named type so it can be referenced
 * without re-declaring the 9-field shape.
 */
export interface FunctionIndexEntry {
  name: string;
  line: number;
  endLine: number;
  entityType: string;
  componentType: string | null;
  isExported: boolean;
  complexity: number;
  body: string | undefined;
  functionCalls: string[];
}

/**
 * Collect function/method/component entries from an AST in three passes:
 * (1) named function declarations and methods, (2) arrow functions assigned
 * to variables, (3) React component detection. Returns the deduplicated list
 * of `FunctionIndexEntry` rows destined for the `functions` index table.
 */
function collectFunctionEntries(
  root: ASTNode,
  sourceCode: string,
  importMap: Map<string, any>,
  filePath: string,
  adapter: LanguageAdapter
): FunctionIndexEntry[] {
  const fnEntries: FunctionIndexEntry[] = [];

  // Pass 1 — named function declarations and methods
  walkAST(root, (node) => {
    if (node.type === 'function_declaration') {
      const nameNode = node.children?.find((c) => c.type === 'identifier');
      if (!nameNode) return;
      const name = getNodeText(nameNode, sourceCode);
      if (!name) return;

      const { line } = getLineAndColumn(node);
      const endLine = node.location.end.line;
      const body = getFunctionBody(node, sourceCode);
      const calls = declaredFunctionCalls(node, sourceCode, importMap, adapter);
      const callNames = [...new Set(calls.map((c) => c.callee))];

      fnEntries.push({
        name,
        line,
        endLine,
        entityType: 'function',
        componentType: null,
        isExported: isExported(node),
        complexity: calculateComplexity(node),
        body,
        functionCalls: callNames,
      });
    }

    // Class methods
    if (node.type === 'method_definition') {
      const nameNode = node.children?.find((c) => c.type === 'identifier');
      if (!nameNode) return;
      const methodName = getNodeText(nameNode, sourceCode);
      if (!methodName) return;

      // Walk up to find class name
      let parent = (node as any).parent;
      let className = 'AnonymousClass';
      while (parent) {
        if (parent.type === 'class_declaration') {
          const cn = parent.children?.find((c: any) => c.type === 'identifier');
          if (cn) className = getNodeText(cn, sourceCode);
          break;
        }
        parent = parent.parent;
      }

      const { line } = getLineAndColumn(node);
      const endLine = node.location.end.line;
      const body = getFunctionBody(node, sourceCode);
      const calls = declaredFunctionCalls(node, sourceCode, importMap, adapter);
      const callNames = [...new Set(calls.map((c) => c.callee))];

      fnEntries.push({
        name: `${className}.${methodName}`,
        line,
        endLine,
        entityType: 'method',
        componentType: null,
        isExported: isExported(node),
        complexity: calculateComplexity(node),
        body,
        functionCalls: callNames,
      });
    }
  });

  // Pass 2 — arrow functions assigned to variables
  walkAST(root, (node) => {
    if (node.type !== 'variable_declarator') return;
    const nameNode = node.children?.find((c) => c.type === 'identifier');
    const arrowFunc = node.children?.find((c) => c.type === 'arrow_function');
    if (!nameNode || !arrowFunc) return;
    const name = getNodeText(nameNode, sourceCode);
    if (!name) return;

    // Don't duplicate if already covered as function_declaration
    // (shouldn't happen — function_declaration is a different node type)
    const { line } = getLineAndColumn(arrowFunc);
    const endLine = arrowFunc.location.end.line;
    const body = getFunctionBody(arrowFunc, sourceCode);
    const calls = declaredFunctionCalls(arrowFunc, sourceCode, importMap, adapter);
    const callNames = [...new Set(calls.map((c) => c.callee))];

    fnEntries.push({
      name,
      line,
      endLine,
      entityType: 'function',
      componentType: null,
      isExported: isExported(node),
      complexity: calculateComplexity(arrowFunc),
      body,
      functionCalls: callNames,
    });
  });

  // Pass 3 — React component detection
  // Detect JSX-returning functions to set entity_type='component' and
  // component_type, matching what functionScanner's deepSync produces.
  // The convention miner's classifyExportKind() uses these columns to
  // partition naming conventions.
  const hasReactImport = [...importMap.values()].some(
    (v) => v.modulePath === 'react',
  );
  if (mayHoldJsx(filePath, hasReactImport)) {
    walkAST(root, (node) => {
      if (!isReactComponent(node, sourceCode)) return;
      const ct = detectComponentType(node, sourceCode);
      if (!ct) return;
      const cName = getComponentName(node, sourceCode);
      if (!cName || cName === 'AnonymousComponent') return;

      const existing = fnEntries.find((f) => f.name === cName);
      if (existing) {
        // Upgrade existing function_declaration or arrow-function entry
        existing.entityType = 'component';
        existing.componentType = ct;
      } else {
        // New entry — class component, function_expression, or memo/forwardRef
        // wrapper not already captured by passes 1 or 2.
        const { line } = getLineAndColumn(node);
        const endLine = node.location.end.line;
        const body = getFunctionBody(node, sourceCode);

        fnEntries.push({
          name: cName,
          line,
          endLine,
          entityType: 'component',
          componentType: ct,
          isExported: isExported(node),
          complexity: calculateComplexity(node),
          body,
          functionCalls: [],
        });
      }
    });
  }

  return fnEntries;
}

/**
 * Extract static/dynamic imports and exports for a single file, emitting
 * classified `import_specifiers` rows (Spec 60.1) into `indexFacts`. Returns
 * the import/export facts for the file's stage-2 fact map.
 */
function collectImportExportFacts(opts: {
  ast: AST;
  adapter: LanguageAdapter;
  sourceCode: string;
  filePath: string;
  context: VisitorContext;
  isTsJs: boolean;
  indexFacts: IndexFactsEntry[];
}): {
  imports: Array<{
    moduleSpecifier: string;
    isStatic: boolean;
    isDynamic: boolean;
    isRequire: boolean;
    line: number;
    resolvedPath?: string | null;
  }>;
  exports: any[];
} {
  const { ast, adapter, sourceCode, filePath, context, isTsJs, indexFacts } = opts;
  const langAdapter = adapter;
  const langAst = ast;

  // Static imports via the adapter's canonical extractImports()
  const staticImportInfos = langAdapter.extractImports(langAst);
  const staticImports: Array<{
    moduleSpecifier: string;
    isStatic: boolean;
    isDynamic: boolean;
    isRequire: boolean;
    line: number;
    resolvedPath?: string | null;
  }> = staticImportInfos.map((imp) => ({
    moduleSpecifier: imp.source,
    isStatic: true,
    isDynamic: false,
    isRequire: false,
    line: imp.location.start.line,
  }));

  // Spec 60.1 — classify each static import specifier and emit one row per
  // occurrence to `import_specifiers`. The corpus file set is the stage-1
  // discovery list, threaded here as `_infra.files` (merged into
  // `context.config` by pipeline.ts). Existence is checked against that
  // in-memory set, never `fs.existsSync`. Virtual-module list + tsconfig
  // `paths` patterns are threaded via `_infra` and passed to the classifier.
  if (isTsJs) {
    // Spec 60.1 Correction 1 — corpus set is the unfiltered discovery list
    // (`_infra.corpusFiles`), not the narrowed `_infra.files`. The latter is
    // the audit's analysis list (already pruned by includePaths/excludePaths),
    // which drops `.json`/other non-analyzed extensions and would mis-classify
    // a real `./invariant-rules.schema.json` as `internal-broken`.
    const corpusFiles = new Set(
      ((context.config as { corpusFiles?: string[] }).corpusFiles) ??
        ((context.config as { files?: string[] }).files) ??
        [],
    );
    const virtualModules = (context.config as { importVirtualModules?: string[] }).importVirtualModules
      ?? DEFAULT_VIRTUAL_MODULES;
    const tsconfigAliases = (context.config as {
      tsconfigAliases?: {
        pathPatterns?: string[];
        paths?: Record<string, string[]>;
        baseUrl?: string;
      };
    }).tsconfigAliases;
    for (const [i, imp] of staticImportInfos.entries()) {
      const { classification, resolvedPath } = classifyImportSpecifier(
        imp.source,
        filePath,
        corpusFiles,
        {
          virtualModules,
          aliasPatterns: tsconfigAliases?.pathPatterns ?? [],
          pathMappings: tsconfigAliases?.paths ?? {},
          baseUrl: tsconfigAliases?.baseUrl,
          projectRoot: context.projectRoot,
        },
      );
      // The invariant engine judges module boundaries by this same resolution.
      staticImports[i].resolvedPath = resolvedPath ?? null;
      indexFacts.push({
        table: 'import_specifiers',
        data: {
          file_path: filePath,
          specifier: imp.source,
          classification,
          resolved_path: resolvedPath ?? null,
          line: imp.location.start.line,
        },
        conflictKey: 'file_path, specifier, line',
      });
    }
  }

  // Dynamic import() and require() — first attempt with pure NodePattern
  // Plan note: import keyword is an anonymous tree-sitter node, so
  // hasChild cannot see it.  We use `custom` with raw node access.
  const dynamicCallNodes = langAdapter.findNodes(langAst, {
    type: 'call_expression',
    custom: (node) => {
      const fn = node.children?.[0];
      return (fn?.type === 'import') ||
             (fn?.type === 'identifier' && getNodeText(fn, sourceCode) === 'require');
    },
  });

  const dynamicImports: Array<{
    moduleSpecifier: string;
    isStatic: boolean;
    isDynamic: boolean;
    isRequire: boolean;
    line: number;
  }> = [];

  for (const node of dynamicCallNodes) {
    const fn = node.children?.[0];
    const isImport = fn?.type === 'import';
    const isRequire = !isImport && (fn?.type === 'identifier' && getNodeText(fn, sourceCode) === 'require');

    // Walk the AST children to find the string argument
    const argsNode = node.children?.find((c) => c.type === 'arguments');
    const stringNode = argsNode?.children?.find((c) => c.type === 'string');
    if (stringNode) {
      const text = getNodeText(stringNode, sourceCode);
      if (text.length >= 2) {
        dynamicImports.push({
          moduleSpecifier: text.slice(1, -1), // strip quotes
          isStatic: false,
          isDynamic: isImport,
          isRequire,
          line: node.location.start.line,
        });
      }
    }
  }

  // Exports via the adapter's canonical extractExports()
  // Returns ExportInfo[] with isDefault — used by both invariants and conventions (B2)
  const exportInfos = langAdapter.extractExports(langAst);

  return {
    imports: [...staticImports, ...dynamicImports],
    exports: exportInfos,
  };
}

/**
 * The `functions` index rows for one Lua file: a clear-by-file followed by one
 * row per function from {@link collectLuaFunctions}, under its qualified name
 * (`Store.merge`, `Frame:OnShow`) with its `---` doc as the documentation.
 * Anonymous functions (callbacks) are rows too, as `<anonymous>`, so
 * `complexity:>N` search finds every function luacheck measures. Each row
 * carries its call edges and the file's `require`s in the metadata (`calls:`/`dep:`).
 *
 * @param ast - The file's parsed Lua AST.
 * @param filePath - The file path the rows are keyed on.
 * @param sourceCode - The file's source (for the file-level content hash).
 * @returns The index-fact entries for the file.
 */
export function luaFunctionIndexFacts(ast: AST, filePath: string, sourceCode: string): IndexFactsEntry[] {
  const facts: IndexFactsEntry[] = [{ table: 'functions', data: { _action: 'clear-by-file', file_path: filePath } }];
  const fileHash = computeContentHash(sourceCode);
  const now = new Date().toISOString();
  const root = getRawNode(ast.root);
  const module = readLuaModule(root);
  for (const fn of collectLuaFunctions(root, { anonymous: true })) {
    const line = fn.location.start.line;
    facts.push({
      table: 'functions',
      data: {
        name: fn.name,
        file_path: filePath,
        line_number: line,
        start_line: line,
        end_line: fn.location.end.line,
        language: 'lua',
        entity_type: 'function',
        component_type: null,
        return_type: null,
        complexity: fn.complexity,
        is_exported: fn.isLocal ? 0 : 1,
        has_jsdoc: fn.documentation ? 1 : 0,
        jsdoc_description: fn.documentation ?? '',
        jsdoc_tags: fn.docTags.length > 0 ? JSON.stringify(luaDocTagRecord(fn.docTags)) : null,
        parameters: JSON.stringify(fn.parameters.map((name) => ({ name }))),
        body: fn.body,
        content_hash: computeContentHash(fn.body),
        file_hash: fileHash,
        last_modified: now,
        metadata_json: JSON.stringify({
          entityType: 'function',
          isExported: !fn.isLocal,
          isMethod: fn.isMethod,
          ...(fn.receiver ? { receiver: fn.receiver } : {}),
          complexity: fn.complexity,
          ...luaFunctionGraphMetadata(module, fn),
        }),
      },
      conflictKey: 'name, file_path, line_number',
    });
  }
  return facts;
}

/**
 * Languages whose functions are read by their own reader into `functions`
 * rows (Lua: qualified names, `---` docs), rather than by the tree walk.
 */
const FUNCTION_ROW_READERS: Readonly<Partial<Record<string, typeof luaFunctionIndexFacts>>> = {
  lua: luaFunctionIndexFacts,
};

/** Languages indexed by the TS-shaped tree walk (functions plus import
 *  classification). A language in neither table is not indexed. */
const TREE_INDEXED_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'javascript']);

/**
 * Create the function-index stage-2 visitor, which populates the `functions`
 * and `import_specifiers` index tables for the downstream reducers.
 *
 * @returns The function-index stage-2 visitor.
 */
export function createFunctionIndexVisitor(): Stage2Visitor {
  return {
    name: 'function-index',
    stage: 'visitor',
    getRuleIds: () => [],
    async visit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string) {
      const root = (ast as AST).root;
      const filePath = context.filePath;
      if (!filePath) return { violations: [], facts: {} };

      const indexFacts: IndexFactsEntry[] = [];

      // Only index TS/JS files. The registry now maps `.json`/`.css` to their
      // adapter language ids rather than `unknown`, so gate on the two languages
      // this visitor indexes instead of on `unknown` (which would newly admit
      // JSON/CSS ASTs to `buildImportMap`/`collectFunctionEntries`).
      const lang = getLanguageFromPath(filePath);
      const readFunctionRows = FUNCTION_ROW_READERS[lang];
      if (readFunctionRows) return { violations: [], facts: {}, indexFacts: readFunctionRows(ast as AST, filePath, sourceCode) };
      if (!TREE_INDEXED_LANGUAGES.has(lang)) return { violations: [], facts: {} };

      // Clear existing entries for this file
      indexFacts.push({
        table: 'functions',
        data: { _action: 'clear-by-file', file_path: filePath },
      });

      // Spec 60 — import classification runs only for the tree-walked
      // languages: the normalization probe list has no `.go` extension, so
      // applying it to Go relative imports would manufacture false
      // `internal-broken` rows.
      indexFacts.push({
        table: 'import_specifiers',
        data: { _action: 'clear-by-file', file_path: filePath },
      });

      // Build import map once per file for resolving call targets
      const importMap = buildImportMap(root, sourceCode);

      const fnEntries = collectFunctionEntries(root, sourceCode, importMap, filePath, adapter as LanguageAdapter);

      // File-level content hash, shared by every function row this file emits.
      // detectChangedFunctions stores the same value (from its own read of the
      // file) so a later `changed` run can skip the re-scan when the file's
      // whole content is unchanged.
      const fileHash = computeContentHash(sourceCode);

      // Build IndexFactsEntry for each function
      for (const fn of fnEntries) {
        const metadata: Record<string, unknown> = {
          entityType: fn.entityType,
          isExported: fn.isExported,
          complexity: fn.complexity,
          functionCalls: fn.functionCalls,
        };

        const contentHash = computeContentHash(fn.body);
        const now = new Date().toISOString();

        indexFacts.push({
          table: 'functions',
          data: {
            name: fn.name,
            file_path: filePath,
            line_number: fn.line,
            start_line: fn.line,
            end_line: fn.endLine,
            language: lang,
            entity_type: fn.entityType,
            component_type: fn.componentType,
            return_type: null,
            complexity: fn.complexity,
            is_exported: fn.isExported ? 1 : 0,
            has_jsdoc: 0,
            jsdoc_description: '',
            parameters: null,
            body: fn.body ?? null,
            content_hash: contentHash,
            file_hash: fileHash,
            last_modified: now,
            metadata_json: JSON.stringify(metadata),
          },
          conflictKey: 'name, file_path, line_number',
        });
      }

      const { imports: importFacts, exports: exportInfos } = collectImportExportFacts({
        ast: ast as AST,
        adapter: adapter as LanguageAdapter,
        sourceCode,
        filePath,
        context,
        isTsJs: true,
        indexFacts,
      });

      // Each export's kind, as the naming miner partitions them, so a naming
      // rule scoped to a kind judges the same population the miner counted.
      // `null`: not an exported function (a constant, type, class).
      const exportedFns = new Map<string, FunctionIndexEntry>();
      for (const fn of fnEntries) if (fn.isExported && !exportedFns.has(fn.name)) exportedFns.set(fn.name, fn);
      const kindedExports = exportInfos.map((exp) => {
        const fn = exportedFns.get(exp.name);
        return { ...exp, kind: fn ? classifyExportKind({ name: fn.name, entity_type: fn.entityType, component_type: fn.componentType }) : null };
      });

      return {
        violations: [],
        facts: {
          [filePath]: {
            imports: importFacts,
            exports: kindedExports,
          },
        },
        indexFacts,
      };
    },
    defaultConfig: {},
    description: 'Indexes function definitions and extracts imports/exports for downstream analyzers',
    category: 'infrastructure',
  };
}

// ── Styles reducer (stage 3) ─────────────────────────────────────────────────

// ── Styles CSS visitor (Spec 26 Phase 2) ───────────────────────────────────────

/**
 * Styles CSS visitor — extracts declarations, tokens, and class usage from
 * tree-sitter-css and tree-sitter-scss parsed ASTs. Replaces the regex-based
 * CSS/SCSS extraction in styleExtractor.ts for .css and .scss files.
 *
 * @returns The styles-css stage-2 visitor.
 */
export function createStylesCssVisitor(): Stage2Visitor {
  return {
    name: 'styles-css',
    stage: 'visitor',
    extensions: ['.css', '.scss'],
    getRuleIds: () => [],
    async visit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string) {
      // Lazy-load to avoid circular dependency issues at module load time
      const { extractDeclarationsFromCSSAst, extractTokensFromCSSAst, extractClassUsageFromCSSAst } =
        await import('./languages/css/cssAstExtractor.js');
      const cssAst = ast as AST;
      const cssAdapter = adapter as LanguageAdapter;
      const filePath = context.filePath;

      return {
        violations: [],
        facts: {
          [filePath]: {
            declarations: extractDeclarationsFromCSSAst(cssAst, cssAdapter, filePath, sourceCode),
            tokens: extractTokensFromCSSAst(cssAst, cssAdapter, filePath, sourceCode),
            classUsage: extractClassUsageFromCSSAst(cssAst, cssAdapter, filePath, sourceCode),
          },
        },
      };
    },
    defaultConfig: {},
    description: 'Extracts CSS declarations from tree-sitter ASTs (.css and .scss)',
    category: 'style',
  };
}

/**
 * Styles source visitor — extracts CSS-in-JS declarations and class usage from
 * the TS/JS ASTs stage 1 already parsed. This replaces the re-parse the style
 * indexer used to do (adapter.parse on every TS/JS file): stage 1 parses every
 * TS/JS file for the other visitors regardless, so a second parse here only
 * duplicated the ~55ms that remained in the scoped short-circuit gate.
 *
 * Extraction is unconditional — the visitor runs on every in-scope TS/JS file,
 * emitting a fact (with a content hash) even when it yields no declarations.
 * The reducer uses that fact to (a) drop stale rows for files that *lost* their
 * styles and (b) skip re-writing files whose stored rows are already current.
 *
 * @returns The styles-source stage-2 visitor.
 */
export function createStylesSourceVisitor(): Stage2Visitor {
  // Spec 61 R3.4 — a project tailwind config that exists but cannot be read
  // statically is a `cannot-fire` coverage diagnostic. Emit it exactly once per
  // visitor instance (the config is project-global, not per-file) so a config
  // gap reads once, not once per source file.
  let emittedTailwindDiagnostic = false;
  return {
    name: 'styles-source',
    stage: 'visitor',
    extensions: [...TYPESCRIPT_EXTENSIONS, ...JAVASCRIPT_EXTENSIONS],
    getRuleIds: () => [],
    async visit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string) {
      // Lazy-load to avoid circular dependency issues at module load time.
      const { extractDeclarations } = await import('./languages/css/styleDeclarations.js');
      const { extractClassUsage } = await import('./languages/css/classUsage.js');
      const { harvestCssInJsStyleClasses } = await import('./languages/css/cssInJsHarvest.js');
      const { loadTailwindConfig } = await import('./styles/tailwindConfigLoader.js');
      const tsAst = ast as AST;
      const tsAdapter = adapter as LanguageAdapter;
      const filePath = context.filePath;

      // Memoized per projectRoot (the style-index sync already called it this
      // run), so this is a cache hit — never a re-walk of the project tree.
      const tailwindConfig = loadTailwindConfig(context.projectRoot);
      const tailwindTokens = tailwindConfig.tokens;

      const declarations = extractDeclarations(filePath, tsAdapter, sourceCode, tsAst, tailwindTokens);
      const classUsage = extractClassUsage(filePath, sourceCode);
      // Defined classes come from the CSS parser over each CSS-in-JS template
      // body — the same parser path markup `<style>` blocks use, so keyframes are
      // excluded structurally rather than scanned out of the selector `context`.
      const definedClasses = harvestCssInJsStyleClasses(filePath, sourceCode, tsAst);
      const contentHash = createHash('sha256').update(sourceCode).digest('hex');

      const diagnostic = tailwindConfig.diagnostic && !emittedTailwindDiagnostic
        ? tailwindConfig.diagnostic
        : undefined;
      if (diagnostic) emittedTailwindDiagnostic = true;

      return {
        violations: [],
        facts: {
          [filePath]: { declarations, classUsage, definedClasses, contentHash },
        },
        ...(diagnostic ? { diagnostics: [diagnostic] } : {}),
      };
    },
    defaultConfig: {},
    description: 'Extracts CSS-in-JS declarations and class usage from TS/JS ASTs',
    category: 'style',
  };
}

// Style-table SQL, hoisted so the two inserters (source CSS-in-JS facts and
// compiled-CSS facts) and each one's prepare-once fast path + `indexHandle.run`
// fallback cannot drift on a statement string.
const SQL_STYLE_GET_HASH = 'SELECT content_hash FROM style_declarations WHERE file_path = ? LIMIT 1';
const SQL_STYLE_DEL_DECL = 'DELETE FROM style_declarations WHERE file_path = ?';
const SQL_STYLE_DEL_USAGE = 'DELETE FROM style_class_usage WHERE file_path = ?';
const SQL_STYLE_DEL_TOKEN = 'DELETE FROM style_tokens WHERE file_path = ?';
const SQL_STYLE_DEL_CLASS = 'DELETE FROM style_defined_classes WHERE file_path = ?';
const SQL_STYLE_INS_DECL = 'INSERT INTO style_declarations (property, raw_value, normalized_value, mechanism, file_path, line, context, variant_context, token_ref, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const SQL_STYLE_INS_CLASS = 'INSERT OR IGNORE INTO style_defined_classes (class_name, file_path) VALUES (?, ?)';
const SQL_STYLE_INS_USAGE = 'INSERT INTO style_class_usage (class_name, file_path, line, mechanism, unresolvable) VALUES (?, ?, ?, ?, ?)';
const SQL_STYLE_INS_TOKEN = 'INSERT INTO style_tokens (name, value, file_path, mechanism) VALUES (?, ?, ?, ?)';

/** A prepared write statement (the shape `rawDb.prepare(sql)` returns). */
type StyleWriteStmt = { run(...params: unknown[]): unknown };

/** Run a style write through its prepared statement. The index handle always
 *  exposes a raw better-sqlite3 DB (`pipelineIndexHandle` in auditRunner is the
 *  only construction and always sets `rawDb`), so the prepared statements are
 *  always available — the former `else indexHandle.run(sql, params)` per-call
 *  fallback was unreachable and has been removed. */
function runStyleWrite(
  stmts: Record<string, StyleWriteStmt>,
  stmtKey: string,
  params: unknown[],
): void {
  stmts[stmtKey]!.run(...params);
}

/** Read a file's stored style content hash through its prepared statement. */
function getStyleHash(
  stmts: Record<string, StyleWriteStmt & { get(...params: unknown[]): unknown }>,
  filePath: string,
): { content_hash: string } | undefined {
  return stmts.getHash!.get(filePath) as { content_hash: string } | undefined;
}

/** Prepare the statements shared by both style inserters (source CSS-in-JS and
 *  compiled CSS). Each site layers its own extras (`getHash` for the source path,
 *  `insTok` for the compiled-CSS path) on top of this common set. */
function prepareCommonStyleStatements(
  rawDb: { prepare(sql: string): StyleWriteStmt },
): Record<string, StyleWriteStmt> {
  return {
    delDecl: rawDb.prepare(SQL_STYLE_DEL_DECL),
    delUsage: rawDb.prepare(SQL_STYLE_DEL_USAGE),
    delTok: rawDb.prepare(SQL_STYLE_DEL_TOKEN),
    delClass: rawDb.prepare(SQL_STYLE_DEL_CLASS),
    insDecl: rawDb.prepare(SQL_STYLE_INS_DECL),
    insClass: rawDb.prepare(SQL_STYLE_INS_CLASS),
    insUsage: rawDb.prepare(SQL_STYLE_INS_USAGE),
  };
}

/**
 * Insert TS/JS CSS-in-JS facts (from the styles-source visitor) into the
 * style_* tables. Mirrors the TS/JS branch the style indexer used to run
 * (Spec 10), but with the parse removed — stage 1 already parsed these files.
 *
 * The content-hash skip is a DB-WRITE guard, not a parse guard: stage 1 parses
 * every TS/JS file regardless and extraction is unconditional here, so the hash
 * exists only to avoid re-writing a file whose stored rows are already current.
 * This is the intended semantics — do not "restore" it back to a parse-time skip.
 *
 * Returns true when any file contributed a declaration or class-usage row (the
 * scoped short-circuit signal, equivalent to the old `contributingFiles`).
 */
function insertSourceStyleFacts(
  indexHandle: IndexHandle,
  sourceFacts: Record<string, {
    declarations: Array<{
      property: string; rawValue: string;
      normalizedValue: { type: string; value: string } | null;
      mechanism: string; filePath: string; line: number;
      context: string | null; variantContext: string | null;
      tokenRef: string | null;
    }>;
    classUsage: Array<{
      className: string; filePath: string; line: number;
      mechanism: string; unresolvable: boolean;
    }>;
    definedClasses: Array<{ className: string; filePath: string }>;
    contentHash: string;
  }> | undefined,
  isScoped: boolean,
): boolean {
  if (!sourceFacts) return false;
  const entries = Object.entries(sourceFacts);
  if (entries.length === 0) return false;

  const rawDb = indexHandle.rawDb as {
    prepare(sql: string): { get(...params: unknown[]): unknown; run(...params: unknown[]): unknown };
    transaction<T extends (...args: unknown[]) => unknown>(fn: T): T;
  };

  const stmts = {
    ...prepareCommonStyleStatements(rawDb),
    getHash: rawDb.prepare(SQL_STYLE_GET_HASH),
  };

  let contributed = false;

  const insertOne = (filePath: string, facts: (typeof entries)[number][1]): void => {
    if (facts.declarations.length > 0 || facts.classUsage.length > 0) contributed = true;

    // Full-run content-hash skip: leave already-current rows untouched. Scoped
    // runs always re-write, matching the old style indexer's `if (!scoped)` guard.
    if (!isScoped) {
      const stored = getStyleHash(stmts, filePath);
      if (stored?.content_hash === facts.contentHash) return;
    }

    // Delete stale rows — all four tables, mirroring the old deleteFileEntries
    // so a file that *lost* its styles also loses its stale rows.
    runStyleWrite(stmts, 'delDecl', [filePath]);
    runStyleWrite(stmts, 'delUsage', [filePath]);
    runStyleWrite(stmts, 'delTok', [filePath]);
    runStyleWrite(stmts, 'delClass', [filePath]);

    // Insert declarations (and their defined-class catalog entries).
    for (const decl of facts.declarations) {
      runStyleWrite(stmts, 'insDecl', [decl.property, decl.rawValue, decl.normalizedValue ? JSON.stringify(decl.normalizedValue) : null, decl.mechanism, decl.filePath, decl.line, decl.context, decl.variantContext, decl.tokenRef, facts.contentHash]);
    }
    // Defined classes come from the CSS parser over each CSS-in-JS template body
    // (harvested by the visitor and carried on the fact) — not a selector scan
    // over `declarations[].context`, so keyframes are excluded structurally.
    for (const ref of facts.definedClasses) {
      runStyleWrite(stmts, 'insClass', [ref.className, ref.filePath]);
    }

    // Insert class usage.
    for (const cu of facts.classUsage) {
      runStyleWrite(stmts, 'insUsage', [cu.className, cu.filePath, cu.line, cu.mechanism, cu.unresolvable ? 1 : 0]);
    }
  };

  rawDb.transaction(() => { for (const [fp, f] of entries) insertOne(fp, f); })();

  return contributed;
}

/**
 * Styles reducer — runs all style detectors on existing style_* tables.
 * Uses the analyzer.analyze([]) pattern: passes an empty file list so the
 * analyzer skips file iteration and only queries the DB.
 *
 * Spec 26 Phase 2: CSS facts from the styles-css visitor are inserted into
 * the DB before the analyzer runs. For .css files, the AST extraction replaces
 * the regex-based styleIndexer path (which now skips .css files).
 *
 * @returns The styles stage-3 reducer.
 */
export function createStylesReducer(): Stage3Reducer {
  return {
    name: 'styles',
    stage: 'reducer',
    consumes: [],
    getRuleIds: () => getRuleIdsFor('styles'),
    async reduce(_allFacts: Readonly<Record<string, unknown>>, context: ReducerContext) {
      if (!context.indexHandle) return { violations: [], facts: {} };
      const indexHandle = context.indexHandle;
      try {
        // ── Insert CSS visitor facts into style_* tables ──────────────────────
        const cssFacts = _allFacts['styles-css'] as
          Record<string, {
            declarations: Array<{
              property: string; rawValue: string;
              normalizedValue: { type: string; value: string };
              mechanism: string; filePath: string; line: number;
              context: string; variantContext: string | null;
              tokenRef: string | null;
            }>;
            tokens: Array<{
              name: string; value: string; filePath: string;
              mechanism: string;
            }>;
            classUsage: Array<{
              className: string; filePath: string; line: number;
              mechanism: string; unresolvable: boolean;
            }>;
          }> | undefined;

        // ── Source (TS/JS CSS-in-JS) visitor facts ───────────────────────────
        const sourceFacts = _allFacts['styles-source'] as
          Record<string, {
            declarations: Array<{
              property: string; rawValue: string;
              normalizedValue: { type: string; value: string } | null;
              mechanism: string; filePath: string; line: number;
              context: string | null; variantContext: string | null;
              tokenRef: string | null;
            }>;
            classUsage: Array<{
              className: string; filePath: string; line: number;
              mechanism: string; unresolvable: boolean;
            }>;
            definedClasses: Array<{ className: string; filePath: string }>;
            contentHash: string;
          }> | undefined;

        // ── Insert source facts, then decide whether to short-circuit ────────
        // The short-circuit fires when a scoped (changed/path-filtered) run has no
        // style-bearing work: no in-scope .css/.scss facts, no TS/JS file that
        // contributed a declaration/class-usage, and no markup file the style sync
        // contributed. Skipping the full-corpus query + O(n²) detectors removes the
        // ~590ms styles-reducer cost from the scoped gate.
        //
        // Source facts are inserted BEFORE the short-circuit so a scoped file that
        // *lost* its styles still has its stale rows dropped (the insertion always
        // runs; the analyzer is what gets skipped). `styles-*` facts are `{}` (empty
        // object) when nothing matched (pipeline.ts seeds every visitor with an empty
        // object), so test key-count rather than truthiness. `styleContributingFiles`
        // is `undefined` when the style sync did not run — reducers must NOT
        // short-circuit on `undefined`.
        const hasCssFacts = !!cssFacts && Object.keys(cssFacts).length > 0;
        const styleSyncContributedNothing =
          Array.isArray(context.styleContributingFiles) &&
          context.styleContributingFiles.length === 0;
        const sourceContributed = insertSourceStyleFacts(indexHandle, sourceFacts, context.isScoped ?? false);

        if (cssFacts) {
          // Prepare each statement once and run the whole re-insertion in a
          // single transaction. The prior code went through `indexHandle.run`,
          // which re-`prepare()`s the SQL on every call AND auto-commits per
          // statement — measured at 345ms for 5 files / ~13k declarations on
          // recall-protocol. Prepare-once + one transaction collapses that.
          const rawDb = context.indexHandle.rawDb as {
            prepare(sql: string): { run(...params: unknown[]): unknown };
            transaction<T extends (...args: unknown[]) => unknown>(fn: T): T;
          };
          const stmts = {
            ...prepareCommonStyleStatements(rawDb),
            insTok: rawDb.prepare(SQL_STYLE_INS_TOKEN),
          };

          const insertAll = (): void => {
            for (const [filePath, facts] of Object.entries(cssFacts)) {
              // Delete old entries for this file (replaces the styleIndexer path)
              runStyleWrite(stmts, 'delDecl', [filePath]);
              runStyleWrite(stmts, 'delTok', [filePath]);
              runStyleWrite(stmts, 'delUsage', [filePath]);
              runStyleWrite(stmts, 'delClass', [filePath]);

              // Compute content hash for the file
              const contentStr = JSON.stringify({ declarations: facts.declarations.length, tokens: facts.tokens.length, classUsage: facts.classUsage.length });
              const contentHash = createHash('sha256').update(contentStr).digest('hex').slice(0, 16);

              // Insert declarations
              for (const decl of facts.declarations) {
                runStyleWrite(stmts, 'insDecl', [decl.property, decl.rawValue, JSON.stringify(decl.normalizedValue), decl.mechanism, decl.filePath, decl.line, decl.context, decl.variantContext, decl.tokenRef, contentHash]);
              }
              // Populate the defined-class catalog (Spec 45) from the CSS parser's
              // class-selector harvest (`classUsage`) — keyframes and pseudo-classes
              // are excluded structurally, so no selector scrape over `context`.
              for (const ref of harvestDefinedClasses(facts.declarations, facts.classUsage, true)) {
                runStyleWrite(stmts, 'insClass', [ref.className, ref.filePath]);
              }

              // Insert tokens
              for (const tok of facts.tokens) {
                runStyleWrite(stmts, 'insTok', [tok.name, tok.value, tok.filePath, tok.mechanism]);
              }

              // Insert class usage
              for (const cu of facts.classUsage) {
                runStyleWrite(stmts, 'insUsage', [cu.className, cu.filePath, cu.line, cu.mechanism, cu.unresolvable ? 1 : 0]);
              }
            }
          };
          rawDb.transaction(insertAll)();
        }

        // Short-circuit on non-style-bearing scoped runs — the source and CSS
        // facts above are already written (so stale rows are dropped); only the
        // analyzer is skipped when nothing style-bearing changed.
        if (context.isScoped && !hasCssFacts && !sourceContributed && styleSyncContributedNothing) {
          return { violations: [], facts: {} };
        }

        // ── Run the analyzer (queries the now-populated style_* tables) ───────
        const { UniversalStylesAnalyzer } = await import(
          './analyzers/universal/UniversalStylesAnalyzer.js'
        );
        const analyzer = new UniversalStylesAnalyzer();
        const result = await analyzer.analyze([], { ...context.config, indexHandle: context.indexHandle });
        const factsConsumed = context.indexHandle.count('style_declarations')
                            + context.indexHandle.count('style_tokens')
                            + context.indexHandle.count('style_class_usage');
        return {
          violations: result.violations ?? [],
          facts: {},
          factsConsumed,
          ...((result.diagnostics?.length ?? 0) > 0 && { diagnostics: result.diagnostics }),
        };
      } catch {
        return { violations: [], facts: {} };
      }
    },
    defaultConfig: {},
    description: 'Detects style fragmentation, value drift, token bypass, and z-index sprawl',
    category: 'style',
  };
}

// ── Cross-language entity extraction + Stage-4 reducers ──────────────────────
//
// The cross-language analyzers (the schema validator, the dependency graph)
// are corpus-wide: they compare schemas and cycles across files and languages. They run as Stage-4 derived reducers over a single
// shared entity-extraction visitor, so each analyzer's rule IDs map to its own
// result row (coverage resolves by each rule's analyzer — one reducer per
// analyzer, not one reducer fanning out to three names).
//
// Scope-awareness ("Stage 4, and measure the gate"): the corpus-wide graph/cycle
// work is only meaningful on a full audit. On a scoped/diff run each reducer
// short-circuits with `notRunReason` BEFORE any corpus-wide work — the gate is in
// the design, not retrofitted after the budget blows. This is the shape that made
// the styles reducer 587ms; it must never run over a partial corpus.

// ── Invariants reducer (stage 3) ──────────────────────────────────────────────

/**
 * Invariants reducer — enforces user-defined invariant rules from .codeauditor.json.
 * Receives the full file list via context.files and runs the rule engine across
 * all files at once (call-constraint rules inherently need cross-file scope).
 *
 * @returns The invariants stage-3 reducer.
 */
export function createInvariantsReducer(): Stage3Reducer {
  return {
    name: 'invariants',
    stage: 'reducer',
    consumes: [],
    getRuleIds: () => getRuleIdsFor('invariants'),
    async reduce(_allFacts: Readonly<Record<string, unknown>>, context: ReducerContext) {
      try {
        // Auto-disable when no rules are configured — signal notRun to the
        // pipeline so coverage reports invariants rules as notApplicable with
        // an accurate reason (Spec 05 R3.1, Spec 27 criterion 5).
        const rules = (context.config as any).rules;
        if (!rules || (Array.isArray(rules) && rules.length === 0)) {
          return {
            violations: [],
            facts: {},
            notRunReason: 'invariants disabled — no rules configured',
          };
        }

        const { analyzeInvariants } = await import(
          './analyzers/invariantsAnalyzer.js'
        );
        // Full file list is in _infra.files (merged into context.config via pipeline)
        const files = (context.config as any).files as string[] ?? [];
        // Absolute paths — format-equivalent to the old sourceMap.keys().
        const knownFiles: Set<string> = new Set(files);

        // B1: Build fileData from the function-index visitor's AST-extracted
        // imports/exports — replaces regex-based extractImports/extractExportedSymbols
        const functionIndexFacts = _allFacts['function-index'] as
          Record<string, { imports?: Array<{ moduleSpecifier: string; isStatic: boolean; isDynamic: boolean; isRequire: boolean; line: number; resolvedPath?: string | null }>; exports?: Array<{ name: string; location?: { start: { line: number } }; isDefault: boolean; kind?: string | null }> }> | undefined;

        let fileData: Map<string, {
          imports: Array<{ moduleSpecifier: string; isStatic: boolean; isDynamic: boolean; isRequire: boolean; line: number; resolvedPath?: string | null }>;
          exports: Array<{ name: string; line: number; kind?: string | null }>;
        }> | undefined;

        if (functionIndexFacts) {
          fileData = new Map();
          const projectRoot = context.projectRoot;
          for (const [filePath, data] of Object.entries(functionIndexFacts)) {
            if (data && (data.imports || data.exports)) {
              // Normalize absolute paths to project-relative (matching checkRules normalization)
              const normalized = path.isAbsolute(filePath)
                ? path.relative(projectRoot, filePath)
                : filePath;
              fileData.set(normalized, {
                imports: (data.imports || []).map((imp) => ({
                  moduleSpecifier: imp.moduleSpecifier,
                  isStatic: imp.isStatic,
                  isDynamic: imp.isDynamic,
                  isRequire: imp.isRequire,
                  line: imp.line,
                  // Absolute from the graph → project-relative, as the rule globs are.
                  ...(imp.resolvedPath !== undefined && {
                    resolvedPath: imp.resolvedPath === null ? null : (path.isAbsolute(imp.resolvedPath) ? path.relative(projectRoot, imp.resolvedPath) : imp.resolvedPath).split(path.sep).join('/'),
                  }),
                })),
                exports: (data.exports || []).map((exp) => ({
                  name: exp.name,
                  line: exp.location?.start?.line ?? 0,
                  kind: exp.kind,
                })),
              });
            }
          }
        }

        const result = await analyzeInvariants(
          files,
          { ...context.config, readSource: context.readSource, knownFiles, fileData, isScoped: context.isScoped },
          { projectRoot: context.projectRoot, indexHandle: context.indexHandle } as any,
        );
        return {
          violations: result.violations ?? [],
          // Config-validation and rule-engine errors travel on the diagnostic
          // channel; dropping them here made an invalid config look clean.
          ...(result.diagnostics && result.diagnostics.length > 0 && { diagnostics: result.diagnostics }),
          facts: {},
          factsConsumed: files.length,
        };
      } catch (error) {
        // A crash is a run that did not happen, never a clean zero.
        return {
          violations: [],
          facts: {},
          notRunReason: `invariants failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
    defaultConfig: {},
    description: 'Enforces custom invariant rules (import bans, call constraints, module boundaries, naming)',
    category: 'architecture',
  };
}

// ── Schema visitors and reducer (Task #41 Part A) ──────────────────────────

// Need provenance for per-file gate + reference extraction
let _provenanceModule: any = null;
async function _getProvenanceModule() {
  if (!_provenanceModule) {
    _provenanceModule = await import('./languages/provenance/provenance.js');
  }
  return _provenanceModule;
}

/** The shared lazy `UniversalSchemaAnalyzer` for the schema-code visitor. Hoisted
 *  to module scope so the factory below stays a thin descriptor and the analyzer
 *  is constructed once, not per factory call. */
const getSchemaCodeAnalyzer = lazySingleton<any>(() =>
  import('./analyzers/universal/UniversalSchemaAnalyzer.js').then((m) => ({
    analyzer: new m.UniversalSchemaAnalyzer(),
    defaults: m.DEFAULT_SCHEMA_CONFIG,
    parseMigrationOps: m.parseMigrationOps,
    extractDdlColumnNames: m.extractDdlColumnNames,
    extractDdlTableColumns: m.extractDdlTableColumns,
  })),
);

/** The schema-code visitor's per-file `visit` body, extracted from
 *  `createSchemaCodeVisitor` (which exceeded the 200-line `function-length`
 *  budget) so the factory stays a thin descriptor over the shared analyzer. */
async function runSchemaCodeVisit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string) {
  const { defaults, parseMigrationOps, extractDdlColumnNames, extractDdlTableColumns } = await getSchemaCodeAnalyzer();
  const pm = await _getProvenanceModule();
  const violations: Violation[] = [];

  // Pipeline config for this analyzer (moved before table extraction, needed
  // by the table-source registry and provenance context).
  const schemaConfig = (context.config ?? {}) as Record<string, unknown>;
  // Spec 70 R1 — the corpus's named dialect (or null) threads to the DDL
  // extractors so DO-local DDL parses instead of regex. A null dialect is
  // cannot-fire (no DDL facts).
  const dialect = schemaConfig.sqlDialect as Dialect | null | undefined;

  // Spec 29 R2: Extract ORM table names via declarative table-source registry.
  // Adding an ORM is now a config entry, not code.  Falls back to Drizzle
  // entries when no user-specified tableSources are configured.
  const ormTables: string[] = [];
  const tableProvenances: Array<{ table: string; source: any }> = [];
  const tableSources = (schemaConfig.tableSources as any[]) ?? [
    { kind: 'callee', name: 'pgTable', arg: 0, description: 'Drizzle PostgreSQL table' },
    { kind: 'callee', name: 'mysqlTable', arg: 0, description: 'Drizzle MySQL table' },
    { kind: 'callee', name: 'sqliteTable', arg: 0, description: 'Drizzle SQLite table' },
  ];
  if (tableSources.length > 0) {
    const registered = extractTablesFromRegistry(tableSources, {
      ast: ast as AST,
      adapter: adapter as LanguageAdapter,
      sourceCode,
      filePath: context.filePath,
    });
    for (const { table, source } of registered) {
      ormTables.push(table);
      tableProvenances.push({ table, source });
    }
  }

  // Extract DDL from sql.exec(...) string literals inside Durable Object classes.
  // These are CREATE TABLE / DROP TABLE statements at runtime that migration
  // discovery never sees.  Extracting them completes the authoritative catalog
  // so unknown-table doesn't false-positive on DO-local tables.
  const doDDL: string[] = [];
  const doTemplateDDL = /`([^`]*(?:CREATE|DROP|ALTER)\s+(?:TABLE|VIRTUAL\s+TABLE)\s+[^`]+)`/gis;
  const doStringDDL = /(["'])((?:\s*(?:CREATE|DROP|ALTER)\s+(?:TABLE|VIRTUAL\s+TABLE)\s+[^"']+))\1/gis;
  let ddlMatch: RegExpExecArray | null;
  while ((ddlMatch = doTemplateDDL.exec(sourceCode)) !== null) {
    const sql = ddlMatch[1].trim();
    if (sql) doDDL.push(sql);
  }
  while ((ddlMatch = doStringDDL.exec(sourceCode)) !== null) {
    const sql = ddlMatch[2].trim();
    if (sql) doDDL.push(sql);
  }
  const doDDLSql = doDDL.length > 0 ? doDDL.join(';\n') : null;
  const doDDLColumns = doDDLSql ? extractDdlColumnNames(doDDLSql, dialect ?? null) : [];
  const doDDLTableColumns = doDDLSql ? extractDdlTableColumns(doDDLSql, dialect ?? null) : {};

  // Build provenance context for this file — defaults from DEFAULT_SCHEMA_CONFIG
  const detectionMode = ((schemaConfig.detection as any)?.mode as string) ?? ('hybrid' as any);
  const provenanceContext = pm.buildProvenanceContext(ast as AST, adapter as LanguageAdapter, sourceCode, {
    mode: detectionMode,
    dbBindingNames: (schemaConfig.dbBindingNames as string[]) ?? defaults.dbBindingNames,
    dbWrapperNames: (schemaConfig.dbWrapperNames as string[]) ?? defaults.dbWrapperNames,
    // Spec 70 criterion 8 — thread the corpus's named dialect so R3 can prove
    // a receiver by its parsed SQL argument (the criterion-9 type-annotation
    // tests are gone). Mirrors buildSchemaProvenanceContext in the analyzer.
    sqlDialect: dialect ?? null,
  });

  // Spec 70 criterion 2 — the declaration-resolution environment `identifyHandle`
  // reads for handle admission (mirrors buildSchemaHandleEnv). Absent for a
  // package-scoped language, which has no local binding env and resolves
  // cross-file.
  const handleEnv: RootResolutionEnv | undefined =
    resolvesReceiversByPackage((adapter as LanguageAdapter).name)
      ? undefined
      : {
          provenance: provenanceContext.dbProvenanced,
          bindings: buildBindingEnv(ast as AST, adapter as LanguageAdapter, sourceCode),
          adapter: adapter as LanguageAdapter,
          sourceCode,
        };

  // File gate — skip files without DB usage
  if (!passesFileGate(context.filePath, sourceCode, schemaConfig, provenanceContext)) {
    const facts: Record<string, unknown> = { [context.filePath]: { tableRefs: [], ormTables, tableProvenance: tableProvenances } };
    if (doDDL.length > 0) {
      (facts[context.filePath] as any).ddlOps = parseMigrationOps(doDDLSql!, dialect ?? null);
      if (doDDLColumns.length > 0) (facts[context.filePath] as any).ddlColumns = doDDLColumns;
      if (Object.keys(doDDLTableColumns).length > 0) (facts[context.filePath] as any).ddlTableColumns = doDDLTableColumns;
    }
    return { violations: [], facts };
  }

  // Build known-tables set from schemas config (pre-pipeline + DB-loaded schemas)
  const schemas = (schemaConfig.schemas as any[]) ?? [];
  const knownTablesArr: string[] = (schemaConfig.knownTables as string[]) ?? [];
  const allTables = new Set<string>();
  for (const t of knownTablesArr) allTables.add(t);
  for (const schema of schemas) {
    for (const table of (schema.tables ?? [])) {
      allTables.add(table.name);
    }
  }

  // Find table references (per-file, uses allTables for short-id false-positive
  // filtering). The `unresolved`/`unparseable` halves are no longer consumed
  // here: both the `unresolved-query` (Spec 58 R1 / 70 1b) and `unparseable`
  // (Spec 70 R2) coverage diagnostics are re-derived corpus-side
  // (classifyUnresolvedQuerySites / classifyUnparseableSql →
  // buildReceiverDiagnostics), so this visitor stops emitting them.
  const { references: tableRefs } = findTableReferences(ast as AST, adapter as LanguageAdapter, sourceCode, { config: schemaConfig, provenanceContext, allTables, handleEnv });

  // Check naming conventions
  if (schemaConfig.checkNamingConventions !== false) {
    violations.push(...checkNamingConventions(tableRefs, context.filePath));
  }

  // Check query patterns
  if (schemaConfig.validateQueryPatterns !== false) {
    violations.push(...checkQueryPatterns(ast as AST, adapter as LanguageAdapter, sourceCode, schemaConfig));
  }

  // Check SQL injection
  violations.push(...checkSQLInjection(ast as AST, adapter as LanguageAdapter, sourceCode));

  // Emit facts for the Stage 3 reducer. Fluent-builder references
  // (`origin: 'query-builder'`) are excluded from the unknown-table check:
  // a scratch/test table name carried by `db('t').select(...)` is not a
  // schema catalog miss, and feeding it in flips the 10:1 fail-open ratio.
  const fileFacts: Record<string, unknown> = {
    tableRefs: tableRefs
      .filter((r) => (r as { origin?: string }).origin !== 'query-builder')
      .map((r: { table: string; type: string; location: { line: number; column: number }; context: string }) => ({
        table: r.table,
        type: r.type,
        line: r.location.line,
        column: r.location.column,
        context: r.context,
      })),
    ormTables,
    tableProvenance: tableProvenances,
  };
  if (doDDL.length > 0) {
    (fileFacts as any).ddlOps = parseMigrationOps(doDDLSql!, dialect ?? null);
    if (doDDLColumns.length > 0) (fileFacts as any).ddlColumns = doDDLColumns;
    if (Object.keys(doDDLTableColumns).length > 0) (fileFacts as any).ddlTableColumns = doDDLTableColumns;
  }

  return {
    violations,
    facts: { [context.filePath]: fileFacts },
  };
}

/**
 * Schema code visitor (every format with schema facts) — per-file analysis for naming conventions,
 * query patterns, SQL injection, table references, and ORM table extraction.
 *
 * @returns The schema-code stage-2 visitor.
 */
export function createSchemaCodeVisitor(): Stage2Visitor {
  return {
    name: 'schema-code',
    stage: 'visitor',
    // Every format that supplies `schema-usage-candidates` (tsc enforces the
    // list is complete), so a language with schema facts is never skipped here.
    extensions: extensionsSupplying('schema-usage-candidates', ['typescript', 'tsx', 'javascript', 'go']),
    getRuleIds: () => getRuleIdsFor('schema'),
    visit: runSchemaCodeVisit,
    defaultConfig: {},
    description: 'Per-file schema analysis: naming conventions, query patterns, SQL injection, table references',
    category: 'database',
  };
}
