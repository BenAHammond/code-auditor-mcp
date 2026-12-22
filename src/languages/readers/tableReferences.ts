/**
 * Where code names tables: ORM calls, query builders, collection adapters, and SQL passed to query calls (read through local constants and parameters), plus the function and string-fragment spans the schema-usage reader re-homes them to.
 */

import { goSqlArgument } from '../go/goSqlSafety.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { FUNCTION_NODE_TYPES } from '../functionIdentity.js';
import type { AST, LanguageAdapter, ASTNode, ResolvedConstant } from '../types.js';
import { getCallExpressionCallee, functionParameterNames, handleSinkParam, isBareCallableFunction, isReceiverRootArgument } from '../provenance/provenance.js';
import type { ProvenanceContext } from '../provenance/provenance.js';
import { resolveReceiverRoot } from '../provenance/receiverRoot.js';
import type { RootResolutionEnv } from '../provenance/receiverRoot.js';
import { OrmAdapterRegistry } from '../orm/index.js';
import type { SchemaAnalyzerConfig, TableReference, UnresolvedQuery, SqlArgReading } from '../../facts/schema.js';
import { DEFAULT_SQL_DIALECT, isSqlEvidence } from '../sql/sqlAst.js';

export type { UnresolvedQuery, SqlArgReading } from '../../facts/schema.js';

/**
 * Bundled inputs for `findTableReferences`: config, provenance context, and the
 * known-table catalog travel together so the signature stays under the param cap.
 */
export interface FindTableReferencesContext {
  config: SchemaAnalyzerConfig;
  provenanceContext?: ProvenanceContext;
  allTables?: Set<string>;
  /** Spec 70 R1.2 — the TS binding environment `identifyHandle` reads for
   *  declaration-resolution, so an `unproven` (type-annotated) receiver is
   *  admitted *as unproven* rather than dropped. Absent for Go / non-code. */
  handleEnv?: RootResolutionEnv;
}


/**
 * Walk a member chain to see whether it bottoms out at `this`/`super`.
 * @param callee - The member/selector expression to walk.
 * @param adapter - The language adapter (drives child access).
 * @returns True when the chain's root is `this` or `super`.
 */
export function receiverIsThisRootedLocal(callee: ASTNode, adapter: LanguageAdapter): boolean {
  let current: ASTNode = callee;
  while (current.type === 'member_expression' || current.type === 'selector_expression') {
    const children = adapter.getChildren(current);
    const firstChild = children.find(
      (c) => c.type !== '.' && c.type !== 'property_identifier' && c.type !== 'field_identifier',
    );
    if (!firstChild) return false;
    current = firstChild;
  }
  return current.type === 'this' || current.type === 'super';
}

/**
 * Strategy (4): ORM-aware extraction (Drizzle + Prisma) via the registered
 * adapter. Complements raw-SQL extraction by picking up ORM-specific patterns
 * like db.select().from(users) and prisma.user.findMany().
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (for ORM adapter dispatch).
 * @param sourceCode - The file's source text.
 * @returns The ORM-extracted table references (empty when no ORM adapter applies).
 */
export function extractOrmRefs(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): TableReference[] {
  const references: TableReference[] = [];
  const seen = new Set<string>();
  for (const ormAdapter of OrmAdapterRegistry.getInstance().getAdaptersForFile(ast.filePath)) {
    try {
      for (const ormRef of ormAdapter.extractTableReferences(ast, adapter, sourceCode)) {
        // A chain's outer calls contain its `.from(t)` too; one reference per site.
        const at = `${ormRef.table}\0${ormRef.type}\0${ormRef.location.line}\0${ormRef.location.column}`;
        if (seen.has(at)) continue;
        seen.add(at);
        references.push({ table: ormRef.table, type: ormRef.type, location: ormRef.location, context: ormRef.context, objectOnly: ormRef.objectOnly, origin: ormRef.origin, relation: ormRef.relation, withKey: ormRef.withKey, ...(ormRef.handedHandle ? { handedHandle: true } : {}) });
      }
    } catch {
      // ORM extraction is best-effort — failures don't block raw-SQL extraction.
    }
  }

  return references;
}

/**
 * Strategy (5): knex-style fluent builder *reads* — the query-builder form
 * `db('table').select(...)` / `db('table').where(...)` / `db('table').first(...)`.
 *
 * The table selector is a *receiver call* (`db('table')`) whose first argument
 * is a string-literal table name — distinct from the `db.method(sql)` member-call
 * form strategy (2) handles. This is the same blindness the ORM adapters close
 * for Drizzle/Prisma: a fluent builder call carries the table in a receiver-call
 * argument, not a SQL keyword, so `parseSqlTables` never sees it. Without this,
 * a knex `db('cp_test').select('name')` leaves `cp_test` "written (create) but
 * never read" — a live written-never-read false positive.
 *
 * Only *reads* are recorded. Writes (`insert`/`update`/`del`) and the
 * schema-builder `createTable` form are deliberately left unrecorded: they are
 * overwhelmingly scratch/negative-test fixtures in a test-heavy corpus, and
 * recording them floods the cross-domain lifecycle rules with one-sided
 * `create`/`write` usages whose matching read is unparseable (`ages` in a
 * create-and-drop transaction test has no read at all). The query-builder read
 * is enough to *balance* a non-builder write/create (the cp_test case) — and a
 * fluent-only table is exempted from the one-sided lifecycle rules by the
 * `origin` discriminator in the cross-domain analyzer, so the read does not
 * mirror into a `read-never-written` flood.
 *
 * References are tagged `origin: 'query-builder'` so the naming-convention,
 * unknown-table, and (via the cross-domain discriminator) lifecycle checks skip
 * them — a scratch/test table name carried in a fluent builder call is not a
 * schema violation, and feeding it into unknown-table floods a test-heavy corpus
 * and flips the fail-open ratio.
 */

/** Knex/transaction receiver names for the fluent `receiver('table').method(` form.
 *  Spec 69 §10: this is a structural knex idiom, not a name-list fallback — the
 *  generic `db`/`database`/`sql`/`stmt` names are provenanced by declaration only. */
const QUERY_BUILDER_RECEIVER_NAMES = ['trx', 'knex'] as const;

/** Strategy (5): fluent query-builder reads — `trx('table').method(` and the
 *  `knex` receiver. Records the *read* only, tagged `origin: 'query-builder'`,
 *  so a scratch/test table name carried in a fluent builder call is not a schema
 *  violation and does not flood the naming/unknown-table/lifecycle checks.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (drives node discovery + text reads).
 * @param sourceCode - The file's source text.
 * @returns The query-builder table references (read-only, `origin: 'query-builder'`). */
