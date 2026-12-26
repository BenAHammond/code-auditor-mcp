/**
 * Go SQL-argument safety.
 *
 * Which argument of a database call is the SQL, how a Go string expression
 * splits into concatenated operands, and whether an operand can carry a
 * caller's value into the SQL text. A value-free operand is "safe": constants,
 * quoted identifiers, numbers, and the numbered-placeholder builder Go code
 * uses for optional filters (`fmt.Sprintf("status = $%d", len(args))`).
 *
 * Works on raw tree-sitter-go nodes. Anything not proven safe is unsafe, so an
 * unrecognised shape keeps the finding rather than hiding it.
 */

import { walkEach } from '../astWalk.js';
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
import { goBuilderWrites } from './goBuilderText.js';
import { spliceHazardIn } from '../identifierPattern.js';
import { checkedAgainstIdentifierPattern, fieldPath, goPatternVerdicts, goValidatorVerdicts, lastWholeWrite, rangeOverCheckedElements, type GuardContext } from './goIdentifierGuards.js';

export { isGoStringLiteral, type GoSyntaxNode } from './goSyntax.js';

/** How the guard readers resolve a name: by this module's resolution. */
const GUARD_NAMES: GuardContext = { nameValues: (use) => goNameValues(use) };


const NUMBER_LITERALS = new Set(['int_literal', 'float_literal', 'imaginary_literal', 'rune_literal']);

function isPlus(node: GoSyntaxNode): boolean {
  return node.type === 'binary_expression' && node.childForFieldName('operator')?.text === '+';
}

/**
 * `a + "b" + c` → [a, "b", c]: a left-associative `+` chain, flattened.
 *
 * @param node The expression to flatten.
 * @returns The operands in source order (the node itself when it is not a `+`).
 */
export function goConcatOperands(node: GoSyntaxNode): GoSyntaxNode[] {
  // Iterative, left to right: a 20,000-term chain must not overflow the stack
  // (and copying the operand list per level would be quadratic).
  const out: GoSyntaxNode[] = [];
  const stack: GoSyntaxNode[] = [node];
  while (stack.length > 0) {
    const n = unparen(stack.pop() as GoSyntaxNode);
    if (!isPlus(n)) {
      out.push(n);
      continue;
    }
    const left = n.childForFieldName('left');
    const right = n.childForFieldName('right');
    if (right) stack.push(right);
    if (left) stack.push(left);
  }
  return out;
}

/** A `+` chain that joins string text to something that is not a literal. */
export function isGoStringConcatenation(node: GoSyntaxNode): boolean {
  const ops = goConcatOperands(node);
  return ops.length > 1 && ops.some(isGoStringLiteral) && ops.some((o) => !isGoStringLiteral(o));
}

/** A leading context argument: `ctx`, `r.Context()`, `context.Background()`. */
function looksLikeContext(arg: GoSyntaxNode): boolean {
  return /(^|\.)ctx$|^context\.|\.Context\(\)$/i.test(arg.text.trim());
}

/**
 * Database methods whose signatures carry no SQL string: database/sql's
 * `Conn(ctx)`, `Ping[Context]`, `Begin[Tx](ctx, opts)`, `Commit`, `Rollback`,
 * `Close`, `Raw(f)`, and pgx's `Acquire[Func]`, `SendBatch(ctx, batch)`,
 * `CopyFrom(ctx, table, cols, src)`. Their arguments are a context, options, a
 * batch or a callback, never statement text.
 */
const SQL_FREE_METHODS = new Set([
  'Conn', 'Ping', 'PingContext', 'Begin', 'BeginTx', 'Commit', 'Rollback', 'Close', 'Raw',
  'Acquire', 'AcquireFunc', 'SendBatch', 'CopyFrom',
]);

/** The method a call names (`tx.QueryContext(…)` → `QueryContext`), or null for a bare call. */
function calledMethod(call: GoSyntaxNode): string | null {
  const fn = call.childForFieldName('function');
  return fn?.type === 'selector_expression' ? fn.childForFieldName('field')?.text ?? null : null;
}

/**
 * Is the call's receiver a prepared statement: a name the enclosing function
 * binds from `….Prepare(…)` / `….PrepareContext(…)` (`stmt, err := tx.PrepareContext(ctx, q)`)?
 * Its `Exec` / `Query` take bound values; the statement text went to Prepare.
 */
function receiverIsPreparedStatement(call: GoSyntaxNode): boolean {
  const operand = call.childForFieldName('function')?.childForFieldName('operand');
  if (operand?.type !== 'identifier') return false;
  let fn: GoSyntaxNode | null = call.parent;
  while (fn && fn.type !== 'function_declaration' && fn.type !== 'method_declaration' && fn.type !== 'func_literal') fn = fn.parent;
  if (!fn) return false;
  const stack: GoSyntaxNode[] = [fn];
  while (stack.length > 0) {
    const n = stack.pop() as GoSyntaxNode;
    if ((n.type === 'short_var_declaration' || n.type === 'assignment_statement') && n.startIndex < call.startIndex) {
      const names = n.childForFieldName('left')?.namedChildren.map((c) => c.text) ?? [];
      const [value] = n.childForFieldName('right')?.namedChildren ?? [];
      const method = value?.type === 'call_expression' ? calledMethod(value) : null;
      if (names[0] === operand.text && (method === 'Prepare' || method === 'PrepareContext')) return true;
    }
    for (const c of n.namedChildren) stack.push(c);
  }
  return false;
}

/**
 * The SQL argument of a database call: the first argument, after a leading
 * context (database/sql's `…Context` methods, pgx's `Query(ctx, sql, …)`).
 * Everything after it is a bound value, which a driver never splices into SQL.
 * None for a method that takes no SQL (see {@link SQL_FREE_METHODS}) or a call
 * on a prepared statement.
 *
 * @param call The `call_expression` of the database method.
 * @returns The SQL argument node, or null when the call has none.
 */
export function goSqlArgument(call: GoSyntaxNode): GoSyntaxNode | null {
  const args = callArguments(call);
  if (args.length === 0) return null;
  const method = calledMethod(call);
  if (method !== null && SQL_FREE_METHODS.has(method)) return null;
  if (receiverIsPreparedStatement(call)) return null;
  const skipContext = args.length > 1 && !isGoStringLiteral(args[0]) &&
    (/Context$/.test(calleeText(call)) || looksLikeContext(args[0]));
  return args[skipContext ? 1 : 0] ?? null;
}

/**
 * The expressions a database call's SQL argument stands for: the argument
 * itself, or, when it is a variable (`query := fmt.Sprintf(…)` then
 * `db.Query(query)`), every value assigned to it in its function or file
 * (see {@link goNameValues}). Empty when the variable's value cannot be seen
 * (a parameter, a multi-value call result): that SQL is not judged here.
 *
 * @param call The `call_expression` of the database method.
 * @returns The SQL expressions, and the variable's name when one was followed.
 */
export function goSqlArgumentValues(call: GoSyntaxNode): { values: GoSyntaxNode[]; name: string | null } {
  const arg = goSqlArgument(call);
  if (!arg) return { values: [], name: null };
  const n = unparen(arg);
  if (n.type !== 'identifier') return { values: [arg], name: null };
  return { values: goNameValues(n) ?? [], name: n.text };
}

/** Verb letters that print only a number or a boolean: never SQL text. */
const SCALAR_VERB_LETTERS = new Set(['d', 'b', 'o', 'O', 'x', 'X', 'e', 'E', 'f', 'F', 'g', 'G', 't']);

/** `fmt.Sprintf` verbs that print only numbers or booleans. */
const NUMERIC_VERBS = new RegExp(`%[-+# 0]*\\d*(?:\\.\\d+)?[${[...SCALAR_VERB_LETTERS].join('')}]`, 'g');
function hasOnlyNumericVerbs(format: string): boolean {
  return !/%/.test(format.replace(/%%/g, '').replace(NUMERIC_VERBS, ''));
}

/** Calls whose result carries no caller-chosen SQL text. */
const QUOTING_CALLS = /(?:^|\.)(?:Sanitize|QuoteIdentifier|QuoteLiteral)$/;
const NUMERIC_CALLS = /^(?:len|cap|strconv\.(?:Itoa|FormatInt|FormatUint|FormatFloat|FormatBool))$/;

/** One result of a multi-value call: `relation, err := d.relation(ctx)`
 *  holds result 0 of the call. */
class CallResult {
  constructor(readonly call: GoSyntaxNode, readonly index: number) {}
}

/** A value assigned to a name: an expression, or one result of a call. */
type NameValue = GoSyntaxNode | CallResult;

/** What a name resolves to in a scope: the values assigned to it, or
 *  `unknown` (a value we cannot see, so unsafe), or `undeclared` here. */
type Resolution = NameValue[] | 'unknown' | 'undeclared';

/** Every expression assigned to `name` in `scope`: its declaration value,
 *  `name = x`, `name += x`, an element store `name[i] = x`, and the collection
 *  a range variable iterates (`for _, name := range xs` holds xs's elements and
 *  integer indexes). `unknown` when `name` is a parameter (a value the caller
 *  chooses), is assigned from a multi-value call
 *  (`_, w := split(q)`: which result lands in `w` is not an expression here),
 *  or has its address taken (`fmt.Sscanf(s, "%s", &x)` fills it out of sight).
 *  A `var x string` with no value holds the zero value, which is safe.
 *  With `packageLevel`, `scope` is the source file and only package-level
 *  declarations count — a local of the same name in another function is a
 *  different variable — while assignments anywhere still do. */
function resolveName(scope: GoSyntaxNode, name: string, packageLevel: boolean): Resolution {
  if (!packageLevel && scope.type === 'func_literal') return resolveCaptured(scope, name);
  const info = scopeIndex(scope, packageLevel).get(name);
  if (!info) return 'undeclared';
  if (info.unknown) return 'unknown';
  return info.declared ? info.values : 'undeclared';
}

/** A name used in a closure: the literal's own declarations, else the
 *  enclosing functions' (a closure captures them), innermost first. */
function resolveCaptured(literal: GoSyntaxNode, name: string): Resolution {
  for (let fn: GoSyntaxNode | null = literal; fn; fn = fn.type === 'func_literal' ? enclosingFunction(fn) : null) {
    const info = scopeIndex(fn, false).get(name);
    if (!info) continue;
    if (info.unknown) return 'unknown';
    if (info.declared) return info.values;
  }
  return 'undeclared';
}

/** What one scope pass learned about a name (see {@link resolveName}). */
interface NameInfo {
  values: NameValue[];
  declared: boolean;
  unknown: boolean;
  /** Declared by a package-level `var`: other files of the package may
   *  assign it too, so its value is the package's (see packageVarWrites). */
  packageVar?: boolean;
  /** A direct parameter of a top-level unexported function: its position.
   *  Its value is the callers' (see {@link goParameterToken}). */
  param?: number;
  /** Unknown for a reason other than being that parameter. */
  otherUnknown?: boolean;
}

const FUNCTION_TYPES = new Set(['function_declaration', 'method_declaration', 'func_literal']);

/** Mark a name unknown for a reason other than being a caller's parameter. */
function markUnknown(info: NameInfo): void {
  info.unknown = true;
  info.otherUnknown = true;
}

