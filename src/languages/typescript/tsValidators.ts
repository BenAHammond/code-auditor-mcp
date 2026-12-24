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

/** A function of the file: its parameter names (null for a pattern), the
 *  name of its rest parameter if its last one is `...name`, and its body. */
export interface FileFunction {
  readonly params: ReadonlyArray<string | null>;
  readonly rest: string | null;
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
  // Read outward-in in a loop: a long `a.b.c…` chain must not overflow the stack.
  const properties: string[] = [];
  for (let x = unparen(n); ; ) {
    if (x.type === 'identifier' || x.type === 'this') return [x.text, ...properties.reverse()].join('.');
    if (x.type !== 'member_expression') return null;
    const object = x.childForFieldName('object');
    const property = x.childForFieldName('property');
    if (!object || property?.type !== 'property_identifier') return null;
    properties.push(property.text);
    x = unparen(object);
  }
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
    return { params, rest: restName(list.at(-1)), body };
  }
  return null;
}

/** `...name` (JS `rest_pattern`, or TS's parameter wrapping one): `name`. */
function restName(p: TreeSitterNode | undefined): string | null {
  const pattern = p?.type === 'rest_pattern' ? p : p?.childForFieldName('pattern');
  const id = pattern?.type === 'rest_pattern' ? pattern.namedChildren.find((c) => c.type === 'identifier') : null;
  return id?.text ?? null;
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

/** A top-level `const` holding an object literal whose every key is
 *  identifier text (`{ users: …, 'orders': … }`), with no spread or computed
 *  key. A value read from it by a key exists only for such a key — or for an
 *  inherited one (`constructor`), which is identifier text too. */
function isIdentifierKeyedTable(n: TreeSitterNode): boolean {
  const x = unparen(n);
  if (x.type !== 'identifier') return false;
  for (const decl of topLevel(rootOf(x))) {
    if (decl.type !== 'lexical_declaration' || !decl.text.startsWith('const')) continue;
    for (const d of decl.namedChildren) {
      if (d.type !== 'variable_declarator' || d.childForFieldName('name')?.text !== x.text) continue;
      let value = d.childForFieldName('value');
      while (value && (value.type === 'satisfies_expression' || value.type === 'as_expression')) value = value.namedChildren[0] ?? null;
      if (value?.type !== 'object') return false;
      const entries = value.namedChildren.filter((c) => c.type !== 'comment');
      return entries.length > 0 && entries.every((e) => {
        if (e.type === 'shorthand_property_identifier') return true;
        if (e.type !== 'pair') return false;
        const key = e.childForFieldName('key');
        if (key?.type === 'property_identifier') return true;
        const text = key?.type === 'string' ? key.namedChildren.map((c) => c.text).join('') : null;
        return text !== null && IDENTIFIER_TEXT.test(text);
      });
    }
  }
  return false;
}

/** `TABLE[path]`, `TABLE` an identifier-keyed table. */
function isTableLookup(n: TreeSitterNode, path: string): boolean {
  const x = unparen(n);
  if (x.type !== 'subscript_expression') return false;
  const index = x.childForFieldName('index');
  return index !== null && memberPath(index) === path && isIdentifierKeyedTable(x.childForFieldName('object')!);
}

/** Is a term true whenever a value read from a table is missing: `!v`,
 *  `v === undefined`, `v == null` (and `!TABLE[path]` itself)? */
function rejectsMissing(term: TreeSitterNode, path: string, lookups: ReadonlySet<string>): boolean {
  const x = unparen(term);
  const isRead = (n: TreeSitterNode) => {
    const y = unparen(n);
    return (y.type === 'identifier' && lookups.has(y.text)) || isTableLookup(y, path);
  };
  if (x.type === 'unary_expression' && x.childForFieldName('operator')?.text === '!') return isRead(x.childForFieldName('argument')!);
  if (x.type !== 'binary_expression') return false;
  const op = x.childForFieldName('operator')?.text;
  const left = x.childForFieldName('left')!;
  const right = x.childForFieldName('right')!;
  const missing = (n: TreeSitterNode) =>
    (op === '===' && unparen(n).type === 'undefined') || (op === '==' && ['undefined', 'null'].includes(unparen(n).type));
  return (isRead(left) && missing(right)) || (isRead(right) && missing(left));
}

/** Is a condition term true whenever `path` is not identifier text? */
function rejectsUnlessIdentifier(term: TreeSitterNode, path: string, lookups: ReadonlySet<string> = new Set()): boolean {
  const x = unparen(term);
  if (rejectsMissing(x, path, lookups)) return true;
  if (x.type === 'unary_expression' && x.childForFieldName('operator')?.text === '!') {
    const operand = unparen(x.childForFieldName('argument')!);
    return isIdentifierTest(operand, path) || isIdentifierPredicate(operand, path);
  }
  return isAllowlist(x, path);
}

/** The statements of a block, or the one statement that stands for it. */
function statementsOf(n: TreeSitterNode | null): TreeSitterNode[] {
  if (!n) return [];
  return n.type === 'statement_block' ? n.namedChildren.filter((c) => c.type !== 'comment') : [n];
}

/** `for (const v of list) if (<rejects v>) throw …`: every element of `list`
 *  is checked. The loop body must be that one `if`, so no element is skipped
 *  (`continue`) or stops the loop early (`break`). */
function throwsUnlessEachIdentifier(statement: TreeSitterNode, list: string): boolean {
  if (statement.type !== 'for_in_statement' || statement.childForFieldName('operator')?.text !== 'of') return false;
  const right = statement.childForFieldName('right');
  const left = statement.childForFieldName('left');
  if (!right || unparen(right).type !== 'identifier' || unparen(right).text !== list || left?.type !== 'identifier') return false;
  const body = statementsOf(statement.childForFieldName('body'));
  return body.length === 1 && throwsUnlessIdentifier(body[0], left.text);
}

/** Does an `if` throw whenever `path` is not identifier text? `lookups`
 *  are the `const`s holding `TABLE[path]` (see {@link isTableLookup}). */
function throwsUnlessIdentifier(statement: TreeSitterNode, path: string, lookups: ReadonlySet<string> = new Set()): boolean {
  if (statement.type !== 'if_statement' || statement.childForFieldName('alternative')) return false;
  const consequence = statement.childForFieldName('consequence');
  const inner = consequence?.type === 'statement_block' ? consequence.namedChildren.filter((c) => c.type !== 'comment') : consequence ? [consequence] : [];
  const condition = statement.childForFieldName('condition');
  if (!condition || inner.at(-1)?.type !== 'throw_statement') return false;
  return split(condition, '||').some((t) => rejectsUnlessIdentifier(t, path, lookups));
}

/** A call a statement makes for its effect or binds to a `const`: `g(x);`,
 *  `const c = g(x);`, `await g(x);`. */
function statementCall(statement: TreeSitterNode): TreeSitterNode | null {
  let value: TreeSitterNode | null = null;
  if (statement.type === 'expression_statement') value = statement.namedChildren[0] ?? null;
  if (statement.type === 'lexical_declaration') {
    const decls = statement.namedChildren.filter((c) => c.type === 'variable_declarator');
    value = decls.length === 1 ? decls[0].childForFieldName('value') : null;
  }
  let x = value ? unparen(value) : null;
  if (x?.type === 'await_expression') x = x.namedChildren[0] ? unparen(x.namedChildren[0]) : null;
  return x?.type === 'call_expression' ? x : null;
}

/** The `const` a statement binds to `TABLE[path]`, or null. */
function boundLookup(statement: TreeSitterNode, path: string): string | null {
  if (statement.type !== 'lexical_declaration' || !statement.text.startsWith('const')) return null;
  const decls = statement.namedChildren.filter((c) => c.type === 'variable_declarator');
  const name = decls.length === 1 ? decls[0].childForFieldName('name') : null;
  const value = decls.length === 1 ? decls[0].childForFieldName('value') : null;
  return name?.type === 'identifier' && value && isTableLookup(value, path) ? name.text : null;
}

/** A validator call to depth beyond this is not followed. */
const MAX_DELEGATION = 4;

const NESTED_FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'class_declaration']);

