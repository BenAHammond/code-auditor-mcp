/**
 * ORM Adapter Types — Spec 15 R2
 *
 * ORM adapters extract table references and schema definitions from
 * ORM-specific source code patterns (Drizzle, Prisma). They complement the
 * raw-SQL table references, feeding the schema facts that cross-domain
 * lifecycle analysis reads.
 */

import type { AST, LanguageAdapter } from '../types.js';

// ---------------------------------------------------------------------------
// Extracted table reference: what an ORM call reads or writes, and where
// ---------------------------------------------------------------------------

/**
 * One reference to a database table found in ORM code (a query, insert,
 * update, etc.), with its location and the flags that say when it counts.
 * Produced by `OrmAdapter` implementations for the schema analyzer.
 */
export interface OrmTableReference {
  table: string;
  /** The chain's receiver root is a transaction handle the enclosing function was handed. */
  handedHandle?: boolean;
  type: 'select' | 'insert' | 'update' | 'delete' | 'create' | 'reference';
  location: { line: number; column: number };
  context: string;
  /** `table` is a table object's binding: the reference counts only when the
   *  run's ORM schema declares that object. */
  objectOnly?: boolean;
  /** `collection-adapter`: a table object handed to code that reads and writes it. */
  origin?: 'collection-adapter';
  /** A relation's target (`components: many(t)` in `relations(…)`): `table` is
   *  read when a relational query asks for this key (`with: { components }`). */
  relation?: string;
  /** A relational query asks for the relation `table` names (`with: { components }`). */
  withKey?: boolean;
}

// ---------------------------------------------------------------------------
// ORM Adapter interface
// ---------------------------------------------------------------------------

/**
 * The plug-in interface for one ORM (e.g. Drizzle, Prisma): which files it
 * handles and how it pulls table references and schema facts out of them for
 * the schema analyzer.
 */
export interface OrmAdapter {
  /** Unique name for this adapter (e.g. "drizzle", "prisma") */
  readonly name: string;

  /** File extensions this adapter handles */
  readonly fileExtensions: string[];

  /**
   * Whether this adapter can handle the given file.
   * Default checks file extension, but adapters can override for
   * content-based detection (e.g. Prisma checks for `schema.prisma`).
   */
  supportsFile(filePath: string): boolean;

  /**
   * Extract table references from ORM-specific patterns in the AST.
   * Called during per-file analysis when the file matches this adapter.
   *
   * @param ast        — Parsed AST of the source file
   * @param adapter    — Language adapter for AST navigation
   * @param sourceCode — Raw source text
   * @returns Array of extracted table references
   */
  extractTableReferences(
    ast: AST,
    adapter: LanguageAdapter,
    sourceCode: string,
  ): OrmTableReference[];

}
