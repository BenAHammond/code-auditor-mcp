/**
 * Universal Data Access Analyzer
 * Works across multiple programming languages using the adapter pattern
 * Analyzes database access patterns and data layer interactions
 */

import { judgeQuerySecurity } from '../../core/querySecurity.js';
import { withRuleTiming } from '../ruleTiming.js';
import type { AST, LanguageAdapter, ASTNode } from '../../languages/types.js';
import { buildProvenanceContext, buildHandleEnv, getCallExpressionCallee, getMemberExpressionReceiver, extractMemberExpressionProperty, resolveSiteDialect, type ProvenanceEvidence, type DetectionMode } from '../../languages/provenance/provenance.js';
import { extractStaticSql, extractGoSentSqlText, extractGoStaticSql, isTemplateLiteral, isTaggedTemplateSqlCall } from '../../languages/provenance/sqlLiteral.js';
import { handleTypesForPackage } from '../../languages/provenance/tsEcosystem.js';
import { identifyHandle, type HandleVerdict } from '../../languages/provenance/handleIdentification.js';
import { resolveReceiverRoot, isDbShapedRoot } from '../../languages/provenance/receiverRoot.js';
import { goCallValue } from '../../languages/go/goResolution.js';
import { SQL_TAG_NAMES } from '../../languages/sql/sqlTags.js';
import { findEnclosingFunctionIdentity } from '../../languages/functionIdentity.js';
import { hasOrganizationFilter } from '../../core/orgFilterTiers.js';
import { resolveWhereBinding } from '../../languages/readers/localBinding.js';
import type { ResolvedWhere } from '../../facts/queries.js';
import { loopPasses, repeatsPerItem, statementIsABatch } from '../../languages/dataAccess/loopRepetition.js';
import type { AST as SqlAst } from 'node-sql-parser';
import {
  parseSql,
  DEFAULT_SQL_DIALECT,
  extractTableNames,
  whereFacts,
  isWriteStatement,
  isMassWriteStatement,
  isUpsertStatement,
  whereColumnRefs,
  isDdlStatementKind,
  insertColumns,
} from '../../languages/sql/sqlAst.js';
// Item B (reissued) — vendor surfaces are resolved per-run from the tree under
// analysis (its own node_modules), never from a committed snapshot. The method
// sets below derive from those resolved surfaces via `deriveVendorSets`; a vendor
// whose declaration cannot be resolved contributes nothing (the honest `unproven`
// state), recorded with its reason on the `VendorSurfaces.resolutions` records.
// See specs/vendor-replica-probes.md for the reducible/irreducible mapping.
import { deriveVendorSets, EMPTY_VENDOR_SURFACES, type VendorSurfaces } from '../../languages/dataAccess/vendorSets.js';
import { collectTransactionWrappedFunctions, findEnclosingLoop, isStatementConstructionOnly, isSqlStringConstruction, isForOfIterableDbCall, isInsideDbTransaction, loopBodyContainsPrepare, isHoistedStatementReRun, bindsBatchArgument, loopBodyContainsLlmCall, loopBodyContainsMessageLifecycleCall, handleCallSiteIdentity, enclosingIdentity, withoutHeldStatementAssignments, DEFAULT_DATA_ACCESS_CONFIG, buildGoEnv, isFunctionCall, goRootRejected, goEnvAt, goCallOnResult, enclosingCallOf, receiverIsThisRooted, isVariableAssignment, isQueryBuilderShape, stripComments, isOrmPattern, readQuerySqlEvidence, extractMethodName, shouldSkipCallForTemplateArg, extractOrmTables, builderWriteVerb, hasOrmFilterShape, isPrismaObjectForm } from '../../languages/readers/dataAccessCandidates.js';
import type { DataAccessAnalyzerConfig, DataAccessScanContext } from '../../languages/readers/dataAccessCandidates.js';
export { extractLoopCallSites, extractLoopQueryRawCandidates, extractDataAccessCallCandidates, DEFAULT_DATA_ACCESS_CONFIG, isQueryBuilderShape, extractOrmTables, builderWriteVerb, hasOrmFilterShape, parameterBoundToStatementType, isPromiseAllMember, COLLECTION_TRANSFORM_METHODS, isSafeDynamicPart, isPrepareAssignedToVariable } from '../../languages/readers/dataAccessCandidates.js';
export type { LoopCallSite, DataAccessAnalyzerConfig } from '../../languages/readers/dataAccessCandidates.js';

