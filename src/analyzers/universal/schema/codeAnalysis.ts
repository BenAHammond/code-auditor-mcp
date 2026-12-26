/**
 * SQL-context code analysis — table-reference extraction, SQL parsing, naming/
 * query/injection checks, and AST/source helper functions.
 *
 * Spec 34 — extracted from UniversalSchemaAnalyzer.ts so the SQL-context
 * analysis is importable and testable independently of the analyzer class.
 * Every function here is a module-level free function with a signature
 * identical to the original class method (minus `this`). Violations are built
 * with `createSchemaViolation` instead of `this.createViolation`.
 */

import { vocabularyOf } from '../../../languages/vocabulary.js';
import type { Violation, CoverageDiagnostic } from '../../../types.js';
import { findEnclosingFunctionIdentity, functionIdentityLabel, type FunctionIdentity } from '../../../languages/functionIdentity.js';
export { findEnclosingFunctionIdentity, functionIdentityLabel, type FunctionIdentity };
import type { AST, LanguageAdapter, ASTNode } from '../../../languages/types.js';
import { getCallExpressionCallee, getMemberExpressionReceiver, extractMemberExpressionProperty, resolveSiteDialect, type ProvenanceContext } from '../../../languages/provenance/provenance.js';
import { identifyHandle, admitsDbCallSite, type HandleVerdict } from '../../../languages/provenance/handleIdentification.js';
import { resolveReceiverRoot, buildBindingEnv, extractInterfaceFields } from '../../../languages/provenance/receiverRoot.js';
import { type RootResolutionEnv } from '../../../core/provenance/rootClassification.js';
import { SQL_TAG_NAMES } from './config.js';
import { DEFAULT_MAX_QUERIES_PER_FUNCTION } from '../../../core/queryLimits.js';
import type { SchemaAnalyzerConfig, TableReference } from '../../../facts/schema.js';
import { createSchemaViolation } from './violations.js';
import { SQL_READER } from '../../../languages/index.js';
import type { TypedRelation } from '../../../languages/index.js';
import type { Dialect, WarehouseDialect } from '../../../facts/sql.js';
import { collectDynamicSqlCandidates, offsetToLocation } from '../../../languages/readers/dynamicSqlCandidates.js';
import { extractQuerySiteOffsets } from '../../../languages/readers/querySiteOffsets.js';
import { extractOrmRefs, extractQueryBuilderRefs, extractCollectionAdapterRefs, resolveQuerySql, readSqlArguments, sqlParameterOwner, getCallee, getTemplateText, getFirstStringArgument, getCallLocation, hasTemplateArgument, literalNodeBody } from '../../../languages/readers/tableReferences.js';
import { receiverIsThisRooted } from '../../../languages/readers/dataAccessSyntax.js';
import type { FindTableReferencesContext, SqlArgReading, UnresolvedQuery } from '../../../languages/readers/tableReferences.js';
import { dynamicSqlMessage, isSystemTable, isTableValuedFunction, getNearestTableSuggestions, inCatalogScope } from '../../../core/schemaNames.js';

/** The SQL questions this module asks, from the shared SQL reader. */
const { parseSqlProgramTolerant, parseWarehouseProgram, collectTypedRelations, DEFAULT_SQL_DIALECT, NO_DRIVER_REASON } = SQL_READER;

/**
 * A DB-call whose SQL argument is a static string that a named dialect cannot
 * parse (e.g. SQLite `PRAGMA table_info(x)`, `VACUUM`, `ANALYZE`). The argument
 * is in a SQL position — provenance already established the receiver is a DB
 * handle — so its table read/write status is *unreadable*, not "no tables".
 * Reported as a `cannot-fire` coverage diagnostic rather than silently emitting
 * an empty table-reference fact (Spec 70: the schema regex `parseSqlTables`
 * matched no FROM/JOIN keyword, so without this the site read as clean).
 */
export interface UnparseableSql {
  /** The static SQL text that could not be turned into table facts. */
  sqlText: string;
  /** The call-site location. */
  location: { line: number; column: number };
  /** The failure reason (parser reason, or "dialect undetermined (…) — and the
   *  SQL does not parse under the default grammar: <reason>"). */
  reason: string;
  /** Why the SQL was unreadable: `parse-failure` when a named dialect failed to
   *  parse it; `dialect-undetermined` when the dialect was undetermined *and* the
   *  default grammar also failed (the failure may be dialect-specific). */
  kind: 'parse-failure' | 'dialect-undetermined';
}

/**
 * Bundled result of `findTableReferences`: extracted table references plus any
 * unresolvable DB-call SQL arguments and unparseable static SQL encountered
 * during extraction.
 */
export interface TableReferenceResult {
  references: TableReference[];
  unresolved: UnresolvedQuery[];
  unparseable: UnparseableSql[];
}

/**
 * Extract table references from a TypeScript/JavaScript AST.
 *
 * Four extraction strategies: (1) tagged-template SQL, (2) DB-call string
 * arguments, (3) full-source scan for `.sql` files, (4) ORM adapter extraction.
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param ctx Bundled config / provenance / known-table catalog.
 * @returns Table references extracted via all four strategies.
 */
export function findTableReferences(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  ctx: FindTableReferencesContext,
): TableReferenceResult {
  const references: TableReference[] = [];
  const unresolved: UnresolvedQuery[] = [];
  const unparseable: UnparseableSql[] = [];

  // (1) Tagged template SQL — e.g. sql`SELECT * FROM heroes`
  const taggedRefs = extractTaggedTemplateRefs(ast, adapter, sourceCode, ctx);
  references.push(...taggedRefs.references);
  unparseable.push(...taggedRefs.unparseable);

  // (2) DB-call patterns — e.g. db.exec("SELECT * FROM heroes")
  const dbRefs = extractDbCallRefs(ast, adapter, sourceCode, ctx);
  references.push(...dbRefs.references);
  unresolved.push(...dbRefs.unresolved);
  unparseable.push(...dbRefs.unparseable);

  // (3) .sql files — scan the entire source (the whole file IS SQL).
  if (ast.filePath.endsWith('.sql')) {
    const fileRefs = parseSqlTables(
      sourceCode,
      { line: 1, column: 1 },
      sourceCode,
      ctx.allTables,
      { dialect: ctx.config.sqlDialect ?? null, dialectReason: ctx.config.sqlDialectReason ?? null },
    );
    references.push(...fileRefs.references);
    unparseable.push(...fileRefs.unparseable);
  }

  // (4) Spec 15 R2 — ORM-aware extraction (Drizzle + Prisma). A reference that
  // needs the run's ORM declarations to confirm it is left to the phase model.
  references.push(...extractOrmRefs(ast, adapter, sourceCode).filter((r) => !r.objectOnly));

  // (5) knex-style query-builder reads — db('table').select(...) / .where(...) / .first(...)
  references.push(...extractQueryBuilderRefs(ast, adapter, sourceCode));

  // (6) table-backed collection-facade constructors — new SqliteCollectionAdapter(db, 't')
  references.push(...extractCollectionAdapterRefs(ast, adapter, sourceCode));

  return { references, unresolved, unparseable };
}

