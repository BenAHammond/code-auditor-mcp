/**
 * A function parameter interpolated into a sink-reaching HTML template: the
 * value's origin is the caller, so it is untrusted unless every caller in the
 * file passes an escaped value (CWE-79; eslint-plugin-no-unsanitized flags any
 * non-literal interpolation into an HTML sink).
 *
 * The escape may happen in the caller: `keyword = escape(keyword); return
 * highlight(html, keyword)` makes `<mark>${keyword}</mark>` inside `highlight`
 * safe, so a parameter is reported only when some same-file caller passes an
 * unescaped value, or no caller is in the file (an exported entry point).
 *
 * A recursive call passing the parameter straight through is neutral.
 *
 * Not reported: a destructured parameter or a callback's parameter (a `.map`
 * item, a `replace` match: their values come from the receiver, which the sink
 * flow already judges), a `number`/`boolean`/`bigint`-typed parameter, and one
 * the function itself reassigns from an escape call.
 */
import { walkAST, getNodeText, getFieldNode } from '../languages/adapterBridge.js';
import type { ASTNode } from '../languages/types.js';

const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration']);
const PARAMETER_WRAPPERS = new Set(['required_parameter', 'optional_parameter']);

/**
 * Whether `call` is an escaping call: a bare escape function, or a method whose name is one (`DOMPurify.sanitize`).
 * @param call - The node to test; anything but a call expression is not one.
 * @param sourceCode - The file's source text.
 * @param escapeFns - The configured escape function names.
 * @returns True when the call escapes its argument.
 */
export function isEscapeCall(call: ASTNode | undefined, sourceCode: string, escapeFns: ReadonlySet<string>): boolean {
  if (call?.type !== 'call_expression') return false;
  const fn = call.children?.[0];
  if (fn?.type === 'identifier') return escapeFns.has(getNodeText(fn, sourceCode));
  if (fn?.type === 'member_expression') {
    const prop = getFieldNode(fn, 'property');
    const name = prop ? getNodeText(prop, sourceCode) : '';
    return name.length > 1 && escapeFns.has(name);
  }
  return false;
}

/** Per-file indexes the parameter check reads, built once. */
export interface ParameterIndex {
  /** Function-valued nodes passed as a call argument (callbacks). */
  callbacks: Set<ASTNode>;
  /** A function expression or arrow → the variable it is bound to. */
  boundName: Map<ASTNode, string>;
  /** Every call with an identifier callee, by callee name. */
  calls: Map<string, ASTNode[]>;
  /** Every function node, for enclosing-function lookups. */
  functions: ASTNode[];
  /** The file's object-shaped types by name: an interface's body, or a type alias's object type. */
  types: Map<string, ASTNode>;
}

/**
 * Index one file's functions, callbacks, bindings and calls.
 * @param root - The file's AST root.
 * @param sourceCode - The file's source text.
 * @returns The index.
 */
export function indexParameters(root: ASTNode, sourceCode: string): ParameterIndex {
  const index: ParameterIndex = { callbacks: new Set(), boundName: new Map(), calls: new Map(), functions: [], types: new Map() };
  walkAST(root, (n) => {
    if (n.type === 'interface_declaration' || n.type === 'type_alias_declaration') {
      const name = n.children?.find((c) => c.type === 'type_identifier');
      const body = n.children?.find((c) => c.type === 'interface_body' || c.type === 'object_type');
      if (name && body) index.types.set(getNodeText(name, sourceCode), body);
    }
    if (FUNCTIONS.has(n.type)) index.functions.push(n);
    if (n.type === 'arguments') for (const c of n.children ?? []) if (FUNCTIONS.has(c.type)) index.callbacks.add(c);
    if (n.type === 'variable_declarator') {
      const name = getFieldNode(n, 'name');
      const value = getFieldNode(n, 'value');
      if (name?.type === 'identifier' && value && FUNCTIONS.has(value.type)) index.boundName.set(value, getNodeText(name, sourceCode));
    }
    if (n.type === 'call_expression') {
      const fn = n.children?.[0];
      if (fn?.type === 'identifier') {
        const name = getNodeText(fn, sourceCode);
        index.calls.set(name, [...(index.calls.get(name) ?? []), n]);
      }
    }
  });
  return index;
}

