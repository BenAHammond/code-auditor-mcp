/**
 * TypeScript / JavaScript arm of the data-access candidate scan: static SQL
 * from string and template arguments, receivers admitted by their handle
 * environment (including `this.<field>` through the class's base type), and
 * the identifier / member handle identity (a template resolves to its
 * enclosing call).
 */
import type { ASTNode } from '../types.js';
import type { DataAccessScanContext } from '../readers/dataAccessCandidates.js';
import { NULL_HANDLE_IDENTITY, enclosingCallOf, receiverIsThisRooted, findEnclosingFunctionNode } from '../readers/dataAccessSyntax.js';
import type { DataAccessSyntax, HandleCallSiteIdentity } from '../readers/dataAccessSyntax.js';
import { getCallExpressionCallee, extractMemberExpressionProperty, getMemberExpressionReceiver } from '../provenance/provenance.js';
import { resolveReceiverRoot, findEnclosingClassHeritage } from '../provenance/receiverRoot.js';
import { isDbShapedRoot } from '../../core/provenance/rootClassification.js';
import { extractStaticSql, isTemplateLiteral } from '../provenance/sqlLiteral.js';

/**
 * TypeScript identifier and member arms of the handle identity; a template
 * resolves to the call whose argument it is.
 * @param node - The call or SQL template.
 * @param scan - The file's data-access scan context.
 * @returns The call site's identity (callee shape, root, receiver, method, SQL argument, `this` heritage), or NULL_HANDLE_IDENTITY when a structural gate fails (a `new`, an unnamed callee, a root that is not DB-shaped and carries no SQL).
 */
export function tsHandleIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity {
  const { adapter, sourceCode } = scan;
  const callNode = isTemplateLiteral(node, adapter) ? enclosingCallOf(node, adapter) : node;
  if (!callNode || (callNode.type !== 'call_expression' && callNode.type !== 'new_expression')) return NULL_HANDLE_IDENTITY;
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

/** TypeScript / JavaScript data-access syntax, and the scan's default for a language without its own. */
export const TS_DATA_ACCESS: DataAccessSyntax = {
  format: 'typescript',
  staticSql: (node, scan) => extractStaticSql(node, scan.adapter, scan.sourceCode),
  admitsReceiver: (_node, callee, root, sqlArg, scan) =>
    sqlArg !== null || (!!scan.handleEnv && isDbShapedRoot(root, scan.handleEnv, { thisField: receiverIsThisRooted(callee, scan.adapter) })),
  handleIdentity: tsHandleIdentity,
  heldSqlSpan: () => null,
  sentSqlText: () => null,
  sqlTemplate: () => null,
  interpolationSkeletons: true,
  // No TypeScript suppression syntax is honoured for SQL splices yet.
  reviewedSqlSplice: () => false,
  bindings: () => ({}),
};
