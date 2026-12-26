/**
 * Go's arm of the data-access candidate scan: static SQL read through the
 * file's resolution environment, receivers admitted by classifying the
 * selector chain (a struct field, an imported package, a proven handle),
 * the selector call's handle identity, SQL templates and bind origins.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { GoCallOnResult } from '../../facts/dataAccess.js';
import type { DataAccessScanContext } from '../readers/dataAccessCandidates.js';
import { NULL_HANDLE_IDENTITY } from '../readers/dataAccessSyntax.js';
import type { BindingsOfCall, DataAccessSyntax, HandleCallSiteIdentity } from '../readers/dataAccessSyntax.js';
import { getCallExpressionCallee, extractMemberExpressionProperty, getMemberExpressionReceiver } from '../provenance/provenance.js';
import { resolveReceiverRoot } from '../provenance/receiverRoot.js';
import { extractGoStaticSql, extractGoSqlTemplate, goHeldSqlSpan, extractGoSentSqlText } from './goStaticSql.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { GoResolutionEnv } from './goResolution.js';
import { goEnclosingScope, classifyGoSelector, classifyGoRootIdentifier, isGoNonDbStdlibRoot, buildGoBindingEnv, buildGoImportMap } from './goResolution.js';
import { goBindOrigins, goEnclosingParameters } from './goBindOrigins.js';
import { goSecurityReviewed, GOSEC_SQL_RULES } from './goNolint.js';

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
  return scan.packageEnv && { ...scan.packageEnv, scope: goEnclosingScope(node, scan.adapter) };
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

/**
 * Where each value a Go query call binds comes from, and the enclosing
 * function's parameters (see goBindArgOrigins / goEnclosingParameters).
 * @param node - The candidate call node.
 * @param adapter - The file's language adapter.
 * @returns The bind-argument origins and enclosing parameters, each present only when read; `{}` for a node that is not a call.
 */
export function goBindings(node: ASTNode, adapter: LanguageAdapter): BindingsOfCall {
  if (adapter.getNodeType(node) !== 'call_expression') return {};
  const raw = getRawNode(node);
  // `q(…).Scan(&v)`: the bound values are q's, not Scan's destinations.
  const callee = raw.childForFieldName('function');
  const operand = callee?.type === 'selector_expression' ? callee.childForFieldName('operand') : null;
  const query = operand?.type === 'call_expression' ? operand : raw;
  const bound = goBindOrigins(query);
  const parameters = goEnclosingParameters(raw);
  return {
    ...(bound ? { bindArgOrigins: bound.origins } : {}),
    ...(bound && Object.keys(bound.calls).length > 0 ? { bindOriginCalls: bound.calls } : {}),
    ...(bound ? { bindArgTexts: bound.texts } : {}),
    ...(parameters ? { enclosingParameters: parameters } : {}),
  };
}

/**
 * Go selector arm of the handle identity (goHandleVerdictForCall).
 * @param node - The call node; Go SQL is always a call's argument.
 * @param scan - The file's data-access scan context.
 * @returns The selector call's identity (root, receiver, method, SQL argument, scope, the call it is made on the result of), or NULL_HANDLE_IDENTITY when it is not a selector call or its root is ruled out as a database handle.
 */
export function goHandleIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity {
  const { adapter, sourceCode } = scan;
  if (node.type !== 'call_expression') return NULL_HANDLE_IDENTITY;
  const callee = getCallExpressionCallee(node, adapter);
  if (!callee || callee.type !== 'selector_expression') return NULL_HANDLE_IDENTITY;
  const method = extractMemberExpressionProperty(callee, adapter, sourceCode);
  if (!method) return NULL_HANDLE_IDENTITY;
  const root = resolveReceiverRoot(callee, adapter, sourceCode);
  if (root === null) return NULL_HANDLE_IDENTITY;
  const sqlArg = extractGoStaticSql(node, adapter, sourceCode, scan.packageEnv);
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

/** Go statements a gosec directive is written above or beside. */
const GO_STATEMENTS = new Set([
  'short_var_declaration', 'assignment_statement', 'expression_statement', 'var_declaration',
  'const_declaration', 'return_statement', 'if_statement', 'go_statement', 'defer_statement',
]);

/**
 * The 1-based first line of the statement holding `node`, where gosec reports
 * it and a team writes `#nosec` (a multi-line concatenation is covered by a
 * directive above its first line).
 * @param node Any node inside a statement.
 * @returns The statement's first line, or the node's own when none encloses it.
 */
function goStatementLine(node: ASTNode): number {
  let raw = getRawNode(node);
  while (raw.parent && !GO_STATEMENTS.has(raw.type)) raw = raw.parent;
  return (GO_STATEMENTS.has(raw.type) ? raw : getRawNode(node)).startPosition.row + 1;
}

/** Go's data-access syntax: the candidate scan picks it for files whose language is go. */
export const GO_DATA_ACCESS: DataAccessSyntax = {
  format: 'go',
  // Go receivers resolve through the package's bindings and imports.
  packageEnv: (ast, adapter, sourceCode, provenance) => ({
    provenance,
    bindings: buildGoBindingEnv(ast, adapter, sourceCode),
    imports: buildGoImportMap(ast, adapter),
    adapter,
    sourceCode,
  }),
  staticSql: (node, scan) => extractGoStaticSql(node, scan.adapter, scan.sourceCode, scan.packageEnv),
  admitsReceiver: (node, callee, root, sqlArg, scan) =>
    !goRootRejected(root, getMemberExpressionReceiver(callee, scan.adapter, scan.sourceCode) ?? root, goEnvAt(node, scan), sqlArg),
  handleIdentity: goHandleIdentity,
  heldSqlSpan: goHeldSqlSpan,
  sentSqlText: extractGoSentSqlText,
  sqlTemplate: extractGoSqlTemplate,
  interpolationSkeletons: false,
  reviewedSqlSplice: (sites, lines) => sites.some((site) => goSecurityReviewed(lines, goStatementLine(site), GOSEC_SQL_RULES)),
  bindings: goBindings,
};
