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

/** `fmt.Sprintf` verbs that print only numbers or booleans. */
const NUMERIC_VERBS = /%[-+# 0]*\d*(?:\.\d+)?[dboxXeEfFgGt]/g;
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

function* descendants(node: GoSyntaxNode): Generator<GoSyntaxNode> {
  for (const c of node.namedChildren) {
    yield c;
    yield* descendants(c);
  }
}

/** Every expression assigned to `name` in `scope`: its declaration value,
 *  `name = x`, `name += x`. Null when `name` is a parameter or a range
 *  variable (a value the caller chooses) or has no declaration in scope. */
function assignedValues(scope: GoSyntaxNode, name: string): GoSyntaxNode[] | null {
  const values: GoSyntaxNode[] = [];
  let declared = false;
  for (const n of descendants(scope)) {
    if (n.type === 'const_spec' || n.type === 'var_spec') {
      const names = n.namedChildren.filter((c) => c.type === 'identifier').map((c) => c.text);
      const i = names.indexOf(name);
      if (i < 0) continue;
      declared = true;
      const value = n.childForFieldName('value')?.namedChildren[i];
      if (value) values.push(value);
    } else if (n.type === 'short_var_declaration' || n.type === 'assignment_statement') {
      const left = n.childForFieldName('left')?.namedChildren ?? [];
      const i = left.findIndex((c) => c.type === 'identifier' && c.text === name);
      if (i < 0) continue;
      if (n.type === 'short_var_declaration') declared = true;
      const value = n.childForFieldName('right')?.namedChildren[i];
      if (value) values.push(value);
    } else if (n.type === 'range_clause' || n.type === 'parameter_declaration' || n.type === 'variadic_parameter_declaration') {
      if (n.namedChildren.some((c) => c.type === 'identifier' && c.text === name) ||
          n.childForFieldName('left')?.namedChildren.some((c) => c.text === name)) return null;
    }
  }
  return declared ? values : null;
}

/**
 * Can this expression carry a caller-chosen value into SQL text? False means
 * it is proven value-free; unknown shapes are unsafe.
 *
 * @param node The expression spliced into SQL text.
 * @param seen Identifiers already being resolved (cycle guard).
 * @returns True only when the expression is proven value-free.
 */
export function isGoSafeSqlExpression(node: GoSyntaxNode, seen: Set<string> = new Set()): boolean {
  const n = unparen(node);
  if (isGoStringLiteral(n) || NUMBER_LITERALS.has(n.type) || n.type === 'true' || n.type === 'false') return true;
  if (isPlus(n)) return goConcatOperands(n).every((o) => isGoSafeSqlExpression(o, seen));

  if (n.type === 'composite_literal') {
    const body = n.childForFieldName('body');
    return (body?.namedChildren ?? []).every((el) => {
      const value = el.type === 'keyed_element' ? el.namedChildren[el.namedChildren.length - 1] : el;
      const inner = value?.type === 'literal_element' ? value.namedChildren[0] : value;
      return inner !== undefined && isGoSafeSqlExpression(inner, seen);
    });
  }

  if (n.type === 'identifier') {
    const fn = enclosingFunction(n);
    const key = `${n.text}@${fn?.startIndex ?? -1}`;
    if (seen.has(key)) return true; // a self-reference (x = append(x, …)) adds nothing new
    seen.add(key);
    const local = fn ? assignedValues(fn, n.text) : null;
    const values = local ?? assignedValues(sourceFile(n), n.text);
    return values !== null && values.every((v) => isGoSafeSqlExpression(v, seen));
  }

  if (n.type === 'call_expression') {
    const callee = calleeText(n);
    const args = callArguments(n);
    if (QUOTING_CALLS.test(callee) || NUMERIC_CALLS.test(callee)) return true;
    if (callee === 'fmt.Sprintf' && args.length > 0 && isGoStringLiteral(args[0])) {
      return hasOnlyNumericVerbs(args[0].text) || args.slice(1).every((a) => isGoSafeSqlExpression(a, seen));
    }
    if (callee === 'strings.Join' || callee === 'append') {
      return args.every((a) => isGoSafeSqlExpression(a.type === 'variadic_argument' ? a.namedChildren[0] : a, seen));
    }
    return false;
  }

  if (n.type === 'variadic_argument' && n.namedChildren[0]) return isGoSafeSqlExpression(n.namedChildren[0], seen);
  return false;
}

function literalText(node: GoSyntaxNode): string {
  return node.text.slice(1, -1);
}

/**
 * The SQL text of a built SQL argument, with each value operand replaced by a
 * `?` placeholder: `"… id = '" + id + "'"` → `… id = '?'`, and
 * `fmt.Sprintf("… %s …", x)` → `… ? …`. It is the evidence that the call runs
 * SQL (a TypeScript template literal's text plays the same role), not the SQL
 * that executes. Null when the argument holds no string text.
 *
 * @param arg The SQL argument node.
 * @returns The SQL text with `?` for each value operand, or null.
 */
export function goBuiltSqlText(arg: GoSyntaxNode): string | null {
  const n = unparen(arg);
  if (isGoStringLiteral(n)) return literalText(n);
  if (isPlus(n)) {
    const ops = goConcatOperands(n);
    if (!ops.some(isGoStringLiteral)) return null;
    return ops.map((o) => (isGoStringLiteral(o) ? literalText(o) : '?')).join('');
  }
  if (n.type === 'call_expression' && calleeText(n) === 'fmt.Sprintf') {
    const [format] = callArguments(n);
    if (format && isGoStringLiteral(format)) return literalText(format).replace(/%%/g, '%').replace(/%[-+# 0]*\d*(?:\.\d+)?[a-zA-Z]/g, '?');
  }
  return null;
}
