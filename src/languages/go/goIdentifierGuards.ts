/**
 * Guards that prove a Go value is identifier text before it is used, so it can
 * be spliced into SQL as a name:
 *
 * - a negated match against an identifier-only pattern, at the top level of
 *   the function: `if !re.MatchString(x) { return … }`;
 * - a failed call to a validator of the package, a function that returns a
 *   non-nil error whenever an argument fails such a match:
 *   `if err := checkNames(x); err != nil { return err }`.
 *
 * A validator declared in another file of the package is left to the package
 * as a token (`checkNames()?0`), settled by {@link validatorTokenVerdict}.
 */

import { admitsOnlyIdentifierText } from '../identifierPattern.js';
import {
  callArguments,
  calleeText,
  enclosingFunction,
  isGoStringLiteral,
  literalText,
  sourceFile,
  unparen,
  type GoSyntaxNode,
} from './goSyntax.js';

/** What the guard readers need from outside the function they read. */
export interface GuardContext {
  /** Every expression assigned to the name an identifier uses, or null when
   *  they cannot be seen (see goNameValues). */
  readonly nameValues: (use: GoSyntaxNode) => GoSyntaxNode[] | null;
  /** When present, a validator declared in no function of this file is
   *  assumed to check, and its token is recorded here for the package. */
  readonly pending?: Set<string>;
}

/** A parameter of a function: its name, and whether it is variadic. */
interface ParameterSlot {
  readonly name: string | null;
  readonly variadic: boolean;
}

/**
 * Is this value checked, earlier in its function and at the top level of its
 * body, by a guard that leaves the function unless the value is identifier
 * text? The value is a name (`table`) or a field path (`t.Name`,
 * `opts.Schema`). Neither the path nor any prefix of it (`t`) may be assigned
 * or redeclared after the guard, so the checked value is the one used.
 *
 * @param use An `identifier` or `selector_expression` node: where the value is used.
 * @param ctx Name resolution, and the package tokens to record.
 * @param path The value's path when it is not `use`'s own (a write of `opts`
 *   whose `.Schema` is the value asked about); defaults to `use`'s path.
 * @returns True when a guard proves the value is identifier text.
 */
export function checkedAgainstIdentifierPattern(use: GoSyntaxNode, ctx: GuardContext, path: string | null = fieldPath(use)): boolean {
  const fn = enclosingFunction(use);
  const body = fn?.childForFieldName('body');
  if (!fn || !body || !path) return false;
  const prefixes = path.split('.').map((_, i, parts) => parts.slice(0, i + 1).join('.'));
  // One walk of the body for every guard: the latest write of each prefix.
  const latest = latestAssignments(body, prefixes);
  return enclosingBlocks(use, body).flatMap((block) => guardsOf(statementsOf(block), path)).some((guard) =>
    guard.type === 'if_statement' && guard.endIndex <= use.startIndex &&
    !prefixes.some((p) => (latest.get(p) ?? -1) >= guard.endIndex) && rejectsUnmatched(guard, path, ctx));
}

/**
 * Is a range variable an element of a slice that an earlier loop checked
 * element by element? `for _, w := range xs { if !re.MatchString(w) { return … } }`
 * followed, in the same or an enclosing block, by `for _, v := range xs { … v … }`:
 * every `v` is an element the guard let through, provided `xs` (and any prefix
 * of its path) is neither assigned nor element-written from the checking loop
 * to the using one, and `v` is not reassigned inside its loop. The checking
 * loop must leave the function (`return`, `panic`) on a bad element; one that
 * only `continue`s leaves the element in the slice.
 *
 * @param use An `identifier` node: where the value is used.
 * @param ctx Name resolution, and the package tokens to record.
 * @returns True when every element the variable can hold was checked.
 */
export function rangeOverCheckedElements(use: GoSyntaxNode, ctx: GuardContext): boolean {
  if (use.type !== 'identifier') return false;
  const fn = enclosingFunction(use);
  const body = fn?.childForFieldName('body');
  const loop = body ? elementRangeBinding(use, body) : null;
  if (!body || !loop) return false;
  const loopBody = loop.statement.childForFieldName('body');
  if (!loopBody || assignedIn(loopBody, use.text)) return false;
  return enclosingBlocks(loop.statement, body).some((block) => statementsOf(block).some((st) =>
    st.type === 'for_statement' && st.endIndex <= loop.statement.startIndex &&
    checksEveryElement(st, loop.slice, ctx) && !sliceWritten(body, loop.slice, st.startIndex, loop.statement.startIndex)));
}

