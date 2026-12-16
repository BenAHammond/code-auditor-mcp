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

/** The subset of a web-tree-sitter node this module reads. */
export interface GoSyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startIndex: number;
  readonly parent: GoSyntaxNode | null;
  readonly namedChildren: readonly GoSyntaxNode[];
  childForFieldName(name: string): GoSyntaxNode | null;
}

const STRING_LITERALS = new Set(['interpreted_string_literal', 'raw_string_literal']);
const NUMBER_LITERALS = new Set(['int_literal', 'float_literal', 'imaginary_literal', 'rune_literal']);

/**
 * Is this node a Go string literal (interpreted `"…"` or raw `` `…` ``)?
 *
 * @param node The tree-sitter-go node to test.
 * @returns True for either string literal form.
 */
export function isGoStringLiteral(node: GoSyntaxNode): boolean {
  return STRING_LITERALS.has(node.type);
}

function unparen(node: GoSyntaxNode): GoSyntaxNode {
  let n = node;
  while (n.type === 'parenthesized_expression' && n.namedChildren.length === 1) n = n.namedChildren[0];
  return n;
}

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
  const n = unparen(node);
  if (!isPlus(n)) return [n];
  const left = n.childForFieldName('left');
  const right = n.childForFieldName('right');
  return [...(left ? goConcatOperands(left) : []), ...(right ? goConcatOperands(right) : [])];
}

/** A `+` chain that joins string text to something that is not a literal. */
export function isGoStringConcatenation(node: GoSyntaxNode): boolean {
  const ops = goConcatOperands(node);
  return ops.length > 1 && ops.some(isGoStringLiteral) && ops.some((o) => !isGoStringLiteral(o));
}

function callArguments(call: GoSyntaxNode): GoSyntaxNode[] {
  return [...(call.childForFieldName('arguments')?.namedChildren ?? [])];
}

function calleeText(call: GoSyntaxNode): string {
  return call.childForFieldName('function')?.text ?? '';
}

/** A leading context argument: `ctx`, `r.Context()`, `context.Background()`. */
function looksLikeContext(arg: GoSyntaxNode): boolean {
  return /(^|\.)ctx$|^context\.|\.Context\(\)$/i.test(arg.text.trim());
}

/**
 * The SQL argument of a database call: the first argument, after a leading
 * context (database/sql's `…Context` methods, pgx's `Query(ctx, sql, …)`).
 * Everything after it is a bound value, which a driver never splices into SQL.
 *
 * @param call The `call_expression` of the database method.
 * @returns The SQL argument node, or null when the call has none.
 */
export function goSqlArgument(call: GoSyntaxNode): GoSyntaxNode | null {
  const args = callArguments(call);
  if (args.length === 0) return null;
  const skipContext = args.length > 1 && !isGoStringLiteral(args[0]) &&
    (/Context$/.test(calleeText(call)) || looksLikeContext(args[0]));
  return args[skipContext ? 1 : 0] ?? null;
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

function enclosingFunction(node: GoSyntaxNode): GoSyntaxNode | null {
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === 'function_declaration' || n.type === 'method_declaration' || n.type === 'func_literal') return n;
  }
  return null;
}

function sourceFile(node: GoSyntaxNode): GoSyntaxNode {
  let n = node;
  while (n.parent) n = n.parent;
  return n;
}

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
}

