/**
 * TypeScript / JavaScript answers to the published-value walk: a response
 * write is a method call on a parameter of a callback passed to a route
 * registration (`app.get(path, (c) => c.text(T))`, `res.send(T)`).
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { PublishSyntax, TopLevelBinding } from '../readers/publishedValues.js';

const text = (n: ASTNode, adapter: LanguageAdapter, src: string): string => adapter.getNodeText(n, src);
const childOf = (n: ASTNode | undefined, type: string): ASTNode | undefined => n?.children?.find((c) => c.type === type);

/** Route-registration methods: the callback passed to one handles requests. */
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head', 'on']);
/** Methods that write a response body on a handler's context/response parameter. */
const RESPONSE_WRITES = new Set(['text', 'json', 'body', 'html', 'send', 'end', 'write']);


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

/** A top-level `const`/`let`/`var` name node, exported when under `export`. */
function topLevelBinding(node: ASTNode): TopLevelBinding | null {
  if (node.type !== 'variable_declarator') return null;
  const decl = node.parent;
  if (decl?.type !== 'lexical_declaration' && decl?.type !== 'variable_declaration') return null;
  const exported = decl.parent?.type === 'export_statement';
  const top = decl.parent?.type === 'program' || exported;
  const name = childOf(node, 'identifier');
  return top && name ? { name, exported } : null;
}

/** An identifier names a binding; so does an object shorthand property (`{ config }`). */
function referenceKind(node: ASTNode): 'plain' | 'shorthand' | null {
  if (node.type === 'identifier') return 'plain';
  return node.type === 'shorthand_property_identifier' ? 'shorthand' : null;
}

/** TypeScript / JavaScript publish syntax, and the reader's default for a language without its own. */
export const TS_PUBLISH_SYNTAX: PublishSyntax = { topLevelBinding, isResponseBody: tsIsResponseBody, referenceKind };
