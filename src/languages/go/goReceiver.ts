/**
 * A Go method's receiver: the variable its body selects through and the type
 * the method is declared on.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

export type { GoReceiver } from '../../facts/functionIndex.js';
import type { GoReceiver } from '../../facts/functionIndex.js';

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