/**
 * Strategy (1): tagged-template SQL — e.g. sql`SELECT * FROM heroes`.
 * This is a syntax feature, not a naming convention — keep the sqlTagNames gate.
 */
function extractTaggedTemplateRefs(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  ctx: FindTableReferencesContext,
): { references: TableReference[]; unparseable: UnparseableSql[] } {
  const { config, allTables, provenanceContext } = ctx;
  const references: TableReference[] = [];
  const unparseable: UnparseableSql[] = [];
  const sqlTags = config.sqlTagNames ?? [...SQL_TAG_NAMES];

  const taggedTemplates = adapter.findNodes(ast, {
    custom: (node: ASTNode) => {
      if (adapter.callTarget(node) === null) return false;
      // Callee must be an identifier matching sqlTagNames
      const callee = getCallee(node, adapter, sourceCode);
      if (!callee || !sqlTags.includes(callee)) return false;
      // Must have a template string argument
      return hasTemplateArgument(node, adapter);
    },
  });

  for (const callNode of taggedTemplates) {
    const templateText = getTemplateText(callNode, adapter, sourceCode);
    if (!templateText) continue;
    const location = getCallLocation(callNode);
    // Spec 70 (per-site dialect) — a tag imported from `postgres` (the `postgres`
    // package's `sql\`…\``) is postgres, not whatever the repo-level detection
    // names. Resolves from the tag identifier's package, else falls back.
    const siteDialect = resolveSiteDialect(callNode, adapter, sourceCode, provenanceContext);
    const parsed = parseSqlTables(
      templateText,
      location,
      sourceCode,
      allTables,
      { dialect: siteDialect ?? config.sqlDialect ?? null, dialectReason: siteDialect ? null : (config.sqlDialectReason ?? null) },
    );
    references.push(...parsed.references);
    unparseable.push(...parsed.unparseable);
  }

  return { references, unparseable };
}

/**
 * Spec 70 R1.2 — the schema family's DB-call admission funnels through
 * `identifyHandle` (the one entry point) instead of the boolean
 * `isDBProvenanced`. A `handle` or `unproven` verdict admits the call — an
 * `unproven` receiver whose type annotation is no longer a handle test
 * (criterion 9) stays visible so `unresolved-query` / `unparseable` report its
 * SQL as unreadable rather than silently clean; `not-handle` drops it. `null`
 * means "not a query-shaped call" (a non-DB/ORM method, or a name with no DB
 * signal at all). Admission is tri-state, not boolean.
 */
function dbCallVerdict(
  node: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  ctx: FindTableReferencesContext,
): HandleVerdict | null {
  const { provenanceContext, config, handleEnv } = ctx;
  if (!provenanceContext || provenanceContext.mode === 'names') return null;

  const callee = getCallExpressionCallee(node, adapter);
  if (!callee) return null;

  // The declaration-resolution env `identifyHandle` reads. Production threads it
  // (`handleEnv`); a direct caller that seeded only `dbProvenanced` (unit tests)
  // falls back to a freshly-built env over that provenance — the same evidence the
  // boolean `isDBProvenanced` gate this replaced consumed, so a seeded-provenanced
  // receiver still admits and its SQL still reaches `parseSqlTables`.
  const env: RootResolutionEnv = handleEnv ?? {
    catalog: vocabularyOf(adapter, 'receiverInference').handleCatalog,
    provenance: provenanceContext.dbProvenanced,
    bindings: buildBindingEnv(ast, adapter, sourceCode),
    interfaceFields: extractInterfaceFields(ast, adapter, sourceCode),
  };

  const dialect =
    resolveSiteDialect(node, adapter, sourceCode, provenanceContext) ??
    config.sqlDialect ?? null;

  const facts = (): Parameters<typeof identifyHandle>[1] => ({
    imports: new Map(),
    typeAnnotations: new Map(),
    bindings: new Map(),
    withinFileProvenance: new Map(),
    sqlDialect: dialect,
    resolution: { dialect: 'file-scoped', env },
  });

  // Bare-identifier call (`query(…)` / `d1(…)`): a provenanced wrapper or a
  // type-annotated handle — the seam decides. A truly unbound name carries no DB
  // signal, so it is rejected before its SQL argument could prove handle-ness.
  if (adapter.isIdentifier(callee)) {
    const name = adapter.getNodeText(callee, sourceCode);
    if (!name) return null;
    const binding = env.bindings.get(name);
    const isProvenanced = provenanceContext.dbProvenanced.has(name);
    const isTypeAnnotated = !!binding && !!binding.typeText;
    if (!isProvenanced && !isTypeAnnotated) return null;
    return identifyHandle(
      {
        format: 'typescript',
        root: name,
        receiver: name,
        method: name,
        sqlArgument: getFirstStringArgument(node, adapter, sourceCode),
        thisField: false,
      },
      facts(),
    );
  }

  if (adapter.memberAccess(callee) === null) {
    return null;
  }

  const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!method) return null;
  // The package discriminant — not the method name — decides handle-ness
  // (`identifyHandle` below). No method-name set gates admission here.

  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return null;
  const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode) ?? root;

  return identifyHandle(
    {
      format: 'typescript',
      root,
      receiver,
      method,
      sqlArgument: getFirstStringArgument(node, adapter, sourceCode),
      thisField: receiverIsThisRooted(callee, adapter),
    },
    facts(),
  );
}

/**
 * Strategy (2): DB-call patterns — e.g. db.exec("SELECT * FROM heroes").
 * Spec 70 R1.2: admission is decided once by {@link dbCallVerdict} (via
 * `identifyHandle`); a `handle` or `unproven` receiver is a DB call, a
 * `not-handle` receiver is not. There is no name-list fallback.
 */
