/**
 * Raw syntax counts: the "dumb" half of each completeness oracle. Each counts,
 * straight off a file's tree, the nodes a reader turns into facts, so the
 * phase can check the reader missed none (src/phase/oracles.ts pairs each count
 * with its fact measure). Raw syntax lives in the language layer; these take
 * the reader's own file type.
 */

import type { ReaderFile } from './readerFile.js';
import { countSqlKeywordOccurrences } from './readers/dynamicSqlCandidates.js';

/** Count nodes whose type is in `types` off the raw tree. The "dumb" half of the
 *  oracle pair: a raw node-type count over the same AST the producer walks. */

/** One raw syntax count over a parsed file. */
export type SyntaxCount = (file: ReaderFile) => number;

/**
 * A count of the nodes whose type is one of `types`, off the raw tree. A
 * language passes its own grammar's node names.
 *
 * @param types - The node types to count.
 * @returns The count over a file.
 */
export function countNodeTypes(types: readonly string[]): SyntaxCount {
  return (file) => {
    const astFile = file;
    return astFile.adapter.findNodes(astFile.ast, {
      custom: (n) => types.includes(n.type),
    }).length;
  };
}

// ── Counted oracles ───────────────────────────────────────────────────────────

/** string-literals — count `string` + `template_string` nodes; the producer
 *  emits one literal per node, so this is exact, not merely an upper bound. */
export const countStringLiterals = (file: ReaderFile): number => {
  const astFile = file;
  return astFile.adapter.findNodes(astFile.ast, { custom: (n) => astFile.adapter.isStringLiteral(n) }).length;
};

/** batch-functions — count the function node types the batch walk recognizes; a
 *  function whose span holds no `.batch(`/`.transaction(` is a residual. */
export const countBatchFunctions = (file: ReaderFile): number => {
  const astFile = file;
  return astFile.adapter.findNodes(astFile.ast, { custom: (n) => astFile.adapter.isFunctionBoundary(n) }).length;
};

/** schema-objects — count the ORM-builder *call sites* off the source text (a
 *  different feature than the producer emits: the producer emits one fact per
 *  `const <id> = <builder>('name', …)` *binding*, this counts every `<builder>(`
 *  *invocation*). A builder call not bound to a `const` (e.g.
 *  `export default pgTable(…)`, or a table returned from a helper) is a positive
 *  residual by design — the oracle upper-bounds the emitted bindings rather than
 *  re-running the producer's own `ORM_OBJECT_RE` (which would prove 1 = 1 and
 *  measure nothing). */
const ORM_BUILDER_CALL_RE = /\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/g;

/**
 * Upper-bound oracle: count ORM-builder (`pgTable`/`mysqlTable`/`sqliteTable`)
 * call sites off the source text — a superset of the producer's emitted bindings.
 *
 * @param file The parsed file to count over.
 * @returns The number of ORM-builder call sites.
 */
export function countSchemaObjects(file: ReaderFile): number {
  return [...file.source.matchAll(ORM_BUILDER_CALL_RE)].length;
}

/** ddl-declarations — count the DDL *op-producing statements* off the source
 *  text — a different, coarser feature than the producer emits, but counting the
 *  same unit: one op per CREATE / DROP / ALTER-RENAME TABLE statement. The
 *  producer emits one op per CREATE (incl. the FTS5 `CREATE VIRTUAL TABLE`
 *  recovery), one per DROP target, and one per `ALTER TABLE … RENAME TO`; this
 *  counts those headers independently, so a change to `ddlMigrationOps` cannot
 *  silently propagate here. An `ALTER TABLE … ADD/DROP/ALTER COLUMN` /
 *  `ADD CONSTRAINT` header is a *column/constraint* change the producer records
 *  in `tableColumns`, not as an op — the oracle must NOT count it, or it measures
 *  a different population than the producer emits. (`RENAME TO` is the
 *  table-rename form; `RENAME COLUMN` is a column change and is excluded by the
 *  same `RENAME TO` guard.) */
const DDL_HEADER_RE =
  /\b(?:CREATE|DROP)\s+(?:VIRTUAL\s+)?TABLE\b|\bALTER\s+TABLE\b[^;]*?\bRENAME\s+TO\b/gi;

/**
 * Upper-bound oracle: count DDL op-producing statement headers (CREATE/DROP TABLE
 * and `ALTER TABLE … RENAME TO`) — a superset of the producer's emitted ops.
 *
 * @param file The parsed file to count over.
 * @returns The number of DDL op headers.
 */
export function countDdlOps(file: ReaderFile): number {
  return [...file.source.matchAll(DDL_HEADER_RE)].length;
}

/** secret-candidates — count `string` + `template_string` nodes. Every candidate
 *  (a declarator / assignment / pair / call that carries a string in a
 *  credential position) holds ≥1 string literal, so the string-node count
 *  upper-bounds the candidate count. Residual = string literals outside a
 *  credential position (the majority of a file's strings). */
export const countSecretCandidates = countStringLiterals;

const GO_DYNAMIC_SQL_CALL_RE = /\b(?:Query|QueryRow|Exec)(?:Context)?\s*\(/g;

/**
 * dynamic-sql (Go) — count database/sql-style query calls (`Query`,
 * `QueryRow`, `Exec`, each optionally `…Context`): every Go candidate is one.
 *
 * @param file The parsed Go file to count over.
 * @returns The number of query call sites, an upper bound on candidates.
 */
export function countGoDynamicSql(file: ReaderFile): number {
  return (file.source.match(GO_DYNAMIC_SQL_CALL_RE) || []).length;
}

/** dynamic-sql — count `query(` / `execute(` call sites off the source text, a
 *  different, coarser feature than the producer's `DANGEROUS_SQL_PATTERNS`
 *  (which match only the dangerous `${…}` / `+` template/concat forms). Every
 *  dangerous candidate is a `query(`/`execute(` call, so this upper-bounds the
 *  candidate count. Residual = safe/parameterized query/execute calls. */
const DYNAMIC_SQL_CALL_RE = /\b(?:query|execute)\s*\(/g;

/**
 * Upper-bound oracle: count `query(`/`execute(` call sites off the source text —
 * a superset of the producer's dangerous-SQL candidates.
 *
 * @param file The parsed file to count over.
 * @returns The number of dynamic-SQL call sites.
 */
export function countDynamicSql(file: ReaderFile): number {
  return [...file.source.matchAll(DYNAMIC_SQL_CALL_RE)].length;
}

/** query-sites — count every member-call site (`.name(`) plus every SQL keyword
 *  occurrence in the raw source: two coarse, independent supersets of the
 *  producer's three-component located scan (eager DB-method calls, `.exec`-with-
 *  SQL, and standalone SQL keywords in call-body-stripped text). Every query site
 *  is a member call or a SQL keyword, so this upper-bounds the site count.
 *  Residual = non-DB member calls + SQL keywords inside recognized call bodies
 *  (which the producer strips) + the DB-context gate the producer applies. */
const ALL_MEMBER_CALLS_RE = /\.\w+\s*\(/g;

/**
 * Upper-bound oracle: count member-call sites plus SQL keyword occurrences — two
 * coarse supersets of the producer's located query-site scan.
 *
 * @param file The parsed file to count over.
 * @returns The member-call count plus the SQL-keyword occurrence count.
 */
export function countQuerySites(file: ReaderFile): number {
  const calls = (file.source.match(ALL_MEMBER_CALLS_RE) || []).length;
  return calls + countSqlKeywordOccurrences(file.source);
}