export interface DatabaseCall {
  type: string;
  /** The resolved method/property name, or null when the callee shape cannot be
   *  walked to a name (no method name — never a guessed one). */
  method: string | null;
  file: string;
  line: number;
  column: number;
  tables: string[];
  /** The query statement's own text (the candidate node's text, comments
   *  stripped) — query-scoped for filter/write-verb detection. NOT the whole
   *  file: the old `analyzeQuery` read two unrelated queries in one file as one
   *  statement. */
  queryText: string;
  hasOrganizationFilter: boolean;
  /** True when the query carries a limiting clause (WHERE/HAVING/LIMIT) —
   *  broader than the tenant-isolation org filter, used for the performance
   *  `unfiltered-query` rule. */
  hasFilter: boolean;
  /** Spec 70 R2 — AST-derived SQL facts, parsed from the call's static SQL
   *  argument. Each is absent (false / empty / null) when the corpus named no
   *  dialect or the argument failed to parse: that is `cannot-fire`, not a
   *  negative verdict. */
  isWrite: boolean;
  isMassWrite: boolean;
  isUpsert: boolean;
  isRawInsert: boolean;
  insertColumns: string[] | null;
  insertTable?: string | null;
  sqlWhereColumns: string[] | null;
  hasParameterizedQuery: boolean;
  hasSqlInjectionRisk: boolean;
  /** True when the injection risk is defended (manual quote-escaping) rather
   *  than raw unescaped interpolation — downgrades the finding to high. */
  sqlEscaped: boolean;
  /** Enclosing function name for stable fingerprinting (Spec 18 Gap 2). */
  enclosingFunction?: string;
  /** Spec 69 R3 — the resolved WHERE predicate when the `.where(...)` spreads a
   *  local array binding (`and(...conditions)`); null/undefined otherwise. */
  resolvedWhere?: ResolvedWhere;
  /** Spec 70 R1.2 — the handle verdict from `identifyHandle` (`handle` with its
   *  `via`, or `unproven` with its reason). Present only when the call was
   *  admitted through handle identification; absent for shape-only / ORM /
   *  tagged-template / variable-assignment candidates. A `not-handle` site is
   *  rejected at admission and never reaches a DatabaseCall. */
  handleVerdict?: HandleVerdict;
}

/**
 * The single admission seam for a candidate node: resolve its handle-ness through
 * `identifyHandle` (Spec 70 R1.2) and return the tri-state verdict, or `null`
 * when the node is not a query-shaped DB/ORM call in the TypeScript family.
 *
 * The candidate *filter* (a DB/ORM method, or a provenanced wrapper name) is
 * query-shape vocabulary — the same surface `isDBMethodCall` admitted — not a
 * handle test. Handle-ness is decided once, here: a `handle` verdict admits the
 * site (carrying `via`); `not-handle` rejects it; `unproven` admits it *as
 * unproven* (carrying the reason) so downstream rules see the site and report
 * `cannot-fire` rather than never seeing it. Admission is tri-state, not boolean.
 */
function handleVerdictForCall(
  node: ASTNode,
  scan: DataAccessScanContext,
): HandleVerdict | null {
  const { adapter, sourceCode, config, provenanceContext, handleEnv } = scan;
  if (!provenanceContext) return null;

  // Go: declaration resolution runs through Go's own binding/import environment
  // (provenance seed + bindings + imports), routed through the same
  // `identifyHandle` seam. `classifyGoRootIdentifier` checks the provenance seed
  // first, so a cross-file-resolved `db *sql.DB` proves `handle`; the seed also
  // carries the receiver's package, so an unrecognized import stays `unproven`
  // (cannot-fire) rather than being guessed `not-handle` (Spec 70 R4).
  if (adapter.name === 'go') {
    return goHandleVerdictForCall(node, scan);
  }

  if (!handleEnv) return null;

  // A template literal is admitted via the call whose argument it is.
  const callNode = isTemplateLiteral(node, adapter) ? enclosingCallOf(node, adapter) : node;
  if (!callNode || !isFunctionCall(callNode, adapter)) return null;

  // A constructor call (`new Pool()`) is an instantiation — how a handle is
  // *created* — not a data-access call itself. Its provenanced constructor
  // proves the *binding* (`const db = new Pool()`); the constructor expression
  // is never a query site, so admit nothing here. (Spec 70 R4)
  if (callNode.type === 'new_expression') return null;

  const callee = getCallExpressionCallee(callNode, adapter);
  if (!callee) return null;

  const dialect =
    resolveSiteDialect(callNode, adapter, sourceCode, provenanceContext) ??
    config.dialect ?? null;

  const facts = (): Parameters<typeof identifyHandle>[1] => ({
    imports: new Map(),
    typeAnnotations: new Map(),
    bindings: new Map(),
    withinFileProvenance: new Map(),
    sqlDialect: dialect,
    resolution: { dialect: 'ts', env: handleEnv },
  });

  // Bare-identifier call (`query(…)` / `d1(…)`): admit a provenanced wrapper or a
  // type-annotated handle (`const query: D1Database = …`), and let `identifyHandle`
  // decide handle / not-handle / unproven on the one entry point. A truly unbound
  // name (an ambient global like `someFunction`) is rejected here — not because its
  // name proves non-handle, but because its SQL argument must not be allowed to
  // *prove* handle-ness (R3) on a name with no DB signal at all. The candidate
  // filter is a DB/ORM *shape* test (provenance or an explicit type annotation),
  // never a handle decision.
  if (callee.type === 'identifier') {
    const name = adapter.getNodeText(callee, sourceCode);
    if (!name) return null;
    const binding = handleEnv.bindings.get(name);
    const isProvenanced = provenanceContext.dbProvenanced.has(name);
    const isTypeAnnotated =
      !!binding &&
      (binding.kind === 'variable' || binding.kind === 'field' || binding.kind === 'parameter') &&
      !!binding.typeText;
    // A named import from a manifest DB package (`import { eq } from
    // 'drizzle-orm'`) is a DB *signal* even when the name isn't a handle — it
    // must reach `identifyHandle` so it can be proven `not-handle`, not dropped
    // here on the negative for want of evidence (Spec 70 — a site that stops
    // being reported has to be proven not-a-handle).
    const isDbPackageImport =
      !!binding && binding.kind === 'import' && handleTypesForPackage(binding.source ?? '') !== undefined;
    if (!isProvenanced && !isTypeAnnotated && !isDbPackageImport) return null;
    return identifyHandle(
      {
        format: 'typescript',
        root: name,
        receiver: name,
        method: name,
        sqlArgument: extractStaticSql(callNode, adapter, sourceCode),
        thisField: false,
      },
      facts(),
    );
  }

  if (callee.type !== 'member_expression' && callee.type !== 'selector_expression') {
    return null;
  }

  const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!method) return null;
  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return null;
  const sqlArg = extractStaticSql(callNode, adapter, sourceCode);
  const thisRooted = receiverIsThisRooted(callee, adapter);
  // Candidacy is the package discriminant — the receiver root's disposition, not
  // the method name (`join` is `Array.prototype.join` and also `SQL JOIN`). A
  // call is query-shaped when its receiver resolves handle/unproven, OR its
  // argument is a static SQL literal (which `identifyHandle`'s sql-argument arm
  // can prove). A provably non-DB receiver (JS global, primitive, Node builtin)
  // with no static SQL is rejected here. A `this.<field>` root is a field
  // reference, not an ambient global, so it stays `unproven` (admitted) rather
  // than dropped as a phantom global.
  if (sqlArg === null && !isDbShapedRoot(root, handleEnv, { thisField: thisRooted })) return null;
  const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode) ?? root;

  return identifyHandle(
    {
      format: 'typescript',
      root,
      receiver,
      method,
      sqlArgument: sqlArg,
      thisField: thisRooted,
    },
    facts(),
  );
}

