/**
 * A Go method's receiver: the variable its body selects through and the type
 * the method is declared on.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

/** The receiver of one method declaration. */
export interface GoReceiver {
  /** The receiver variable (`s` in `func (s *Service) …`), or null when the
   *  declaration leaves it out (`func (Service) …`) or blank (`_`). */
  name: string | null;
  /** The declared type's name, without pointer or type parameters
   *  (`*Service` and `Service[T]` are both `Service`). */
  type: string;
}

/**
 * Read a method declaration's receiver.
 *
 * @param node - A Go function or method declaration.
 * @returns The receiver, or null for a plain function.
 */
export function goReceiver(node: ASTNode): GoReceiver | null {
  const list = getRawNode(node).childForFieldName('receiver');
  const declaration = list?.namedChildren.find((c) => c?.type === 'parameter_declaration');
  const type = declaration?.childForFieldName('type')?.text.match(/^[(*\s]*([A-Za-z_]\w*)/)?.[1];
  if (!type) return null;
  const name = declaration?.childForFieldName('name')?.text ?? null;
  return { name: name === '_' ? null : name, type };
}