/**
 * The argument positions of `decl`'s parameters, by identifier start, when
 * `decl` is the scope's own parameter list and the scope is a top-level
 * unexported function or method — every call of which is in its package.
 * Undefined for anything else (an exported one, a closure's parameters, a
 * receiver).
 */
function callerSlots(scope: GoSyntaxNode, decl: GoSyntaxNode): Map<number, number> | undefined {
  if (scope.type !== 'function_declaration' && scope.type !== 'method_declaration') return undefined;
  const name = scope.childForFieldName('name')?.text ?? '';
  if (!/^[a-z_]/.test(name)) return undefined;
  const params = scope.childForFieldName('parameters');
  if (!params || decl.parent?.startIndex !== params.startIndex) return undefined;
  const slots = new Map<number, number>();
  let position = 0;
  for (const p of params.namedChildren) {
    if (p.type !== 'parameter_declaration') break; // a variadic tail ends the fixed slots
    const ids = p.namedChildren.filter((c) => c.type === 'identifier');
    if (ids.length === 0) position += 1;
    for (const id of ids) slots.set(id.startIndex, position++);
  }
  return slots;
}

/**
 * The arguments a closure's parameter receives: for `add := func(cond string,
 * v any) { … }` bound once and only ever called (`add("a = $%d", x)`) in its
 * function, every call's argument at the parameter's position. Null when the
 * closure is bound any other way, rebinds the parameter, is used as anything
 * but a callee (passed, stored, returned: its callers are then unknown), or
 * is never called.
 *
 * @param fn The function the parameter belongs to.
 * @param name The parameter's name.
 * @returns The arguments, or null.
 */
function closureArguments(fn: GoSyntaxNode, name: string): GoSyntaxNode[] | null {
  if (fn.type !== 'func_literal') return null;
  let position = -1;
  let at = 0;
  for (const p of fn.childForFieldName('parameters')?.namedChildren ?? []) {
    if (p.type !== 'parameter_declaration') break;
    const ids = p.namedChildren.filter((c) => c.type === 'identifier');
    if (ids.length === 0) at += 1;
    for (const id of ids) {
      if (id.text === name) position = at;
      at += 1;
    }
  }
  if (position < 0 || (scopeIndex(fn, false).get(name)?.values.length ?? 0) > 0) return null;
  const binding = fn.parent?.parent;
  const bound = binding?.childForFieldName('left')?.namedChildren ?? [];
  if (binding?.type !== 'short_var_declaration' || bound.length !== 1 || bound[0].type !== 'identifier'
    || binding.childForFieldName('right')?.namedChildren.length !== 1) return null;
  const closure = bound[0].text;
  const outer = enclosingFunction(binding);
  const info = outer ? scopeIndex(outer, false).get(closure) : undefined;
  if (!outer || !info || info.values.length !== 1 || info.unknown) return null;
  const args: GoSyntaxNode[] = [];
  let ok = true;
  walkEach<GoSyntaxNode>(outer, (x) => x.namedChildren, (n) => {
    if (!ok) return false;
    if (n.type === 'identifier' && n.text === closure && n.startIndex !== bound[0].startIndex) {
      const call = n.parent;
      const given = call?.type === 'call_expression' && call.childForFieldName('function')?.startIndex === n.startIndex
        ? callArguments(call) : null;
      const arg = given?.[position];
      if (!arg || arg.type === 'variadic_argument') ok = false;
      else args.push(arg);
      return false;
    }
  });
  return ok && args.length > 0 ? args : null;
}

/** How many such calls a file records per parameter. */
const MAX_RECORDED_CALLS = 8;

/**
 * The key under which a file records the calls that pass a parameter a value
 * not proven value-free on its own: `quote(#0)@` → one
 * `[line, argument text, ...names]` per call, the names being what the value
 * rests on, or `!` when it cannot be proven at all.
 *
 * @param token The parameter token (see {@link goParameterToken}).
 * @returns The key.
 */
export function goUntracedCallKey(token: string): string {
  return `${token}@`;
}

/**
 * The key under which a file records a function's parameter names, in
 * argument order: `quote(#names)` → [[names]].
 *
 * @param fn The function or method name.
 * @returns The key.
 */
export function goParameterNamesKey(fn: string): string {
  return `${fn}(#names)`;
}

/** A function or method declaration's parameter names, in argument order
 *  (`_` or blank for an unnamed one). */
function parameterNames(decl: GoSyntaxNode): string[] {
  const names: string[] = [];
  for (const p of decl.childForFieldName('parameters')?.namedChildren ?? []) {
    if (p.type !== 'parameter_declaration' && p.type !== 'variadic_parameter_declaration') continue;
    const ids = p.namedChildren.filter((c) => c.type === 'identifier');
    if (ids.length === 0) names.push('_');
    else for (const id of ids) names.push(id.text);
  }
  return names;
}

/**
 * The token for a caller-chosen parameter (`quote(#0)`), settled by the
 * package when every call of the function passes a value-free argument there
 * (see {@link goCallSiteVerdicts}).
 *
 * @param fn The function declaring the parameter.
 * @param position Its argument position.
 * @returns The pending token.
 */
export function goParameterToken(fn: string, position: number): string {
  return `${fn}(#${position})`;
}

/**
 * The parameter slot a name holds in its function, with the values it is
 * reassigned, or null when it is not such a parameter (or is unknown for
 * another reason too).
 */
function parameterSlot(fn: GoSyntaxNode, name: string): { token: string; values: NameValue[] } | null {
  const info = scopeIndex(fn, false).get(name);
  if (!info || info.param === undefined || info.otherUnknown) return null;
  const fnName = fn.childForFieldName('name')?.text;
  return fnName ? { token: goParameterToken(fnName, info.param), values: info.values } : null;
}

/** Per syntax tree, each scope's name index, so a file with thousands of
 *  lookups walks each scope once instead of once per lookup. */
const scopeIndexes = new WeakMap<object, Map<string, Map<string, NameInfo>>>();

/**
 * Every name's assignments in `scope`, in one walk: the rules of
 * {@link resolveName} applied to all names at once. Inside a function, with
 * `packageLevel`, only assignments count — declarations there are locals.
 */