/** The value a variable holds at a use, read from one earlier write. */
export interface WholeWrite {
  /** The assigned expression, or the call whose result `index` is assigned. */
  readonly value: GoSyntaxNode;
  /** The result position for a multi-value call (`k, err := f(k)`); null when
   *  `value` is the assigned expression itself. */
  readonly index: number | null;
}

/**
 * The write whose value `use` reads: the closest earlier statement, in the
 * use's block or an enclosing one, that assigns the whole variable
 * (`k = f(k)`, `k, err := clean(k)`). Null when the name is written again
 * before the use, is written inside a loop that contains the use but not the
 * write (a later iteration reads that value), has its address taken, or the
 * function uses `goto`, or no such statement exists.
 *
 * @param use An identifier read.
 * @returns The value it holds there, or null.
 */
export function lastWholeWrite(use: GoSyntaxNode): WholeWrite | null {
  if (use.type !== 'identifier') return null;
  const body = enclosingFunction(use)?.childForFieldName('body');
  if (!body || /\bgoto\b/.test(writeIndex(body).text.slice(body.startIndex, body.endIndex)) || addressTaken(body, use.text)) return null;
  for (const block of enclosingBlocks(use, body)) {
    const before = statementsOf(block).filter((st) => st.endIndex <= use.startIndex);
    for (let i = before.length - 1; i >= 0; i--) {
      const st = before[i];
      const write = wholeWriteOf(st, use.text);
      const end = st.endIndex;
      if (!write) {
        if (writesVariable(st, use.text)) return null; // a partial or conditional write
        continue;
      }
      if (writtenBetween(body, use.text, end, use.startIndex)) return null;
      if (loopsAround(use, st).some((loop) => writesVariable(loop, use.text))) return null;
      return write;
    }
  }
  return null;
}

/** `name = x` / `name, err := f()` as a whole-variable write of `name`. */
function wholeWriteOf(st: GoSyntaxNode, name: string): WholeWrite | null {
  if (st.type !== 'assignment_statement' && st.type !== 'short_var_declaration') return null;
  if (st.type === 'assignment_statement' && st.childForFieldName('operator')?.text !== '=') return null;
  const left = st.childForFieldName('left')?.namedChildren ?? [];
  const right = st.childForFieldName('right')?.namedChildren ?? [];
  const i = left.findIndex((l) => unparen(l).type === 'identifier' && unparen(l).text === name);
  if (i < 0) return null;
  if (right.length === left.length) return { value: right[i], index: null };
  if (right.length === 1 && unparen(right[0]).type === 'call_expression') return { value: unparen(right[0]), index: i };
  return null;
}

/** Is `name` written by a statement lying wholly inside [from, to)? */
function writtenBetween(body: GoSyntaxNode, name: string, from: number, to: number): boolean {
  // A node wholly inside [from, to) writes `name` exactly when a write site does.
  const lo = Math.max(from, body.startIndex);
  const hi = Math.min(to, body.endIndex);
  const index = writeIndex(body);
  return sitesWithin(index.assigns.get(name), lo, hi) || sitesWithin(index.stores.get(name), lo, hi);
}

/** The `for` statements containing `use` but not `write`. */
function loopsAround(use: GoSyntaxNode, write: GoSyntaxNode): GoSyntaxNode[] {
  const out: GoSyntaxNode[] = [];
  for (let n = use.parent; n; n = n.parent) {
    if (n.type === 'for_statement' && !(write.startIndex >= n.startIndex && write.startIndex < n.endIndex)) out.push(n);
  }
  return out;
}

/** Does anything in a subtree write `name` or one of its elements
 *  (`name = …`, `name[i] = …`, `name++`, `for name := range`, `var name`)? */
function writesVariable(root: GoSyntaxNode, name: string): boolean {
  const index = writeIndex(root);
  return sitesWithin(index.assigns.get(name), root.startIndex, root.endIndex) ||
    sitesWithin(index.stores.get(name), root.startIndex, root.endIndex);
}

/** Is `&name` taken anywhere in a body (a pointer may write it out of sight)? */
function addressTaken(body: GoSyntaxNode, name: string): boolean {
  return sitesWithin(writeIndex(body).addressed.get(name), body.startIndex, body.endIndex);
}

/** Where a statement or expression lies: [start, end) offsets. */
type Site = readonly [number, number];

/**
 * Every write of a syntax tree, by the text written: the statements that
 * assign or declare it (`=`, `:=`, `var`, `++`, `range`), those that store
 * into it or an element of it (`x[i] = …`), the expressions taking its
 * address, and the tree's text. The guard readers ask "is `name` written
 * inside this range?" for every value they judge; reading those answers off
 * one walk replaces a walk of the enclosing function per question.
 */
