/**
 * Database-call and loop-query candidates read per file: every call that may
 * reach a database (with its receiver verdict, SQL text and filters), the
 * calls inside loops, and the call sites a loop repeats. The data-access
 * producers judge them.
 */

import type { AST, LanguageAdapter, ASTNode, DynamicPart } from '../types.js';
import { buildHandleEnv, getCallExpressionCallee, getMemberExpressionReceiver, extractMemberExpressionProperty } from '../provenance/provenance.js';
import type { ProvenanceContext, DetectionMode } from '../provenance/provenance.js';
import { extractStaticSql, extractGoSqlTemplate, extractGoSentSqlText, extractGoStaticSql, goHeldSqlSpan, nodeEnclosesSpan, isTemplateLiteral, isTaggedTemplateSqlCall, stripSqlQuotes } from '../provenance/sqlLiteral.js';
import { isOrmMethod } from '../provenance/tsEcosystem.js';
import { resolveReceiverRoot, isDbShapedRoot, findEnclosingClassHeritage } from '../provenance/receiverRoot.js';
import type { RootResolutionEnv } from '../provenance/receiverRoot.js';
import { buildGoBindingEnv, buildGoImportMap, classifyGoRootIdentifier, classifyGoSelector, goEnclosingScope, isGoNonDbStdlibRoot } from '../go/goResolution.js';
import type { GoResolutionEnv } from '../go/goResolution.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { goBindArgOrigins, goEnclosingParameters } from '../go/goBindOrigins.js';
import { DB_BINDING_NAMES, DB_WRAPPER_NAMES, SQL_TAG_NAMES } from '../sql/sqlTags.js';
import { findEnclosingFunctionIdentity, functionIdentityLabel } from '../functionIdentity.js';
import { DEFAULT_ORG_PREDICATE_PATTERNS, hasOrganizationFilter } from '../../core/orgFilterTiers.js';
import { resolveWhereBinding } from './localBinding.js';
import type { DataAccessCallCandidate, LoopQueryRawCandidate, GoCallOnResult, QuerySqlEvidence } from '../../facts/dataAccess.js';
import { loopPasses, repeatsPerItem } from '../dataAccess/loopRepetition.js';
import { branchesOnOneElement } from '../dataAccess/elementLiteralBranch.js';
import { buildImportMap, resolveCallExpression } from '../dependencyExtractor.js';
import type { Dialect } from '../../facts/sql.js';
import { deriveVendorSets, EMPTY_VENDOR_SURFACES } from '../dataAccess/vendorSets.js';
import type { VendorSurfaces, DerivedVendorSets } from '../dataAccess/vendorSets.js';

/**
 * SQL keywords recognized as evidence that a *dynamically-constructed* string is
 * an injection surface — the host-language dataflow gate in `readQuerySqlEvidence`
 * (site #11, not converted by R2). This list is NOT the SQL-ness admission gate:
 * that decision is provenance/shape/tag-based (see `isSqlPosition` in
 * `buildDatabaseCall`), and a keyword name list must not decide whether a string
 * is SQL — it would silently drop keyword-less SQL (`PRAGMA`, `VACUUM`,
 * `ANALYZE`) that provenance already establishes as SQL. `containsSQLStructure`
 * is gone (R2 site #4); this list now feeds only `readQuerySqlEvidence`.
 */
const SQL_KEYWORDS = [
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'FROM', 'WHERE', 'JOIN',
  'CREATE', 'DROP', 'ALTER', 'TRUNCATE',
];

/**
 * Configuration for Data Access analyzer
 */
export interface DataAccessAnalyzerConfig {
  // Enable/disable checks
  checkSQLInjection?: boolean;

  // Organization/tenant filtering patterns
  organizationPatterns?: string[];

  // Spec 21 R6.2: three-tier org-filter detection
  // Tier 1: config-primary — user declares multi-tenant tables
  orgFilterTables?: string[];
  // Tier 2: usage-inference — column names indicating org/tenant scope
  orgFilterColumns?: string[];
  // Tier 2: schema definitions for column-based inference
  schemas?: Array<{
    name: string;
    tables: Array<{
      name: string;
      columns: Array<{ name: string; type: string; }>;
    }>;
  }>;

  // Table extraction patterns — host-language ORM/query-builder shape only.
  // SQL-content table names come from the parsed AST (Spec 70 R2, site #1); the
  // `sql` regex list is deleted, not kept as a fallback.
  tablePatterns?: {
    orm?: RegExp[];
  };

  // Performance thresholds
  performanceThresholds?: {
    joinedTableCount?: number;
  };

  /** DB wrapper function names that represent parameterized calls (e.g. d1Query, d1Exec).
   *  These functions accept a SQL template + bind params array — same pattern as
   *  .prepare().bind() but expressed as a simple function call rather than a method chain. */
  dbWrapperNames?: string[];

  /** DB binding names for provenance detection (e.g. env.DB — Cloudflare D1 bindings). */
  dbBindingNames?: string[];

  /** Tagged-template tag names that denote raw SQL (e.g. `sql`, `db`) — the
   *  `sql\`…\`` / `db\`…\`` Drizzle idiom. Recognized by *name*, independent of
   *  provenance, so a tag whose receiver is an unresolved local wrapper is not
   *  invisible to the data-access rules. Defaults to SQL_TAG_NAMES. */
  sqlTagNames?: string[];

  /** Provenance detection mode: 'hybrid' | 'provenance' | 'names'. */
  detection?: { mode: DetectionMode };

  /**
   * Spec 70 R1 — the corpus's named SQL dialect, or null when undetermined.
   * SQL-content facts (tables, filter, write-verb, tenant predicate) are derived
   * from a parsed SQL AST; when the dialect is null the argument cannot be parsed
   * and those facts `cannot-fire` (empty / false) rather than falling back to a
   * regex over text. ORM-shape table extraction (`.from('users')`, Kysely verbs,
   * Drizzle `db.<table>.<method>()`) is host-language shape, not SQL, and does
   * not consult this field.
   */
  dialect?: Dialect | null;

  /** SQL sanitizer function names — interpolation wrapped in one of these
   *  (e.g. escapeSql(x)) is not raw.  Kept in sync with the provenance system's
   *  dbWrapperNames: any list the detector learns about, the FP guards must also consult. */
  sanitizerNames?: string[];
}

/** The data-access analyzer's defaults, used for every option a config leaves unset. */
export const DEFAULT_DATA_ACCESS_CONFIG: DataAccessAnalyzerConfig = {
  checkSQLInjection: true,

  organizationPatterns: [...DEFAULT_ORG_PREDICATE_PATTERNS],
  // Spec 21 R6.2: three-tier org-filter detection
  orgFilterTables: [],  // Tier 1: empty — user must declare
  orgFilterColumns: ['org_id', 'tenant_id', 'organization_id', 'workspace_id'],  // Tier 2
  schemas: [],           // Tier 2: schema definitions for column-based inference
  tablePatterns: {
    // Only the non-structural `table: 'users'` / `table = "users"` shape remains
    // here as a user-tunable text pattern. The `.from(x)` / join / Kysely-verb
    // shapes are read structurally by `collectOrmTableReferences`, so they are
    // NOT duplicated as regexes — a `.from(…)` inside a string argument must not
    // read as a table.
    orm: [
      /table\s*[:=]\s*["'`]?([\p{L}\p{N}_]+)["'`]?/giu
    ],
  },
  performanceThresholds: {
    joinedTableCount: 4
  },
  // DB wrapper functions that accept (sql, params) — same as .prepare().bind()
  // but expressed as a simple function call.  Must match the provenance system's
  // dbWrapperNames so the FP guards see the same capability list the detector does.
  dbWrapperNames: [...DB_WRAPPER_NAMES],
  // DB detection patterns — values shared with the schema analyzer, but owned by
  // THIS analyzer's namespace (no cross-analyzer fallback in analyzeAST).
  dbBindingNames: [...DB_BINDING_NAMES],
  sqlTagNames: [...SQL_TAG_NAMES],
  detection: { mode: 'hybrid' },
  // Spec 70 R1 — no dialect until the corpus names one; the SQL-content facts
  // then `cannot-fire` rather than being regex-derived.
  dialect: null,
  // SQL sanitizer functions — interpolation via escapeSql(x) is not raw.
  sanitizerNames: ['escapeSql'],
};

// ── Diagnostic infrastructure (one-time v3.4.12 adjuciation) ──────────────

/**
 * Per-file analysis context threaded through the data-access helper chain.
 * Bundles `adapter` / `sourceCode` / `config` / `provenanceContext` into one
 * object so the helpers that previously took 5–6 positional params
 * (buildDatabaseCall, extractDatabaseCalls, readQuerySqlEvidence, …) clear the
 * 4-parameter gate without each defining its own bespoke context type.
 */
export interface DataAccessScanContext {
  adapter: LanguageAdapter;
  sourceCode: string;
  config: DataAccessAnalyzerConfig;
  /** The parsed file AST — `handleCallSiteIdentity` reads it to resolve the
   *  enclosing class's base-class field types (Spec 70 Q3 heritage). */
  ast: AST;
  provenanceContext?: ProvenanceContext;
  /** Per-file TypeScript binding environment `identifyHandle` reads for
   *  declaration resolution. Built once per file; absent for Go / non-code. */
  handleEnv?: RootResolutionEnv;
  /** Per-file Go binding environment `identifyHandle` reads for Go declaration
   *  resolution. Built once per file; absent for TS / non-code. */
  goEnv?: GoResolutionEnv;
  /** Item B — the derived vendor method sets (eager I/O, table verbs, join
   *  verbs), resolved per-run from the tree under analysis. The loop-query and
   *  ORM discriminators read these instead of the deleted module-level constants;
   *  an unresolvable vendor contributes nothing (unproven), never a fallback. */
  vendor: DerivedVendorSets;
}

/**
 * The four companion pairs of the query-builder chain grammar (Spec 68 Thing 2,
 * #312). A verb admits a chain only when one of its required companions appears
 * LATER in the same callee — this is the Drizzle/Kysely grammar and is pure
 * syntax (no catalog, no name list).
 */
const QUERY_BUILDER_COMPANIONS: ReadonlyArray<{ verb: RegExp; companions: RegExp[] }> = [
  // `.select` also admits Drizzle's `.selectDistinct(…)` / `.selectDistinctOn(…)`
  // — the same select verb followed by `.from(`; `.select\b` alone would miss the
  // `Distinct` suffix (a word character breaks the boundary).
  { verb: /\.select(?:DistinctOn|Distinct)?\b/, companions: [/\.from\b/] },
  { verb: /\.insert\b/, companions: [/\.values\b/] },
  { verb: /\.update\b/, companions: [/\.set\b/, /\.where\b/] },
  { verb: /\.delete\b/, companions: [/\.where\b/] },
];

/**
 * Admitter 1 — verb plus required companion, tested on the CALLEE text. The
 * callee of the outermost call in a chain carries every earlier verb with its
 * argument (e.g. `db.select({…}).from(users).where(…)` → callee text
 * `db.select({…}).from(users).where`), so a single substring scan over the
 * callee sees the whole grammar. The trailing verb appears without its paren
 * (the arguments belong to the outermost call), so companions are matched with
 * a word boundary, not `\(`. `map.delete(k)`, `createHash().update(b)`,
 * `cookies.delete(n)` and `stripe.customers.update(id, data)` all lack the
 * companion and fail.
 */
/**
 * Collect the method names of a callee's member chain, left-to-right (base
 * first), reading each property_identifier node. String arguments and
 * subscripts are structural — a `.from(…)` inside a string argument is NOT a
 * chain member, so it is not collected.
 */
function collectChainMethods(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  out: string[] = [],
): string[] {
  const t = adapter.getNodeType(node);
  if (t === 'member_expression' || t === 'selector_expression') {
    const children = adapter.getChildren(node);
    const object = children.find((c) => {
      const ct = adapter.getNodeType(c);
      return ct !== '.' && ct !== 'property_identifier' && ct !== 'field_identifier';
    });
    if (object) collectChainMethods(object, adapter, sourceCode, out);
    const prop = extractMemberExpressionProperty(node, adapter, sourceCode);
    if (prop) out.push(prop);
  } else if (t === 'call_expression') {
    const callee = getCallExpressionCallee(node, adapter);
    if (callee) collectChainMethods(callee, adapter, sourceCode, out);
  } else if (t === 'subscript_expression') {
    const children = adapter.getChildren(node);
    const object = children.find((c) => {
      const ct = adapter.getNodeType(c);
      return ct !== '[' && ct !== ']';
    });
    if (object) collectChainMethods(object, adapter, sourceCode, out);
  }
  return out;
}

function hasChainCompanion(methods: readonly string[]): boolean {
  for (const { verb, companions } of QUERY_BUILDER_COMPANIONS) {
    const verbIdx = methods.findIndex((m) => verb.test('.' + m));
    if (verbIdx < 0) continue;
    const rest = methods.slice(verbIdx + 1);
    if (rest.some((m) => companions.some((companion) => companion.test('.' + m)))) return true;
  }
  return false;
}

/**
 * The reason a Prisma object-form site is `unproven`: the analyzed tree has no
 * generated `.prisma/client`, so the model verb set (the union of the generated
 * `*Delegate` members) cannot be derived and the verb cannot be confirmed. Item B
 * (reissued): the verb set is no longer a committed `PRISMA_VERBS` snapshot — it
 * is resolved per-run from the tree's own generated client, and its absence is
 * this `unproven` reason, never a stale fallback.
 */
const PRISMA_NOT_PRESENT_REASON =
  'generated Prisma client `.prisma/client` is not present in the analyzed tree — the model verb set cannot be confirmed (run `prisma generate`)';

/** The tri-state a Prisma object-form site admits to: a confirmed verb, an
 *  unconfirmed verb (no generated client), or not a Prisma object form. */
type PrismaFormVerdict =
  | { readonly kind: 'not-prisma' }
  | { readonly kind: 'prisma' }
  | { readonly kind: 'prisma-unproven'; readonly reason: string };

/** Collect the property keys of an object literal, including its nested objects. */
function collectObjectLiteralKeys(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string[] {
  const keys: string[] = [];
  const stack: ASTNode[] = [node];
  while (stack.length) {
    const n = stack.pop();
    if (n === undefined) break;
    const t = adapter.getNodeType(n);
    if (t === 'shorthand_property_identifier' || t === 'property_identifier') {
      const txt = adapter.getNodeText(n, sourceCode)?.trim();
      if (txt) keys.push(txt);
      continue;
    }
    for (const c of adapter.getChildren(n) ?? []) stack.push(c);
  }
  return keys;
}

/**
 * Admitter 2 — Prisma's object form: `<recv>.<Model>.<verb>({ … })` where the
 * object-literal argument carries a `where` or `data` key. Option 1 (chained
 * companions) misses this because the `where`/`data` are keys inside an object
 * literal, not chained calls (blitz `prisma.user.update({ where, data })`).
 *
 * Tri-state (Item B, reissued): the verb is confirmed against the *derived*
 * Prisma verb set (`vendor.prismaVerbs`), not a committed snapshot. When the
 * shape matches (`<recv>.<Model>.<verb>` + `where`/`data` key) but the generated
 * client is absent — so no verb set was derived — the verdict is `prisma-unproven`
 * with {@link PRISMA_NOT_PRESENT_REASON}, never `not-prisma` (which would silently
 * drop the site) and never a stale verb list.
 *
 * @param node - The call expression.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param prismaVerbs - The Prisma verbs derived from the generated client, or null when no client was found.
 * @returns `prisma` for a known verb, `prisma-unproven` (with the reason) when the shape matches but no verb set exists, else `not-prisma`.
 */
export function isPrismaObjectForm(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  prismaVerbs: ReadonlySet<string> | null,
): PrismaFormVerdict {
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || adapter.getNodeType(callee) !== 'member_expression') return { kind: 'not-prisma' };
  // The chain must be `<recv>.<Model>.<verb>` — at least two member segments
  // (the Model and the verb) read from their property nodes. A subscript like
  // `obj["a.b"]` is not a Model segment, so `obj["a.b"].update(…)` has only one
  // segment and fails.
  const methods = collectChainMethods(callee, adapter, sourceCode);
  if (methods.length < 2) return { kind: 'not-prisma' };
  const verb = methods[methods.length - 1];

  const args = adapter.getChildren(node).find((c) => adapter.getNodeType(c) === 'arguments');
  if (!args) return { kind: 'not-prisma' };
  let hasWhereOrData = false;
  for (const arg of adapter.getChildren(args)) {
    const keys = collectObjectLiteralKeys(arg, adapter, sourceCode);
    if (keys.includes('where') || keys.includes('data')) {
      hasWhereOrData = true;
      break;
    }
  }
  if (!hasWhereOrData) return { kind: 'not-prisma' };

  // The shape matches. Confirm the verb against the derived set; an absent set
  // (no generated client) is `unproven`, a confirmed non-verb is `not-prisma`.
  if (prismaVerbs === null) return { kind: 'prisma-unproven', reason: PRISMA_NOT_PRESENT_REASON };
  return prismaVerbs.has(verb) ? { kind: 'prisma' } : { kind: 'not-prisma' };
}

/**
 * Spec 68 Thing 2 (#312) — the query-builder shape test.
 *
 * Answers "is this a DB query?" structurally, from the call's own grammar,
 * instead of by the receiver's name. A chain that shapes like a Drizzle/Kysely
 * builder or a Prisma CRUD call is a query regardless of whether its receiver
 * is named `db`, `appDb`, `tx`, or `prisma`. This replaces the receiver-name
 * blind spot (`DB_RECEIVER_NAMES`) without growing the name list — the raw-SQL
 * path (`db.exec(sql)`) still relies on receiver/import provenance because it
 * has no chain grammar to lean on.
 *
 * Two admitting conditions, union (not intersection):
 *   1. verb + companion chain grammar — {@link hasChainCompanion};
 *   2. Prisma object form — {@link isPrismaObjectForm}.
 *
 * A third admitter — catalog-resolved argument (a bare `.from(table)` /
 * `.query(table)` whose verb argument resolves to a `resolution` table) —
 * was evaluated and REJECTED. The residual gap after admitter 1+2 contains no
 * such chain: the real misses are *variable-split* builders (the companion verb
 * lives in a prior statement, e.g. `const q = baseQuery.where(…)`), which
 * catalog resolution does not address. Gating on an under-discovered catalog
 * would just rebuild the receiver-name failure one layer up.
 *
 * @param node the candidate call node to classify
 * @param adapter the language adapter used to read the callee
 * @param sourceCode the file source text for reading callee text
 * @param prismaVerbs the derived Prisma model verb set (or null when the generated
 *   client is absent). A Prisma object form is admitted by shape even when this is
 *   null — the *confirmation* of the verb is what degrades to `unproven`, never the
 *   admission (see {@link isPrismaObjectForm}).
 * @returns true when the call is query-builder shaped (chain companion or Prisma object form)
 */
export function isQueryBuilderShape(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  prismaVerbs: ReadonlySet<string> | null = null,
): boolean {
  if (node.type !== 'call_expression') return false;
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee) return false;
  const methods = collectChainMethods(callee, adapter, sourceCode);
  if (hasChainCompanion(methods)) return true;
  const prismaVerdict = isPrismaObjectForm(node, adapter, sourceCode, prismaVerbs);
  return prismaVerdict.kind !== 'not-prisma';
}

