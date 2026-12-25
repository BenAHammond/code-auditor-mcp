/**
 * One pre-order listing per tree, kept as long as the tree is: every node with
 * its parent's position and the end of its subtree, and each type's positions.
 * A subtree is then a contiguous range of the listing. Every AST walk
 * (`walkASTNodesWithState` and the walkers built on it) runs as a loop over
 * that range, with no stack, and `findNodes` looks a type up instead of walking.
 * About 25 producers walk each file's tree, so building the listing once per
 * tree replaces the per-walk traversal work with one traversal.
 *
 * A tree never changes once converted (children and parents are set only while
 * it is built), so the listing stays valid for the tree's life.
 */
import { matchesNodePattern } from './nodePattern.js';
import type { ASTNode, NodePattern } from './types.js';

interface TreeIndex {
  /** Every node, parents before children, children in document order. */
  readonly nodes: readonly ASTNode[];
  /** Each node's position in `nodes`. */
  readonly position: ReadonlyMap<ASTNode, number>;
  /** The position of each node's parent; -1 for the root. */
  readonly parentAt: Int32Array;
  /** One past the last position of each node's subtree. */
  readonly endAt: Int32Array;
  /** Each type's positions in `nodes`, ascending. */
  readonly byType: ReadonlyMap<string, readonly number[]>;
}

const INDEX = new WeakMap<ASTNode, TreeIndex>();

/** The listing of the tree whose root is `root`, in the order a stack walk visits it. */
function buildIndex(root: ASTNode): TreeIndex {
  const nodes: ASTNode[] = [];
  const parents: number[] = [];
  const position = new Map<ASTNode, number>();
  const byType = new Map<string, number[]>();
  const stack: ASTNode[] = [root];
  const stackParents: number[] = [-1];
  while (stack.length > 0) {
    const node = stack.pop() as ASTNode;
    const parent = stackParents.pop() as number;
    const at = nodes.length;
    nodes.push(node);
    parents.push(parent);
    position.set(node, at);
    const positions = byType.get(node.type);
    if (positions) positions.push(at);
    else byType.set(node.type, [at]);
    const kids = node.children;
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      if (child === null || child === undefined) continue;
      stack.push(child);
      stackParents.push(at);
    }
  }
  const parentAt = Int32Array.from(parents);
  const endAt = new Int32Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) endAt[i] = i + 1;
  // Children follow their parent in pre-order, so a reverse pass carries each
  // subtree's end up to its parent.
  for (let i = nodes.length - 1; i > 0; i--) {
    const p = parentAt[i];
    if (endAt[i] > endAt[p]) endAt[p] = endAt[i];
  }
  return { nodes, position, parentAt, endAt, byType };
}

/** The tree's listing; built once per root. */
function indexOf(root: ASTNode): TreeIndex {
  let index = INDEX.get(root);
  if (!index) {
    index = buildIndex(root);
    INDEX.set(root, index);
  }
  return index;
}

/** The listing that holds `node`, and its position there; null for a node its parent does not list. */
function locate(node: ASTNode): { index: TreeIndex; at: number } | null {
  let root = node;
  while (root.parent) root = root.parent;
  const index = indexOf(root);
  const at = index.position.get(node);
  return at === undefined ? null : { index, at };
}

/** The first of `positions` (ascending) that is at least `value`. */
function lowerBound(positions: readonly number[], value: number): number {
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The positions in [start, end) of nodes of any of `type`'s types, ascending. */
function candidatePositions(index: TreeIndex, type: string | readonly string[], start: number, end: number): number[] {
  const out: number[] = [];
  const types = Array.isArray(type) ? [...new Set(type)] : [type];
  for (const t of types) {
    const positions = index.byType.get(t);
    if (!positions) continue;
    for (let k = lowerBound(positions, start); k < positions.length && positions[k] < end; k++) out.push(positions[k]);
  }
  // A node has one type, so distinct types' lists never overlap.
  if (types.length > 1) out.sort((a, b) => a - b);
  return out;
}

/**
 * Every node under `root` (itself included) that matches `pattern`, in the
 * order a depth-first walk meets them: the same answer as walking the subtree
 * and testing each node, read from the tree's listing.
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
  const out: ASTNode[] = [];
  const found = locate(root);
  if (!found) {
    walkByStack(root, true, (node) => {
      if (matchesNodePattern(node, pattern, nameOf)) out.push(node);
      return true;
    });
    return out;
  }
  const { index, at } = found;
  const end = index.endAt[at];
  const { type } = pattern;
  if (type === undefined || (Array.isArray(type) && type.length !== 1)) {
    const positions = type === undefined ? null : candidatePositions(index, type, at, end);
    if (positions === null) {
      for (let p = at; p < end; p++) if (matchesNodePattern(index.nodes[p], pattern, nameOf)) out.push(index.nodes[p]);
    } else {
      for (const p of positions) if (matchesNodePattern(index.nodes[p], pattern, nameOf)) out.push(index.nodes[p]);
    }
    return out;
  }
  const positions = index.byType.get(Array.isArray(type) ? type[0] : type);
  if (!positions) return out;
  for (let k = at === 0 ? 0 : lowerBound(positions, at); k < positions.length && positions[k] < end; k++) {
    const node = index.nodes[positions[k]];
    if (matchesNodePattern(node, pattern, nameOf)) out.push(node);
  }
  return out;
}

/**
 * Visit `root` and every node under it, parents before children, children in
 * document order; the visitor gets its parent's value and returns its
 * children's, or `false` to skip them. Runs over the tree's listing: a skipped
 * subtree is one jump, and a node's value is read from its parent's slot.
 *
 * @param root - The node to start from.
 * @param initial - The value `root` is visited with.
 * @param visitor - Called once per node with the value its parent passed down.
 */
export function walkListed<S>(root: ASTNode, initial: S, visitor: (node: ASTNode, state: S) => S | false): void {
  const found = locate(root);
  if (!found) {
    walkByStack(root, initial, visitor);
    return;
  }
  const { index, at } = found;
  const { nodes, parentAt, endAt } = index;
  const end = endAt[at];
  const first = visitor(nodes[at], initial);
  if (first === false || end === at + 1) return;
  const states: S[] = new Array(end - at);
  states[0] = first;
  let i = at + 1;
  while (i < end) {
    const next = visitor(nodes[i], states[parentAt[i] - at]);
    if (next === false) {
      i = endAt[i];
      continue;
    }
    states[i - at] = next;
    i++;
  }
}

/** The stack walk, for a node the listing does not hold. */
function walkByStack<S>(root: ASTNode, initial: S, visitor: (node: ASTNode, state: S) => S | false): void {
  const nodes: ASTNode[] = [root];
  const states: S[] = [initial];
  while (nodes.length > 0) {
    const node = nodes.pop() as ASTNode;
    const next = visitor(node, states.pop() as S);
    if (next === false) continue;
    const kids = node.children;
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      if (child === null || child === undefined) continue;
      nodes.push(child);
      states.push(next);
    }
  }
}