interface WriteIndex {
  readonly assigns: ReadonlyMap<string, Site[]>;
  readonly stores: ReadonlyMap<string, Site[]>;
  readonly addressed: ReadonlyMap<string, Site[]>;
  readonly text: string;
}

const writeIndexes = new WeakMap<object, WriteIndex>();

/** The write index of `node`'s tree: built once per parse when the node
 *  carries its tree, else from its root on each call. */
function writeIndex(node: GoSyntaxNode): WriteIndex {
  const tree = node.tree;
  let index = tree ? writeIndexes.get(tree) : undefined;
  if (!index) {
    index = buildWriteIndex(sourceFile(node));
    if (tree) writeIndexes.set(tree, index);
  }
  return index;
}

function buildWriteIndex(root: GoSyntaxNode): WriteIndex {
  const assigns = new Map<string, Site[]>();
  const stores = new Map<string, Site[]>();
  const addressed = new Map<string, Site[]>();
  const add = (into: Map<string, Site[]>, name: string, n: GoSyntaxNode) => {
    const list = into.get(name);
    if (list) list.push([n.startIndex, n.endIndex]);
    else into.set(name, [[n.startIndex, n.endIndex]]);
  };
  const stored = (t: GoSyntaxNode): string | null => {
    let x = unparen(t);
    while (x.type === 'index_expression' || x.type === 'slice_expression') x = unparen(x.childForFieldName('operand') ?? x);
    return x.type === 'identifier' ? x.text : null;
  };
  const pending: GoSyntaxNode[] = [root];
  while (pending.length > 0) {
    const n = pending.pop() as GoSyntaxNode;
    for (const t of assignmentTargets(n)) add(assigns, unparen(t).text, n);
    const written = n.type === 'assignment_statement' || n.type === 'short_var_declaration'
      ? n.childForFieldName('left')?.namedChildren ?? []
      : (n.type === 'inc_statement' || n.type === 'dec_statement') ? n.namedChildren.slice(0, 1) : [];
    for (const t of written) {
      const name = stored(t);
      if (name !== null) add(stores, name, n);
    }
    if (n.type === 'unary_expression' && n.childForFieldName('operator')?.text === '&') {
      add(addressed, unparen(n.childForFieldName('operand') ?? n).text, n);
    }
    for (const c of n.namedChildren) pending.push(c);
  }
  return { assigns, stores, addressed, text: root.text };
}

/** Does a site lie wholly inside [from, to)? */
function sitesWithin(sites: readonly Site[] | undefined, from: number, to: number): boolean {
  return sites?.some(([start, end]) => start >= from && end <= to) ?? false;
}

/** The `for _, v := range xs` whose element variable `use` reads, innermost
 *  first, with the path of `xs`; null when the name is bound another way. */
function elementRangeBinding(use: GoSyntaxNode, body: GoSyntaxNode): { statement: GoSyntaxNode; slice: string } | null {
  for (let n = use.parent; n && n.startIndex >= body.startIndex; n = n.parent) {
    if (n.type !== 'for_statement') continue;
    const range = n.namedChildren.find((c) => c.type === 'range_clause');
    const vars = range?.childForFieldName('left')?.namedChildren ?? [];
    if (!range || !vars.some((v) => v.text === use.text)) continue;
    const loopBody = n.childForFieldName('body');
    const inBody = loopBody !== null && use.startIndex >= loopBody.startIndex;
    const right = range.childForFieldName('right');
    const slice = right ? fieldPath(right) : null;
    return inBody && vars.length === 2 && vars[1].text === use.text && slice ? { statement: n, slice } : null;
  }
  return null;
}

/** `for _, w := range slice { if !re.MatchString(w) { return … } }`: a loop
 *  over `slice` that leaves the function on any element that is not
 *  identifier text. */
function checksEveryElement(loop: GoSyntaxNode, slice: string, ctx: GuardContext): boolean {
  const range = loop.namedChildren.find((c) => c.type === 'range_clause');
  const right = range?.childForFieldName('right');
  const vars = range?.childForFieldName('left')?.namedChildren ?? [];
  const body = loop.childForFieldName('body');
  if (!body || !right || fieldPath(right) !== slice || vars.length !== 2) return false;
  const element = vars[1].text;
  if (element === '_' || assignedIn(body, element)) return false;
  return guardsOf(statementsOf(body), element).some((g) => g.type === 'if_statement' && rejectsUnmatched(g, element, ctx));
}

