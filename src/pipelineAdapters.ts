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

import { vocabularyOf } from './languages/vocabulary.js';
import { perLanguage, resolvesReceiversByPackage } from './phase/languageSupport.js';
import { functionRows, hasFunctionRows, type FunctionRow } from './codeIndex/functionRows.js';
import { functionRow } from './codeIndex/functionIndex.js';
import { formatFor } from './phase/formats.js';
import path from 'path';
import { MIGRATED_RULES } from './phase/rules/registry.js';
import type { IndexFactsEntry, Stage2Visitor, Stage3Reducer, VisitorContext, ReducerContext, AuditOptions } from './types.js';
import type { AST, LanguageAdapter } from './languages/types.js';
import { computeContentHash } from './utils/contentHash.js';
import { extensionsSupplying } from './phase/formatExtensions.js';
import { findTableReferences } from './analyzers/universal/schema/codeAnalysis.js';
import { parseMigrationOps, extractDdlColumnNames, extractDdlTableColumns } from './analyzers/universal/schema/migrations.js';
import { DEFAULT_SCHEMA_CONFIG } from './analyzers/universal/schema/config.js';
import {
  passesFileGate,
  extractTablesFromRegistry,
} from './analyzers/universal/schema/discovery.js';
import { buildBindingEnv } from './languages/provenance/receiverRoot.js';
import { type RootResolutionEnv } from './core/provenance/rootClassification.js';
import type { Dialect } from './facts/sql.js';
import type { TableReference } from './facts/schema.js';
import { inCatalogScope } from './core/schemaNames.js';
import { classifyExportKind } from './conventions/conventionMiner.js';

// ── Rule ID helpers ──────────────────────────────────────────────────────────

function getRuleIdsFor(name: string): string[] {
  return MIGRATED_RULES.filter((r) => r.analyzer === name).map((r) => r.id);
}

