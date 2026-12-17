/**
 * Reading a TypeScript validator's body: which of its arguments, and which
 * fields of them, it rejects unless they are identifier text. The Go side of
 * the same judgement is `go/goIdentifierGuards.ts`; both use
 * {@link admitsOnlyIdentifierText} for what a pattern admits.
 *
 * A validator here is a function of the file (a declaration, or a `const`
 * bound to an arrow or function expression) whose top-level statements,
 * before anything that could return normally, include
 * `if (<cond>) throw …` where one `||` term of `<cond>` is true whenever the
 * value is not identifier text:
 * - `!RE.test(v)`, `RE` a regex literal or a top-level `const` holding one;
 * - `!pred(v)`, `pred` a function of the file returning a `&&` conjunction
 *   that holds such a test of its parameter;
 * - `v !== 'A' && v !== 'B'`, every literal identifier text.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { admitsOnlyIdentifierText } from '../identifierPattern.js';

/** A function of the file: its parameter names (null for a pattern) and body. */
interface FileFunction {
  readonly params: ReadonlyArray<string | null>;
  readonly body: TreeSitterNode;
}

const IDENTIFIER_TEXT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function unparen(n: TreeSitterNode): TreeSitterNode {
  let x = n;
  while (x.type === 'parenthesized_expression' && x.namedChildren[0]) x = x.namedChildren[0];
  return x;
}

function rootOf(n: TreeSitterNode): TreeSitterNode {
  let x = n;
  while (x.parent) x = x.parent;
  return x;
}

/** `a`, `a.b.c` (non-computed members); null for anything else. */
function memberPath(n: TreeSitterNode): string | null {
  const x = unparen(n);
  if (x.type === 'identifier' || x.type === 'this') return x.text;
  if (x.type !== 'member_expression') return null;
  const object = x.childForFieldName('object');
  const property = x.childForFieldName('property');
  if (!object || property?.type !== 'property_identifier') return null;
  const base = memberPath(object);
  return base ? `${base}.${property.text}` : null;
}

/** The top-level declarations of a program, unwrapping `export`. */
function topLevel(root: TreeSitterNode): TreeSitterNode[] {
  return root.namedChildren.map((s) => (s.type === 'export_statement' ? s.childForFieldName('declaration') ?? s : s));
}

/**
 * A function of the file by name.
 *
 * @param anyNode Any node of the file.
 * @param name The function's name.
 * @returns Its parameters and body, or null (imported, or not a function).
 */
export function fileFunction(anyNode: TreeSitterNode, name: string): FileFunction | null {
  for (const decl of topLevel(rootOf(anyNode))) {
    let fn: TreeSitterNode | null = null;
    if (decl.type === 'function_declaration' && decl.childForFieldName('name')?.text === name) fn = decl;
    if (decl.type === 'lexical_declaration' && decl.text.startsWith('const')) {
      for (const d of decl.namedChildren) {
        const value = d.childForFieldName('value');
        if (d.type === 'variable_declarator' && d.childForFieldName('name')?.text === name
          && (value?.type === 'arrow_function' || value?.type === 'function_expression')) fn = value;
      }
    }
    const body = fn?.childForFieldName('body');
    if (!fn || !body) continue;
    const list = fn.childForFieldName('parameters')?.namedChildren ?? (fn.childForFieldName('parameter') ? [fn.childForFieldName('parameter')!] : []);
    const params = list.filter((p) => p.type !== 'comment').map((p) => {
      const pattern = p.type === 'identifier' ? p : p.childForFieldName('pattern');
      return pattern?.type === 'identifier' ? pattern.text : null;
    });
    return { params, body };
  }
  return null;
}