export function extractQueryBuilderRefs(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): TableReference[] {
  const references: TableReference[] = [];
  const receivers = new Set<string>([...QUERY_BUILDER_RECEIVER_NAMES]);

  const calls = adapter.findNodes(ast, { type: 'call_expression' });
  for (const call of calls) {
    // Only the outermost call of a query chain carries the complete text and the
    // terminal method; the inner `db('table')` receiver call is its object. A
    // call that is itself the object of a parent member_expression is chained
    // further, so its text would truncate the terminal method and misclassify.
    if (isChainedFurther(call, adapter)) continue;

    const text = adapter.getNodeText(call, sourceCode);
    // `receiver('table')` as the leftmost call, followed by a chained method
    // call (the `.method(` is required — a bare `db('table')` is ambiguous).
    const m = /^([A-Za-z_$][\w$]*)\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*[A-Za-z_$][\w$]*\s*\(/.exec(text);
    if (!m) continue;
    const [, receiver, rawTable] = m;
    if (!receivers.has(receiver)) continue;

    const table = normalizeQueryBuilderTable(rawTable);

    references.push({
      table,
      type: 'select',
      location: call.location.start,
      context: `${receiver}(${table})`,
      origin: 'query-builder',
    });
  }

  return references;
}

/** Strip a SQL alias from a query-builder table selector — `accounts as a1` →
 *  `accounts`. Bare table names (and knex's deliberately-weird test names like
 *  `CREATE TABLE`) pass through unchanged. */
function normalizeQueryBuilderTable(table: string): string {
  return table.split(/\s+as\s+/i)[0].trim();
}

/**
 * Strategy (6): table-backed collection-facade constructors — e.g.
 * `new SqliteCollectionAdapter(db, 'project_tasks')`.
 *
 * `SqliteCollectionAdapter` (src/codeIndex/sqliteCollection.ts) is a
 * LokiJS-`Collection`-compatible facade over a SQLite table. Every statement it
 * issues interpolates the table from an instance field — `SELECT * FROM
 * "${this.tableName}"`, `INSERT INTO "${this.tableName}" (…)`, `UPDATE
 * "${this.tableName}" …`, `DELETE FROM "${this.tableName}" …` — so the keyword-
 * anchored `parseSqlTables` never sees the table name and the facade's reads and
 * writes are both invisible to the schema-usage fact. The one place the table
 * name is a string literal is the constructor call. Recognizing it records the
 * *read* (the `find`/`findOne` SELECT) so a table seeded by a migration and then
 * read through the facade is not flagged `written-never-read` — the
 * `project_tasks` case: `new SqliteCollectionAdapter(db, 'project_tasks')` with
 * reads through `this.tasksAdapter.find(...)`.
 *
 * Only the read is recorded, mirroring strategy (5)'s read-only choice: the
 * facade's write verbs (`insert`/`update`/`remove`/`clear`) back tables that
 * migrations already `CREATE`/`INSERT` seed, so the write is already in the fact
 * and recording a second, unsourceable write from the constructor would
 * double-count. The read is the missing half of the lifecycle pair. References
 * are tagged `origin: 'collection-adapter'` — a real schema table, so naming/
 * unknown-table checks still run on it (unlike 'query-builder'), but the
 * discriminator lets the cross-domain analyzer recognise a table that is *only*
 * seen through a facade.
 */
const COLLECTION_ADAPTER_NAMES: ReadonlySet<string> = new Set(['SqliteCollectionAdapter']);

/** Strategy (6): table-backed collection-facade constructors — `new
 *  SqliteCollectionAdapter(db, 'table')`. Records the *read* the facade issues
 *  (tagged `origin: 'collection-adapter'`) so a migration-seeded table read
 *  through a facade is not flagged `written-never-read`; the facade's writes are
 *  already seeded by migrations and left unrecorded to avoid double-counting.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (drives `new_expression` discovery).
 * @param sourceCode - The file's source text.
 * @returns The collection-facade table references (`origin: 'collection-adapter'`). */
export function extractCollectionAdapterRefs(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): TableReference[] {
  const references: TableReference[] = [];
  const constructors = adapter.findNodes(ast, { type: 'new_expression' });
  for (const node of constructors) {
    const text = adapter.getNodeText(node, sourceCode).trim();
    // `new SqliteCollectionAdapter(db, 'project_tasks')` — the first argument is
    // the shared handle, the second is the literal table name the facade backs.
    // `[^,]+` for the handle tolerates `this.db` / `db` / any receiver expression.
    const m = /^new\s+([A-Za-z_$][\w$]*)\s*\(\s*[^,]+,\s*['"]([^'"]+)['"]/.exec(text);
    if (!m || !COLLECTION_ADAPTER_NAMES.has(m[1])) continue;
    references.push({
      table: m[2],
      type: 'select',
      location: node.location.start,
      context: `new ${m[1]}(…, '${m[2]}')`,
      origin: 'collection-adapter',
    });
  }
  return references;
}

/** True when `call` is the object of a parent member_expression (it is chained
 *  into a further `.method(...)`), so it is not the outermost call of its chain. */
function isChainedFurther(call: ASTNode, adapter: LanguageAdapter): boolean {
  const parent = adapter.getParent(call);
  if (!parent || adapter.getNodeType(parent) !== 'member_expression') return false;
  const object = adapter.getChildren(parent).find((c) => {
    const t = adapter.getNodeType(c);
    return t !== 'property_identifier' && t !== 'field_identifier' && t !== '.';
  });
  return object === call;
}

/**
 * Extract the callee text from a call_expression node.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns The callee text (e.g. "db.exec"), or null when absent.
 */
export function getCallee(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  // For db.exec() → callee is "db.exec"
  if (!node.children) return null;
  for (const child of node.children) {
    const type = adapter.getNodeType(child);
    if (
      type === 'identifier' ||
      type === 'member_expression' ||
      type === 'call_expression'
    ) {
      return adapter.getNodeText(child, sourceCode).trim();
    }
  }
  return null;
}

/**
 * Check whether a call_expression has a template string argument.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @returns True when a template-string argument is present.
 */
export function hasTemplateArgument(node: ASTNode, adapter: LanguageAdapter): boolean {
  if (!node.children) return false;
  for (const child of node.children) {
    const type = adapter.getNodeType(child);
    if (type === 'template_string') {
      return true;
    }
  }
  return false;
}

/**
 * Get the text of the first template string argument.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns The trimmed template text, or null when absent.
 */
export function getTemplateText(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  if (!node.children) return null;
  for (const child of node.children) {
    const type = adapter.getNodeType(child);
    if (type === 'template_string') {
      const text = adapter.getNodeText(child, sourceCode).trim();
      // A template literal's source text includes its surrounding backticks
      // (`` `SELECT …` ``). node-sql-parser rejects a statement wrapped in
      // backticks, so strip them before handing the SQL to the AST parser —
      // the same unwrap `getFirstStringArgument` already does for string args.
      if (text.startsWith('`') && text.endsWith('`')) {
        return text.slice(1, -1);
      }
      return text;
    }
  }
  return null;
}

/**
 * A call's arguments from its SQL argument on, in either grammar: TypeScript's
 * `arguments`, or Go's `argument_list` after a leading context argument
 * (`QueryContext(ctx, sql, …)`, pgx's `Query(ctx, sql, …)`). The one place
 * "which argument carries the SQL" is decided for the schema readers.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @returns The argument nodes, punctuation and comments skipped.
 */
function queryArguments(node: ASTNode, adapter: LanguageAdapter): ASTNode[] {
  const args = [...adapter.callArguments(node)];
  const sqlArgumentOf = LEADING_ARGUMENT_READERS[adapter.name];
  if (node.type !== 'call_expression' || !sqlArgumentOf) return args;
  const sql = sqlArgumentOf(getRawNode(node));
  const at = sql ? args.findIndex((a) => a.range[0] === sql.startIndex) : -1;
  return at >= 0 ? args.slice(at) : args;
}

/**
 * Get the first string/template argument from a call expression.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns The unquoted string/template argument, or null when absent.
 */
export function getFirstStringArgument(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string
): string | null {
  const literal = queryArguments(node, adapter).find((arg) => adapter.isStringLiteral(arg));
  if (!literal) return null;
  return literalNodeBody(adapter.getNodeText(literal, sourceCode));
}

/**
 * The SQL argument when it is a bare identifier, or null when it is anything
 * else (a literal, member expression or call is handled by other paths). Only
 * the SQL position is considered: an identifier after it is a bound value
 * (`db.Query(fmt.Sprintf(…), orgID)`), never the SQL.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @returns The first identifier argument node, or null.
 */
export function getFirstIdentifierArgument(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  const [sql] = queryArguments(node, adapter);
  return sql && adapter.getNodeType(sql) === 'identifier' ? sql : null;
}

/**
 * The first argument of a call expression (punctuation and comments skipped),
 * or null when it has none.
 *
 * @param node The call_expression node.
 * @param adapter The language adapter for the file's syntax.
 * @returns The first argument node, or null.
 */
function firstCallArgument(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  return queryArguments(node, adapter)[0] ?? null;
}

/**
 * The body of a node the parser already identified as ONE string/template
 * literal: its raw text with the surrounding quotes/backticks stripped. The
 * node type is the evidence; nothing in the text is re-examined.
 *
 * @param text The literal node's raw text.
 * @returns The literal's body.
 */
export function literalNodeBody(text: string): string {
  const t = text.trim();
  return /^(['"`]).*\1$/s.test(t) ? t.slice(1, -1) : t;
}

/**
 * The body of an initializer known only as source TEXT (no value node), or null
 * when that text is not ONE string literal — a call result, or a binary
 * expression, including a concatenation that merely starts and ends with a
 * quote (`` `SELECT … FROM s.` + t + ` WHERE …` ``, whose "body" would read
 * `` ` + t + ` `` as a quoted identifier). That is how unresolvable SQL is
 * distinguished. Text from a parsed literal node uses {@link literalNodeBody}.
 *
 * @param text The initializer source text.
 * @returns The literal's body, or null when the text is not a single literal.
 */
function unquoteLiteral(text: string): string | null {
  const t = text.trim();
  const quote = t[0];
  if (t.length < 2 || (quote !== "'" && quote !== '"' && quote !== '`') || t[t.length - 1] !== quote) return null;
  return closingQuoteIndex(t, quote) === t.length - 1 ? t.slice(1, -1) : null;
}

/** The index of the first unescaped `quote` after the opening one, or -1. */
function closingQuoteIndex(text: string, quote: string): number {
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === quote) return i;
  }
  return -1;
}

/**
 * True when an initializer's source text is a structured literal — an array
 * (`[...]`) or object (`{...}`) — rather than a string, call result, or
 * identifier. A DB-call first argument that resolves to a structured literal
 * is a statements array / bound-parameter object, not SQL text.
 */
function isStructuredLiteral(text: string): boolean {
  const t = text.trim();
  return t.startsWith('[') || t.startsWith('{');
}

/**
 * The SQL a DB call's argument holds ({@link resolveQuerySql}). `sqlText` and
 * `unresolved` are mutually exclusive. `sqlTexts` is set only when the argument
 * holds one of several statically known texts — a conditional anywhere in it,
 * inline or in the constant it names (`c ? "SELECT … t1" : "SELECT … t2"`,
 * `"SELECT … t3 " + (c ? "WHERE x = ?" : "")`): every text ({@link readSqlValue}),
 * in source order, with `sqlText` its first. Read every text with {@link querySqlTexts}.
 */
export interface ResolvedQuerySql {
  sqlText: string | null;
  unresolved: UnresolvedQuery | null;
  sqlTexts?: string[];
}

/**
 * The most statically known SQL texts one argument may hold. A conditional
 * multiplies the texts of every concatenation it sits in; past this many, the
 * argument is reported as unresolved (with the reason) rather than read in part.
 */
export const MAX_SQL_TEXTS = 32;

/** How deep the reader follows constants bound to constants before giving up. */
const MAX_SQL_VALUE_DEPTH = 16;

/**
 * What a SQL value reads as ({@link readSqlValue}): every text it may hold — one
 * for a literal or a concatenation of literals, several when a conditional sits
 * anywhere inside — or unreadable, with the reason when the reason is not simply
 * "an operand cannot be read".
 */
type SqlValueReading = { readonly texts: readonly string[] } | { readonly unreadable: true; readonly reason?: string };

/**
 * The operands of a `+` chain (`"a" + "b" + c`, parenthesized sub-chains
 * flattened), left to right — or null when `node` is not a `+` binary
 * expression.
 */
function concatenationOperands(node: ASTNode, adapter: LanguageAdapter): ASTNode[] | null {
  const n = unwrapExpression(node, adapter);
  if (n.type !== 'binary_expression') return null;
  const parts = adapter.getChildren(n).filter((c) => c.type !== 'comment');
  // [left, '+', right]
  if (parts.length !== 3 || parts[1].type !== '+') return null;
  return parts.flatMap((p, i) => (i === 1 ? [] : (concatenationOperands(p, adapter) ?? [unwrapExpression(p, adapter)])));
}

/**
 * True when `node` is a string concatenation: a `+` chain with at least one
 * string/template literal operand. Arithmetic (`a + 1`) is not one.
 */
function isStringConcatenation(node: ASTNode, adapter: LanguageAdapter): boolean {
  const operands = concatenationOperands(node, adapter);
  return !!operands && operands.some((o) => adapter.isStringLiteral(o));
}

/**
 * True when `node` (parentheses aside) is a composition the SQL value reader
 * owns: a string/template literal, a conditional, or a string concatenation. Any
 * such value is read whole by {@link readSqlValue} — read, or reported.
 */
function isSqlComposition(node: ASTNode, adapter: LanguageAdapter): boolean {
  const n = unwrapExpression(node, adapter);
  return adapter.isStringLiteral(n) || n.type === 'ternary_expression' || isStringConcatenation(n, adapter) ||
    !!adapter.formatCall?.(n, '');
}

/**
 * Read a SQL value from its value node — one recursive reader for the inline
 * argument, the constant an argument names, and a wrapper's SQL position alike:
 * - a string/template literal is its unquoted text (template substitutions are
 *   left in place; `parseSqlTables` resolves them);
 * - a parenthesized value is its inner value;
 * - a conditional is every text of each branch;
 * - a `+` concatenation is every combination of its operands' texts, joined;
 * - an identifier the lexical local-constant lookup resolves to a same-module
 *   declarator is that declarator's value, read the same way.
 * Anything else anywhere inside (a parameter, a call, an imported constant, a
 * member read) leaves the WHOLE value unreadable — never a partial text. More
 * than {@link MAX_SQL_TEXTS} combinations is unreadable too, with the reason.
 *
 * @param node The value node.
 * @param ast The full AST (for local-constant resolution).
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param depth Constants followed so far (bounds a constant chain).
 * @returns Every text the value may hold (distinct, in source order), or unreadable.
 */
function readSqlValue(node: ASTNode, ast: AST, adapter: LanguageAdapter, sourceCode: string, depth = 0): SqlValueReading {
  const n = unwrapExpression(node, adapter);
  if (adapter.isStringLiteral(n)) {
    return { texts: [literalNodeBody(adapter.getNodeText(n, sourceCode))] };
  }
  if (n.type === 'ternary_expression') {
    // [condition, '?', consequence, ':', alternative]
    const parts = adapter.getChildren(n).filter((c) => c.type !== '?' && c.type !== ':' && c.type !== 'comment');
    if (parts.length !== 3) return { unreadable: true };
    const texts: string[] = [];
    for (const branch of parts.slice(1)) {
      const r = readSqlValue(branch, ast, adapter, sourceCode, depth);
      if (!('texts' in r)) return r;
      for (const t of r.texts) if (!texts.includes(t)) texts.push(t);
      if (texts.length > MAX_SQL_TEXTS) return tooManySqlTexts();
    }
    return { texts };
  }
  const operands = concatenationOperands(n, adapter);
  if (operands) return joinSqlParts(operands.map((o) => (adapter.isStringLiteral(o) ? { text: literalNodeBody(adapter.getNodeText(o, sourceCode)) } : { value: o })), ast, adapter, sourceCode, depth);
  const formatted = adapter.formatCall?.(n, sourceCode);
  if (formatted) {
    const parts: SqlPart[] = [{ text: formatted.pieces[0] }];
    formatted.values.forEach((v, i) => parts.push({ value: v.node, scalar: v.scalar }, { text: formatted.pieces[i + 1] }));
    return joinSqlParts(parts, ast, adapter, sourceCode, depth);
  }
  if (n.type === 'identifier' && adapter.resolveLocalConstant && depth < MAX_SQL_VALUE_DEPTH) {
    const resolved = adapter.resolveLocalConstant(n, ast, sourceCode);
    if (!resolved || resolved.initText === '__imported_constant__') return { unreadable: true };
    // The constant's value node, not its initializer text: `"a" + x + "b"`
    // starts and ends with a quote but is not one literal.
    const value = resolved.valueNode ?? findDeclaratorValue(adapter.getNodeText(n, sourceCode).trim(), resolved.declLine, ast, adapter, sourceCode);
    if (!value || value === n) return { unreadable: true };
    return readSqlValue(value, ast, adapter, sourceCode, depth + 1);
  }
  return { unreadable: true };
}

/** One part of a composed SQL value: literal text, or a value node to read
 *  (`scalar` when only a number or boolean can fill it, e.g. a `%d` verb). */
type SqlPart = { text: string } | { value: ASTNode; scalar?: boolean };

/**
 * Every combination of the parts' texts, joined in order. A value that cannot
 * be read leaves the whole text unreadable — it may be any SQL fragment — unless
 * it is scalar: a number or boolean is a bound value whatever it holds, so it
 * reads as the placeholder `?`.
 */
function joinSqlParts(
  parts: readonly SqlPart[],
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  depth: number,
): SqlValueReading {
  let texts: string[] = [''];
  for (const part of parts) {
    let options: readonly string[];
    if ('text' in part) options = [part.text];
    else {
      const r = readSqlValue(part.value, ast, adapter, sourceCode, depth);
      if ('texts' in r) options = r.texts;
      else if ('scalar' in part && part.scalar && !r.reason) options = ['?'];
      else return r;
    }
    if (texts.length * options.length > MAX_SQL_TEXTS) return tooManySqlTexts();
    const next: string[] = [];
    for (const head of texts) for (const tail of options) if (!next.includes(head + tail)) next.push(head + tail);
    texts = next;
  }
  return { texts };
}

function tooManySqlTexts(): SqlValueReading {
  return { unreadable: true, reason: `more than ${MAX_SQL_TEXTS} statically known SQL texts` };
}

/**
 * Read the constant the identifier `use` is bound to — the value node the lookup
 * named, else the declarator of its name on its declaration line.
 * `reading` is set when its value is a SQL composition ({@link isSqlComposition})
 * — read or unreadable — or another constant that reads as SQL texts
 * (`const B = A`); otherwise it is null, leaving the caller's own reading of the
 * initializer (a structured literal, a call result …). `hasValue` says whether
 * the declarator has a value node at all.
 */
function readConstantSqlValue(
  use: ASTNode,
  resolved: ResolvedConstant,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): { reading: SqlValueReading | null; hasValue: boolean } {
  const identifier = adapter.getNodeText(use, sourceCode).trim();
  const value = resolved.valueNode ?? findDeclaratorValue(identifier, resolved.declLine, ast, adapter, sourceCode);
  if (!value) return { reading: null, hasValue: false };
  if (isSqlComposition(value, adapter)) return { reading: readSqlValue(value, ast, adapter, sourceCode, 1), hasValue: true };
  if (unwrapExpression(value, adapter).type === 'identifier') {
    const chained = readSqlValue(value, ast, adapter, sourceCode, 1);
    if ('texts' in chained && chained.texts.length > 0) return { reading: chained, hasValue: true };
  }
  return { reading: null, hasValue: true };
}

/** A value reading as a {@link ResolvedQuerySql}: its texts (several only when
 *  a conditional sits inside), or the unresolved record naming the argument. */
function resolvedFromReading(
  reading: SqlValueReading,
  identifier: string,
  location: { line: number; column: number },
): ResolvedQuerySql {
  if ('texts' in reading) {
    if (reading.texts.length === 0) return { sqlText: null, unresolved: { identifier, location } };
    return reading.texts.length > 1
      ? { sqlText: reading.texts[0], unresolved: null, sqlTexts: [...reading.texts] }
      : { sqlText: reading.texts[0], unresolved: null };
  }
  return { sqlText: null, unresolved: { identifier, location, ...(reading.reason ? { reason: reading.reason } : {}) } };
}

/** A value reading as a {@link SqlArgReading} (a wrapper's SQL position). */
function argReadingFromValue(reading: SqlValueReading, name: string): SqlArgReading {
  if ('texts' in reading && reading.texts.length > 0) {
    return reading.texts.length > 1 ? { k: 'sqls', t: [...reading.texts] } : { k: 'sql', t: reading.texts[0] };
  }
  return { k: 'expr', n: name, ...(!('texts' in reading) && reading.reason ? { why: reading.reason } : {}) };
}

/**
 * Resolve the SQL text held by a DB call's first argument.
 *
 * Strategy: a direct string/template argument is used as-is. Otherwise, a bare
 * identifier argument is resolved via the adapter's `resolveLocalConstant`
 * capability — a same-module `const` bound to a string/template literal yields
 * its SQL text (template substitutions are left in place; `parseSqlTables`
 * resolves them).
 *
 * "Is this argument SQL" is answered by the resolved value's shape, not by a
 * method name list (Spec 70): a string/template literal is SQL; an array/object
 * literal is a statements array or parameter object (not SQL, so it is skipped
 * rather than reported as unresolvable); anything unreadable (imported constant,
 * reassigned/concatenated expression, call result, parameter, unsupported
 * language) is reported as `unresolved` so the query is not silently treated as
 * table-free.
 *
 * @param callNode The DB call_expression node.
 * @param ast The full AST (for local-constant scope traversal).
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns The resolved SQL text, an unresolved-query record, or neither.
 */
export function resolveQuerySql(
  callNode: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): ResolvedQuerySql {
  // A call on a statement built by an earlier call in its chain
  // (`db.prepare("UPDATE …").bind(at, runner)`, `….bind(x).first(col)`) carries
  // no SQL of its own: its arguments are bind parameters. Decided by chain shape —
  // a call in the receiver chain holds the SQL argument — not by method name.
  if (receiverChainHoldsSql(callNode, ast, adapter, sourceCode)) {
    return { sqlText: null, unresolved: null };
  }
  const resolved = readCallSqlArgument(callNode, ast, adapter, sourceCode);
  if (!resolved.unresolved) return resolved;
  const first = firstCallArgument(callNode, adapter);
  const partialTexts = first ? readPartialSql(first, ast, adapter, sourceCode, 0) : null;
  return partialTexts ? { ...resolved, unresolved: { ...resolved.unresolved, partialTexts } } : resolved;
}

/** What a part the partial reader cannot follow reads as: a bound-value placeholder. */
const OPAQUE_PART = '?';

/**
 * Read a SQL value with every part that cannot be read standing as one `?`
 * (adjacent unreadable parts collapse into one), so the tables its literal part
 * names can be counted though the whole statement cannot be known:
 * `"SELECT id FROM t WHERE " + where` reads `SELECT id FROM t WHERE ?`. A
 * printf-style call whose format is not a literal is read through its format
 * ({@link LanguageAdapter.formatTemplate}), each verb a `?`. Never the whole
 * statement: {@link readSqlValue} stays the one reader of known SQL.
 *
 * @param node The value node.
 * @param ast The full AST (for local-constant resolution).
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param depth Constants followed so far (bounds a constant chain).
 * @returns The partial texts (distinct), or null when no literal part reads.
 */
function readPartialSql(node: ASTNode, ast: AST, adapter: LanguageAdapter, sourceCode: string, depth: number): string[] | null {
  const texts = partialTexts(node, ast, adapter, sourceCode, depth);
  const read = texts.filter((t) => t.trim() !== OPAQUE_PART && t.trim() !== '');
  return read.length > 0 && read.length <= MAX_SQL_TEXTS ? read : null;
}

/** Every partial text a value may hold; `[OPAQUE_PART]` when it cannot be read at all. */
function partialTexts(node: ASTNode, ast: AST, adapter: LanguageAdapter, sourceCode: string, depth: number): string[] {
  const n = unwrapExpression(node, adapter);
  const whole = readSqlValue(n, ast, adapter, sourceCode, depth);
  if ('texts' in whole && whole.texts.length > 0) return [...whole.texts];
  if (n.type === 'ternary_expression') {
    const branches = adapter.getChildren(n).filter((c) => c.type !== '?' && c.type !== ':' && c.type !== 'comment').slice(1);
    return [...new Set(branches.flatMap((b) => partialTexts(b, ast, adapter, sourceCode, depth)))];
  }
  const operands = concatenationOperands(n, adapter);
  if (operands) return joinPartial(operands.map((o) => partialTexts(o, ast, adapter, sourceCode, depth)));
  const template = adapter.formatTemplate?.(n, sourceCode);
  if (template) {
    return partialTexts(template.format, ast, adapter, sourceCode, depth)
      .map((t) => t.replace(template.verbs, (m) => (m === template.escapedPercent ? '%' : OPAQUE_PART)));
  }
  if (n.type === 'identifier' && adapter.resolveLocalConstant && depth < MAX_SQL_VALUE_DEPTH) {
    const resolved = adapter.resolveLocalConstant(n, ast, sourceCode);
    const value = resolved && resolved.initText !== '__imported_constant__'
      ? resolved.valueNode ?? findDeclaratorValue(adapter.getNodeText(n, sourceCode).trim(), resolved.declLine, ast, adapter, sourceCode)
      : null;
    if (value && value !== n) return partialTexts(value, ast, adapter, sourceCode, depth + 1);
  }
  return [OPAQUE_PART];
}

/** Join each part's partial texts in order, collapsing a placeholder that follows another. */
function joinPartial(parts: readonly string[][]): string[] {
  let texts = [''];
  for (const options of parts) {
    const next = new Set<string>();
    for (const head of texts) {
      for (const tail of options) {
        next.add(tail === OPAQUE_PART && head.endsWith(OPAQUE_PART) ? head : head + tail);
      }
    }
    if (next.size > MAX_SQL_TEXTS) return [OPAQUE_PART];
    texts = [...next];
  }
  return texts;
}

/**
 * The first non-punctuation child of a wrapper node (`(expr)`, `await expr`).
 */
function unwrapExpression(node: ASTNode, adapter: LanguageAdapter): ASTNode {
  let current = node;
  while (current.type === 'parenthesized_expression' || current.type === 'await_expression') {
    const inner = adapter.getChildren(current).find((c) => c.type !== '(' && c.type !== ')' && c.type !== 'await');
    if (!inner) break;
    current = inner;
  }
  return current;
}

/**
 * True when some call in `callNode`'s receiver chain holds the statement's SQL
 * argument: statically known SQL (a literal, or a same-module constant, that is
 * SQL evidence), or an identifier that cannot be resolved. That call built the
 * statement `callNode` operates on, so `callNode`'s own arguments are
 * parameters, not SQL. In `db.prepare(sql).bind(x)` with an unresolvable `sql`,
 * the prepare call alone is the unresolved SQL position (`sql`), not `x`.
 *
 * @param callNode The call whose receiver chain is walked.
 * @param ast The full AST (for local-constant resolution).
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns True when a receiver-chain call holds the SQL argument.
 */
function receiverChainHoldsSql(
  callNode: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let callee = getCallExpressionCallee(callNode, adapter);
  while (callee && (callee.type === 'member_expression' || callee.type === 'selector_expression')) {
    const object = adapter.getChildren(callee)[0];
    if (!object) return false;
    const inner = unwrapExpression(object, adapter);
    if (inner.type === 'member_expression' || inner.type === 'selector_expression') {
      callee = inner;
      continue;
    }
    if (inner.type !== 'call_expression') return false;
    const own = readCallSqlArgument(inner, ast, adapter, sourceCode);
    if (own.sqlText !== null && isSqlEvidence(own.sqlText, DEFAULT_SQL_DIALECT)) return true;
    // The statement's SQL is held in an identifier that cannot be read: that call
    // is the one SQL position, reported (or not) on its own — the same root
    // decides both admissions — so a bind value downstream is not a second one.
    if (own.unresolved !== null) return true;
    callee = getCallExpressionCallee(inner, adapter);
  }
  return false;
}

/**
 * Read the SQL a call's own first argument holds (see {@link resolveQuerySql}),
 * without regard to its receiver chain.
 *
 * @param callNode The call_expression node.
 * @param ast The full AST (for local-constant scope traversal).
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns The resolved SQL text, an unresolved-query record, or neither.
 */
function readCallSqlArgument(
  callNode: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): ResolvedQuerySql {
  // An inline conditional (`db.prepare(c ? "SELECT … t1" : "SELECT … t2")`) or
  // string concatenation (`db.prepare("SELECT … " + (c ? "WHERE …" : ""))`) is
  // read whole by the one SQL value reader: every statically known text it may
  // hold, or — when any leaf cannot be read — reported naming the argument,
  // never dropped as if the call sent no SQL.
  const first = firstCallArgument(callNode, adapter);
  if (first) {
    const inner = unwrapExpression(first, adapter);
    if (inner.type === 'ternary_expression' || isStringConcatenation(inner, adapter) || adapter.formatCall?.(inner, sourceCode)) {
      const identifier = compactArgumentText(adapter.getNodeText(first, sourceCode));
      return resolvedFromReading(readSqlValue(first, ast, adapter, sourceCode), identifier, getCallLocation(callNode));
    }
  }

  // Direct string/template argument — the common, fully-static path. This runs
  // for every DB-call method (node-sqlite3 `db.all(sql)` / `db.run(sql)` pass
  // SQL as a literal, not just `prepare`/`exec`).
  const direct = getFirstStringArgument(callNode, adapter, sourceCode);
  if (direct !== null) return { sqlText: direct, unresolved: null };

  // Bare identifier argument — resolve the local constant.
  const identNode = getFirstIdentifierArgument(callNode, adapter);
  if (!identNode) return { sqlText: null, unresolved: null };

  const identifier = adapter.getNodeText(identNode, sourceCode).trim();
  const location = getCallLocation(callNode);
  if (!identifier) return { sqlText: null, unresolved: null };
  // The receiver's own root passed back to it (`db.all.bind(db)`) is the
  // handle, not SQL: the call sends no SQL in that argument.
  if (isReceiverRootArgument(callNode, identifier, adapter, sourceCode)) return { sqlText: null, unresolved: null };

  if (!adapter.resolveLocalConstant) {
    // Language has no constant-resolution capability (e.g. Go) — can't resolve.
    return { sqlText: null, unresolved: { identifier, location } };
  }

  const resolved = adapter.resolveLocalConstant(identNode, ast, sourceCode);
  if (!resolved || resolved.initText === '__imported_constant__') {
    // Imported constant (initText sentinel) or unresolvable identifier.
    return { sqlText: null, unresolved: { identifier, location } };
  }

  // A constant bound to a literal, a conditional or a concatenation is read from
  // its VALUE NODE by the one SQL value reader — never by unquoting its
  // initializer text, which mis-reads `"a" + clause + "b"` as one literal.
  const constant = readConstantSqlValue(identNode, resolved, ast, adapter, sourceCode);
  if (constant.reading) return resolvedFromReading(constant.reading, identifier, location);

  // With no value node to read (a loop variable, an assignment), the
  // initializer text is all there is; with one, a value that is not a SQL
  // composition (`"a" || "b"`, a call) is not unquoted into one.
  const sqlText = constant.hasValue ? null : unquoteLiteral(resolved.initText);
  if (sqlText === null) {
    // initText is not a string literal. A structured literal (array/object) is
    // a statements array / parameter object, not SQL — skip it. Anything else
    // (call result, binary expr, chained identifier `const B = A`) cannot be
    // statically read, so the query is genuinely unseen.
    if (isStructuredLiteral(resolved.initText)) {
      return { sqlText: null, unresolved: null };
    }
    // An initializer that builds statements on the same handle
    // (`xs.map((x) => db.prepare("…").bind(x))` passed to `db.batch(ups)`) holds
    // statements, not SQL: each statement's SQL is seen at its own prepare call.
    if (initializerBuildsStatements(callNode, identifier, resolved.declLine, ast, adapter, sourceCode)) {
      return { sqlText: null, unresolved: null };
    }
    return { sqlText: null, unresolved: { identifier, location } };
  }

  return { sqlText, unresolved: null };
}


const NOT_SQL_ARGUMENT_TYPES = new Set([
  'number', 'true', 'false', 'null', 'undefined', 'object', 'array', 'regex',
  'arrow_function', 'function_expression', 'function', 'generator_function', 'class',
  'spread_element',
]);

/** An argument's text on one line, capped, for naming it in a diagnostic. */
function compactArgumentText(text: string): string {
  // Whitespace collapsed; a line break before a chained `.call` is dropped.
  const one = text.replace(/\s+/g, ' ').replace(/ \.(?=[A-Za-z_$])/g, '.').trim();
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}

/**
 * True when `name` is a parameter of the nearest enclosing function that declares
 * it — directly or seen through a closure — and that function is named: the
 * parameters the forwarding sink (`forwardingCalls` →
 * `propagateForwardedSqlParams`) credits to that function, so the SQL is checked
 * where it is called. A parameter of an anonymous callback cannot be forwarded.
 */
function isForwardableParameter(node: ASTNode, name: string, adapter: LanguageAdapter, sourceCode: string): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (!FUNCTION_NODE_TYPES.has(cur.type)) continue;
    if (functionParameterNames(cur, adapter, sourceCode).includes(name)) return !!adapter.getNodeName(cur);
  }
  return false;
}

