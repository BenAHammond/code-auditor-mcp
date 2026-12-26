/**
 * Spec 68 §3.2 — the cross-domain lifecycle rules, migrated to `analyze(ctx)`.
 *
 * Two of the five `cross-domain` rules are a clean reduction over the
 * `schema-usage` fact: `written-never-read` and `read-never-written`. Both ask
 * "is this table used on one side of the read/write lifecycle but not the
 * other?" — a pure set-difference over the table names in the fact, with the
 * one-sided detector anchored to a single row per table. Their violation logic
 * is re-homed verbatim from `CrossDomainAnalyzer`'s `detectWrittenNeverRead` /
 * `detectReadNeverWritten` (and its `nonQueryBuilderTableFilter` /
 * `usageIdentityLabel` helpers), which were SQL-over-`schema_usage` queries with
 * no other input.
 *
 * The facade-origin exclusion is the one subtlety: a table whose *every* row
 * carries a facade `origin` (`query-builder` for a fluent knex-style builder, or
 * `collection-adapter` for a `SqliteCollectionAdapter` binding) is accessed
 * through a facade whose read/write methods the extractor does not record — not
 * a one-sided lifecycle defect — so both detectors skip it. The read/write
 * *sets* themselves are computed regardless of origin, which is what lets a
 * query-builder read balance a raw-SQL create (cp_test). The filter is
 * therefore: a table participates only if it has at least one non-facade row.
 * (`collection-adapter` is the `whitelist`-table false positive: the extractor
 * records only the constructor's `select` binding — `new SqliteCollectionAdapter(db,
 * 'whitelist')` — and none of the facade's interpolated `INSERT`/`UPDATE`, so a
 * facade-only table read as read-never-written.)
 *
 * The anchor line is the first row after sorting, which reproduces the legacy
 * SQL's `SELECT DISTINCT … ORDER BY table_name, file_path` exactly. SQLite sorts
 * a `DISTINCT` result by the ORDER BY columns first, then the remaining SELECT
 * columns in REVERSE order, so the full key is (table_name, file_path,
 * usage_type, line, function_start_column, function_start_line, function_name)
 * with NULLs first. That reverse-column tiebreak is load-bearing: the composite
 * data-access fixture writes `users` with INSERT/UPDATE/DELETE/INSERT/UPDATE,
 * and the DELETE (not the first INSERT) is the anchor.
 *
 * Also here: `multi-table-write` (transaction-boundary risk) — migrated on top
 * of two further facts, `call-graph` (the `functions` + `graph_cache` identity
 * projection, read from the index) and `batch-functions` (the per-file AST
 * projection of the legacy `.batch(` re-parse). Its `analyze(ctx)` reproduces
 * the legacy `detectTransactionBoundaryRisk` / `groupWriterTables` /
 * `expandWrittenTables` / `flagTransactionBoundaryWrites` verbatim over those
 * facts.
 *
 * Also here: `no-validator-reachable` (validation bypass) — migrated on top of
 * the `call-graph` fact (widened with the `functions` table's `used_imports` /
 * `is_exported` columns for validator provenance) plus `schema-usage`. Its
 * `analyze(ctx)` reproduces the legacy `detectValidationBypass` /
 * `buildValidatorIds` / `bfsReachesValidator` / `computeWriterCoverage` /
 * `groupWritersByDirectory` / `flagUnvalidatedWriters` verbatim over those
 * facts, reading the opt-in `validatorBypass` thresholds (validators, modeShare,
 * minCorpus, depth) from `ctx.thresholds`.
 *
 * Also here: `uncovered-risk` (coverage by importance) — migrated on top of the
 * widened `call-graph` (now carrying `lineNumber`), the `hotspot` fact, and the
 * `coverage` fact. Its `analyze(ctx)` reproduces the legacy `detectUncoveredRisk`
 * / `detectMeasuredUncovered` / `detectStaticReachUncovered` /
 * `queryHighRiskFunctions` / `getUntestedTopDecile` / `computeTestReachableIds`
 * verbatim over those facts, reading the opt-in `coverage` thresholds
 * (topRiskDecile, testGlobs, staticReachDepth) from `ctx.thresholds`. Both
 * `no-validator-reachable` and `uncovered-risk` gate on the opt-in config key
 * being present, exactly as the legacy `runDetectors` did (`if (bypass)` /
 * `if (coverage)`).
 */

import { declareNeeds } from '../languageCoverage.js';
import * as path from 'node:path';
import type { RuleDefinition, Finding, AnalysisContext, CallGraphFact, HotspotFact, CoverageFact, ResolutionFact, TestFunctionsFact } from '../types.js';
import type { SchemaUsageFact, SchemaUsageCandidatesFact } from '../../facts/schema.js';
import { inCatalogScope } from '../../core/schemaNames.js';
import type { BatchFunctionFact, StringLiteralFact } from '../../facts/literals.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import type { ImportSpecifiersFact } from '../../facts/imports.js';
import { buildRunCallGraph } from '../runCallGraph.js';
import { isToolOwnedSource } from '../../core/toolTables.js';
import { inDescribedCatalog } from '../../core/sqlIdentifiers.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { DEFAULT_VALIDATOR_PACKAGES, DEFAULT_TEST_GLOBS } from '../../config/defaults.js';

const DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

/** The shared declaration for the cross-domain lifecycle rules. `resolution`
 *  names the tables a migration runner or job queue owns. */
const CROSS_DOMAIN_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'resolution'] },
  go: { reads: ['schema-usage', 'resolution'] },
});
type CrossDomainNeeds = typeof CROSS_DOMAIN_NEEDS;

/** The declared inputs of `read-never-written`: the lifecycle inputs, plus what
 *  shows a generic writer that names its table through a value
 *  (`INSERT INTO ${table}`) and the table names written as plain strings. */
const READ_NEVER_WRITTEN_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'resolution', 'schema-usage-candidates', 'string-literals'] },
  go: { reads: ['schema-usage', 'resolution'] },
});
type ReadNeverWrittenNeeds = typeof READ_NEVER_WRITTEN_NEEDS;

/** The declared inputs of `multi-table-write`: schema writes + call graph +
 *  batch-function spans. */
const MULTI_TABLE_WRITE_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'call-graph', 'batch-functions'] },
  go: { reads: ['schema-usage', 'call-graph', 'batch-functions'] },
});
type MultiTableWriteNeeds = typeof MULTI_TABLE_WRITE_NEEDS;

/** The declared inputs of `no-validator-reachable`: schema writes + the
 *  (widened) call graph for validator provenance + BFS reach. */
const VALIDATOR_REACH_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'call-graph', 'import-specifiers'] },
  go: { reads: ['schema-usage', 'call-graph'] },
});
type ValidatorReachNeeds = typeof VALIDATOR_REACH_NEEDS;

/** The declared inputs of `uncovered-risk`: the run's functions and the test
 *  functions read for reach (one call graph over both), risk scores, and
 *  coverage data — the ranking and both coverage paths' inputs. */
const UNCOVERED_RISK_NEEDS = declareNeeds({
  typescript: { reads: ['function-index', 'test-reach', 'hotspot', 'coverage'] },
  go: { reads: ['function-index', 'test-reach', 'hotspot', 'coverage'] },
});
type UncoveredRiskNeeds = typeof UNCOVERED_RISK_NEEDS;

const META = RULE_REGISTRY;

/** The write verbs a one-sided write lifecycle treats as "written". */
const WRITE_TYPES = new Set(['insert', 'update', 'delete', 'create']);

/**
 * The write verbs that carry transaction-boundary risk. `create` (DDL) is
 * deliberately excluded: a `CREATE TABLE` / `CREATE INDEX` defines a schema
 * rather than mutating data, and migrations run it idempotently and atomically —
 * there is no partial-failure data-integrity risk the way a multi-table
 * INSERT/UPDATE/DELETE spanning transaction boundaries has. A function whose
 * writes are all DDL (`runMigrations`, `createSchema`) is a schema definition,
 * not a transaction-boundary hazard.
 */