/** Is `slice`, a prefix of its path, or one of its elements (`xs[i] = …`)
 *  assigned by a statement starting in [from, to)? */
function sliceWritten(body: GoSyntaxNode, slice: string, from: number, to: number): boolean {
  const prefixes = slice.split('.').map((_, i, parts) => parts.slice(0, i + 1).join('.'));
  const hits = (t: GoSyntaxNode): boolean => {
    const x = unparen(t);
    const path = x.type === 'index_expression' ? fieldPath(x.childForFieldName('operand') ?? x) : fieldPath(x);
    return path !== null && (prefixes.includes(path) || (x.type === 'index_expression' && path === slice));
  };
  const visit = (n: GoSyntaxNode): boolean => {
    if (n.startIndex >= to || n.endIndex <= from) return false;
    const left = n.type === 'assignment_statement' || n.type === 'short_var_declaration' ? n.childForFieldName('left')?.namedChildren ?? [] : [];
    return (n.startIndex >= from && left.some(hits)) || n.namedChildren.some(visit);
  };
  return visit(body);
}

/**
 * The blocks a use sits in, innermost first, up to and including a function
 * body: a guard in any of them that ends before the use runs before it (a
 * check at the top of a loop body guards the rest of that iteration).
 */
function enclosingBlocks(use: GoSyntaxNode, body: GoSyntaxNode): GoSyntaxNode[] {
  const out: GoSyntaxNode[] = [];
  for (let n = use.parent; n; n = n.parent) {
    if (n.type === 'block') out.push(n);
    if (n.startIndex === body.startIndex && n.type === body.type) break;
  }
  return out;
}

/**
 * The statements that may guard `path`: a body's top-level statements, and
 * those inside a top-level `if path != "" { … }` with no `else`. An optional
 * identifier checked only when set is either empty — which splices no text —
 * or checked.
 */
function guardsOf(statements: readonly GoSyntaxNode[], path: string): GoSyntaxNode[] {
  const out: GoSyntaxNode[] = [];
  for (const st of statements) {
    out.push(st);
    if (st.type !== 'if_statement' || st.childForFieldName('alternative') || st.childForFieldName('initializer')) continue;
    const cond = unparen(st.childForFieldName('condition') ?? st);
    if (cond.type !== 'binary_expression' || cond.childForFieldName('operator')?.text !== '!=') continue;
    const left = cond.childForFieldName('left');
    const right = cond.childForFieldName('right');
    const empty = (x: GoSyntaxNode | null) => x !== null && isGoStringLiteral(x) && literalText(x) === '';
    const tested = empty(right) ? left : empty(left) ? right : null;
    if (tested && fieldPath(tested) === path) out.push(...statementsOf(st.childForFieldName('consequence')));
  }
  return out;
}

/**
 * The dotted path a value is read by: `t` for an identifier, `t.Name` or
 * `opts.Inner.Key` for a selector chain rooted at one. Null for anything else
 * (a call result, an index).
 *
 * @param n The expression.
 * @returns The path, or null.
 */
export function fieldPath(n: GoSyntaxNode): string | null {
  const x = unparen(n);
  if (x.type === 'identifier') return x.text;
  if (x.type !== 'selector_expression') return null;
  const operand = x.childForFieldName('operand');
  const field = x.childForFieldName('field')?.text;
  const base = operand ? fieldPath(operand) : null;
  return base && field ? `${base}.${field}` : null;
}

/** A block's statements, without comments. */
function statementsOf(block: GoSyntaxNode | null): GoSyntaxNode[] {
  const list = block?.namedChildren.find((c) => c.type === 'statement_list') ?? block;
  return list ? list.namedChildren.filter((c) => c.type !== 'comment') : [];
}

/** The names a statement assigns or declares (`=`, `:=`, `var`, `++`, `range`). */
function assignmentTargets(n: GoSyntaxNode): readonly GoSyntaxNode[] {
  if (n.type === 'assignment_statement' || n.type === 'short_var_declaration' || n.type === 'range_clause') {
    return n.childForFieldName('left')?.namedChildren ?? [];
  }
  if (n.type === 'var_spec') return n.namedChildren.filter((c) => c.type === 'identifier');
  if (n.type === 'inc_statement' || n.type === 'dec_statement') return n.namedChildren.slice(0, 1);
  return [];
}

/** Is `name` assigned or declared (`=`, `:=`, `var`, `++`, `range`) in a
 *  body, by a statement starting at or after `from`? */
