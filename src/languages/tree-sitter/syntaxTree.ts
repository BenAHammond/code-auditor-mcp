/**
 * The syntax tree every reader walks: a plain JavaScript copy of a tree-sitter
 * parse, made once per parse.
 *
 * A web-tree-sitter node is a handle into WASM memory: every `children`,
 * `childForFieldName`, `parent` or `text` read crosses into the parser and
 * marshals fresh objects. With some twenty-five readers each walking every
 * file, those crossings were 41% of an audit's CPU time. Here one cursor pass
 * copies what the readers use — type, field name, flags, offsets, positions,
 * children — and text is sliced from the source, so after it no read touches
 * the parser and the parse can be freed.
 *
 * {@link SyntaxNode} is the node API the language layer depends on: exactly
 * the members it uses, so any parser (a future native core included) can
 * produce the tree.
 */

import type { Tree } from 'web-tree-sitter';

/** A row and column, 0-based, as tree-sitter reports them. */
export interface SyntaxPoint {
  readonly row: number;
  readonly column: number;
}

/** What a node is: its identity, grammar type, flags, span and text. */
export interface SyntaxSpan {
  /** Unique among the nodes of every tree built in this process. */
  readonly id: number;
  readonly type: string;
  readonly isNamed: boolean;
  readonly isMissing: boolean;
  readonly isError: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: SyntaxPoint;
  readonly endPosition: SyntaxPoint;
  readonly text: string;
}

/** How to move from a node: parent, children, fields, siblings, search. */
export interface SyntaxNavigation {
  readonly parent: SyntaxNode | null;
  readonly children: readonly SyntaxNode[];
  readonly namedChildren: readonly SyntaxNode[];
  readonly childCount: number;
  readonly namedChildCount: number;
  readonly firstChild: SyntaxNode | null;
  readonly firstNamedChild: SyntaxNode | null;
  readonly previousSibling: SyntaxNode | null;
  readonly previousNamedSibling: SyntaxNode | null;
  readonly tree: { readonly rootNode: SyntaxNode };
  child(index: number): SyntaxNode | null;
  namedChild(index: number): SyntaxNode | null;
  /** The first child in the field, as tree-sitter answers it. */
  childForFieldName(name: string): SyntaxNode | null;
  childrenForFieldName(name: string): SyntaxNode[];
  /** Every descendant (not the node itself) of one of the types, in document order. */
  descendantsOfType(types: string | readonly string[]): SyntaxNode[];
  /** The smallest descendant spanning [start, end), or the node itself. */
  descendantForIndex(start: number, end?: number): SyntaxNode;
  equals(other: SyntaxNode): boolean;
}

/** The node API the language layer reads. */
export interface SyntaxNode extends SyntaxSpan, SyntaxNavigation {}

/** What the nodes of one tree share: the parsed text, and the root once built. */
class TreeData {
  root: PlainNode | null = null;
  constructor(readonly source: string) {}
  get rootNode(): SyntaxNode {
    if (!this.root) throw new Error('syntax tree read before its root was built');
    return this.root;
  }
}

let nextId = 1;

const NO_CHILDREN: readonly PlainNode[] = Object.freeze([]) as readonly PlainNode[];
const FLAG_NAMED = 1;
const FLAG_MISSING = 2;

class PlainNode implements SyntaxNode {
  readonly id = nextId++;
  parent: PlainNode | null = null;
  children: readonly PlainNode[] = NO_CHILDREN;
  /** The field this node fills in its parent, if any. */
  field: string | null = null;
  /** Its position among its parent's children. */
  index = 0;
  flags: number;
  private named: readonly PlainNode[] | null = null;

  constructor(
    readonly type: string,
    flags: number,
    readonly startIndex: number,
    readonly endIndex: number,
    readonly startPosition: SyntaxPoint,
    readonly endPosition: SyntaxPoint,
    readonly tree: TreeData,
  ) {
    this.flags = flags;
  }