const TXN_WRITE_TYPES = new Set(['insert', 'update', 'delete']);

/**
 * The "data flows in" verbs a `written-never-read` table must have at least one
 * of to qualify. `create` (DDL) defines a schema rather than populating it — a
 * table that is only ever `CREATE TABLE`-ed is "defined but never populated",
 * not "written and never read". `delete` — especially the no-`WHERE` truncate
 * form (`DELETE FROM t`) that `unfiltered-query` already flags — clears data
 * rather than writing it in, so a `delete`-only table (a cache cleared between
 * runs, whose `insert`/`select` live in a file the extractor does not scan) is
 * not a dead write path either. `insert` and `update` are the unambiguous "data
 * flows in" verbs, so a table with at least one of them *is* a write path.
 *
 * Note this is a *qualification* gate, not the anchor set: the anchor still
 * sorts the full `WRITE_TYPES` set, so a `users` table written
 * INSERT/UPDATE/DELETE/INSERT/UPDATE still anchors on the `delete` (byte-order
 * `delete` < `insert`), preserving the legacy tiebreak. `read-never-written` is
 * deliberately *not* narrowed the same way: its `writeTables` still counts
 * `create` and `delete`, so a `create`+`select` table stays "written" and does
 * not flip to `read-never-written`.
 */
const DATA_WRITE_TYPES = new Set(['insert', 'update']);

/** FTS5 virtual tables (conventional `_fts` suffix) are read via `MATCH`, not a
 *  statically-visible `SELECT`, and their INSERTs are trigger maintenance. A
 *  "written never read" flag on one is almost always the dynamic-SQL read being
 *  invisible to the extractor, not a dead write path. */
function isFts5Table(name: string): boolean {
  return name.endsWith('_fts');
}

// ── Ordering (re-homes the SQL DISTINCT + ORDER BY tiebreak) ────────────────

/**
 * Compare two nullable strings with SQLite's BINARY collation semantics:
 * NULL sorts first, then byte order (JS `<`/`>` coincides for the ASCII
 * table/file/function names these rules see).
 */
function cmpNullableString(a: string | null | undefined, b: string | null | undefined): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compare two nullable numbers: NULL first, then numeric order. */
function cmpNullableNumber(a: number | null | undefined, b: number | null | undefined): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The full sort key of the legacy `SELECT DISTINCT … ORDER BY table_name,
 * file_path`: ORDER BY columns first, then the remaining SELECT columns in
 * reverse order — (table_name, file_path, usage_type, line,
 * function_start_column, function_start_line, function_name).
 */
function cmpUsage(a: SchemaUsageFact, b: SchemaUsageFact): number {
  return (
    cmpNullableString(a.tableName, b.tableName) ||
    cmpNullableString(a.filePath, b.filePath) ||
    cmpNullableString(a.usageType, b.usageType) ||
    cmpNullableNumber(a.line, b.line) ||
    cmpNullableNumber(a.functionStartColumn, b.functionStartColumn) ||
    cmpNullableNumber(a.functionStartLine, b.functionStartLine) ||
    cmpNullableString(a.functionName, b.functionName)
  );
}

// ── Identity label (re-homed from CrossDomainAnalyzer) ──────────────────────

/**
 * The display label for a usage row: the declaration name when present, else a
 * coordinate fallback (`fn:<line>:<column>`) for anonymous handlers, else
 * `top-level`. A top-level row carries its own coordinate (`functionName =
 * 'top-level'` + a non-null start line/column), so the coordinate — not the
 * `top-level` sentinel — is the label.
 */
function usageIdentityLabel(
  functionName: string | null,
  startLine: number | null | undefined,
  startColumn: number | null | undefined,
): string {
  if (startLine == null) return 'top-level';
  if (functionName === 'top-level') return `fn:${startLine}:${startColumn}`;
  return functionName ?? `fn:${startLine}:${startColumn}`;
}

// ── Detectors (re-homed from CrossDomainAnalyzer, SQL → fact-array) ─────────

/** The tables with at least one non-facade row and no `collection-adapter` row.
 *  A facade row is a `query-builder` fluent selector or a `collection-adapter`
 *  binding — both are facade accesses whose read/write methods the extractor
 *  does not record, so a table that is *only* facade rows has no trustworthy
 *  lifecycle signal and is skipped by the one-sided detectors (the `whitelist`
 *  read-never-written false positive). A table handed to a collection adapter
 *  is read and written by it, so one such row is enough to skip the table; a
 *  query-builder read alongside raw-SQL rows still participates. */
function nonFacadeTables(usages: SchemaUsageFact[]): Set<string> {
  const tables = new Set<string>();
  for (const u of usages) {
    if (inCatalogScope(u.origin) && u.origin !== 'collection-adapter') tables.add(u.tableName);
  }
  // A table handed to a facade (`DrizzleAdapter(db, { usersTable: viewer })`)
  // is read and written where this fact cannot see, whatever else touches it.
  for (const u of usages) if (u.origin === 'collection-adapter') tables.delete(u.tableName);
  return tables;
}

/** A catalog entry the project's config declares (`knownTables` / `schemas`), not its own SQL. */
function isDeclaredExternal(source: string | undefined): boolean {
  return source === 'external-config' || (source?.startsWith('Schema: ') ?? false);
}

/** The tables whose read/write lifecycle the usage fact can actually observe. */
function lifecycleObservableTables(
  usages: SchemaUsageFact[],
  resolution: ResolutionFact | undefined,
): Set<string> {
  // A migration runner's or job queue's own table: the tool writes and reads
  // it, so the application's one-sided use is the expected shape.
  const tool = new Set((resolution?.tables ?? []).filter((t) => isToolOwnedSource(t.source)).map((t) => t.name.toLowerCase()));
  // A table reached only through a schema the corpus's DDL never creates lives
  // in a database the corpus does not describe (a warehouse): its writers and
  // readers there are not observable, so its lifecycle is not judged — the same
  // line unknown-table draws (inDescribedCatalog).
  const declaredSchemas = new Set(resolution?.schemas ?? []);
  const described = new Set(usages.filter((u) => inDescribedCatalog(u.schemaName, declaredSchemas)).map((u) => u.tableName));
  return new Set([...nonFacadeTables(usages)].filter((t) => !tool.has(t.toLowerCase()) && described.has(t)));
}

/** The tables referenced by at least one `select` usage (origin-agnostic). */
function selectTables(usages: SchemaUsageFact[]): Set<string> {
  const tables = new Set<string>();
  for (const u of usages) {
    if (u.usageType === 'select') tables.add(u.tableName);
  }
  return tables;
}

/** The tables referenced by at least one write usage (origin-agnostic). */
function writeTables(usages: SchemaUsageFact[]): Set<string> {
  const tables = new Set<string>();
  for (const u of usages) {
    if (WRITE_TYPES.has(u.usageType)) tables.add(u.tableName);
  }
  return tables;
}

/** The tables with at least one "data flows in" usage — an `insert` or `update`
 *  (origin-agnostic). A `written-never-read` flag requires one of these; a table
 *  whose only visible writes are `create` (DDL) or `delete` (truncate) is not a
 *  dead write path, because its `insert`/`select` live in a file the extractor
 *  does not scan (out-of-scope receiver) or a dynamic-SQL read. */
function dataWrittenTables(usages: SchemaUsageFact[]): Set<string> {
  const tables = new Set<string>();
  for (const u of usages) {
    if (DATA_WRITE_TYPES.has(u.usageType)) tables.add(u.tableName);
  }
  return tables;
}