function assignedIn(body: GoSyntaxNode, name: string, from = 0): boolean {
  return sitesWithin(writeIndex(body).assigns.get(name), Math.max(from, body.startIndex), body.endIndex);
}

/** Where each of `names` is last assigned or declared in a body: the latest
 *  start of a statement writing it (absent when none does). `assignedIn(body,
 *  name, from)` is `latest.get(name) >= from`, for every `from`, in one walk. */
function latestAssignments(body: GoSyntaxNode, names: readonly string[]): Map<string, number> {
  const index = writeIndex(body);
  const latest = new Map<string, number>();
  for (const name of names) {
    for (const [start, end] of index.assigns.get(name) ?? []) {
      if (start >= body.startIndex && end <= body.endIndex) latest.set(name, Math.max(latest.get(name) ?? -1, start));
    }
  }
  return latest;
}

/** Does an `if` leave (its block ends in `return` or `panic(…)`) whenever
 *  `name` is not identifier text? */
function rejectsUnmatched(guard: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  const condition = guard.childForFieldName('condition');
  const last = statementsOf(guard.childForFieldName('consequence')).at(-1);
  if (!condition || !last || !(last.type === 'return_statement' || isPanic(last))) return false;
  const terms = disjuncts(condition);
  return terms.some((t) => rejectsUnlessIdentifier(t, name, ctx)) ||
    terms.some((t) => isFailedValidation(guard, t, name, ctx));
}

function isPanic(statement: GoSyntaxNode): boolean {
  const call = statement.type === 'expression_statement' ? statement.namedChildren[0] : null;
  return call?.type === 'call_expression' && calleeText(call) === 'panic';
}

/** The terms of an `a || b || c` condition. */
function disjuncts(node: GoSyntaxNode): GoSyntaxNode[] {
  // Left to right, without recursion: a long `||` chain must not overflow.
  const out: GoSyntaxNode[] = [];
  const pending: GoSyntaxNode[] = [node];
  while (pending.length > 0) {
    const n = unparen(pending.pop() as GoSyntaxNode);
    if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '||') {
      const left = n.childForFieldName('left');
      const right = n.childForFieldName('right');
      if (right) pending.push(right);
      if (left) pending.push(left);
    } else {
      out.push(n);
    }
  }
  return out;
}

/** `!re.MatchString(name)`, where `re` compiles an identifier-only pattern. */
function isNegatedIdentifierMatch(term: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  if (term.type !== 'unary_expression' || term.childForFieldName('operator')?.text !== '!') return false;
  return isIdentifierMatch(unparen(term.childForFieldName('operand') ?? term), name, ctx);
}

/** `re.MatchString(name)`, where `re` compiles an identifier-only pattern. */
function isIdentifierMatch(call: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  if (call.type !== 'call_expression') return false;
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'selector_expression' || fn.childForFieldName('field')?.text !== 'MatchString') return false;
  const args = callArguments(call);
  if (args.length !== 1 || fieldPath(args[0]) !== name) return false;
  const re = fn.childForFieldName('operand');
  // A regexp this file does not declare: the package says what it compiles.
  if (re?.type === 'identifier' && ctx.pending && ctx.nameValues(re) === null) {
    ctx.pending.add(goPatternToken(re.text));
    return true;
  }
  const pattern = compiledPattern(re, ctx);
  return pattern !== null && admitsOnlyIdentifierText(pattern);
}

/** The token a package-level regexp a guard reads stands for: `re:ident=`.
 *  It settles when every file that writes the variable writes it once, with
 *  `regexp.MustCompile`/`Compile` of an identifier-only literal. */
export function goPatternToken(name: string): string {
  return `re:${name}=`;
}

/**
 * This file's verdict on each package-level regexp it writes: one write of
 * `regexp.MustCompile`/`Compile` with a literal admitting only identifier text
 * gives `re:name=` → [[]]; any other write, or more than one, gives [null].
 *
 * @param writes Package-level name → the values this file writes to it (null
 *   when a write cannot be seen).
 * @returns Token → one-element verdict list.
 */
export function goPatternVerdicts(writes: ReadonlyMap<string, readonly GoSyntaxNode[] | null>): Map<string, Array<readonly string[] | null>> {
  const out = new Map<string, Array<readonly string[] | null>>();
  for (const [name, values] of writes) {
    const compiles = values?.some((v) => {
      const call = unparen(v);
      return call.type === 'call_expression' && /^regexp\.(?:MustCompile|Compile)$/.test(calleeText(call));
    });
    if (!compiles && values !== null) continue;
    const pattern = values?.length === 1 ? compiledPattern(values[0], { nameValues: () => null }) : null;
    out.set(goPatternToken(name), [pattern !== null && admitsOnlyIdentifierText(pattern) ? [] : null]);
  }
  return out;
}