/** The call whose returned value a Go method is called on
 *  (`db.QueryRowContext(…).Scan(…)`: `Scan` reads the row the call returns,
 *  so the call is not made on `db`), or null when the receiver is no
 *  method call.
 *
 * @param callee - The Go selector being called (the `Scan` of `….Scan(…)`).
 * @returns The receiver and method of the call whose result it is called on, or null.
 */
export function goCallOnResult(callee: ASTNode): GoCallOnResult | null {
  const operand = getRawNode(callee).childForFieldName('operand');
  if (operand?.type !== 'call_expression') return null;
  const fn = operand.childForFieldName('function');
  const receiver = fn?.type === 'selector_expression' ? fn.childForFieldName('operand')?.text : undefined;
  const method = fn?.childForFieldName('field')?.text;
  return receiver && method ? { receiver, method } : null;
}

/** The file's Go resolution environment as seen from a node: names resolve in
 *  the function it sits in first. */
export function goEnvAt(node: ASTNode, scan: DataAccessScanContext): GoResolutionEnv | undefined {
  return scan.goEnv && { ...scan.goEnv, scope: goEnclosingScope(node, scan.adapter) };
}

/**
 * Walk parents until an enclosing call/new expression, or null.
 *
 * @param node - A template literal or other argument node.
 * @param adapter - The file's language adapter.
 * @returns The call or `new` expression whose argument list holds the node directly, or null.
 */
export function enclosingCallOf(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  // A template literal is the SQL argument of a call only when it sits directly
  // in that call's argument list (`db.prepare(\`…\`)`). A literal nested inside an
  // arrow body, object literal, or array (`{ message: () => \`…is written (…)\` }`)
  // is prose/config, not a query — walking past those boundaries attributes it to
  // an unrelated enclosing call (`runUsageDirectionCheck(…, { message: … })`) and
  // lets human-readable text reach the SQL parser. Only the immediate `arguments`
  // admits the enclosing call; anything else is not a direct query argument.
  let cur = adapter.getParent(node);
  while (cur) {
    const t = adapter.getNodeType(cur);
    if (t === 'arguments') {
      const call = adapter.getParent(cur);
      return call && (adapter.getNodeType(call) === 'call_expression' || adapter.getNodeType(call) === 'new_expression')
        ? call
        : null;
    }
    // Tagged templates carry the literal as a direct child of the call (no
    // `arguments`), but they are admitted separately by `isTaggedTemplateSqlCall`,
    // never through this path — a literal not directly in `arguments` is not a
    // positional SQL argument.
    return null;
  }
  return null;
}

/**
 * True when a receiver chain bottoms out at `this`/`super` (a field reference).
 *
 * @param callee - The member or selector expression being called.
 * @param adapter - The file's language adapter.
 * @returns True when the chain's root is `this` or `super`.
 */
