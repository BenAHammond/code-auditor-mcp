/**
 * One pre-order listing per tree, bucketed by node type, so `findNodes` looks a
 * type up instead of walking the whole tree on every call (about 25 readers ask
 * each file's tree for its nodes of a few types). Built on first use for a
 * tree's root and kept as long as the tree is.
 */
import { walkASTNodes } from './astWalk.js';
import { matchesNodePattern } from './nodePattern.js';
import type { ASTNode, NodePattern } from './types.js';

interface TreeIndex {
  /** Every node, parents before children, children in document order. */
  readonly nodes: readonly ASTNode[];
  /** Each type's positions in `nodes`, ascending. */
  readonly byType: ReadonlyMap<string, readonly number[]>;
}

const INDEX = new WeakMap<ASTNode, TreeIndex>();

/** The tree's index; built once per root. */
function indexOf(root: ASTNode): TreeIndex {
  let index = INDEX.get(root);
  if (!index) {
    const nodes: ASTNode[] = [];
    const byType = new Map<string, number[]>();
    walkASTNodes(root, (node) => {
      const positions = byType.get(node.type);
      if (positions) positions.push(nodes.length);
      else byType.set(node.type, [nodes.length]);
      nodes.push(node);
    });
    index = { nodes, byType };
    INDEX.set(root, index);
  }
  return index;
}

/** The candidates a pattern's type clause admits, in document (pre-order) order. */
function candidates(index: TreeIndex, type: NodePattern['type']): readonly ASTNode[] {
  if (type === undefined) return index.nodes;
  const types = Array.isArray(type) ? type : [type];
  const lists = types.map((t) => index.byType.get(t)).filter((l): l is readonly number[] => l !== undefined);
  if (lists.length === 0) return [];
  const positions = lists.length === 1 ? lists[0] : [...new Set(lists.flat())].sort((a, b) => a - b);
  return positions.map((p) => index.nodes[p]);
}

/**
 * Every node under `root` (itself included) that matches `pattern`, in the
 * order a depth-first walk meets them: the same answer as walking the tree and
 * testing each node. A whole tree (a root with no parent) is answered from its
 * index; a subtree is walked, so no index is kept per subtree.
 *
 * @param root - The tree, or subtree, to search.
 * @param pattern - The pattern to match.
 * @param nameOf - The adapter's name for a node, or null when it has none.
 * @returns The matching nodes.
 */
export function findMatchingNodes(
  root: ASTNode,
  pattern: NodePattern,
  nameOf: (node: ASTNode) => string | null,
): ASTNode[] {
  if (root.parent) {
    const out: ASTNode[] = [];
    walkASTNodes(root, (node) => { if (matchesNodePattern(node, pattern, nameOf)) out.push(node); });
    return out;
  }
  return candidates(indexOf(root), pattern.type).filter((node) => matchesNodePattern(node, pattern, nameOf));
}
