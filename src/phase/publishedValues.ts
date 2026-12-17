/**
 * Which of a file's top-level string bindings are *published*: every use of
 * the binding writes it as the body of an HTTP response. A value the code
 * serves to any client (a domain-verification token answered at
 * `/.well-known/…`) is public data, not a credential, so `hardcoded-secret`
 * does not judge it by its name.
 *
 * A response write is recognised by where its receiver comes from, not by the
 * receiver's name:
 *
 * - TypeScript/JavaScript: a method call on a parameter of a callback passed
 *   to a route registration (`app.get(path, (c) => c.text(T))`,
 *   `router.post(path, (req, res) => res.send(T))`).
 * - Go: a write to a parameter typed `http.ResponseWriter`
 *   (`w.Write([]byte(T))`, `fmt.Fprint(w, T)`, `io.WriteString(w, T)`).
 *
 * A binding that is exported, or has any other use (an outbound call's
 * header, an SDK constructor, a comparison), is not published.
 */

import type { ASTNode, LanguageAdapter } from '../languages/types.js';
import { walkAST } from '../languages/adapterBridge.js';

/** Route-registration methods: the callback passed to one handles requests. */
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head', 'on']);
/** Methods that write a response body on a handler's context/response parameter. */
const RESPONSE_WRITES = new Set(['text', 'json', 'body', 'html', 'send', 'end', 'write']);

const text = (n: ASTNode, adapter: LanguageAdapter, src: string): string => adapter.getNodeText(n, src);
const childOf = (n: ASTNode | undefined, type: string): ASTNode | undefined => n?.children?.find((c) => c.type === type);

/** The parameter names of a TS function node (`(c) =>`, `(req, res) =>`, `c =>`). */
function tsParamNames(fn: ASTNode, adapter: LanguageAdapter, src: string): string[] {
  const params = childOf(fn, 'formal_parameters');
  if (!params) {
    const bare = childOf(fn, 'identifier');
    return bare ? [text(bare, adapter, src)] : [];
  }
  const names: string[] = [];
  for (const p of params.children ?? []) {
    const id = p.type === 'identifier' ? p : childOf(p, 'identifier');
    if (id) names.push(text(id, adapter, src));
  }
  return names;
}

/** True when `fn` is a callback argument of `<x>.get(…)` / `.post(…)` / …. */
function isRouteCallback(fn: ASTNode, adapter: LanguageAdapter, src: string): boolean {
  const args = fn.parent;
  const call = args?.parent;
  if (args?.type !== 'arguments' || call?.type !== 'call_expression') return false;
  const callee = call.children?.[0];
  if (callee?.type !== 'member_expression') return false;
  const prop = childOf(callee, 'property_identifier');
  return !!prop && ROUTE_METHODS.has(text(prop, adapter, src));
}

/** True when the identifier `ref` is a direct argument of `<param>.<write>(…)`,
 *  `<param>` being a parameter of an enclosing route callback. */
function tsIsResponseBody(ref: ASTNode, adapter: LanguageAdapter, src: string): boolean {
  const args = ref.parent;
  const call = args?.parent;
  if (args?.type !== 'arguments' || call?.type !== 'call_expression') return false;
  const callee = call.children?.[0];
  if (callee?.type !== 'member_expression') return false;
  const object = callee.children?.[0];
  const prop = childOf(callee, 'property_identifier');
  if (object?.type !== 'identifier' || !prop || !RESPONSE_WRITES.has(text(prop, adapter, src))) return false;
  const receiver = text(object, adapter, src);
  for (let n = call.parent; n; n = n.parent) {
    if (n.type === 'arrow_function' || n.type === 'function_expression' || n.type === 'function') {
      if (tsParamNames(n, adapter, src).includes(receiver)) return isRouteCallback(n, adapter, src);
    }
  }
  return false;
}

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

/** A top-level declaration's name node and whether it is exported, or null. */
function topLevelBinding(node: ASTNode, format: string, adapter: LanguageAdapter, src: string): { name: ASTNode; exported: boolean } | null {
  if (format === 'go') {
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
  if (node.type !== 'variable_declarator') return null;
  const decl = node.parent;
  if (decl?.type !== 'lexical_declaration' && decl?.type !== 'variable_declaration') return null;
  const exported = decl.parent?.type === 'export_statement';
  const top = decl.parent?.type === 'program' || exported;
  const name = childOf(node, 'identifier');
  return top && name ? { name, exported } : null;
}

/**
 * The name nodes of a file's top-level, unexported bindings whose every use in
 * the file writes them as an HTTP response body.
 *
 * @param root - The file's AST root.
 * @param format - The file's format (`go`, `typescript`, `tsx`, `javascript`).
 * @param adapter - The language adapter (for node text).
 * @param src - The file's source text.
 * @returns The published bindings' declaration name nodes.
 */
export function publishedBindings(root: ASTNode, format: string, adapter: LanguageAdapter, src: string): Set<ASTNode> {
  const declared = new Map<string, ASTNode>();
  const disqualified = new Set<string>();
  walkAST(root, (node) => {
    const binding = topLevelBinding(node, format, adapter, src);
    if (!binding) return;
    const name = text(binding.name, adapter, src);
    if (binding.exported || declared.has(name)) disqualified.add(name);
    declared.set(name, binding.name);
  });
  if (declared.size === 0) return new Set();

  const isBody = format === 'go' ? goIsResponseBody : tsIsResponseBody;
  const used = new Set<string>();
  walkAST(root, (node) => {
    const isRef = node.type === 'identifier' || node.type === 'shorthand_property_identifier';
    if (!isRef) return;
    const name = text(node, adapter, src);
    const decl = declared.get(name);
    if (!decl || node === decl) return;
    used.add(name);
    if (node.type !== 'identifier' || !isBody(node, adapter, src)) disqualified.add(name);
  });
  return new Set([...declared].filter(([n]) => used.has(n) && !disqualified.has(n)).map(([, node]) => node));
}
