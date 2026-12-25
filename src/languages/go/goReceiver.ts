/**
 * A Go method's receiver: the variable its body selects through and the type
 * the method is declared on.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { goArity } from './goArity.js';

export type { GoReceiver } from '../../facts/functionIndex.js';
import type { GoReceiver } from '../../facts/functionIndex.js';

/**
 * Read a method declaration's receiver.
 *
 * @param node - A Go function or method declaration.
 * @returns The receiver, or null for a plain function.
 */
export function goReceiver(node: ASTNode): GoReceiver | null {
  const raw = getRawNode(node);
  const list = raw.childForFieldName('receiver');
  const declaration = list?.namedChildren.find((c) => c?.type === 'parameter_declaration');
  const type = declaration?.childForFieldName('type')?.text.match(/^[(*\s]*([A-Za-z_]\w*)/)?.[1];
  if (!type) return null;
  const name = declaration?.childForFieldName('name')?.text ?? null;
  // A generic receiver (`*Repo[T]`) can satisfy an interface whose texts name a concrete type.
  const arity = goArity(raw, /\[/.test(declaration?.childForFieldName('type')?.text ?? ''));
  return { name: name === '_' ? null : name, type, ...(arity ? { arity } : {}) };
}