/** The pattern a regexp value compiles: `regexp.MustCompile("…")` written
 *  inline, or held by a name with that one value. */
function compiledPattern(re: GoSyntaxNode | null, ctx: GuardContext): string | null {
  if (!re) return null;
  const values = re.type === 'identifier' ? ctx.nameValues(re) : [re];
  if (!values || values.length !== 1) return null;
  const call = unparen(values[0]);
  if (call.type !== 'call_expression' || !/^regexp\.(?:MustCompile|Compile)$/.test(calleeText(call))) return null;
  const arg = callArguments(call)[0];
  return arg && isGoStringLiteral(arg) ? literalText(arg) : null;
}

/** `err != nil` or `check(x) != nil`, where the error is a validator's
 *  verdict on `name`. */
function isFailedValidation(guard: GoSyntaxNode, term: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  if (term.type !== 'binary_expression' || term.childForFieldName('operator')?.text !== '!=') return false;
  const left = unparen(term.childForFieldName('left') ?? term);
  const right = unparen(term.childForFieldName('right') ?? term);
  const tested = right.type === 'nil' ? left : left.type === 'nil' ? right : null;
  if (!tested) return false;
  const call = tested.type === 'call_expression' ? tested : tested.type === 'identifier' ? errorSource(guard, tested.text) : null;
  return call !== null && validatesName(call, name, ctx);
}

/** The call whose error `err` holds where an `if` tests it: assigned by the
 *  `if`'s own initializer, else by the statement just before the `if`. */
function errorSource(guard: GoSyntaxNode, err: string): GoSyntaxNode | null {
  const siblings = statementsOf(guard.parent);
  // Nodes are fresh objects per read: find the `if` by position.
  const previous = siblings[siblings.findIndex((st) => st.startIndex === guard.startIndex) - 1] ?? null;
  const assigning = guard.childForFieldName('initializer') ?? previous;
  if (assigning?.type !== 'short_var_declaration' && assigning?.type !== 'assignment_statement') return null;
  const operator = assigning.childForFieldName('operator')?.text;
  if (operator !== undefined && operator !== '=' && operator !== ':=') return null;
  const left = assigning.childForFieldName('left')?.namedChildren ?? [];
  const right = assigning.childForFieldName('right')?.namedChildren ?? [];
  const call = right.length === 1 ? unparen(right[0]) : null;
  return left.at(-1)?.text === err && call?.type === 'call_expression' ? call : null;
}

/** Does a call pass `name` to a validator of this package? */
function validatesName(call: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'identifier') return false;
  // The argument is the checked value itself, or a struct holding it
  // (`validate(t)` checks `t.Name` when the validator checks its `.Name`).
  let rest = '';
  const index = callArguments(call).findIndex((a) => {
    const path = fieldPath(a);
    if (path === name) return true;
    if (!path || !name.startsWith(`${path}.`)) return false;
    rest = name.slice(path.length);
    return true;
  });
  if (index < 0) return false;
  const decl = sourceFile(call).namedChildren.find((d) =>
    d.type === 'function_declaration' && d.childForFieldName('name')?.text === fn.text);
  if (decl) return validatesArgument(decl, index, ctx, rest);
  // A sibling-file validator's verdict is per argument, not per field.
  if (!ctx.pending || rest) return false;
  ctx.pending.add(validatorToken(fn.text, index));
  return true;
}

/** The token a validator call left to the package stands for: `check()?0`. */
function validatorToken(name: string, index: number): string {
  return `${name}()?${index}`;
}

/** A function's parameter slots, in order (one per name; one for an unnamed
 *  parameter). */
function parameterSlots(decl: GoSyntaxNode): ParameterSlot[] {
  const params = decl.childForFieldName('parameters')?.namedChildren ?? [];
  return params.flatMap((p): ParameterSlot[] => {
    const variadic = p.type === 'variadic_parameter_declaration';
    if (!variadic && p.type !== 'parameter_declaration') return [];
    const names = p.namedChildren.filter((c) => c.type === 'identifier');
    return names.length === 0 ? [{ name: null, variadic }] : names.map((n) => ({ name: n.text, variadic }));
  });
}

/** Is a function's last result an `error`? */
function returnsErrorLast(decl: GoSyntaxNode): boolean {
  const result = decl.childForFieldName('result');
  if (!result) return false;
  if (result.type !== 'parameter_list') return result.text === 'error';
  return result.namedChildren.at(-1)?.childForFieldName('type')?.text === 'error';
}