/** Could a statement return normally (a `return` outside a nested function)? */
function mayReturn(n: TreeSitterNode): boolean {
  // Iterative: a deep expression chain must not overflow the stack.
  const stack: TreeSitterNode[] = [n];
  while (stack.length > 0) {
    const node = stack.pop() as TreeSitterNode;
    if (node.type === 'return_statement') return true;
    if (NESTED_FUNCTIONS.has(node.type)) continue;
    for (const child of node.namedChildren) if (child) stack.push(child);
  }
  return false;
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
  return validates(fn, index, rest, 0);
}

function validates(fn: FileFunction, index: number, rest: string, depth: number): boolean {
  // An argument at or past the rest parameter is one element of its array.
  const spread = fn.rest !== null && index >= fn.params.length - 1 && rest === '' ? fn.rest : null;
  const param = spread ?? fn.params[index];
  if (!param || fn.body.type !== 'statement_block') return false;
  if (assigns(fn.body, param)) return false;
  const path = `${param}${rest}`;
  const lookups = new Set<string>();
  for (const statement of fn.body.namedChildren) {
    if (statement.type === 'comment') continue;
    if (spread ? throwsUnlessEachIdentifier(statement, spread) : throwsUnlessIdentifier(statement, path, lookups)) return true;
    if (!spread) {
      const bound = boundLookup(statement, path);
      if (bound) lookups.add(bound);
      if (depth < MAX_DELEGATION && delegatesTo(statement, path, depth)) return true;
    }
    if (mayReturn(statement)) return false;
  }
  return false;
}

/** Is the statement a call `g(…, path, …)` to a function of the file that
 *  validates its argument at that position? */