/**
 * The Go arm of the admission seam: resolve a Go `selector_expression` call
 * (`db.Query(…)`) through `identifyHandle` with Go's own resolution environment,
 * instead of abstaining. Candidacy is a string-resolvable argument with a
 * query-shaped-method backstop for the no-argument case; handle-ness is then
 * decided once by the seam (`handle` via provenance seed, `unproven` via an
 * unrecognized package, `not-handle` via a non-DB binding), never by a name list
 * here.
 */
function goHandleVerdictForCall(
  node: ASTNode,
  scan: DataAccessScanContext,
): HandleVerdict | null {
  const { adapter, sourceCode, config } = scan;
  const goEnv = goEnvAt(node, scan);
  if (!goEnv) return null;
  if (!isFunctionCall(node, adapter)) return null;

  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || callee.type !== 'selector_expression') return null;

  const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!method) return null;
  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return null;
  const resultOf = goCallOnResult(callee);
  if (resultOf && goCallValue(resultOf.receiver, resultOf.method, goEnv) === 'not-handle') return null;
  const sqlArg = extractGoStaticSql(node, adapter, sourceCode, goEnv);
  // Candidacy is the package discriminant — the receiver root's disposition, not
  // the method name. A call is query-shaped when its receiver resolves
  // handle/unproven, OR its argument is SQL (which `identifyHandle`'s
  // sql-argument arm can prove). A provably non-DB receiver is rejected even so.
  const receiver = getMemberExpressionReceiver(callee, adapter, sourceCode) ?? root;
  if (goRootRejected(root, receiver, goEnv, sqlArg)) return null;

  return identifyHandle(
    {
      format: 'go',
      root,
      receiver,
      method,
      sqlArgument: sqlArg,
      thisField: false,
    },
    {
      imports: new Map(),
      typeAnnotations: new Map(),
      bindings: new Map(),
      withinFileProvenance: new Map(),
      sqlDialect: config.dialect ?? null,
      resolution: { dialect: 'go', env: goEnv },
    },
  );
}

/**
 * Predicate for the node-discovery pass of extractDatabaseCalls.  A node is a
 * candidate when it is a DB/ORM-method call whose receiver is handle-or-unproven,
 * a tagged-template SQL call, a variable assignment holding SQL-shaped text
 * (Spec 17 R2 — content scanning is removed in favour of provenance), or a
 * query-builder chain discovered by shape (Spec 68 Thing 2, #312).
 */
function isDbCallCandidate(
  node: ASTNode,
  scan: DataAccessScanContext,
  tagNames: readonly string[] = SQL_TAG_NAMES,
): boolean {
  const { adapter, sourceCode, vendor } = scan;

  // Spec 70 R1.2: a DB/ORM-method call whose receiver resolves handle-or-unproven.
  // `not-handle` (e.g. lodash `get`) and `null` (not query-shaped) are rejected.
  const verdict = handleVerdictForCall(node, scan);
  if (verdict !== null && verdict.kind !== 'not-handle') return true;

  // A query-builder chain is discovered by shape, not receiver name.
  if (isQueryBuilderShape(node, adapter, sourceCode, vendor.prismaVerbs)) {
    return true;
  }

  // Tagged-template SQL is a data-access call by tag name — no provenance needed.
  if (isTaggedTemplateSqlCall(node, adapter, sourceCode, tagNames)) {
    return true;
  }

  // Variable assignment whose RHS is a static string/template literal — the
  // string parses as a statement or it does not (Spec 70 R2 site #4, obviated):
  // the candidate check is now the presence of a static literal, and
  // `buildDatabaseCall` parses it. No SQL-keyword content scan here.
  if (isVariableAssignment(node, adapter)) {
    return extractStaticSql(node, adapter, sourceCode) !== null;
  }

  return false;
}

