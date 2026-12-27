/**
 * Schema table discovery: tables declared through ORM registries (Drizzle,
 * Knex, TypeORM builders) and the file gate that decides whether a file can
 * hold database code at all.
 *
 * Dependency direction is leaf → parent:
 *   discovery.ts ──(types, migrations, config, codeAnalysis)
 */

import { SQL_READER } from '../../../languages/index.js';
import type { AST, LanguageAdapter, ASTNode, ImportInfo } from '../../../languages/types.js';
import type { ProvenanceContext } from '../../../languages/provenance/provenance.js';
import type { TableProvenance, RegistryExtractionContext } from './types.js';
import type { SchemaAnalyzerConfig, TableSourceEntry } from '../../../facts/schema.js';
import {
  DB_BINDING_NAMES,
  SQL_TAG_NAMES,
} from './config.js';
import { readModuleFromDisk, extractReExports } from './migrations.js';
import { getCallee } from '../../../languages/readers/tableReferences.js';
import { matchesAnyGlob } from '../../../utils/globMatch.js';

/** The SQL questions this module asks, from the shared SQL reader. */
const { hasSqlTag: hasSqlTagIn } = SQL_READER;

/**
 * Pre-filter: only analyze files that show DB usage.
 * Checks: .sql/migration glob, D1/SQL imports, env-binding patterns, DB calls.
 *
 * @param filePath The file under consideration.
 * @param sourceCode The raw source text.
 * @param config Schema analyzer configuration (globs, DB names, tag names).
 * @param provenanceContext Provenance-based DB detection context (Spec 21).
 * @returns True when the file shows DB usage and should be analyzed.
 */
/**
 * Legacy name-based DB detection: D1/SQL imports, env bindings, and
 * receiver.method call patterns. Used in 'names' mode or when no provenance
 * context is supplied.
 */