/** A one-sided lifecycle finding with the table it names, so a scoped run can
 *  withhold it and say which table's view was partial. */
interface TableFinding {
  table: string;
  finding: Finding;
}

/**
 * One finding per table, at its first usage in `candidates` (already sorted),
 * located and keyed at that usage.
 *
 * @param candidates - The sorted usages that qualify for the rule.
 * @param describe - The rule, severity and text for a table's first usage.
 * @returns The findings with the table each names.
 */
function firstPerTable(
  candidates: readonly SchemaUsageFact[],
  describe: (u: SchemaUsageFact) => Pick<Finding, 'ruleId' | 'severity' | 'message'> & { suggestion: string },
): TableFinding[] {
  const seen = new Set<string>();
  const out: TableFinding[] = [];
  for (const u of candidates) {
    if (seen.has(u.tableName)) continue;
    seen.add(u.tableName);
    out.push({ table: u.tableName, finding: {
      ...describe(u),
      file: u.filePath,
      line: u.line,
      column: 0,
      symbol: usageIdentityLabel(u.functionName, u.functionStartLine, u.functionStartColumn),
      details: { table: u.tableName },
    } });
  }
  return out;
}

/** Tables written (INSERT/UPDATE/DELETE) but never read (SELECT). */
function detectWrittenNeverRead(
  usages: SchemaUsageFact[], resolution?: ResolutionFact,
): TableFinding[] {
  const nonQb = lifecycleObservableTables(usages, resolution);
  const selects = selectTables(usages);
  for (const t of resolution?.routineReads ?? []) selects.add(t);
  const dataWritten = dataWrittenTables(usages);

  const candidates = usages
    .filter(
      (u) =>
        WRITE_TYPES.has(u.usageType) &&
        nonQb.has(u.tableName) &&
        !selects.has(u.tableName) &&
        dataWritten.has(u.tableName) &&
        !isFts5Table(u.tableName),
    )
    .sort(cmpUsage);

  return firstPerTable(candidates, (u) => ({
    ruleId: 'cross-domain/written-never-read',
    severity: 'high',
    message: `Table '${u.tableName}' is written (${u.usageType}) but never read (SELECT).`,
    suggestion: 'Files excluded from the audit (excludePaths, such as tests) are not read, so a read there does not count. ' +
      'Remove the write if nothing needs the rows, or add the code that reads them. If the table is deliberately write-only ' +
      '(an audit log, an event trail), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
  }));
}

/** A write whose target table is a value spliced into the statement: kept as
 *  written (`INSERT INTO ${table}`) or read as a placeholder (`INSERT INTO ?`). */