function extractDbCallRefs(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  ctx: FindTableReferencesContext,
): TableReferenceResult {
  const { provenanceContext, allTables, config } = ctx;
  const references: TableReference[] = [];
  const unresolved: UnresolvedQuery[] = [];
  const unparseable: UnparseableSql[] = [];

  const verdicts = new Map<ASTNode, HandleVerdict>();
  const dbCalls = adapter.findNodes(ast, {
    custom: (node: ASTNode) => {
      if (adapter.callTarget(node) === null) return false;
      const verdict = dbCallVerdict(node, ast, adapter, sourceCode, ctx);
      if (verdict === null || verdict.kind === 'not-handle') return false;
      verdicts.set(node, verdict);
      return true;
    },
  });

  // Parse one admitted SQL text at `location` into references / unparseable records.
  const parseAt = (callNode: ASTNode, sqlText: string, location: { line: number; column: number }) => {
    const siteDialect = resolveSiteDialect(callNode, adapter, sourceCode, provenanceContext);
    return parseSqlTables(
      sqlText,
      location,
      sourceCode,
      allTables,
      { dialect: siteDialect ?? config.sqlDialect ?? null, dialectReason: siteDialect ? null : (config.sqlDialectReason ?? null) },
    );
  };
  // Parse every admitted text of one call: the texts of one composed value share
  // their source pieces, so a reference they share is recorded once.
  const parseTextsAt = (callNode: ASTNode, sqlTexts: readonly string[], location: { line: number; column: number }): void => {
    const parsed = sqlTexts.map((t) => parseAt(callNode, t, location));
    references.push(...mergeTextReadings(parsed.map((p) => p.references)));
    unparseable.push(...mergeTextReadings(parsed.map((p) => p.unparseable)));
  };

  for (const callNode of dbCalls) {
    // A bare call to a wrapper whose SQL parameter positions are learned is read
    // at those positions only: a handle or value argument elsewhere is not SQL.
    const positions = bareWrapperSqlParams(callNode, adapter, sourceCode, provenanceContext);
    if (positions) {
      const verdict = verdicts.get(callNode);
      const location = getCallLocation(callNode);
      const atPositions = sqlAtPositions(readSqlArguments(callNode, ast, adapter, sourceCode), positions, sourceCode, location);
      const siteDialect = resolveSiteDialect(callNode, adapter, sourceCode, provenanceContext);
      parseTextsAt(
        callNode,
        atPositions.texts.filter((text) => !verdict || admitsDbCallSite(verdict, text, siteDialect ?? config.sqlDialect ?? null)),
        location,
      );
      // The learned position is the evidence the argument is SQL: admitted as a
      // receiver call is (bareCall false), on a proven handle.
      if (atPositions.unresolved.length > 0 && verdict && admitsDbCallSite(verdict, null, null, false)) {
        unresolved.push(...atPositions.unresolved);
      }
      continue;
    }

    // A string/template argument is always SQL text, for *every* DB-call method:
    // node-sqlite3's `db.all(sql, cb)` / `db.run(sql, cb)` pass SQL as a literal
    // just as D1's `db.prepare(sql)` does. "Is this argument SQL" is answered by
    // the resolved value's shape, not by a method name list (Spec 70): a string
    // literal is SQL, an array/object literal is a statements array / parameter
    // object (not SQL), and anything unreadable stays `unresolved`.
    const location = getCallLocation(callNode);
    const resolved = resolveQuerySql(callNode, ast, adapter, sourceCode);
    const sqlTexts = querySqlTexts(resolved);
    if (sqlTexts.length > 0) {
      // §13 — a static SQL argument in a SQL position (provenanced receiver) is
      // parsed, not regex-scanned. A named dialect that cannot parse it, or no
      // dialect at all, is `cannot-fire` — surfaced by `parseSqlTables` as an
      // unreadable statement rather than a silent empty reference set that
      // `unknown-table` / `stale-table-reference` would read as clean.
      // Spec 70 (per-site dialect) — the dialect is a property of the call site's
      // receiver, not the repo: `pool.query(…)` where `pool` → `pg` parses as
      // postgres even in a repo that also names `mysql2`. Falls back to the
      // repo-level detection result only when the receiver doesn't resolve to a
      // package (or resolves to a cross-dialect ORM).
      const siteDialect = resolveSiteDialect(callNode, adapter, sourceCode, provenanceContext);
      // A string that is not SQL evidence is not parsed as SQL: reporting it as an
      // unreadable statement would be false (shared admission gate).
      // A value with a conditional inside is each of its texts: each is admitted and parsed.
      const verdict = verdicts.get(callNode);
      parseTextsAt(
        callNode,
        sqlTexts.filter((sqlText) => !verdict || admitsDbCallSite(verdict, sqlText, siteDialect ?? config.sqlDialect ?? null)),
        location,
      );
    } else if (resolved.unresolved !== null) {
      // An identifier argument is not SQL evidence: the unresolved SQL is
      // reported only when the receiver is a proven handle (shared admission gate).
      const verdict = verdicts.get(callNode);
      const bareCallee = getCallExpressionCallee(callNode, adapter);
      const bareCall = !!bareCallee && adapter.isIdentifier(bareCallee);
      if (verdict && !admitsDbCallSite(verdict, null, null, bareCall)) continue;
      // The enclosing wrapper's own SQL parameter, learned from this very call:
      // a pass-through, checked where the wrapper is called.
      if (!bareCall && isLearnedSqlParameter(sqlParameterOwner(callNode, adapter, sourceCode), provenanceContext?.dbProvenanced)) continue;
      unresolved.push(resolved.unresolved);
    }
  }

  return { references, unresolved, unparseable };
}

/** How {@link parseSqlTables} reads one SQL text. */
export interface SqlReading {
  readonly dialect: Dialect | null;
  readonly dialectReason: string | null;
  readonly resultRead?: boolean;
  /** Texts the statement took from outside this file (a package constant a
   *  sibling file declares): found nowhere in the source, each is placed at
   *  the statement's own location. */
  readonly foreign?: readonly string[];
  /** The warehouse dialect the project declares: a statement the main grammar
   *  rejects is retried under it, and its references are `origin: 'warehouse'`. */
  readonly warehouse?: WarehouseDialect | null;
}

/**
 * Parse SQL table names from a SQL text string via the node-sql-parser AST
 * (Spec 70 §13). This is the schema family's successor to the keyword-regex
 * scanner: relations come from a typed statement walk (`collectTypedRelations`),
 * so a `FROM`/`JOIN`/`INSERT INTO`/`UPDATE`/`DELETE`/`CREATE TABLE` is read
 * exactly where the grammar says it is, and a CTE name or an `ALTER … RENAME`
 * target is subtracted from the walk instead of regex-guessed.
 *
 * Contract (Spec 70): a named dialect that cannot parse the SQL is *unreadable*,
 * not "no tables". A null dialect does not skip the parse (R2: parsing a literal
 * does not require proving the site's dialect first) — the SQL is attempted under
 * {@link DEFAULT_SQL_DIALECT}; when it parses, the tables are derived; when it
 * fails, the record is `cannot-fire` naming **both** the parse failure and the
 * undetermined dialect (the failure may be dialect-specific syntax). Either way
 * a failure is returned as an `unparseable` record, never a silent empty
 * reference set that `unknown-table` / `stale-table-reference` would read clean.
 *
 * @param sqlText The SQL text to parse.
 * @param baseLocation The line/column of the SQL text's start in `sourceCode`.
 * @param sourceCode The full source text (for offset-to-location mapping).
 * @param allTables Known-table catalog used to keep short (1–2 char) identifiers.
 * @param reading How to read the SQL: `dialect`, the corpus's named dialect or
 *   null when detection named none; `dialectReason`, why it is null (for the
 *   cannot-fire message); `resultRead`, true when the code reads what the call
 *   returns. Only then does an insert that skips on conflict or returns the
 *   merged row read its table: one whose affected-row count is thrown away
 *   writes only.
 * @returns Table references parsed from the SQL, plus unparseable statements.
 */
