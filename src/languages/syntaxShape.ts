/**
 * The three syntax shapes every reader takes apart: a call (what it is called
 * on, and the called name), a member access (object and property), and a
 * string literal's value. Each adapter declares where its grammar keeps them
 * in a `ShapeGrammar` table, and the functions here answer from that table,
 * so the readers never name a grammar node and every language answers alike.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { ASTNode, CallTarget, MemberAccess } from './types.js';
import { getRawNode } from './tree-sitter/rawNode.js';
import { stripSqlQuotes } from './provenance/sqlLiteral.js';

/** Where one grammar keeps calls, member accesses and string literals. */
export interface ShapeGrammar {
  /** Call node type → the field holding its callee. */
  readonly calls: Readonly<Record<string, string>>;
  /** Member-access node type → [object field, property field]. */
  readonly members: Readonly<Record<string, readonly [string, string]>>;
  /** Literal types whose body is unescaped to its runtime value. */
  readonly escapedStrings: ReadonlySet<string>;
  /** Literal types whose body is taken verbatim (Go raw strings). */
  readonly rawStrings: ReadonlySet<string>;
  /** Child types that make a literal dynamic (a template substitution). */
  readonly interpolations: ReadonlySet<string>;
  /** String literal types that may hold interpolations (TypeScript's backtick template); empty when the language has none. */
  readonly templates?: ReadonlySet<string>;
  /** Construction node type → field holding the constructed type (`new X()` → `X`); absent when the language has no constructor syntax. */
  readonly constructions?: Readonly<Record<string, string>>;
  /** Literal type → field holding its body verbatim, for delimiters that are not quote marks (Lua `[[…]]`). */
  readonly contentFields?: Readonly<Record<string, string>>;
  /** Node types the grammar wraps around a callee that are not part of it (TypeScript parses `await f<T>(x)` with the callee `await f`). */
  readonly calleeWrappers?: ReadonlySet<string>;
}

/** The wrapped child of `node` backed by the raw node `raw`. */
function wrapped(node: ASTNode, raw: TreeSitterNode | null): ASTNode | null {
  if (!raw) return null;
  return node.children?.find((c) => getRawNode(c).id === raw.id) ?? null;
}

/**
 * A member access split into object and property: `a.b` gives `a` and `b`.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The object node and property name, or null for anything that is not a member access.
 */
export function memberAccessOf(grammar: ShapeGrammar, node: ASTNode): MemberAccess | null {
  const raw = getRawNode(node);
  const fields = grammar.members[raw.type];
  if (!fields) return null;
  const object = wrapped(node, raw.childForFieldName(fields[0]));
  const property = raw.childForFieldName(fields[1]);
  return object && property ? { object, property: property.text } : null;
}

/**
 * A call's callee split into what it is called on and the called name.
 *
 * @param grammar - The file's shape table.
 * @param call - Any node.
 * @returns The callee node, plus: `a.b.c(x)` gives receiver `a.b` and name `c`;
 *   `f(x)` gives receiver null and name `f`; a callee that is neither
 *   (`(g())(x)`) gives both null. Null for anything that is not a call.
 */
export function callTargetOf(grammar: ShapeGrammar, call: ASTNode): CallTarget | null {
  const raw = getRawNode(call);
  const field = grammar.calls[raw.type];
  if (!field) return null;
  let callee = wrapped(call, raw.childForFieldName(field));
  while (callee && grammar.calleeWrappers?.has(getRawNode(callee).type)) {
    callee = wrapped(callee, getRawNode(callee).namedChildren.at(-1) ?? null);
  }
  if (!callee) return { callee: null, receiver: null, name: null };
  const member = memberAccessOf(grammar, callee);
  if (member) return { callee, receiver: member.object, name: member.property };
  return { callee, receiver: null, name: getRawNode(callee).type === 'identifier' ? getRawNode(callee).text : null };
}

/**
 * The runtime value of a string literal with no interpolation.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The unquoted, unescaped body; null for a literal with a substitution, or anything that is not a string literal.
 */
export function literalStringValueOf(grammar: ShapeGrammar, node: ASTNode): string | null {
  const raw = getRawNode(node);
  const contentField = grammar.contentFields?.[raw.type];
  if (contentField) return raw.childForFieldName(contentField)?.text ?? '';
  const verbatim = grammar.rawStrings.has(raw.type);
  if (!verbatim && !grammar.escapedStrings.has(raw.type)) return null;
  if (raw.namedChildren.some((c) => c && grammar.interpolations.has(c.type))) return null;
  return stripSqlQuotes(raw.text, { raw: verbatim });
}

/**
 * Whether the node is a template literal: a string literal kind that may hold
 * interpolations (TypeScript's backtick string), with or without any.
 * @param grammar The language's shape table.
 * @param node Any node.
 * @returns true for a template literal; always false in a language without them.
 */
export function isTemplateLiteralOf(grammar: ShapeGrammar, node: ASTNode): boolean {
  return grammar.templates?.has(getRawNode(node).type) ?? false;
}

/**
 * The type a construction builds: `Database` in `new Database(path)`, `pg.Pool`
 * in `new pg.Pool()`. Null for anything that is not a construction, and in a
 * language without constructor syntax.
 * @param grammar The language's shape table.
 * @param node Any node.
 * @returns The constructed-type node, or null.
 */
export function constructedTypeOf(grammar: ShapeGrammar, node: ASTNode): ASTNode | null {
  const raw = getRawNode(node);
  const field = grammar.constructions?.[raw.type];
  return field ? wrapped(node, raw.childForFieldName(field)) : null;
}
