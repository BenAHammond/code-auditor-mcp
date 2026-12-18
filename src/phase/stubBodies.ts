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
import type { ASTNode } from '../languages/types.js';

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
const TS_FUNCTIONS = new Set(['function_declaration', 'method_definition', 'function_expression', 'arrow_function', 'generator_function_declaration']);
const GO_FUNCTIONS = new Set(['function_declaration', 'method_declaration', 'func_literal']);
const BRACES = new Set(['{', '}']);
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
  const go = language === 'go';
  const named = (n: ASTNode): ASTNode[] => (n.children ?? []).filter((c) => !BRACES.has(c.type) && c.type !== 'comment' && c.type !== ';');

  /** The only statement of a block; null when it holds any other or none. */
  const soleStatement = (block: ASTNode | undefined): ASTNode | null => {
    if (!block) return null;
    const inner = go && block.children?.length === 1 && block.children[0].type === 'statement_list' ? block.children[0] : block;
    const statements = named(inner);
    return statements.length === 1 ? statements[0] : null;
  };

  /** Whether a statement throws or panics with a not-implemented message. */
  const isStubStatement = (statement: ASTNode): boolean => {
    const firstString = (n: ASTNode): string | null => {
      if (['string', 'template_string', 'interpreted_string_literal', 'raw_string_literal'].includes(n.type)) return text(n).slice(1, -1);
      for (const c of n.children ?? []) {
        const s = firstString(c);
        if (s !== null) return s;
      }
      return null;
    };
    if (go) {
      const call = statement.type === 'expression_statement' ? statement.children?.[0] : undefined;
      if (call?.type !== 'call_expression' || text(call.children?.[0] ?? call) !== 'panic') return false;
      const message = firstString(call);
      return message !== null && STUB_MESSAGE.test(message);
    }
    if (statement.type !== 'throw_statement') return false;
    const thrown = named(statement).find((c) => c.type !== 'throw');
    if (thrown?.type !== 'new_expression') return false;
    const message = firstString(thrown);
    return message !== null && STUB_MESSAGE.test(message);
  };

  const nameOf = (fn: ASTNode, parent: ASTNode | undefined): string => {
    const own = fn.children?.find((c) => ['identifier', 'property_identifier', 'field_identifier', 'private_property_identifier'].includes(c.type));
    if (own) return text(own);
    // `const refund = () => …` takes its binding's name.
    const binder = parent?.type === 'variable_declarator' || parent?.type === 'pair' ? parent.children?.[0] : undefined;
    return binder ? text(binder) : '(anonymous)';
  };

  const visit = (node: ASTNode, parents: readonly ASTNode[]): void => {
    const functions = go ? GO_FUNCTIONS : TS_FUNCTIONS;
    if (functions.has(node.type)) {
      const body = node.children?.find((c) => c.type === 'statement_block' || c.type === 'block');
      const statement = soleStatement(body);
      const inAbstractClass = parents.some((p) => p.type === 'abstract_class_declaration');
      if (statement && isStubStatement(statement) && !(node.type === 'method_definition' && inAbstractClass)) {
        out.push({ line: node.location.start.line, column: node.location.start.column + 1, kind: 'stub-body', construct: nameOf(node, parents[parents.length - 1]) });
      }
      const name = nameOf(node, parents[parents.length - 1]);
      if (statement?.type === 'return_statement' && isCheckName(name) && !(node.type === 'method_definition' && inAbstractClass)) {
        const value = named(statement).filter((c) => c.type !== 'return');
        const only = value.length === 1 && value[0].type === 'expression_list' ? named(value[0]) : value;
        if (only.length === 1 && text(only[0]) === 'true') {
          out.push({ line: statement.location.start.line, column: statement.location.start.column + 1, kind: 'always-true', construct: name });
        }
      }
    } else if (!go && node.type === 'catch_clause') {
      const block = node.children?.find((c) => c.type === 'statement_block');
      if (block && (block.children ?? []).every((c) => BRACES.has(c.type))) {
        out.push({ line: node.location.start.line, column: node.location.start.column + 1, kind: 'empty-catch', construct: 'catch' });
      }
    }
    const next = [...parents, node];
    for (const child of node.children ?? []) visit(child, next);
  };
  visit(root, []);
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