/** The regex literal `n` is, or a top-level `const` holding one. */
function regexOf(n: TreeSitterNode): TreeSitterNode | null {
  const x = unparen(n);
  if (x.type === 'regex') return x;
  if (x.type !== 'identifier') return null;
  for (const decl of topLevel(rootOf(x))) {
    if (decl.type !== 'lexical_declaration' || !decl.text.startsWith('const')) continue;
    for (const d of decl.namedChildren) {
      if (d.type === 'variable_declarator' && d.childForFieldName('name')?.text === x.text) {
        const value = d.childForFieldName('value');
        return value?.type === 'regex' ? value : null;
      }
    }
  }
  return null;
}

/** `RE.test(path)`, `RE` admitting only identifier text. */
function isIdentifierTest(call: TreeSitterNode, path: string): boolean {
  if (call.type !== 'call_expression') return false;
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== 'test') return false;
  const regex = regexOf(fn.childForFieldName('object')!);
  const args = call.childForFieldName('arguments')?.namedChildren ?? [];
  if (!regex || args.length !== 1 || memberPath(args[0]) !== path) return false;
  return admitsOnlyIdentifierText(regex.childForFieldName('pattern')?.text ?? '', regex.childForFieldName('flags')?.text ?? '');
}

function split(n: TreeSitterNode, operator: string): TreeSitterNode[] {
  const x = unparen(n);
  if (x.type === 'binary_expression' && x.childForFieldName('operator')?.text === operator) {
    return [...split(x.childForFieldName('left')!, operator), ...split(x.childForFieldName('right')!, operator)];
  }
  return [x];
}

/** `pred(path)`: a function of the file whose body returns a conjunction
 *  holding an identifier test of its parameter. */
function isIdentifierPredicate(call: TreeSitterNode, path: string): boolean {
  if (call.type !== 'call_expression') return false;
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'identifier') return false;
  const index = (call.childForFieldName('arguments')?.namedChildren ?? []).findIndex((a) => memberPath(a) === path);
  const fn = index >= 0 ? fileFunction(call, callee.text) : null;
  const param = fn?.params[index];
  if (!fn || !param) return false;
  const statements = fn.body.type === 'statement_block' ? fn.body.namedChildren.filter((c) => c.type !== 'comment') : null;
  const returned = statements
    ? (statements.length === 1 && statements[0].type === 'return_statement' ? statements[0].namedChildren[0] : null)
    : fn.body;
  return returned != null && split(returned, '&&').some((c) => isIdentifierTest(c, param));
}

/** `path !== 'A' && path !== 'B'` (or `!=`), every literal identifier text. */
function isAllowlist(term: TreeSitterNode, path: string): boolean {
  return split(term, '&&').every((t) => {
    if (t.type !== 'binary_expression' || !['!==', '!='].includes(t.childForFieldName('operator')?.text ?? '')) return false;
    const left = unparen(t.childForFieldName('left')!);
    const right = unparen(t.childForFieldName('right')!);
    const [tested, literal] = right.type === 'string' ? [left, right] : [right, left];
    const text = literal.type === 'string' ? literal.namedChildren.map((c) => c.text).join('') : null;
    return memberPath(tested) === path && text !== null && IDENTIFIER_TEXT.test(text);
  });
}

/** Is a condition term true whenever `path` is not identifier text? */
function rejectsUnlessIdentifier(term: TreeSitterNode, path: string): boolean {
  const x = unparen(term);
  if (x.type === 'unary_expression' && x.childForFieldName('operator')?.text === '!') {
    const operand = unparen(x.childForFieldName('argument')!);
    return isIdentifierTest(operand, path) || isIdentifierPredicate(operand, path);
  }
  return isAllowlist(x, path);
}

/** Does an `if` throw whenever `path` is not identifier text? */
function throwsUnlessIdentifier(statement: TreeSitterNode, path: string): boolean {
  if (statement.type !== 'if_statement' || statement.childForFieldName('alternative')) return false;
  const consequence = statement.childForFieldName('consequence');
  const inner = consequence?.type === 'statement_block' ? consequence.namedChildren.filter((c) => c.type !== 'comment') : consequence ? [consequence] : [];
  const condition = statement.childForFieldName('condition');
  if (!condition || inner.at(-1)?.type !== 'throw_statement') return false;
  return split(condition, '||').some((t) => rejectsUnlessIdentifier(t, path));
}

