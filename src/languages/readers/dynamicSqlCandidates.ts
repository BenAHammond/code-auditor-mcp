/**
 * Dynamic SQL candidates: SQL text assembled from values (template
 * interpolation, concatenation, Go fmt/strings building) that no bind
 * parameter carries, with the names each unproven part rests on. Read per
 * file; the dynamic-sql rule and the injection checks judge them.
 */

import { goDynamicSqlCall } from '../go/goSqlSafety.js';
import { GO_DATA_ACCESS } from '../go/dataAccessSyntax.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { findEnclosingFunctionIdentity, functionIdentityLabel } from '../functionIdentity.js';
import type { AST, LanguageAdapter, ASTNode } from '../types.js';

/** Regexes for dangerous query/execute call sites (global flag for iteration). */
const DANGEROUS_SQL_PATTERNS: RegExp[] = [
  /query\s*\(\s*`[^`]*\$\{[^}]+\}[^`]*`/g,
  /query\s*\(\s*['"][^'"]*['"]?\s*\+/g,
  /execute\s*\(\s*['"][^'"]*['"]?\s*\+/g,
];

// Go reads its candidates from the AST (goDynamicSqlCall), not these patterns.

/** Whether one node's range lies within another's. */
const within = (inner: ASTNode, outer: ASTNode): boolean =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

/**
 * True when `node` lies in a string literal or comment rather than in code. An
 * interpolated value (`${…}`) is code again: a climb that enters a literal
 * through one of its interpolations stops there.
 */
function isInsideText(node: ASTNode | null, adapter: LanguageAdapter): boolean {
  let from: ASTNode | null = null;
  for (let n: ASTNode | undefined = node ?? undefined; n; from = n, n = n.parent) {
    if (adapter.isComment(n)) return true;
    if (adapter.isStringLiteral(n)) {
      const entered = from;
      const values = adapter.interpolatedValues(n) ?? [];
      return !(entered && values.some((v) => within(v, entered) || within(entered, v)));
    }
  }
  return false;
}

/**
 * One dynamic-SQL-construction candidate: a dangerous query/execute call site
 * that survived the parameterized-query and taint-safety filters. The
 * serializable projection the `dynamic-sql` fact carries and the
 * `dynamic-sql-construction` rule reads — `symbol` is the stable per-file key
 * (the legacy finding's `functionName`), `enclosingFn` the bare function label
 * the message interpolates.
 */
export interface DynamicSqlCandidate {
  file: string;
  line: number;
  column: number;
  enclosingFn: string;
  symbol: string;
  /** Go: names from sibling files of the package the site is safe given, if
   *  every one is a package-level `const` there (settled corpus-side). */
  siblingConstants?: readonly string[];
  /** Go: the spliced values the file could not prove safe (for the message),
   *  each with the package names that would settle it. */
  unproven?: readonly { readonly text: string; readonly given?: readonly string[] }[];
}

/** Bundled inputs for the per-match injection check. */
interface InjectionCheckContext {
  ast: AST;
  adapter: LanguageAdapter;
  sourceCode: string;
  symbolOrdinals: Map<string, number>;
}

/**
 * Evaluate a single dangerous-pattern match: skip parameterized queries and
 * taint-safe dynamic strings, else produce a dynamic-sql-construction candidate.
 */
function collectInjectionMatch(ctx: InjectionCheckContext, match: RegExpExecArray): DynamicSqlCandidate | null {
  const { ast, adapter, sourceCode, symbolOrdinals } = ctx;

  const location = offsetToLocation(sourceCode, match.index, { line: 1, column: 1 });

  // Find enclosing function from the AST at this position
  const node = findClosestNodeAt(ast.root, location, adapter);
  // `query(` written inside a string or comment (a doc sample, a help text) is
  // text, not a call: nothing is concatenated at run time.
  if (isInsideText(node, adapter)) return null;
  const callNode = findEnclosingCallExpression(node, adapter);

  // Parameterized queries pass a bound-params argument (`query(sql, params)`).
  // When the matched literal's enclosing call carries a second argument, the
  // interpolated `${...}` segments are compile-time clauses whose `?`
  // placeholders are bound by that argument — not an injection vector.  This is
  // checked at the *call* level (two source forms below), not by looking for a
  // comma immediately after the match: a *nested* template fragment inside the
  // first argument — `query(\`...\${scope ? \` WHERE \${scope.clause}\` : ''}\`,
  // scope?.params)` — ends the regex match at the inner template's backtick, so
  // the `,` lands several characters later and a bare `^\s*,` lookahead misses
  // it.  The data-access reader's readQuerySqlEvidence applies the same signal.
  const afterMatch = sourceCode.slice(match.index + match[0].length);
  if (/^\s*,/.test(afterMatch) || (callNode && callHasBindParams(callNode, adapter, sourceCode))) {
    return null;
  }

  // Taint-aware safety check (Spec 33 Item 11a): clear the finding when the
  // query argument's dynamic parts are all provably safe. The naive regex
  // cannot tell trusted-DDL interpolation (`query(\`CREATE TABLE ${name}...\`)`
  // with a constant/sanitized name) from raw-input interpolation, so the
  // distinction is delegated to the adapter's dynamic-string safety analysis
  // (isSafeInterpolation / resolveLocalConstant) — the same signal the
  // data-access analyzer already trusts for sql-injection-risk.
  if (callNode && isAllDynamicPartsSafe(callNode, ast, adapter, sourceCode)) {
    return null;
  }

  // Safe given other files (an imported validator): the rule settles it.
  const candidate = dynamicSqlCandidate(ctx, node, location);
  const siblingConstants = callNode ? unsafePartsDependencies(callNode, ast, adapter, sourceCode) : [];
  return siblingConstants.length > 0 ? { ...candidate, siblingConstants } : candidate;
}

/**
 * The names under which a dynamic query argument's unproven parts are safe,
 * as the adapter's `siblingConstantDependencies` reports them, or `[]` when
 * some part is unsafe whatever other files hold.
 *
 * @param callNode The query call.
 * @param ast The parsed file AST.
 * @param adapter The language adapter.
 * @param sourceCode The raw source text.
 * @returns The names, sorted, or `[]`.
 */
function unsafePartsDependencies(
  callNode: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): readonly string[] {
  if (!adapter.siblingConstantDependencies || !adapter.getDynamicParts || !adapter.isSafeInterpolation) return [];
  const names = new Set<string>();
  for (const part of adapter.getDynamicParts(callNode, sourceCode)) {
    if (!part.node || adapter.isSafeInterpolation(part.node, ast, sourceCode)) continue;
    const deps = adapter.siblingConstantDependencies(part.node, ast, sourceCode);
    if (!deps) return [];
    for (const d of deps) names.add(d);
  }
  return [...names].sort();
}

/** A dynamic-SQL candidate at `location`, labelled by its enclosing function
 *  with a per-file ordinal so each one's symbol is stable. */
function dynamicSqlCandidate(
  ctx: InjectionCheckContext,
  node: ASTNode | null,
  location: { line: number; column: number },
): DynamicSqlCandidate {
  const { ast, adapter, symbolOrdinals } = ctx;
  const enclosingFn = node ? functionIdentityLabel(findEnclosingFunctionIdentity(node, adapter, ast.filePath)) : 'top-level';
  const baseSymbol = `${enclosingFn}:dynamic-sql-construction`;
  const ordinal = (symbolOrdinals.get(baseSymbol) ?? 0) + 1;
  symbolOrdinals.set(baseSymbol, ordinal);
  const symbol = ordinal > 1 ? `${baseSymbol}:${ordinal}` : baseSymbol;
  return { file: ast.filePath, line: location.line, column: location.column, enclosingFn, symbol };
}

/** Go's dynamic-SQL candidates, from the AST: every database call whose SQL
 *  argument is built from a value not proven safe (see goDynamicSqlCall),
 *  except one under a reviewed gosec suppression (`#nosec G202 -- why`). */
function collectGoDynamicSqlCandidates(ctx: InjectionCheckContext): DynamicSqlCandidate[] {
  const { ast, adapter } = ctx;
  const out: DynamicSqlCandidate[] = [];
  let lines: string[] | undefined;
  for (const call of adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null })) {
    const site = goDynamicSqlCall(getRawNode(call));
    if (!site) continue;
    if (GO_DATA_ACCESS.reviewedSqlSplice([call], lines ??= ctx.sourceCode.split('\n'))) continue;
    // tree-sitter positions are 0-based; findings are 1-based.
    const at = site.method.startPosition;
    const candidate = dynamicSqlCandidate(ctx, call, { line: at.row + 1, column: at.column + 1 });
    const withUnproven = site.unproven.length > 0 ? { ...candidate, unproven: site.unproven } : candidate;
    out.push(site.siblingConstants.length > 0 ? { ...withUnproven, siblingConstants: site.siblingConstants } : withUnproven);
  }
  return out;
}