/**
 * Deduplicate discovered candidate nodes by line, preferring the most specific
 * node (a template literal over a variable declaration) when several share a line.
 */
function dedupeCandidateNodes(nodes: ASTNode[], adapter: LanguageAdapter): ASTNode[] {
  const nodesByLine = new Map<number, ASTNode[]>();
  nodes.forEach(node => {
    const line = node.location.start.line;
    if (!nodesByLine.has(line)) {
      nodesByLine.set(line, []);
    }
    nodesByLine.get(line)!.push(node);
  });

  const uniqueNodes: ASTNode[] = [];
  nodesByLine.forEach(nodesOnLine => {
    if (nodesOnLine.length === 1) {
      uniqueNodes.push(nodesOnLine[0]);
    } else {
      // Prefer template literals over variable declarations
      const templateLiteral = nodesOnLine.find(n => isTemplateLiteral(n, adapter));
      if (templateLiteral) {
        uniqueNodes.push(templateLiteral);
      } else {
        uniqueNodes.push(nodesOnLine[0]);
      }
    }
  });

  return uniqueNodes;
}

/** The explicit lowercased column list of a raw-SQL INSERT/REPLACE, or null for
 *  a positional INSERT (`INSERT INTO t VALUES (…)`, no column list). Mirrors
 *  sqlAst's `insertColumns` but preserves the null-vs-empty distinction the
 *  tenant-predicate rule needs.
 * @param sqlAst - The parsed SQL statement to read the column list from.
 * @returns The lowercased explicit column list, or `null` for a positional
 *   insert or a non-INSERT/REPLACE statement. */
export function rawInsertColumnsFromAst(sqlAst: SqlAst): string[] | null {
  if (sqlAst.type !== 'insert' && sqlAst.type !== 'replace') return null;
  // No column list → null (unknown which columns are set), distinct from [].
  if (!Array.isArray((sqlAst as { columns?: unknown }).columns)) return null;
  return insertColumns(sqlAst).map((c) => c.toLowerCase());
}

/**
 * Classify a single candidate node into a DatabaseCall, or null when it does not
 * look like a DB-related query.
 */