/**
 * Read every argument of a call as it would read in a SQL position (see
 * {@link SqlArgReading}). Shared by both producers, so a wrapper's learned
 * positions select the same reading on either side.
 *
 * @param callNode The call_expression node.
 * @param ast The full AST (for local-constant resolution).
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns One reading per argument, or null when no argument could be SQL.
 */
export function readSqlArguments(
  callNode: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): (SqlArgReading | null)[] | null {
  const argsNode = adapter.getChildren(callNode).find((c) => c.type === 'arguments');
  if (!argsNode) return null;
  const readings: (SqlArgReading | null)[] = [];
  for (const arg of adapter.callArguments(callNode)) {
    readings.push(readSqlArgument(arg, ast, adapter, sourceCode));
  }
  return readings.some((r) => r !== null) ? readings : null;
}

function readSqlArgument(arg: ASTNode, ast: AST, adapter: LanguageAdapter, sourceCode: string): SqlArgReading | null {
  if (adapter.isStringLiteral(arg)) return { k: 'lit', r: [arg.range[0], arg.range[1]] };
  if (NOT_SQL_ARGUMENT_TYPES.has(arg.type)) return null;
  const text = adapter.getNodeText(arg, sourceCode).trim();
  if (arg.type !== 'identifier') {
    // A conditional or concatenation (or a parenthesized literal) is read whole
    // by the one SQL value reader; anything else cannot be read.
    if (isSqlComposition(arg, adapter)) return argReadingFromValue(readSqlValue(arg, ast, adapter, sourceCode), compactArgumentText(text));
    return { k: 'expr', n: compactArgumentText(text) };
  }
  if (isForwardableParameter(arg, text, adapter, sourceCode)) return { k: 'param', n: text };
  const resolved = adapter.resolveLocalConstant?.(arg, ast, sourceCode) ?? null;
  if (!resolved || resolved.initText === '__imported_constant__') return { k: 'expr', n: text };
  // The constant's value node, read as the SQL position of a direct call reads it.
  const constant = readConstantSqlValue(arg, resolved, ast, adapter, sourceCode);
  if (constant.reading) return argReadingFromValue(constant.reading, text);
  const sqlText = constant.hasValue ? null : unquoteLiteral(resolved.initText);
  if (sqlText !== null) return { k: 'sql', t: sqlText };
  if (isStructuredLiteral(resolved.initText)) return null;
  return { k: 'expr', n: text };
}

