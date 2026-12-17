/**
 * Cyclomatic complexity over a tree-sitter subtree: 1, plus 1 per decision
 * point. One implementation, read by the code index (`adapterBridge`'s
 * `calculateComplexity`) and by adapters' `getComplexity` (the path
 * `solid/method-complexity` reads), so both agree on every function.
 *
 * For Go it is gocyclo's rule (fzipp/gocyclo complexity.go `Visit`): each
 * `if`, `for`/`range`, case clause with a list, select comm clause with a
 * communication, and `&&`/`||`. A switch or select statement adds nothing
 * itself, and a `default` clause (tree-sitter's separate `default_case`) is
 * not a decision point. A nested function literal counts toward its enclosing
 * function, as gocyclo's walk of the whole declaration does.
 */
import type { Node as TreeSitterNode } from 'web-tree-sitter';

/**
 * Node types that contribute one decision point each. Deliberately distinct
 * from the "is this a loop/conditional" predicates: a `switch_statement` is a
 * conditional shape, but its decision points are its cases — counting both
 * double-counts the switch.
 */
const COMPLEXITY_TYPES = new Set([
  'if_statement',
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
  'switch_case',
  'ternary_expression',
  'catch_clause',
  // Go's case clauses (expression, type and select switches); `default_case`
  // is a separate node type and is not here.
  'expression_case',
  'type_case',
  'communication_case',
]);

/**
 * The cyclomatic complexity of a function-like subtree.
 *
 * @param raw - The function's tree-sitter node.
 * @returns 1 plus its decision points (a TypeScript function from its body).
 */
export function cyclomaticComplexity(raw: TreeSitterNode): number {
  let complexity = 1;
  const stack: TreeSitterNode[] = [raw.namedChildren.find((c) => c.type === 'statement_block') ?? raw];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (COMPLEXITY_TYPES.has(node.type) || node.type === '&&' || node.type === '||') complexity++;
    for (const child of node.children) stack.push(child);
  }
  return complexity;
}
