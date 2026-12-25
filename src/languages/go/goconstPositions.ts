/**
 * The positions where goconst (as golangci-lint runs it, `exclude-types:
 * [call]` by default) counts a string literal toward a repeated-string finding.
 * goconst's visitor (visitor.go) records a literal only when it is the whole
 * expression in one of these positions:
 *
 * - the right side of an assignment (`x = "a"`, `x := "a"`);
 * - an operand of `==` or `!=`;
 * - a `case` item;
 * - a `return` result;
 * - an element, key or value of a composite literal.
 *
 * A call argument (`errors.New("…")`, `http.Error(w, "…", code)`), an operand
 * of `+`, a `var` initializer and a struct tag are not counted.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

/** Parent types of a `case` item / return result / assignment right side. */
const LIST_OWNERS = new Set(['expression_case', 'return_statement', 'assignment_statement', 'short_var_declaration']);

/**
 * Whether goconst counts the literal at its position. Climbs the converted
 * tree's own parent links: tree-sitter's `parent` re-walks from the root on
 * every call, which made this quadratic in file size.
 *
 * @param literal - A Go string literal node.
 * @returns True when goconst counts a literal at this position.
 */
export function goconstCountsLiteral(literal: ASTNode): boolean {
  const parent = literal.parent;
  if (!parent) return false;
  switch (parent.type) {
    case 'literal_element':
      return true;
    case 'binary_expression': {
      const op = getRawNode(parent).childForFieldName('operator')?.type;
      return op === '==' || op === '!=';
    }
    case 'expression_list': {
      const owner = parent.parent;
      if (!owner || !LIST_OWNERS.has(owner.type)) return false;
      // An assignment counts only its right side; a case only its values.
      if (owner.type === 'assignment_statement' || owner.type === 'short_var_declaration') {
        return getRawNode(owner).childForFieldName('right')?.startIndex === parent.range[0];
      }
      return true;
    }
    default:
      return false;
  }
}
