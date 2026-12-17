/**
 * A TypeScript/JavaScript class method: its name and the class it is declared
 * on, so a call through `this` can be followed to it the way a Go call is
 * followed through its receiver.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

/** One class method, read from its `method_definition`. */
export interface TsClassMethod {
  /** The method's name (`load` in `async load(id) {…}`). */
  name: string;
  /** The declaring class's name. */
  owner: string;
}

const CLASS_TYPES = new Set(['class_declaration', 'abstract_class_declaration', 'class']);

/**
 * Read a method definition declared on a named class.
 *
 * @param node - A `method_definition` node.
 * @returns The method, or null for an object-literal method, a computed name,
 *   or a method of an anonymous class.
 */
export function tsClassMethod(node: ASTNode): TsClassMethod | null {
  const raw = getRawNode(node);
  const nameNode = raw?.childForFieldName('name');
  if (!nameNode || (nameNode.type !== 'property_identifier' && nameNode.type !== 'private_property_identifier')) return null;
  const body = raw.parent;
  const cls = body?.type === 'class_body' ? body.parent : null;
  const owner = cls && CLASS_TYPES.has(cls.type) ? cls.childForFieldName('name')?.text : undefined;
  if (!owner) return null;
  return { name: nameNode.text, owner };
}