const NESTED_FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'class_declaration']);

/** Could a statement return normally (a `return` outside a nested function)? */
function mayReturn(n: TreeSitterNode): boolean {
  if (n.type === 'return_statement') return true;
  if (NESTED_FUNCTIONS.has(n.type)) return false;
  return n.namedChildren.some(mayReturn);
}

/**
 * Does a function of the file throw whenever its argument `index` — or, with
 * `rest` (`.name`), that field of it — is not identifier text, before it can
 * return normally? The parameter must not be reassigned in the body.
 *
 * @param fn The function (see {@link fileFunction}).
 * @param index The argument position.
 * @param rest A field path under the argument (`.name`), or '' for itself.
 * @returns True when the function is a validator of that value.
 */
export function validatesArgument(fn: FileFunction, index: number, rest = ''): boolean {
  const param = fn.params[index];
  if (!param || fn.body.type !== 'statement_block') return false;
  if (assigns(fn.body, param)) return false;
  for (const statement of fn.body.namedChildren) {
    if (statement.type === 'comment') continue;
    if (throwsUnlessIdentifier(statement, `${param}${rest}`)) return true;
    if (mayReturn(statement)) return false;
  }
  return false;
}

/** The body of the nearest function enclosing `n`, or the program. */
function enclosingBody(n: TreeSitterNode): TreeSitterNode {
  for (let x = n.parent; x; x = x.parent) {
    if (NESTED_FUNCTIONS.has(x.type) && x.type !== 'class_declaration') return x.childForFieldName('body') ?? x;
    if (!x.parent) return x;
  }
  return n;
}

/** Is `path` (or a prefix of it) assigned in `root`, at or after `from`? */
function assigns(root: TreeSitterNode, path: string, from = 0): boolean {
  if (root.startIndex >= from && (root.type === 'assignment_expression' || root.type === 'augmented_assignment_expression')) {
    const target = memberPath(root.childForFieldName('left')!);
    if (target !== null && (path === target || path.startsWith(`${target}.`))) return true;
  }
  return root.namedChildren.some((c) => assigns(c, path, from));
}

/**
 * Is a member read (`t.name`) checked by a validator of this file before it
 * runs? A call `validate(t)` (or `validate(t.inner)` for `t.inner.name`),
 * as a statement of an enclosing block that ends before the read, to a
 * function that throws unless that field is identifier text; nothing
 * assigns the path or a prefix of it after the call.
 *
 * @param member The member expression read.
 * @returns True when such a validator call guards the read.
 */
export function memberCheckedByValidator(member: TreeSitterNode): boolean {
  const path = memberPath(member);
  if (!path || !path.includes('.')) return false;
  const scope = enclosingBody(member);
  for (let block = member.parent; block; block = block.parent) {
    if (block.type === 'statement_block' || block.type === 'program') {
      for (const statement of block.namedChildren) {
        if (statement.endIndex > member.startIndex) break;
        const call = statement.type === 'expression_statement' ? unparen(statement.namedChildren[0]!) : null;
        const awaited = call?.type === 'await_expression' ? unparen(call.namedChildren[0]!) : call;
        if (awaited?.type !== 'call_expression' || awaited.childForFieldName('function')?.type !== 'identifier') continue;
        const fn = fileFunction(awaited, awaited.childForFieldName('function')!.text);
        if (!fn) continue;
        const args = awaited.childForFieldName('arguments')?.namedChildren ?? [];
        const index = args.findIndex((a) => {
          const p = memberPath(a);
          return p !== null && path.startsWith(`${p}.`);
        });
        if (index < 0) continue;
        const base = memberPath(args[index])!;
        if (validatesArgument(fn, index, path.slice(base.length)) && !assigns(scope, path, statement.endIndex)) return true;
      }
    }
    if (block.startIndex === scope.startIndex && block.type === scope.type) break;
  }
  return false;
}
