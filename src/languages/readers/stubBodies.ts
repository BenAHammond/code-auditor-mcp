/**
 * Placeholders that ship as if they were done. Each is read as the tool that
 * writes it, or the authority that names it, reads it:
 *
 * - A stub body: a function or method whose body is one statement, a throw of
 *   `new Error(...)` or a Go `panic(...)` with a "not implemented" /
 *   "unimplemented" / "TODO" message. That is what the TypeScript language
 *   service's "Implement interface" fix (`throw new Error("Method not
 *   implemented.")`) and gopls's stub generator (`panic("unimplemented")`)
 *   write. A method of an `abstract class` is a hook for subclasses to
 *   override and is not a stub.
 * - An empty catch: ESLint `no-empty` (`allowEmptyCatch: false`, its default),
 *   limited to catch clauses. A comment in the block is its stated reason, so
 *   a block holding only a comment is not empty.
 * - An always-true check: a function or method named equals / Equal /
 *   asymmetricMatch / verify / validate / check / isValid (either first-letter
 *   case, so Go's exported `Validate` counts) whose whole body is `return true`.
 *   go-cmp trusts a type's `Equal` method and Jest's `equals()` trusts
 *   `asymmetricMatch`, so such a body makes every comparison or validation
 *   pass. No linter names it: SonarJS S3516 skips single-return functions.
 *   Anchored on the `return`, so an edit that only empties the body is judged.
 */
import { walkASTNodesWithState } from '../astWalk.js';
import type { ASTNode } from '../types.js';
import { GO_STUB_SYNTAX } from '../go/stubSyntax.js';
import { TS_STUB_SYNTAX } from '../typescript/stubSyntax.js';

/** What kind of placeholder a construct is. */
export type StubKind = 'stub-body' | 'empty-catch' | 'always-true';

/** One placeholder in a file. */
export interface StubBody {
  line: number;
  column: number;
  kind: StubKind;
  /** The function's name for a stub body; `catch` for an empty catch. */
  construct: string;
}

const STUB_MESSAGE = /not[\s_-]*implemented|unimplemented|^\W*todo\b/i;
const BRACES = new Set(['{', '}']);

/** A node's children other than braces, comments and semicolons. */
const namedChildren = (n: ASTNode): ASTNode[] => (n.children ?? []).filter((c) => !BRACES.has(c.type) && c.type !== 'comment' && c.type !== ';');

/** What the placeholder walk asks of a language's syntax. */
export interface StubSyntax {
  /** Whether a node is a function or method with a body. */
  isFunction(n: ASTNode): boolean;
  /** The node holding a body block's statements (the block itself, or the list inside it). */
  statementsOf(block: ASTNode): ASTNode;
  /** The expression a stub statement fails with (`panic(…)`, `throw new Error(…)`), or null. */
  failure(statement: ASTNode, text: (n: ASTNode) => string): ASTNode | null;
  /** Whether a node is a catch clause with an empty block. */
  isEmptyCatch(n: ASTNode): boolean;
  /** A function's body block, or undefined (an expression-bodied arrow). */
  bodyOf(fn: ASTNode): ASTNode | undefined;
  /** Whether a function is an abstract class's member, which a stub body is allowed to be. */
  isAbstractMember(fn: ASTNode, parents: readonly ASTNode[]): boolean;
  /** The name node a function carries itself, or undefined. */
  ownName(fn: ASTNode): ASTNode | undefined;
  /** The name node a function is bound to by its parent (`const refund = () => …`), or undefined. */
  binderName(parent: ASTNode | undefined): ASTNode | undefined;
  /** Whether a node is a string literal (its text minus the delimiters is the message). */
  isString(n: ASTNode): boolean;
  /** The values a `return` statement returns, flattened (Go's result list); null for any other statement. */
  returnedValues(statement: ASTNode, named: (n: ASTNode) => ASTNode[]): ASTNode[] | null;
}

/** Each language's syntax; a language with none of its own is read as TypeScript. */
const SYNTAX: Readonly<Record<string, StubSyntax>> = { go: GO_STUB_SYNTAX };
const CHECK_NAMES = new Set(['equals', 'equal', 'asymmetricMatch', 'verify', 'validate', 'check', 'isValid']);

/** Whether a function name is a check's: `Validate` and `validate` alike. */
const isCheckName = (name: string): boolean => CHECK_NAMES.has(name.charAt(0).toLowerCase() + name.slice(1));

/**
 * Every placeholder in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The placeholders, in source order.
 */
export function findStubBodies(root: ASTNode, source: string, language: string): StubBody[] {
  const out: StubBody[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const syntax = SYNTAX[language] ?? TS_STUB_SYNTAX;
  const named = namedChildren;

  /** The only statement of a block; null when it holds any other or none. */
  const soleStatement = (block: ASTNode | undefined): ASTNode | null => {
    if (!block) return null;
    const statements = named(syntax.statementsOf(block));
    return statements.length === 1 ? statements[0] : null;
  };

  /** Whether a statement throws or panics with a not-implemented message. */
  const isStubStatement = (statement: ASTNode): boolean => {
    const firstString = (n: ASTNode): string | null => {
      if (syntax.isString(n)) return text(n).slice(1, -1);
      for (const c of n.children ?? []) {
        const s = firstString(c);
        if (s !== null) return s;
      }
      return null;
    };
    const failure = syntax.failure(statement, text);
    const message = failure && firstString(failure);
    return !!message && STUB_MESSAGE.test(message);
  };

  const nameOf = (fn: ASTNode, parent: ASTNode | undefined): string => {
    const own = syntax.ownName(fn);
    if (own) return text(own);
    // `const refund = () => …` takes its binding's name.
    const binder = syntax.binderName(parent);
    return binder ? text(binder) : '(anonymous)';
  };

  /** A node's ancestors as a linked chain, nearest first: copying an array per level is quadratic in depth. */
  type Ancestry = { node: ASTNode; up: Ancestry } | null;
  const listOf = (chain: Ancestry): ASTNode[] => {
    const out: ASTNode[] = [];
    for (let link = chain; link; link = link.up) out.push(link.node);
    return out.reverse();
  };
  walkASTNodesWithState<{ chain: Ancestry }>(root, { chain: null }, (node, { chain }) => {
    if (syntax.isFunction(node)) {
      const parents = listOf(chain);
      const statement = soleStatement(syntax.bodyOf(node));
      const abstract = syntax.isAbstractMember(node, parents);
      if (statement && isStubStatement(statement) && !abstract) {
        out.push({ line: node.location.start.line, column: node.location.start.column + 1, kind: 'stub-body', construct: nameOf(node, parents[parents.length - 1]) });
      }
      const name = nameOf(node, parents[parents.length - 1]);
      const only = statement ? syntax.returnedValues(statement, named) : null;
      if (statement && only && isCheckName(name) && !abstract) {
        if (only.length === 1 && text(only[0]) === 'true') {
          out.push({ line: statement.location.start.line, column: statement.location.start.column + 1, kind: 'always-true', construct: name });
        }
      }
    } else if (syntax.isEmptyCatch(node)) {
      out.push({ line: node.location.start.line, column: node.location.start.column + 1, kind: 'empty-catch', construct: 'catch' });
    }
    return { chain: { node, up: chain } };
  });
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
