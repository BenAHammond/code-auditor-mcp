/**
 * Shared types for the schema analyzer family.
 *
 * Split out of UniversalSchemaAnalyzer.ts (Spec 33 item 15) so the
 * migration/DDL, discovery, table-analysis, and JSON-schema modules can each
 * import what they need without dragging in the whole analyzer — and without
 * creating a circular import through the class.
 */

import type { SchemaUsage } from '../../../types.js';
import type { AST, LanguageAdapter } from '../../../languages/types.js';
import type { Dialect } from '../../../mcp-tools/discoveryQueries.js';

export type { TableReference, SchemaAnalyzerConfig, TableSourceEntry } from '../../../facts/schema.js';
import type { TableReference, SchemaAnalyzerConfig, TableSourceEntry } from '../../../facts/schema.js';





/**
 * Per-table origin record — tracks which tier and source file contributed
 * a table to the catalog.
 */
export interface TableProvenance {
  table: string;
  tier: 'sql-migration' | 'orm-registry' | 'prisma-model' | 'external-config';
  sourceFile?: string;
  description?: string;
}

/**
 * A complete catalog entry: one table name with all its known sources.
 */
export interface TableCatalogEntry {
  table: string;
  sources: TableProvenance[];
}

/**
 * Resolution context threaded through the registry table extractors. Bundling
 * the AST + adapter + source + file-path + module-reader tuple keeps the
 * extractor signatures at three positional parameters (target + context +
 * accumulator) instead of six.
 *
 * `importMap` is populated by `extractTablesFromRegistry` before dispatch —
 * callers build the context without it.
 */
export interface RegistryExtractionContext {
  ast: AST;
  adapter: LanguageAdapter;
  sourceCode: string;
  filePath: string;
  importMap?: Map<string, Map<string, string>>;
  readModule?: (fromFile: string, specifier: string) => string | null;
}

/** A single DDL state transition parsed from migration SQL. */
export type MigrationOp = {
  op: 'CREATE' | 'DROP' | 'RENAME';
  table: string;
  newTable?: string;
  /** For a CREATE, the schema qualifying the new table. */
  schema?: string;
};

/** A single re-export statement from a barrel file. */
export interface ReExport {
  /** The module the statement re-exports from. */
  source: string;
  /** True for `export * from 'x'` (every name maps to itself). */
  star: boolean;
  /** For named re-exports: local export name → original package name. */
  renamed: Map<string, string>;
}