/**
 * Detect potential SQL injection in query/execute calls.
 *
 * @param ast The parsed file AST.
 * @param adapter The language adapter for the file's syntax.
 * @param sourceCode The raw source text.
 * @returns SQL-injection violations.
 */
export function collectDynamicSqlCandidates(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string
): DynamicSqlCandidate[] {
  const candidates: DynamicSqlCandidate[] = [];
  const ctx: InjectionCheckContext = {
    ast,
    adapter,
    sourceCode,
    symbolOrdinals: new Map<string, number>(),
  };

  const ownReader = DYNAMIC_SQL_READERS[adapter.name];
  if (ownReader) return ownReader(ctx);

  for (const pattern of DANGEROUS_SQL_PATTERNS) {
    // Clone regex to reset state (global regexes track lastIndex)
    const re = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(sourceCode)) !== null) {
      const candidate = collectInjectionMatch(ctx, match);
      if (candidate) candidates.push(candidate);
    }
  }

  return candidates;
}

/**
 * Walk up from a node to the enclosing call_expression, if any.  Used by
 * checkSQLInjection to map a regex match location back to the query(...)/
 * execute(...) call whose string argument is under test.
 */
function findEnclosingCallExpression(
  node: ASTNode | null,
  adapter: LanguageAdapter
): ASTNode | null {
  let current = node;
  while (current) {
    if (adapter.callTarget(current) !== null) return current;
    current = adapter.getParent(current);
  }
  return null;
}