export function parseSqlTables(
  sqlText: string,
  baseLocation: { line: number; column: number },
  sourceCode: string,
  allTables: Set<string> | undefined,
  reading: SqlReading,
): { references: TableReference[]; unparseable: UnparseableSql[] } {
  const { dialect, dialectReason, resultRead = false, foreign = [], warehouse = null } = reading;
  const references: TableReference[] = [];
  const unparseable: UnparseableSql[] = [];
  const trimmed = sqlText.trim();
  if (trimmed.length === 0) return { references, unparseable };

  const main = parseSqlProgramTolerant(sqlText, dialect ?? DEFAULT_SQL_DIALECT, false);
  // A statement the main grammar rejects, in a project that also declares a
  // warehouse driver, is read under the warehouse dialect when all of it parses
  // there; its tables are the warehouse's, outside the migration catalog.
  const viaWarehouse = main.failures.length > 0 && warehouse !== null ? parseWarehouseProgram(sqlText, warehouse) : null;
  const inWarehouse = viaWarehouse !== null && viaWarehouse.failures.length === 0;
  const program = inWarehouse ? viaWarehouse : main;
  for (const failure of program.failures) {
    unparseable.push({
      sqlText,
      location: baseLocation,
      reason: dialect === null
        ? `${dialectReason ?? NO_DRIVER_REASON} — and the SQL does not parse under the default ${DEFAULT_SQL_DIALECT} grammar: ${failure.reason}`
        : failure.reason,
      kind: dialect === null ? 'dialect-undetermined' : 'parse-failure',
    });
  }
  if (program.statements.length === 0) return { references, unparseable };

  // Anchor the SQL text against the source exactly once. The raw `sqlText`
  // (still carrying `${…}`) appears verbatim in the source — or, for a
  // concatenation of literals and constants, piece by piece; the normalized
  // parse input does not. An absent match is a bug, not a fallback — throw
  // rather than mis-place every reference onto a wrong line.
  const toSource = anchorSqlText(sqlText, sourceCode, locationToOffset(sourceCode, baseLocation), foreign);
  if (toSource === null) {
    throw new Error(
      `parseSqlTables: SQL text not found in source — a table reference that cannot be anchored is a bug, not something to mis-place.`,
    );
  }

  const extracted = extractSqlTables(
    collectTypedRelations(program.statements, new Set(program.truncatedConflictIndices), new Set(program.conflictReadIndices), resultRead),
    sqlText,
    toSource,
    baseLocation,
    sourceCode,
    allTables,
  );
  references.push(...(inWarehouse ? extracted.map((ref) => ({ ...ref, origin: 'warehouse' as const })) : extracted));
  return { references, unparseable };
}

/**
 * Whether the SQL writes a table name quoted: `"Name"` (standard), `` `Name` ``
 * (MySQL) or `[Name]` (SQL Server). The parser returns the bare name either way.
 * @param sqlText - The statement text.
 * @param table - The bare table name.
 * @returns True when the name appears in quotes.
 */
function isQuotedIn(sqlText: string, table: string): boolean {
  return sqlText.includes(`"${table}"`) || sqlText.includes(`\`${table}\``) || sqlText.includes(`[${table}]`);
}

/**
 * Convert typed AST relations into `TableReference`s, applying the same guards
 * the regex scanner applied (system tables, table-valued functions, SQL
 * keywords, short 1–2-char identifiers) and anchoring each to its source line.
 */
function extractSqlTables(
  relations: readonly TypedRelation[],
  sqlText: string,
  toSource: (offset: number) => number,
  baseLocation: { line: number; column: number },
  sourceCode: string,
  allTables: Set<string> | undefined,
): TableReference[] {
  const references: TableReference[] = [];
  const lowerSql = sqlText.toLowerCase();
  for (const rel of relations) {
    const table = rel.table;
    if (isSystemTable(table)) continue;
    if (rel.db !== null && isSystemTable(`${rel.db}.${table}`)) continue;
    if (isTableValuedFunction(table)) continue;
    if (isSqlKeyword(table)) continue;
    // Short 1–2-char identifiers are almost always CTE names / bare aliases
    // (`x`, `t`, `o`) rather than real tables; keep one only when the catalog
    // names it. (CTE names are already subtracted by collectTypedRelations.)
    if (table.length < 3 && !allTables?.has(table.toLowerCase())) continue;

    const qualified = rel.db !== null ? `${rel.db}.${table}` : table;
    references.push({
      table,
      ...(rel.db !== null ? { schema: rel.db } : {}),
      ...(isQuotedIn(sqlText, table) ? { quoted: true } : {}),
      type: rel.type,
      location: anchorTable(table, lowerSql, toSource, baseLocation, sourceCode),
      context: `${rel.type} ${qualified}`,
      ...(rel.conflictClauseTruncated ? { conflictClauseTruncated: true } : {}),
    });
  }
  return references;
}

/**
 * Anchor a table name to its source location. The node-sql-parser AST is
 * location-free, so the anchor is the first case-insensitive occurrence of the
 * bare name within the SQL text — a line-level attribution good enough for the
 * lifecycle rules' per-function re-homing. When the name is not found (a quoted
 * identifier the parser normalized, or a name only present via a substitution),
 * fall back to the SQL text's own start.
 */
function anchorTable(
  table: string,
  lowerSql: string,
  toSource: (offset: number) => number,
  baseLocation: { line: number; column: number },
  sourceCode: string,
): { line: number; column: number } {
  const idx = lowerSql.indexOf(table.toLowerCase());
  const rel = idx >= 0 ? idx : 0;
  return offsetToLocation(sourceCode, toSource(rel), baseLocation);
}

/**
 * Map each offset of a SQL text to the source offset it was read from. A text
 * that appears verbatim maps by one shift. A text joined from several source
 * pieces (a `+` concatenation of literals and constants, read whole) is split
 * greedily into the longest prefixes found verbatim, each mapped by its own
 * shift; a spliced `?` placeholder found nowhere maps to where the previous
 * piece ends. Null when the text cannot be composed of source pieces — a bug in the
 * reader, not something to anchor.
 *
 * Each piece is looked for from the call's own position first, so the same
 * SQL written in several functions anchors to each call, not all to the first;
 * a text declared before the call (a constant above it) is found from the top.
 *
 * @param sqlText The SQL text as read (raw literal text, unquoted).
 * @param sourceCode The full source text.
 * @param from The source offset of the call carrying the SQL.
 * @returns SQL-text offset to source offset, or null.
 */
