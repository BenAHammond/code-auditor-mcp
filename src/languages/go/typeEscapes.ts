/**
 * Go type escapes: golangci `forcetypeassert`, an `x.(T)` whose `ok` result is
 * not taken (a failed assertion panics). `v, ok := x.(T)` and a type switch
 * are not reported.
 */
import { walkASTNodesWithState } from '../astWalk.js';
import type { ASTNode } from '../types.js';
import type { TypeEscape } from '../readers/typeEscapes.js';

/**
 * Every Go type escape in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The escapes, in walk order.
 */
export function goTypeEscapes(root: ASTNode, source: string): TypeEscape[] {
  const out: TypeEscape[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const typeText = (assertion: ASTNode): string => {
    const kids = assertion.children ?? [];
    const type = kids[kids.length - 2] && text(kids[kids.length - 1]) === ')' ? kids[kids.length - 2] : kids[kids.length - 1];
    return type ? text(type) : '';
  };
  // takesOk reads only the parent and grandparent, so those two are carried
  // down, iteratively: a deep tree must not overflow the stack, and copying the
  // whole parent list per level is quadratic in depth.
  type Up = { parent: ASTNode | null; grandparent: ASTNode | null };
  walkASTNodesWithState<Up>(root, { parent: null, grandparent: null }, (node, { parent, grandparent }) => {
    const parents = [grandparent, parent].filter((p): p is ASTNode => p !== null);
    if (node.type === 'type_assertion_expression' && !takesOk(parents)) {
      out.push({
        line: node.location.start.line,
        column: node.location.start.column + 1,
        construct: `.(${typeText(node)})`,
        missing: 'it panics when the value has another type; take the second `ok` result instead',
      });
    }
    return { parent: node, grandparent: parent };
  });
  return out;
}

/**
 * Whether a Go assertion's second (`ok`) result is taken: it is the only value
 * on the right of an assignment or declaration with two names on the left.
 */
function takesOk(parents: readonly ASTNode[]): boolean {
  const list = parents[parents.length - 1];
  const holder = parents[parents.length - 2];
  if (!list || !holder || list.type !== 'expression_list') return false;
  if (!['short_var_declaration', 'assignment_statement', 'var_spec'].includes(holder.type)) return false;
  const lists = (holder.children ?? []).filter((c) => c.type === 'expression_list');
  const names = holder.type === 'var_spec'
    ? (holder.children ?? []).filter((c) => c.type === 'identifier')
    : (lists[0]?.children ?? []).filter((c) => c.type !== ',');
  const right = lists[lists.length - 1];
  return names.length === 2 && right === list && (list.children ?? []).filter((c) => c.type !== ',').length === 1;
}