const FUNCTION_TYPES = new Set(['function_declaration', 'method_declaration', 'func_literal']);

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
  const visit = (n: GoSyntaxNode, inFunction: boolean): void => {
    const local = packageLevel && inFunction;
    if (n.type === 'unary_expression' && n.childForFieldName('operator')?.text === '&') {
      const operand = unparen(n.childForFieldName('operand') ?? n);
      if (operand.type === 'identifier') at(operand.text).unknown = true;
    } else if ((n.type === 'const_spec' || n.type === 'var_spec') && !local) {
      const names = n.namedChildren.filter((c) => c.type === 'identifier').map((c) => c.text);
      const right = n.childForFieldName('value')?.namedChildren;
      for (const [i, name] of names.entries()) {
        const info = at(name);
        info.declared = true;
        if (!right) continue; // no value: the zero value (a const always has one)
        if (right.length === names.length) info.values.push(right[i]);
        else if (right.length === 1 && right[0].type === 'call_expression') info.values.push(new CallResult(right[0], i));
        else info.unknown = true;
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
        else info.unknown = true;
      }
    } else if (!packageLevel && n.type === 'range_clause') {
      const right = n.childForFieldName('right');
      for (const c of n.childForFieldName('left')?.namedChildren ?? []) {
        const info = at(c.text);
        info.declared = true;
        if (right) info.values.push(right);
        else info.unknown = true;
      }
    } else if (!packageLevel && (n.type === 'parameter_declaration' || n.type === 'variadic_parameter_declaration')) {
      for (const c of n.namedChildren) if (c.type === 'identifier') at(c.text).unknown = true;
    }
    const childInFunction = inFunction || FUNCTION_TYPES.has(n.type);
    for (const c of n.namedChildren) visit(c, childInFunction);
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
export function goDynamicSqlCall(call: GoSyntaxNode): { method: GoSyntaxNode; siblingConstants: readonly string[] } | null {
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
  return method ? { method, siblingConstants: goSqlPackageNames(n) ?? [] } : null;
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

/** How {@link valueFree} judges: the cycle guard; whether SQL quoting calls
 *  count as safe; and, when collecting, the names left to a sibling file. */
interface ValueFreeScope {
  readonly seen: Set<string>;
  readonly sqlQuoting: boolean;
  /** When present, a name declared nowhere in the file is assumed safe and
   *  recorded here, for the corpus side to check against the package. */
  readonly pending?: Set<string>;
}

/** Builtins whose result holds no caller-chosen text: `make` allocates zero
 *  values (its arguments are a type and sizes). */
const ZERO_VALUE_CALLS = new Set(['make', 'new']);

function valueFree(node: GoSyntaxNode, scope: ValueFreeScope): boolean {
  const { seen, sqlQuoting, pending } = scope;
  const recur = (x: GoSyntaxNode): boolean => valueFree(x, scope);
  const n = unparen(node);
  if (isGoStringLiteral(n) || NUMBER_LITERALS.has(n.type) || n.type === 'true' || n.type === 'false' || n.type === 'nil') return true;
  if (isPlus(n)) return goConcatOperands(n).every(recur);

  if (n.type === 'composite_literal') {
    // A map's keys are values too (a range variable can hold them); a struct's
    // keys are field names, and a slice's are constant indexes.
    const keysAreValues = n.childForFieldName('type')?.type === 'map_type';
    const unwrap = (el: GoSyntaxNode | undefined): GoSyntaxNode | undefined =>
      el?.type === 'literal_element' ? el.namedChildren[0] : el;
    const body = n.childForFieldName('body');
    return (body?.namedChildren ?? []).every((el) => {
      const parts = el.type === 'keyed_element'
        ? (keysAreValues ? el.namedChildren : [el.namedChildren[el.namedChildren.length - 1]])
        : [el];
      return parts.every((part) => {
        const inner = unwrap(part);
        return inner !== undefined && recur(inner);
      });
    });
  }

  if (n.type === 'identifier') {
    const fn = enclosingFunction(n);
    const key = `${n.text}@${fn?.startIndex ?? -1}`;
    if (seen.has(key)) return true; // a self-reference (x = append(x, …)) adds nothing new
    seen.add(key);
    if (checkedAgainstIdentifierPattern(n)) return true;
    const local = fn ? resolveName(fn, n.text, false) : 'undeclared';
    const values = local !== 'undeclared' ? local : resolveName(sourceFile(n), n.text, true);
    if (values === 'undeclared' && pending) {
      pending.add(n.text);
      return true;
    }
    return Array.isArray(values) && values.every((v) => (v instanceof CallResult ? resultValueFree(v.call, v.index, scope) : recur(v)));
  }

  if (n.type === 'call_expression') {
    const callee = calleeText(n);
    const args = callArguments(n);
    if ((sqlQuoting && QUOTING_CALLS.test(callee)) || NUMERIC_CALLS.test(callee) || ZERO_VALUE_CALLS.has(callee)) return true;
    if (callee === 'fmt.Sprintf' && args.length > 0 && isGoStringLiteral(args[0])) {
      return hasOnlyNumericVerbs(args[0].text) || args.slice(1).every(recur);
    }
    if (callee === 'strings.Join' || callee === 'append') {
      return args.every((a) => recur(a.type === 'variadic_argument' ? a.namedChildren[0] : a));
    }
    return resultValueFree(n, 0, scope);
  }

  if (n.type === 'variadic_argument' && n.namedChildren[0]) return recur(n.namedChildren[0]);
  if (n.type === 'selector_expression' && pending) {
    // `s.stage` on a method's receiver: every write of the field, here and
    // in the package's other files, must be value-free.
    const owner = receiverTypeOf(n.childForFieldName('operand'));
    const field = n.childForFieldName('field')?.text;
    if (!owner || !field) return false;
    pending.add(goFieldToken(owner, field));
    return fieldWritesValueFree(sourceFile(n), owner, field, scope) !== false;
  }
  return false;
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

/** `T`, `*T` or `T[…]` → `T`; anything else null. */
function namedType(type: GoSyntaxNode | null): string | null {
  let t = type;
  while (t && (t.type === 'pointer_type' || t.type === 'generic_type')) {
    t = t.type === 'pointer_type' ? t.namedChildren[0] ?? null : t.childForFieldName('type');
  }
  return t?.type === 'type_identifier' ? t.text : null;
}

/**
 * The writes of a field in a file: `T{field: v}` and `&T{field: v}`, and
 * `x.field = v`, owned by `T` when `x` is a `T` method's receiver, else by an
 * unknown type (`*`).
 *
 * @param file A Go file's root.
 * @returns Field token (see {@link goFieldToken}) → the values written.
 */
function fieldWrites(file: GoSyntaxNode): Map<string, GoSyntaxNode[]> {
  const out = new Map<string, GoSyntaxNode[]>();
  const add = (token: string, value: GoSyntaxNode): void => {
    const list = out.get(token);
    if (list) list.push(value);
    else out.set(token, [value]);
  };
  const visit = (n: GoSyntaxNode): void => {
    if (n.type === 'composite_literal') {
      const owner = namedType(n.childForFieldName('type'));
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
        const owner = receiverTypeOf(t.childForFieldName('operand')) ?? '*';
        // `a.x, a.y = f()` holds call results this reader does not pair: unknown.
        add(goFieldToken(owner, field), right.length === left.length ? right[i] : target);
      }
    }
    for (const c of n.namedChildren) visit(c);
  };
  visit(file);
  return out;
}

/** Are the file's writes of `owner.field` all value-free? Null when it writes none. */
function fieldWritesValueFree(file: GoSyntaxNode, owner: string, field: string, scope: ValueFreeScope): boolean | null {
  const writes = [...(fieldWrites(file).get(goFieldToken(owner, field)) ?? []), ...(fieldWrites(file).get(goFieldToken('*', field)) ?? [])];
  if (writes.length === 0) return null;
  return writes.every((w) => w.type !== 'selector_expression' && valueFree(w, scope));
}

/**
 * Is this identifier checked, earlier in its function, by a guard that leaves
 * the function unless it matches a pattern admitting only identifier text
 * (`if !re.MatchString(x) { return … }`)? The name must not be assigned in the
 * function, so the checked value is the one used.
 */
function checkedAgainstIdentifierPattern(use: GoSyntaxNode): boolean {
  const fn = enclosingFunction(use);
  const body = fn?.childForFieldName('body');
  if (!fn || !body || assignedIn(body, use.text)) return false;
  return guardStatements(body).some((guard) =>
    guard.startIndex < use.startIndex && use.startIndex >= guard.startIndex + guard.text.length &&
    rejectsUnmatched(guard, use.text));
}

/** The `if` statements of a body, not those of closures inside it. */
function guardStatements(body: GoSyntaxNode): GoSyntaxNode[] {
  const out: GoSyntaxNode[] = [];
  const visit = (n: GoSyntaxNode): void => {
    if (n.type === 'if_statement') out.push(n);
    if (n.type === 'func_literal') return;
    for (const c of n.namedChildren) visit(c);
  };
  visit(body);
  return out;
}

/** Is `name` assigned (`=`, `+=`, `++`) anywhere in a body? */
function assignedIn(body: GoSyntaxNode, name: string): boolean {
  const visit = (n: GoSyntaxNode): boolean => {
    if (n.type === 'assignment_statement' && (n.childForFieldName('left')?.namedChildren ?? []).some((t) => unparen(t).text === name)) return true;
    if ((n.type === 'inc_statement' || n.type === 'dec_statement') && n.namedChildren[0]?.text === name) return true;
    return n.namedChildren.some(visit);
  };
  return visit(body);
}

/** Does an `if` leave (its block ends in `return` or `panic(…)`) whenever
 *  `name` does not match an identifier-only pattern? Its condition is the
 *  negated match, alone or as one term of an `||`. */
function rejectsUnmatched(guard: GoSyntaxNode, name: string): boolean {
  const block = guard.childForFieldName('consequence');
  const statements = block?.namedChildren.find((c) => c.type === 'statement_list') ?? block;
  const last = statements?.namedChildren.filter((c) => c.type !== 'comment').at(-1);
  const leaves = last?.type === 'return_statement' ||
    (last?.type === 'expression_statement' && last.namedChildren[0]?.type === 'call_expression' &&
      calleeText(last.namedChildren[0]) === 'panic');
  const condition = guard.childForFieldName('condition');
  return leaves && condition !== null && disjuncts(condition).some((term) => isNegatedIdentifierMatch(term, name));
}

/** The terms of an `a || b || c` condition. */
function disjuncts(node: GoSyntaxNode): GoSyntaxNode[] {
  const n = unparen(node);
  if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '||') {
    return [...disjuncts(n.childForFieldName('left')!), ...disjuncts(n.childForFieldName('right')!)];
  }
  return [n];
}

/** `!re.MatchString(name)`, where `re` compiles an identifier-only pattern. */
function isNegatedIdentifierMatch(term: GoSyntaxNode, name: string): boolean {
  if (term.type !== 'unary_expression' || term.childForFieldName('operator')?.text !== '!') return false;
  const call = unparen(term.childForFieldName('operand') ?? term);
  if (call.type !== 'call_expression') return false;
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'selector_expression' || fn.childForFieldName('field')?.text !== 'MatchString') return false;
  const args = callArguments(call);
  if (args.length !== 1 || unparen(args[0]).text !== name) return false;
  const pattern = compiledPattern(fn.childForFieldName('operand'));
  return pattern !== null && admitsOnlyIdentifierText(pattern);
}