function anchorSqlText(sqlText: string, sourceCode: string, from: number, foreign: readonly string[] = []): ((offset: number) => number) | null {
  // Both lookups are pure in the source, and a text built by concatenation
  // repeats its fragments (`' '` twenty thousand times): each distinct probe
  // scans the source once, not once per piece.
  const located = new Map<string, number>();
  const find = (text: string): number => {
    let at = located.get(text);
    if (at === undefined) {
      const after = sourceCode.indexOf(text, from);
      at = after >= 0 ? after : sourceCode.indexOf(text);
      located.set(text, at);
    }
    return at;
  };
  const occurrence = new Map<string, boolean>();
  const occurs = (text: string): boolean => {
    let found = occurrence.get(text);
    if (found === undefined) {
      const known = located.get(text);
      found = known !== undefined ? known >= 0 : sourceCode.includes(text);
      occurrence.set(text, found);
    }
    return found;
  };
  const whole = find(sqlText);
  if (whole >= 0) return (offset) => whole + offset;
  const pieces: { at: number; abs: number }[] = [];
  let at = 0;
  while (at < sqlText.length) {
    // The longest prefix of the rest found in the source: a prefix that occurs
    // implies every shorter one does, so the length is searched. Galloping up
    // from 1 first bounds the search by the piece's own length, not the rest's:
    // a SQL text built from thousands of short literals has thousands of
    // pieces, and a binary search over the whole rest probed the source
    // (a full scan on every miss) log(rest) times per piece — 45 s on a
    // 20,000-term concatenation.
    const rest = sqlText.length - at;
    let lo = 0;
    let step = 1;
    while (step <= rest && occurs(sqlText.slice(at, at + step))) {
      lo = step;
      step *= 2;
    }
    let hi = step <= rest ? step - 1 : rest;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (occurs(sqlText.slice(at, at + mid))) lo = mid;
      else hi = mid - 1;
    }
    // A text from another file sits at the statement's own location.
    const outside = lo < rest ? foreign.find((t) => t.length > lo && sqlText.startsWith(t, at)) : undefined;
    if (outside !== undefined) {
      pieces.push({ at, abs: from });
      at += outside.length;
      continue;
    }
    if (lo === 0) {
      // A `?` the value reader spliced in for a host value (see joinSqlParts)
      // has no source text of its own: it sits where the previous piece ends.
      if (sqlText[at] !== '?' || pieces.length === 0) return null;
      const prev = pieces[pieces.length - 1];
      pieces.push({ at, abs: prev.abs + (at - prev.at) });
      at += 1;
      continue;
    }
    pieces.push({ at, abs: find(sqlText.slice(at, at + lo)) });
    at += lo;
  }
  return (offset) => {
    let piece = pieces[0];
    for (const p of pieces) if (p.at <= offset) piece = p;
    return piece.abs + (offset - piece.at);
  };
}

/**
 * Check table naming conventions against references.
 *
 * @param references Table references extracted from the file.
 * @param filePath The file under analysis.
 * @returns Naming-convention violations.
 */
export function checkNamingConventions(
  references: TableReference[],
  filePath: string
): Violation[] {
  const violations: Violation[] = [];

  for (const ref of references) {
    // Fluent-builder references carry a dynamic table string whose name is a
    // test/scratch fixture, not a declared schema name — naming conformance
    // (snake_case / reserved-word) is a property of the schema, not the call.
    if (!inCatalogScope(ref.origin)) continue;

    // Conformance check instead of an uppercase-proxy: a table name is valid
    // when it is snake_case (`/^[a-z][a-z0-9_]*$/`), or when it is an ORM
    // class name following the `Table`-suffix policy (e.g. `UsersTable` for
    // table `users`).
    const isSnakeCase = /^[a-z][a-z0-9_]*$/.test(ref.table);
    const isTableSuffix = ref.table.endsWith('Table');
    if (!isSnakeCase && !isTableSuffix) {
      violations.push(createSchemaViolation(
        filePath,
        ref.location,
        `Table name '${ref.table}' should use snake_case convention`,
        { severity: 'high', rule: 'table-naming-convention', symbol: ref.table }
      ));
    }

    // No reserved-word check: an ORM quotes every identifier (`prisma.user` is
    // safe), and hand-written SQL with an unquoted reserved word fails the first
    // time it runs. The old emission had no rule definition and reported only
    // ORM accessors on the corpora.
  }

  return violations;
}

/**
 * Check query patterns (per-function query-count ceiling).
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param config Schema analyzer configuration (maxQueriesPerFunction ceiling).
 * @returns Too-many-queries violations.
 */
export function checkQueryPatterns(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config: SchemaAnalyzerConfig
): Violation[] {
  const violations: Violation[] = [];

  // Resolve the ceiling once — the pipeline's schema config can omit it, and
  // the message must never print "undefined". Falls back to the analyzer's
  // default so the condition and message can never disagree.
  const maxQueries = config.maxQueriesPerFunction ?? DEFAULT_MAX_QUERIES_PER_FUNCTION;

  const functions = adapter.extractFunctions(ast);

  for (const func of functions) {
    const funcNode = findNodeByLocation(ast.root, func.location.start);
    if (!funcNode) continue;

    const funcText = adapter.getNodeText(funcNode, sourceCode);
    const queryCount = countQueries(funcText);

    if (queryCount > maxQueries) {
      violations.push(createSchemaViolation(
        ast.filePath,
        func.location.start,
        `Function '${func.name}' has ${queryCount} queries, exceeding the maximum of ${maxQueries}`,
        { severity: 'high', rule: 'too-many-queries', symbol: func.name }
      ));
    }
  }

  // N+1 query detection is handled by the data-access analyzer (loop-query rule).
  // The two were consolidated in Spec-19 Corrective Batch Item 3 — see CHANGELOG.

  return violations;
}

/**
 * Detect potential SQL injection in query/execute calls (legacy emission form).
 *
 * Maps the collected candidates — the exact set `collectDynamicSqlCandidates`
 * returns — to schema violations, so the legacy path and the phase path cannot
 * diverge (parity by construction).
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns SQL-injection violations.
 */
export function checkSQLInjection(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string
): Violation[] {
  return collectDynamicSqlCandidates(ast, adapter, sourceCode).map((c) =>
    createSchemaViolation(
      c.file,
      { line: c.line, column: c.column },
      // Per file there is no package view, so every unproven value is named.
      dynamicSqlMessage({ enclosingFn: c.enclosingFn, unproven: (c.unproven ?? []).map((u) => u.text) }),
      // User-controlled SQL built by interpolation is injectable now — critical.
      { severity: 'critical', rule: 'dynamic-sql-construction', symbol: c.symbol }
    )
  );
}

