/**
 * TypeScript / JavaScript type escapes: `@typescript-eslint/no-explicit-any`
 * (every written `any`), a double cast `x as unknown as T` (reported once, on
 * the outer cast), and `@typescript-eslint/no-non-null-assertion` (`x!`).
 */
import type { ASTNode } from '../types.js';
import type { TypeEscape } from '../readers/typeEscapes.js';

const ERASED = new Set(['any', 'unknown']);

/**
 * Every TypeScript / JavaScript type escape in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The escapes, in walk order.
 */
export function tsTypeEscapes(root: ASTNode, source: string): TypeEscape[] {
  const out: TypeEscape[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const at = (n: ASTNode, construct: string, missing: string): void => {
    out.push({ line: n.location.start.line, column: n.location.start.column + 1, construct, missing });
  };
  /** Nodes already reported as part of an enclosing construct. */
  const claimed = new Set<ASTNode>();
  const isAny = (n: ASTNode | undefined): boolean => !!n && n.type === 'predefined_type' && text(n) === 'any';

  const visit = (node: ASTNode): void => {
    if (claimed.has(node)) {
      // An inner cast or `any` already reported by its enclosing construct.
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
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return out;
}