  get isNamed(): boolean { return (this.flags & FLAG_NAMED) !== 0; }
  get isMissing(): boolean { return (this.flags & FLAG_MISSING) !== 0; }
  get isError(): boolean { return this.type === 'ERROR'; }
  get text(): string { return this.tree.source.slice(this.startIndex, this.endIndex); }
  get childCount(): number { return this.children.length; }
  get namedChildren(): readonly PlainNode[] {
    if (this.named === null) this.named = this.children.length === 0 ? NO_CHILDREN : this.children.filter((c) => c.isNamed);
    return this.named;
  }
  get namedChildCount(): number { return this.namedChildren.length; }
  get firstChild(): PlainNode | null { return this.children[0] ?? null; }
  get firstNamedChild(): PlainNode | null { return this.namedChildren[0] ?? null; }
  get previousSibling(): PlainNode | null { return this.parent?.children[this.index - 1] ?? null; }
  get previousNamedSibling(): PlainNode | null {
    const siblings = this.parent?.children ?? NO_CHILDREN;
    for (let i = this.index - 1; i >= 0; i--) if (siblings[i].isNamed) return siblings[i];
    return null;
  }
  child(index: number): PlainNode | null { return this.children[index] ?? null; }
  namedChild(index: number): PlainNode | null { return this.namedChildren[index] ?? null; }
  childForFieldName(name: string): PlainNode | null {
    for (const c of this.children) if (c.field === name) return c;
    return null;
  }
  childrenForFieldName(name: string): PlainNode[] { return this.children.filter((c) => c.field === name); }
  descendantsOfType(types: string | readonly string[]): PlainNode[] {
    const wanted = typeof types === 'string' ? [types] : types;
    const out: PlainNode[] = [];
    const stack: PlainNode[] = [...this.children].reverse();
    while (stack.length > 0) {
      const n = stack.pop() as PlainNode;
      if (wanted.includes(n.type)) out.push(n);
      for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
    }
    return out;
  }
  descendantForIndex(start: number, end: number = start): PlainNode {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the descent starts at this node
    let node: PlainNode = this;
    for (;;) {
      // tree-sitter's rule: the first child that starts by `start`, reaches `end`
      // and ends after `start` (a zero-width node at `start` does not qualify).
      const next = node.children.find((c) => c.startIndex <= start && end <= c.endIndex && c.endIndex > start);
      if (!next) return node;
      node = next;
    }
  }
  equals(other: SyntaxNode): boolean { return other.id === this.id; }
}

/** Plain trees by parse, so every caller of one parse shares one copy. */
const plainTrees = new WeakMap<Tree, SyntaxNode>();

/**
 * The plain copy of a parse: built by one cursor pass the first time it is
 * asked for, then shared.
 *
 * @param tree - The tree-sitter parse.
 * @param source - The text that was parsed (node text is sliced from it).
 * @returns The plain tree's root.
 */
export function plainTree(tree: Tree, source: string): SyntaxNode {
  let root = plainTrees.get(tree);
  if (!root) {
    root = buildPlainTree(tree, source);
    plainTrees.set(tree, root);
  }
  return root;
}

function buildPlainTree(tree: Tree, source: string): SyntaxNode {
  const data = new TreeData(source);
  const cursor = tree.walk();
  const make = (): PlainNode => new PlainNode(
    cursor.nodeType,
    (cursor.nodeIsNamed ? FLAG_NAMED : 0) | (cursor.nodeIsMissing ? FLAG_MISSING : 0),
    cursor.startIndex,
    cursor.endIndex,
    cursor.startPosition,
    cursor.endPosition,
    data,
  );
  const root = make();
  data.root = root;
  // Pre-order over the cursor; a node's children are attached when the cursor leaves them.
  const path: PlainNode[] = [root];
  const kids: PlainNode[][] = [[]];
  try {
    for (;;) {
      if (cursor.gotoFirstChild()) {
        const n = make();
        n.field = cursor.currentFieldName;
        path.push(n);
        kids.push([]);
        continue;
      }
      // A leaf: close nodes until one has a next sibling.
      for (;;) {
        const done = path.pop() as PlainNode;
        const doneKids = kids.pop() as PlainNode[];
        finish(done, doneKids);
        if (path.length === 0) return root;
        const parentKids = kids[kids.length - 1];
        done.index = parentKids.length;
        done.parent = path[path.length - 1];
        parentKids.push(done);
        if (cursor.gotoNextSibling()) {
          const n = make();
          n.field = cursor.currentFieldName;
          path.push(n);
          kids.push([]);
          break;
        }
        cursor.gotoParent();
      }
    }
  } finally {
    cursor.delete();
  }
}

/** Attach a node's children. */
function finish(node: PlainNode, children: PlainNode[]): void {
  if (children.length > 0) node.children = children;
}
