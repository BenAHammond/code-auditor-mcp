/**
 * Constructs that escape the type checker instead of satisfying it. Each is
 * read as the authority that defines it reads it:
 *
 * - `@typescript-eslint/no-explicit-any`: every written `any` type — an
 *   annotation, a generic argument, `...args: any[]`, `as any`, `<any>x`.
 * - A double cast `x as unknown as T` (or `as any as T`): the first cast
 *   erases the type so the second can claim any other; reported once, on the
 *   outer cast.
 * - `@typescript-eslint/no-non-null-assertion`: a postfix `x!`.
 * - golangci `forcetypeassert`: a Go `x.(T)` whose `ok` result is not taken
 *   (a failed assertion panics). `v, ok := x.(T)` and a type switch are not
 *   reported.
 */
import type { ASTNode } from '../languages/types.js';

/** One type escape in a file. */
export interface TypeEscape {
  line: number;
  column: number;
  /** The construct as written, e.g. `as any`, `as unknown as Order`, `!`. */
  construct: string;
  /** Why the construct escapes the type checker. */
  missing: string;
}

const ERASED = new Set(['any', 'unknown']);

/**
 * Every type escape in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The escapes, in source order.
 */
export function findTypeEscapes(root: ASTNode, source: string, language: string): TypeEscape[] {
  const out: TypeEscape[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const at = (n: ASTNode, construct: string, missing: string): void => {
    out.push({ line: n.location.start.line, column: n.location.start.column + 1, construct, missing });
  };
  /** Nodes already reported as part of an enclosing construct. */
  const claimed = new Set<ASTNode>();
  const isAny = (n: ASTNode | undefined): boolean => !!n && n.type === 'predefined_type' && text(n) === 'any';

  const visit = (node: ASTNode, parents: readonly ASTNode[]): void => {
    if (claimed.has(node)) {
      // An inner cast or `any` already reported by its enclosing construct.
    } else if (language === 'go') {
      if (node.type === 'type_assertion_expression' && !takesOk(parents)) {
        at(node, `.(${typeText(node)})`, 'it panics when the value has another type; take the second `ok` result instead');
      }
    } else if (node.type === 'as_expression') {
      const [inner, target] = [node.children?.[0], node.children?.[node.children.length - 1]];
      const innerTarget = inner?.type === 'as_expression' ? inner.children?.[inner.children.length - 1] : undefined;
      if (inner && innerTarget && target && ERASED.has(text(innerTarget))) {
        claimed.add(inner);
        if (isAny(innerTarget)) claimed.add(innerTarget);
        if (isAny(target)) claimed.add(target);
        at(node, `as ${text(innerTarget)} as ${text(target)}`, 'the first cast erases the type so the second can claim any type, unchecked');
      } else if (target && isAny(target)) {
        claimed.add(target);
        at(node, 'as any', 'it turns off type checking for the value');
      }
    } else if (node.type === 'type_assertion' && isAny(node.children?.find((c) => c.type === 'type_arguments')?.children?.find(isAny))) {
      for (const c of node.children ?? []) for (const g of c.children ?? []) if (isAny(g)) claimed.add(g);
      at(node, '<any>', 'it turns off type checking for the value');
    } else if (isAny(node)) {
      at(node, 'any', 'an explicit `any` turns off type checking wherever the value flows');
    } else if (node.type === 'non_null_expression') {
      at(node, '!', 'a non-null assertion claims the value is present without checking');
    }
    const next = [...parents, node];
    for (const child of node.children ?? []) visit(child, next);
  };
  visit(root, []);
  return out.sort((a, b) => a.line - b.line || a.column - b.column);

  function typeText(assertion: ASTNode): string {
    const kids = assertion.children ?? [];
    const type = kids[kids.length - 2] && text(kids[kids.length - 1]) === ')' ? kids[kids.length - 2] : kids[kids.length - 1];
    return type ? text(type) : '';
  }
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