// ── Function-Index visitor (infrastructure) ──────────────────────────────────
// Always-on Stage 2 visitor that populates the `functions` table with
// per-file definitions so the conventions and cross-domain reducers have data
// to mine — even on a cold run with no prior `index sync`.
// The function_calls table is rebuilt post-pipeline after functions rows have
// their auto-increment IDs assigned.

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
  const { ast, adapter, sourceCode, filePath, context, indexFacts } = opts;
  const modules = adapter.moduleSystem;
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
  if (modules) {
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
    const virtualModules = (context.config as { importVirtualModules?: string[] }).importVirtualModules;
    const tsconfigAliases = (context.config as {
      tsconfigAliases?: {
        pathPatterns?: string[];
        paths?: Record<string, string[]>;
        baseUrl?: string;
      };
    }).tsconfigAliases;
    for (const [i, imp] of staticImportInfos.entries()) {
      const { classification, resolvedPath } = modules.classify(imp.source, filePath, {
        corpusFiles,
        virtualModules,
        pathAliases: tsconfigAliases,
        projectRoot: context.projectRoot,
      });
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

  const dynamicImports = modules?.dynamicLoads(langAdapter, langAst, sourceCode) ?? [];
  // `export … from 'm'` depends on `m` as an import does, so the invariants
  // (module-boundary, import-ban) judge it the same way.
  const reExports = modules?.reExports(langAdapter, langAst, sourceCode) ?? [];

  // Exports via the adapter's canonical extractExports()
  // Returns ExportInfo[] with isDefault — used by both invariants and conventions (B2)
  const exportInfos = langAdapter.extractExports(langAst);

  return {
    imports: [...staticImports, ...dynamicImports, ...reExports],
    exports: exportInfos,
  };
}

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
    feedsInvariants: true,
    getRuleIds: () => [],
    async visit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string) {
      const filePath = context.filePath;
      if (!filePath) return { violations: [], facts: {} };

      // A file a path profile takes out of analysis is not indexed; the
      // invariants still judge it, so it gets its imports and exports alone.
      if (context.analysisExcluded) {
        const { imports, exports } = collectImportExportFacts({
          ast: ast as AST, adapter: adapter as LanguageAdapter, sourceCode, filePath, context, indexFacts: [],
        });
        return { violations: [], facts: { [filePath]: { imports, exports: exports.map((exp) => ({ ...exp, kind: null })) } } };
      }

      const indexFacts: IndexFactsEntry[] = [];

      if (!hasFunctionRows(filePath)) return { violations: [], facts: {} };

      // The file's `functions` rows from the one row builder `index.sync`
      // also uses, replacing whatever the file had.
      indexFacts.push({
        table: 'functions',
        data: { _action: 'clear-by-file', file_path: filePath },
      });
      const unusedImportsConfig = (context.config as { unusedImportsConfig?: AuditOptions['unusedImportsConfig'] }).unusedImportsConfig;
      const rows = functionRows(
        { file: filePath, format: formatFor(filePath), source: sourceCode, ast: ast as AST, adapter: adapter as LanguageAdapter },
        { unusedImportsConfig },
      );
      // File-level content hash, shared by every function row this file emits.
      // detectChangedFunctions stores the same value (from its own read of the
      // file) so a later `changed` run can skip the re-scan when the file's
      // whole content is unchanged.
      const fileHash = computeContentHash(sourceCode);
      const now = new Date().toISOString();
      for (const fn of rows) {
        indexFacts.push({ table: 'functions', data: functionRow(fn, now, fileHash), conflictKey: 'name, file_path, line_number' });
      }

      // Spec 60 — import classification (the `import_specifiers` rows) runs only
      // for languages with a module system: the normalization probe list has no
      // `.go` extension, so applying it to Go relative imports would manufacture
      // false `internal-broken` rows. Every language still reports its imports and
      // exports, which the invariant rules (import-ban, naming) judge.
      if ((adapter as LanguageAdapter).moduleSystem) {
        indexFacts.push({
          table: 'import_specifiers',
          data: { _action: 'clear-by-file', file_path: filePath },
        });
      }

      const { imports: importFacts, exports: exportInfos } = collectImportExportFacts({
        ast: ast as AST,
        adapter: adapter as LanguageAdapter,
        sourceCode,
        filePath,
        context,
        indexFacts,
      });

      // Each export's kind, as the naming miner partitions them, so a naming
      // rule scoped to a kind judges the same population the miner counted.
      // `null`: not an exported function (a constant, type, class).
      // A function exported through a clause (`function useThing(){}` + `export
      // { useThing }`) carries no export flag of its own: find it by name.
      const exportedFns = new Map<string, FunctionRow>();
      const fnsByName = new Map<string, FunctionRow>();
      for (const fn of rows) {
        if (fn.metadata?.isExported && !exportedFns.has(fn.name)) exportedFns.set(fn.name, fn);
        if (!fnsByName.has(fn.name)) fnsByName.set(fn.name, fn);
      }
      const kindedExports = exportInfos.map((exp) => {
        const key = exp.local ?? exp.name;
        const fn = exportedFns.get(key) ?? (exp.source === undefined ? fnsByName.get(key) : undefined);
        return { ...exp, kind: fn ? classifyExportKind({ name: fn.name, entity_type: fn.metadata?.entityType, component_type: fn.metadata?.componentType }) : null };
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

// Scope-awareness ("Stage 4, and measure the gate"): the corpus-wide graph/cycle
// work is only meaningful on a full audit. On a scoped/diff run each reducer
// short-circuits with `notRunReason` BEFORE any corpus-wide work — the gate is in
// the design, not retrofitted after the budget blows.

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
        if (!Array.isArray(rules) || rules.length === 0) {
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
          Record<string, { imports?: Array<{ moduleSpecifier: string; isStatic: boolean; isDynamic: boolean; isRequire: boolean; line: number; resolvedPath?: string | null }>; exports?: Array<{ name: string; location?: { start: { line: number } }; isDefault: boolean; kind?: string | null; source?: string; local?: string }> }> | undefined;

        let fileData: Map<string, {
          imports: Array<{ moduleSpecifier: string; isStatic: boolean; isDynamic: boolean; isRequire: boolean; line: number; resolvedPath?: string | null }>;
          exports: Array<{ name: string; line: number; kind?: string | null }>;
        }> | undefined;

        if (functionIndexFacts) {
          fileData = new Map();
          const projectRoot = context.projectRoot;
          // An import its module system left unresolved (a language without one,
          // Go: `example.com/app/db` names the package directory db/) resolves
          // through the language's own module resolver, once per run, so a
          // module-boundary judges it as it judges a TypeScript import.
          const corpus = new Set(((context.config as { corpusFiles?: string[] }).corpusFiles) ?? files);
          const resolverFor = perLanguage((support) => support.modules({ corpusFiles: corpus, projectRoot }));
          const resolveUnresolved = (spec: string, absFile: string): string | null => {
            const [target] = resolverFor(absFile).resolve(spec, absFile);
            return target === undefined ? null : path.relative(projectRoot, target).split(path.sep).join('/');
          };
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
                  resolvedPath: imp.resolvedPath === undefined
                    ? resolveUnresolved(imp.moduleSpecifier, path.isAbsolute(filePath) ? filePath : path.join(projectRoot, filePath))
                    : imp.resolvedPath === null ? null : (path.isAbsolute(imp.resolvedPath) ? path.relative(projectRoot, imp.resolvedPath) : imp.resolvedPath).split(path.sep).join('/'),
                })),
                // A re-export (`export { x } from './x'`, `export *`) is judged where it
                // is declared; one that names it anew (`{ x as Y } from`, `* as ns`) only here.
                exports: (data.exports || []).filter((exp) => exp.source === undefined || (exp.local !== undefined && exp.local !== exp.name)).filter((exp) => exp.name !== '*').map((exp) => ({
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
          // The engine spells files relative to the project; one outside it (`../x.ts`) is
          // spelled absolute, as every other analyzer spells it, so a report has one per file.
          violations: (result.violations ?? []).map((v) => (v.file?.startsWith('../') ? { ...v, file: path.resolve(context.projectRoot, v.file) } : v)),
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

/** The schema-code visitor's per-file `visit` body, extracted from
 *  `createSchemaCodeVisitor` (which exceeded the 200-line `function-length`
 *  budget) so the factory stays a thin descriptor over the shared analyzer. */
async function runSchemaCodeVisit(ast: unknown, adapter: unknown, context: VisitorContext, sourceCode: string) {
  const defaults = DEFAULT_SCHEMA_CONFIG;
  const pm = await _getProvenanceModule();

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
          catalog: vocabularyOf(adapter as LanguageAdapter, 'receiverInference').handleCatalog,
          provenance: provenanceContext.dbProvenanced,
          bindings: buildBindingEnv(ast as AST, adapter as LanguageAdapter, sourceCode),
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

  // Naming, query-count and SQL-injection findings are the phase rules' alone
  // (table-naming, too-many-queries, sql-injection); this visitor emits facts.

  // Emit facts for the Stage 3 reducer. Fluent-builder references
  // (`origin: 'query-builder'`) are excluded from the unknown-table check:
  // a scratch/test table name carried by `db('t').select(...)` is not a
  // schema catalog miss, and feeding it in flips the 10:1 fail-open ratio.
  const fileFacts: Record<string, unknown> = {
    tableRefs: tableRefs
      .filter((r) => inCatalogScope((r as { origin?: TableReference['origin'] }).origin))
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
    violations: [],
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
