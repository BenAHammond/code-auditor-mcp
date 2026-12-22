/**
 * The data-access candidate scan's per-language seam: the DataAccessSyntax
 * interface each language implements, the handle-identity shape both arms
 * return, and the call-site helpers they share. The Go and TypeScript
 * implementations live in go/dataAccessSyntax.ts and
 * typescript/dataAccessSyntax.ts; readers/dataAccessCandidates.ts picks one
 * from a table keyed by language.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { GoCallOnResult } from '../../facts/dataAccess.js';
import type { DataAccessScanContext } from './dataAccessCandidates.js';
import type { extractGoSqlTemplate } from '../provenance/sqlLiteral.js';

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
 * The function node a node sits in.
 * @param node - Any node.
 * @param adapter - The file's language adapter.
 * @returns The nearest enclosing function_declaration, function_expression, arrow_function or method_definition, or null at the program root.
 */
export function findEnclosingFunctionNode(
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

/** What the data-access candidate scan asks of a language. */
export interface DataAccessSyntax {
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
  /** Whether a reviewed suppression in this language's syntax covers a SQL
   *  splice: on the statement holding the call, or a statement that builds
   *  one of the unproven values (`sites`: the call, then each value's node). */
  reviewedSqlSplice(sites: readonly ASTNode[], lines: readonly string[]): boolean;
  /** Where each bound value comes from, and the enclosing function's parameters. */
  bindings(node: ASTNode, adapter: LanguageAdapter): { bindArgOrigins?: (number[] | null)[]; enclosingParameters?: string[] };
}