/** The pattern a regexp value compiles: `regexp.MustCompile("…")` written
 *  inline, or held by a name with that one value. */
function compiledPattern(re: GoSyntaxNode | null): string | null {
  if (!re) return null;
  const values = re.type === 'identifier' ? goNameValues(re) : [re];
  if (!values || values.length !== 1) return null;
  const call = unparen(values[0]);
  if (call.type !== 'call_expression' || !/^regexp\.(?:MustCompile|Compile)$/.test(calleeText(call))) return null;
  const arg = callArguments(call)[0];
  return arg && isGoStringLiteral(arg) ? literalText(arg) : null;
}

/**
 * Does an anchored pattern (`^…$`) admit only identifier text: letters,
 * digits, `_`, `$` and `.`, in classes, groups and alternations inside a
 * group, with quantifiers? A quote, a separator, whitespace, an unescaped `.`
 * (any character), a negated class or a top-level `|` (which leaves a side
 * unanchored) could let SQL through, so any of them fails it.
 *
 * @param pattern The regular expression's source.
 * @returns True only for an anchored, identifier-only pattern.
 */
export function admitsOnlyIdentifierText(pattern: string): boolean {
  if (!pattern.startsWith('^') || !pattern.endsWith('$') || pattern.endsWith('\\$')) return false;
  const body = pattern.slice(1, -1);
  const word = /[A-Za-z0-9_$]/;
  const escapes = new Set(['d', 'w', '.', '$', '_', '-']);
  let quantifier = false;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    // `^a|b$` anchors each side only: a top-level alternation is unanchored.
    if (ch === '|' && depth === 0) return false;
    if (ch === '\\') {
      if (!escapes.has(body[++i] ?? '')) return false;
    } else if (ch === '[') {
      if (body[i + 1] === '^') return false;
      for (i++; i < body.length && body[i] !== ']'; i++) {
        const c = body[i];
        if (c === '\\') {
          if (!escapes.has(body[++i] ?? '')) return false;
        } else if (!word.test(c) && c !== '.' && c !== '-') return false;
      }
      if (body[i] !== ']') return false;
    } else if (ch === '{') {
      quantifier = true;
    } else if (ch === '}') {
      quantifier = false;
    } else if (ch === ',' || /\d/.test(ch)) {
      if (ch === ',' && !quantifier) return false;
    } else if (!word.test(ch) && !'()|*+?:'.includes(ch)) {
      return false;
    }
  }
  return true;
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
  if (decls.length === 0) {
    if (!scope.pending) return false;
    scope.pending.add(goResultToken(target.name, index));
    return true;
  }
  return decls.every((decl) => declarationResultValueFree(decl, index, scope));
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
  const names = new Set<string>();
  const visit = (n: GoSyntaxNode): void => {
    if (n.type === 'import_spec') {
      const alias = n.childForFieldName('name')?.text;
      const path = n.childForFieldName('path')?.text.replace(/^["`]|["`]$/g, '') ?? '';
      names.add(alias ?? path.slice(path.lastIndexOf('/') + 1));
      return;
    }
    if (n.type === 'import_declaration' || n.type === 'import_spec_list') for (const c of n.namedChildren) visit(c);
  };
  for (const decl of file.namedChildren) if (decl.type === 'import_declaration') visit(decl);
  return names;
}

/** The file's top-level functions (or methods, of any receiver) with a name. */
function declarationsNamed(file: GoSyntaxNode, name: string, method: boolean): GoSyntaxNode[] {
  const type = method ? 'method_declaration' : 'function_declaration';
  return file.namedChildren.filter((d) => d.type === type && d.childForFieldName('name')?.text === name);
}

/** Does every `return` of a declaration give a value-free value at `index`? */
function declarationResultValueFree(decl: GoSyntaxNode, index: number, scope: ValueFreeScope): boolean {
  const key = `return:${decl.startIndex}#${index}`;
  if (scope.seen.has(key)) return true; // recursion adds no new value
  scope.seen.add(key);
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
  const visit = (n: GoSyntaxNode): void => {
    if (n.type === 'return_statement') out.push(n);
    if (n.type === 'func_literal') return;
    for (const c of n.namedChildren) visit(c);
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
  }
  // A field's writes: one verdict, keyed by its token (`Store.stage=`).
  for (const [token, values] of fieldWrites(root)) {
    const pending = new Set<string>();
    const scope: ValueFreeScope = { seen: new Set(), sqlQuoting: true, pending };
    const free = values.every((v) => v.type !== 'selector_expression' && valueFree(v, scope));
    pending.delete(token);
    out.set(token, [free ? [...pending].sort() : null]);
  }
  return out;
}

function literalText(node: GoSyntaxNode): string {
  return node.text.slice(1, -1);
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

/** One `fmt` verb: flags, width, precision, verb letter. `%%` is matched
 *  separately; an explicit argument index (`%[2]s`) or `*` width is not a verb
 *  this reader pairs. */
const FORMAT_VERB = /%%|%([-+# 0]*)(\d*|\*)(?:\.(\d*|\*))?(\[\d+\])?([a-zA-Z])/g;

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
 * @returns The SQL text with `?` for each value operand, or null.
 */
export function goBuiltSqlText(arg: GoSyntaxNode, depth = 0): string | null {
  const n = unparen(arg);
  if (isGoStringLiteral(n)) return literalText(n);
  if (isPlus(n)) {
    const ops = goConcatOperands(n);
    if (!ops.some(isGoStringLiteral)) return null;
    return ops.map((o) => (isGoStringLiteral(o) ? literalText(o) : operandSqlText(o, depth))).join('');
  }
  const formatted = goFormatCall(n);
  if (formatted) {
    return formatted.pieces.reduce((text, piece, i) =>
      text + piece + (i < formatted.values.length ? operandSqlText(formatted.values[i], depth) : ''), '');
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
function operandSqlText(operand: GoSyntaxNode, depth: number): string {
  const n = unparen(operand);
  if (n.type !== 'identifier' || depth >= MAX_CONSTANT_DEPTH) return '?';
  const values = goNameValues(n);
  if (!values || values.length !== 1) return '?';
  return goBuiltSqlText(values[0], depth + 1) ?? '?';
}