function buildDatabaseCall(
  node: ASTNode,
  ast: AST,
  scan: DataAccessScanContext,
): DatabaseCall | null {
  const { adapter, sourceCode, config, provenanceContext, vendor } = scan;
  const nodeText = stripComments(adapter.getNodeText(node, sourceCode));
  if (!nodeText || nodeText.trim().length < 10) return null;

  // Skip when a call_expression like db.prepare(`...`) is rediscovered via
  // its template argument (path 2) — the template string is the precise target.
  if (shouldSkipCallForTemplateArg(node, adapter)) return null;

  // The candidate's static SQL argument (unquoted), or null when it has none
  // or is dynamically interpolated.
  const sqlArg = extractStaticSql(node, adapter, sourceCode);

  // Spec 70 R2 — parse the static SQL once and derive every SQL-content fact from
  // the AST. The dialect is per-call-site (Spec 70): `pool.query(…)` where `pool`
  // resolves to `pg` parses as postgres even in a repo that also names `mysql2`;
  // the repo-level detection result is only the fallback when the receiver
  // doesn't resolve to a single-dialect package. R2 does not condition parsing on
  // proving the dialect, so when none resolves the static SQL is still attempted
  // under {@link DEFAULT_SQL_DIALECT}; a literal that parses yields its facts, and
  // only a genuine parse failure (under the resolved dialect, or the default with
  // the dialect undetermined) leaves the facts absent (`cannot-fire`).
  const siteDialect = resolveSiteDialect(node, adapter, sourceCode, provenanceContext);
  const dialect = siteDialect ?? config.dialect ?? null;
  const parsed = sqlArg !== null ? parseSql(sqlArg, dialect ?? DEFAULT_SQL_DIALECT) : null;
  const sqlOk = parsed && parsed.ok ? parsed : null;

  // DDL statements (CREATE/ALTER/DROP/USE) are schema definition, not a
  // row-level data-access query: they carry no rows to filter and no tenant
  // predicate to check. A variable assignment holding a migration body
  // (`const up = \`CREATE TABLE …\``) must not surface as a data-access call —
  // schema is read separately by the `.sql` visitor and Durable Object DDL.
  // Interpolated DDL still parses to null here, so this guard only excludes
  // *static* schema definitions and leaves the injection surface untouched.
  if (sqlOk && isDdlStatementKind(sqlOk.kind)) return null;

  const isOrmCall = isOrmPattern(nodeText);
  const tagNames = config.sqlTagNames ?? SQL_TAG_NAMES;
  // A tagged-template SQL call (`sql\`…\`` / `this.sql\`…\``) is a SQL query by
  // tag name, whether its template is static or interpolated. Its static body
  // parses normally; an interpolated body is `cannot-fire` on the SQL facts but
  // is still the injection surface sql-injection-risk (site #11) reads.
  const isTaggedSqlCall = isTaggedTemplateSqlCall(node, adapter, sourceCode, tagNames);
  // A call is a SQL candidate when its static argument parsed as a statement, or
  // it sits in a SQL position — a handle-or-unproven receiver, a query-builder
  // chain, or a tagged template — regardless of whether its argument is static or
  // dynamically interpolated. A parse-failed static argument in a SQL position is
  // `cannot-fire` (facts absent), never silently dropped. (Spec 70 R2 — the
  // keyword name-list gate `containsSQLKeywords` is deleted from this decision: it
  // dropped keyword-less SQL like `PRAGMA`/`VACUUM`/`ANALYZE` that provenance
  // already establishes as SQL, the opposite of honest `cannot-fire`.)
  //
  // Spec 70 R1.2 — handle-ness is decided once, by `identifyHandle`, and the site
  // is admitted on the tri-state verdict: `handle` and `unproven` both admit (the
  // latter carrying its reason, recorded on the call below); only `not-handle`
  // rejects. `null` means "not a query-shaped DB/ORM call", not "not a handle" —
  // a type-annotated `db: D1Database` with a dynamic template argument now stays
  // visible instead of being dropped before the rules can see it.
  const handleVerdict = handleVerdictForCall(node, scan);
  // Item B (reissued) — a Prisma object-form site whose verb set cannot be
  // confirmed (no generated `.prisma/client`) is `unproven` with that reason. It
  // only fills a *null* handle verdict (no resolution evidence); a definitive
  // `handle`/`not-handle` from declaration resolution always wins.
  const prismaVerdict = isPrismaObjectForm(node, adapter, sourceCode, vendor.prismaVerbs);
  const effectiveHandleVerdict: HandleVerdict | null = handleVerdict
    ?? (prismaVerdict.kind === 'prisma-unproven'
      ? { kind: 'unproven', reason: prismaVerdict.reason }
      : null);
  const handleAdmits = effectiveHandleVerdict !== null && effectiveHandleVerdict.kind !== 'not-handle';
  const isSqlPosition = handleAdmits || isQueryBuilderShape(node, adapter, sourceCode, vendor.prismaVerbs);
  const isSqlQuery = sqlOk !== null || isSqlPosition || isTaggedSqlCall;

  if (!isSqlQuery && !isOrmCall) return null;

  const sqlAstNode = sqlOk ? sqlOk.ast : null;
  const builderVerb = sqlAstNode ? null : builderWriteVerb(node, adapter, sourceCode);

  // Tables: SQL relations from the AST ∪ ORM-shaped references from the node.
  const sqlTables = sqlAstNode ? extractTableNames(sqlAstNode) : [];
  const ormTables = isOrmCall ? extractOrmTables(node, adapter, sourceCode, config, vendor) : [];
  const tables = [...new Set([...sqlTables, ...ormTables])];

  // Row-limiting filter: SQL WHERE/HAVING/LIMIT from the AST, or the ORM chain
  // shape when there is no SQL to walk.
  const facts = sqlAstNode ? whereFacts(sqlAstNode) : null;
  const hasFilter = (facts
    ? (facts.hasWhere && !facts.whereIsTautology) || facts.hasHaving || facts.hasLimit
    : false)
    || (isOrmCall && hasOrmFilterShape(node, adapter, sourceCode));

  const hasOrgFilter = hasOrganizationFilter(nodeText, config);

  const security = withRuleTiming('sql-injection-risk', () =>
    judgeQuerySecurity(readQuerySqlEvidence(node, nodeText, ast, scan, sqlArg ?? extractGoSentSqlText(node, adapter))));

  // Spec 70 R4 — a sql-injection finding asserts the receiver is actually a DB
  // handle. `unproven` (resolution reached a declaration whose origin it cannot
  // tie to a database client, e.g. a Worker env binding like `D1Database`) is
  // `cannot-fire`: the site stays visible but no vulnerability is asserted. Only
  // a proven `handle` — a parsed SQL argument (R3) or a package in the manifest
  // (R4) — fires. A type name proves nothing under criterion 9, so there is no
  // type-annotation signal to consult.
  const injectionRisk = security.injectionRisk && effectiveHandleVerdict?.kind === 'handle';

  const callType = classifyCallType(isSqlQuery, isOrmCall);

  return {
    type: callType,
    method: extractMethodName(node, adapter, sourceCode),
    file: ast.filePath,
    line: node.location.start.line,
    column: node.location.start.column,
    tables,
    queryText: nodeText,
    hasOrganizationFilter: hasOrgFilter,
    hasFilter,
    isWrite: sqlAstNode ? isWriteStatement(sqlAstNode) : builderVerb !== null,
    isMassWrite: sqlAstNode ? isMassWriteStatement(sqlAstNode) : builderVerb === 'update',
    isUpsert: sqlAstNode
      ? isUpsertStatement(sqlAstNode) || sqlOk?.conflictClauseTruncated === true
      : false,
    isRawInsert: sqlAstNode ? (sqlAstNode.type === 'insert' || sqlAstNode.type === 'replace') : false,
    insertColumns: sqlAstNode ? rawInsertColumnsFromAst(sqlAstNode) : null,
    sqlWhereColumns: sqlAstNode ? [...whereColumnRefs(sqlAstNode)] : null,
    hasParameterizedQuery: security.parameterized,
    hasSqlInjectionRisk: injectionRisk,
    sqlEscaped: security.escaped,
    enclosingFunction: enclosingIdentity(node, adapter, ast.filePath),
    resolvedWhere: resolveWhereBinding(node, sourceCode, adapter) ?? undefined,
    handleVerdict: effectiveHandleVerdict ?? undefined,
  };
}