/** True when the call expression carries a second argument — the bound-params
 *  argument of a parameterized `query(sql, params)` / `execute(sql, params)`.
 *  Mirrors the argument-count signal `isWrapperFunctionWithBindParams` uses. */
function callHasBindParams(callNode: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean {
  const realArgs = adapter.callArguments(callNode);
  // Go's `…Context` variants take a context.Context before the SQL, so bound
  // values start one argument later.
  const callee = adapter.getChildren(callNode)[0];
  const leadingContext = callee !== undefined && /Context$/.test(adapter.getNodeText(callee, sourceCode)) ? 1 : 0;
  return realArgs.length - leadingContext >= 2;
}

/**
 * True when a dynamic query/execute string argument is provably safe to embed
 * in SQL — every interpolated sub-part is a compile-time constant, quote-escaped
 * sanitizer, safe ternary/array-join, or guard-validated parameter.  Mirrors
 * UniversalDataAccessAnalyzer.isSafeDynamicPart (minus its config-driven
 * sanitizer allowlist, which checkSQLInjection has no config for); used to
 * clear trusted-DDL false positives (Spec 33 Item 11a).
 */
function isAllDynamicPartsSafe(
  callNode: ASTNode,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string
): boolean {
  // No dynamic-string capability → cannot prove safety → keep the legacy hit.
  if (!adapter.isDynamicStringConstruction || !adapter.getDynamicParts) {
    return false;
  }
  // A non-dynamic argument (plain string literal) has no interpolation.
  if (!adapter.isDynamicStringConstruction(callNode)) return true;

  const parts = adapter.getDynamicParts(callNode, sourceCode);
  if (parts.length === 0) return true;

  for (const part of parts) {
    // Prefer the adapter's cross-function safety analysis — it clears quote-escape
    // sanitizers, safe ternaries/array-joins, safe local helper calls, and
    // guard-validated parameters, and subsumes the static-constant check.
    if (part.node && adapter.isSafeInterpolation) {
      if (!adapter.isSafeInterpolation(part.node, ast, sourceCode)) return false;
      continue;
    }
    // Fallback for adapters without isSafeInterpolation: resolve identifiers
    // to compile-time constants only.
    if (part.isIdentifier) {
      const resolved = part.node && adapter.resolveLocalConstant
        ? adapter.resolveLocalConstant(part.node, ast, sourceCode)
        : null;
      if (!(resolved && resolved.isStatic)) return false;
      continue;
    }
    // Non-identifier expression with no safety analysis → cannot prove safe.
    return false;
  }
  return true;
}

/**
 * Convert a character offset to a line/column location.
 *
 * @param sourceCode The source text the offset is relative to.
 * @param offset The character offset.
 * @param base Fallback location returned when offset is out of range.
 * @returns The 1-based line/column for the offset.
 */
export function offsetToLocation(
  sourceCode: string,
  offset: number,
  base: { line: number; column: number }
): { line: number; column: number } {
  if (offset < 0 || offset >= sourceCode.length) return base;
  const before = sourceCode.substring(0, offset);
  const lineOffset = before.split('\n').length - 1;
  const lastNewline = before.lastIndexOf('\n');
  const column = lastNewline >= 0 ? offset - lastNewline : offset + 1;
  // offset is absolute in sourceCode — lineOffset is 0-based, so +1 gives
  // the correct 1-based line. base.line is the fallback guard only.
  return { line: lineOffset + 1, column };
}

/**
 * SQL statement keyword patterns that mark a query. Shared by the standalone
 * SQL-keyword pass and the `.exec`-body probe so the two can never drift. A
 * bare `UPDATE` keyword is counted, but not the `DO UPDATE` / `KEY UPDATE`
 * clause of an upsert (`INSERT … ON CONFLICT … DO UPDATE` /
 * `INSERT … ON DUPLICATE KEY UPDATE`) — that clause is part of the one INSERT
 * statement, not a second query (Spec 52 R2).
 */
export const SQL_QUERY_PATTERNS: ReadonlyArray<{ keyword: string; pattern: RegExp }> = [
  { keyword: 'SELECT', pattern: /SELECT\s+/gi },
  { keyword: 'INSERT', pattern: /INSERT(?:\s+OR\s+(?:IGNORE|REPLACE))?\s+INTO|REPLACE\s+INTO/gi },
  { keyword: 'UPDATE', pattern: /(?<!DO\s)(?<!KEY\s)UPDATE\s+/gi },
  { keyword: 'DELETE', pattern: /DELETE\s+FROM/gi },
];

/** Number of SQL-statement keyword occurrences a text slice contains.
 *
 * @param text The text slice to count SQL keywords over.
 * @returns The number of SQL-statement keyword occurrences.
 */
export function countSqlKeywordOccurrences(text: string): number {
  let count = 0;
  for (const { pattern } of SQL_QUERY_PATTERNS) {
    const matches = text.match(pattern);
    if (matches) count += matches.length;
  }
  return count;
}

/**
 * Find the nearest AST node at a source location — walks the tree looking
 * for the deepest node that contains the given line/column.
 *
 * @param root The AST root node.
 * @param location The target line/column.
 * @param adapter The language adapter for the file's syntax.
 * @returns The deepest node containing the location, or null.
 */
export function findClosestNodeAt(
  root: ASTNode,
  location: { line: number; column: number },
  adapter: LanguageAdapter
): ASTNode | null {
  let best: ASTNode | null = null;
  let bestDepth = -1;

  const walk = (node: ASTNode, depth: number) => {
    const start = node.location.start;
    const end = node.location.end;

    // Check if node contains the location
    if (
      (start.line < location.line ||
        (start.line === location.line && start.column <= location.column)) &&
      (end.line > location.line ||
        (end.line === location.line && end.column >= location.column))
    ) {
      if (depth > bestDepth) {
        best = node;
        bestDepth = depth;
      }
      if (node.children) {
        for (const child of node.children) {
          walk(child, depth + 1);
        }
      }
    }
  };

  walk(root, 0);
  return best;
}

/** Languages with their own dynamic-SQL reader; any other is scanned with the shared patterns. */
const DYNAMIC_SQL_READERS: Readonly<Record<string, typeof collectGoDynamicSqlCandidates>> = { go: collectGoDynamicSqlCandidates };