/**
 * The function whose own parameter a member call sends as its SQL argument —
 * the handle sink a wrapper learns its SQL parameter from (`raw(db, sql)` →
 * `db.prepare(sql)`): the call's nearest enclosing function, when a bare call
 * reaches it by name and the call is a sink for one of its parameters
 * ({@link handleSinkParam}). The same reading the extract's own-call projection
 * makes, so a position learned there is the position named here.
 *
 * @param callNode The member call.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns The function's name and the parameter's position, or null.
 */
export function sqlParameterOwner(
  callNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): { fn: string; index: number } | null {
  let fn: ASTNode | undefined = callNode.parent;
  while (fn && !FUNCTION_NODE_TYPES.has(fn.type)) fn = fn.parent;
  if (!fn || !isBareCallableFunction(fn)) return null;
  const name = adapter.getNodeName(fn);
  if (!name) return null;
  const index = handleSinkParam(callNode, functionParameterNames(fn, adapter, sourceCode), adapter, sourceCode);
  return index === null ? null : { fn: name, index };
}

/**
 * The value node of the `identifier` declarator declared on `declLine`, or null.
 */
function findDeclaratorValue(
  identifier: string,
  declLine: number,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): ASTNode | null {
  const [declarator] = adapter.findNodes(ast, {
    custom: (node: ASTNode) =>
      node.type === 'variable_declarator' &&
      node.location.start.line === declLine &&
      adapter.getNodeText(adapter.getChildren(node)[0], sourceCode).trim() === identifier,
  });
  if (!declarator) return null;
  // [name, type_annotation?, '='?, value] — the value is whatever follows the name.
  const rest = adapter.getChildren(declarator).slice(1).filter((c) => c.type !== '=' && c.type !== 'type_annotation');
  return rest[rest.length - 1] ?? null;
}