/**
 * Classify a SQL/ORM candidate as a broad call-type label: `sql` for a raw SQL
 * query, `orm` for a query-builder-shaped call, `unknown` otherwise. This is a
 * non-decision label (no rule reads it); the receiver's DB provenance — resolved
 * separately — is what decides whether the call is a data-access violation.
 */
function classifyCallType(isSqlQuery: boolean, isOrmCall: boolean): string {
  if (isSqlQuery) return 'sql';
  if (isOrmCall) return 'orm';
  return 'unknown';
}

/**
 * Extract database calls from AST
 */
function extractDatabaseCalls(
  ast: AST,
  scan: DataAccessScanContext,
): DatabaseCall[] {
  const { adapter, config } = scan;
  const tagNames = config.sqlTagNames ?? SQL_TAG_NAMES;
  const allNodes = adapter.findNodes(ast, {
    custom: (node) => isDbCallCandidate(node, scan, tagNames),
  });

  const uniqueNodes = dedupeCandidateNodes(withoutHeldStatementAssignments(allNodes, adapter), adapter);

  const calls: DatabaseCall[] = [];
  for (const node of uniqueNodes) {
    const call = buildDatabaseCall(node, ast, scan);
    if (call) calls.push(call);
  }

  return calls;
}

/** Compute the next stable violation symbol key for a (function, method) pair. */
function nextSymbol(
  fnName: string,
  method: string,
  symbolOrdinals: Map<string, number>,
): string {
  const baseSymbol = `${fnName}:${method}`;
  const ordinal = (symbolOrdinals.get(baseSymbol) ?? 0) + 1;
  symbolOrdinals.set(baseSymbol, ordinal);
  return ordinal > 1 ? `${baseSymbol}:${ordinal}` : baseSymbol;
}

/**
 * One loop-query candidate: a loop whose body issues a DB call, with every
 * signal the finding needs pre-computed. The `loop-queries` producer projects
 * this into its fact; the legacy `checkLoopQueries` maps it to a violation.
 */
export interface LoopQueryCandidate {
  file: string;
  line: number;
  column: number;
  symbol: string;
  loopLine: number;
  depth: number;
}

/**
 * R4.1: the candidate-collection half of `checkLoopQueries`, factored out so the
 * `loop-queries` producer projects the same loop→query candidates without
 * producing violations. Dedup (one candidate per loop, anchored at the first
 * query) and the LLM/queue suppression live here — they need the AST.
 */