function delegatesTo(statement: TreeSitterNode, path: string, depth: number): boolean {
  const call = statementCall(statement);
  const callee = call?.childForFieldName('function');
  if (!call || callee?.type !== 'identifier') return false;
  const index = (call.childForFieldName('arguments')?.namedChildren ?? []).findIndex((a) => memberPath(a) === path);
  const fn = index >= 0 ? fileFunction(call, callee.text) : null;
  return fn !== null && validates(fn, index, '', depth + 1);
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
  // Iterative: a deep expression chain must not overflow the stack.
  const stack: TreeSitterNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as TreeSitterNode;
    if (node.startIndex >= from && (node.type === 'assignment_expression' || node.type === 'augmented_assignment_expression')) {
      const left = node.childForFieldName('left');
      const target = left ? memberPath(left) : null;
      if (target !== null && (path === target || path.startsWith(`${target}.`))) return true;
    }
    for (const child of node.namedChildren) if (child) stack.push(child);
  }
  return false;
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

/** Where an imported name comes from: the module specifier and the name that
 *  module exports (`default` for a default import, `*` for a namespace). */
export interface ImportedName {
  readonly specifier: string;
  readonly name: string;
}

/**
 * The value import that binds `localName` in the file: `import { a as b }
 * from './x'` binds `b` to ('./x', 'a'); `import d from './x'` binds `d` to
 * ('./x', 'default'); `import * as ns from './x'` binds `ns` to ('./x', '*').
 * Type-only imports bind no value.
 *
 * @param anyNode Any node of the file.
 * @param localName The name used in the file.
 * @returns The import, or null when no value import binds the name.
 */
export function importedName(anyNode: TreeSitterNode, localName: string): ImportedName | null {
  for (const statement of rootOf(anyNode).namedChildren) {
    if (statement.type !== 'import_statement' || /^import\s+type\b/.test(statement.text)) continue;
    const source = statement.childForFieldName('source');
    const specifier = source?.namedChildren.find((c) => c.type === 'string_fragment')?.text;
    const clause = statement.namedChildren.find((c) => c.type === 'import_clause');
    if (!specifier || !clause) continue;
    for (const part of clause.namedChildren) {
      if (part.type === 'identifier' && part.text === localName) return { specifier, name: 'default' };
      if (part.type === 'namespace_import' && part.namedChildren.some((c) => c.type === 'identifier' && c.text === localName)) {
        return { specifier, name: '*' };
      }
      if (part.type !== 'named_imports') continue;
      for (const spec of part.namedChildren) {
        if (spec.type !== 'import_specifier' || /^type\s/.test(spec.text)) continue;
        const name = spec.childForFieldName('name')?.text;
        const alias = spec.childForFieldName('alias')?.text;
        if ((alias ?? name) === localName && name) return { specifier, name };
      }
    }
  }
  return null;
}

/**
 * The import a callee names: `f` bound by an import, or `ns.f` on a
 * namespace import (which names that module's export `f`).
 *
 * @param fn The callee of a call.
 * @returns The import, or null for anything else (a function of the file, a
 *   method of an object, a global).
 */
export function importedCallee(fn: TreeSitterNode): ImportedName | null {
  if (fn.type === 'identifier') {
    const from = importedName(fn, fn.text);
    return from && from.name !== '*' ? from : null;
  }
  if (fn.type !== 'member_expression') return null;
  const object = fn.childForFieldName('object');
  const property = fn.childForFieldName('property');
  if (object?.type !== 'identifier' || property?.type !== 'property_identifier') return null;
  const ns = importedName(fn, object.text);
  return ns?.name === '*' ? { specifier: ns.specifier, name: property.text } : null;
}

/**
 * The argument positions an exported function of the file checks: those at
 * which {@link validatesArgument} holds. A rest parameter's position stands
 * for every argument from it on.
 *
 * @param anyNode Any node of the file.
 * @param name The exported function's local name.
 * @returns The positions, ascending; empty when it checks none or is not a function of the file.
 */
export function validatedPositions(anyNode: TreeSitterNode, name: string): number[] {
  const fn = fileFunction(anyNode, name);
  if (!fn) return [];
  return fn.params.map((_, i) => i).filter((i) => validatesArgument(fn, i));
}

const PREFIX = 'tsguard:';

/** One imported call that may check the value: the module specifier, the
 *  name that module exports, and the argument position the value is at. */
export type ImportedGuardCall = readonly [specifier: string, exportName: string, position: number];

/**
 * The token for a value checked only by imported calls: settled when any one
 * of them is a validator of its position.
 *
 * @param calls - The imported calls made on the value before its use.
 * @returns The token, carried in a candidate's `siblingConstants` and
 *   settled in src/languages/typescript/importedGuards.ts.
 */
export function tsGuardToken(calls: readonly ImportedGuardCall[]): string {
  return PREFIX + JSON.stringify(calls);
}

/** True for a token made by {@link tsGuardToken}. */
export function isTsGuardToken(name: string): boolean {
  return name.startsWith(PREFIX);
}

/** The calls a {@link tsGuardToken} names. */
export function parseTsGuardToken(name: string): ImportedGuardCall[] {
  return JSON.parse(name.slice(PREFIX.length)) as ImportedGuardCall[];
}