/** A declared type no string can be: number, boolean or bigint, optionally with null/undefined or literals of those. */
const NON_MARKUP_TYPE = /^(?:number|boolean|bigint|true|false|-?\d[\d_.]*n?)(?:\s*\|\s*(?:number|boolean|bigint|null|undefined|true|false|-?\d[\d_.]*n?))*$/;

/**
 * Whether `${obj.prop}` cannot carry markup because `obj` is a parameter
 * annotated with a type this file declares (interface, or object type alias,
 * or an inline object type) whose `prop` is number, boolean or bigint. A type
 * the file does not declare, or an undeclared property, is not known safe.
 * @param member - The interpolated member_expression.
 * @param index - The file's parameter index.
 * @param sourceCode - The file's source text.
 * @returns True when the property's declared type is non-markup.
 */
export function isNonMarkupMember(member: ASTNode, index: ParameterIndex, sourceCode: string): boolean {
  const obj = member.children?.[0];
  const prop = member.children?.find((c) => c.type === 'property_identifier');
  if (obj?.type !== 'identifier' || !prop) return false;
  const name = getNodeText(obj, sourceCode);
  let fn = enclosingFunction(index, member);
  while (fn) {
    const param = parametersOf(fn).find((p) => plainName(p, sourceCode) === name);
    if (param) {
      const annotation = param.children?.find((c) => c.type === 'type_annotation')?.children?.find((c) => c.type !== ':');
      const body = annotation?.type === 'type_identifier'
        ? index.types.get(getNodeText(annotation, sourceCode))
        : annotation?.type === 'object_type' ? annotation : undefined;
      if (!body) return false;
      const field = body.children?.find((c) => c.type === 'property_signature'
        && getNodeText(c.children?.find((x) => x.type === 'property_identifier') ?? c, sourceCode) === getNodeText(prop, sourceCode));
      const type = field?.children?.find((c) => c.type === 'type_annotation')?.children?.find((c) => c.type !== ':');
      return !!type && NON_MARKUP_TYPE.test(getNodeText(type, sourceCode).trim());
    }
    fn = enclosingFunction(index, fn);
  }
  return false;
}

/** The innermost function whose range contains `node`. */
function enclosingFunction(index: ParameterIndex, node: ASTNode): ASTNode | undefined {
  let best: ASTNode | undefined;
  for (const fn of index.functions) {
    if (fn.range[0] <= node.range[0] && node.range[1] <= fn.range[1] && fn !== node && (!best || fn.range[0] >= best.range[0])) best = fn;
  }
  return best;
}

/** The function's parameter list entries, in order. */
function parametersOf(fn: ASTNode): ASTNode[] {
  const list = fn.children?.find((c) => c.type === 'formal_parameters');
  if (list) return (list.children ?? []).filter((c) => !['(', ')', ','].includes(c.type));
  const single = fn.children?.[0];
  return fn.type === 'arrow_function' && single?.type === 'identifier' ? [single] : [];
}

/** A parameter's own name when it is a plain identifier (not destructured), else undefined. */
function plainName(param: ASTNode, sourceCode: string): string | undefined {
  if (param.type === 'identifier') return getNodeText(param, sourceCode);
  if (!PARAMETER_WRAPPERS.has(param.type)) return undefined;
  const pattern = param.children?.[0];
  return pattern?.type === 'identifier' ? getNodeText(pattern, sourceCode) : undefined;
}

/** Whether `scope` assigns `name` from an escaping call (`x = escape(x)` or `const x = escape(…)`). */
function escapedIn(scope: ASTNode, name: string, sourceCode: string, escapeFns: ReadonlySet<string>): boolean {
  let found = false;
  walkAST(scope, (n) => {
    if (found) return;
    const target = n.type === 'assignment_expression' ? getFieldNode(n, 'left') : n.type === 'variable_declarator' ? getFieldNode(n, 'name') : undefined;
    const value = n.type === 'assignment_expression' ? getFieldNode(n, 'right') : n.type === 'variable_declarator' ? getFieldNode(n, 'value') : undefined;
    if (target?.type === 'identifier' && getNodeText(target, sourceCode) === name && isEscapeCall(value, sourceCode, escapeFns)) found = true;
  });
  return found;
}

