/**
 * What a local `strings.Builder` or `bytes.Buffer` was given, for judging the
 * text its `String()` or `Bytes()` returns. Only a builder that stays inside
 * its function, used through its own write and read methods, has a known
 * content: one passed anywhere, or whose address is taken, may be written by
 * code this reader does not see.
 */
import type { GoSyntaxNode } from './goSyntax.js';

/** Builder types whose content is exactly what their write methods were given. */
const BUILDER_TYPES = new Set(['strings.Builder', 'bytes.Buffer']);
/** Methods that append their argument to the builder's content. */
const WRITE_METHODS = new Set(['WriteByte', 'WriteRune', 'WriteString', 'Write']);
/** Methods that read the content or its size, or clear it, and write nothing. */
const READ_METHODS = new Set(['String', 'Bytes', 'Len', 'Cap', 'Reset', 'Grow']);

/** The innermost function, method or function literal containing a node. */
function enclosingBody(node: GoSyntaxNode): GoSyntaxNode | null {
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === 'function_declaration' || n.type === 'method_declaration' || n.type === 'func_literal') return n;
  }
  return null;
}

/** Is this declaration of `name` a builder value (`var b strings.Builder`, `b := strings.Builder{}`, `b := new(bytes.Buffer)`)? */
function declaresBuilder(n: GoSyntaxNode, name: string): boolean {
  if (n.type === 'var_spec') {
    const names = n.namedChildren.filter((c) => c.type === 'identifier');
    return names.length === 1 && names[0].text === name && !n.childForFieldName('value')
      && BUILDER_TYPES.has(n.childForFieldName('type')?.text ?? '');
  }
  if (n.type !== 'short_var_declaration') return false;
  const left = n.childForFieldName('left')?.namedChildren ?? [];
  const right = n.childForFieldName('right')?.namedChildren ?? [];
  if (left.length !== 1 || right.length !== 1 || left[0].text !== name) return false;
  const v = right[0];
  if (v.type === 'composite_literal') {
    return BUILDER_TYPES.has(v.childForFieldName('type')?.text ?? '') && (v.childForFieldName('body')?.namedChildren.length ?? 0) === 0;
  }
  if (v.type === 'call_expression' && v.childForFieldName('function')?.text === 'new') {
    const args = v.childForFieldName('arguments')?.namedChildren ?? [];
    return args.length === 1 && BUILDER_TYPES.has(args[0].text);
  }
  return false;
}

/** Every node of a subtree, depth first. */
function descendants(root: GoSyntaxNode): GoSyntaxNode[] {
  const out: GoSyntaxNode[] = [];
  const visit = (n: GoSyntaxNode): void => {
    out.push(n);
    for (const c of n.namedChildren) visit(c);
  };
  visit(root);
  return out;
}

/** `id.Method(…)`: the method name and the call, or null for any other use of `id`. */
function methodCallOn(id: GoSyntaxNode): { method: string; call: GoSyntaxNode } | null {
  const selector = id.parent;
  if (selector?.type !== 'selector_expression' || selector.childForFieldName('operand')?.startIndex !== id.startIndex) return null;
  const method = selector.childForFieldName('field')?.text;
  const call = selector.parent;
  if (!method || call?.type !== 'call_expression' || call.childForFieldName('function')?.startIndex !== selector.startIndex) return null;
  return { method, call };
}

/**
 * For `b.String()` or `b.Bytes()` on a builder declared once in the same
 * function: the arguments of every write to `b` there. Null when the call is
 * not that shape, `b` is declared more than once, or `b` is used any other way
 * (passed to a call, its address taken, assigned, captured by a closure).
 *
 * @param call A call expression.
 * @returns The values written into the builder, or null.
 */
export function goBuilderWrites(call: GoSyntaxNode): GoSyntaxNode[] | null {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'selector_expression') return null;
  const method = fn.childForFieldName('field')?.text;
  const operand = fn.childForFieldName('operand');
  if ((method !== 'String' && method !== 'Bytes') || operand?.type !== 'identifier') return null;
  const body = enclosingBody(call);
  if (!body) return null;
  const name = operand.text;
  const nodes = descendants(body);
  const declarations = nodes.filter((n) => (n.type === 'var_spec' || n.type === 'short_var_declaration' || n.type === 'parameter_declaration')
    && n.namedChildren.some((c) => c.text === name || c.namedChildren.some((g) => g.type === 'identifier' && g.text === name)));
  if (declarations.length !== 1 || !declaresBuilder(declarations[0], name)) return null;
  const declared = declarations[0];
  const written: GoSyntaxNode[] = [];
  for (const id of nodes) {
    if (id.type !== 'identifier' || id.text !== name) continue;
    if (id.parent && id.parent.startIndex === declared.startIndex) continue;
    if (declared.type === 'short_var_declaration' && id.parent?.parent?.startIndex === declared.startIndex) continue;
    if (enclosingBody(id)?.startIndex !== body.startIndex) return null; // captured by a closure
    const use = methodCallOn(id);
    if (!use) return null;
    if (WRITE_METHODS.has(use.method)) {
      written.push(...(use.call.childForFieldName('arguments')?.namedChildren ?? []));
    } else if (!READ_METHODS.has(use.method)) {
      return null;
    }
  }
  return written;
}