/**
 * Check for references to tables absent from the known catalog — R2.4, with
 * Levenshtein suggestions. Spec 24 Item 4 Part B applies a 10:1 fail-open
 * ratio: when the unknown:known ratio exceeds 10 (or no known tables exist),
 * the catalog is not trustworthy enough to flag individual references, so the
 * check silently skips instead of emitting a wall of unknown-table noise.
 *
 * @param references Table references extracted from the file.
 * @param allTables The known-table catalog.
 * @param filePath The file under analysis.
 * @returns Unknown-table violations (empty when the fail-open ratio triggers).
 */
export function checkMissingReferences(
  references: TableReference[],
  allTables: Set<string>,
  filePath: string
): Violation[] {
  const violations: Violation[] = [];

  const unknownRefs = references.filter(
    ref =>
      inCatalogScope(ref.origin) &&
      !allTables.has(ref.table) &&
      !isSystemTable(ref.table) &&
      !isTableValuedFunction(ref.table)
  );
  const knownCount = allTables.size;
  const unknownCount = unknownRefs.length;

  if (knownCount === 0 || unknownCount / Math.max(knownCount, 1) > 10) {
    // Fail-open: silently skip (the catalog is unreliable at this ratio).
    return violations;
  }

  for (const ref of unknownRefs) {
    const suggestions = getNearestTableSuggestions(ref.table, allTables, 2);
    const msg = suggestions.length > 0
      ? `Reference to unknown table '${ref.table}' (${ref.type}). Did you mean: ${suggestions.join(', ')}?`
      : `Reference to unknown table '${ref.table}' (${ref.type})`;

    violations.push(createSchemaViolation(
      filePath,
      ref.location,
      msg,
      { severity: 'critical', rule: 'unknown-table', symbol: ref.table }
    ));
  }

  return violations;
}

/**
 * Merge the parse records of one call's several SQL texts (the combinations of
 * one composed value, {@link readSqlValue}): the texts share their source pieces,
 * so a record that several texts produce at the same place is one record, not
 * one per combination. Each record keeps the greatest multiplicity any single
 * text gives it, so a table one text names twice still counts twice. Shared by
 * both producers.
 *
 * @param perText Each text's records, in text order.
 * @returns The merged records, in first-seen order.
 */
export function mergeTextReadings<T>(perText: readonly (readonly T[])[]): T[] {
  if (perText.length === 1) return [...perText[0]];
  const out: T[] = [];
  const kept = new Map<string, number>();
  for (const records of perText) {
    const seen = new Map<string, number>();
    for (const record of records) {
      const key = JSON.stringify(record);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > (kept.get(key) ?? 0)) {
        kept.set(key, n);
        out.push(record);
      }
    }
  }
  return out;
}

/** Every SQL text a resolved query holds: each statically known text of a
 *  value with a conditional inside, otherwise its one `sqlText` (none when it
 *  holds no text). */
export function querySqlTexts(resolved: { sqlText: string | null; sqlTexts?: readonly string[] }): readonly string[] {
  if (resolved.sqlTexts && resolved.sqlTexts.length > 0) return resolved.sqlTexts;
  return resolved.sqlText !== null ? [resolved.sqlText] : [];
}

/**
 * Apply a wrapper's learned SQL parameter positions to a call's argument
 * readings: the SQL texts to parse, and the unreadable arguments to report as
 * `unresolved-query` (named by the argument). A position past the call's last
 * argument, a non-SQL argument there, or a forwarded parameter (a pass-through)
 * contributes nothing.
 *
 * @param readings The call's argument readings ({@link readSqlArguments}).
 * @param positions The wrapper's SQL parameter positions.
 * @param sourceCode The raw source text (literal readings are source ranges).
 * @param location The call's location, for the unresolved records.
 * @returns The texts to parse and the unresolved records.
 */
export function sqlAtPositions(
  readings: readonly (SqlArgReading | null)[] | null | undefined,
  positions: readonly number[],
  sourceCode: string,
  location: { line: number; column: number },
): { texts: string[]; unresolved: UnresolvedQuery[] } {
  const texts: string[] = [];
  const unresolved: UnresolvedQuery[] = [];
  for (const i of positions) {
    const r = readings?.[i];
    if (!r) continue;
    if (r.k === 'lit') {
      const raw = sourceCode.slice(r.r[0], r.r[1]).trim();
      texts.push(literalNodeBody(raw));
    } else if (r.k === 'sql') {
      texts.push(r.t);
    } else if (r.k === 'sqls') {
      texts.push(...r.t);
    } else if (r.k === 'expr') {
      unresolved.push({ identifier: r.n, location, ...(r.why ? { reason: r.why } : {}) });
    }
    // `param` is a pass-through: the enclosing wrapper learned this position
    // (`propagateForwardedSqlParams`), so its own callers are checked instead.
  }
  return { texts, unresolved };
}

/** The learned SQL parameter positions of a bare call's callee, or null. */
function bareWrapperSqlParams(
  callNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  provenanceContext: ProvenanceContext | undefined,
): readonly number[] | null {
  const callee = getCallExpressionCallee(callNode, adapter);
  if (!callee || !adapter.isIdentifier(callee) || !provenanceContext) return null;
  const params = provenanceContext.dbProvenanced.get(adapter.getNodeText(callee, sourceCode))?.sqlParams;
  return params && params.length > 0 ? params : null;
}

/**
 * True when `owner` (a {@link sqlParameterOwner} reading) is a SQL parameter the
 * wrapper learned: the SQL is checked where the wrapper is called, so the
 * in-body call is a pass-through, not an unresolved query.
 *
 * @param owner The function and parameter position the call's SQL argument names.
 * @param dbProvenanced The file's provenance (wrapper evidence carries `sqlParams`).
 * @returns True when that wrapper learned that position.
 */
export function isLearnedSqlParameter(
  owner: { fn: string; index: number } | null | undefined,
  dbProvenanced: ReadonlyMap<string, { readonly reason: string; readonly sqlParams?: readonly number[] }> | undefined,
): boolean {
  if (!owner || !dbProvenanced) return false;
  const evidence = dbProvenanced.get(owner.fn);
  return evidence?.reason === 'wrapper' && (evidence.sqlParams ?? []).includes(owner.index);
}

/**
 * Build `unresolved-query` coverage diagnostics for DB calls whose SQL argument
 * could not be statically resolved. Reporting (rather than skipping) is what
 * keeps the read/written-never lifecycle rules from silently over-claiming on a
 * file whose DB access is only partly visible. These are diagnostics — "the
 * tool could not see this query" — not findings that the code is wrong, so they
 * are non-blocking (see CoverageDiagnostic).
 * @param unresolved The unresolved-query records to report.
 * @param filePath The file path the diagnostics belong to.
 * @returns Coverage diagnostics for each unresolved query.
 */