export function receiverIsThisRooted(callee: ASTNode, adapter: LanguageAdapter): boolean {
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
 * A statement held in a variable and run by a call is one site: the call, which
 * reads the held statement as its own. The assignment holding it is dropped, so
 * the statement is not reported twice (once where it is written, once where it
 * runs).
 * @param nodes - the discovered candidate nodes, in pre-order
 * @param adapter - the file's language adapter
 * @returns the nodes less each assignment whose value a call runs
 */
export function withoutHeldStatementAssignments(nodes: ASTNode[], adapter: LanguageAdapter): ASTNode[] {
  const held = nodes.map((n) => goHeldSqlSpan(n, adapter)).filter((s): s is readonly [number, number] => s !== null);
  if (held.length === 0) return nodes;
  return nodes.filter((n) => !(isVariableAssignment(n, adapter) && held.some((s) => nodeEnclosesSpan(n, s))));
}

/** The Kysely builder write verb carried as a camelCase method name — a
 *  host-language chain shape, not SQL.  `selectFrom`/`selectAll` are reads.
 *  Read from the callee's member chain, not the source text: a `.insertInto(…)`
 *  inside a string argument (`db.raw(".insertInto(x)")`) is not a chain member.
 *
 * @param node the candidate call-expression node
 * @param adapter the language adapter used to read the member chain
 * @param sourceCode the file source text for reading node text
 * @returns the Kysely write verb, or null when the chain is not a write */
export function builderWriteVerb(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): 'insert' | 'update' | 'delete' | null {
  const methods = collectChainMethods(node, adapter, sourceCode);
  if (methods.includes('insertInto')) return 'insert';
  if (methods.includes('updateTable')) return 'update';
  if (methods.includes('deleteFrom')) return 'delete';
  return null;
}

/** True when an ORM chain carries a row-limiting shape (`.where(...)`, `.having(...)`,
 *  `.limit(...)`, `.andWhere(...)`, `.orWhere(...)`) — the host-language analog of
 *  SQL's WHERE/HAVING/LIMIT that the AST walk cannot see because there is no SQL.
 *  Read from the member chain, not the source text: a `.where(…)` inside a string
 *  argument is a string, not a chain member.
 *
 * @param node the candidate call-expression node
 * @param adapter the language adapter used to read the member chain
 * @param sourceCode the file source text for reading node text
 * @returns true when the chain carries a row-limiting shape */
export function hasOrmFilterShape(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const methods = collectChainMethods(node, adapter, sourceCode);
  return methods.some((m) =>
    m === 'where' || m === 'andWhere' || m === 'orWhere' || m === 'having' || m === 'limit');
}

/**
 * True when a call_expression node carries a template-literal argument and so
 * should be skipped in favour of the template string (path 2) itself.
 *
 * @param node - The call expression.
 * @param adapter - The file's language adapter.
 * @returns True when one of its arguments is a template literal.
 */
export function shouldSkipCallForTemplateArg(node: ASTNode, adapter: LanguageAdapter): boolean {
  if (!isFunctionCall(node, adapter)) return false;
  const args = adapter.getChildren(node).find(
    c => adapter.getNodeType(c) === 'arguments',
  );
  if (!args) return false;
  return adapter.getChildren(args).some(c => isTemplateLiteral(c, adapter));
}

/**
 * Helper methods
 */
export function isFunctionCall(node: ASTNode, adapter: LanguageAdapter): boolean {
  return node.type === 'call_expression' ||
         node.type === 'new_expression';
}

/**
 * The node types that name a variable assignment whose RHS could be a static
 * SQL literal. The previous check compared against `variable_declaration` (TS
 * `var` only) and `binary_expression` (arithmetic/comparison — never an
 * assignment), so `const`/`let`/`:=` declarations and every reassignment were
 * dead. The type is the whole signal; `extractStaticSql` then reads the RHS.
 */
const VARIABLE_ASSIGNMENT_TYPES = new Set([
  // TS/JS
  'variable_declaration',   // var q = …
  'lexical_declaration',    // const/let q = …
  'variable_declarator',    // the declarator inside either
  'assignment_expression',  // q = …
  // Go
  'short_var_declaration',  // q := …
  'var_declaration',        // var q = …
  'var_spec',               // the spec inside var_declaration
  'assignment_statement',   // q = …
]);

/**
 * Whether a node declares or assigns a variable (a `const`/`let`/`var`
 * declaration, an assignment, or a Go short declaration; see
 * VARIABLE_ASSIGNMENT_TYPES).
 *
 * @param node - The node to test.
 * @param adapter - The file's language adapter.
 * @returns True for a declaration or assignment node.
 */
export function isVariableAssignment(node: ASTNode, adapter: LanguageAdapter): boolean {
  return VARIABLE_ASSIGNMENT_TYPES.has(adapter.getNodeType(node));
}

function containsSQLKeywords(text: string): boolean {
  const upperText = text.toUpperCase();
  return SQL_KEYWORDS.some(keyword => upperText.includes(keyword));
}

/**
 * Strip `//` line and `/* *`/ block comments from a source slice before SQL
 * analysis.  Comments inside a node's byte range (e.g. a doc comment placed
 * inside a `pgEnum(...)` array literal) otherwise leak prose words like
 * "from under the submission" into `containsSQLStructure`/`extractTables`,
 * fabricating a phantom table and an `unfiltered-query` finding.
 *
 * String/template-literal contents are preserved so a URL or a `//` inside a
 * quoted SQL string is not mangled — only comments proper are removed.
 *
 * @param text - A source slice.
 * @returns The slice with comments removed and quoted contents kept.
 */
export function stripComments(text: string): string {
  if (!text) return text;
  let out = '';
  let i = 0;
  const n = text.length;
  let quote: string | null = null; // ', ", or ` when inside a quoted span
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      // Line comment — drop until end of line.
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      // Block comment — drop until closing */
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Detect that a node sits inside a D1 .prepare() call — the standard safe
 * pattern for SQL in Cloudflare Workers.
 *
 * D1's parameterized API is `db.prepare(sql).bind(a, b, c).first()`.
 * This method also recognises `.prepare()` WITHOUT a subsequent `.bind()`
 * as safe: a prepared statement with no bind step has zero runtime
 * parameters, so template interpolation in the SQL text is query
 * composition with compile-time constants, not user input.
 *
 * Handles these patterns:
 *   • Direct chain:   `db.prepare(sql).bind(a).all()`
 *   • Two-statement:  `const stmt = db.prepare(sql); stmt.bind(a).all();`
 *   • No-param:       `db.prepare(sql).first()`  (no bind needed)
 *
 * Entry points:
 *   - a `template_string` node inside prepare()'s arguments
 *   - the prepare() call_expression itself
 */
function isInPrepareBindChain(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const prepareCall = findCallFromEntry(node, adapter);
  if (!prepareCall) return false;

  const callee = findMemberCallee(prepareCall, adapter);
  if (!callee || !hasProperty(callee, 'prepare', adapter, sourceCode)) return false;

  // Direct chain: prepareCall.parent is a .bind member whose parent is a call.
  if (isDirectBindChain(prepareCall, adapter, sourceCode)) return true;

  // Two-statement pattern: const stmt = db.prepare(sql); stmt.bind(x).all();
  if (isPrepareAssignedToVariable(prepareCall, adapter, sourceCode)) return true;

  return false;
}

/** Locate the call_expression a node belongs to, if any. */
function findCallFromEntry(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  const type = adapter.getNodeType(node);
  if (type === 'template_string') {
    // A nested template (`${cond ? \` WHERE x = ?\` : ''}`) is a fragment of its
    // enclosing query, not a query in its own right. Resolve it through the
    // substitution/outer-template chain to the enclosing call (as
    // `enclosingCallOf` does) so it inherits that call's parameterization —
    // `.query(sql, params)` / `.prepare().bind()` — instead of being re-read as
    // a bare interpolation whose direct parent is `template_substitution` (not
    // `arguments`) and therefore wrongly reported as raw injection ("in unknown").
    return enclosingCallOf(node, adapter);
  }
  if (type === 'call_expression') return node;
  return null;
}

/** Find a call's member_expression callee, unwrapping await_expression if present. */
function findMemberCallee(call: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  const direct = adapter.getChildren(call).find(
    c => adapter.getNodeType(c) === 'member_expression',
  );
  if (direct) return direct;
  const awaitExpr = adapter.getChildren(call).find(
    c => adapter.getNodeType(c) === 'await_expression',
  );
  if (!awaitExpr) return null;
  return adapter.getChildren(awaitExpr).find(
    c => adapter.getNodeType(c) === 'member_expression',
  ) ?? null;
}

/** True when `node`'s property_identifier equals `prop`. */
function hasProperty(node: ASTNode, prop: string, adapter: LanguageAdapter, sourceCode: string): boolean {
  return memberPropertyName(node, adapter, sourceCode) === prop;
}

/** The property_identifier text of a member_expression, or null. */
function memberPropertyName(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const prop = adapter.getChildren(node).find(
    c => adapter.getNodeType(c) === 'property_identifier',
  );
  return prop ? adapter.getNodeText(prop, sourceCode) : null;
}

/**
 * True when a member_expression is the `Promise.all` global, not a D1 `.all()`
 * call. `hasEagerMethodInCallChain` walks up an argument chain, so a
 * `Promise.all([db.prepare(x).bind(y)])` would otherwise mistake `Promise.all`'s
 * "all" property for the eager D1 read method (Spec 52 R1). `Promise` is the
 * only collision in the eager set — none of run/first/raw/exec/batch are
 * Promise methods.
 *
 * @param memberExpr the member-expression node to classify
 * @param adapter the language adapter used to read the member property
 * @param sourceCode the file source text for reading node text
 * @returns true when the member is the global `Promise.all`
 */
export function isPromiseAllMember(memberExpr: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean {
  if (memberPropertyName(memberExpr, adapter, sourceCode) !== 'all') return false;
  const objectNode = adapter.getChildren(memberExpr).find(
    c => adapter.getNodeType(c) !== 'property_identifier',
  );
  if (!objectNode) return false;
  // The object must be the bare `Promise` global identifier. `foo.Promise` is a
  // different binding, so a `.Promise` text suffix must not read as `Promise.all`.
  if (adapter.getNodeType(objectNode) !== 'identifier') return false;
  return adapter.getNodeText(objectNode, sourceCode) === 'Promise';
}

/**
 * Resolve a db-call node to its call_expression. A template_string db node (the
 * SQL argument) resolves to its enclosing call; a call_expression node is
 * returned as-is. Returns null when the node is neither.
 */
function resolveDbCallNode(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  if (adapter.getNodeType(node) === 'template_string') {
    const args = adapter.getParent(node);
    if (!args || adapter.getNodeType(args) !== 'arguments') return null;
    const parentCall = adapter.getParent(args);
    if (!parentCall || adapter.getNodeType(parentCall) !== 'call_expression') return null;
    return parentCall;
  }
  if (adapter.getNodeType(node) === 'call_expression') return node;
  return null;
}

/**
 * The DB method a db-call node invokes, or null when the node is not a member
 * call. Identifier-wrapper calls (`query(...)`, `sql(...)`) have no member
 * callee and return null; a template_string db node resolves to its parent
 * call first.
 */
function dbCallMethodName(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const call = resolveDbCallNode(node, adapter);
  if (!call) return null;
  const memberExpr = findMemberCallee(call, adapter);
  return memberExpr ? memberPropertyName(memberExpr, adapter, sourceCode) : null;
}

/**
 * DB methods that execute I/O immediately (as opposed to `.prepare()`/`.bind()`,
 * which only construct a statement object). Used to decide whether a
 * prepare/bind call is chained into an eager execution.
 *
 * Item B (reissued): the eager set is no longer a module-level constant. It is
 * derived per-run from the tree's own vendor declarations via
 * `deriveVendorSets` and threaded on `scan.vendor.eagerMethods`. The eager
 * classification (which statement methods return rows vs. only configure the
 * statement) is still the documented judgment; the *names* now come from the
 * installed vendor's shipped `.d.ts` (better-sqlite3 `Statement`/`Database`,
 * node:sqlite `StatementSync`/`DatabaseSync`, D1 `D1PreparedStatement`/`D1Database`),
 * plus the generic `query` driver abstraction (`IndexHandle.query`).
 */

/**
 * The nearest enclosing call of an eager method (`.run()` / `.all()` / …), from
 * `start` up to the first statement boundary; a `Promise.all` member is not one.
 * @param start - The node to start from (the db call's parent).
 * @param adapter - The language adapter.
 * @param sourceCode - The file source.
 * @param vendor - The vendor method sets.
 * @returns The eager call, or null when the statement holds none.
 */
function findEagerAncestor(
  start: ASTNode | null,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): ASTNode | null {
  let cur = start;
  while (cur) {
    const type = adapter.getNodeType(cur);
    if (type === 'call_expression') {
      const memberExpr = findMemberCallee(cur, adapter);
      const name = memberExpr ? memberPropertyName(memberExpr, adapter, sourceCode) : null;
      if (memberExpr && name && vendor.eagerMethods.has(name) && !isPromiseAllMember(memberExpr, adapter, sourceCode)) {
        return cur;
      }
    }
    if (
      type === 'expression_statement' ||
      type === 'variable_declarator' ||
      type === 'return_statement' ||
      type === 'lexical_declaration' ||
      type === 'for_statement' ||
      type === 'for_in_statement' ||
      type === 'while_statement' ||
      type === 'statement_block' ||
      type === 'block'
    ) {
      break;
    }
    cur = adapter.getParent(cur);
  }
  return null;
}

/**
 * True when `node` (a `.prepare()`/`.bind()` call) is chained into an eager
 * method — e.g. `db.prepare(sql).bind(x).run()`. The `.run()` at the end of the
 * chain executes I/O on every loop iteration, so the whole chain is a genuine
 * N+1, not an accumulate-then-batch false positive. Walks up the enclosing
 * expression and stops at the statement boundary; a chain never crosses one.
 */
function hasEagerMethodInCallChain(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): boolean {
  const call = resolveDbCallNode(node, adapter);
  const start = call ? adapter.getParent(call) : adapter.getParent(node);
  return findEagerAncestor(start, adapter, sourceCode, vendor) !== null;
}

/**
 * True when a db-call node is statement construction only — a `.prepare()` /
 * `.bind()` that is not chained into an eager method (`.run()` / `.all()` /
 * `.first()` / `.raw()` / `.exec()` / `.batch()` / `.get()`). Such a call
 * performs no I/O, so it is not a query-in-loop on its own (Spec 52 R1).
 *
 * @param node - The database call.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param vendor - The vendor name sets derived for the run (eager methods among them).
 * @returns True for a `.prepare()`/`.bind()` with no eager method chained after it.
 */
export function isStatementConstructionOnly(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): boolean {
  const method = dbCallMethodName(node, adapter, sourceCode);
  return (method === 'prepare' || method === 'bind') && !hasEagerMethodInCallChain(node, adapter, sourceCode, vendor);
}

/**
 * True when a db-call node is SQL-string construction inside a query compiler:
 * an ORM *builder* method (e.g. `aggregate`, `select`, `where` — never an eager
 * I/O method) invoked on an unprovenanced `this` receiver whose result is
 * accumulated into an array via `.push(...)`. knex's query compilers build SQL
 * exactly this way — `sql.push(...this.aggregate(stmt))` inside a
 * column-iteration loop — and the call returns a string fragment, not a query
 * result, so the loop is not an N+1 (Spec 52 R1 extension). Eager methods
 * (`run`/`all`/`exec`/`query`/…) are excluded, so a genuine
 * `results.push(db.query(...))` still fires.
 *
 * @param node - The database call.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param vendor - The vendor name sets derived for the run (eager methods among them).
 * @returns True for a builder method on an unprovenanced `this` whose result is pushed into an array.
 */
export function isSqlStringConstruction(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): boolean {
  const method = dbCallMethodName(node, adapter, sourceCode);
  if (!method || vendor.eagerMethods.has(method)) return false;
  if (!isOrmMethod(method)) return false;

  const call = resolveDbCallNode(node, adapter);
  if (!call) return false;
  const memberExpr = findMemberCallee(call, adapter);
  if (!memberExpr) return false;

  // The receiver must be an unprovenanced `this`/`super` — the query-compiler
  // object itself. `this.db.aggregate(...)` (receiver `this.db`) would be a real
  // ORM query on a provenanced `db`, not a compiler fragment.
  const objectText = memberObjectText(memberExpr, adapter, sourceCode);
  if (objectText !== 'this' && objectText !== 'super') return false;

  return isConsumedByArrayPush(call, adapter, sourceCode);
}

/** The object text of a member_expression (`this.aggregate` → `this`). */
function memberObjectText(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  const object = adapter.getChildren(node).find((c) => {
    const t = adapter.getNodeType(c);
    return t !== 'property_identifier' && t !== 'field_identifier' && t !== '.';
  });
  return object ? adapter.getNodeText(object, sourceCode) : null;
}

/**
 * True when a call's result is consumed by an array `.push(...)` — the call is
 * an argument (possibly spread) of a `push` invocation. The accumulation
 * signature (`sql.push(...this.aggregate(stmt))`) marks the value as a string
 * fragment being collected, not a query result being read.
 */
function isConsumedByArrayPush(
  call: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let cur = adapter.getParent(call);
  if (cur && adapter.getNodeType(cur) === 'spread_element') {
    cur = adapter.getParent(cur);
  }
  if (!cur || adapter.getNodeType(cur) !== 'arguments') return false;
  const pushCall = adapter.getParent(cur);
  if (!pushCall || adapter.getNodeType(pushCall) !== 'call_expression') return false;
  const pushMember = findMemberCallee(pushCall, adapter);
  return !!pushMember && memberPropertyName(pushMember, adapter, sourceCode) === 'push';
}

/** True when a call's arguments contain a spread_element (…binds). */
function hasSpreadArgument(call: ASTNode, adapter: LanguageAdapter): boolean {
  const args = adapter.getChildren(call).find(
    c => adapter.getNodeType(c) === 'arguments',
  );
  if (!args) return false;
  return adapter.getChildren(args).some(
    c => adapter.getNodeType(c) === 'spread_element',
  );
}

/** Count a call's arguments. */
function countArgs(call: ASTNode, adapter: LanguageAdapter): number {
  return adapter.callArguments(call).length;
}

/** True when a prepare() call is directly followed by a `.bind()` invocation. */
function isDirectBindChain(
  prepareCall: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const memberExpr = adapter.getParent(prepareCall);
  if (!memberExpr || adapter.getNodeType(memberExpr) !== 'member_expression') return false;
  if (!hasProperty(memberExpr, 'bind', adapter, sourceCode)) return false;
  const bindCall = adapter.getParent(memberExpr);
  return !!bindCall && adapter.getNodeType(bindCall) === 'call_expression';
}

/**
 * Detect that a node sits inside a Durable Object .exec() call —
 * Cloudflare's internal SQLite interface for Durable Objects.
 *
 * `storage.sql.exec(query, ...bindings)` accepts *spread* bind parameters
 * after the query string.  A call WITH spread binds is fully parameterized
 * and safe.  A call WITHOUT spread binds has no runtime parameters, so
 * template interpolation is query-composition-time.
 *
 * Entry points: same as isInPrepareBindChain — a template_string inside
 * the arguments, or the call_expression itself.
 */
function isInExecChain(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const execCall = findCallFromEntry(node, adapter);
  if (!execCall) return false;

  const callee = findMemberCallee(execCall, adapter);
  if (!callee || !hasProperty(callee, 'exec', adapter, sourceCode)) return false;

  // `sql.exec(template, ...binds)` — spread element means parameterized.
  // Without it, there are no runtime binds: template interpolation is
  // query-composition-time and readQuerySqlEvidence decides if it's dynamic.
  return hasSpreadArgument(execCall, adapter);
}

/**
 * Detect eager-execution methods called with bind parameters as a second
 * argument — D1's `.all()`/`.first()`/`.run()`, better-sqlite3's `.get()` /
 * `.iterate()`, node:sqlite's `.get()` / `.all()`, plus the parameterized
 * `.query()`/`.execute()` form shared by node-postgres/mysql2 and the tool's
 * own `IndexHandle`.
 *
 * `db.run(query, ...params)` is shorthand for
 * `db.prepare(query).bind(...params).run()`.  If there's a second argument
 * (the bind params), the call is fully parameterized and safe — the `${}`
 * interpolations in the SQL are structural (placeholder fragments, identifiers,
 * fixed value-lists), never bound values.
 *
 * `IndexHandle.query(sql, params)` (the tool's own parameterized index-query
 * abstraction, `src/types.ts`) is this exact contract: the interpolations carry
 * `?`-placeholder clauses (`${fp.clause}`, `${inList(types)}`) and `params`
 * binds the values out-of-band. A single-arg `.query(\`…${input}\`)` — the raw
 * injection shape — stays flagged because it carries no bind argument.
 *
 * Item B (reissued): the method set is no longer a hand-kept `D1_CONVENIENCE`
 * list — it is the cross-driver eager-execution surface (`vendor.eagerExecutionMethods`),
 * the union of whichever driver surfaces resolved in the analyzed tree. A tree
 * with only better-sqlite3 gets better-sqlite3's methods and nothing else.
 */
/**
 * True when every `${…}` interpolation in the eager-execution call's SQL
 * argument is provably structural — a placeholder list (`.map(() => '?').join`),
 * a literal clause fragment, or a safe identifier — and NOT a bound runtime
 * value. Argument count alone does not establish this: `db.run(\`…\${name}\`,
 * [name])` carries two arguments yet interpolates a value, so the site stays
 * flagged. Reuses {@link isSafeDynamicPart}, the same classifier the non-eager
 * path applies, so "structural vs value-bearing" has one definition.
 */
function allInterpolationsStructural(
  node: ASTNode,
  scan: DataAccessScanContext,
): boolean {
  const { adapter, sourceCode } = scan;
  if (!adapter.getDynamicParts) return false;
  const parts = adapter.getDynamicParts(node, sourceCode);
  return parts.every((part) => isSafeDynamicPart(part, scan.ast, scan));
}

function isEagerExecutionCall(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  eagerExecutionMethods: ReadonlySet<string> | null,
  scan: DataAccessScanContext,
): boolean {
  const call = findCallFromEntry(node, adapter);
  if (!call) return false;

  const callee = findMemberCallee(call, adapter);
  const method = callee ? memberPropertyName(callee, adapter, sourceCode) : null;
  if (!method || !eagerExecutionMethods || !eagerExecutionMethods.has(method)) return false;

  // Bind params as a second argument AND every interpolation structural → fully
  // parameterized. Argument count is not evidence of parameterization: a value
  // interpolation (`${name}`) stays flagged even with a bind-params argument.
  return countArgs(call, adapter) >= 2 && allInterpolationsStructural(node, scan);
}

/**
 * Detect simple-function-call DB wrappers with bind parameters.
 *
 * dbWrapperNames (d1Query, d1Exec) are function wrappers that accept
 * (sqlTemplate, bindParams) — the same pattern as .prepare().bind() but
 * expressed as a direct function call rather than a method chain.
 *
 * `d1Query(\`SELECT ... WHERE x = ?\`, [value])` — bind params as second arg
 * means the call is fully parameterized, even though the template literal
 * text contains `${}` interpolation for table/column names.
 *
 * Entry point: a template_string inside the wrapper's arguments.
 */
function isWrapperFunctionWithBindParams(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  wrapperNames: string[],
  scan: DataAccessScanContext,
): boolean {
  if (wrapperNames.length === 0) return false;
  if (adapter.getNodeType(node) !== 'template_string') return false;

  // Walk up from template_string → arguments → call_expression
  const args = adapter.getParent(node);
  if (!args || adapter.getNodeType(args) !== 'arguments') return false;
  const call = adapter.getParent(args);
  if (!call || adapter.getNodeType(call) !== 'call_expression') return false;

  // Check if the callee is a simple identifier (not member expression)
  // matching one of the wrapper names.  Use the shared callee extractor so an
  // `await fn<T>(...)` call — whose callee is an `await_expression` wrapping the
  // identifier, plus a `type_arguments` child — resolves the same way the
  // provenance detector does.  A naive `children.find(identifier)` misses it.
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee || adapter.getNodeType(callee) !== 'identifier') return false;
  const calleeName = adapter.getNodeText(callee, sourceCode);
  if (!wrapperNames.includes(calleeName)) return false;

  // Check for a second argument — the bind params — AND every interpolation
  // structural. A single-arg call (d1Query(sql) without params) has no runtime
  // parameterization, and a two-arg call whose template interpolates a value is
  // raw assembly, not parameterized (same discriminant as eager-execution).
  return adapter.callArguments(call).length >= 2 && allInterpolationsStructural(node, scan);
}

/**
 * Check the two-statement prepare→bind pattern: db.prepare() is assigned to
 * a variable whose value is later .bind()'ed in the same function scope.
 *
 *   const stmt = db.prepare(sql);
 *   const result = stmt.bind(x).all();
 *
 * The direct-chain check (isInPrepareBindChain Step 3) only catches the
 * single-expression form `db.prepare(sql).bind(x).all()`.  This method
 * catches the common idiom where the prepared statement is stored in a local
 * before being bound.
 *
 * @param prepareCall the `db.prepare(...)` call-expression node
 * @param adapter the language adapter used to read the parent assignment
 * @param sourceCode the file source text for reading node text
 * @returns true when the prepare result is stored then `.bind()`ed in scope
 */
export function isPrepareAssignedToVariable(
  prepareCall: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  // The parent of the prepare call_expression reveals how the result is used.
  const parent = adapter.getParent(prepareCall);
  if (!parent) return false;

  const parentType = adapter.getNodeType(parent);
  let varName: string | null = null;

  if (parentType === 'variable_declarator') {
    // const stmt = db.prepare(sql)
    const children = adapter.getChildren(parent);
    const nameChild = children.find(
      c => adapter.getNodeType(c) === 'identifier',
    );
    if (nameChild) {
      varName = adapter.getNodeText(nameChild, sourceCode);
    }
  } else if (parentType === 'assignment_expression') {
    // stmt = db.prepare(sql)
    const children = adapter.getChildren(parent);
    const left = children.find(
      c =>
        adapter.getNodeType(c) === 'identifier' ||
        adapter.getNodeType(c) === 'member_expression',
    );
    if (left) {
      varName = adapter.getNodeText(left, sourceCode);
    }
  }

  if (!varName) return false;

  // Scan the enclosing function scope for a `<varName>.bind(…)` member call.
  // Walk the subtree structurally: a `.bind(` inside a comment or string is text,
  // not a member expression, so it is not seen (the old regex over the function
  // text matched `// stmt.bind(x)` comments).
  const fnNode = findEnclosingFunctionNode(prepareCall, adapter);
  if (!fnNode) return false;

  const stack: ASTNode[] = [fnNode];
  while (stack.length) {
    const n = stack.pop();
    if (n === undefined) break;
    const t = adapter.getNodeType(n);
    if (t === 'member_expression' || t === 'selector_expression') {
      if (extractMemberExpressionProperty(n, adapter, sourceCode) === 'bind') {
        const receiver = memberObjectNode(n, adapter);
        if (receiver && adapter.getNodeType(receiver) === 'identifier'
            && adapter.getNodeText(receiver, sourceCode) === varName) {
          return true;
        }
      }
    }
    for (const c of adapter.getChildren(n) ?? []) stack.push(c);
  }
  return false;
}

/**
 * Walk up the AST to find the enclosing function node (function_declaration,
 * arrow_function, or method_definition).  Returns null if we reach the
 * program root.
 */
function findEnclosingFunctionNode(
  node: ASTNode,
  adapter: LanguageAdapter,
): ASTNode | null {
  let current: ASTNode | null = node;
  while (current) {
    const type = adapter.getNodeType(current);
    if (
      type === 'function_declaration' ||
      type === 'function_expression' ||
      type === 'arrow_function' ||
      type === 'method_definition'
    ) {
      return current;
    }
    current = adapter.getParent(current);
  }
  return null;
}

/**
 * JS built-in static `.from(...)` calls — array/buffer construction, NOT a SQL
 * FROM clause.  `Array.from(x)`, `Buffer.from(x)`, `Uint8Array.from(x)`, and
 * any `*Array.from(x)` are matched; without scrubbing these, `Array.from(
 * accessibleOrgIds)` is read as `.from(accessibleOrgIds)` and its argument is
 * extracted as a table, fabricating `unfiltered-query` findings.
 */
const JS_FROM_CALL = /\b(?:Buffer|String|[A-Za-z0-9_]*Array)\s*\.\s*from\s*\(/gi;

/**
 * Drizzle's `sql.join(fragments, separator)` joins SQL fragments, not tables.
 * Without scrubbing it, the ORM `join\s*\(` pattern reads its first argument
 * (`conditions`) as a table, fabricating `Query on conditions has no filter`.
 */
const SQL_FRAGMENT_JOIN = /\bsql\s*\.\s*join\s*\(/gi;

/** Blank out JS `.from(...)` construction and Drizzle `sql.join(...)` fragment
 *  joins so the table/ORM patterns below cannot read their arguments as tables. */
function scrubNonTableCalls(text: string): string {
  return text
    .replace(JS_FROM_CALL, (m) => ' '.repeat(m.length))
    .replace(SQL_FRAGMENT_JOIN, (m) => ' '.repeat(m.length));
}

/**
 * Whether call text uses a common ORM or query-builder method
 * (`.find(`, `.select(`, `.where(`, `.join(`, …).
 *
 * @param text - The call's source text.
 * @returns True when one of the method patterns appears.
 */
export function isOrmPattern(text: string): boolean {
  // Common ORM method patterns
  const ormPatterns = [
    /\.find\s*\(/,
    /\.findOne\s*\(/,
    /\.findMany\s*\(/,
    /\.findFirst\s*\(/,
    /\.findUnique\s*\(/,
    /\.select\s*\(/,
    /\.insert\s*\(/,
    /\.update\s*\(/,
    /\.updateOne\s*\(/,
    /\.updateMany\s*\(/,
    /\.delete\s*\(/,
    /\.deleteOne\s*\(/,
    /\.deleteMany\s*\(/,
    /\.from\s*\(/,
    /\.where\s*\(/,
    /\.join\s*\(/,
    /\.leftJoin\s*\(/,
    /\.rightJoin\s*\(/,
    /\.innerJoin\s*\(/,
    /\.create\s*\(/,
    /\.createMany\s*\(/,
    /\.aggregate\s*\(/,
    /\.count\s*\(/,
    /\.distinct\s*\(/,
    // Kysely builder verbs (camelCase SQL — not matched by the SQL-keyword path).
    /\.selectFrom\s*\(/,
    /\.selectAll\s*\(/,
    /\.insertInto\s*\(/,
    /\.updateTable\s*\(/,
    /\.deleteFrom\s*\(/,
    /\.executeTakeFirst\s*\(/,
    /\.executeTakeFirstOrThrow\s*\(/,
    /\.onConflict\s*\(/,
    /\.returning\s*\(/
  ];

  return ormPatterns.some(pattern => pattern.test(scrubNonTableCalls(text)));
}

/** Add capture-group 1 of every match of `patterns` to `tables`. */
function collectPatternTables(
  text: string,
  patterns: RegExp[] | undefined,
  tables: Set<string>,
): void {
  patterns?.forEach(pattern => {
    const matches = text.matchAll(pattern);
    for (const match of matches) {
      if (match[1]) tables.add(match[1]);
    }
  });
}

/** The immediate object (receiver) child of a member/selector expression —
 *  the child that is neither `.` nor the property identifier. */
function memberObjectNode(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  const children = adapter.getChildren(node);
  return children.find((c) => {
    const ct = adapter.getNodeType(c);
    return ct !== '.' && ct !== 'property_identifier' && ct !== 'field_identifier';
  }) ?? null;
}

/** The unquoted body of a string/template literal node, or null. */
function stringLiteralValue(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  const t = adapter.getNodeType(node);
  if (t === 'template_string') {
    const children = adapter.getChildren(node) ?? [];
    if (children.some((c) => adapter.getNodeType(c) === 'template_substitution')) return null;
  }
  if (t === 'string' || t === 'template_string' ||
      t === 'interpreted_string_literal' || t === 'raw_string_literal') {
    const raw = adapter.getNodeText(node, sourceCode);
    if (raw == null) return null;
    return stripSqlQuotes(raw, { raw: t === 'raw_string_literal' });
  }
  return null;
}

/** The table name an ORM table-taking verb's first argument carries: a bare
 *  identifier's name or an unquoted string literal. Null for anything else (a
 *  dynamic expression, a template with substitutions, a number, …). */
function ormTableNameFromArgument(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  if (adapter.getNodeType(node) === 'identifier') {
    const text = adapter.getNodeText(node, sourceCode);
    return text ? text : null;
  }
  const literal = stringLiteralValue(node, adapter, sourceCode);
  return literal && literal.length > 0 ? literal : null;
}

/**
 * Walk the callee chain of an ORM candidate, reading table references from the
 * *structure* (member names + argument nodes) rather than the source text. A
 * `.from(…)` / verb / `db.<table>.<method>()` shape inside a string argument is
 * not a chain member, so it is never read as a table.
 *
 * Three shapes are read:
 *   - `.from(table)` / `.from('table')` (except JS `Array.from`/`Buffer.from`/
 *     `String.from`/`*Array.from` construction),
 *   - a Kysely/join verb carrying the table as its first argument (the table and
 *     join verbs are `vendor.ormTableVerbs`/`vendor.ormJoinVerbs` — derived
 *     per-run from the tree's Kysely declaration, item B reissued),
 *   - Drizzle's `db.<table>.<method>()` table-access idiom.
 */
function collectOrmTableReferences(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  tables: Set<string>,
  vendor: DerivedVendorSets,
): void {
  const t = adapter.getNodeType(node);

  if (t === 'call_expression') {
    const callee = getCallExpressionCallee(node, adapter);
    if (callee) {
      const calleeType = adapter.getNodeType(callee);
      if (calleeType === 'member_expression' || calleeType === 'selector_expression') {
        const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
        const receiverNode = memberObjectNode(callee, adapter);
        const receiverName = receiverNode && adapter.getNodeType(receiverNode) === 'identifier'
          ? adapter.getNodeText(receiverNode, sourceCode)
          : null;
        const firstArg = adapter.callArguments(node)[0] ?? null;

        if (method && firstArg) {
          const isFrom = method === 'from'
            && !(receiverName && (receiverName === 'Buffer' || receiverName === 'String'
              || receiverName.endsWith('Array')));
          const isVerb = vendor.ormTableVerbs.has(method);
          const isJoin = vendor.ormJoinVerbs.has(method) && receiverName !== 'sql';
          if (isFrom || isVerb || isJoin) {
            const name = ormTableNameFromArgument(firstArg, adapter, sourceCode);
            if (name) tables.add(name);
          }
        }
      }
      collectOrmTableReferences(callee, adapter, sourceCode, tables, vendor);
    }
  } else if (t === 'member_expression' || t === 'selector_expression') {
    // db.<table>.<method>() — Drizzle's table-access idiom. The receiver is the
    // member `db.<table>`, whose property names the table; the root must be the
    // bare `db` identifier (not `appDb`/`foo`), mirroring the old `db\.…` regex.
    const object = memberObjectNode(node, adapter);
    if (object && (adapter.getNodeType(object) === 'member_expression'
        || adapter.getNodeType(object) === 'selector_expression')) {
      const innerProp = extractMemberExpressionProperty(object, adapter, sourceCode);
      const innerObject = memberObjectNode(object, adapter);
      if (innerProp && innerObject && adapter.getNodeType(innerObject) === 'identifier'
          && adapter.getNodeText(innerObject, sourceCode) === 'db') {
        tables.add(innerProp);
      }
    }
    if (object) collectOrmTableReferences(object, adapter, sourceCode, tables, vendor);
  } else if (t === 'subscript_expression') {
    const object = memberObjectNode(node, adapter);
    if (object) collectOrmTableReferences(object, adapter, sourceCode, tables, vendor);
  }
}

/**
 * Extract the set of table names referenced by the ORM chain shapes — read
 * structurally from the callee chain ({@link collectOrmTableReferences}) plus
 * the user-configured `orm` table patterns. This is the host-language shape
 * detector only; SQL relations are derived structurally by sqlAst's
 * `extractTableNames`, not here (Spec 70 R2 site #1). The default `orm` patterns
 * carry only the non-structural `table: 'users'` / `table = "users"` shape; the
 * `.from(x)` / join / Kysely-verb shapes that used to live there as regexes are
 * now read structurally, so a `.from(…)` inside a string argument is not a table.
 * @param node The ORM/query-builder candidate node.
 * @param adapter The language adapter (drives node traversal).
 * @param sourceCode The file source text.
 * @param config The data-access analyzer config holding table patterns.
 * @param vendor The per-run derived vendor method sets (item B reissued).
 * @returns The set of table names referenced by ORM shapes.
 */
export function extractOrmTables(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  config: DataAccessAnalyzerConfig,
  vendor: DerivedVendorSets,
): string[] {
  const tables = new Set<string>();
  collectOrmTableReferences(node, adapter, sourceCode, tables, vendor);

  // User-configured `orm` patterns are arbitrary text shapes with no node to
  // read (e.g. `table: 'users'`), so they still run over the source text.
  const nodeText = stripComments(adapter.getNodeText(node, sourceCode));
  const scrubbed = scrubNonTableCalls(nodeText);
  collectPatternTables(scrubbed, config.tablePatterns?.orm, tables);

  return Array.from(tables);
}

/**
 * True when the query is already parameterized by one of the four chain
 * shapes (.prepare().bind(), .exec() spread, D1 convenience call, or a DB
 * wrapper function with bind params).  All four short-circuit readQuerySqlEvidence
 * to a "safe" result.
 */
function isParameterizedByChain(
  node: ASTNode,
  scan: DataAccessScanContext,
  wrapperNames: string[],
): boolean {
  const { adapter, sourceCode, vendor } = scan;
  if (isInPrepareBindChain(node, adapter, sourceCode)) return true;
  if (isInExecChain(node, adapter, sourceCode)) return true;
  if (isEagerExecutionCall(node, adapter, sourceCode, vendor.eagerExecutionMethods, scan)) return true;
  if (isWrapperFunctionWithBindParams(node, adapter, sourceCode, wrapperNames, scan)) return true;
  return false;
}

/**
 * The effective set of DB-wrapper names the FP guards recognize as
 * parameterized.  This is the union of the static `config.dbWrapperNames`
 * (d1Query, d1Exec) and the names the provenance detector *learned* at
 * file-scan time (`reason: 'wrapper'` — e.g. a bare `d1(sql, params)` D1 REST
 * helper).  Keeping the two in sync is what prevents a wrapper the detector
 * already treats as DB-bound from being re-flagged as raw interpolation by
 * `readQuerySqlEvidence`.
 */
function effectiveWrapperNames(scan: DataAccessScanContext): string[] {
  const staticNames = scan.config.dbWrapperNames ?? [];
  const learned = scan.provenanceContext
    ? [...scan.provenanceContext.dbProvenanced.values()]
        .filter(ev => ev.reason === 'wrapper')
        .map(ev => ev.identifier)
    : [];
  return [...new Set([...staticNames, ...learned])];
}

/**
 * True when a single dynamic interpolation part is provably safe — via a
 * config-driven sanitizer allowlist, the adapter's cross-function safety
 * analysis, or a static-constant resolution for bare identifiers.  Otherwise
 * the part counts as unresolved (a candidate injection).
 *
 * @param part the dynamic interpolation part to classify
 * @param ast the file's parsed AST
 * @param scan the data-access scan context (adapter, source, config)
 * @returns true when the part is provably safe, false when unresolved
 */
export function isSafeDynamicPart(
  part: DynamicPart,
  ast: AST,
  scan: DataAccessScanContext,
): boolean {
  const { adapter, sourceCode, config } = scan;
  // Config-driven sanitizer allowlist (escapeSql(x), …) applies to
  // non-identifier expressions — an interpolation wrapped in a known
  // sanitizer isn't raw (same pattern as dbWrapperNames for provenance).
  // The sanitizer name is read from the part's call node, not from a text
  // prefix: `mySanitizer  (x)` (two spaces) still names `mySanitizer`, but
  // `startsWith(name + '(')` would not see it through the extra space.
  if (!part.isIdentifier) {
    const callee = part.node && adapter.getNodeType(part.node) === 'call_expression'
      ? getCallExpressionCallee(part.node, adapter)
      : null;
    const calleeName = callee && adapter.getNodeType(callee) === 'identifier'
      ? adapter.getNodeText(callee, sourceCode)
      : null;
    const sanitized = calleeName != null && (config.sanitizerNames ?? []).includes(calleeName);
    if (sanitized) return true;
  }

  // Prefer the adapter's cross-function safety analysis when available.  It
  // supersedes (and, for identifiers, subsumes) the static-constant check:
  // it clears quote-escape sanitizers, safe ternaries, static-array
  // `.map().join()` chains, safe local helper calls, and guard-validated /
  // call-site-provenanced parameters — without weakening raw-input detection.
  if (part.node && adapter.isSafeInterpolation) {
    if (adapter.isSafeInterpolation(part.node, ast, sourceCode)) return true;
    return false;
  }

  // Fallback for adapters without isSafeInterpolation: resolve identifiers
  // to compile-time constants only.
  if (part.isIdentifier) {
    const resolved = part.node && adapter.resolveLocalConstant
      ? adapter.resolveLocalConstant(part.node, ast, sourceCode)
      : null;
    if (resolved && resolved.isStatic) return true;
    return false;
  }

  // A non-identifier expression with no safety analysis available — can't
  // prove it safe, so treat it as unresolved.
  return false;
}

/**
 * The tagged-template call node when `node` is (or wraps) a drizzle `sql`/`db`
 * tagged template; null otherwise. Handles both candidate shapes: a bare
 * `sql\`…\`` (the candidate node IS the tag) and `db.execute(sql\`…\`)` (the
 * tag is the enclosing call's argument).
 */
function findTaggedTemplateCall(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  tagNames: readonly string[],
): ASTNode | null {
  if (isTaggedTemplateSqlCall(node, adapter, sourceCode, tagNames)) return node;
  const args = adapter.getChildren(node).find((c) => adapter.getNodeType(c) === 'arguments');
  if (!args) return null;
  for (const arg of adapter.getChildren(args)) {
    const t = adapter.getNodeType(arg);
    if (t === '(' || t === ')' || t === ',') continue;
    if (isTaggedTemplateSqlCall(arg, adapter, sourceCode, tagNames)) return arg;
  }
  return null;
}

/**
 * True when `node` is (or wraps) a drizzle `sql`/`db` tagged template whose
 * `${…}` interpolations are all bare identifiers — the parameterized-by-
 * construction form. Drizzle's `sql` tag turns a clean `${id}` into a `?`
 * placeholder, so a bare-identifier interpolation is not an injection vector.
 *
 * A non-identifier interpolation — string concatenation (`${'%' + x + '%'}`), a
 * call (`${fn(x)}`), a member access (`${session.id}`) — is raw assembly, NOT a
 * bound parameter, so it is deliberately excluded and falls through to the
 * dynamic-string construction path (§69 Fix 2).
 */
function isParameterizedTaggedTemplate(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  tagNames: readonly string[],
): boolean {
  const tagCall = findTaggedTemplateCall(node, adapter, sourceCode, tagNames);
  if (!tagCall) return false;
  const template = adapter.getChildren(tagCall).find((c) => isTemplateLiteral(c, adapter));
  if (!template) return false;
  for (const child of adapter.getChildren(template)) {
    if (adapter.getNodeType(child) !== 'template_substitution') continue;
    const inner = adapter.getChildren(child).find(
      (c) => adapter.getNodeType(c) !== 'template_substitution',
    );
    if (!inner || adapter.getNodeType(inner) !== 'identifier') return false;
  }
  return true;
}

/** The static security verdict on one query. */
/**
 * The union of sibling-file names every unresolved part is safe given, or
 * `[]` when some part is unsafe regardless (or the adapter cannot say).
 *
 * @param unresolved The dynamic parts not proven safe within the file.
 * @param ast The file's parsed AST.
 * @param scan The data-access scan context (adapter, source).
 * @returns The names to check against the package's constants, sorted.
 */
function siblingConstantsClearing(
  unresolved: readonly DynamicPart[],
  ast: AST,
  scan: DataAccessScanContext,
): readonly string[] {
  const { adapter, sourceCode } = scan;
  if (!adapter.siblingConstantDependencies) return [];
  const names = new Set<string>();
  for (const part of unresolved) {
    const deps = part.node ? adapter.siblingConstantDependencies(part.node, ast, sourceCode) : null;
    if (!deps) return [];
    for (const d of deps) names.add(d);
  }
  return [...names].sort();
}

/**
 * Read how a database call's SQL is built: whether a chain, a binding wrapper
 * or a tagged template binds its values, and otherwise which value parts of
 * SQL text built from values nothing in the file proves safe. The verdict is
 * src/core/querySecurity.ts's.
 *
 * @param node - The database call or SQL template.
 * @param text - The node's source text.
 * @param ast - The file's syntax tree.
 * @param scan - The file's data-access scan context.
 * @param sentSql - The SQL the call sends when it names a variable holding it
 *   (Go: `query := fmt.Sprintf(…)` then `db.Query(query)`), else null.
 * @returns The evidence; empty parts when nothing is built from values.
 */
export function readQuerySqlEvidence(
  node: ASTNode,
  text: string,
  ast: AST,
  scan: DataAccessScanContext,
  sentSql: string | null = null,
): QuerySqlEvidence {
  const { adapter, sourceCode, config } = scan;

  // Parameterized chains (.prepare().bind(), .exec() spread, eager-execution
  // method, DB wrappers) and explicit parameterization bind every value.
  if (isParameterizedByChain(node, scan, effectiveWrapperNames(scan))) {
    return { ...NO_SQL_EVIDENCE, boundByChain: true };
  }
  // A drizzle `sql`/`db` tagged template parameterizes bare `${id}` interpolations
  // into `?` placeholders by construction — the "right reason" a clean tagged
  // template is quiet (§69 Fix 2), not the broken recursion that used to hide it.
  if (isParameterizedTaggedTemplate(node, adapter, sourceCode, config.sqlTagNames ?? SQL_TAG_NAMES)) {
    return { ...NO_SQL_EVIDENCE, parameterizingTag: true };
  }
  // There is deliberately NO whole-text substring test for "parameterized"
  // markers (`prepared`, `$1`, `:param`, …) ahead of the per-interpolation
  // classifier below. A presence test on the query *text* can never establish
  // that a particular `${…}` interpolation is safe — only isSafeDynamicPart can.
  // Any such short-circuit is a false-negative generator: a column named
  // `prepared_at`, a `$100` literal, or a `':param'` string would clear a
  // value-bearing `${id}` before isSafeDynamicPart ever ran. The
  // `parameterizedQueries` config key was removed with it (no other consumer).

  // No dynamic-string capability: no parts can be read.
  if (!adapter.isDynamicStringConstruction || !adapter.getDynamicParts) return NO_SQL_EVIDENCE;
  // Only a dynamically-constructed string carrying SQL keywords has value parts in SQL.
  if (!adapter.isDynamicStringConstruction(node) || !(containsSQLKeywords(text) || (sentSql !== null && containsSQLKeywords(sentSql)))) {
    return NO_SQL_EVIDENCE;
  }

  const unresolved = adapter.getDynamicParts(node, sourceCode)
    .filter(part => !isSafeDynamicPart(part, ast, scan));
  if (unresolved.length === 0) return NO_SQL_EVIDENCE;

  // Manual quote-escaping (`.replace(/'/g, "''")`) is defended, not raw.
  return {
    boundByChain: false,
    parameterizingTag: false,
    unprovenParts: unresolved.map((part) => ({
      text: part.text,
      escaped: !!part.node && !!adapter.isEscapedInterpolation && adapter.isEscapedInterpolation(part.node, ast, sourceCode),
    })),
    siblingConstants: siblingConstantsClearing(unresolved, ast, scan),
  };
}

/** Evidence for a call whose SQL is not built from values. */
const NO_SQL_EVIDENCE: QuerySqlEvidence = { boundByChain: false, parameterizingTag: false, unprovenParts: [], siblingConstants: [] };

function extractCallExpressionMethod(
  callExpr: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  // Walk the AST to the callee and read the method name as a node. The name is
  // `property_identifier` on a `member_expression` (or `field_identifier` on a Go
  // `selector_expression`); a bare `identifier` callee is a named function call.
  // There is no shape where scanning the call text for `name(` is the right
  // answer — an unrecognised callee shape is "no method name" (null), never a
  // guessed name. `getCallExpressionCallee` recurses through `await_expression`
  // and stops before `arguments`, so a keyword inside a template-literal argument
  // is never read as the name.
  const callee = getCallExpressionCallee(callExpr, adapter);
  if (!callee) return null;
  const calleeType = adapter.getNodeType(callee);
  if (calleeType === 'member_expression') {
    const prop = adapter.getChildren(callee).find(
      c => adapter.getNodeType(c) === 'property_identifier',
    );
    return prop ? adapter.getNodeText(prop, sourceCode) : null;
  }
  if (calleeType === 'selector_expression') {
    const field = adapter.getChildren(callee).find(
      c => adapter.getNodeType(c) === 'field_identifier',
    );
    return field ? adapter.getNodeText(field, sourceCode) : null;
  }
  if (calleeType === 'identifier') {
    return adapter.getNodeText(callee, sourceCode);
  }
  if (calleeType === 'call_expression') {
    return extractCallExpressionMethod(callee, adapter, sourceCode);
  }
  return null;
}

/**
 * The method a database call invokes: for a template literal passed
 * directly to a call, that call's method; for a call, its callee's method.
 *
 * @param node - The call expression or template literal.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns The method name, or null for any other node shape.
 */
export function extractMethodName(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  const nodeType = adapter.getNodeType(node);

  // For template literals inside a DB-provenanced call, extract the method
  // name from the enclosing call expression instead of the template body.
  if (nodeType === 'template_string') {
    const parent = adapter.getParent(node);
    if (parent && adapter.getNodeType(parent) === 'arguments') {
      const callExpr = adapter.getParent(parent);
      if (callExpr && adapter.getNodeType(callExpr) === 'call_expression') {
        return extractCallExpressionMethod(callExpr, adapter, sourceCode);
      }
    }
    return null;
  }

  if (nodeType === 'call_expression') {
    return extractCallExpressionMethod(node, adapter, sourceCode);
  }

  // Any other node shape has no callee to walk to: there is no method name. The
  // site abstains (null) rather than scanning the node's text for a `name(` that
  // would turn "I don't recognise this shape" into a confident wrong name.
  return null;
}

// ── R4.1: Loop-query detection ──────────────────────────────────────

/**
 * LLM provider / SDK namespaces. A callee whose text carries one of these is
 * an unambiguous LLM/agent invocation (e.g. `gatewayDeepseekModel`,
 * `anthropic.messages.create`, `openai.chat`).
 */
const LLM_PROVIDER_RE =
  /(?:anthropic|openai|deepseek|claude|gpt|gemini|cohere|mistral|bedrock|vertex|ollama|llm|gateway)/i;

/**
 * LLM action verbs — AI SDK methods and the wrapper names that survive the
 * provider-token check (e.g. `aiEmbed`, `chatCompletion`, `thesisEngine`).
 * Deliberately narrower than `generate`/`extract` (those collide with ordinary
 * helpers like `insertSingleGeneratedBuild`); the provider namespace and the
 * model-client argument signal cover the rest.
 */
const LLM_ACTION_RE =
  /(?:embed|reembed|completion|chat|prompt|synthesize|thesis|agent|classify|summarize|translate)/i;

/**
 * Identifier names that denote an LLM/model client when they appear as a call
 * argument (e.g. `extractBuildsFromCorpus(db, model, …)`) or as the object of a
 * member callee (e.g. `model.chat(…)`). Deliberately excludes `client`/`ai`
 * (ambiguous — a DB client is also a `client`) so we never suppress a real N+1
 * on a generic variable name.
 */
const LLM_CLIENT_ARG_NAMES = new Set([
  'model', 'llm', 'embedder', 'gateway',
  'anthropic', 'openai', 'deepseek', 'claude', 'gpt', 'gemini', 'cohere', 'mistral', 'bedrock',
]);

/**
 * Message-lifecycle methods a queue consumer invokes per message (`msg.ack()`,
 * `msg.retry()`, `msg.nack()`, …). A loop whose body acknowledges or retries the
 * item it iterates over is a queue-consumer message loop: each message is an
 * independent job that must be acked/nacked/retried in isolation, so a
 * per-iteration query is the contract, not a batchable N+1. Batching or joining
 * would regress the retry semantics. `ack`/`nack`/`acknowledge`/`deleteMessage`
 * are unambiguous queue vocabulary; `retry` is queue-contextual (a lone
 * `.retry()` inside a collection loop is overwhelmingly a per-item queue retry).
 */
const MESSAGE_LIFECYCLE_METHODS = new Set(['ack', 'nack', 'acknowledge', 'deleteMessage', 'retry']);

/**
 * R4.1 (Spec 46): True when the loop's subtree contains an LLM/agent invocation.
 * Used as the discriminator between a batchable N+1 (no LLM call — the queries
 * should be batched/joined) and an intentional sequential pipeline (an LLM call
 * — the per-item DB calls are persistence steps behind rate limits and
 * crash-recovery). Walking the whole loop subtree (header + body) is safe: a
 * loop header rarely hosts an LLM call, and a body-level one is exactly the
 * signal we want.
 *
 * @param loopNode - The loop.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns True when an LLM or agent call appears anywhere in it.
 */
export function loopBodyContainsLlmCall(
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let found = false;
  walkSubtree(loopNode, adapter, (node) => {
    if (found || adapter.getNodeType(node) !== 'call_expression') return;
    if (isLlmCallNode(node, adapter, sourceCode)) found = true;
  });
  return found;
}

/**
 * R4.1 (queue consumer): True when the loop's subtree contains a
 * message-lifecycle call — a member call whose property is a queue lifecycle
 * method (`ack`, `nack`, `acknowledge`, `deleteMessage`, `retry`). The signature
 * of a queue consumer (`for (const msg of batch.messages) { …; msg.ack(); }`)
 * marks per-message independent jobs, not a batchable N+1. Walking the whole loop
 * subtree is safe: the header (`batch.messages`) carries no lifecycle property,
 * and a body-level `msg.ack()`/`msg.retry()` is exactly the signal we want.
 *
 * @param loopNode - The loop.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns True when a queue lifecycle method is called anywhere in it.
 */
export function loopBodyContainsMessageLifecycleCall(
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let found = false;
  walkSubtree(loopNode, adapter, (node) => {
    if (found || adapter.getNodeType(node) !== 'member_expression') return;
    const prop = memberPropertyName(node, adapter, sourceCode);
    if (prop && MESSAGE_LIFECYCLE_METHODS.has(prop)) found = true;
  });
  return found;
}

/**
 * §13.1 (prepare-outside-loop guard): true when the loop's subtree issues a
 * `.prepare(...)` call — i.e. the statement is (re)built on every iteration, not
 * prepared once outside the loop. This is the second half of the
 * transaction-batched discriminator: a loop wrapped in a transaction is only a
 * non-N+1 when it reuses a statement prepared outside; a per-iteration
 * `db.prepare(sql).run(…)` (or `const stmt = db.prepare(…); stmt.run(…)`) still
 * re-prepares every pass and remains a genuine N+1 under a transaction. Walking
 * the whole loop subtree (header + body) is safe: a `.prepare` is only ever in
 * the body, never the header.
 *
 * @param loopNode - The loop.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns True when the loop calls `.prepare(…)`.
 */
export function loopBodyContainsPrepare(
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let found = false;
  walkSubtree(loopNode, adapter, (node) => {
    if (found || adapter.getNodeType(node) !== 'call_expression') return;
    if (dbCallMethodName(node, adapter, sourceCode) === 'prepare') found = true;
  });
  return found;
}

/**
 * §13.1 (hoisted-reuse discriminator, non-transaction shape): true when the
 * in-loop DB call re-runs a statement object prepared *outside* the loop —
 * `const stmt = db.prepare(…); for (…) stmt.run(x)` or `stmt.bind(x).run()`.
 *
 * The signal is the *prepare* — a relation between two located facts — not a
 * property of the call shape. The in-loop eager call's member chain must be
 * rooted at an identifier (`stmt`) that is declared, in an enclosing scope
 * *outside* the loop, with a `.prepare()` initializer. An ORM builder chain
 * (`db.select().from(…).where(…)`, `prisma.user.findUnique({ where: … })`),
 * a direct connection call (`db.exec("…")`), a bare DB-provenanced helper
 * (`resolveHero(db, slug)`), and a Map/Array method that provenance over-matched
 * (`counts.get(x)`, `adjudication.find(x)`) are all rooted at an identifier that
 * is NOT prepare-bound, so none of them reads as a statement re-run and each
 * keeps firing.
 *
 * @param node - The database call in the loop.
 * @param loopNode - The enclosing loop.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param vendor - The vendor name sets derived for the run (eager methods among them).
 * @returns True when the call's chain is rooted at a statement prepared outside the loop.
 */
export function isHoistedStatementReRun(
  node: ASTNode,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): boolean {
  const base = memberChainBaseIdentifier(node, adapter, sourceCode, vendor);
  if (base && identifierBoundToPrepareOutsideLoop(base, loopNode, adapter, sourceCode)) {
    return true;
  }
  return isBarePrepareBoundHelperCall(node, loopNode, adapter, sourceCode);
}

/**
 * §13.1 (hoisted-reuse discriminator, bare-wrapper shape): true when the in-loop
 * DB call is a bare local-helper invocation (`deleteFileEntries(clears, path)`)
 * whose argument is an identifier bound, outside the loop, to a prepare result —
 * `clears = prepareStyleClearStatements(rawDb)`, then the loop body forwards
 * `clears` into a helper that runs `clears.decl.run(path)` on every pass. The
 * helper re-runs pre-prepared statements; the prepare is the signal, located via
 * the *argument's* binding rather than the call's own member chain (a bare
 * identifier callee has none). Member-shape re-runs are handled above; this is
 * the bare-call complement.
 */
function isBarePrepareBoundHelperCall(
  node: ASTNode,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const call = resolveDbCallNode(node, adapter);
  if (!call) return false;
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee || adapter.getNodeType(callee) !== 'identifier') return false;
  const argsNode = adapter.getChildren(call).find(
    (c) => adapter.getNodeType(c) === 'arguments',
  );
  if (!argsNode) return false;
  for (const arg of adapter.getChildren(argsNode)) {
    if (adapter.getNodeType(arg) !== 'identifier') continue;
    if (identifierBoundToPrepareOutsideLoop(adapter.getNodeText(arg, sourceCode), loopNode, adapter, sourceCode)) {
      return true;
    }
  }
  return false;
}

/**
 * The base identifier a member-call chain is rooted at — `stmt` for `stmt.run(x)`
 * and for `stmt.bind(x).run()` (the `.bind()` call's receiver), `db` for
 * `db.select().from(…).where(…)`, `prisma` for `prisma.user.findUnique(…)`.
 * Returns null when the chain is not a member call (a bare `helper(db, …)`) or
 * has no identifier root (an indexed access `x[i]()`).
 */
function memberChainBaseIdentifier(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): string | null {
  const eagerCall = findEagerExecutionCall(node, adapter, sourceCode, vendor);
  if (!eagerCall) return null;
  const memberExpr = findMemberCallee(eagerCall, adapter);
  if (!memberExpr) return null;
  return baseIdentifierOfMemberExpr(memberExpr, adapter, sourceCode);
}

/**
 * Recurse down a member_expression's object side to the base identifier: the
 * object of `a.b.c` is `a.b`, whose object is `a`; the object of `stmt.bind(x)`
 * is the call, whose own member callee is `stmt.bind`, whose object is `stmt`.
 */
function baseIdentifierOfMemberExpr(
  memberExpr: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  const object = adapter.getChildren(memberExpr).find((c) => {
    const t = adapter.getNodeType(c);
    return t !== 'property_identifier' && t !== 'field_identifier' && t !== '.';
  });
  if (!object) return null;
  const type = adapter.getNodeType(object);
  if (type === 'identifier') return adapter.getNodeText(object, sourceCode);
  if (type === 'member_expression') return baseIdentifierOfMemberExpr(object, adapter, sourceCode);
  if (type === 'call_expression') {
    const inner = findMemberCallee(object, adapter);
    return inner ? baseIdentifierOfMemberExpr(inner, adapter, sourceCode) : null;
  }
  return null;
}

/**
 * True when `name` is declared, in the enclosing function (or program), with a
 * `.prepare()` initializer, at a position *outside* the loop. Walking the whole
 * enclosing function is safe for this signal: the caller has already established
 * `preparesInLoop` is false, so the only `.prepare()` sites are outside the loop,
 * and requiring the declarator to sit before the loop excludes any same-named
 * declaration in a sibling scope after it. (A same-named variable in a *nested*
 * function would be a false match; that shadowing shape is not present in the
 * measured corpora and is recorded here rather than silently dropped.)
 */
function identifierBoundToPrepareOutsideLoop(
  name: string,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const scope = findEnclosingFunctionNode(loopNode, adapter) ?? loopNode;
  const loopStart = loopNode.range[0];
  let found = false;
  walkSubtree(scope, adapter, (n) => {
    if (found) return;
    if (n === loopNode) return;
    if (adapter.getNodeType(n) !== 'variable_declarator') return;
    if (n.range[0] >= loopStart) return;
    const { name: declaredName, value } = splitDeclarator(n, adapter, sourceCode);
    if (declaredName !== name) return;
    if (value && subtreeContainsPrepare(value, adapter, sourceCode)) found = true;
  });
  if (found) return true;
  // A parameter typed as a prepared-statement bundle (`stmts: StyleStatements`,
  // `stmt: SqliteStatement`) is prepare-bound by construction — its members are
  // the `.prepare()` results the caller hoisted before the loop. Re-running
  // `stmts.decl.run(x)` is therefore the same hoisted-reuse signal as a local
  // `const stmt = db.prepare(…)` re-run. A handle parameter (`SqliteDatabase`,
  // `IndexHandle`, `any`) does not name a Statement type and keeps firing.
  return scope !== loopNode && parameterBoundToStatementType(name, scope, adapter, sourceCode);
}

/**
 * True when `name` is a parameter of `fnNode` whose type annotation names a
 * prepared-statement type. The type is the signal (mirroring how a local
 * declarator's `.prepare()` initializer is), never the parameter's name: a
 * `*Statement`/`*Statements` annotation means the value is a compiled statement
 * (or a bundle of them), so a loop that re-runs it re-runs pre-prepared SQL.
 *
 * @param name the parameter name to match
 * @param fnNode the function node whose parameters are inspected
 * @param adapter the language adapter used to read parameter nodes
 * @param sourceCode the file source text for reading node text
 * @returns true when the named parameter is annotated with a statement type
 */
export function parameterBoundToStatementType(
  name: string,
  fnNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const params = adapter.getChildren(fnNode).find((c) => adapter.getNodeType(c) === 'formal_parameters');
  if (!params) return false;
  for (const p of adapter.getChildren(params)) {
    const t = adapter.getNodeType(p);
    if (t !== 'required_parameter' && t !== 'optional_parameter') continue;
    // The parameter name is the `identifier` child; the type is the
    // `type_annotation` child's text, read structurally (not by regex over the
    // whole parameter text, which split `x: StatementFactory` into a name/type
    // pair but then matched any `Statement…` prefix).
    const nameNode = adapter.getChildren(p).find((c) => adapter.getNodeType(c) === 'identifier');
    if (!nameNode) continue;
    if (adapter.getNodeText(nameNode, sourceCode) !== name) continue;
    const typeAnn = adapter.getChildren(p).find((c) => adapter.getNodeType(c) === 'type_annotation');
    if (!typeAnn) continue;
    const typeText = adapter.getNodeText(typeAnn, sourceCode)?.trim() ?? '';
    // A statement type *ends* in `Statement`/`Statements` (`SqliteStatement`,
    // `StyleStatements`). `StatementFactory` embeds "Statement" but is a factory,
    // not a statement type, so it does not qualify.
    if (/Statement(s)?$/.test(typeText)) return true;
  }
  return false;
}

/** True when a subtree contains a `.prepare()` call (an initializer that is or
 *  chains into `db.prepare(…)`, e.g. `db.prepare(sql).bind(…)`) or a `prepare*`
 *  factory call (`prepareStyleClearStatements(rawDb)`) — a function whose whole
 *  job is to return pre-prepared statement objects, so its name carries the same
 *  "statement prepared here" signal the `.prepare()` member call does. */
function subtreeContainsPrepare(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let found = false;
  walkSubtree(node, adapter, (n) => {
    if (found || adapter.getNodeType(n) !== 'call_expression') return;
    if (dbCallMethodName(n, adapter, sourceCode) === 'prepare') { found = true; return; }
    const callee = getCallExpressionCallee(n, adapter);
    if (callee && adapter.getNodeType(callee) === 'identifier') {
      const name = adapter.getNodeText(callee, sourceCode);
      if (name && /^prepare/i.test(name)) found = true;
    }
  });
  return found;
}

/**
 * §13.1: True when `node` sits inside a `db.transaction(fn)` callback. Walks the
 * parent chain looking for a `call_expression` whose callee is a
 * `member_expression` with a `transaction` property. The loop is the input (not
 * the DB call) so a transaction that wraps only a single per-iteration call —
 * `for (…) { db.transaction(() => run()) }` — does not read as "batched": there
 * the loop itself is outside the transaction and every iteration commits
 * separately, so it must still fire.
 *
 * @param node - The loop.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns True when an enclosing call is a `….transaction(…)` callback.
 */
export function isInsideDbTransaction(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  let current: ASTNode | null = node;
  while (current) {
    const parent = adapter.getParent(current);
    if (!parent) break;
    if (adapter.getNodeType(parent) === 'call_expression') {
      const callee = adapter.getChildren(parent).find(
        (c) => adapter.getNodeType(c) === 'member_expression',
      );
      if (callee && memberPropertyName(callee, adapter, sourceCode) === 'transaction') {
        return true;
      }
    }
    current = parent;
  }
  return false;
}

/**
 * §13.1 (transaction-wrapped-helper discriminator): names of the functions this
 * file invokes *inside* a `db.transaction(fn)` callback — either as a
 * `this.method(...)` call (`this.db.transaction(() => this.syncFileIndexRow(...))`)
 * or as a free function reference/call (`rawDb.transaction(insertAll)`, or
 * `rawDb.transaction(() => { … insertOne(…) })`). A private helper written to run
 * inside the caller's transaction has its per-iteration writes already batched
 * into the caller's single commit, so its internal loops are not a batchable N+1
 * *provided their statements are prepared outside the loop* (see the
 * no-`.prepare()`-in-loop guard at the call site). This mirrors the textual
 * {@link isInsideDbTransaction} check but bridges the call boundary: the loop
 * lives in the helper's body while the transaction wraps the *call*, which the
 * purely lexical check cannot see. A per-iteration `db.transaction(() => …)`
 * *inside* a loop is unaffected — the helper is only recognized when it is the
 * thing being invoked within a transaction callback.
 *
 * @param ast - The file's syntax tree.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns The names of the functions the file calls inside a transaction callback.
 */
export function collectTransactionWrappedFunctions(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Set<string> {
  const wrapped = new Set<string>();
  for (const callNode of adapter.findNodes(ast, {
    custom: (n) => adapter.getNodeType(n) === 'call_expression',
  })) {
    const callee = adapter.getChildren(callNode).find(
      (c) => adapter.getNodeType(c) === 'member_expression',
    );
    if (!callee || memberPropertyName(callee, adapter, sourceCode) !== 'transaction') continue;

    // (1) A bare function reference handed straight to `transaction` — the
    // reducer shape `rawDb.transaction(insertAll)()`. The callback argument is
    // the helper's name, not a call inside it.
    const args = adapter.getChildren(callNode).find(
      (c) => adapter.getNodeType(c) === 'arguments',
    );
    if (args) {
      for (const arg of adapter.getChildren(args)) {
        if (adapter.getNodeType(arg) !== 'identifier') continue;
        const name = adapter.getNodeText(arg, sourceCode);
        if (name) wrapped.add(name);
      }
    }

    // (2) Calls inside the callback: `this.method(...)` and free-function calls
    // (`insertOne(...)`).
    walkSubtree(callNode, adapter, (n) => {
      if (n === callNode) return;
      if (adapter.getNodeType(n) !== 'call_expression') return;
      const innerCallee = getCallExpressionCallee(n, adapter);
      if (!innerCallee) return;
      if (adapter.getNodeType(innerCallee) === 'identifier') {
        const name = adapter.getNodeText(innerCallee, sourceCode);
        if (name) wrapped.add(name);
        return;
      }
      if (adapter.getNodeType(innerCallee) !== 'member_expression') return;
      const obj = adapter.getChildren(innerCallee).find(
        (c) => adapter.getNodeType(c) !== 'property_identifier',
      );
      const objText = obj ? adapter.getNodeText(obj, sourceCode) : '';
      if (objText !== 'this') return;
      const prop = memberPropertyName(innerCallee, adapter, sourceCode);
      if (prop) wrapped.add(prop);
    });
  }
  return wrapped;
}

/** Depth-first walk over an ASTNode subtree (children only, no parent links). */
function walkSubtree(
  node: ASTNode,
  adapter: LanguageAdapter,
  visitor: (n: ASTNode) => void,
): void {
  visitor(node);
  for (const child of adapter.getChildren(node)) {
    walkSubtree(child, adapter, visitor);
  }
}

/**
 * Array methods that transform one collection into another collection (a batch):
 * the elements of a `.slice()`/`.splice()`/`.map()`/`.filter()`/`.concat()`/
 * `.flatMap()` result are a *sub*-collection, not a single row.
 *
 * Read from the ECMAScript runtime (item B): each name is validated against
 * `Array.prototype` rather than hand-copied. The *selection* — which array
 * methods return a collection (`map`/`filter`/`concat`/`flatMap`/`slice`/
 * `splice`) vs. which consume or reduce one (`forEach`/`reduce`/`find`/`some`/
 * `every`) — is the documented judgment; the names are the runtime's.
 */
export const COLLECTION_TRANSFORM_METHODS: ReadonlySet<string> = new Set(
  ['slice', 'splice', 'map', 'filter', 'concat', 'flatMap']
    .filter((m) => typeof Reflect.get(Array.prototype, m) === 'function'),
);

/**
 * Free-function callee names that chunk a collection into batches — `chunk(ids,
 * n)`, `chunkArray(ids, n)`, `partition(rows, p)`. Recognized by name (not by a
 * slice call) because a chunking helper is a user-written function whose internal
 * shape the analyzer cannot see; the name is the only stable signal.
 */
const CHUNK_HELPER_RE = /^(chunk|chunks|chunkArray|chunkBy|partition|paginate|paged)$/i;

/** Split a `variable_declarator` into its name text and initializer (value) node. */
function splitDeclarator(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): { name: string | null; value: ASTNode | null } {
  let name: string | null = null;
  let value: ASTNode | null = null;
  let pastEquals = false;
  for (const child of adapter.getChildren(node)) {
    const t = adapter.getNodeType(child);
    if (t === '=' || t === 'equals') { pastEquals = true; continue; }
    if (t === ':' || t === 'type_annotation') continue;
    if (!pastEquals && !name && (t === 'identifier' || t === 'object_pattern' || t === 'array_pattern')) {
      name = adapter.getNodeText(child, sourceCode);
      continue;
    }
    if ((pastEquals || name) && !value) value = child;
  }
  return { name, value };
}

/**
 * §13.2: resolve a bare identifier to the initializer of the `const`/`let` that
 * declares it inside the loop subtree (`const chunk = ids.slice(…)` → the slice
 * call). Scoped to the loop so a same-named variable elsewhere in the function is
 * not mistaken for the loop's chunk. Returns null when the identifier is the
 * loop's own element (declared in a `for…of` header, not a `variable_declarator`).
 */
function resolveLoopLocalBinding(
  identifierNode: ASTNode,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): ASTNode | null {
  const target = adapter.getNodeText(identifierNode, sourceCode);
  if (!target) return null;
  let result: ASTNode | null = null;
  walkSubtree(loopNode, adapter, (n) => {
    if (result) return;
    if (adapter.getNodeType(n) !== 'variable_declarator') return;
    const { name, value } = splitDeclarator(n, adapter, sourceCode);
    if (name === target) result = value;
  });
  return result;
}

/**
 * §13.2: true when `expr` denotes a collection-derived array — a batch of rows —
 * rather than a single row's scalar. Three shapes qualify:
 *   (a) a call to an array-transform method (`ids.slice(…)`, `rows.map(…)`);
 *   (b) a call to a chunking helper (`chunkArray(ids, n)`);
 *   (c) a local `const chunk = <one of the above>` bound inside the loop.
 */
function isCollectionDerivedExpression(
  expr: ASTNode,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const type = adapter.getNodeType(expr);
  if (type === 'call_expression') {
    const memberExpr = findMemberCallee(expr, adapter);
    if (memberExpr) {
      const method = memberPropertyName(memberExpr, adapter, sourceCode);
      if (method && COLLECTION_TRANSFORM_METHODS.has(method)) return true;
    }
    const callee = getCallExpressionCallee(expr, adapter);
    if (callee && adapter.getNodeType(callee) === 'identifier') {
      const name = adapter.getNodeText(callee, sourceCode);
      if (name && CHUNK_HELPER_RE.test(name)) return true;
    }
    return false;
  }
  if (type === 'identifier') {
    const value = resolveLoopLocalBinding(expr, loopNode, adapter, sourceCode);
    return value !== null && isCollectionDerivedExpression(value, loopNode, adapter, sourceCode);
  }
  return false;
}

/**
 * §13.3: true when a DB call sits in the iterable/header of a `for…of` loop
 * rather than its body. `for (const c of loadCatalog())` runs `loadCatalog` once
 * (it memoizes the query) and iterates the returned array in memory — the query
 * is not per-iteration. Only the header position qualifies; a DB call in the
 * `statement_block` body still executes once per pass and keeps firing.
 *
 * @param node - The database call.
 * @param loopNode - The enclosing loop.
 * @param adapter - The file's language adapter.
 * @returns True when the call sits in a `for…of` header rather than its body.
 */
export function isForOfIterableDbCall(
  node: ASTNode,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
): boolean {
  if (adapter.getNodeType(loopNode) !== 'for_in_statement') return false;
  let body: ASTNode | null = null;
  for (const child of adapter.getChildren(loopNode)) {
    if (adapter.getNodeType(child) === 'statement_block') { body = child; break; }
  }
  if (!body) return false;
  return !isDescendantOf(node, body, adapter);
}

/** True when `node` is `ancestor` or a descendant of it (parent-chain walk). */
function isDescendantOf(
  node: ASTNode,
  ancestor: ASTNode,
  adapter: LanguageAdapter,
): boolean {
  let cur: ASTNode | null = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = adapter.getParent(cur);
  }
  return false;
}

/**
 * §13.2: the element and iterated-collection shape of a `for…of` loop. Needed to
 * distinguish `for (const chunk of chunkArray(ids)) { run(…chunk) }` — spreading
 * the loop element is a *batch* here because the collection itself is chunked —
 * from `for (const row of rows) { run(…row) }` — spreading the element is a
 * per-row write because the collection is a plain array.
 */
function forOfIteration(
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): { elementNames: Set<string>; iteratesChunkedCollection: boolean } {
  const elementNames = new Set<string>();
  let iteratesChunkedCollection = false;
  if (adapter.getNodeType(loopNode) !== 'for_in_statement') {
    return { elementNames, iteratesChunkedCollection };
  }
  let element: ASTNode | null = null;
  let collection: ASTNode | null = null;
  for (const child of adapter.getChildren(loopNode)) {
    const t = adapter.getNodeType(child);
    if (t === 'statement_block') break; // the body — nothing after it matters
    if (!element && (t === 'identifier' || t === 'object_pattern' || t === 'array_pattern')) {
      element = child;
    } else if (element && !collection) {
      collection = child;
    }
  }
  if (element) {
    const name = adapter.getNodeText(element, sourceCode);
    if (name) elementNames.add(name);
  }
  if (collection) {
    iteratesChunkedCollection = isCollectionDerivedExpression(collection, loopNode, adapter, sourceCode);
  }
  return { elementNames, iteratesChunkedCollection };
}

/**
 * §13.2 (per-batch binding discriminator): true when the DB call executes I/O
 * that binds a *batch* — a spread of a collection-derived expression — rather
 * than per-row scalars, so it is not an N+1. The eager call (`stmt.run(…)`, or
 * the `.run(…)` chained off `db.prepare(…)`) is where parameters are bound; its
 * arguments decide the row-vs-batch question.
 *
 * @param node - The database call in the loop.
 * @param loopNode - The enclosing loop.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param vendor - The vendor name sets derived for the run (eager methods among them).
 * @returns True when the eager call binds a spread of a collection or chunk rather than per-row values.
 */
export function bindsBatchArgument(
  node: ASTNode,
  loopNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): boolean {
  const eagerCall = findEagerExecutionCall(node, adapter, sourceCode, vendor);
  if (!eagerCall) return false;
  const argsNode = adapter.getChildren(eagerCall).find(
    (c) => adapter.getNodeType(c) === 'arguments',
  );
  if (!argsNode) return false;
  const { elementNames, iteratesChunkedCollection } = forOfIteration(loopNode, adapter, sourceCode);

  for (const arg of adapter.getChildren(argsNode)) {
    if (adapter.getNodeType(arg) === 'spread_element') {
      const operand = adapter.getChildren(arg).find((c) => adapter.getNodeType(c) !== '...');
      if (!operand) continue;
      // Spreading the loop's own element is per-row (`…row`) unless the element
      // is itself a chunk of a chunked collection (`for (const chunk of chunkArray(ids))`).
      if (
        adapter.getNodeType(operand) === 'identifier' &&
        elementNames.has(adapter.getNodeText(operand, sourceCode))
      ) {
        if (iteratesChunkedCollection) return true;
        continue;
      }
      if (isCollectionDerivedExpression(operand, loopNode, adapter, sourceCode)) return true;
      continue;
    }
    // A bare collection-derived argument (no spread) is also a batch:
    // `run(rows.map(…))`, or a chunk bound inside the loop (`const chunk =
    // rows.slice(…)` then `run(chunk)` — the identifier resolves to the slice).
    // A bare loop-element identifier (`for (const row of rows) run(row)`) is NOT
    // collection-derived: `resolveLoopLocalBinding` only sees `variable_declarator`
    // bindings, and a `for…of` element is declared in the header, so `row` stays
    // unresolved and the call keeps firing as per-row.
    if (
      (adapter.getNodeType(arg) === 'call_expression' ||
        adapter.getNodeType(arg) === 'identifier') &&
      isCollectionDerivedExpression(arg, loopNode, adapter, sourceCode)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * §13.2: the eager I/O call that actually binds parameters for a DB call — the
 * call itself when it is eager (`stmt.run(…)`, `db.query(…)`), or the eager call
 * chained off a statement-construction call (`db.prepare(sql).run(…)`). Returns
 * null when the call never executes I/O (already filtered upstream).
 */
function findEagerExecutionCall(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  vendor: DerivedVendorSets,
): ASTNode | null {
  const call = resolveDbCallNode(node, adapter);
  if (!call) return null;
  const direct = dbCallMethodName(call, adapter, sourceCode);
  if (direct && vendor.eagerMethods.has(direct)) {
    const memberExpr = findMemberCallee(call, adapter);
    if (!(memberExpr && isPromiseAllMember(memberExpr, adapter, sourceCode))) return call;
  }
  return findEagerAncestor(adapter.getParent(call), adapter, sourceCode, vendor);
}

/**
 * Classify a call_expression as an LLM/agent invocation via three unambiguous
 * signals: a provider/SDK namespace in the callee text, an LLM action verb in the
 * callee text, or a model-client identifier passed as an argument / used as the
 * member-callee object.
 */
function isLlmCallNode(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const children = adapter.getChildren(node);
  const callee = children.find(c => adapter.getNodeType(c) !== 'arguments');
  if (callee) {
    const calleeText = adapter.getNodeText(callee, sourceCode);
    if (LLM_PROVIDER_RE.test(calleeText) || LLM_ACTION_RE.test(calleeText)) return true;
    // Member callee whose object is an LLM client: `model.chat(…)`, `llm.invoke(…)`.
    if (adapter.getNodeType(callee) === 'member_expression') {
      const obj = adapter.getChildren(callee).find(c => adapter.getNodeType(c) === 'identifier');
      if (obj && LLM_CLIENT_ARG_NAMES.has(adapter.getNodeText(obj, sourceCode))) return true;
    }
  }

  // Argument signal: an LLM client identifier passed into the call, e.g.
  // `extractBuildsFromCorpus(db, model, …)`.
  const args = children.find(c => adapter.getNodeType(c) === 'arguments');
  if (args) {
    for (const arg of adapter.getChildren(args)) {
      if (adapter.getNodeType(arg) === 'identifier' &&
          LLM_CLIENT_ARG_NAMES.has(adapter.getNodeText(arg, sourceCode))) {
        return true;
      }
      // Member access argument (`client.messages`) — check its object identifier.
      if (adapter.getNodeType(arg) === 'member_expression') {
        const obj = adapter.getChildren(arg).find(c => adapter.getNodeType(c) === 'identifier');
        if (obj && LLM_CLIENT_ARG_NAMES.has(adapter.getNodeText(obj, sourceCode))) return true;
      }
    }
  }

  return false;
}

/**
 * R4.1/R4.2: Walk the parent chain to find the innermost enclosing loop.
 * Returns the loop node and nesting depth.
 *
 * Detects:
 *   - for / while / do loops via adapter.isLoop()
 *   - .forEach / .map / .filter callbacks via AST pattern matching
 *
 * @param node - The node to start from.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @returns The innermost loop, the nesting depth and every enclosing loop (innermost first), or null outside any loop.
 */
export function findEnclosingLoop(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): { loopNode: ASTNode; depth: number; loops: ASTNode[] } | null {
  let current: ASTNode | null = node;
  const foundLoops: ASTNode[] = [];

  while (current) {
    const parent = adapter.getParent(current);
    if (!parent) break;

    // Check for language-level loops (for, while, do)
    if (adapter.isLoop(parent)) {
      foundLoops.push(parent);
    }

    // Check for iterator callbacks (.forEach, .map, .filter, etc.)
    if (isIteratorCallback(parent, current, adapter, sourceCode)) {
      foundLoops.push(parent);
    }

    current = parent;
  }

  if (foundLoops.length === 0) return null;

  // R4.1: Innermost is the first one we found (closest to node)
  // R4.2: Total count is the nesting depth
  return {
    loopNode: foundLoops[0],
    depth: foundLoops.length,
    loops: foundLoops,
  };
}

/**
 * R4.1: Check if a node is a call_expression invoking an iterator method
 * (.forEach, .map, .filter, .reduce, .some, .every) — these create
 * implicit loops where a DB query inside the callback is an N+1 risk.
 *
 * `child` is the node one level below `node` on the walk-up path from the query.
 * An iterator call only encloses the query when the query sits *inside the
 * callback argument* (an arrow/function expression), not when the query is the
 * *subject* the method is called on. `this.db.prepare(sql).all().map(r => …)`
 * runs the query once and maps the rows in memory — a single query, not an N+1
 * — yet without this check the `.map` call would read as an enclosing loop
 * because the query is a descendant of the call expression. Only a query inside
 * the callback body executes once per iteration.
 */
function isIteratorCallback(
  node: ASTNode,
  child: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  // Must be a call_expression
  if (adapter.getNodeType(node) !== 'call_expression') return false;

  // Callee must be a member_expression whose property matches iterator method names
  const children = adapter.getChildren(node);
  const callee = children.find(c => adapter.getNodeType(c) === 'member_expression');
  if (!callee) return false;

  const calleeChildren = adapter.getChildren(callee);
  const propertyNode = calleeChildren.find(c =>
    adapter.getNodeType(c) === 'property_identifier' || adapter.getNodeType(c) === 'string'
  );
  if (!propertyNode) return false;

  const iteratorMethods = ['forEach', 'map', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex', 'flatMap'];

  // The property text must come from the source slice (web-tree-sitter nodes
  // carry no `.text`/`.name` payload; `getNodeText` with the real source is the
  // established extraction — cf. `memberPropertyName`). Passing an empty string
  // here returned '' for every node, so iterator callbacks were never matched.
  const propText = adapter.getNodeText(propertyNode, sourceCode);

  if (!iteratorMethods.includes(propText)) return false;

  // The direct child on the path from the query must be the call's `arguments`
  // list (the callback), not the callee/subject the method is invoked on. The
  // child is the immediate descendant of the call_expression that the query sits
  // under: `arguments` when the query is inside the callback, the `member_expression`
  // callee when the query is the *subject* (`db.prepare(sql).all().map(r => …)`
  // runs once and maps rows in memory). Checking the child's node type directly —
  // rather than the callback function's — is what survives the `arguments` node
  // tree-sitter inserts between the call and its arrow/function argument.
  return adapter.getNodeType(child) === 'arguments';
}

/**
 * The enclosing-function identity used for stable fingerprint symbols. The
 * coordinate (start line + column) keeps anonymous handlers distinct; the single
 * definition lives in codeAnalysis.ts (Spec 61 Amendment A).
 */
export const enclosingIdentity = (node: ASTNode, adapter: LanguageAdapter, filePath: string): string =>
  functionIdentityLabel(findEnclosingFunctionIdentity(node, adapter, filePath));

/** Build the Go binding environment `identifyHandle` reads for Go declaration
 *  resolution. The provenance seed (cross-file `db *sql.DB` resolution) is what
 *  proves `handle`; bindings + imports let `classifyGoRootIdentifier` dispose a
 *  non-seeded receiver (`unproven` for an unrecognized package, `not-handle` for
 *  a non-DB binding). Absent (undefined) for non-Go formats.
 *
 * @param ast - The file's syntax tree.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source text.
 * @param provenanceContext - The file's provenance context (its proven database handles).
 * @returns The Go resolution environment, or undefined for a non-Go file.
 */
export function buildGoEnv(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  provenanceContext: ProvenanceContext,
): GoResolutionEnv | undefined {
  if (!syntaxOf(adapter).resolvesThroughEnv) return undefined;
  return {
    provenance: provenanceContext.dbProvenanced,
    bindings: buildGoBindingEnv(ast, adapter, sourceCode),
    imports: buildGoImportMap(ast, adapter),
    adapter,
    sourceCode,
  };
}

// ── Spec 70 Item 4 (step 3) — raw candidate extractors ───────────────────────
//
// The two remaining receiver consumers (`data-access-calls`, `loop-queries`) are
// converted to corpus producers: while the AST lives, these extractors project the
// *provenance-free* half of `buildDatabaseCall` / `collectLoopQueryCandidates` into
// serializable candidates, and the corpus producers re-fold the provenance-dependent
// half (the `identifyHandle` verdict → admission + injection-risk gate, the site
// dialect → the SQL parse, and the loop dedup) over the re-derived `dbProvenanced`.
// They run on an EMPTY-provenance scan so `readQuerySqlEvidence`'s wrapper arm sees
// only `config.dbWrapperNames` (the learned wrappers are corrected corpus-side).

/** Build a scan with an empty provenance context — the raw producer's discovery and
 *  static-security arms must not read the cross-file seed (which only the corpus
 *  producer sees), so every provenance-dependent signal is captured as an identity
 *  and re-folded later. `handleEnv`/`goEnv` still build their provenance-free
 *  bindings/imports, which the structural discovery predicates read. */
function buildCandidateScan(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config?: DataAccessAnalyzerConfig,
  vendorSurfaces?: VendorSurfaces,
): DataAccessScanContext {
  const finalConfig = { ...DEFAULT_DATA_ACCESS_CONFIG, ...config };
  const provenanceContext: ProvenanceContext = {
    dbProvenanced: new Map(),
    validatorProvenanced: new Map(),
    mode: finalConfig.detection?.mode ?? 'hybrid',
    dbActivity: new Set(),
  };
  return {
    adapter,
    sourceCode,
    config: finalConfig,
    ast,
    provenanceContext,
    handleEnv: buildHandleEnv(ast, adapter, sourceCode, provenanceContext),
    goEnv: buildGoEnv(ast, adapter, sourceCode, provenanceContext),
    vendor: deriveVendorSets(vendorSurfaces ?? EMPTY_VENDOR_SURFACES),
  };
}

// ── Structural discovery (empty-provenance supersets) ────────────────────────

/** True when `node` is a bare-identifier call whose callee name has any binding —
 *  the raw-side superset of `handleVerdictForCall`'s identifier arm. A provenanced
 *  wrapper, a type-annotated handle, or a propagated local are all *bound*, so a
 *  name with no binding is provably not a handle candidate and is dropped here. */
function isBoundIdentifierCall(node: ASTNode, scan: DataAccessScanContext): boolean {
  const { adapter, sourceCode, handleEnv } = scan;
  if (!handleEnv) return false;
  if (adapter.getNodeType(node) !== 'call_expression') return false;
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || callee.type !== 'identifier') return false;
  const name = adapter.getNodeText(callee, sourceCode);
  return !!name && handleEnv.bindings.has(name);
}

/** True when `node` is a member/selector call whose receiver root is DB-shaped
 *  (handle or unproven) or that carries a static SQL argument — the structural
 *  superset of `handleVerdictForCall`'s member arm (and Go's selector arm, which
 *  is the same shape). The package discriminant — not the method name — admits a
 *  receiver (`join` is `Array.prototype.join` and also `SQL JOIN`); the empty
 *  provenance of the candidate scan makes more roots `unproven`, so this stays a
 *  strict superset of the corpus-side re-fold. */
function isMemberShapeCall(node: ASTNode, scan: DataAccessScanContext): boolean {
  const { adapter, sourceCode } = scan;
  if (adapter.getNodeType(node) !== 'call_expression') return false;
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || (callee.type !== 'member_expression' && callee.type !== 'selector_expression')) return false;
  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return false;
  const syntax = syntaxOf(adapter);
  return syntax.admitsReceiver(node, callee, root, syntax.staticSql(node, scan), scan);
}

/**
 * Is this Go call's receiver root ruled out as a DB handle? With no SQL text,
 * a root that does not resolve as a possible handle is rejected. SQL text
 * admits a root the classifier calls `not-handle` — that verdict is about the
 * root identifier, and `r.db.Query` on a `*Repo` receiver `r` is a DB call
 * through a field — except a non-DB standard-library package, which runs no
 * SQL whatever its argument says (`log.Printf("DELETE … " + id)`).
 *
 * @param root - The receiver chain's root identifier.
 * @param receiver - The full receiver text (`r.db`).
 * @param goEnv - The Go resolution environment at the call, if any.
 * @param sqlArg - The call's static SQL text, or null.
 * @returns True when the root is ruled out as a database handle.
 */
export function goRootRejected(root: string, receiver: string, goEnv: GoResolutionEnv | undefined, sqlArg: string | null): boolean {
  if (sqlArg === null) {
    if (!goEnv) return true;
    // `r.db.Exec(…)` with `r *Repo`: the chain through Repo's declared fields
    // decides, whatever the SQL text. A struct declared in a sibling file is not
    // visible to this per-file pass, so its chain stays a candidate for the
    // corpus pass, which sees the whole package.
    const chain = classifyGoSelector(root, receiver.split('.').slice(1), goEnv);
    return (chain ?? classifyGoRootIdentifier(root, goEnv)) === 'not-handle';
  }
  return !!goEnv && isGoNonDbStdlibRoot(root, goEnv);
}

/** True when `node` is a template literal whose enclosing call is a bound-identifier
 *  or member-shape call — the raw-side superset of `handleVerdictForCall`'s template
 *  branch (`callNode = enclosingCallOf(template)`). */
function isTemplateOfDbCall(node: ASTNode, scan: DataAccessScanContext): boolean {
  const { adapter, sourceCode, config } = scan;
  if (!isTemplateLiteral(node, adapter)) return false;
  const callNode = enclosingCallOf(node, adapter);
  if (!callNode) return false;
  // A tagged template (`this.sql`…``, `sql`…``) carries its template as its own
  // body, not as a template *argument* to a DB call. The tag is already a
  // candidate via `isTaggedTemplateSqlCall`; re-admitting the body here would
  // double-discover the site and let the body (method `unknown`) shadow the tag
  // (method `sql`) in line dedup.
  const tagNames = config.sqlTagNames ?? SQL_TAG_NAMES;
  if (isTaggedTemplateSqlCall(callNode, adapter, sourceCode, tagNames)) return false;
  return isBoundIdentifierCall(callNode, scan) || isMemberShapeCall(callNode, scan);
}

/** The broadened data-access discovery — a strict superset of `isDbCallCandidate`
 *  over the same pre-order. The three shape arms (query-builder, tagged template,
 *  variable assignment) are provenance-free; the identifier/member/template arms
 *  cover every `handleVerdictForCall` shape with the empty seed. */
function isBroadenedDataAccessCandidate(
  node: ASTNode,
  scan: DataAccessScanContext,
  tagNames: readonly string[],
): boolean {
  const { adapter, sourceCode, vendor } = scan;
  if (isQueryBuilderShape(node, adapter, sourceCode, vendor.prismaVerbs)) return true;
  if (isTaggedTemplateSqlCall(node, adapter, sourceCode, tagNames)) return true;
  if (isVariableAssignment(node, adapter) && extractStaticSql(node, adapter, sourceCode) !== null) return true;
  if (isBoundIdentifierCall(node, scan)) return true;
  if (isMemberShapeCall(node, scan)) return true;
  if (isTemplateOfDbCall(node, scan)) return true;
  return false;
}

/** The broadened loop-query discovery — a strict superset of `isDbCallNode` (which
 *  is `handleVerdictForCall(node).kind === 'handle'`). The template-literal branch is
 *  skipped later (as in `collectLoopQueryCandidates`), so only the two structural
 *  call arms remain. */
function isBroadenedLoopCandidate(node: ASTNode, scan: DataAccessScanContext): boolean {
  return isBoundIdentifierCall(node, scan) || isMemberShapeCall(node, scan);
}

// ── Identity extraction (the provenance-dependent halves travel as identity) ──

/** The handle-verdict identity of `handleVerdictForCall`'s `CallSite` — the
 *  enclosing-call callee for a template, the node's own callee otherwise — captured
 *  raw-side so the corpus producer re-folds `identifyHandle` over the re-derived
 *  `dbProvenanced`. `sqlArg` is `extractStaticSql(callNode)` (the verdict's
 *  sql-argument source); `siteReceiver` is the raw nullable `getMemberExpressionReceiver`
 *  of the callee (the `resolveSiteDialect` member arm's input, distinct from
 *  `receiver` which is `receiver ?? root`). */
interface HandleCallSiteIdentity {
  calleeType: 'identifier' | 'member' | null;
  name: string | null;
  root: string | null;
  receiver: string | null;
  method: string | null;
  thisField: boolean;
  thisHeritage: string | null;
  sqlArg: string | null;
  siteReceiver: string | null;
  /** The receiver reference's enclosing scope (start byte offset of the enclosing
   *  function, `0` for top-level) — disambiguates same-named bindings in different
   *  functions when the corpus-side classifier keys bindings on scope. */
  scope: number;
  /** Go: the call whose returned value receives the method
   *  (`db.QueryRowContext(…).Scan(…)` → `{receiver: 'db', method:
   *  'QueryRowContext'}`), or null when the receiver is not a call. A call on a
   *  value that is no handle (a row, a result) is no database call. */
  resultOf: GoCallOnResult | null;
}

const NULL_HANDLE_IDENTITY: HandleCallSiteIdentity = {
  calleeType: null, name: null, root: null, receiver: null, method: null,
  thisField: false, thisHeritage: null, sqlArg: null, siteReceiver: null, scope: 0, resultOf: null,
};

/** Project `handleVerdictForCall`'s structural gates (without `identifyHandle`) into
 *  the identity the corpus producer re-folds. Mirrors the TS identifier/member arms
 *  and the Go selector arm exactly — same method/root gates, same template → enclosing
 *  call resolution, same `extractStaticSql(callNode)` argument.
 *
 * @param node - The call or SQL template.
 * @param scan - The file's data-access scan context.
 * @returns The call site's identity (callee shape, root, receiver, method, SQL argument), or the null identity when a structural gate fails.
 */
export function handleCallSiteIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity {
  return syntaxOf(scan.adapter).handleIdentity(node, scan);
}

/** Go selector arm (goHandleVerdictForCall) — node is always a call_expression. */
function goHandleIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity {
  const { adapter, sourceCode } = scan;
  if (!isFunctionCall(node, adapter)) return NULL_HANDLE_IDENTITY;
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || callee.type !== 'selector_expression') return NULL_HANDLE_IDENTITY;
  const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!method) return NULL_HANDLE_IDENTITY;
  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return NULL_HANDLE_IDENTITY;
  const sqlArg = extractGoStaticSql(node, adapter, sourceCode, scan.goEnv);
  const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode) ?? root;
  if (goRootRejected(root, receiver, goEnvAt(node, scan), sqlArg)) return NULL_HANDLE_IDENTITY;
  return {
    calleeType: 'member', name: null, root, receiver, method, thisField: false,
    thisHeritage: null,
    sqlArg,
    siteReceiver: getMemberExpressionReceiver(callee, adapter, sourceCode),
    // The function the call sits in: its names resolve there first.
    scope: goEnclosingScope(node, adapter) ?? 0,
    resultOf: goCallOnResult(callee),
  };
}

/** TypeScript identifier and member arms; a template resolves to its enclosing call. */
function tsHandleIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity {
  const { adapter, sourceCode } = scan;
  const callNode = isTemplateLiteral(node, adapter) ? enclosingCallOf(node, adapter) : node;
  if (!callNode || !isFunctionCall(callNode, adapter)) return NULL_HANDLE_IDENTITY;
  if (callNode.type === 'new_expression') return NULL_HANDLE_IDENTITY;
  const callee = getCallExpressionCallee(callNode, adapter);
  if (!callee) return NULL_HANDLE_IDENTITY;

  if (callee.type === 'identifier') {
    const name = adapter.getNodeText(callee, sourceCode);
    if (!name) return NULL_HANDLE_IDENTITY;
    return {
      calleeType: 'identifier', name, root: name, receiver: name, method: name,
      thisField: false,
      thisHeritage: null,
      sqlArg: extractStaticSql(callNode, adapter, sourceCode),
      siteReceiver: null,
      scope: findEnclosingFunctionNode(callNode, adapter)?.range[0] ?? 0,
      resultOf: null,
    };
  }

  if (callee.type !== 'member_expression' && callee.type !== 'selector_expression') {
    return NULL_HANDLE_IDENTITY;
  }
  const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!method) return NULL_HANDLE_IDENTITY;
  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return NULL_HANDLE_IDENTITY;
  const sqlArg = extractStaticSql(callNode, adapter, sourceCode);
  const thisRooted = receiverIsThisRooted(callee, adapter);
  if (sqlArg === null && (!scan.handleEnv || !isDbShapedRoot(root, scan.handleEnv, { thisField: thisRooted }))) {
    return NULL_HANDLE_IDENTITY;
  }
  const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode) ?? root;
  // Spec 70 Q3 — a `this.<root>` receiver resolves to the enclosing class's
  // base-class field type (`extends WorkflowEntrypoint<Env>` → `this.env` is
  // `Env`), re-folded through the member path by the same heritage seam as the
  // build side. The raw `extends` text is carried, resolved at fold time; null
  // when not `this`-rooted or the class has no base class.
  const thisHeritage = thisRooted
    ? findEnclosingClassHeritage(scan.ast, adapter, callNode, sourceCode)
    : null;
  return {
    calleeType: 'member', name: null, root, receiver, method,
    thisField: thisRooted,
    thisHeritage,
    sqlArg,
    siteReceiver: getMemberExpressionReceiver(callee, adapter, sourceCode),
    scope: findEnclosingFunctionNode(callNode, adapter)?.range[0] ?? 0,
    resultOf: null,
  };
}

/** The `resolveSiteDialect` input identity — the node's *own* callee (null for a
 *  template string), distinct from the handle identity's enclosing-call callee. */
interface SiteDialectIdentity {
  calleeType: 'identifier' | 'member' | null;
  name: string | null;
  receiver: string | null;
}

function siteDialectIdentity(node: ASTNode, scan: DataAccessScanContext): SiteDialectIdentity {
  const { adapter, sourceCode } = scan;
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee) return { calleeType: null, name: null, receiver: null };
  if (callee.type === 'identifier') {
    return { calleeType: 'identifier', name: adapter.getNodeText(callee, sourceCode) || null, receiver: null };
  }
  if (callee.type === 'member_expression' || callee.type === 'selector_expression') {
    return { calleeType: 'member', name: null, receiver: getMemberExpressionReceiver(callee, adapter, sourceCode) };
  }
  return { calleeType: null, name: null, receiver: null };
}

/** The bare-identifier callee name of a template's enclosing call, only when the
 *  call carries ≥2 real args — the `isWrapperFunctionWithBindParams` shape's identity
 *  (arm 4). Captured raw-side so the corpus producer can correct the static-security
 *  result once it learns the name as a DB wrapper (`reason: 'wrapper'`). */
function wrapperCalleeNameForTemplate(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  if (adapter.getNodeType(node) !== 'template_string') return null;
  const args = adapter.getParent(node);
  if (!args || adapter.getNodeType(args) !== 'arguments') return null;
  const call = adapter.getParent(args);
  if (!call || adapter.getNodeType(call) !== 'call_expression') return null;
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee || adapter.getNodeType(callee) !== 'identifier') return null;
  if (adapter.callArguments(call).length < 2) return null;
  return adapter.getNodeText(callee, sourceCode) || null;
}

/** A TypeScript string expression's literal pieces, `?` for each value:
 *  `'… id = ' + id` and `` `… id = ${id}` `` both read `… id = ?`. */
function stringSkeleton(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string {
  switch (node.type) {
    case 'string':
    case 'template_string':
      return adapter.getChildren(node).map((c) =>
        c.type === 'string_fragment' || c.type === 'escape_sequence' ? adapter.getNodeText(c, sourceCode)
          : c.type === 'template_substitution' ? '?' : '').join('');
    case 'parenthesized_expression': {
      const inner = adapter.getChildren(node).find((c) => c.type !== '(' && c.type !== ')');
      return inner ? stringSkeleton(inner, adapter, sourceCode) : '?';
    }
    case 'binary_expression': {
      const [left, op, right] = adapter.getChildren(node);
      return op?.type === '+' && left && right ? stringSkeleton(left, adapter, sourceCode) + stringSkeleton(right, adapter, sourceCode) : '?';
    }
    default:
      return '?';
  }
}

/** The SQL skeleton of a call's first argument (or of a template literal
 *  candidate itself), or null when it holds no string text. */
function interpolatedSqlSkeleton(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const arg = node.type === 'call_expression' ? adapter.callArguments(node)[0] : node;
  if (!arg) return null;
  const text = stringSkeleton(arg, adapter, sourceCode);
  return /[^?\s]/.test(text) ? text : null;
}

// ── The `data-access-calls-candidates` extractor ─────────────────────────────

/** Project one broadened candidate into the raw, provenance-free `DataAccessCallCandidate`
 *  the corpus `data-access-calls` producer re-folds. The static-security arms run here
 *  on the empty-provenance scan; only `arm4CalleeName` is corrected corpus-side. */
function buildDataAccessCallCandidate(
  node: ASTNode,
  ast: AST,
  scan: DataAccessScanContext,
): DataAccessCallCandidate | null {
  const { adapter, sourceCode, config, vendor } = scan;
  const nodeText = stripComments(adapter.getNodeText(node, sourceCode));
  if (!nodeText || nodeText.trim().length < 10) return null;

  const syntax = syntaxOf(adapter);
  const sqlArg = syntax.staticSql(node, scan);
  const isOrmCall = isOrmPattern(nodeText);
  const tagNames = config.sqlTagNames ?? SQL_TAG_NAMES;
  const isTaggedSqlCall = isTaggedTemplateSqlCall(node, adapter, sourceCode, tagNames);
  const isQueryBuilder = isQueryBuilderShape(node, adapter, sourceCode, vendor.prismaVerbs);
  const isVariableAssignmentSql = isVariableAssignment(node, adapter) && sqlArg !== null;
  const isTemplate = isTemplateLiteral(node, adapter);

  const handle = handleCallSiteIdentity(node, scan);
  const site = siteDialectIdentity(node, scan);
  const querySql = readQuerySqlEvidence(node, nodeText, ast, scan, sqlArg ?? extractGoSentSqlText(node, adapter));

  return {
    file: ast.filePath,
    line: node.location.start.line,
    column: node.location.start.column,
    format: syntax.format,
    nodeText,
    method: extractMethodName(node, adapter, sourceCode),
    sqlArg,
    sqlTemplate: syntax.sqlTemplate(node, adapter),
    isOrmCall,
    isTaggedSqlCall,
    isQueryBuilderShape: isQueryBuilder,
    isVariableAssignmentSql,
    isTemplateLiteral: isTemplate,
    handleCalleeType: handle.calleeType,
    handleName: handle.name,
    handleRoot: handle.root,
    handleReceiver: handle.receiver,
    handleMethod: handle.method,
    handleThisField: handle.thisField,
    handleThisHeritage: handle.thisHeritage,
    handleSqlArg: handle.sqlArg,
    handleSiteReceiver: handle.siteReceiver,
    handleRootScope: handle.scope,
    handleResultOf: handle.resultOf,
    skipCallForTemplateArg: shouldSkipCallForTemplateArg(node, adapter),
    siteCalleeType: site.calleeType,
    siteName: site.name,
    siteReceiver: site.receiver,
    hasOrganizationFilter: hasOrganizationFilter(nodeText, config),
    enclosingFunction: enclosingIdentity(node, adapter, ast.filePath),
    resolvedWhere: resolveWhereBinding(node, sourceCode, adapter),
    ormTables: isOrmCall ? extractOrmTables(node, adapter, sourceCode, config, vendor) : [],
    builderVerb: builderWriteVerb(node, adapter, sourceCode),
    ormHasFilter: hasOrmFilterShape(node, adapter, sourceCode),
    querySql,
    interpolatedSqlText: querySql.unprovenParts.length > 0 && syntax.interpolationSkeletons ? interpolatedSqlSkeleton(node, adapter, sourceCode) : null,
    arm4CalleeName: wrapperCalleeNameForTemplate(node, adapter, sourceCode),
    ...syntax.bindings(node, adapter),
  };
}

/** Go: where each value the call binds comes from (see goBindArgOrigins). */
function goBindings(node: ASTNode, adapter: LanguageAdapter): { bindArgOrigins?: (number[] | null)[]; enclosingParameters?: string[] } {
  if (adapter.getNodeType(node) !== 'call_expression') return {};
  const raw = getRawNode(node);
  const origins = goBindArgOrigins(raw);
  const parameters = goEnclosingParameters(raw);
  return { ...(origins ? { bindArgOrigins: origins } : {}), ...(parameters ? { enclosingParameters: parameters } : {}) };
}

/**
 * Extract the raw, provenance-free `data-access-calls-candidates` for one file —
 * the extract half of the corpus `data-access-calls` reduction (Spec 70 Item 4,
 * step 3). No dedup happens here: the broadened discovery can perturb line-dedup
 * (a bound bare call and a member call on the same line), so the corpus producer
 * dedups after re-folding admission. Config is the §10 tuning surface; omitted
 * here, extraction runs on {@link DEFAULT_DATA_ACCESS_CONFIG}.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (drives node discovery + text reads).
 * @param sourceCode - The file's source text.
 * @param config - Optional data-access config; defaults to the shared config.
 * @param vendorSurfaces - Optional per-run resolved vendor surfaces (item B
 *   reissued); defaults to the empty set (no vendor resolved).
 * @returns The raw, provenance-free `data-access-calls-candidates`.
 */
export function extractDataAccessCallCandidates(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config?: DataAccessAnalyzerConfig,
  vendorSurfaces?: VendorSurfaces,
): DataAccessCallCandidate[] {
  const scan = buildCandidateScan(ast, adapter, sourceCode, config, vendorSurfaces);
  const tagNames = scan.config.sqlTagNames ?? SQL_TAG_NAMES;
  const nodes = withoutHeldStatementAssignments(adapter.findNodes(ast, {
    custom: (node) => isBroadenedDataAccessCandidate(node, scan, tagNames),
  }), adapter);
  const out: DataAccessCallCandidate[] = [];
  for (const node of nodes) {
    const cand = buildDataAccessCallCandidate(node, ast, scan);
    if (cand) out.push(cand);
  }
  return out;
}

// ── The `loop-query-candidates` extractor ────────────────────────────────────

/**
 * Extract the raw, provenance-free `loop-query-candidates` for one file — the
 * extract half of the corpus `loop-queries` reduction. Mirrors `collectLoopQueryCandidates`
 * with the broadened discovery and without the three provenance-dependent steps
 * (the strict-handle filter, the per-loop dedup, the stable symbol), which the
 * corpus producer re-folds once `dbProvenanced` is re-derived. The provenance-free
 * discriminators (statement-construction, sql-string-construction, for-of-iterable,
 * hoisted-reuse, batch-argument, LLM/queue suppression) already ran here.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (drives node discovery + text reads).
 * @param sourceCode - The file's source text.
 * @param config - Optional data-access config; defaults to the shared config.
 * @param vendorSurfaces - Optional per-run resolved vendor surfaces (item B
 *   reissued); defaults to the empty set (no vendor resolved).
 * @returns The raw, provenance-free `loop-query-candidates`.
 */
export function extractLoopQueryRawCandidates(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config?: DataAccessAnalyzerConfig,
  vendorSurfaces?: VendorSurfaces,
): LoopQueryRawCandidate[] {
  const scan = buildCandidateScan(ast, adapter, sourceCode, config, vendorSurfaces);
  const candidates: LoopQueryRawCandidate[] = [];

  const dbNodes = adapter.findNodes(ast, {
    custom: (node) => isBroadenedLoopCandidate(node, scan),
  });

  const transactionWrappedFunctions = collectTransactionWrappedFunctions(ast, adapter, sourceCode);

  for (const node of dbNodes) {
    // A DB call and its template-literal SQL argument both satisfy the structural
    // discovery — collapse to the call node, exactly as `collectLoopQueryCandidates`
    // does (isDbCallNode only admits a literal whose enclosing call is provenanced,
    // so skipping the literal loses nothing).
    if (isTemplateLiteral(node, adapter)) continue;

    const nodeText = adapter.getNodeText(node, sourceCode);
    if (!nodeText || nodeText.trim().length < 10) continue;

    if (isStatementConstructionOnly(node, adapter, sourceCode, scan.vendor)) continue;
    if (isSqlStringConstruction(node, adapter, sourceCode, scan.vendor)) continue;

    const enclosing = findEnclosingLoop(node, adapter, sourceCode);
    const repeating = enclosing && (adapter.repeatingLoops?.(node) ?? enclosing.loops);
    if (!repeating || repeating.length === 0) continue;
    const loopInfo = { loopNode: repeating[0], depth: repeating.length, loops: repeating };
    // Literal and retry loops are settled here; whether the statement is a
    // batch (pagination) needs the call's dialect, known at the corpus stage.
    const loops = loopPasses(node, loopInfo.loops, adapter, sourceCode);
    if (!repeatsPerItem(loops, false)) continue;

    if (isForOfIterableDbCall(node, loopInfo.loopNode, adapter)) continue;

    const enclosingFnName = findEnclosingFunctionIdentity(loopInfo.loopNode, adapter, ast.filePath).name;
    const transactionEnclosesLoop =
      isInsideDbTransaction(loopInfo.loopNode, adapter, sourceCode) ||
      (enclosingFnName !== null && transactionWrappedFunctions.has(enclosingFnName));
    const preparesInLoop = loopBodyContainsPrepare(loopInfo.loopNode, adapter, sourceCode);
    const hoistedReuse =
      !preparesInLoop &&
      (transactionEnclosesLoop || isHoistedStatementReRun(node, loopInfo.loopNode, adapter, sourceCode, scan.vendor));
    if (hoistedReuse) continue;

    if (bindsBatchArgument(node, loopInfo.loopNode, adapter, sourceCode, scan.vendor)) continue;
    if (loopBodyContainsLlmCall(loopInfo.loopNode, adapter, sourceCode)) continue;
    if (loopBodyContainsMessageLifecycleCall(loopInfo.loopNode, adapter, sourceCode)) continue;

    const handle = handleCallSiteIdentity(node, scan);
    const anchor = getCallExpressionCallee(node, adapter) ?? node;

    candidates.push({
      file: ast.filePath,
      format: syntaxOf(adapter).format,
      line: anchor.location.start.line,
      column: anchor.location.start.column,
      enclosingFunction: enclosingIdentity(node, adapter, ast.filePath),
      loopStartOffset: loopInfo.loopNode.range[0],
      loopLine: loopInfo.loopNode.location.start.line,
      depth: loopInfo.depth,
      handleCalleeType: handle.calleeType,
      handleName: handle.name,
      handleRoot: handle.root,
      handleReceiver: handle.receiver,
      handleMethod: handle.method,
      handleThisField: handle.thisField,
      handleThisHeritage: handle.thisHeritage,
      handleSiteReceiver: handle.siteReceiver,
      sqlArg: handle.sqlArg,
      handleRootScope: handle.scope,
      handleResultOf: handle.resultOf,
      loops,
    });
  }

  return candidates;
}

/** A call made in a loop that runs once per item, named as the function index
 *  names it (`declaredFunctionCalls` / `resolveCallExpression`). */
export interface LoopCallSite {
  readonly line: number;
  readonly column: number;
  readonly call: string;
  readonly loopLine: number;
  readonly depth: number;
}

/**
 * The TypeScript-family calls made once per item of a loop: the same loop
 * discovery and per-item checks a query written in the loop gets (language
 * loops and iterator callbacks; literal, batch-step and retry passes do not
 * repeat), and some loop around it walks data, so `loop-queries` can follow
 * the call to a query it reaches.
 *
 * @param ast - The parsed file.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source.
 * @returns One site per repeating call.
 */
export function extractLoopCallSites(ast: AST, adapter: LanguageAdapter, sourceCode: string): LoopCallSite[] {
  const importMap = buildImportMap(ast.root, sourceCode);
  const transactionWrapped = collectTransactionWrappedFunctions(ast, adapter, sourceCode);
  const out: LoopCallSite[] = [];
  for (const node of adapter.findNodes(ast, { custom: (n) => n.type === 'call_expression' })) {
    const callee = node.children?.[0];
    if (callee?.type !== 'identifier' && callee?.type !== 'member_expression') continue;
    const enclosing = findEnclosingLoop(node, adapter, sourceCode);
    if (!enclosing) continue;
    const passes = loopPasses(node, enclosing.loops, adapter, sourceCode);
    if (!repeatsPerItem(passes, false)) continue;
    // A loop that walks no data (`while (running)`, a polling worker claiming
    // its next job) repeats a call per pass, not per item of anything.
    if (!passes.some((pass) => pass.walks === 'data')) continue;
    if (branchesOnOneElement(node, enclosing.loopNode)) continue;
    // A loop the caller runs inside a database transaction is one unit of work,
    // as it is for a query written in the loop (unless the loop prepares).
    if (loopIsOneTransaction(enclosing.loopNode, transactionWrapped, adapter, ast.filePath, sourceCode)) continue;
    const call = resolveCallExpression(node, importMap, sourceCode)?.callee;
    if (!call) continue;
    out.push({
      line: callee.location.start.line,
      column: callee.location.start.column,
      call,
      loopLine: enclosing.loopNode.location.start.line,
      depth: enclosing.depth,
    });
  }
  return out;
}

/** A loop inside a database transaction (the caller's or one wrapping its
 *  function) that prepares no statement of its own. */
function loopIsOneTransaction(
  loopNode: ASTNode,
  transactionWrapped: ReadonlySet<string>,
  adapter: LanguageAdapter,
  filePath: string,
  sourceCode: string,
): boolean {
  const fnName = findEnclosingFunctionIdentity(loopNode, adapter, filePath).name;
  const inTransaction =
    isInsideDbTransaction(loopNode, adapter, sourceCode) || (fnName !== null && transactionWrapped.has(fnName));
  return inTransaction && !loopBodyContainsPrepare(loopNode, adapter, sourceCode);
}

// ── Per-language data-access syntax ─────────────────────────────────────────

/** What the data-access candidate scan asks of a language. */
interface DataAccessSyntax {
  /** The `format` the candidate facts carry. */
  format: 'go' | 'typescript';
  /** Whether receivers resolve through a per-file environment (bindings, imports, provenance). */
  resolvesThroughEnv: boolean;
  /** The call's static SQL text, or null. */
  staticSql(node: ASTNode, scan: DataAccessScanContext): string | null;
  /** Whether a member/selector call's receiver root may be a database handle. */
  admitsReceiver(node: ASTNode, callee: ASTNode, root: string, sqlArg: string | null, scan: DataAccessScanContext): boolean;
  /** The call site's handle identity, or the null identity when a structural gate fails. */
  handleIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity;
  /** The call's SQL template (placeholders kept), or null. */
  sqlTemplate(node: ASTNode, adapter: LanguageAdapter): ReturnType<typeof extractGoSqlTemplate> | null;
  /** Whether an interpolated SQL string is recorded as a skeleton (template literals). */
  interpolationSkeletons: boolean;
  /** Where each bound value comes from, and the enclosing function's parameters. */
  bindings(node: ASTNode, adapter: LanguageAdapter): ReturnType<typeof goBindings>;
}

const GO_DATA_ACCESS: DataAccessSyntax = {
  format: 'go',
  resolvesThroughEnv: true,
  staticSql: (node, scan) => extractGoStaticSql(node, scan.adapter, scan.sourceCode, scan.goEnv),
  admitsReceiver: (node, callee, root, sqlArg, scan) =>
    !goRootRejected(root, getMemberExpressionReceiver(callee, scan.adapter, scan.sourceCode) ?? root, goEnvAt(node, scan), sqlArg),
  handleIdentity: goHandleIdentity,
  sqlTemplate: extractGoSqlTemplate,
  interpolationSkeletons: false,
  bindings: goBindings,
};

const TS_DATA_ACCESS: DataAccessSyntax = {
  format: 'typescript',
  resolvesThroughEnv: false,
  staticSql: (node, scan) => extractStaticSql(node, scan.adapter, scan.sourceCode),
  admitsReceiver: (_node, callee, root, sqlArg, scan) =>
    sqlArg !== null || (!!scan.handleEnv && isDbShapedRoot(root, scan.handleEnv, { thisField: receiverIsThisRooted(callee, scan.adapter) })),
  handleIdentity: tsHandleIdentity,
  sqlTemplate: () => null,
  interpolationSkeletons: true,
  bindings: () => ({}),
};

/** Each language's data-access syntax; a language with none of its own is read as TypeScript. */
const DATA_ACCESS_SYNTAX: Readonly<Record<string, DataAccessSyntax>> = { go: GO_DATA_ACCESS };

/** The data-access syntax for a file's adapter. */
function syntaxOf(adapter: LanguageAdapter): DataAccessSyntax {
  return DATA_ACCESS_SYNTAX[adapter.name] ?? TS_DATA_ACCESS;
}