/** Calls whose result is always a non-nil error. */
const ERROR_CONSTRUCTORS = new Set(['fmt.Errorf', 'errors.New']);

/** Does a `return` give a non-nil error: `fmt.Errorf(…)`, `errors.New(…)`, or
 *  an error value written as a literal (`&ValidationError{…}`)? */
function returnsFailure(ret: GoSyntaxNode): boolean {
  const list = ret.namedChildren[0]?.type === 'expression_list' ? ret.namedChildren[0].namedChildren : ret.namedChildren;
  const last = list.length > 0 ? unparen(list[list.length - 1]) : null;
  if (!last) return false;
  if (last.type === 'call_expression') return ERROR_CONSTRUCTORS.has(calleeText(last));
  const literal = last.type === 'unary_expression' && last.childForFieldName('operator')?.text === '&'
    ? unparen(last.childForFieldName('operand') ?? last) : last;
  return literal.type === 'composite_literal';
}

/** Could a statement end the function without a failure, or skip the rest of
 *  a loop body: a `return` not proven to fail, `continue`, `break`, `goto`?
 *  (A closure's `return` leaves only the closure.) */
function mayPassUnchecked(statement: GoSyntaxNode): boolean {
  if (statement.type === 'continue_statement' || statement.type === 'break_statement' || statement.type === 'goto_statement') return true;
  if (statement.type === 'return_statement') return !returnsFailure(statement);
  if (statement.type === 'func_literal') return false;
  return statement.namedChildren.some(mayPassUnchecked);
}

/** Does an `if` reject `name` with a failure (or a panic) unless it matches
 *  an identifier-only pattern? */
function rejectsWithError(guard: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  const last = statementsOf(guard.childForFieldName('consequence')).at(-1);
  const condition = guard.childForFieldName('condition');
  if (!last || !condition || !(isPanic(last) || (last.type === 'return_statement' && returnsFailure(last)))) return false;
  return disjuncts(condition).some((t) => rejectsUnlessIdentifier(t, name, ctx));
}

/**
 * Is a condition term true whenever `name` is not identifier text? A negated
 * identifier-only match (`!re.MatchString(name)`, or a boolean helper of this
 * file that returns one: `!safeIdent(name)`), or an allowlist of identifier
 * literals (`name != "A" && name != "B"`).
 */
function rejectsUnlessIdentifier(term: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  return isNegatedIdentifierMatch(term, name, ctx) || isNegatedPredicate(term, name, ctx) || isAllowlist(term, name);
}

/** `name != "A" && name != "B"` (one or more), every literal identifier text. */
function isAllowlist(term: GoSyntaxNode, name: string): boolean {
  // Every `&&` operand must be a `name != "literal"` test; the chain is
  // walked without recursion so a long one cannot overflow.
  const pending: GoSyntaxNode[] = [term];
  while (pending.length > 0) {
    const n = unparen(pending.pop() as GoSyntaxNode);
    if (n.type !== 'binary_expression') return false;
    const op = n.childForFieldName('operator')?.text;
    const left = n.childForFieldName('left');
    const right = n.childForFieldName('right');
    if (!left || !right) return false;
    if (op === '&&') {
      pending.push(right, left);
      continue;
    }
    if (op !== '!=') return false;
    const [tested, literal] = isGoStringLiteral(unparen(right)) ? [left, unparen(right)] : [right, unparen(left)];
    if (!(fieldPath(tested) === name && isGoStringLiteral(literal) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(literalText(literal)))) return false;
  }
  return true;
}

/**
 * `!check(name)`, where `check` is a function of this file whose body is one
 * `return` of a conjunction holding an identifier-only match of the parameter
 * (`return re.MatchString(s)`, `return s != "" && re.MatchString(s)`).
 */