/** Whether a caller's argument is safe: an escaping call, a literal, or a name its scope assigns from an escaping call. */
function safeArgument(arg: ASTNode | undefined, call: ASTNode, index: ParameterIndex, sourceCode: string, escapeFns: ReadonlySet<string>): boolean {
  if (!arg) return false;
  if (isEscapeCall(arg, sourceCode, escapeFns)) return true;
  if (arg.type === 'string' || arg.type === 'number') return true;
  if (arg.type === 'template_string') return !(arg.children ?? []).some((c) => c.type === 'template_substitution');
  if (arg.type !== 'identifier') return false;
  const scope = enclosingFunction(index, call);
  return scope !== undefined && escapedIn(scope, getNodeText(arg, sourceCode), sourceCode, escapeFns);
}

/**
 * Whether each argument of `call` is safe to interpolate into HTML: an escaping
 * call, a literal, or a name the call's scope assigns from an escaping call.
 * @param call - A call_expression.
 * @param index - The call's file's parameter index.
 * @param sourceCode - The file's source text.
 * @param escapeFns - The recognized escape function names.
 * @returns One flag per argument, in order.
 */
export function argumentSafety(call: ASTNode, index: ParameterIndex, sourceCode: string, escapeFns: ReadonlySet<string>): boolean[] {
  const args = (call.children?.find((c) => c.type === 'arguments')?.children ?? []).filter((c) => !['(', ')', ','].includes(c.type));
  return args.map((arg) => safeArgument(arg, call, index, sourceCode, escapeFns));
}

/**
 * The position of `name` among `fn`'s plain parameters, or -1. A destructured,
 * `number`/`boolean`/`bigint`-typed, or body-escaped parameter is -1: its value
 * cannot carry markup into the template.
 * @param fn - A function node.
 * @param name - The interpolated identifier.
 * @param sourceCode - The file's source text.
 * @param escapeFns - The recognized escape function names.
 * @returns The parameter index, or -1.
 */
export function markupParameterIndex(fn: ASTNode, name: string, sourceCode: string, escapeFns: ReadonlySet<string>): number {
  const params = parametersOf(fn);
  const at = params.findIndex((p) => plainName(p, sourceCode) === name);
  if (at < 0) return -1;
  if (/:\s*(number|boolean|bigint)\b/.test(getNodeText(params[at], sourceCode))) return -1;
  const body = getFieldNode(fn, 'body');
  if (body && escapedIn(body, name, sourceCode, escapeFns)) return -1;
  return at;
}

/**
 * Whether the identifier substitution `name` in a sink-reaching template is an
 * unescaped parameter to report.
 * @param template - The sink-reaching template.
 * @param name - The interpolated identifier.
 * @param index - The file's parameter index.
 * @param sourceCode - The file's source text.
 * @param escapeFns - The recognized escape function names.
 * @returns Whether to report it.
 */
export function isUnescapedParameter(template: ASTNode, name: string, index: ParameterIndex, sourceCode: string, escapeFns: ReadonlySet<string>): boolean {
  const fn = enclosingFunction(index, template);
  if (!fn || index.callbacks.has(fn)) return false;
  const params = parametersOf(fn);
  const at = params.findIndex((p) => plainName(p, sourceCode) === name);
  if (at < 0) return false;
  if (/:\s*(number|boolean|bigint)\b/.test(getNodeText(params[at], sourceCode))) return false;
  const body = getFieldNode(fn, 'body');
  if (body && escapedIn(body, name, sourceCode, escapeFns)) return false;
  const fnName = fn.type === 'function_declaration' ? getFieldNode(fn, 'name') : undefined;
  const callee = fnName ? getNodeText(fnName, sourceCode) : index.boundName.get(fn);
  const argumentAt = (call: ASTNode): ASTNode | undefined =>
    (call.children?.find((c) => c.type === 'arguments')?.children ?? []).filter((c) => !['(', ')', ','].includes(c.type))[at];
  // A recursive call passing the parameter straight through is neutral: the value
  // is whatever the outside callers passed.
  const passThrough = (call: ASTNode): boolean => {
    const arg = argumentAt(call);
    return fn.range[0] <= call.range[0] && call.range[1] <= fn.range[1] && arg?.type === 'identifier' && getNodeText(arg, sourceCode) === name;
  };
  const callers = (callee ? index.calls.get(callee) ?? [] : []).filter((call) => !passThrough(call));
  if (callers.length === 0) return true;
  return callers.some((call) => !safeArgument(argumentAt(call), call, index, sourceCode, escapeFns));
}