export function checkUnresolvedQueries(unresolved: UnresolvedQuery[], filePath: string): CoverageDiagnostic[] {
  return unresolved.map((u) => ({
    analyzerName: 'schema',
    kind: 'unresolved-query',
    message: `Query SQL is held in ${/^[A-Za-z_$][\w$]*$/.test(u.identifier) ? 'an identifier' : 'an expression'} ('${u.identifier}') that cannot be statically resolved${u.reason ? ` (${u.reason})` : ''} — its table read/write status is unknown, so cross-domain lifecycle rules (read-never-written, written-never-read) may be unreliable for this file.`,
    file: filePath,
    line: u.location.line,
    details: { identifier: u.identifier, ...(u.reason ? { reason: u.reason } : {}) },
  }));
}

/**
 * The rules whose input facts a `cannot-fire` diagnostic renders unreadable —
 * the discriminant the summary's *per-rule* unproven count keys on, instead of
 * lumping every unproven site under the `schema` analyzer name (which answers
 * "which analyzer produced this?" rather than "which rule may have
 * under-reported?").
 *
 * `TABLE_REFERENCE_RULES` consume `schema-usage` (table read/write facts): a
 * statement that cannot be parsed, or a receiver whose DB-ness cannot be
 * established, yields no table reference for any of them.
 *
 * `DATA_ACCESS_RULES` consume `data-access-calls`: a receiver that cannot be
 * proven a DB handle yields no data-access call for them, so they may report
 * clean on access they could not observe. (`loop-query` and `too-many-queries`
 * are deliberately not listed — they read `loop-queries`/`query-sites`, which
 * are raw call-site counts, not gated on DB provenance.)
 */
const TABLE_REFERENCE_RULES: readonly string[] = [
  'unknown-table',
  'stale-table-reference',
  'table-naming-convention',
];

const DATA_ACCESS_RULES: readonly string[] = [
  'sql-injection-risk',
  'complex-query',
  'unfiltered-query',
  'missing-org-filter',
];

/** Both rule families — a receiver whose DB provenance cannot be established. */
const DB_PROVENANCE_RULES: readonly string[] = [...TABLE_REFERENCE_RULES, ...DATA_ACCESS_RULES];

/**
 * Build `cannot-fire` coverage diagnostics for DB-call SQL whose static string
 * argument a named dialect cannot parse (`PRAGMA table_info(x)`, `VACUUM`,
 * `ANALYZE`, and other grammar gaps). These are the SQL-position siblings of the
 * unresolvable-identifier `unresolved-query` diagnostic: the argument *is* read,
 * but the parser cannot answer "which tables", so the table-read/write facts are
 * unreadable rather than "no tables". Reporting (rather than letting
 * `unknown-table` / `stale-table-reference` read an empty reference set as clean)
 * is what keeps an unparseable statement visibly unreadable (Spec 70 R2).
 *
 * @param unparseable The unparseable-SQL records to report.
 * @param filePath The file path the diagnostics belong to.
 * @returns One `cannot-fire` diagnostic per unparseable SQL argument.
 */
export function checkUnparseableSql(unparseable: UnparseableSql[], filePath: string): CoverageDiagnostic[] {
  return unparseable.map((u) => {
    const why =
      u.kind === 'parse-failure'
        ? `cannot be parsed ('${u.reason}')`
        : `is ${u.reason}`;
    return {
      analyzerName: 'schema',
      kind: 'cannot-fire',
      message: `SQL statement ${why} — its table read/write status is unreadable, so cross-domain lifecycle rules (unknown-table, stale-table-reference) may be unreliable for this file.`,
      file: filePath,
      line: u.location.line,
      details: {
        sql: u.sqlText,
        reason: u.reason,
        kind: u.kind,
        cause: u.kind,
        affectedRules: [...TABLE_REFERENCE_RULES],
      },
    };
  });
}

/**
 * Build `cannot-fire` coverage diagnostics for DB-looking imports whose
 * specifier could not be resolved to an in-repo file. This is the Spec 69 §10
 * coverage-parity signal: the deleted `DB_RECEIVER_NAMES` name-list fallback
 * used to mark a receiver named `db`/`database`/`sql`/`stmt` as DB-provenanced
 * even without a declaration. With that gone, a receiver imported from a
 * non-resolvable `./db`-style specifier can no longer be provenanced by
 * declaration, so any DB access through it is unseen. Reporting that as
 * `cannot-fire` (rather than letting the affected rules report `clean`) is what
 * prevents a silent regression — the coverage count must rise by exactly the
 * amount the finding count falls.
 *
 * @param unresolved The unresolved-import records for this file (already
 *   filtered to the current file by the caller).
 * @param filePath The file path the diagnostics belong to.
 * @returns One `cannot-fire` diagnostic per unresolved DB-looking import.
 */
export function checkUnresolvedReceiverImports(
  unresolved: Array<{ source: string; names: string[] }>,
  filePath: string,
): CoverageDiagnostic[] {
  return unresolved.map((u) => {
    const reason =
      `import of ${u.names.length > 0 ? u.names.map((n) => `'${n}'`).join(', ') : 'a DB receiver'} ` +
      `from '${u.source}' does not resolve to an in-repo file, so its DB provenance cannot be ` +
      `established by declaration`;
    return {
      analyzerName: 'schema',
      kind: 'cannot-fire',
      message:
        `${reason}. DB access through this receiver is unseen: table-reference ` +
        `and data-access rules may report clean on access they could not observe.`,
      file: filePath,
      line: 0,
      // `reason` carries the same "why" the call-site shape (`checkUnprovenQueryReceivers`)
      // carries in `details.reason` — a consumer reading `details.reason` must never
      // see `undefined` for an unproven receiver, whichever emission path produced it.
      details: {
        source: u.source,
        names: u.names,
        reason,
        cause: 'unresolved-import',
        affectedRules: [...DB_PROVENANCE_RULES],
      },
    };
  });
}

/**
 * Build `cannot-fire` coverage diagnostics for query-shaped call sites whose
 * receiver is unproven (Spec 69 §10 S5a — disposition replaces step-failure).
 *
 * The §10 guard is keyed to *the question being unanswered*, not to a resolution
 * step failing: an unproven receiver — whether an unresolved import, a runtime
 * binding (`env.DB`), an unannotated parameter, or a `new <wrapper-class>()` the
 * resolution does not trace — must report `cannot-fire` with a reason, never
 * `clean`. This is the per-call-site complement to
 * {@link checkUnresolvedReceiverImports} (which is keyed to the import alone).
 *
 * @param unproven The unproven-query-receiver records for this file.
 * @param filePath The file path the diagnostics belong to.
 * @returns One `cannot-fire` diagnostic per unproven query receiver.
 */