function collectLoopQueryCandidates(
  ast: AST,
  scan: DataAccessScanContext,
): LoopQueryCandidate[] {
  const { adapter, sourceCode, vendor } = scan;
  const candidates: LoopQueryCandidate[] = [];

  // Spec 21: provenance-gated detection of database calls.
  const dbNodes = adapter.findNodes(ast, {
    custom: (node) => isDbCallNode(node, scan),
  });

  const reported = new Set<string>();
  const loopOrdinals = new Map<string, number>();

  // §13.1: functions/methods this file invokes inside a `db.transaction(fn)`
  // callback have their writes already batched by the caller's transaction (see
  // the helper) — provided their statements were prepared outside the loop.
  const transactionWrappedFunctions = collectTransactionWrappedFunctions(ast, adapter, sourceCode);

  for (const node of dbNodes) {
    // A DB call and its template-literal SQL argument both satisfy isDbCallNode —
    // the call via provenance, the literal via the template-literal branch — so one
    // query site (`db.prepare(`…`)`) would otherwise emit two findings, one at the
    // call line and one at the SQL line. Collapse to the call node: it is always
    // present when its literal is (isDbCallNode only admits a literal whose
    // enclosing call is itself provenanced), so skipping the literal loses nothing.
    if (isTemplateLiteral(node, adapter)) continue;

    const nodeText = adapter.getNodeText(node, sourceCode);
    if (!nodeText || nodeText.trim().length < 10) continue;

    // Spec 52 R1 — skip statement construction (prepare/bind with no eager call);
    // an eager call or a prepare chained into one still fires.
    if (isStatementConstructionOnly(node, adapter, sourceCode, vendor)) continue;

    // Spec 52 R1 (extension) — skip SQL-string construction inside a query
    // compiler: an ORM builder method (e.g. `aggregate`) on an unprovenanced
    // `this` whose result is accumulated via `.push(...)` returns a string
    // fragment, not a query result (knex `sql.push(...this.aggregate(stmt))`).
    if (isSqlStringConstruction(node, adapter, sourceCode, vendor)) continue;

    const loopInfo = findEnclosingLoop(node, adapter, sourceCode);
    if (!loopInfo) continue;
    // The file's dialect is known here, so the batch question is answered in place.
    const sqlArg = handleCallSiteIdentity(node, scan).sqlArg;
    const dialect = resolveSiteDialect(node, adapter, sourceCode, scan.provenanceContext) ?? scan.config.dialect ?? DEFAULT_SQL_DIALECT;
    if (!repeatsPerItem(loopPasses(node, loopInfo.loops, adapter, sourceCode), statementIsABatch(sqlArg, dialect))) continue;

    // §13.3 (for-of-iterable discriminator): a DB call in the iterable/header of
    // a `for…of` loop — `for (const c of loadCatalog())` where `loadCatalog`
    // memoizes a single `indexHandle.query` — is evaluated once to produce the
    // iterated array, then the body iterates it in memory. That is not
    // per-iteration I/O, so it is not an N+1 — the same subject-vs-callback
    // distinction `isIteratorCallback` draws for `db.all().map(…)`. (A DB call in
    // the *body* still fires; only the header position is exempted.)
    if (isForOfIterableDbCall(node, loopInfo.loopNode, adapter)) {
      continue;
    }

    // §13.1 (hoisted-reuse discriminator): a prepared statement executed inside a
    // loop is not an N+1 when the statement is prepared *outside* the loop — the
    // loop re-runs one compiled statement with bound parameters, which is exactly
    // the "batch the queries" remediation the finding would prescribe, so flagging
    // it is a false positive. Two shapes of "prepared outside the loop" are
    // recognized, both keyed on the *prepare* (a relation between two located
    // facts), never on a property of the call shape:
    //   (1) transaction-batched — the loop is enclosed by a single
    //       `db.transaction(fn)` callback (lexically, or via a helper invoked
    //       inside it), so every write defers to one commit;
    //   (2) hoisted re-run without a transaction — the loop re-runs a statement
    //       object prepared outside it (`const stmt = db.prepare(…);
    //       for (…) stmt.run(x)` or `stmt.bind(x).run()`). The in-loop call must
    //       be a member call whose base identifier is bound to a `.prepare()`
    //       result declared *outside* the loop (see `isHoistedStatementReRun`).
    // Both require the loop body to NOT `.prepare(...)` per iteration — a loop that
    // still calls `.prepare(...)` re-prepares every pass and remains a genuine N+1,
    // so it keeps firing. Crucially, shape (2) does NOT key on "no SQL string
    // argument": an ORM builder chain (`db.select().from(…).where(…)`,
    // `prisma.user.findUnique({ where: … })`) and a connection call whose SQL is a
    // hoisted variable both carry no SQL literal, yet the builder is a genuine
    // per-iteration N+1 and the receiver is not prepare-bound, so neither is a
    // statement re-run — they keep firing. (A per-iteration
    // `db.transaction(() => …)` *inside* the loop also still fires — that does not
    // wrap the loop, and each iteration commits separately.)
    const enclosingFnName = findEnclosingFunctionIdentity(
      loopInfo.loopNode,
      adapter,
      ast.filePath,
    ).name;
    const transactionEnclosesLoop =
      isInsideDbTransaction(loopInfo.loopNode, adapter, sourceCode) ||
      (enclosingFnName !== null && transactionWrappedFunctions.has(enclosingFnName));
    const preparesInLoop = loopBodyContainsPrepare(loopInfo.loopNode, adapter, sourceCode);
    const hoistedReuse =
      !preparesInLoop &&
      (transactionEnclosesLoop ||
        isHoistedStatementReRun(node, loopInfo.loopNode, adapter, sourceCode, vendor));
    if (hoistedReuse) {
      continue;
    }

    // §13.2 (per-batch binding discriminator): a DB call whose bound parameters
    // are a *spread of a collection-derived expression* (a `.slice()`/`.map()`/
    // chunk of the iterated set) executes one statement per batch, not per row —
    // a chunked `id IN (…)` write is not an N+1 at any chunk size. Only a scalar
    // or property read off a single loop element (`run(row.id)`) is per-row. See
    // `bindsBatchArgument`.
    if (bindsBatchArgument(node, loopInfo.loopNode, adapter, sourceCode, vendor)) {
      continue;
    }

    // R4.1 (Spec 46): LLM-pipeline discriminator. A loop whose body invokes an
    // LLM/agent (embedding, model completion, corpus extraction) is an intentional
    // *sequential pipeline* — its per-item DB calls are persistence steps gated by
    // rate limits and per-item crash-recovery, not a batchable N+1. Batching or
    // joining would regress those semantics, so suppress the finding rather than
    // emit an unfixable `severe`.
    if (loopBodyContainsLlmCall(loopInfo.loopNode, adapter, sourceCode)) continue;

    // R4.1 (queue consumer): a loop whose body acks/nacks/retries the message it
    // iterates over is a queue consumer, not a batchable N+1. Each message is an
    // independent job that must ack/retry in isolation, so batching or joining the
    // per-iteration queries would break the retry contract — suppress the finding.
    if (loopBodyContainsMessageLifecycleCall(loopInfo.loopNode, adapter, sourceCode)) continue;

    // R4.1: one finding per *loop*, not per query — an N+1 is a property of the
    // loop, so a loop issuing several queries is still one violation (defect #51).
    // Key on the loop node's start byte offset so distinct loops (including
    // nested ones) never collapse, while every query in the same loop dedups to
    // the first. The finding anchors to that first query's location below.
    const dedupKey = String(loopInfo.loopNode.range[0]);
    if (reported.has(dedupKey)) continue;
    reported.add(dedupKey);

    const sym = nextSymbol(enclosingIdentity(node, adapter, ast.filePath), 'loop-query', loopOrdinals);

    // Anchor to the resolved callee, not the raw node. For `await db.prepare(…)
    // .bind(…).all<T>(…)` tree-sitter emits an OUTER call_expression at the `await`
    // keyword (its function is an await_expression wrapping the chain) alongside the
    // inner call at `db`. Parent-before-child traversal hands the outer node to this
    // loop first, so the caret would land on `await` instead of the query. Resolving
    // the callee (which already recurses through await_expression) re-anchors to the
    // `db` receiver; for every non-await shape the callee starts at the same column
    // as the node, so nothing else moves.
    const anchor = getCallExpressionCallee(node, adapter) ?? node;

    candidates.push({
      file: ast.filePath,
      line: anchor.location.start.line,
      column: anchor.location.start.column,
      symbol: sym,
      loopLine: loopInfo.loopNode.location.start.line,
      depth: loopInfo.depth,
    });
  }

  return candidates;
}