/**
 * The expressions a callback returns: its expression body, or the argument of
 * each `return` directly in its block body (nested functions excluded).
 */
function callbackReturns(fn: ASTNode, adapter: LanguageAdapter): ASTNode[] {
  const children = adapter.getChildren(fn);
  const body = children[children.length - 1];
  if (!body) return [];
  if (body.type !== 'statement_block') return [body];
  const out: ASTNode[] = [];
  const visit = (node: ASTNode): void => {
    for (const child of adapter.getChildren(node)) {
      if (FUNCTION_NODE_TYPES.has(child.type)) continue;
      if (child.type === 'return_statement') {
        const value = adapter.getChildren(child).find((c) => c.type !== 'return' && c.type !== ';');
        if (value) out.push(value);
        continue;
      }
      visit(child);
    }
  };
  visit(body);
  return out;
}

/**
 * True when `identifier`'s initializer (declared on `declLine`) is a call whose
 * callback returns, on every path, a statement built on the same handle root as
 * `callNode`: a member-call chain on that root in which some call holds its own
 * SQL argument (SQL evidence, or an identifier reported at that call). Such a
 * value is a collection of statements whose SQL is seen where they are prepared,
 * so the identifier is not an SQL position of `callNode`. Decided by shape —
 * same root, a call holding SQL — not by a method name.
 *
 * @param callNode The DB call the identifier is an argument of.
 * @param identifier The identifier argument's name.
 * @param declLine The line its declaration is on.
 * @param ast The full AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns True when the initializer builds statements on `callNode`'s handle.
 */
