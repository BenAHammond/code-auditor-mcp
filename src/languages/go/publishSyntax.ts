/**
 * Go's answers to the published-value walk: a response write is a write to a
 * parameter typed `http.ResponseWriter` (`w.Write([]byte(T))`,
 * `fmt.Fprint(w, T)`, `io.WriteString(w, T)`); a binding is exported when
 * its name is capitalised.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { PublishSyntax, TopLevelBinding } from '../readers/publishedValues.js';

const text = (n: ASTNode, adapter: LanguageAdapter, src: string): string => adapter.getNodeText(n, src);
const childOf = (n: ASTNode | undefined, type: string): ASTNode | undefined => n?.children?.find((c) => c.type === type);

/** The names a Go function binds to `http.ResponseWriter` parameters. */
function goResponseWriters(fn: ASTNode, adapter: LanguageAdapter, src: string): string[] {
  const params = childOf(fn, 'parameter_list');
  const names: string[] = [];
  for (const p of params?.children ?? []) {
    if (p.type !== 'parameter_declaration') continue;
    const type = p.children?.find((c) => c.type === 'qualified_type');
    if (!type || text(type, adapter, src).replace(/\s+/g, '') !== 'http.ResponseWriter') continue;
    for (const c of p.children ?? []) if (c.type === 'identifier') names.push(text(c, adapter, src));
  }
  return names;
}

/** True when the Go identifier `ref` is written to a response writer:
 *  `w.Write([]byte(ref))`, `fmt.Fprint*(w, ref)`, `io.WriteString(w, ref)`. */
function goIsResponseBody(ref: ASTNode, adapter: LanguageAdapter, src: string): boolean {
  // `[]byte(ref)` is a conversion call; step out of it.
  // tree-sitter-go reads it either as a type_conversion_expression or as a call
  // whose callee is the `[]byte` type.
  let arg: ASTNode = ref;
  const conv = ref.parent?.parent;
  if (ref.parent?.type === 'type_conversion_expression') arg = ref.parent;
  else if (ref.parent?.type === 'argument_list' && conv?.type === 'call_expression'
    && text(conv.children?.[0] ?? conv, adapter, src).replace(/\s+/g, '') === '[]byte') arg = conv;
  const args = arg.parent;
  const call = args?.parent;
  if (args?.type !== 'argument_list' || call?.type !== 'call_expression') return false;
  const callee = call.children?.[0];
  if (callee?.type !== 'selector_expression') return false;
  const calleeText = text(callee, adapter, src);
  const argNodes = (args.children ?? []).filter((c) => c.type !== '(' && c.type !== ')' && c.type !== ',');
  let writer: string | null = null;
  if (/^\w+\.Write$/.test(calleeText)) writer = calleeText.split('.')[0];
  else if (/^(fmt\.Fprint(f|ln)?|io\.WriteString)$/.test(calleeText) && argNodes[0]?.type === 'identifier' && argNodes[0] !== arg) {
    writer = text(argNodes[0], adapter, src);
  }
  if (!writer) return false;
  for (let n = call.parent; n; n = n.parent) {
    if (n.type === 'function_declaration' || n.type === 'method_declaration' || n.type === 'func_literal') {
      return goResponseWriters(n, adapter, src).includes(writer);
    }
  }
  return false;
}

/** A package-level `const`/`var` name node, exported when capitalised. */
function topLevelBinding(node: ASTNode, adapter: LanguageAdapter, src: string): TopLevelBinding | null {
  if (node.type !== 'const_spec' && node.type !== 'var_spec') return null;
  let top = false;
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === 'source_file') { top = true; break; }
    if (n.type === 'function_declaration' || n.type === 'method_declaration' || n.type === 'func_literal') break;
  }
  const name = childOf(node, 'identifier');
  if (!top || !name) return null;
  return { name, exported: /^[A-Z]/.test(text(name, adapter, src)) };
}

/** Go names a binding only by identifier; it has no shorthand property. */
function referenceKind(node: ASTNode): 'plain' | null {
  return node.type === 'identifier' ? 'plain' : null;
}

/** Go's publish syntax: the reader picks it for files whose format is go. */
export const GO_PUBLISH_SYNTAX: PublishSyntax = { topLevelBinding, isResponseBody: goIsResponseBody, referenceKind };