/**
 * R4.1: Determine if a node is a database call expression.
 * Spec 21: provenance-based detection (conjunctive guard — never name alone).
 *
 * Spec 70 R3/R4: handle-ness is decided once, by `identifyHandle` (via
 * `handleVerdictForCall`); only a proven `handle` — a parsed SQL argument (R3)
 * or a package in the manifest (R4) — is a DB node for the loop walk. `unproven`
 * is `cannot-fire` (visible, never a finding), so a `map.delete()` / `set.join()`
 * on an unresolved receiver does not read as a DB call inside a loop.
 *
 * The legacy `dbPatterns` substring fallback (a call whose *text* contained
 * `select`/`insert`/`delete`/…) is deleted, not fixed: `buildDataAccessScan`
 * always provides a provenance context (`mode` defaults to `'hybrid'`), so the
 * no-context / `names`-mode arm was unreachable in a default run. Without
 * provenance there is no honest handle verdict, so the node is not a DB call.
 *
 * @param node the candidate call node to classify
 * @param scan the data-access scan context (adapter, source, provenance)
 * @returns true when the node's handle verdict is `handle`
 */
export function isDbCallNode(
  node: ASTNode,
  scan: DataAccessScanContext,
): boolean {
  const { provenanceContext } = scan;

  if (provenanceContext && provenanceContext.mode !== 'names') {
    const verdict = handleVerdictForCall(node, scan);
    return verdict !== null && verdict.kind === 'handle';
  }

  return false;
}

function buildDataAccessScan(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config: DataAccessAnalyzerConfig | undefined,
  vendorSurfaces?: VendorSurfaces,
): DataAccessScanContext {
  const finalConfig = { ...DEFAULT_DATA_ACCESS_CONFIG, ...config };
  const detectionMode: DetectionMode = finalConfig.detection?.mode ?? 'hybrid';
  const seedProvenance = (config as any)?._receiverProvenance as
    | Map<string, ProvenanceEvidence>
    | undefined;
  const provenanceContext = buildProvenanceContext(ast, adapter, sourceCode, {
    mode: detectionMode,
    dbBindingNames: finalConfig.dbBindingNames,
    dbWrapperNames: finalConfig.dbWrapperNames,
    seedProvenance,
    // Spec 70 criterion 8 — thread the corpus's dialect so R3 proves a receiver
    // whose (now-deleted) type annotation was its only signal, and so wrapper
    // detection (detectDbWrappers) sees the proven receiver in helper bodies.
    sqlDialect: finalConfig.dialect ?? null,
  });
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

/**
 * Spec 68 §3.2 — the `data-access-calls` FileProcessor extraction, factored out
 * of `analyzeWithFacts` so the phase-model producer can obtain the per-file
 * resolved calls synchronously (the analyzer method is `async` but does no real
 * awaits — its body is entirely synchronous). Returns the `DatabaseCall[]` the
 * missing-org-filter / unfiltered-query / sql-injection-risk rules read, with no
 * violation production and no side effects. Config is the §10 tuning surface;
 * omitted here, the extraction runs on {@link DEFAULT_DATA_ACCESS_CONFIG}.
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param config The data-access analyzer config (defaults when omitted).
 * @returns The database calls extracted from the file.
 */
export function extractDataAccessCalls(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config?: DataAccessAnalyzerConfig,
): DatabaseCall[] {
  return extractDatabaseCalls(ast, buildDataAccessScan(ast, adapter, sourceCode, config));
}

/**
 * Extract the loop-query candidates (loops whose body issues a DB call) as the
 * serializable `LoopQueryCandidate[]` the `loop-queries` producer projects. The
 * candidate set is exactly what `checkLoopQueries` reduces to findings, computed
 * on the same provenance context — so detection parity holds by construction,
 * not by re-implementation. Config is the §10 tuning surface; omitted here, the
 * extraction runs on {@link DEFAULT_DATA_ACCESS_CONFIG}.
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @param config The data-access analyzer config (defaults when omitted).
 * @returns The loop-query candidates extracted from the file.
 */
export function extractLoopQueries(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  config?: DataAccessAnalyzerConfig,
): LoopQueryCandidate[] {
  return collectLoopQueryCandidates(ast, buildDataAccessScan(ast, adapter, sourceCode, config));
}