function initializerBuildsStatements(
  callNode: ASTNode,
  identifier: string,
  declLine: number,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const outerCallee = getCallExpressionCallee(callNode, adapter);
  if (!outerCallee || (outerCallee.type !== 'member_expression' && outerCallee.type !== 'selector_expression')) return false;
  const root = resolveReceiverRoot(outerCallee, adapter, sourceCode);
  if (root === null) return false;

  const value = findDeclaratorValue(identifier, declLine, ast, adapter, sourceCode);
  if (!value) return false;
  const init = unwrapExpression(value, adapter);
  if (init.type !== 'call_expression') return false;
  const args = adapter.getChildren(init).find((c) => c.type === 'arguments');
  const callbacks = args ? adapter.getChildren(args).filter((c) => FUNCTION_NODE_TYPES.has(c.type)) : [];
  if (callbacks.length === 0) return false;

  return callbacks.every((fn) => {
    const returns = callbackReturns(fn, adapter);
    return returns.length > 0 && returns.every((r) => buildsStatementOn(unwrapExpression(r, adapter), root, ast, adapter, sourceCode));
  });
}

/** A member-call chain on `root` in which some call holds its own SQL argument. */
function buildsStatementOn(
  expr: ASTNode,
  root: string,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  if (expr.type !== 'call_expression') return false;
  const callee = getCallExpressionCallee(expr, adapter);
  if (!callee || (callee.type !== 'member_expression' && callee.type !== 'selector_expression')) return false;
  if (resolveReceiverRoot(callee, adapter, sourceCode) !== root) return false;
  if (receiverChainHoldsSql(expr, ast, adapter, sourceCode)) return true;
  const own = readCallSqlArgument(expr, ast, adapter, sourceCode);
  return (own.sqlText !== null && isSqlEvidence(own.sqlText, DEFAULT_SQL_DIALECT)) || own.unresolved !== null;
}