const TEMPLATED_WRITE_TARGET = /\b(?:insert\s+(?:or\s+\w+\s+)?into|update(?:\s+or\s+\w+)?|delete\s+from|merge\s+into|replace\s+into|upsert\s+into)\s+(?:\?|\$\{[^}]*\})(?=[\s(;]|$)/i;

/** A string literal that is itself a write statement, and its target table
 *  (last part of a qualified name): `INSERT INTO etl.commodity_ref (a) …`. */
const HELD_WRITE = /^\s*(?:insert\s+(?:or\s+\w+\s+)?into|update(?:\s+or\s+\w+)?|delete\s+from|replace\s+into)\s+(?:"?[A-Za-z_]\w*"?\.)*"?([A-Za-z_]\w*)"?(?=[\s(;]|$)/i;

/**
 * The tables whose write statement the code holds as text (a spec table's
 * `insert: 'INSERT INTO t (…) VALUES …'`) rather than passing it to a DB call
 * directly: the code may send it through a statement it builds from that text,
 * so "never written" is withheld for them. Held text is not a sent query, so
 * no other rule reads it.
 *
 * @param literals The string literals in the code.
 * @returns The target table names, lowercased.
 */
function heldWriteTargets(literals: readonly StringLiteralFact[]): Set<string> {
  const names = new Set<string>();
  for (const l of literals) {
    const match = HELD_WRITE.exec(l.content ?? l.value.replace(/^['"`]|['"`]$/g, ''));
    if (match) names.add(match[1].toLowerCase());
  }
  return names;
}

/** A string that could be a table's name on its own: a bare SQL identifier. */
const BARE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The tables a generic writer may fill. When some DB call writes to a table it
 * names through a value (`INSERT INTO ${table}`), any table whose name the code
 * also writes as a plain string (a registry entry `table: 'jobs'`, a constant
 * `JOBS_TABLE = 'jobs'`) may be the one it writes. That is enough doubt to
 * withhold "never written". With no such writer, none.
 *
 * @param candidates The per-file schema-usage candidates (their unresolved DB calls).
 * @param literals The string literals in the code.
 * @returns The names, lowercased.
 */
function possiblyWrittenByTemplate(
  candidates: readonly SchemaUsageCandidatesFact[],
  literals: readonly StringLiteralFact[],
): Set<string> {
  // The spliced value reads as `?` in the call's SQL text, or in the partial
  // text of a call whose SQL is otherwise unreadable.
  const templated = candidates.some((c) => c.dbCalls.some((call) =>
    [call.sqlText, ...(call.sqlTexts ?? []), ...(call.unresolved?.partialTexts ?? [])]
      .some((text) => text !== null && text !== undefined && TEMPLATED_WRITE_TARGET.test(text))));
  if (!templated) return new Set();
  const names = new Set<string>();
  for (const l of literals) {
    const text = l.content ?? l.value.replace(/^['"`]|['"`]$/g, '');
    if (BARE_IDENTIFIER.test(text)) names.add(text.toLowerCase());
  }
  return names;
}

/** Tables read (SELECT) but never written (INSERT/UPDATE/DELETE/CREATE). */
function detectReadNeverWritten(
  usages: SchemaUsageFact[], resolution?: ResolutionFact, possiblyWritten: ReadonlySet<string> = new Set(),
): TableFinding[] {
  const nonQb = lifecycleObservableTables(usages, resolution);
  const writes = writeTables(usages);
  for (const u of usages) if (possiblyWritten.has(u.tableName.toLowerCase())) writes.add(u.tableName);
  for (const t of resolution?.routineWrites ?? []) writes.add(t);
  // A table the project declares as defined elsewhere (`schema.knownTables`,
  // `schema.schemas`) is written by that other system.
  for (const t of resolution?.tables ?? []) if (isDeclaredExternal(t.source)) writes.add(t.name);
  // A view's rows come from its defining query: reading it is the point.
  for (const t of resolution?.tables ?? []) if (t.view) writes.add(t.name);

  const candidates = usages
    .filter((u) => u.usageType === 'select' && nonQb.has(u.tableName) && !writes.has(u.tableName))
    .sort(cmpUsage);

  return firstPerTable(candidates, (u) => ({
    ruleId: 'cross-domain/read-never-written',
    severity: 'severe',
    message: `Table '${u.tableName}' is read (SELECT) but never written (INSERT/UPDATE/DELETE) by the audited code.`,
    suggestion: `If another system writes '${u.tableName}' (a warehouse load, another service), list it in \`schema.knownTables\` in .codeauditor.json so it is treated as external. ` +
      'Otherwise add the code that writes it, or remove the read.',
  }));
}

// ── Multi-table-write (transaction-boundary risk) ───────────────────────────

/** One grouped write row — the MIN(line) of a (file, coordinate, table) group. */
interface WriterGroup {
  functionName: string | null;
  functionStartLine: number | null;
  functionStartColumn: number | null;
  filePath: string;
  tableName: string;
  line: number;
  /** Every write in the group runs on a handle the function was handed. */
  handed: boolean;
}

/** A function's direct write set, keyed by coordinate identity. */
interface FuncWriteEntry {
  filePath: string;
  line: number;
  tables: Set<string>;
  /** Every direct write runs on a handle the function was handed: the caller
   *  owns the transaction boundary. */
  handed: boolean;
}

/**
 * Sort key of the legacy `GROUP BY … ORDER BY file_path, function_start_line,
 * function_start_column`: the ORDER BY columns, then the remaining GROUP BY
 * column (`table_name`) as the tiebreak. NULLs first, matching SQLite's BINARY
 * collation. The `table_name` tiebreak is the one place SQLite's group ordering
 * is observable — a function writing to several tables at *different* lines
 * anchors to the first table's MIN(line).
 */
function cmpWriterGroup(a: WriterGroup, b: WriterGroup): number {
  return (
    cmpNullableString(a.filePath, b.filePath) ||
    cmpNullableNumber(a.functionStartLine, b.functionStartLine) ||
    cmpNullableNumber(a.functionStartColumn, b.functionStartColumn) ||
    cmpNullableString(a.tableName, b.tableName)
  );
}

/**
 * Re-homes the legacy SQL: group write usages by (file, coordinate, table),
 * taking MIN(line) per group, ordered by (file, coordinate, table).
 */
function groupWriteRows(usages: SchemaUsageFact[]): WriterGroup[] {
  const grouped = new Map<string, WriterGroup>();
  for (const u of usages) {
    if (!TXN_WRITE_TYPES.has(u.usageType)) continue;
    const gkey = JSON.stringify([u.filePath, u.functionStartLine ?? null, u.functionStartColumn ?? null, u.tableName]);
    const existing = grouped.get(gkey);
    if (existing) {
      if (u.line < existing.line) existing.line = u.line;
      existing.handed &&= !!u.handedHandle;
    } else {
      grouped.set(gkey, {
        functionName: u.functionName ?? null,
        functionStartLine: u.functionStartLine ?? null,
        functionStartColumn: u.functionStartColumn ?? null,
        filePath: u.filePath,
        tableName: u.tableName,
        line: u.line,
        handed: !!u.handedHandle,
      });
    }
  }
  return [...grouped.values()].sort(cmpWriterGroup);
}

/** Group write rows by coordinate-identity key (the display name is the label). */
function groupWriterTables(rows: WriterGroup[]): Map<string, FuncWriteEntry> {
  const funcWrites = new Map<string, FuncWriteEntry>();
  for (const row of rows) {
    const label = usageIdentityLabel(row.functionName, row.functionStartLine, row.functionStartColumn);
    const key = `${row.filePath}::${label}`;
    const entry = funcWrites.get(key);
    if (entry) {
      entry.tables.add(row.tableName);
      entry.handed &&= row.handed;
      // Anchor at the function's earliest write, whatever order rows arrive in.
      if (row.line < entry.line) entry.line = row.line;
    } else {
      funcWrites.set(key, { filePath: row.filePath, line: row.line, tables: new Set([row.tableName]), handed: row.handed });
    }
  }
  return funcWrites;
}

/**
 * Depth-1 callee expansion over the `call-graph` fact: the writer's callees
 * (graph_cache `call` edges) contribute their own direct write tables. Degrades
 * to the direct write set when the graph is absent or the key is not a known
 * function id — exactly the legacy `expandWrittenTables` graceful degradation.
 */
function expandWrittenTablesFact(
  key: string,
  initialTables: Set<string>,
  graph: CallGraphFact,
  usages: SchemaUsageFact[],
  fnIdLookup: Map<string, number> | null,
): { tables: Set<string>; calleesHanded: boolean } {
  const allTables = new Set(initialTables);
  // Every callee write runs on a transaction handle its function was handed.
  let calleesHanded = true;
  if (!fnIdLookup) return { tables: allTables, calleesHanded };
  const funcId = fnIdLookup.get(key);
  if (funcId === undefined) return { tables: allTables, calleesHanded };

  for (const edge of graph.callEdges) {
    if (edge.fromId !== funcId) continue;
    for (const cf of graph.functions) {
      if (cf.id !== edge.toId) continue;
      for (const u of usages) {
        if (TXN_WRITE_TYPES.has(u.usageType) && u.functionName === cf.name && u.filePath === cf.filePath) {
          allTables.add(u.tableName);
          calleesHanded &&= !!u.handedHandle;
        }
      }
    }
  }
  return { tables: allTables, calleesHanded };
}

/**
 * Whether any `batch-functions` span (same file) encloses the write line. A
 * single `.batch(` commit is the transaction scope, so the multi-table shape
 * carries no boundary risk — the legacy `enclosingFunctionBatches` re-parse
 * re-homed as location containment over the fact.
 */
function enclosingFunctionBatchesFact(batches: BatchFunctionFact[], filePath: string, writeLine: number): boolean {
  for (const b of batches) {
    if (b.file === filePath && b.startLine <= writeLine && writeLine <= b.endLine) return true;
  }
  return false;
}

/** The `filePath::name` → id lookup, built from the call-graph fact's functions
 *  only when call edges exist (matching `resolveCallGraphContext`). */
function resolveCallGraphContext(graph: CallGraphFact): { fnIdLookup: Map<string, number> | null } {
  if (graph.callEdges.length === 0 || graph.functions.length === 0) return { fnIdLookup: null };
  const fnIdLookup = new Map<string, number>();
  for (const f of graph.functions) fnIdLookup.set(`${f.filePath}::${f.name}`, f.id);
  return { fnIdLookup };
}

/** Flag functions whose depth-1-expanded write set reaches txnTableMax. */
function flagTransactionBoundaryWrites(
  funcWrites: Map<string, FuncWriteEntry>,
  usages: SchemaUsageFact[],
  graph: CallGraphFact,
  fnIdLookup: Map<string, number> | null,
  batches: BatchFunctionFact[],
  txnTableMax: number,
): Finding[] {
  const findings: Finding[] = [];
  for (const [key, funcData] of funcWrites) {
    const { tables: allTables, calleesHanded } = expandWrittenTablesFact(key, funcData.tables, graph, usages, fnIdLookup);
    if (allTables.size < txnTableMax) continue;
    if (enclosingFunctionBatchesFact(batches, funcData.filePath, funcData.line)) continue;
    // Every write, its callees' included, runs on a transaction the caller
    // passed in: the caller owns the atomic unit, not this function.
    if (funcData.handed && calleesHanded) continue;

    const tableList = [...allTables].sort().join(', ');
    findings.push({
      ruleId: 'cross-domain/multi-table-write',
      severity: 'high',
      message: `Function writes to ${allTables.size} distinct tables (threshold: ${txnTableMax}): ${tableList}, with no transaction or batch around them that this audit can see, so a failure part-way leaves some tables written and others not.`,
      suggestion:
        `Make the writes one atomic unit: run them in a single transaction (\`db.transaction(async (tx) => …)\`, \`BEGIN … COMMIT\`, Go \`db.BeginTx\`) or, on D1, one \`db.batch([...])\`. ` +
        `If the writes are independent and a partial result is acceptable, keep them and ${DISMISS} ` +
        `If they already run in a transaction this audit cannot see (the caller opens it and passes the handle), ${DISMISS}`,
      file: funcData.filePath,
      line: funcData.line,
      column: 0,
      symbol: key.split('::')[1],
    });
  }
  return findings;
}

/** The fact-based detector: group writes, expand depth-1 callees, skip batches. */
function detectTransactionBoundaryRisk(
  usages: SchemaUsageFact[],
  graph: CallGraphFact,
  batches: BatchFunctionFact[],
  txnTableMax: number,
): Finding[] {
  const writerRows = groupWriteRows(usages);
  if (writerRows.length === 0) return [];
  const funcWrites = groupWriterTables(writerRows);
  const { fnIdLookup } = resolveCallGraphContext(graph);
  return flagTransactionBoundaryWrites(funcWrites, usages, graph, fnIdLookup, batches, txnTableMax);
}

// ── No-validator-reachable (validation bypass) ──────────────────────────────

/** One writer row — the schema_usage ⋈ functions join the legacy SQL built. */
interface WriterRow {
  function_name: string;
  file_path: string;
  line: number;
  function_id: number;
}

/** A writer bucketed into a directory group, with its reach verdict. */
interface DirWriter {
  key: string;
  covered: boolean;
  line: number;
  funcName: string;
  filePath: string;
}

/**
 * Re-home the legacy writer query: the schema_usage write rows INNER-JOINed to
 * `functions` on (name, file_path) — a write whose function has no index row is
 * dropped by the join — then DISTINCT on (name, file, line) and ORDER BY
 * (file_path, function_name). The `function_id` resolves through the call-graph
 * fact's `functions` catalog.
 */
function collectWriters(usages: SchemaUsageFact[], graph: CallGraphFact): WriterRow[] {
  const fnIdByNamePath = new Map<string, number>();
  for (const f of graph.functions) {
    const k = `${f.filePath}::${f.name}`;
    if (!fnIdByNamePath.has(k)) fnIdByNamePath.set(k, f.id);
  }
  const seen = new Set<string>();
  const writers: WriterRow[] = [];
  for (const u of usages) {
    if (!WRITE_TYPES.has(u.usageType)) continue;
    if (u.functionName == null) continue;
    const fnId = fnIdByNamePath.get(`${u.filePath}::${u.functionName}`);
    if (fnId === undefined) continue; // inner JOIN drops rows with no function row
    const dkey = `${u.functionName}::${u.filePath}::${u.line}`;
    if (seen.has(dkey)) continue;
    seen.add(dkey);
    writers.push({ function_name: u.functionName, file_path: u.filePath, line: u.line, function_id: fnId });
  }
  writers.sort(
    (a, b) => cmpNullableString(a.file_path, b.file_path) || cmpNullableString(a.function_name, b.function_name),
  );
  return writers;
}

/**
 * Each file's import local names mapped to the module they come from
 * (`z` → `'zod'`), from the import-specifiers facts.
 *
 * @param imports - The import-specifiers facts (one per import statement).
 * @returns File path → local name → import source.
 */
function importSources(imports: readonly ImportSpecifiersFact[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const imp of imports) {
    let names = out.get(imp.file);
    if (!names) out.set(imp.file, (names = new Map()));
    for (const s of imp.specifiers) names.set(s.alias ?? s.name, imp.source);
  }
  return out;
}

/**
 * Build the validator function-ID set in priority order (re-homed from
 * `buildValidatorIds`): user-configured validators, then provenanced validators
 * (exported functions whose own `usedImports` array includes a validator
 * package), then a name-based heuristic fallback only when both prior sources
 * are silent. Item 4 2b — `usedImports` is now the `function-index` array carried
 * verbatim through the `call-graph` fact (no index column, no JSON string), so
 * the provenance test is a plain `array.includes(pkg)`.
 */
function buildValidatorIdsFact(
  graph: CallGraphFact,
  userValidators: string[],
  validatorPackages: readonly string[],
  sources: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Set<number> {
  const validatorIds = new Set<number>();
  const byName = new Map<string, number[]>();
  const byPathName = new Map<string, number[]>();
  for (const f of graph.functions) {
    const names = byName.get(f.name);
    if (names) names.push(f.id);
    else byName.set(f.name, [f.id]);
    const k = `${f.filePath}#${f.name}`;
    const pathNames = byPathName.get(k);
    if (pathNames) pathNames.push(f.id);
    else byPathName.set(k, [f.id]);
  }

  // 1a. User-configured validators (format: "funcName" or "path#funcName").
  for (const v of userValidators) {
    const hashIdx = v.indexOf('#');
    if (hashIdx >= 0) {
      const vPath = v.substring(0, hashIdx);
      const vName = v.substring(hashIdx + 1);
      for (const id of byPathName.get(`${vPath}#${vName}`) ?? []) validatorIds.add(id);
    } else {
      for (const id of byName.get(v) ?? []) validatorIds.add(id);
    }
  }

  // 1b. Provenanced validators: an exported function that uses a name imported
  // FROM a validator package (`z` from 'zod', `Joi` from 'joi'), whatever the
  // local name. A file with no import-specifier facts (Go) falls back to the
  // local name itself.
  if (validatorIds.size === 0) {
    for (const f of graph.functions) {
      if (f.usedImports.length === 0 || !f.isExported) continue;
      const fileSources = sources.get(f.filePath);
      const fromValidator = f.usedImports.some((name) => {
        const source = fileSources?.get(name) ?? name;
        return validatorPackages.some((pkg) => source === pkg || source.startsWith(`${pkg}/`));
      });
      if (fromValidator) validatorIds.add(f.id);
    }
  }

  // 1c. Heuristic fallback (only when provenance found nothing AND no
  //     user-configured validators exist).
  if (validatorIds.size === 0 && userValidators.length === 0) {
    for (const f of graph.functions) {
      if (!f.isExported) continue;
      if (f.name.startsWith('validate') || f.name.startsWith('assert')) validatorIds.add(f.id);
    }
  }

  return validatorIds;
}

/**
 * BFS through the call graph up to maxDepth, checking whether any path from
 * `startFuncId` reaches a validator id (re-homed from `bfsReachesValidator`).
 */
function bfsReachesValidatorFact(
  graph: CallGraphFact,
  startFuncId: number,
  validatorIds: Set<number>,
  maxDepth: number,
): boolean {
  const visited = new Set<number>();
  let currentLevel = [startFuncId];

  for (let d = 0; d < maxDepth; d++) {
    const nextLevel: number[] = [];
    for (const funcId of currentLevel) {
      if (validatorIds.has(funcId)) return true;
      if (visited.has(funcId)) continue;
      visited.add(funcId);
      for (const edge of graph.callEdges) {
        if (edge.fromId !== funcId) continue;
        if (!visited.has(edge.toId)) nextLevel.push(edge.toId);
      }
    }
    currentLevel = nextLevel;
  }
  for (const funcId of currentLevel) {
    if (validatorIds.has(funcId)) return true;
  }
  return false;
}

/** BFS from each writer to check validator reach, deduplicated by key. */
function computeWriterCoverageFact(
  writers: WriterRow[],
  validatorIds: Set<number>,
  graph: CallGraphFact,
  depth: number,
): Map<string, { covered: boolean; line: number; funcName: string }> {
  const writerCoverage = new Map<string, { covered: boolean; line: number; funcName: string }>();
  for (const w of writers) {
    const key = `${w.file_path}::${w.function_name}`;
    if (writerCoverage.has(key)) continue; // deduplicate
    const covered = bfsReachesValidatorFact(graph, w.function_id, validatorIds, depth);
    writerCoverage.set(key, { covered, line: w.line, funcName: w.function_name });
  }
  return writerCoverage;
}

/**
 * Group writers by directory, deduplicating multi-row schema_usage entries.
 * @param writers - The writer rows.
 * @param writerCoverage - Each writer's validator coverage, keyed `file::function`.
 * @returns Directory → its distinct covered-or-not writers.
 */
export function groupWritersByDirectoryFact(
  writers: WriterRow[],
  writerCoverage: Map<string, { covered: boolean; line: number; funcName: string }>,
): Map<string, DirWriter[]> {
  const dirWriters = new Map<string, DirWriter[]>();
  const dirSeen = new Set<string>();
  for (const w of writers) {
    const dir = path.dirname(w.file_path);
    const key = `${w.file_path}::${w.function_name}`;
    const dirKey = `${dir}::${key}`;
    if (dirSeen.has(dirKey)) continue;
    dirSeen.add(dirKey);
    const cov = writerCoverage.get(key);
    if (!cov) continue;
    if (!dirWriters.has(dir)) dirWriters.set(dir, []);
    dirWriters.get(dir)!.push({
      key,
      covered: cov.covered,
      line: cov.line,
      funcName: cov.funcName,
      filePath: w.file_path,
    });
  }
  return dirWriters;
}

/**
 * Flag uncovered writers in validator-dense directories.
 * @param dirWriters - Directory → its writers.
 * @param minCorpus - The fewest writers a directory needs to be judged.
 * @param modeShare - The covered share that makes validation the directory's norm.
 * @param depth - The call depth searched for a validator (for the message).
 * @returns One finding per uncovered writer in such a directory.
 */
export function flagUnvalidatedWritersFact(
  dirWriters: Map<string, DirWriter[]>,
  minCorpus: number,
  modeShare: number,
  depth: number,
): Finding[] {
  const violations: Finding[] = [];
  for (const [dir, dirWriterList] of dirWriters) {
    if (dirWriterList.length < minCorpus) continue;

    const coveredCount = dirWriterList.filter((w) => w.covered).length;
    const ratio = coveredCount / dirWriterList.length;

    if (ratio >= modeShare) {
      for (const w of dirWriterList) {
        if (w.covered) continue;
        violations.push({
          ruleId: 'cross-domain/no-validator-reachable',
          severity: 'severe',
          message:
            `Function '${w.funcName}' does not reach a validator within BFS depth ≤ ${depth}. ` +
            `${coveredCount}/${dirWriterList.length} peer writers in '${dir}' do. ` +
            `Consider adding input validation.`,
          suggestion:
            `Validate the input before '${w.funcName}' writes it, the way its ${coveredCount} validated peers in '${dir}' do: call the same validator (a schema \`.parse()\` or the shared check they reach), at the top of this function or in its handler. ` +
            `If the input is already validated where this audit cannot follow (middleware, a caller in another package), ${DISMISS}`,
          file: w.filePath,
          line: w.line,
          column: 0,
          symbol: w.funcName,
        });
      }
    }
  }
  return violations;
}

/** Inputs to the fact-based validation-bypass detector — one options object keeps
 *  the parameter count at one instead of the seven positional scalars the legacy
 *  `detectValidationBypass` call used. */
interface ValidationBypassArgs {
  usages: SchemaUsageFact[];
  graph: CallGraphFact;
  /** Each import statement's source and bindings (TS/JS), to tell what package a used name comes from. */
  imports: readonly ImportSpecifiersFact[];
  userValidators: string[];
  validatorPackages: readonly string[];
  modeShare: number;
  minCorpus: number;
  depth: number;
}

/** The fact-based validation-bypass detector (re-homes `detectValidationBypass`). */
function detectValidationBypass(args: ValidationBypassArgs): Finding[] {
  const { usages, graph, imports, userValidators, validatorPackages, modeShare, minCorpus, depth } = args;
  const validatorIds = buildValidatorIdsFact(graph, userValidators, validatorPackages, importSources(imports));
  if (validatorIds.size === 0) return [];

  const writers = collectWriters(usages, graph);
  if (writers.length === 0) return [];

  const writerCoverage = computeWriterCoverageFact(writers, validatorIds, graph, depth);
  const dirWriters = groupWritersByDirectoryFact(writers, writerCoverage);
  return flagUnvalidatedWritersFact(dirWriters, minCorpus, modeShare, depth);
}

// ── R4: Coverage by importance (re-homes detectUncoveredRisk) ──────────────

/** The opt-in `coverage` config surface the rule reads from `ctx.thresholds`. */
type CoverageThresholds = {
  testGlobs?: string[];
  staticReachDepth?: number;
  topRiskDecile?: number;
};

/** A high-risk function from the ranked hotspot query (legacy `HighRiskFn`). */
interface HighRiskFn {
  id: number;
  name: string;
  file_path: string;
  line_number: number | null;
  risk_score: number;
}

/** The untested-top-decile row `getUntestedTopDecile` returns. */
interface UntestedFn {
  functionName: string;
  filePath: string;
  lineNumber: number;
  riskScore: number;
  basis: string;
}

/** SQLite `PERCENT_RANK` over a DESC-sorted score list. Ranks use RANK() semantics
 *  (ties share a rank — the rank is `1 + count of strictly-greater`), so the
 *  result is independent of tie order; `pct = (rank-1)/(n-1)` for n > 1, else 0. */
function percentRanks(scores: readonly number[]): number[] {
  const n = scores.length;
  if (n <= 1) return scores.map(() => 0);
  // rank = 1 + count of strictly greater scores, from one descending sort.
  const sorted = [...scores].sort((a, b) => b - a);
  const firstIndex = new Map<number, number>();
  sorted.forEach((v, i) => { if (!firstIndex.has(v)) firstIndex.set(v, i); });
  return scores.map((v) => firstIndex.get(v)! / (n - 1));
}

/** The `COALESCE(hs.score, 0.0)` risk-score map over the `call-graph` identity,
 *  for `hs.type = 'function'` (legacy LEFT JOIN key `file_path || ':' || name`). */
function functionRiskScores(graph: CallGraphFact, hotspot: readonly HotspotFact[]): Map<string, number> {
  const byTarget = new Map<string, number>();
  for (const h of hotspot) {
    if (h.type === 'function') byTarget.set(h.target, h.score);
  }
  return byTarget;
}

/** Rank the exported functions by hotspot score and take the top decile
 *  (re-homes `queryHighRiskFunctions`, unscoped — the scope filter is a §12
 *  corpus-scope concern, not a rule input). */
function queryHighRiskFunctionsFact(
  graph: CallGraphFact,
  hotspot: readonly HotspotFact[],
  topRiskDecile: number,
  testIds: ReadonlySet<number>,
): HighRiskFn[] {
  const byTarget = functionRiskScores(graph, hotspot);
  const exported = graph.functions.filter((f) => f.isExported && !testIds.has(f.id));
  const riskScores = exported.map((f) => byTarget.get(`${f.filePath}:${f.name}`) ?? 0.0);
  const pcts = percentRanks(riskScores);
  const ranked: HighRiskFn[] = [];
  for (let i = 0; i < exported.length; i++) {
    if (pcts[i] <= topRiskDecile) {
      ranked.push({
        id: exported[i].id,
        name: exported[i].name,
        file_path: exported[i].filePath,
        line_number: exported[i].lineNumber,
        risk_score: riskScores[i],
      });
    }
  }
  ranked.sort((a, b) => b.risk_score - a.risk_score);
  return ranked;
}

/** The measured path's `getUntestedTopDecile`: exported top-decile functions with
 *  no `covered=1` coverage row. `basis` is always `'static-reach'` — the legacy
 *  SQL's `COALESCE(bc.basis, 'static-reach')` is filtered by `bc.basis IS NULL`,
 *  so the measured path inherits the static-reach label. */
function getUntestedTopDecileFact(
  graph: CallGraphFact,
  hotspot: readonly HotspotFact[],
  coverage: CoverageFact,
  topRiskDecile: number,
  testIds: ReadonlySet<number>,
): UntestedFn[] {
  const byTarget = functionRiskScores(graph, hotspot);
  const exported = graph.functions.filter((f) => f.isExported && !testIds.has(f.id));
  const riskScores = exported.map((f) => byTarget.get(`${f.filePath}:${f.name}`) ?? 0.0);
  const pcts = percentRanks(riskScores);
  const covered = new Set<string>();
  for (const e of coverage.entries) {
    if (e.covered) covered.add(`${e.functionName} ${e.filePath}`);
  }
  const out: UntestedFn[] = [];
  for (let i = 0; i < exported.length; i++) {
    if (pcts[i] > topRiskDecile) continue;
    if (covered.has(`${exported[i].name} ${exported[i].filePath}`)) continue;
    out.push({
      functionName: exported[i].name,
      filePath: exported[i].filePath,
      lineNumber: exported[i].lineNumber ?? 1,
      riskScore: riskScores[i],
      basis: 'static-reach',
    });
  }
  out.sort((a, b) => b.riskScore - a.riskScore);
  return out;
}

/** Function IDs in test files: those the run read for reach, and any test
 *  file the run itself analyses (both are listed in `test-functions.files`). */
function collectTestFuncIdsFact(graph: CallGraphFact, testFiles: ReadonlySet<string>): Set<number> {
  return new Set(graph.functions.filter((f) => testFiles.has(f.filePath)).map((f) => f.id));
}

/** What a risk score is, for the finding: the index's churn-weighted hotspot
 *  score, or — in a plain audit — the function's cyclomatic complexity. */
function riskLabel(score: number, hotspot: readonly HotspotFact[]): string {
  return hotspot.some((h) => h.basis === 'complexity')
    ? `complexity ${score}, ranked by complexity alone: this run has no churn-weighted hotspot scores`
    : `risk ${score.toFixed(3)}`;
}

/** BFS outward from test-file function IDs through the call graph (re-homes
 *  `collectReachableIds`). */
function collectReachableIdsFact(
  graph: CallGraphFact,
  startIds: Set<number>,
  maxDepth: number,
): Set<number> {
  const adjacency = new Map<number, number[]>();
  for (const e of graph.callEdges) {
    const list = adjacency.get(e.fromId) ?? [];
    list.push(e.toId);
    adjacency.set(e.fromId, list);
  }
  const reachableIds = new Set<number>();
  for (const startId of startIds) {
    const visited = new Set<number>();
    let currentLevel = [startId];
    for (let d = 0; d < maxDepth; d++) {
      const nextLevel: number[] = [];
      for (const funcId of currentLevel) {
        if (visited.has(funcId)) continue;
        visited.add(funcId);
        reachableIds.add(funcId);
        for (const toId of adjacency.get(funcId) ?? []) {
          if (!visited.has(toId)) nextLevel.push(toId);
        }
      }
      currentLevel = nextLevel;
    }
    for (const funcId of currentLevel) {
      if (!reachableIds.has(funcId)) reachableIds.add(funcId);
    }
  }
  return reachableIds;
}

/** Flag high-risk functions not in the reachable set (re-homes
 *  `flagUnreachedHighRisk`). */
function flagUnreachedHighRiskFact(highRiskFns: readonly HighRiskFn[], reachableIds: Set<number>, hotspot: readonly HotspotFact[]): Finding[] {
  const findings: Finding[] = [];
  for (const fn of highRiskFns) {
    if (reachableIds.has(fn.id)) continue;
    findings.push({
      file: fn.file_path,
      line: fn.line_number ?? 1,
      column: 0,
      severity: 'high',
      message:
        `Exported function '${fn.name}' (${riskLabel(fn.risk_score, hotspot)}) is not reachable from known test files. ` +
        `Add test coverage or import measured coverage with 'code-audit coverage --import <path>'.`,
      suggestion:
        `Add a test that imports '${fn.name}' and checks what it returns or does. If tests already cover it, import the measured coverage (\`code-audit coverage --import <lcov or coverage-final.json path>\`). ` +
        `If it needs no test of its own (a re-export, a thin wrapper tested through its caller), ${DISMISS}`,
      ruleId: 'cross-domain/uncovered-risk',
      symbol: fn.name,
    });
  }
  return findings;
}

/** The measured path (re-homes `detectMeasuredUncovered`): flag exported top-decile
 *  functions with no measured coverage, with stale-import detection. */
function detectMeasuredUncoveredFact(
  graph: CallGraphFact,
  hotspot: readonly HotspotFact[],
  coverage: CoverageFact,
  topRiskDecile: number,
  testIds: ReadonlySet<number>,
): Finding[] {
  const untested = getUntestedTopDecileFact(graph, hotspot, coverage, topRiskDecile, testIds);
  const sourceFormat = coverage.source ?? 'unknown';
  const importedAt = coverage.importedAt;
  let staleWarning: string | null = null;
  if (importedAt) {
    const lastSync = coverage.lastFullSync;
    if (lastSync && importedAt < lastSync) {
      staleWarning =
        ` — WARNING: this coverage data may be stale (imported ${importedAt}, ` +
        `last index sync was ${lastSync}). ` +
        `Re-import with 'code-audit coverage --import <path>' for accurate results.`;
    }
  }
  const findings: Finding[] = [];
  for (const fn of untested) {
    findings.push({
      file: fn.filePath,
      line: fn.lineNumber,
      column: 0,
      severity: 'high',
      message:
        `Exported function '${fn.functionName}' (${riskLabel(fn.riskScore, hotspot)}) has no measured test coverage. ` +
        `Top imported functions should have test coverage. Import coverage data with 'code-audit coverage --import <path>'.` +
        (staleWarning ?? ''),
      suggestion:
        `Add a test that calls '${fn.functionName}' and checks its result, then re-import coverage (\`code-audit coverage --import <path>\`). ` +
        `If it needs no test of its own (a re-export, a thin wrapper tested through its caller), ${DISMISS}`,
      ruleId: 'cross-domain/uncovered-risk',
      symbol: fn.functionName,
    });
  }
  return findings;
}

/** The static-reach fallback (re-homes `detectStaticReachUncovered`). */
function detectStaticReachUncoveredFact(
  graph: CallGraphFact,
  hotspot: readonly HotspotFact[],
  topRiskDecile: number,
  testIds: ReadonlySet<number>,
  staticReachDepth: number,
): Finding[] {
  // With no test function (the `test-functions` fact is then incomplete),
  // reach from tests cannot be judged: every function would read as unreached.
  if (testIds.size === 0) return [];
  const highRiskFns = queryHighRiskFunctionsFact(graph, hotspot, topRiskDecile, testIds);
  if (highRiskFns.length === 0) return [];
  const reachableIds = collectReachableIdsFact(graph, new Set(testIds), staticReachDepth);
  return flagUnreachedHighRiskFact(highRiskFns, reachableIds, hotspot);
}

/** The fact-based uncovered-risk detector (re-homes `detectUncoveredRisk`). */
function detectUncoveredRiskFact(
  functions: readonly FunctionIndexFact[],
  tests: TestFunctionsFact,
  hotspot: readonly HotspotFact[],
  coverage: CoverageFact,
  c: CoverageThresholds,
): Finding[] {
  const topRiskDecile = c.topRiskDecile ?? 0.1;
  // With no risk score, every function ties and the top decile is all of
  // them: there is no ranking to judge (the hotspot fact says why).
  if (!hotspot.some((h) => h.type === 'function')) return [];
  // One graph over the run's functions and the test functions read for reach;
  // test functions are walk roots only, never ranked or reported.
  const graph = buildRunCallGraph([...functions, ...tests.functions]);
  const testIds = collectTestFuncIdsFact(graph, new Set(tests.files));
  if (coverage.measuredCount > 0) {
    return detectMeasuredUncoveredFact(graph, hotspot, coverage, topRiskDecile, testIds);
  }
  return detectStaticReachUncoveredFact(graph, hotspot, topRiskDecile, testIds, c.staticReachDepth ?? 2);
}

// ── Scoped runs: the lifecycle absence is not established ──────────────────

/** Which side of the table lifecycle a one-sided finding claims is absent. */
type MissingSide = 'writer' | 'reader';

/** The reason carried by a withheld one-sided lifecycle finding on a scoped run. */
function partialLifecycleReason(table: string, missing: MissingSide): string {
  const seen = missing === 'writer' ? 'read (SELECT)' : 'written';
  const absent = missing === 'writer' ? 'written (INSERT/UPDATE/DELETE/CREATE)' : 'read (SELECT)';
  return `Table '${table}' is ${seen} in the audited scope and no ${missing} was found there, but this was a scoped run and its view of the table's ${missing}s is partial — files outside the scope were not read, so whether the table is never ${absent} was not established. Run a full audit to decide.`;
}

/**
 * Withhold the one-sided lifecycle findings on a scoped (changed/files/git) run.
 *
 * `written-never-read` and `read-never-written` are absences across the whole
 * repository — "no file reads this table" / "no file writes it". A scoped run's
 * `schema-usage` fact holds only the scoped files' usages, so a table read in
 * scope and written only outside it looks write-less here (the field
 * reproduction: `conventions`, `hotspot_scores`, `coverage_data`, `graph_cache`
 * reported read-never-written from a diff whose scope excluded their writers).
 * The index carries no whole-repository table-usage view to consult instead —
 * nothing in the audit path writes `schema_usage` — so the finding is withheld
 * and each such table surfaces as a non-gating `partial-table-lifecycle`
 * coverage diagnostic saying the view was partial. A whole-repository run
 * (`scoped` unset/false) returns the findings unchanged.
 */
function withholdOnScopedRun(
  found: readonly TableFinding[],
  ctx: Pick<AnalysisContext<CrossDomainNeeds>, 'scoped' | 'emitDiagnostic'>,
  missing: MissingSide,
): Finding[] {
  if (!ctx.scoped) return found.map((t) => t.finding);
  for (const { table, finding } of found) {
    ctx.emitDiagnostic?.({
      analyzerName: 'cross-domain',
      kind: 'partial-table-lifecycle',
      message: partialLifecycleReason(table, missing),
      file: finding.file,
      line: finding.line ?? 1,
    });
  }
  return [];
}

// ── Rule definitions ────────────────────────────────────────────────────────

const writtenNeverRead: RuleDefinition<CrossDomainNeeds> = {
  id: 'cross-domain/written-never-read',
  analyzer: 'cross-domain',
  needs: CROSS_DOMAIN_NEEDS,
  severity: 'high',
  message: META['cross-domain/written-never-read'].message,
  docs: META['cross-domain/written-never-read'].docs,
  thresholds: META['cross-domain/written-never-read'].thresholds,
  samples: META['cross-domain/written-never-read'].samples,
  analyze(ctx): Finding[] {
    return withholdOnScopedRun(detectWrittenNeverRead(ctx.facts['schema-usage'], ctx.facts['resolution']), ctx, 'reader');
  },
};

const readNeverWritten: RuleDefinition<ReadNeverWrittenNeeds> = {
  id: 'cross-domain/read-never-written',
  analyzer: 'cross-domain',
  needs: READ_NEVER_WRITTEN_NEEDS,
  severity: 'severe',
  message: META['cross-domain/read-never-written'].message,
  docs: META['cross-domain/read-never-written'].docs,
  thresholds: META['cross-domain/read-never-written'].thresholds,
  samples: META['cross-domain/read-never-written'].samples,
  analyze(ctx): Finding[] {
    const literals = ctx.facts['string-literals'] ?? [];
    const possiblyWritten = new Set([
      ...possiblyWrittenByTemplate(ctx.facts['schema-usage-candidates'] ?? [], literals),
      ...heldWriteTargets(literals),
    ]);
    return withholdOnScopedRun(detectReadNeverWritten(ctx.facts['schema-usage'], ctx.facts['resolution'], possiblyWritten), ctx, 'writer');
  },
};

const multiTableWrite: RuleDefinition<MultiTableWriteNeeds> = {
  id: 'cross-domain/multi-table-write',
  analyzer: 'cross-domain',
  needs: MULTI_TABLE_WRITE_NEEDS,
  severity: 'high',
  message: META['cross-domain/multi-table-write'].message,
  docs: META['cross-domain/multi-table-write'].docs,
  thresholds: META['cross-domain/multi-table-write'].thresholds,
  samples: META['cross-domain/multi-table-write'].samples,
  analyze(ctx): Finding[] {
    const sc = ctx.thresholds['schemaLifecycle'] as { txnTableMax?: number } | undefined;
    const txnTableMax = sc?.txnTableMax ?? 4;
    return detectTransactionBoundaryRisk(
      ctx.facts['schema-usage'],
      ctx.facts['call-graph'],
      ctx.facts['batch-functions'],
      txnTableMax,
    );
  },
};

const noValidatorReachable: RuleDefinition<ValidatorReachNeeds> = {
  id: 'cross-domain/no-validator-reachable',
  analyzer: 'cross-domain',
  needs: VALIDATOR_REACH_NEEDS,
  severity: 'severe',
  message: META['cross-domain/no-validator-reachable'].message,
  docs: META['cross-domain/no-validator-reachable'].docs,
  thresholds: META['cross-domain/no-validator-reachable'].thresholds,
  enabledBy: 'validatorBypass',
  samples: META['cross-domain/no-validator-reachable'].samples,
  analyze(ctx): Finding[] {
    const vb = ctx.thresholds['validatorBypass'] as
      | { validators?: string[]; validatorPackageList?: string[]; modeShare?: number; minCorpus?: number; depth?: number }
      | undefined;
    if (!vb) return [];
    const userValidators = vb.validators ?? [];
    const validatorPackages = vb.validatorPackageList ?? DEFAULT_VALIDATOR_PACKAGES;
    const modeShare = vb.modeShare ?? 0.8;
    const minCorpus = vb.minCorpus ?? 20;
    const depth = vb.depth ?? 3;
    return detectValidationBypass({
      usages: ctx.facts['schema-usage'],
      graph: ctx.facts['call-graph'],
      imports: ctx.facts['import-specifiers'] ?? [],
      userValidators,
      validatorPackages,
      modeShare,
      minCorpus,
      depth,
    });
  },
};

const uncoveredRisk: RuleDefinition<UncoveredRiskNeeds> = {
  id: 'cross-domain/uncovered-risk',
  analyzer: 'cross-domain',
  needs: UNCOVERED_RISK_NEEDS,
  severity: 'high',
  message: META['cross-domain/uncovered-risk'].message,
  docs: META['cross-domain/uncovered-risk'].docs,
  thresholds: META['cross-domain/uncovered-risk'].thresholds,
  enabledBy: 'coverage',
  samples: META['cross-domain/uncovered-risk'].samples,
  analyze(ctx): Finding[] {
    const c = ctx.thresholds['coverage'] as CoverageThresholds | undefined;
    if (!c) return [];
    return detectUncoveredRiskFact(
      ctx.facts['function-index'],
      ctx.facts['test-reach'],
      ctx.facts['hotspot'],
      ctx.facts['coverage'],
      c,
    );
  },
};

/** The two TypeScript cross-domain rules this slice migrates, in registry order. */
export const crossDomainRules: readonly (RuleDefinition<CrossDomainNeeds> | RuleDefinition<ReadNeverWrittenNeeds>)[] = [
  writtenNeverRead,
  readNeverWritten,
];

/** `multi-table-write` — the index-backed sibling (call-graph + batch-functions
 *  facts) registered alongside `crossDomainRules` but typed separately. */
export const multiTableWriteRule: RuleDefinition<MultiTableWriteNeeds> = multiTableWrite;

/** `no-validator-reachable` — the validation-bypass sibling (call-graph
 *  validator provenance + BFS reach) registered alongside the other
 *  cross-domain rules but typed separately. */
export const noValidatorReachableRule: RuleDefinition<ValidatorReachNeeds> = noValidatorReachable;

/** `uncovered-risk` — the coverage-by-importance sibling (call-graph + hotspot +
 *  coverage facts) registered alongside the other cross-domain rules but typed
 *  separately. */
export const uncoveredRiskRule: RuleDefinition<UncoveredRiskNeeds> = uncoveredRisk;