function isNegatedPredicate(term: GoSyntaxNode, name: string, ctx: GuardContext): boolean {
  if (term.type !== 'unary_expression' || term.childForFieldName('operator')?.text !== '!') return false;
  const call = unparen(term.childForFieldName('operand') ?? term);
  const fn = call.type === 'call_expression' ? call.childForFieldName('function') : null;
  if (fn?.type !== 'identifier') return false;
  const index = callArguments(call).findIndex((a) => fieldPath(a) === name);
  if (index < 0) return false;
  const decl = sourceFile(call).namedChildren.find((d) =>
    d.type === 'function_declaration' && d.childForFieldName('name')?.text === fn.text);
  const param = decl ? parameterSlots(decl)[index] : undefined;
  const body = statementsOf(decl?.childForFieldName('body') ?? null);
  if (!param?.name || param.variadic || body.length !== 1 || body[0].type !== 'return_statement') return false;
  if (assignedIn(decl!.childForFieldName('body')!, param.name)) return false;
  const returned = body[0].namedChildren[0];
  const value = returned?.type === 'expression_list' ? (returned.namedChildren.length === 1 ? returned.namedChildren[0] : null) : returned;
  if (!value) return false;
  const conjuncts = (x: GoSyntaxNode): GoSyntaxNode[] => {
    const u = unparen(x);
    return u.type === 'binary_expression' && u.childForFieldName('operator')?.text === '&&'
      ? [...conjuncts(u.childForFieldName('left')!), ...conjuncts(u.childForFieldName('right')!)] : [u];
  };
  // `!(a && match)` is `!a || !match`: true whenever the match fails.
  return conjuncts(value).some((c) => isIdentifierMatch(c, param.name!, ctx));
}

/** In a statement list, is `name` checked by {@link rejectsWithError} before
 *  any statement that could pass it unchecked? */
function checkedFirst(statements: readonly GoSyntaxNode[], name: string, ctx: GuardContext): boolean {
  for (const s of statements) {
    if (s.type === 'if_statement' && rejectsWithError(s, name, ctx)) return true;
    if (mayPassUnchecked(s)) return false;
  }
  return false;
}

/** The value variable of `for _, v := range <over>`, or null. */
function rangeValueOver(statement: GoSyntaxNode, over: string): string | null {
  if (statement.type !== 'for_statement') return null;
  const clause = statement.namedChildren.find((c) => c.type === 'range_clause');
  if (!clause || unparen(clause.childForFieldName('right') ?? clause).text !== over) return null;
  const value = clause.childForFieldName('left')?.namedChildren[1];
  return value?.type === 'identifier' && value.text !== '_' ? value.text : null;
}

/**
 * Does a function return a non-nil error (or panic) whenever argument `index`
 * is not identifier text? It checks the parameter at the top level of its
 * body, or a variadic parameter's every value in a `for _, v := range` loop
 * over it, before anything that could return success or skip the check.
 *
 * @param decl A `function_declaration`.
 * @param index The argument position (past the last parameter, a variadic one).
 * @param ctx Name resolution for the pattern.
 * @returns True when the function is a validator of that argument.
 */
function validatesArgument(decl: GoSyntaxNode, index: number, ctx: GuardContext, rest = ''): boolean {
  const slots = parameterSlots(decl);
  const slot = slots[Math.min(index, slots.length - 1)];
  const body = decl.childForFieldName('body');
  if (!slot?.name || (index >= slots.length && !slot.variadic) || !body || !returnsErrorLast(decl) || assignedIn(body, slot.name)) return false;
  const top = statementsOf(body);
  if (!slot.variadic) return checkedFirst(top, `${slot.name}${rest}`, ctx);
  if (rest) return false;
  const loop = top.findIndex((s) => rangeValueOver(s, slot.name!) !== null);
  if (loop < 0 || top.slice(0, loop).some(mayPassUnchecked)) return false;
  const value = rangeValueOver(top[loop], slot.name)!;
  const loopBody = top[loop].childForFieldName('body');
  return loopBody !== null && !assignedIn(loopBody, value) && checkedFirst(statementsOf(loopBody), value, ctx);
}

/**
 * The validators a file declares, judged for the package: `name()?` → per
 * parameter, `[]` when the function rejects a value of it that is not
 * identifier text, else null. A function whose last parameter is variadic is
 * keyed `name(...)?`; its last verdict stands for every argument from there on.
 *
 * @param root A Go file's root node.
 * @param ctx Name resolution for the patterns.
 * @returns The entries for the package surface.
 */
export function goValidatorVerdicts(root: GoSyntaxNode, ctx: GuardContext): Array<[string, Array<readonly string[] | null>]> {
  const out: Array<[string, Array<readonly string[] | null>]> = [];
  for (const decl of root.namedChildren) {
    const name = decl.type === 'function_declaration' ? decl.childForFieldName('name')?.text : undefined;
    const slots = name && returnsErrorLast(decl) ? parameterSlots(decl) : [];
    const verdicts = slots.map((_, i) => (validatesArgument(decl, i, ctx) ? [] : null));
    if (verdicts.some((v) => v !== null)) out.push([slots.at(-1)!.variadic ? `${name}(...)?` : `${name}()?`, verdicts]);
  }
  return out;
}

