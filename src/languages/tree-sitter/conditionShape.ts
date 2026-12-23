/**
 * How a condition is built, for grammars whose boolean literals, `!`,
 * logical operators and parentheses share tree-sitter's C-family node names
 * (TypeScript / JavaScript and Go). A language with different names supplies
 * its own reader of the same shape.
 */
import type { ASTNode } from '../types.js';
import type { ConditionShape, TextOf } from '../readers/shortCircuits.js';

/** The operator text that negates its single operand. */
const NOT = '!';

/**
 * The shape of one condition node, or undefined when it is none of a boolean
 * literal, a grouping, a negation or a binary operation.
 *
 * @param n - The node to read.
 * @param text - Reads a node's source text.
 * @returns The condition's shape, or undefined.
 */
export function cFamilyCondition(n: ASTNode, text: TextOf): ConditionShape | undefined {
  const kids = n.children ?? [];
  switch (n.type) {
    case 'true': return { kind: 'boolean', value: true };
    case 'false': return { kind: 'boolean', value: false };
    case 'parenthesized_expression': {
      const inner = kids.find((c) => c.type !== '(' && c.type !== ')');
      return inner ? { kind: 'grouped', inner } : undefined;
    }
    case 'unary_expression':
      return kids[0] && kids[1] && text(kids[0]) === NOT ? { kind: 'not', operand: kids[1] } : undefined;
    case 'binary_expression':
      return kids[1] ? { kind: 'binary', op: text(kids[1]), left: kids[0], right: kids[2] } : undefined;
    default: return undefined;
  }
}
