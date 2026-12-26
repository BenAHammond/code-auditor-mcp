/**
 * The data-access candidate scan's per-language seam: the DataAccessSyntax
 * interface each language implements, the handle-identity shape both arms
 * return, and the call-site helpers they share. The Go and TypeScript
 * implementations live in go/dataAccessSyntax.ts and
 * typescript/dataAccessSyntax.ts; readers/dataAccessCandidates.ts picks one
 * from a table keyed by language.
 */
import type { ASTNode, LanguageAdapter, AST } from '../types.js';
import type { GoCallOnResult } from '../../facts/dataAccess.js';
import type { DataAccessScanContext } from './dataAccessCandidates.js';
import type { PackageResolutionEnv } from '../provenance/packageBindings.js';
import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';

/** The handle-verdict identity of `handleVerdictForCall`'s `CallSite` — the
 *  enclosing-call callee for a template, the node's own callee otherwise — captured
 *  raw-side so the corpus producer re-folds `identifyHandle` over the re-derived
 *  `dbProvenanced`. `sqlArg` is `extractStaticSql(callNode)` (the verdict's
 *  sql-argument source); `siteReceiver` is the raw nullable `getMemberExpressionReceiver`
 *  of the callee (the `resolveSiteDialect` member arm's input, distinct from
 *  `receiver` which is `receiver ?? root`). */
export interface HandleCallSiteIdentity {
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

/** The identity of a node that is no database call site: every field null (`calleeType: null` is what the corpus fold reads), `thisField` false, `scope` 0. */
export const NULL_HANDLE_IDENTITY: HandleCallSiteIdentity = {
  calleeType: null, name: null, root: null, receiver: null, method: null,
  thisField: false, thisHeritage: null, sqlArg: null, siteReceiver: null, scope: 0, resultOf: null,
};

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
  // Tagged templates carry the literal as a direct child of the call (no
  // argument list), but they are admitted separately by `isTaggedTemplateSqlCall`,
  // never through this path — a literal not directly in the argument list is not
  // a positional SQL argument.
  const list = adapter.getParent(node);
  const call = list && adapter.getParent(list);
  if (!call) return null;
  const isArgument = adapter.callArguments(call).some((a) => a.range[0] === node.range[0] && a.range[1] === node.range[1]);
  return isArgument ? call : null;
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
  for (let access = adapter.memberAccess(current); access; access = adapter.memberAccess(current)) current = access.object;
  return adapter.isSelfReference(current);
}

/**
 * The function node a node sits in.
 * @param node - Any node.
 * @param adapter - The file's language adapter.
 * @returns The nearest enclosing function or method (as the adapter's isFunction / isMethod judge it), or null at the program root.
 */
export function findEnclosingFunctionNode(
  node: ASTNode,
  adapter: LanguageAdapter,
): ASTNode | null {
  let current: ASTNode | null = node;
  while (current) {
    if (adapter.isFunction(current) || adapter.isMethod(current)) return current;
    current = adapter.getParent(current);
  }
  return null;
}

/** What the data-access candidate scan asks of a language. */
export interface DataAccessSyntax {
  /** The `format` the candidate facts carry. */
  format: 'go' | 'typescript';
  /** Hook: the package-scoped receiver environment (bindings, imports, provenance)
   *  a language whose bindings span a package resolves through; absent when the
   *  language's receivers resolve within the file. */
  packageEnv?(ast: AST, adapter: LanguageAdapter, sourceCode: string, provenance: ReadonlyMap<string, ProvenanceEvidence>): PackageResolutionEnv;
  /** The call's static SQL text, or null. */
  staticSql(node: ASTNode, scan: DataAccessScanContext): string | null;
  /** Whether a member/selector call's receiver root may be a database handle. */
  admitsReceiver(node: ASTNode, callee: ASTNode, root: string, sqlArg: string | null, scan: DataAccessScanContext): boolean;
  /** The call site's handle identity, or the null identity when a structural gate fails. */
  handleIdentity(node: ASTNode, scan: DataAccessScanContext): HandleCallSiteIdentity;
  /** The source span of the one statement the call runs through a variable it names (`q := "…"` then `db.Query(q)`), or null. */
  heldSqlSpan(node: ASTNode, adapter: LanguageAdapter): readonly [number, number] | null;
  /** Every SQL text the call may send through a variable it names, joined, or null: evidence the call carries SQL when no single statement reads. */
  sentSqlText(node: ASTNode, adapter: LanguageAdapter): string | null;
  /** The call's SQL template (placeholders kept), or null. */
  sqlTemplate(node: ASTNode, adapter: LanguageAdapter): string | null;
  /** Whether an interpolated SQL string is recorded as a skeleton (template literals). */
  interpolationSkeletons: boolean;
  /** Whether a reviewed suppression in this language's syntax covers a SQL
   *  splice: on the statement holding the call, or a statement that builds
   *  one of the unproven values (`sites`: the call, then each value's node). */
  reviewedSqlSplice(sites: readonly ASTNode[], lines: readonly string[]): boolean;
  /** Where each bound value comes from, and the enclosing function's parameters. */
  bindings(node: ASTNode, adapter: LanguageAdapter): BindingsOfCall;
}

/** Where the values a database call binds come from (see
 *  DataAccessCallCandidate.bindArgOrigins / bindOriginCalls / enclosingParameters). */
export interface BindingsOfCall {
  bindArgOrigins?: (number[] | null)[];
  bindOriginCalls?: Record<number, string>;
  bindArgTexts?: string[];
  enclosingParameters?: string[];
}
