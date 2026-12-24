/**
 * Cyclomatic complexity over a tree-sitter subtree: 1, plus 1 per decision
 * point. One walk, read by the code index (`adapterBridge`'s
 * `calculateComplexity`) and by adapters' `getComplexity` (the path
 * `solid/method-complexity` reads), so both agree on every function. What
 * counts as a decision point is the language's own table.
 */
import type { Node as TreeSitterNode } from 'web-tree-sitter';

/**
 * What one grammar counts as a decision point, read by the generic walk. Each
 * language supplies its own table (typescript/complexitySyntax.ts,
 * go/complexitySyntax.ts).
 *
 * Decisions are deliberately distinct from the "is this a loop/conditional"
 * predicates: a switch statement is a conditional shape, but its decision
 * points are its cases, so counting both double-counts the switch.
 */
export interface ComplexityGrammar {
  /** Node types that add one decision point each. */
  readonly decisions: ReadonlySet<string>;
  /** Operator token types that add one each (`&&`, `||`). */
  readonly operators: ReadonlySet<string>;
  /** The body node type a function's walk starts from, when the grammar has one. */
  readonly body?: string;
  /**
   * Node types that start a function of their own, which the walk does not
   * enter. A language whose metric charges a nested function to the one
   * around it (gocyclo) gives none.
   */
  readonly isBoundary?: (type: string) => boolean;
}

/**
 * The cyclomatic complexity of a function-like subtree under `grammar`.
 *
 * @param raw - The function's tree-sitter node.
 * @param grammar - The language's decision points, body and function boundary.
 * @returns 1 plus its decision points.
 */
export function cyclomaticComplexity(raw: TreeSitterNode, grammar: ComplexityGrammar): number {
  let complexity = 1;
  const start = (grammar.body ? raw.namedChildren.find((c) => c.type === grammar.body) : undefined) ?? raw;
  const stack: TreeSitterNode[] = [start];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node !== start && node !== raw && grammar.isBoundary?.(node.type)) continue;
    if (grammar.decisions.has(node.type) || grammar.operators.has(node.type)) complexity++;
    for (const child of node.children) stack.push(child);
  }
  return complexity;
}