export function checkUnprovenQueryReceivers(
  unproven: Array<{ receiver: string; method: string; line: number; reason: string }>,
  filePath: string,
): CoverageDiagnostic[] {
  return unproven.map((u) => ({
    analyzerName: 'schema',
    kind: 'cannot-fire',
    message:
      `Query-shaped call \`.${u.method}()\` on ${u.receiver}: ${u.reason}`,
    file: filePath,
    line: u.line,
    details: {
      receiver: u.receiver,
      method: u.method,
      reason: u.reason,
      cause: 'unproven-receiver',
      affectedRules: [...DB_PROVENANCE_RULES],
    },
  }));
}

/**
 * Deduplicate `cannot-fire` diagnostics so one receiver gets one disposition
 * (Spec 69 §10 Q3).
 *
 * Two emission paths can both report the same unanswered question — "is this
 * receiver a DB handle?" — for one receiver:
 *
 *   - {@link checkUnresolvedReceiverImports} — keyed to the *import* (`line: 0`,
 *     `details.names`) for a receiver imported from an unresolvable `./db`-style
 *     specifier.
 *   - {@link checkUnprovenQueryReceivers} — keyed to the *call site* (real line,
 *     `details.receiver`) for a query-shaped call through an unproven receiver.
 *
 * A receiver imported from an unresolvable specifier *and* called at a query
 * site therefore produced two diagnostics for one unanswered question, doubling
 * the coverage count and making the §10 finding↔coverage arithmetic reconcile
 * when it should not.
 *
 * The call-site diagnostic wins: it carries the precise line and method. The
 * import-level diagnostic is dropped for each name the call-site path already
 * dispositioned (compared by bare receiver name — `this.db` → `db`), and
 * survives only for names imported but never called, where it is the sole
 * signal that a receiver is unseen.
 *
 * @param diagnostics The merged `cannot-fire` diagnostics for one file.
 * @returns The same diagnostics, with redundant import-level signals removed.
 */
export function dedupeCannotFireByReceiver(diagnostics: CoverageDiagnostic[]): CoverageDiagnostic[] {
  const callSiteReceivers = new Set<string>();
  for (const d of diagnostics) {
    const receiver = d.details?.receiver;
    if (typeof receiver !== 'string' || receiver.length === 0) continue;
    const bare = receiver.split('.').pop() ?? receiver;
    callSiteReceivers.add(`${d.file} ${bare}`);
  }

  const out: CoverageDiagnostic[] = [];
  for (const d of diagnostics) {
    const names = d.details?.names;
    if (Array.isArray(names) && d.line === 0) {
      const remaining = names.filter(
        (n) => typeof n === 'string' && !callSiteReceivers.has(`${d.file} ${n}`),
      );
      if (remaining.length === 0) continue; // fully dispositioned by the call-site path
      out.push({ ...d, details: { ...d.details, names: remaining } });
    } else {
      out.push(d);
    }
  }
  return out;
}

/**
 * Convert a 1-based line/column location to a character offset (0 when the
 * line is past the end).
 *
 * @param sourceCode The source text the location is in.
 * @param location The 1-based line and column.
 * @returns The character offset.
 */
export function locationToOffset(sourceCode: string, location: { line: number; column: number }): number {
  let offset = 0;
  for (let line = 1; line < location.line; line++) {
    const nl = sourceCode.indexOf('\n', offset);
    if (nl < 0) return 0;
    offset = nl + 1;
  }
  return offset + Math.max(0, location.column - 1);
}

const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  'select', 'from', 'where', 'join', 'inner', 'outer', 'left', 'right',
  'full', 'cross', 'on', 'and', 'or', 'not', 'in', 'as', 'is', 'null',
  'like', 'between', 'order', 'group', 'by', 'having', 'limit', 'offset',
  'union', 'all', 'distinct', 'case', 'when', 'then', 'else', 'end',
  'insert', 'into', 'values', 'update', 'set', 'delete', 'create',
  'table', 'alter', 'drop', 'index', 'view', 'if', 'exists', 'primary',
  'key', 'foreign', 'references', 'constraint', 'default', 'unique',
  'check', 'asc', 'desc', 'count', 'sum', 'avg', 'min', 'max',
  'skip', 'locked', 'nowait',
  'integer', 'text', 'varchar', 'text', 'boolean', 'float', 'blob',
  'real', 'timestamp', 'date', 'time', 'datetime', 'serial', 'bigint',
  'the', 'a', 'an',
]);

/**
 * Common SQL keywords and identifiers that are not real table names.
 *
 * @param word The candidate identifier.
 * @returns True when `word` is a SQL keyword/reserved identifier.
 */
export function isSqlKeyword(word: string): boolean {
  return SQL_KEYWORDS.has(word.toLowerCase());
}

/**
 * Count the number of DB queries a function body issues — by *call site*, not
 * by SQL literal (defect #47: counting literals made parameterizing a query into
 * a ternary of three template strings read as three queries).
 *
 * - An eager execution method call (`.run()`/`.all()`/`.first()`/`.raw()`/
 *   `.batch()`, plus the generic `.query()`/`.execute()` wrappers) is one query.
 * - Each `.exec()` whose body carries a SQL keyword is one query. `.exec` is
 *   matched this way — not as a bare eager method — because `regex.exec()` and
 *   `child_process.exec()` are too common to distinguish by name; the SQL-keyword
 *   probe keeps those at zero while collapsing a parameterized
 *   `db.exec(a ? 'SELECT x' : b ? 'SELECT y' : 'SELECT z')` to a single call site.
 * - A standalone SQL keyword outside any recognized DB-call body is one query.
 *
 * SQL keywords inside a recognized call's argument are NOT counted separately —
 * otherwise a single `run('SELECT ...')` is counted twice (once for the call,
 * once for the SQL it carries). `.prepare()` bodies are stripped too (Spec 52
 * R1): preparation is statement construction, not execution, so its SQL is not
 * a query — but `db.prepare(sql).bind(x).run()` still counts one for the eager
 * `.run()`. `Promise.all(...)` is not a query and is excluded from the `.all()`
 * count. Optional TypeScript type arguments (`.all<Row>()`/`.first<Row>()`) are
 * matched.
 *
 * @param text The function body text.
 * @returns The number of DB queries the function issues.
 */
export function countQueries(text: string): number {
  return extractQuerySiteOffsets(text).length;
}

/**
 * Breadth-first search for the AST node whose start location exactly matches
 * the given line/column.
 *
 * @param root The AST root node.
 * @param location The target line/column.
 * @returns The matching node, or null when absent.
 */
export function findNodeByLocation(root: ASTNode, location: { line: number; column: number }): ASTNode | null {
  const queue: ASTNode[] = [root];

  while (queue.length > 0) {
    const node = queue.shift()!;

    if (node.location.start.line === location.line &&
        node.location.start.column === location.column) {
      return node;
    }

    if (node.children) {
      queue.push(...node.children);
    }
  }

  return null;
}
