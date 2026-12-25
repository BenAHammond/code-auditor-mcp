/**
 * The TypeScript helpers the library entry point (src/index.ts) publishes for
 * analyzer authors. They read TypeScript syntax, so they live with the
 * TypeScript adapter rather than in the language-neutral analyzer utilities.
 */

import type { ASTNode } from '../types.js';
import { isExported, getNodeName as declarationName } from './tsDeclarations.js';
import { calculateComplexity as tsComplexity } from './complexitySyntax.js';

export { parseTypeScriptFile } from './astParser.js';
export {
  getLineAndColumn,
  getNodeText,
  getImports,
  findNodesByKind
} from './astUtils.js';

/**
 * Check if a node is exported.
 * @param node - The declaration node.
 * @returns True when the declaration is exported.
 */
export function isNodeExported(node: ASTNode): boolean {
  return isExported(node);
}

/**
 * Get the name of a node if it has one.
 * @param node - The declaration node.
 * @returns The declared name, or undefined.
 */
export function getNodeName(node: ASTNode): string | undefined {
  return declarationName(node) ?? undefined;
}

/**
 * Calculate the cyclomatic complexity of a function.
 * @param node - The function-like node.
 * @returns 1 plus its own decision points.
 */
export function calculateComplexity(node: ASTNode): number {
  return tsComplexity(node);
}