function detectDbUsageByName(sourceCode: string, config: SchemaAnalyzerConfig): boolean {
  // Check for D1 or SQL API imports
  const importPatterns = [
    /import\s+.*\b(D1Database|D1PreparedStatement|D1Result)\b/,
    /import\s+.*from\s+['"].*d1['"]/,
    /import\s+.*from\s+['"].*pg['"]/,
    /import\s+.*from\s+['"].*mysql['"]/,
    /import\s+.*from\s+['"].*sqlite['"]/,
    /import\s+.*from\s+['"].*knex['"]/,
    /import\s+.*from\s+['"].*drizzle['"]/,
    /import\s+.*from\s+['"].*prisma['"]/,
  ];
  for (const pat of importPatterns) {
    if (pat.test(sourceCode)) return true;
  }

  // Check for env-binding patterns (e.g., env.DB in Cloudflare Workers)
  const bindingNames = config.dbBindingNames ?? [...DB_BINDING_NAMES];
  for (const binding of bindingNames) {
    if (sourceCode.includes(binding)) return true;
  }

  // Spec 69 §10 — no receiver.method name loop: a `db.query(...)` call is only a
  // DB-context signal via declaration resolution (provenanceContext), not by
  // matching `db`/`database`/`sql`/`stmt` against a name list.
  return false;
}

/**
 * Detect SQL tagged template literals — a syntax feature, not a naming
 * convention (e.g. sql\`SELECT ...\`).
 *
 * Spec 70 §13 — the tag + leading-SQL-keyword form (`sql\`SELECT`, `sql\`INSERT`,
 * …) was the schema family's fourteenth SQL-content regex. It is an *admission*
 * gate, not a content parser, so the right fix is to drop the keyword filter
 * entirely and admit on the syntax alone (identifier followed by a backtick):
 * any `sql\`…\`` / `db\`…\`` template passes, and `parseSqlTables` decides what
 * the content means. The keyword filter could only *miss* a real template — a
 * CTE-leading `sql\`WITH …\`` or `sql\`PRAGMA …\`` would not match and the file
 * would be skipped, silently dropping its table references. A non-SQL template
 * admitted here is a cheap cannot-fire, never a false finding.
 * @param sourceCode - The file's source text, scanned for a tag template.
 * @param config - Schema analyzer configuration carrying `sqlTagNames`.
 * @returns True when the source contains a `<tag>\`` template for any
 *   configured SQL tag name.
 */
export function hasSqlTag(sourceCode: string, config: SchemaAnalyzerConfig): boolean {
  return hasSqlTagIn(sourceCode, config.sqlTagNames ?? [...SQL_TAG_NAMES]);
}

/**
 * Decide whether a file should be scanned for DB usage (the file gate).
 *
 * SQL files and migration directories always pass. In provenance modes the
 * gate defers to DB-provenanced identifiers; in name mode it falls back to
 * name-based DB detection.
 *
 * @param filePath Path of the file being gated.
 * @param sourceCode Contents of the file being gated.
 * @param config Schema analyzer configuration (globs, tag names).
 * @param provenanceContext Optional provenance metadata for DB detection.
 * @returns True when the file should be scanned for schema references.
 */
export function passesFileGate(
  filePath: string,
  sourceCode: string,
  config: SchemaAnalyzerConfig,
  provenanceContext?: ProvenanceContext,
): boolean {
  // Always pass .sql files and migration directories
  const gateGlobs = config.fileGateGlobs ?? ['**/*.sql', '**/migrations/**'];
  if (matchesAnyGlob(filePath, gateGlobs)) {
    return true;
  }

  // Spec 21: Provenance-first DB detection — if any identifier is DB-provenanced,
  // this file passes the gate. This replaces the regex patterns for import/environment/
  // receiver.method checks in hybrid and provenance modes.
  if (provenanceContext && provenanceContext.mode !== 'names') {
    if (provenanceContext.dbProvenanced.size > 0) {
      return true;
    }
    // Spec 70 criterion 9 — DB-shaped activity (a DB/ORM method call whose
    // receiver is type-annotated but unproven) is still DB context. A file whose
    // only DB signal is such a handle with a dynamic SQL argument must NOT be
    // dropped: the analyzers report the site as unproven rather than silently
    // clean. `dbActivity` is a shape signal, never a handle decision.
    if (provenanceContext.dbActivity.size > 0) {
      return true;
    }
  }

  // Legacy name-based detection — used in 'names' mode or when no provenance context
  if (!provenanceContext || provenanceContext.mode === 'names') {
    if (detectDbUsageByName(sourceCode, config)) return true;
  }

  // Check for SQL tagged template literals (syntax feature, not naming convention)
  return hasSqlTag(sourceCode, config);
}

/**
 * Extract table references from registry-shaped table sources (callee + decorator).
 * R2.1: Only tagged template SQL and DB-call patterns produce candidates.
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param tableSources Registry entries (callee/decorator) to match.
 * @param ctx Extraction context carrying the AST, adapter, source text, file
 *   path, and an optional module reader.
 * @returns Extracted table names with ORM-registry provenance.
 */
export function extractTablesFromRegistry(
  tableSources: TableSourceEntry[],
  ctx: RegistryExtractionContext
): Array<{ table: string; source: TableProvenance }> {
  if (!ctx.ast || !tableSources || tableSources.length === 0) return [];

  const results: Array<{ table: string; source: TableProvenance }> = [];
  const importMap = resolveImportMap(ctx.ast, ctx.adapter, ctx.sourceCode);
  const resolved: RegistryExtractionContext = { ...ctx, importMap };

  for (const entry of tableSources) {
    if (entry.kind === 'callee') {
      extractCalleeTables(entry, resolved, results);
    } else if (entry.kind === 'decorator') {
      extractDecoratorTables(entry, resolved, results);
    }
  }

  return results;
}

/**
 * Resolve import statements to a module → (importedName → localName) map.
 *
 * For non-aliased imports (`import { pgTable } from 'x'`) the imported and
 * local names are identical.  For aliased imports (`import { pgTable as table }`)
 * the map records `pgTable → table`, so the callee-extraction logic can trace
 * the call-site identifier back to the original export name.
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param _sourceCode The raw source text (unused; kept for signature parity).
 * @returns A module → (imported name → local name) map.
 */
function resolveImportMap(
  ast: AST,
  adapter: LanguageAdapter,
  _sourceCode: string
): Map<string, Map<string, string>> {
  const map = new Map<string, Map<string, string>>();
  try {
    const imports: ImportInfo[] = adapter.extractImports(ast);
    for (const imp of imports) {
      if (!map.has(imp.source)) {
        map.set(imp.source, new Map());
      }
      const nameMap = map.get(imp.source)!;
      for (const spec of imp.specifiers) {
        const localName = spec.alias || spec.name;
        if (spec.isDefault || spec.isNamespace) {
          // `import knex from 'knex'` or `import * as knex from 'knex'`
          // Key is the module specifier; value is the local binding.
          nameMap.set(spec.name, localName);
        } else {
          // `import { pgTable as table } from 'x'`
          // Key is the original export name; value is the local alias.
          nameMap.set(spec.name, localName);
        }
      }
    }
  } catch {
    // Gracefully handle adapters that don't support extractImports
  }
  return map;
}

/**
 * Resolve the call-site root identifier to the original package export name
 * when a `module` filter is set.  Handles two shapes:
 *
 *   1. Direct import — `import { pgTable } from 'drizzle-orm/pg-core'`
 *      (the root identifier is bound directly to `entry.module`).
 *   2. One-hop barrel re-export — `import { pgTable } from './db'` where
 *      `./db` does `export * from 'drizzle-orm/pg-core'` (or a named
 *      re-export).  Only ONE hop is traced; a barrel that re-exports from
 *      another local module is treated as unresolved.
 *
 * @param moduleFilter The required originating module.
 * @param rootId The call-site root identifier.
 * @param ctx Extraction context (import map, file path, module reader).
 * @returns The original export name, or null when unresolved.
 */
function resolveImportedName(
  moduleFilter: string,
  rootId: string,
  ctx: RegistryExtractionContext
): string | null {
  const { importMap, filePath, readModule } = ctx;
  if (!importMap) return null;

  // 1. Direct import from the required module.
  const direct = importMap.get(moduleFilter);
  if (direct) {
    for (const [name, local] of direct) {
      if (local === rootId) return name;
    }
    // The module is imported, but rootId is not one of its bindings.
    return null;
  }

  // 2. One-hop barrel re-export through a local module.
  for (const [specifier, nameMap] of importMap) {
    // Only relative/absolute module specifiers can be local barrels.
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;

    // Which name does this local module bind to rootId?
    let localImportedName: string | null = null;
    for (const [name, local] of nameMap) {
      if (local === rootId) {
        localImportedName = name;
        break;
      }
    }
    if (!localImportedName) continue;

    const barrelSource = readModule
      ? readModule(filePath, specifier)
      : readModuleFromDisk(filePath, specifier);
    if (!barrelSource) continue;

    for (const reExport of extractReExports(barrelSource)) {
      if (reExport.source !== moduleFilter) continue;
      // `export * from 'x'` — every name maps to itself (no rename).
      if (reExport.star) return localImportedName;
      // `export { a as b } from 'x'` — local export name → original name.
      const original = reExport.renamed.get(localImportedName);
      if (original) return original;
    }
  }

  return null;
}

/**
 * Extract the string literal at a specific argument position from a
 * call_expression node. Counts string/template arguments in order;
 * skips non-string children (like `(` / `,` / `)` delimiters and
 * non-string argument expressions).
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param argIndex The 0-based string-argument position to extract.
 * @returns The unquoted string at that position, or null when absent.
 */
function getArgStringLiteral(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  argIndex: number
): string | null {
  if (adapter.callTarget(node) === null) return null;
  const arg = adapter.callArguments(node).filter((a) => adapter.isStringLiteral(a))[argIndex];
  if (!arg) return null;
  const text = adapter.getNodeText(arg, sourceCode).trim();
  const quoted =
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('`') && text.endsWith('`'));
  return quoted ? text.slice(1, -1) : text;
}

/**
 * Resolve the call-site callee to the name to match against `entry.name`.
 *
 * When no module filter is set, match the call-site callee literally. When a
 * module filter IS set, resolve the root identifier through the import map to
 * find the original imported name — this handles aliased imports
 * (e.g. `import { pgTable as table }`), default imports used as method
 * receivers (e.g. `knex.schema.createTable`), and one-hop barrel re-exports
 * (e.g. `import { pgTable } from './db'`).
 *
 * @param entry The table-source entry being resolved.
 * @param callee The raw callee text at the call site.
 * @param ctx The registry extraction context (import map, etc.).
 * @returns The name to match, or null when the callee cannot be resolved.
 */
function resolveCalleeMatchName(
  entry: TableSourceEntry,
  callee: string,
  ctx: RegistryExtractionContext
): string | null {
  const rootId = callee.split('.')[0];

  if (!entry.module) {
    return callee;
  }

  const importedName = resolveImportedName(entry.module, rootId, ctx);
  if (!importedName) return null;

  // Reconstruct the callee with the imported name replacing the local.
  // For simple calls: `table(...)` where rootId='table', importedName='pgTable'
  //   → 'pgTable'
  // For member calls: `knex.schema.createTable(...)` where rootId='knex'
  //   → 'knex.schema.createTable' (unchanged, root=imported)
  return importedName + callee.substring(rootId.length);
}

/**
 * Walk call_expression nodes for callee-shaped table-source entries.
 *
 * @param entry The callee-shaped registry entry to match.
 * @param ctx Shared extraction context (AST, adapter, source, import map, reader).
 * @param results Accumulator for extracted table references.
 */
function extractCalleeTables(
  entry: TableSourceEntry,
  ctx: RegistryExtractionContext,
  results: Array<{ table: string; source: TableProvenance }>
): void {
  const { ast, adapter, sourceCode } = ctx;
  const nodes = adapter.findNodes(ast, {
    custom: (n: ASTNode) => adapter.callTarget(n) !== null,
  });

  for (const node of nodes) {
    const callee = getCallee(node, adapter, sourceCode);
    if (!callee) continue;

    const calleeNameToMatch = resolveCalleeMatchName(entry, callee, ctx);
    if (!calleeNameToMatch) continue;

    const matches = calleeNameToMatch === entry.name ||
                    calleeNameToMatch.endsWith('.' + entry.name);
    if (!matches) continue;

    const table = getArgStringLiteral(node, adapter, sourceCode, entry.arg);
    if (!table) continue;

    results.push({
      table,
      source: {
        table,
        tier: 'orm-registry',
        sourceFile: ctx.filePath,
        description: entry.description || `ORM: ${entry.name}`,
      },
    });
  }
}

/**
 * Walk decorator nodes for decorator-shaped table-source entries.
 * Handles both argument-bearing decorators (@Entity('table')) and
 * bare decorators (skipped — no table name to extract).
 *
 * @param entry The decorator-shaped registry entry to match.
 * @param ctx Shared extraction context (AST, adapter, source, import map, reader).
 * @param results Accumulator for extracted table references.
 */
function extractDecoratorTables(
  entry: TableSourceEntry,
  ctx: RegistryExtractionContext,
  results: Array<{ table: string; source: TableProvenance }>
): void {
  const { ast, adapter, sourceCode } = ctx;
  const nodes = adapter.findNodes(ast, {
    custom: (n: ASTNode) => adapter.getNodeType(n) === 'decorator',
  });

  for (const node of nodes) {
    if (!node.children) continue;

    // Find the call_expression child (decorator with args, e.g. @Entity('tbl'))
    const callExpr = node.children.find((child) => adapter.callTarget(child) !== null) ?? null;
    if (!callExpr) continue; // bare decorator — no args to extract

    const callee = getCallee(callExpr, adapter, sourceCode);
    if (!callee) continue;

    const calleeNameToMatch = resolveCalleeMatchName(entry, callee, ctx);
    if (!calleeNameToMatch) continue;

    const matches = calleeNameToMatch === entry.name ||
                    calleeNameToMatch.endsWith('.' + entry.name);
    if (!matches) continue;
    const table = getArgStringLiteral(callExpr, adapter, sourceCode, entry.arg);
    if (!table) continue;

    results.push({
      table,
      source: {
        table,
        tier: 'orm-registry',
        sourceFile: ctx.filePath,
        description: entry.description || `Decorator: ${entry.name}`,
      },
    });
  }
}