function scopeIndex(scope: GoSyntaxNode, packageLevel: boolean): Map<string, NameInfo> {
  const tree = (scope as unknown as { tree?: object }).tree;
  const key = `${scope.startIndex}:${scope.type}:${packageLevel}`;
  const cached = tree ? scopeIndexes.get(tree)?.get(key) : undefined;
  if (cached) return cached;

  const index = new Map<string, NameInfo>();
  const at = (name: string): NameInfo => {
    let info = index.get(name);
    if (!info) index.set(name, (info = { values: [], declared: false, unknown: false }));
    return info;
  };
  const visit = (__n: GoSyntaxNode, __inFunction: boolean): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [GoSyntaxNode, boolean][] = [[__n, __inFunction]];
    while (__stack.length > 0) {
      const [n, inFunction] = __stack.pop() as [GoSyntaxNode, boolean];
      const __next: [GoSyntaxNode, boolean][] = [];
      const __queue = (q0: GoSyntaxNode, q1: boolean): void => { __next.push([q0, q1]); };
      ((): void => {
        const local = packageLevel && inFunction;
        if (n.type === 'unary_expression' && n.childForFieldName('operator')?.text === '&') {
          const operand = unparen(n.childForFieldName('operand') ?? n);
          if (operand.type === 'identifier') markUnknown(at(operand.text));
        } else if ((n.type === 'const_spec' || n.type === 'var_spec') && !local) {
          const names = n.namedChildren.filter((c) => c.type === 'identifier').map((c) => c.text);
          const right = n.childForFieldName('value')?.namedChildren;
          for (const [i, name] of names.entries()) {
            const info = at(name);
            info.declared = true;
            if (packageLevel && n.type === 'var_spec') info.packageVar = true;
            if (!right) continue; // no value: the zero value (a const always has one)
            if (right.length === names.length) info.values.push(right[i]);
            else if (right.length === 1 && right[0].type === 'call_expression') info.values.push(new CallResult(right[0], i));
            else markUnknown(info);
          }
        } else if (n.type === 'assignment_statement' || (n.type === 'short_var_declaration' && !local)) {
          const left = n.childForFieldName('left')?.namedChildren ?? [];
          const right = n.childForFieldName('right')?.namedChildren ?? [];
          for (const [i, target] of left.entries()) {
            const name = storedName(target);
            if (name === null) continue;
            const info = at(name);
            if (n.type === 'short_var_declaration') info.declared = true;
            if (right.length === left.length) info.values.push(right[i]);
            else if (right.length === 1 && right[0].type === 'call_expression') info.values.push(new CallResult(right[0], i));
            else markUnknown(info);
          }
        } else if (!packageLevel && n.type === 'range_clause') {
          const right = n.childForFieldName('right');
          for (const c of n.childForFieldName('left')?.namedChildren ?? []) {
            const info = at(c.text);
            info.declared = true;
            if (right) info.values.push(right);
            else markUnknown(info);
          }
        } else if (!packageLevel && (n.type === 'parameter_declaration' || n.type === 'variadic_parameter_declaration')) {
          const slots = n.type === 'parameter_declaration' ? callerSlots(scope, n) : undefined;
          for (const c of n.namedChildren) {
            if (c.type !== 'identifier') continue;
            const info = at(c.text);
            info.unknown = true;
            const slot = slots?.get(c.startIndex);
            if (slot !== undefined) info.param = slot;
            else info.otherUnknown = true;
          }
        }
        const childInFunction = inFunction || FUNCTION_TYPES.has(n.type);
        for (const c of n.namedChildren) __queue(c, childInFunction);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  for (const c of scope.namedChildren) visit(c, false);

  if (tree) {
    let byScope = scopeIndexes.get(tree);
    if (!byScope) scopeIndexes.set(tree, (byScope = new Map()));
    byScope.set(key, index);
  }
  return index;
}

/**
 * The variable an assignment target stores into: `name` itself, or `name` for
 * an element store `name[i]`. Null for any other target (a field, a deref).
 *
 * @param target One left-hand operand of an assignment.
 * @returns The stored variable's name, or null.
 */
function storedName(target: GoSyntaxNode): string | null {
  const t = unparen(target);
  if (t.type === 'identifier') return t.text;
  if (t.type === 'index_expression') {
    const operand = t.childForFieldName('operand');
    if (operand !== null && unparen(operand).type === 'identifier') return unparen(operand).text;
  }
  return null;
}

/** A Go database call by method name: database/sql's and pgx's `Query`,
 *  `QueryRow`, `Exec`, each optionally `…Context`. */
const GO_DB_CALL = /(?:^|\.)(?:Query|QueryRow|Exec)(?:Context)?$/;

/**
 * The method-name node of a Go database call whose SQL argument is built
 * (`"…" + x`, `fmt.Sprintf("…%s…", x)`) from something not proven safe — the
 * dynamic-SQL construction shape. The SQL argument is found past any leading
 * context (`r.Context()`, `ctx`), so pgx's `Query(ctx, sql)` and backtick raw
 * strings read the same as `db.Query(sql)`. Bound values after the SQL do not
 * matter: a value spliced into the SQL text is the problem either way.
 *
 * @param call A `call_expression` node.
 * @returns The callee's method-name node when the call builds SQL unsafely, with
 *   the sibling-file names it would be safe given (see {@link goSqlPackageNames};
 *   empty when none would), else null.
 */
export function goDynamicSqlCall(call: GoSyntaxNode): { method: GoSyntaxNode; siblingConstants: readonly string[]; unproven: readonly UnprovenSqlValue[] } | null {
  if (call.type !== 'call_expression') return null;
  const callee = call.childForFieldName('function');
  if (!callee || callee.type !== 'selector_expression' || !GO_DB_CALL.test(callee.text)) return null;
  const sqlArg = goSqlArgument(call);
  if (!sqlArg) return null;
  const n = unparen(sqlArg);
  const built = isGoStringConcatenation(n) ||
    (n.type === 'call_expression' && calleeText(n) === 'fmt.Sprintf' && callArguments(n).length > 1 &&
      isGoStringLiteral(callArguments(n)[0]));
  if (!built || isGoSafeSqlExpression(n)) return null;
  const method = callee.childForFieldName('field');
  return method ? { method, siblingConstants: goSqlPackageNames(n) ?? [], unproven: goUnprovenSqlValues(n) } : null;
}

/** The longest operand text a message quotes before eliding it. */
const MAX_OPERAND_TEXT = 60;

/** One spliced value the file alone could not prove safe. */
export interface UnprovenSqlValue {
  /** The value's source text, elided past {@link MAX_OPERAND_TEXT}. */
  readonly text: string;
  /** Sibling-file names the value is safe given (see {@link goSqlPackageNames});
   *  absent when no package fact could prove it. */
  readonly given?: readonly string[];
}

/**
 * The spliced values a built SQL expression could not be proven safe for, so a
 * finding can name them: the non-literal operands of a `+` chain, or the
 * non-numeric `fmt.Sprintf` values (a `%d` value is a number). Each carries the
 * package names that would prove it, so the rule can drop the ones the package
 * settles and name only what is still unproven.
 *
 * @param n The built SQL expression (a concatenation or a Sprintf call).
 * @returns Each unproven value, in order, de-duplicated by text.
 */
function goUnprovenSqlValues(n: GoSyntaxNode): UnprovenSqlValue[] {
  const format = n.type === 'call_expression' ? goFormatCall(n) : null;
  const values = format
    ? format.values.filter((_, i) => !format.scalar[i])
    : goConcatOperands(n).filter((o) => !isGoStringLiteral(o));
  const byText = new Map<string, UnprovenSqlValue>();
  for (const v of values) {
    if (isGoSafeSqlExpression(v)) continue;
    const text = (v.text.length > MAX_OPERAND_TEXT ? `${v.text.slice(0, MAX_OPERAND_TEXT - 1)}…` : v.text).replace(/\s+/g, ' ');
    if (byText.has(text)) continue;
    const given = goSqlPackageNames(v);
    byText.set(text, given ? { text, given } : { text });
  }
  return [...byText.values()];
}

/**
 * Can this expression carry a caller-chosen value into SQL text? False means
 * it is proven value-free (see {@link isGoValueFree}), or passed through a SQL
 * quoting call (`pgx.Identifier{…}.Sanitize()`, `pq.QuoteIdentifier`); unknown
 * shapes are unsafe.
 *
 * @param node The expression spliced into SQL text.
 * @param seen Identifiers already being resolved (cycle guard).
 * @returns True only when the expression is proven safe to splice into SQL.
 */
export function isGoSafeSqlExpression(node: GoSyntaxNode, seen: Set<string> = new Set()): boolean {
  return valueFree(node, { seen, sqlQuoting: true });
}

/**
 * The names an unsafe-looking SQL expression depends on that are declared in
 * neither its function nor its file — package-level names from a sibling file
 * of the same Go package. If every one of them is a `const` there, the
 * expression is value-free: a Go constant can only hold a compile-time value.
 * The per-file pass cannot see sibling files, so the corpus side settles it.
 *
 * @param node The expression spliced into SQL text.
 * @returns The sibling-file names the expression is safe given (non-empty), or
 *   null when it is unsafe for a reason no package constant can fix — or is
 *   already safe without one.
 */
export function goSqlPackageNames(node: GoSyntaxNode): string[] | null {
  const pending = new Set<string>();
  if (!valueFree(node, { seen: new Set(), sqlQuoting: true, pending })) return null;
  return pending.size > 0 ? [...pending].sort() : null;
}

/**
 * Is this expression proven to hold no caller-chosen value: literals, numbers,
 * and constants or variables assigned only such values in scope, joined with
 * `+`, `fmt.Sprintf`, `strings.Join` or `append`? Unknown shapes are not.
 * The language-neutral half of {@link isGoSafeSqlExpression} — a program name
 * or shell script passed to `exec.Command` is judged by it.
 *
 * @param node The expression to judge.
 * @returns True only when the expression is proven value-free.
 */
export function isGoValueFree(node: GoSyntaxNode): boolean {
  return valueFree(node, { seen: new Set(), sqlQuoting: false });
}

/**
 * The sibling-file names a non-SQL expression (a program name, a shell
 * script) is value-free given — {@link goSqlPackageNames} without SQL quoting
 * calls, for the package to settle.
 *
 * @param node The expression to judge.
 * @returns The names (non-empty), or null when unsafe for another reason or
 *   already safe without them.
 */
export function goValueFreePackageNames(node: GoSyntaxNode): string[] | null {
  const pending = new Set<string>();
  if (!valueFree(node, { seen: new Set(), sqlQuoting: false, pending })) return null;
  return pending.size > 0 ? [...pending].sort() : null;
}

/** How {@link valueFree} judges: the cycle guard; whether SQL quoting calls
 *  count as safe; and, when collecting, the names left to a sibling file. */
interface ValueFreeScope {
  readonly seen: Set<string>;
  readonly sqlQuoting: boolean;
  /** When present, a name declared nowhere in the file is assumed safe and
   *  recorded here, for the corpus side to check against the package. */
  readonly pending?: Set<string>;
  /** When judging a helper's result for its call sites: the helper, whose own
   *  parameters are recorded as `#i` instead of judged by every caller. */
  readonly symbolicParams?: GoSyntaxNode;
  /** Judging a value written as raw bytes (`b.WriteByte(x)`): a byte or rune
   *  is the character itself, not the digits it formats as, so a scalar type
   *  proves nothing. */
  readonly rawBytes?: boolean;
}

/** Go's numeric and bool basic types: a value of one prints only digits, a
 *  sign, a point, an exponent or true/false, whatever the caller passed. */
const SCALAR_TYPES = new Set([
  'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
  'float32', 'float64', 'byte', 'rune', 'bool',
]);

/** `fmt` calls that print their arguments' default formats and nothing else. */
const DEFAULT_FORMAT_CALLS = new Set(['fmt.Sprint', 'fmt.Sprintln']);

/**
 * Is this identifier a parameter or local declared with a numeric or bool
 * basic type (`func placeholder(n int)`, `var i int64`)? Such a value cannot
 * carry SQL text. Pointers are not counted.
 */
function scalarTyped(id: GoSyntaxNode): boolean {
  const declared = declaredTypeOf(id);
  return declared !== null && !declared.pointer && SCALAR_TYPES.has(declared.name);
}

/** Builtins whose result holds no caller-chosen text: `make` allocates zero
 *  values (its arguments are a type and sizes). */
const ZERO_VALUE_CALLS = new Set(['make', 'new']);

/**
 * {@link valueFree} for a call: quoting, numeric and zero-value builtins;
 * `fmt.Sprintf` judged verb by verb (or, with a non-literal format, format
 * and arguments alike); `strings.Join`, `append` and `fmt.Sprint` by their
 * arguments; any other call by the values its declaration can return.
 *
 * @param n The call.
 * @param scope How valueFree is judging.
 * @param recur valueFree under the same scope.
 * @returns Whether the call's result holds no caller-chosen text.
 */
function callValueFree(n: GoSyntaxNode, scope: ValueFreeScope, recur: (x: GoSyntaxNode) => boolean): boolean {
  const { sqlQuoting } = scope;
  const callee = calleeText(n);
  const args = callArguments(n);
  if ((sqlQuoting && QUOTING_CALLS.test(callee)) || NUMERIC_CALLS.test(callee) || ZERO_VALUE_CALLS.has(callee)) return true;
  if (callee === 'fmt.Sprintf' && args.length > 0 && isGoStringLiteral(args[0])) {
    if (hasOnlyNumericVerbs(args[0].text)) return true;
    // Judge each argument by the verb it fills: `%d` prints only digits
    // whatever the value, so only the text verbs' arguments must be value-free.
    const paired = goFormatCall(n);
    if (paired) return paired.values.every((v, i) => paired.scalar[i] || recur(v));
    return args.slice(1).every(recur);
  }
  // A format that is itself value-free (a closure's literal-only argument),
  // filled with value-free arguments, prints nothing caller-chosen.
  if (callee === 'fmt.Sprintf' && args.length > 0) return args.every(recur);
  if (callee === 'strings.Join' || callee === 'append' || DEFAULT_FORMAT_CALLS.has(callee)) {
    return args.every((a) => recur(a.type === 'variadic_argument' ? a.namedChildren[0] : a));
  }
  // `b.String()` of a builder kept in this function holds what was written
  // to it, byte for byte (`b.WriteByte(alphabet[i])` writes a constant's byte).
  // Writes repeat, so each piece's characters must be unable to join into a
  // quote, escape or comment marker (`--` from an alphabet holding `-`).
  const written = goBuilderWrites(n);
  if (written) {
    return written.every((w) => {
      const chars = writableCharacters(w);
      return chars !== null && spliceHazardIn(chars) === null && valueFree(w, { ...scope, rawBytes: true });
    });
  }
  return resultValueFree(n, 0, scope);
}

/**
 * The characters a builder write can put down: a literal's own, or for
 * `alphabet[i]` every character of the constant string `alphabet`. Null for
 * any other write, whose characters this reader cannot list.
 *
 * @param write One argument of a builder's write method.
 * @returns The characters it can write, or null.
 */
function writableCharacters(write: GoSyntaxNode): string | null {
  const w = unparen(write);
  if (isGoStringLiteral(w) || w.type === 'rune_literal') return literalText(w);
  const operand = w.type === 'index_expression' ? unparen(w.childForFieldName('operand') ?? w) : null;
  if (operand?.type !== 'identifier') return null;
  const fn = enclosingFunction(operand);
  const local = fn ? resolveName(fn, operand.text, false) : 'undeclared';
  const values = local !== 'undeclared' ? local : resolveName(sourceFile(operand), operand.text, true);
  if (!Array.isArray(values) || values.length !== 1 || values[0] instanceof CallResult) return null;
  const only = unparen(values[0]);
  return isGoStringLiteral(only) ? literalText(only) : null;
}

function valueFree(node: GoSyntaxNode, scope: ValueFreeScope): boolean {
  const { seen, pending } = scope;
  const recur = (x: GoSyntaxNode): boolean => valueFree(x, scope);
  const n = unparen(node);
  if (isGoStringLiteral(n) || NUMBER_LITERALS.has(n.type) || n.type === 'true' || n.type === 'false' || n.type === 'nil') return true;
  if (isPlus(n)) return goConcatOperands(n).every(recur);
  if (n.type === 'composite_literal' || n.type === 'literal_value') return literalValueFree(n, recur);

  if (n.type === 'identifier') {
    if (!scope.rawBytes && scalarTyped(n)) return true;
    // The value of the write this use reads (`k, err := clean(k)` before it):
    // judged before the self-reference shortcut, since the right side's `k`
    // is the earlier value. Each step moves strictly earlier in the text.
    const write = lastWholeWrite(n);
    if (write && (write.index === null ? recur(write.value) : resultValueFree(write.value, write.index, scope))) return true;
    const fn = enclosingFunction(n);
    const key = `${n.text}@${fn?.startIndex ?? -1}`;
    if (seenBefore(seen, key)) return true; // a self-reference (x = append(x, …)) adds nothing new
    seen.add(key);
    if (checkedAgainstIdentifierPattern(n, { ...GUARD_NAMES, pending })) return true;
    // An element of a slice an earlier loop checked element by element.
    if (rangeOverCheckedElements(n, { ...GUARD_NAMES, pending })) return true;
    const local = fn ? resolveName(fn, n.text, false) : 'undeclared';
    const values = local !== 'undeclared' ? local : resolveName(sourceFile(n), n.text, true);
    if (values === 'undeclared' && pending) {
      pending.add(n.text);
      return true;
    }
    // A package-level `var` declared in this file may also be assigned in a
    // sibling file: the package settles it on every file's writes (this one's
    // included), so it is value-free only given the package.
    if (local === 'undeclared' && Array.isArray(values) && scopeIndex(sourceFile(n), true).get(n.text)?.packageVar) {
      if (!pending) return false;
      pending.add(n.text);
      return true;
    }
    const param = values === 'unknown' && pending && fn && fn.startIndex === scope.symbolicParams?.startIndex
      ? scopeIndex(fn, false).get(n.text)?.param : undefined;
    if (param !== undefined) {
      pending!.add(`#${param}`);
      return true;
    }
    const given = values === 'unknown' && fn ? closureArguments(fn, n.text) : null;
    if (given) return given.every(recur);
    const slot = values === 'unknown' && pending && fn ? parameterSlot(fn, n.text) : null;
    if (slot) {
      pending!.add(slot.token);
      return slot.values.every((v) => (v instanceof CallResult ? resultValueFree(v.call, v.index, scope) : recur(v)));
    }
    return Array.isArray(values) && values.every((v) => (v instanceof CallResult ? resultValueFree(v.call, v.index, scope) : recur(v)));
  }

  if (n.type === 'call_expression') return callValueFree(n, scope, recur);

  if (n.type === 'variadic_argument' && n.namedChildren[0]) return recur(n.namedChildren[0]);
  // An element or sub-slice of a value-free container is value-free, whatever
  // the index: every element it can hold is (`args[0]` over a range of a
  // literal `[][]string`, `table[key]` of a literal map).
  if (n.type === 'index_expression' || n.type === 'slice_expression') {
    const operand = n.childForFieldName('operand');
    return operand !== null && recur(operand);
  }
  if (n.type === 'selector_expression') {
    // A field path a guard checked (`if !re.MatchString(t.Name) { return }`).
    if (checkedAgainstIdentifierPattern(n, { ...GUARD_NAMES, pending })) return true;
    if (nestedReceiverFieldValueFree(n, pending)) return true;
    if (pending) return selectorValueFree(n, scope, pending);
  }
  return false;
}

/**
 * `r.opts.Schema` in a method of `R`: value-free when every write of `R.opts`
 * stores a name (`&R{opts: opts}`) whose `.Schema` was checked at that write
 * by a guard (`if err := validateIDs(opts.Schema, opts.Table); err != nil {
 * return … }`). This file's writes are judged here; every file's, through the
 * package token `R.opts.Schema=` (see {@link goNestedFieldVerdicts}).
 */
function nestedReceiverFieldValueFree(n: GoSyntaxNode, pending: Set<string> | undefined): boolean {
  const inner = n.childForFieldName('operand');
  const field = n.childForFieldName('field')?.text;
  if (!pending || inner?.type !== 'selector_expression' || !field) return false;
  const owner = ownerTypeOf(inner.childForFieldName('operand'));
  const stored = inner.childForFieldName('field')?.text;
  if (!owner || !stored || fieldWrites(sourceFile(n)).has(goOpaqueWritesToken(owner))) return false;
  pending.add(goNestedFieldToken(owner, stored, field));
  const writes = fieldWrites(sourceFile(n)).get(goFieldToken(owner, stored)) ?? [];
  return writes.every((w) => checkedSubfields(w, pending, field)?.has(field) ?? false);
}

/** The token a nested receiver field stands for: `Repo.opts.Schema=`. */
export function goNestedFieldToken(owner: string, stored: string, field: string): string {
  return `${owner}.${stored}.${field}=`;
}

/** The key under which each file reports its writes of `R.opts`: `Repo.opts.{}=`. */
export function goNestedWritesKey(owner: string, stored: string): string {
  return `${owner}.${stored}.{}=`;
}

/**
 * The sub-fields of a written value that a guard checked at the write: for a
 * write of `opts`, each `X` such that `opts.X` is checked before it. Null when
 * the value is not a name or field path (nothing can be said of its fields).
 */
function checkedSubfields(write: GoSyntaxNode, pending: Set<string> | undefined, only?: string): Set<string> | null {
  const base = fieldPath(write);
  const fn = enclosingFunction(write);
  if (!base || !fn) return null;
  const candidates = new Set<string>(only ? [only] : []);
  // The sub-fields the function reads, and those a validator of this file it
  // passes the value to reads of its parameter (`validate(t)` checking `t.Key`).
  const collect = (root: GoSyntaxNode, name: string): void => {
    walkEach<GoSyntaxNode>(root, (x) => x.namedChildren, (x) => {
      if (x.type === 'selector_expression') {
        const p = fieldPath(x);
        const rest = p?.startsWith(`${name}.`) ? p.slice(name.length + 1) : null;
        if (rest && !rest.includes('.')) candidates.add(rest);
      }
    });
  };
  if (!only) {
    collect(fn, base);
    walkEach<GoSyntaxNode>(fn, (x) => x.namedChildren, (x) => {
      const callee = x.type === 'call_expression' ? x.childForFieldName('function') : null;
      const index = callee?.type === 'identifier' ? callArguments(x).findIndex((a) => fieldPath(a) === base) : -1;
      const decl = index >= 0 ? declarationsNamed(sourceFile(x), callee!.text, false)[0] : undefined;
      const param = decl?.childForFieldName('parameters')?.namedChildren
        .flatMap((p) => p.namedChildren.filter((c) => c.type === 'identifier'))[index];
      if (decl && param) collect(decl, param.text);
    });
  }
  return new Set([...candidates].filter((x) => checkedAgainstIdentifierPattern(write, { ...GUARD_NAMES, pending }, `${base}.${x}`)));
}

/**
 * This file's writes of each receiver field, for nested-field tokens: per
 * `R.f`, under `R.f.{}=`, one verdict naming this file (`@<id>`), each
 * sub-field checked at every write here (`@<id>.X`), and the package names
 * those checks rest on. Null when a write stores anything but a name. Every
 * writing file reports, so the package can tell an unchecked writer from a
 * missing one.
 */
function goNestedFieldVerdicts(root: GoSyntaxNode): Map<string, Array<readonly string[] | null>> {
  const out = new Map<string, Array<readonly string[] | null>>();
  const id = `@${fileId(root)}`;
  for (const [token, values] of fieldWrites(root)) {
    const m = /^([^.*]+)\.([^.#]+)=$/.exec(token);
    if (!m) continue;
    const pending = new Set<string>();
    const sets = values.map((v) => checkedSubfields(v, pending));
    if (sets.some((x) => x === null)) {
      out.set(goNestedWritesKey(m[1], m[2]), [null]);
      continue;
    }
    const common = [...sets[0]!].filter((x) => sets.every((set) => set!.has(x)));
    out.set(goNestedWritesKey(m[1], m[2]), [[id, ...common.map((x) => `${id}.${x}`), ...pending].sort()]);
  }
  return out;
}

/** A stable identity for one file's syntax tree (FNV-1a of its text). */
function fileId(root: GoSyntaxNode): string {
  // Read once: each `.text` read copies the whole file out of the parser, and
  // reading it per character made this quadratic in file size.
  const text = root.text;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}

/**
 * A composite literal (`T{…}`) or an elided element literal (`{…}` inside
 * `[]T{…}`, whose type is the outer one's element type) is value-free when its
 * values are. A map's keys are values too (a range variable can hold them); a
 * struct's keys are field names, a slice's constant indexes. In an elided
 * literal a bare-identifier key is a field name and any other key a value.
 */
function literalValueFree(n: GoSyntaxNode, recur: (x: GoSyntaxNode) => boolean): boolean {
  const unwrap = (el: GoSyntaxNode | undefined): GoSyntaxNode | undefined =>
    el?.type === 'literal_element' ? el.namedChildren[0] : el;
  const elided = n.type === 'literal_value';
  const keysAreValues = !elided && n.childForFieldName('type')?.type === 'map_type';
  const body = elided ? n : n.childForFieldName('body');
  return (body?.namedChildren ?? []).every((el) => {
    if (el.type !== 'keyed_element') {
      const inner = unwrap(el);
      return inner !== undefined && recur(inner);
    }
    return el.namedChildren.every((part, i) => {
      const inner = unwrap(part);
      if (!inner) return false;
      const isKey = i === 0 && el.namedChildren.length > 1;
      if (isKey && !keysAreValues && (!elided || inner.type === 'identifier' || inner.type === 'field_identifier')) return true;
      return recur(inner);
    });
  });
}

/**
 * `x.field`: on a method's receiver, every write of the field, here and in the
 * package's other files, must be value-free (`Store.stage=`). On any other
 * value, a field of a value-free value (a range element of a list of
 * literals) is value-free — unless some write puts a caller's value in a field
 * of that name through an alias, so every write of `.field`, under any owner,
 * in every file must be value-free too (`?.field=`).
 */
function selectorValueFree(n: GoSyntaxNode, scope: ValueFreeScope, pending: Set<string>): boolean {
  const operand = n.childForFieldName('operand');
  const field = n.childForFieldName('field')?.text;
  if (!field) return false;
  const receiver = receiverTypeOf(operand);
  if (receiver) {
    pending.add(goFieldToken(receiver, field));
    return fieldWritesValueFree(sourceFile(n), receiver, field, scope) !== false;
  }
  // Two readings, either enough: the operand's own values (a parameter traced
  // to its callers), or — for a typed parameter — every write of its type's
  // field. When both hold here, the package decides which settles.
  const routes: string[][] = [];
  if (operand?.type === 'identifier') {
    const element = rangeElementType(operand);
    const tried = new Set<string>([goAnyFieldToken(field, element)]);
    const inner: ValueFreeScope = { ...scope, seen: new Set(scope.seen), pending: tried };
    if (valueFree(operand, inner) && anyFieldWritesValueFree(sourceFile(n), field, inner, element)) routes.push([...tried]);
  }
  const owner = ownerTypeOf(operand);
  if (owner) {
    const tried = new Set<string>([goFieldToken(owner, field)]);
    if (fieldWritesValueFree(sourceFile(n), owner, field, { ...scope, seen: new Set(scope.seen), pending: tried }) !== false) routes.push([...tried]);
  }
  if (routes.length === 0) return false;
  if (routes.length === 1) for (const t of routes[0]) pending.add(t);
  else pending.add(goEitherToken(routes));
  return true;
}

/** A name that settles when every name of any one of `routes` does:
 *  `either:[["a","b"],["c"]]`. */
export function goEitherToken(routes: readonly (readonly string[])[]): string {
  return `either:${JSON.stringify(routes.map((r) => [...r].sort()))}`;
}

/** The token for every write of a field name under any owner: `?.name=`.
 *  With the reading value's element type known, only that type's writes and
 *  those of unknown owner count: `?{}.name=` (an anonymous struct), `?T.name=`. */
export function goAnyFieldToken(field: string, element: { name: string | null } | null = null): string {
  return `?${element ? element.name ?? '{}' : ''}.${field}=`;
}

/**
 * The element type of the literal list a range variable iterates
 * (`for _, f := range []struct{…}{…}` → an anonymous struct; `range []T{…}`
 * → `T`): `{ name: null }` for an anonymous struct, `{ name: 'T' }` for a named
 * type, null when the variable is not a range over a literal list.
 */
function rangeElementType(id: GoSyntaxNode): { name: string | null } | null {
  for (let p = id.parent; p; p = p.parent) {
    if (FUNCTION_TYPES.has(p.type)) return null;
    if (p.type !== 'for_statement') continue;
    const clause = p.namedChildren.find((c) => c.type === 'range_clause');
    if (!clause?.childForFieldName('left')?.namedChildren.some((c) => c.text === id.text)) continue;
    const list = unparen(clause.childForFieldName('right') ?? clause);
    if (list.type !== 'composite_literal') return null;
    const listType = list.childForFieldName('type');
    if (listType?.type !== 'slice_type' && listType?.type !== 'array_type') return null;
    const element = listType.childForFieldName('element');
    if (element?.type === 'struct_type') return { name: null };
    const name = namedType(element);
    return name ? { name } : null;
  }
  return null;
}

/** Are all of a file's writes of `field`, under any owner, value-free? With
 *  the reading value's element type known, a write owned by another named
 *  type cannot reach it (Go's types are nominal), so only that type's writes
 *  and those of unknown owner (`*`) count. */
function anyFieldWritesValueFree(file: GoSyntaxNode, field: string, scope: ValueFreeScope, element: { name: string | null } | null = null): boolean {
  const key = `${goAnyFieldToken(field, element)}@${file.startIndex}`;
  if (seenBefore(scope.seen, key)) return true;
  scope.seen.add(key);
  for (const [token, writes] of fieldWrites(file)) {
    if (!token.endsWith(`.${field}=`)) continue;
    if (element && token !== goFieldToken('*', field) && token !== goFieldToken(element.name ?? '*', field)) continue;
    if (!writes.every((w) => w.type !== 'selector_expression' && valueFree(w, scope))) return false;
  }
  return true;
}

/** The token a field's writes left to the package stand for: `Store.stage=`;
 *  `*.stage=` collects writes whose owner type is not known. */
export function goFieldToken(owner: string, field: string): string {
  return `${owner}.${field}=`;
}

/** The named type of a method's receiver when `operand` is that receiver. */
function receiverTypeOf(operand: GoSyntaxNode | null): string | null {
  if (operand?.type !== 'identifier') return null;
  for (let fn = enclosingFunction(operand); fn; fn = enclosingFunction(fn)) {
    if (fn.type !== 'method_declaration') continue;
    const param = fn.childForFieldName('receiver')?.namedChildren.find((c) => c.type === 'parameter_declaration');
    if (param?.childForFieldName('name')?.text !== operand.text) return null;
    return namedType(param.childForFieldName('type'));
  }
  return null;
}

/**
 * The named struct type whose fields `operand.f` reads: a method's receiver,
 * or a parameter of the nearest enclosing function declared `p T` / `p *T`
 * and never redeclared in its body. Every value of `T` is built by a write
 * the package can see (a keyed literal, a field assignment) unless a pointer
 * to one escapes into a call (see {@link fieldWrites}).
 */
function ownerTypeOf(operand: GoSyntaxNode | null): string | null {
  const receiver = receiverTypeOf(operand);
  if (receiver || operand?.type !== 'identifier') return receiver;
  const fn = enclosingFunction(operand);
  const decl = fn?.childForFieldName('parameters')?.namedChildren.find((p) =>
    p.type === 'parameter_declaration' && p.namedChildren.some((c) => c.type === 'identifier' && c.text === operand.text));
  if (!fn || !decl || scopeIndex(fn, false).get(operand.text)?.declared) return null;
  return namedType(decl.childForFieldName('type'));
}

/**
 * The type a field write `x.f` belongs to: the method receiver's or
 * parameter's type ({@link ownerTypeOf}), else a local variable's declared
 * named type (`var p payload`, `p := payload{…}`), else unknown (`*`, a write
 * every type's `f` must assume). Without the local case, `rows.Scan(&p.purpose)`
 * would make every `.purpose` in the file unprovable.
 *
 * @param operand The selector's operand.
 * @returns The owning type's name, or `*`.
 */
function writeOwner(operand: GoSyntaxNode | null): string {
  return ownerTypeOf(operand) ?? (operand?.type === 'identifier' ? declaredTypeOf(operand)?.name : undefined) ?? '*';
}

/** The token for writes of a type's values this reader cannot see (a
 *  positional literal, a pointer handed to a call): `T.#=`. */
export function goOpaqueWritesToken(owner: string): string {
  return `${owner}.#=`;
}

/**
 * `T` when `arg` hands a call a pointer to a value of `T`: `&x` or `p` where
 * `x` is declared `T` and `p` `*T` (a parameter, `var x T`, `x := T{…}`,
 * `x := &T{…}`). The callee — a decoder, a scanner — can write any field.
 */
function escapingPointerType(arg: GoSyntaxNode): string | null {
  const a = unparen(arg);
  const addressed = a.type === 'unary_expression' && a.childForFieldName('operator')?.text === '&';
  const target = addressed ? unparen(a.childForFieldName('operand') ?? a) : a;
  if (target.type !== 'identifier') return null;
  const declared = declaredTypeOf(target);
  return declared && (addressed || declared.pointer) ? declared.name : null;
}

/** A named type, and whether the name holds a pointer to it. */
interface DeclaredType { readonly name: string; readonly pointer: boolean }

/** A local name's declared named type, with whether it is a pointer to it. */
function declaredTypeOf(id: GoSyntaxNode): DeclaredType | null {
  for (let fn = enclosingFunction(id); fn; fn = enclosingFunction(fn)) {
    const params = [...(fn.childForFieldName('parameters')?.namedChildren ?? []), ...(fn.childForFieldName('receiver')?.namedChildren ?? [])];
    const param = params.find((p) => p.namedChildren.some((c) => c.type === 'identifier' && c.text === id.text));
    if (param) return typeOfDeclaration(param.childForFieldName('type'));
    const found = localDeclarations(fn).get(id.text);
    if (found) return found;
  }
  return null;
}

function typeOfDeclaration(type: GoSyntaxNode | null): DeclaredType | null {
  const name = namedType(type);
  return name ? { name, pointer: type?.type === 'pointer_type' } : null;
}

/** {@link localDeclarations} per parse, then per function start. */
const localDeclarationsCache = new WeakMap<object, Map<number, Map<string, DeclaredType>>>();

/**
 * Each name's declared type in a function: from the first `var x T` or
 * `x := T{…}` / `x := &T{…}`, in document order (nested functions included),
 * that gives it a named type. One walk per function, where each lookup once
 * walked the function again.
 */
function localDeclarations(fn: GoSyntaxNode): Map<string, DeclaredType> {
  const perTree = fn.tree ? localDeclarationsCache.get(fn.tree) ?? new Map<number, Map<string, DeclaredType>>() : null;
  if (fn.tree && perTree && !localDeclarationsCache.has(fn.tree)) localDeclarationsCache.set(fn.tree, perTree);
  const cached = perTree?.get(fn.startIndex);
  if (cached) return cached;
  const out = new Map<string, DeclaredType>();
  const record = (name: string, type: DeclaredType | null) => { if (type && !out.has(name)) out.set(name, type); };
  walkEach<GoSyntaxNode>(fn, (x) => x.namedChildren, (n) => {
    if (n.type === 'var_spec') {
      const type = typeOfDeclaration(n.childForFieldName('type'));
      for (const c of n.namedChildren) if (c.type === 'identifier') record(c.text, type);
    } else if (n.type === 'short_var_declaration') {
      const left = n.childForFieldName('left')?.namedChildren ?? [];
      const right = n.childForFieldName('right')?.namedChildren ?? [];
      if (right.length !== left.length) return;
      // The first left-hand name matching wins in a lookup; later duplicates never answer.
      const seen = new Set<string>();
      left.forEach((l, i) => {
        if (seen.has(l.text)) return;
        seen.add(l.text);
        const v = unparen(right[i]);
        const addressed = v.type === 'unary_expression' && v.childForFieldName('operator')?.text === '&';
        const lit = addressed ? unparen(v.childForFieldName('operand') ?? v) : v;
        const name = lit.type === 'composite_literal' ? namedType(lit.childForFieldName('type')) : null;
        record(l.text, name ? { name, pointer: addressed } : null);
      });
    }
  });
  perTree?.set(fn.startIndex, out);
  return out;
}

/** `T`, `*T` or `T[…]` → `T`; anything else null. */
function namedType(type: GoSyntaxNode | null): string | null {
  let t = type;
  while (t && (t.type === 'pointer_type' || t.type === 'generic_type')) {
    t = t.type === 'pointer_type' ? t.namedChildren[0] ?? null : t.childForFieldName('type');
  }
  return t?.type === 'type_identifier' ? t.text : null;
}

/** {@link fieldWrites} per file root: one walk per tree, not one per read. */
const fieldWritesCache = new WeakMap<object, Map<string, GoSyntaxNode[]>>();

/**
 * The writes of a field in a file: `T{field: v}` and `&T{field: v}`, and
 * `x.field = v`, owned by `T` when `x` is a `T` method's receiver, else by an
 * unknown type (`*`).
 *
 * @param file A Go file's root.
 * @returns Field token (see {@link goFieldToken}) → the values written.
 */
function fieldWrites(file: GoSyntaxNode): Map<string, GoSyntaxNode[]> {
  // Node wrappers are not stable identities; the tree is (as for scopeIndexes).
  const tree = (file as unknown as { tree?: object }).tree;
  const cached = tree ? fieldWritesCache.get(tree) : undefined;
  if (cached) return cached;
  const out = new Map<string, GoSyntaxNode[]>();
  if (tree) fieldWritesCache.set(tree, out);
  const add = (token: string, value: GoSyntaxNode): void => {
    const list = out.get(token);
    if (list) list.push(value);
    else out.set(token, [value]);
  };
  walkEach<GoSyntaxNode>(file, (x) => x.namedChildren, (n) => {
    if (n.type === 'call_expression') {
      for (const a of callArguments(n)) {
        const escaped = escapingPointerType(a);
        if (escaped) add(goOpaqueWritesToken(escaped), a);
        // `&x.f` handed to a call (`rows.Scan(&x.f)`): a write of f it cannot see.
        const u = unparen(a);
        const target = u.type === 'unary_expression' && u.childForFieldName('operator')?.text === '&' ? unparen(u.childForFieldName('operand') ?? u) : null;
        const field = target?.type === 'selector_expression' ? target.childForFieldName('field')?.text : undefined;
        if (field && target) add(goFieldToken(writeOwner(target.childForFieldName('operand')), field), a);
      }
    }
    if (n.type === 'composite_literal') {
      const owner = namedType(n.childForFieldName('type'));
      const elements = n.childForFieldName('body')?.namedChildren.filter((el) => el.type !== 'comment') ?? [];
      if (owner && elements.some((el) => el.type !== 'keyed_element')) add(goOpaqueWritesToken(owner), n);
      for (const el of owner ? n.childForFieldName('body')?.namedChildren ?? [] : []) {
        if (el.type !== 'keyed_element' || el.namedChildren.length < 2) continue;
        const key = el.namedChildren[0].namedChildren[0] ?? el.namedChildren[0];
        const value = el.namedChildren[1].type === 'literal_element' ? el.namedChildren[1].namedChildren[0] : el.namedChildren[1];
        if (key?.type === 'identifier' || key?.type === 'field_identifier') add(goFieldToken(owner!, key.text), value);
      }
    } else if (n.type === 'assignment_statement') {
      const left = n.childForFieldName('left')?.namedChildren ?? [];
      const right = n.childForFieldName('right')?.namedChildren ?? [];
      for (const [i, target] of left.entries()) {
        const t = unparen(target);
        if (t.type !== 'selector_expression') continue;
        const field = t.childForFieldName('field')?.text;
        if (!field) continue;
        const owner = writeOwner(t.childForFieldName('operand'));
        // `a.x, a.y = f()` holds call results this reader does not pair: unknown.
        add(goFieldToken(owner, field), right.length === left.length ? right[i] : target);
      }
    }
  });
  return out;
}

/** Are the file's writes of `owner.field` all value-free? Null when it writes none. */
function fieldWritesValueFree(file: GoSyntaxNode, owner: string, field: string, scope: ValueFreeScope): boolean | null {
  // A write whose value reads the same field adds no new value: the cycle is
  // judged by the field's other writes.
  const key = `${goFieldToken(owner, field)}@${file.startIndex}`;
  if (seenBefore(scope.seen, key)) return true;
  scope.seen.add(key);
  if (fieldWrites(file).has(goOpaqueWritesToken(owner))) return false;
  const writes = [...(fieldWrites(file).get(goFieldToken(owner, field)) ?? []), ...(fieldWrites(file).get(goFieldToken('*', field)) ?? [])];
  if (writes.length === 0) return null;
  return writes.every((w) => w.type !== 'selector_expression' && valueFree(w, scope));
}


/**
 * Is result `index` of a call value-free? It is when the called function or
 * method is declared in this file and every `return` gives a value-free value
 * in that position. A function declared elsewhere is left to the corpus side
 * as `name()#index` when collecting (see {@link goSqlPackageNames}); otherwise
 * it is unknown, so unsafe.
 */
function resultValueFree(call: GoSyntaxNode, index: number, scope: ValueFreeScope): boolean {
  const target = calledName(call);
  if (!target) return false;
  const decls = declarationsNamed(sourceFile(call), target.name, target.method);
  // Which of this call's arguments are value-free here, with what they rest on:
  // a helper that only joins its parameters is judged at each call, not by
  // its worst caller.
  const args = callArguments(call);
  const judged = new Map<number, Set<string> | null>();
  const freeArg = (i: number): Set<string> | null => {
    if (!judged.has(i)) {
      const rests = new Set<string>();
      const a = args[i];
      judged.set(i, a && valueFree(a, { ...scope, seen: new Set(scope.seen), pending: rests }) ? rests : null);
    }
    return judged.get(i)!;
  };
  const atThisCall = (deps: Iterable<string>): boolean => [...deps].every((d) => {
    const param = /^#(\d+)$/.exec(d);
    if (!param) {
      if (!scope.pending) return false;
      scope.pending.add(d);
      return true;
    }
    const rests = freeArg(Number(param[1]));
    if (!rests) return false;
    if (rests.size > 0 && !scope.pending) return false;
    for (const x of rests) scope.pending!.add(x);
    return true;
  });
  if (decls.length === 0) {
    if (!scope.pending) return false;
    const free = args.map((_, i) => i).filter((i) => freeArg(i) !== null);
    for (const i of free) for (const x of freeArg(i)!) scope.pending.add(x);
    scope.pending.add(goCallResultToken(target.name, index, free));
    return true;
  }
  return decls.every((decl) => {
    // Judged per call once per helper and result: a recursive helper re-entering
    // here is judged the package-wide way instead.
    const key = `call:${decl.startIndex}#${index}`;
    if (!seenBefore(scope.seen, key)) {
      scope.seen.add(key);
      const deps = new Set<string>();
      const symbolic = declarationResultValueFree(decl, index, { seen: new Set(scope.seen), sqlQuoting: scope.sqlQuoting, pending: deps, symbolicParams: decl });
      scope.seen.delete(key);
      if (symbolic) return atThisCall(deps);
    }
    return declarationResultValueFree(decl, index, scope);
  });
}

/** The token a sibling-file call's result stands for, with the arguments
 *  value-free at this call: `qualify()~0@0,1` (see goSymbolicResults). */
export function goCallResultToken(name: string, index: number, freeArgs: readonly number[]): string {
  return `${name}()~${index}@${freeArgs.join(',')}`;
}

/** The key under which a file reports a function's results in terms of its
 *  own parameters (`#i`): `qualify()~`. */
export function goSymbolicResultsKey(name: string): string {
  return `${name}()~`;
}

/** The name a call reaches in this package: `f(…)` a function, `x.m(…)` a
 *  method. Null for anything else: a function of an imported package
 *  (`strconv.Quote(…)`), or a func value from an expression. */
function calledName(call: GoSyntaxNode): { name: string; method: boolean } | null {
  const fn = call.childForFieldName('function');
  if (fn?.type === 'identifier') return { name: fn.text, method: false };
  if (fn?.type !== 'selector_expression') return null;
  const operand = fn.childForFieldName('operand');
  if (operand?.type === 'identifier' && importedPackageNames(sourceFile(call)).has(operand.text)) return null;
  const field = fn.childForFieldName('field');
  return field ? { name: field.text, method: true } : null;
}

/** The names a file's imports are used by: an import's alias, else the last
 *  segment of its path (`database/sql` → `sql`). */
function importedPackageNames(file: GoSyntaxNode): Set<string> {
  // Asked once per call judged: read once per tree (node wrappers are not
  // stable identities; the tree is, as for fieldWrites).
  const tree = (file as unknown as { tree?: object }).tree;
  const cached = tree ? importedNamesCache.get(tree) : undefined;
  if (cached) return cached;
  const names = new Set<string>();
  if (tree) importedNamesCache.set(tree, names);
  const visit = (__n: GoSyntaxNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [GoSyntaxNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [GoSyntaxNode];
      const __next: [GoSyntaxNode][] = [];
      const __queue = (q0: GoSyntaxNode): void => { __next.push([q0]); };
      ((): void => {
        if (n.type === 'import_spec') {
          const alias = n.childForFieldName('name')?.text;
          const path = n.childForFieldName('path')?.text.replace(/^["`]|["`]$/g, '') ?? '';
          names.add(alias ?? path.slice(path.lastIndexOf('/') + 1));
          return;
        }
        if (n.type === 'import_declaration' || n.type === 'import_spec_list') for (const c of n.namedChildren) __queue(c);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  for (const decl of file.namedChildren) if (decl.type === 'import_declaration') visit(decl);
  return names;
}

const importedNamesCache = new WeakMap<object, Set<string>>();
const declarationsCache = new WeakMap<object, Map<string, GoSyntaxNode[]>>();

/** The file's top-level functions (or methods, of any receiver) with a name.
 *  Indexed once per tree: a generated file has thousands of declarations, and
 *  every call judged looks its callee up here. */
function declarationsNamed(file: GoSyntaxNode, name: string, method: boolean): GoSyntaxNode[] {
  const tree = (file as unknown as { tree?: object }).tree;
  let index = tree ? declarationsCache.get(tree) : undefined;
  if (!index) {
    index = new Map();
    for (const d of file.namedChildren) {
      if (d.type !== 'method_declaration' && d.type !== 'function_declaration') continue;
      const declName = d.childForFieldName('name')?.text;
      if (!declName) continue;
      const key = `${d.type === 'method_declaration' ? 'm' : 'f'}:${declName}`;
      const list = index.get(key);
      if (list) list.push(d); else index.set(key, [d]);
    }
    if (tree) declarationsCache.set(tree, index);
  }
  return index.get(`${method ? 'm' : 'f'}:${name}`) ?? [];
}

/**
 * Judgments in progress whose verdict may be cached: each with the `seen` keys
 * it started under. A recursion guard that fires on one of those keys leans on
 * the caller's path, so that judgment's verdict is not cached.
 */
const memoFrames: Array<{ outer: ReadonlySet<string>; leaned: boolean; looked: Set<string> }> = [];

/**
 * A recursion guard's lookup: has `key` been seen on this path? Every
 * judgment in progress records the key it looked up (a cached verdict is
 * reused only where none of them is seen yet), and one that started with the
 * key already seen leans on its caller's path and is not cached.
 */
function seenBefore(seen: ReadonlySet<string>, key: string): boolean {
  for (const frame of memoFrames) frame.looked.add(key);
  if (!seen.has(key)) return false;
  for (const frame of memoFrames) if (frame.outer.has(key)) frame.leaned = true;
  return true;
}

/** Per tree: a declaration's result verdict and the names it rests on, keyed by
 *  declaration, result, and judging mode. A generated file calls the same
 *  accessor methods thousands of times; each is judged once. */
const resultVerdicts = new WeakMap<object, Map<string, { free: boolean; rests: readonly string[]; looked: readonly string[]; added: readonly string[] }>>();

/** Does every `return` of a declaration give a value-free value at `index`? */
function declarationResultValueFree(decl: GoSyntaxNode, index: number, scope: ValueFreeScope): boolean {
  const key = `return:${decl.startIndex}#${index}`;
  if (seenBefore(scope.seen, key)) return true; // recursion adds no new value
  const tree = (decl as unknown as { tree?: object }).tree;
  let verdicts = tree ? resultVerdicts.get(tree) : undefined;
  if (tree && !verdicts) resultVerdicts.set(tree, (verdicts = new Map()));
  const memoKey = `${decl.startIndex}#${index}|${scope.sqlQuoting ? 'q' : ''}|${scope.symbolicParams?.startIndex ?? ''}|${scope.pending ? 'p' : ''}`;
  const known = verdicts?.get(memoKey);
  if (known && !known.looked.some((k) => scope.seen.has(k))) {
    // As the judgment would have: its lookups, its marks on the path, its names.
    for (const frame of memoFrames) for (const k of known.looked) frame.looked.add(k);
    for (const k of known.added) scope.seen.add(k);
    if (known.free && scope.pending) for (const r of known.rests) scope.pending.add(r);
    return known.free;
  }
  const frame = { outer: new Set(scope.seen), leaned: false, looked: new Set<string>() };
  memoFrames.push(frame);
  const rests = new Set<string>();
  let free: boolean;
  try {
    free = returnsValueFree(decl, index, { ...scope, pending: scope.pending ? rests : undefined });
  } finally {
    memoFrames.pop();
  }
  if (free && scope.pending) for (const r of rests) scope.pending.add(r);
  for (const k of frame.looked) for (const outer of memoFrames) outer.looked.add(k);
  if (!frame.leaned) {
    const added = [...scope.seen].filter((k) => !frame.outer.has(k));
    verdicts?.set(memoKey, { free, rests: [...rests], looked: [...frame.looked], added });
  }
  return free;
}

/** The body of {@link declarationResultValueFree}, uncached. */
function returnsValueFree(decl: GoSyntaxNode, index: number, scope: ValueFreeScope): boolean {
  scope.seen.add(`return:${decl.startIndex}#${index}`);
  const results = resultCount(decl);
  const returns = returnStatements(decl.childForFieldName('body'));
  if (returns.length === 0 || index >= results) return false;
  return returns.every((ret) => {
    const values = ret.namedChildren[0]?.type === 'expression_list' ? ret.namedChildren[0].namedChildren : ret.namedChildren;
    if (values.length === 0) return false; // a bare return of named results
    if (values.length === 1 && results > 1) {
      const inner = unparen(values[0]);
      return inner.type === 'call_expression' && resultValueFree(inner, index, scope);
    }
    const value = values[index];
    return value !== undefined && valueFree(value, scope);
  });
}

/** How many values a function returns (its result list, or one plain type). */
function resultCount(decl: GoSyntaxNode): number {
  const result = decl.childForFieldName('result');
  if (!result) return 0;
  if (result.type !== 'parameter_list') return 1;
  return result.namedChildren.reduce((sum, p) => {
    const names = p.namedChildren.filter((c) => c.type === 'identifier').length;
    return sum + Math.max(names, 1);
  }, 0);
}

/** A body's `return` statements, not those of closures inside it. */
function returnStatements(body: GoSyntaxNode | null): GoSyntaxNode[] {
  const out: GoSyntaxNode[] = [];
  const visit = (__n: GoSyntaxNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [GoSyntaxNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [GoSyntaxNode];
      const __next: [GoSyntaxNode][] = [];
      const __queue = (q0: GoSyntaxNode): void => { __next.push([q0]); };
      ((): void => {
        if (n.type === 'return_statement') out.push(n);
        if (n.type === 'func_literal') return;
        for (const c of n.namedChildren) __queue(c);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  if (body) visit(body);
  return out;
}

/** The token a call result left to the package stands for: `relation()#0`. */
export function goResultToken(name: string, index: number): string {
  return `${name}()#${index}`;
}

/**
 * Each top-level function's and method's results, judged for the package: per
 * result, null when it can hold a caller-chosen value, else the sibling-file
 * names it is value-free given (empty when none). Same-named declarations
 * (methods of different types) are combined: a result is value-free only when
 * it is in every one.
 *
 * @param root A Go file's root node.
 * @returns Function or method name → per-result verdict.
 */
export function goDeclarationResults(root: GoSyntaxNode): Map<string, Array<readonly string[] | null>> {
  const out = new Map<string, Array<readonly string[] | null>>();
  for (const decl of root.namedChildren) {
    if (decl.type !== 'function_declaration' && decl.type !== 'method_declaration') continue;
    const name = decl.childForFieldName('name')?.text;
    if (!name) continue;
    const verdicts = Array.from({ length: resultCount(decl) }, (_, i) => {
      const pending = new Set<string>();
      return declarationResultValueFree(decl, i, { seen: new Set(), sqlQuoting: true, pending }) ? [...pending].sort() : null;
    });
    const prior = out.get(name);
    out.set(name, prior ? verdicts.map((v, i) => (v && prior[i] ? [...new Set([...v, ...prior[i]!])].sort() : null)) : verdicts);
    // The same results with the function's own parameters left as `#i`, for
    // call sites that know their arguments (goCallResultToken).
    const symbolic = Array.from({ length: resultCount(decl) }, (_, i) => {
      const pending = new Set<string>();
      return declarationResultValueFree(decl, i, { seen: new Set(), sqlQuoting: true, pending, symbolicParams: decl }) ? [...pending].sort() : null;
    });
    const params = parameterNames(decl);
    if (params.length > 0) out.set(goParameterNamesKey(name), [params]);
    const key = goSymbolicResultsKey(name);
    const priorSymbolic = out.get(key);
    out.set(key, priorSymbolic ? symbolic.map((v, i) => (v && priorSymbolic[i] ? [...new Set([...v, ...priorSymbolic[i]!])].sort() : null)) : symbolic);
  }
  // A validator's parameters: `check()?` (see goValidatorVerdicts).
  for (const [key, verdicts] of goValidatorVerdicts(root, GUARD_NAMES)) out.set(key, verdicts);
  // What this file's calls pass each parameter: `quote(#0)`, `quote(#*)`.
  for (const [key, verdicts] of goCallSiteVerdicts(root)) out.set(key, verdicts);
  // What this file writes to package-level variables: `tables=`.
  for (const [key, verdicts] of packageVarWrites(root)) out.set(key, verdicts);
  // Which package-level regexps it compiles, and to what: `re:ident=`.
  for (const [key, verdicts] of goPatternVerdicts(packageVarValues(root))) out.set(key, verdicts);
  // Its writes of receiver fields, for nested-field tokens: `Repo.opts.{}=`.
  for (const [key, verdicts] of goNestedFieldVerdicts(root)) out.set(key, verdicts);
  // A field's writes: one verdict, keyed by its token (`Store.stage=`).
  for (const [token, values] of fieldWrites(root)) {
    if (token.endsWith('.#=')) {
      out.set(token, [null]);
      continue;
    }
    const pending = new Set<string>();
    const scope: ValueFreeScope = { seen: new Set(), sqlQuoting: true, pending };
    const free = values.every((v) => v.type !== 'selector_expression' && valueFree(v, scope));
    pending.delete(token);
    out.set(token, [free ? [...pending].sort() : null]);
  }
  return out;
}

/**
 * What this file's calls of plain-named functions pass at each argument
 * position: `fn(#i)` → [the sibling names the arguments are value-free given,
 * or null when any call passes a caller-chosen value]. A function named as a
 * value anywhere (`sort.Slice(xs, less)`, `h := handle`) is called out of
 * sight, so `fn(#*)` → [null] poisons every slot of it.
 *
 * @param root A Go file's root node.
 * @returns Token → one-element verdict list, combined across the file's calls.
 */
function goCallSiteVerdicts(root: GoSyntaxNode): Map<string, Array<readonly string[] | null>> {
  const out = new Map<string, Array<readonly string[] | null>>();
  const merge = (key: string, verdict: readonly string[] | null): void => {
    const prior = out.get(key);
    out.set(key, [prior ? (prior[0] && verdict ? [...new Set([...prior[0], ...verdict])].sort() : null) : verdict]);
  };
  const visit = (__n: GoSyntaxNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [GoSyntaxNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [GoSyntaxNode];
      const __next: [GoSyntaxNode][] = [];
      const __queue = (q0: GoSyntaxNode): void => { __next.push([q0]); };
      ((): void => {
        if (n.type === 'call_expression') {
          const callee = n.childForFieldName('function');
          // `helper(x)`, or `s.helper(x)` for an unexported method (same-named
          // methods of different types pool their calls: stricter, not looser).
          const name = callee?.type === 'identifier' ? callee.text
            : callee?.type === 'selector_expression' ? callee.childForFieldName('field')?.text : undefined;
          if (name && /^[a-z_]/.test(name)) {
            callArguments(n).forEach((arg, i) => {
              if (arg.type === 'variadic_argument') return;
              const pending = new Set<string>();
              const token = goParameterToken(name, i);
              const free = valueFree(arg, { seen: new Set(), sqlQuoting: true, pending });
              merge(token, free ? [...pending].sort() : null);
              // Calls passing a value not proven here (unprovable, `!`, or resting
              // on package names): where a finding on this parameter can point.
              if (!free || pending.size > 0) {
                const calls = out.get(goUntracedCallKey(token)) ?? [];
                if (calls.length < MAX_RECORDED_CALLS) {
                  calls.push([String(n.startPosition.row + 1), arg.text, ...(free ? [...pending].sort() : ['!'])]);
                  out.set(goUntracedCallKey(token), calls);
                }
              }
            });
          }
          for (const c of n.namedChildren) {
            if (c.startIndex !== callee?.startIndex) __queue(c);
            else if (callee.type === 'selector_expression') {
              // Only the receiver is read; a selector without one (a parse
              // error) has nothing to read — queueing it again would loop.
              const operand = callee.childForFieldName('operand');
              if (operand) __queue(operand);
            }
          }
          return;
        }
        if (n.type === 'identifier' && /^[a-z_]/.test(n.text) && isValueUse(n)) merge(`${n.text}(#*)`, null);
        // A method value (`f := s.helper`) is called out of sight.
        if (n.type === 'selector_expression') {
          const field = n.childForFieldName('field')?.text;
          if (field && /^[a-z_]/.test(field)) merge(`${field}(#*)`, null);
          const operand = n.childForFieldName('operand');
          if (operand) __queue(operand);
          return;
        }
        for (const c of n.namedChildren) __queue(c);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  visit(root);
  return out;
}

/**
 * What this file writes to each package-level name — its declaration value
 * and any assignment or element store, in any function — judged for the
 * package: `name=` → [the sibling names those values are value-free given,
 * or null when any is not, or the name's address is taken]. A variable
 * declared in one file and read in another settles on every file's writes.
 *
 * @param root A Go file's root node.
 * @returns Token → one-element verdict list.
 */
/** Each package-level name this file writes → the expressions written, or
 *  null when a write cannot be seen. */
function packageVarValues(root: GoSyntaxNode): Map<string, GoSyntaxNode[] | null> {
  const out = new Map<string, GoSyntaxNode[] | null>();
  for (const [name, info] of scopeIndex(root, true)) {
    if (info.unknown) out.set(name, null);
    else if (info.values.length > 0) out.set(name, info.values.map((v) => (v instanceof CallResult ? v.call : v)));
  }
  return out;
}

function packageVarWrites(root: GoSyntaxNode): Map<string, Array<readonly string[] | null>> {
  const out = new Map<string, Array<readonly string[] | null>>();
  for (const [name, info] of scopeIndex(root, true)) {
    if (info.unknown) {
      out.set(`${name}=`, [null]);
      continue;
    }
    if (info.values.length === 0) continue;
    const pending = new Set<string>();
    const scope: ValueFreeScope = { seen: new Set(), sqlQuoting: true, pending };
    const free = info.values.every((v) => (v instanceof CallResult ? resultValueFree(v.call, v.index, scope) : valueFree(v, scope)));
    pending.delete(name);
    out.set(`${name}=`, [free ? [...pending].sort() : null]);
  }
  return out;
}

/** True when an identifier names a package-level thing read as a value —
 *  not declared, not called, not one of its function's own locals. */
function isValueUse(id: GoSyntaxNode): boolean {
  const parent = id.parent;
  if (!parent) return false;
  const fn = enclosingFunction(id);
  if (fn && scopeIndex(fn, false).has(id.text)) return false;
  if (parent.type === 'function_declaration' || parent.type === 'parameter_declaration'
    || parent.type === 'const_spec' || parent.type === 'var_spec' || parent.type === 'type_spec'
    || parent.type === 'labeled_statement' || parent.type === 'keyed_element' && parent.namedChildren[0]?.startIndex === id.startIndex) return false;
  return true;
}

/**
 * Every expression assigned to the variable or constant an identifier names:
 * declared in its enclosing function, else at package level of its file (see
 * resolveName for what counts as an assignment). Null when the value cannot be
 * seen: a parameter, a multi-value call result, an address taken, or a name
 * declared in another file.
 *
 * @param use An `identifier` node.
 * @returns The assigned expressions, or null.
 */
export function goNameValues(use: GoSyntaxNode): GoSyntaxNode[] | null {
  const fn = enclosingFunction(use);
  let values: Resolution = fn ? resolveName(fn, use.text, false) : 'undeclared';
  if (values === 'undeclared') values = resolveName(sourceFile(use), use.text, true);
  if (!Array.isArray(values) || values.some((v) => v instanceof CallResult)) return null;
  return values as GoSyntaxNode[];
}

/**
 * Every whole value a name is set to (its declaration's value, `name := x`,
 * `name = x`) when nothing else ever sets it: no `+=`, element store, range,
 * or value out of sight (see {@link goNameValues}). Each value is then a
 * complete text the name may hold, as `q := "SELECT …"; if f { q = "SELECT …" }`.
 *
 * @param use An `identifier` node.
 * @returns The assigned expressions, or null.
 */
export function goWholeValues(use: GoSyntaxNode): GoSyntaxNode[] | null {
  const values = goNameValues(use);
  if (!values || values.length === 0) return null;
  return values.every((v) => isWholeAssignmentOf(v, use.text)) ? values : null;
}

/** Whether `value` is the right side of a declaration or plain `=` that sets
 *  exactly `name` (by position in a multi-name statement). */
function isWholeAssignmentOf(value: GoSyntaxNode, name: string): boolean {
  const list = value.parent;
  const stmt = list?.parent;
  if (!list || list.type !== 'expression_list' || !stmt) return false;
  let names: readonly GoSyntaxNode[];
  let right: GoSyntaxNode | null;
  if (stmt.type === 'short_var_declaration' || stmt.type === 'assignment_statement') {
    if (stmt.type === 'assignment_statement' && stmt.childForFieldName('operator')?.text !== '=') return false;
    names = stmt.childForFieldName('left')?.namedChildren ?? [];
    right = stmt.childForFieldName('right');
  } else if (stmt.type === 'var_spec' || stmt.type === 'const_spec') {
    names = stmt.childrenForFieldName('name');
    right = stmt.childForFieldName('value');
  } else {
    return false;
  }
  if (!right || right.startIndex !== list.startIndex || names.length !== list.namedChildCount) return false;
  const i = list.namedChildren.findIndex((c) => c.startIndex === value.startIndex);
  return names[i]?.type === 'identifier' && names[i].text === name;
}

/** One `fmt` verb: flags, width, precision, verb letter. `%%` is matched
 *  separately; an explicit argument index (`%[2]s`) or `*` width is not a verb
 *  this reader pairs. */
export const FORMAT_VERB = /%%|%([-+# 0]*)(\d*|\*)(?:\.(\d*|\*))?(\[\d+\])?([a-zA-Z])/g;

/**
 * A `fmt.Sprintf` call with a literal format, split at its verbs: the literal
 * pieces between verbs (`%%` unescaped), the argument filling each verb, and
 * whether that verb prints only a number or boolean (`%d`, `%f`, `%t`).
 * Null when the call is not `fmt.Sprintf` with a literal format, or its verbs
 * and arguments do not pair one to one (`%[2]s`, `%*d`, a count mismatch).
 *
 * @param call A `call_expression` node.
 * @returns The pieces (one more than the values), the value nodes and their
 *   scalar flags, or null.
 */
export function goFormatCall(call: GoSyntaxNode): { pieces: string[]; values: GoSyntaxNode[]; scalar: boolean[] } | null {
  if (call.type !== 'call_expression' || calleeText(call) !== 'fmt.Sprintf') return null;
  const [format, ...values] = callArguments(call);
  if (!format || !isGoStringLiteral(format)) return null;
  const text = literalText(format);
  const pieces: string[] = [];
  const scalar: boolean[] = [];
  let current = '';
  let last = 0;
  for (const m of text.matchAll(FORMAT_VERB)) {
    current += text.slice(last, m.index);
    last = m.index! + m[0].length;
    if (m[0] === '%%') { current += '%'; continue; }
    if (m[2] === '*' || m[3] === '*' || m[4]) return null;
    pieces.push(current);
    scalar.push(SCALAR_VERB_LETTERS.has(m[5]));
    current = '';
  }
  pieces.push(current + text.slice(last));
  return pieces.length === values.length + 1 ? { pieces, values, scalar } : null;
}

/**
 * The SQL text a database call sends: its SQL argument read as built SQL
 * ({@link goBuiltSqlText}), or — for an identifier — the first value assigned
 * to it that reads as built SQL, looked up in the enclosing function and then
 * at package level of the file (`q := \`SELECT … FROM s.\` + t` then
 * `db.QueryContext(ctx, q)`). Null when no SQL text can be read: a parameter,
 * a value from another file, or no string at all (`rows.Scan(&x)`).
 *
 * @param call A `call_expression` node.
 * @returns The SQL text with `?` for value operands, or null.
 */
export function goStatementSqlText(call: GoSyntaxNode): string | null {
  const arg = goSqlArgument(call);
  if (!arg) return null;
  const direct = goBuiltSqlText(arg);
  if (direct !== null) return direct;
  const n = unparen(arg);
  if (n.type !== 'identifier') return null;
  const values = goNameValues(n);
  if (!values) return null;
  for (const v of values) {
    const text = goBuiltSqlText(v);
    if (text !== null) return text;
  }
  return null;
}

/**
 * The SQL text of a built SQL argument: each constant operand read as its own
 * text (`"… WHERE " + scope` with `const scope = "tenant_id=$1"`), each other
 * value operand replaced by a `?` placeholder (`"… id = '" + id + "'"` →
 * `… id = '?'`, `fmt.Sprintf("… %s …", x)` → `… ? …`). It is the evidence that
 * the call runs SQL, and what the SQL says wherever the code fixes it. Null
 * when the argument holds no string text.
 *
 * @param arg The SQL argument node.
 * @param depth Constants followed so far (bounds a chain of constants).
 * @param named Keep each name a sibling file declares as a mark instead of `?`
 *   (see {@link goBuiltSqlTemplate}).
 * @returns The SQL text with `?` for each value operand, or null.
 */
export function goBuiltSqlText(arg: GoSyntaxNode, depth = 0, named = false): string | null {
  const n = unparen(arg);
  if (isGoStringLiteral(n)) return literalText(n);
  if (isPlus(n)) {
    const ops = goConcatOperands(n);
    if (!ops.some(isGoStringLiteral)) return null;
    return ops.map((o) => (isGoStringLiteral(o) ? literalText(o) : operandSqlText(o, depth, named))).join('');
  }
  const formatted = goFormatCall(n);
  if (formatted) {
    return formatted.pieces.reduce((text, piece, i) =>
      text + piece + (i < formatted.values.length ? operandSqlText(formatted.values[i], depth, named) : ''), '');
  }
  return null;
}

/** How deep a chain of constants built from constants is followed. */
const MAX_CONSTANT_DEPTH = 4;

/**
 * The text a value operand contributes to built SQL: a constant's own SQL text
 * when it names exactly one string value (`tenantScope = "tenant_id=$1 AND …"`),
 * else the placeholder `?` for a value the caller chooses.
 */
function operandSqlText(operand: GoSyntaxNode, depth: number, named: boolean): string {
  const n = unparen(operand);
  if (n.type !== 'identifier' || depth >= MAX_CONSTANT_DEPTH) return '?';
  if (named && undeclaredInFile(n)) return goPackageNameMark(n.text);
  const values = goNameValues(n);
  if (!values || values.length !== 1) return '?';
  return goBuiltSqlText(values[0], depth + 1, named) ?? '?';
}

/** Neither the enclosing function nor the file declares the name: it is a
 *  package-level name of a sibling file (or a builtin). */
function undeclaredInFile(use: GoSyntaxNode): boolean {
  const fn = enclosingFunction(use);
  if (fn && resolveName(fn, use.text, false) !== 'undeclared') return false;
  return resolveName(sourceFile(use), use.text, true) === 'undeclared';
}

/** Delimits a sibling-file name in a SQL template (never valid SQL text). */
const PACKAGE_NAME_MARK = '\u0000';
const PACKAGE_NAME_MARKS = /\u0000([^\u0000]+)\u0000/g;

/** A sibling-file name as it stands in a SQL template. */
function goPackageNameMark(name: string): string {
  return `${PACKAGE_NAME_MARK}${name}${PACKAGE_NAME_MARK}`;
}

/**
 * The SQL text of a built argument with each name declared in a sibling file of
 * the package kept as a mark, for the corpus stage to fill from the package's
 * constants ({@link fillGoPackageNames}). Null when the argument holds no
 * string text or names nothing from a sibling file.
 *
 * @param arg The SQL argument node (or a constant's value).
 * @returns The template, or null.
 */
export function goBuiltSqlTemplate(arg: GoSyntaxNode): string | null {
  const text = goBuiltSqlText(arg, 0, true);
  return text !== null && text.includes(PACKAGE_NAME_MARK) ? text : null;
}

/**
 * A SQL template with each sibling-file name replaced by that package
 * constant's SQL text (followed through constants built from constants, to a
 * bound), or by `?` when the package has no such string constant.
 *
 * @param template A template from {@link goBuiltSqlTemplate}.
 * @param constantSql The package's constant name → SQL text (itself a template
 *   where it names another sibling-file constant).
 * @param depth Constants followed so far (bounds a chain of constants).
 * @returns The SQL text.
 */
export function fillGoPackageNames(template: string, constantSql: ReadonlyMap<string, string>, depth = 0): string {
  return template.replace(PACKAGE_NAME_MARKS, (_m, name: string) => {
    const text = constantSql.get(name);
    return text === undefined || depth >= MAX_CONSTANT_DEPTH ? '?' : fillGoPackageNames(text, constantSql, depth + 1);
  });
}