/**
 * Get the line/column location of the call expression.
 *
 * @param node The call_expression node.
 * @returns The node's start line/column.
 */
export function getCallLocation(node: ASTNode): { line: number; column: number } {
  return node.location.start;
}

/** The serializable projection of one enclosing-function node — the start/end
 *  coordinate plus the declaration name. The corpus `schema-usage` producer
 *  re-homes a reference to its innermost enclosing function from this list,
 *  reproducing `findClosestNodeAt` + `findEnclosingFunctionIdentity` with no AST. */
export interface FunctionSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  name: string | null;
}

/**
 * Project every node `findEnclosingFunctionIdentity` would match — the six
 * `FUNCTION_NODE_TYPES` plus `adapter.isMethod` — into a `FunctionSpan`. The set
 * and the `adapter.getNodeName` text are byte-identical to the identity walk, so
 * a corpus-side "innermost span containing the location" reproduces the walk's
 * result (a nested function's start is inside its parent's span, hence later, so
 * the containing span with the latest start is the deepest one).
 *
 * @param ast The parsed AST whose enclosing functions are projected.
 * @param adapter The language adapter for type/name traversal.
 * @returns One `FunctionSpan` per enclosing-function node, in walk pre-order.
 */
export function extractEnclosingFunctionSpans(ast: AST, adapter: LanguageAdapter): FunctionSpan[] {
  const spans: FunctionSpan[] = [];
  const walk = (node: ASTNode) => {
    const type = adapter.getNodeType(node);
    if (FUNCTION_NODE_TYPES.has(type) || adapter.isMethod(node)) {
      spans.push({
        startLine: node.location.start.line,
        startColumn: node.location.start.column,
        endLine: node.location.end.line,
        endColumn: node.location.end.column,
        name: adapter.getNodeName(node),
      });
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  };
  walk(ast.root);
  return spans;
}

/** The serializable projection of one `string_fragment` leaf — the start/end
 *  coordinate of the literal text inside a `string` / `template_string`. The
 *  corpus `schema-usage` producer re-homes a *top-level* reference to this
 *  fragment's start (the deepest node `findClosestNodeAt` returns for a table
 *  name inside a SQL string), reproducing the coordinate with no AST. */
export interface StringFragmentSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/**
 * Project every `string_fragment` leaf into a `StringFragmentSpan`. The legacy
 * re-home's `findClosestNodeAt(ref.location)` returns the deepest node containing
 * the reference; for a table name parsed out of a SQL string that node is a
 * `string_fragment` (the `alias(…, $.string_fragment)` token, a named leaf). The
 * set and the start/end coordinates are byte-identical to that node, so a
 * corpus-side "innermost fragment containing the location" reproduces the
 * top-level coordinate (a reference is always inside exactly one fragment — the
 * fragments of one string are disjoint, and distinct strings are disjoint).
 *
 * @param ast The parsed AST whose string fragments are projected.
 * @param adapter The language adapter for type/child traversal.
 * @returns One `StringFragmentSpan` per `string_fragment` node, in walk pre-order.
 */
export function extractStringFragmentSpans(ast: AST, adapter: LanguageAdapter): StringFragmentSpan[] {
  const spans: StringFragmentSpan[] = [];
  const walk = (node: ASTNode) => {
    if (adapter.getNodeType(node) === 'string_fragment') {
      spans.push({
        startLine: node.location.start.line,
        startColumn: node.location.start.column,
        endLine: node.location.end.line,
        endColumn: node.location.end.column,
      });
    }
    if (node.children) {
      for (const child of node.children) walk(child);
    }
  };
  walk(ast.root);
  return spans;
}

/** Languages whose SQL argument can follow leading arguments (Go's context), and how to find it. */
const LEADING_ARGUMENT_READERS: Readonly<Record<string, typeof goSqlArgument>> = { go: goSqlArgument };
