/**
 * A call's arguments, as every reader must see them: in order, without the
 * parentheses and commas, and without comments. A comment inside an argument
 * list is a child of the list like any argument, so a reader that only drops
 * punctuation takes `db.Exec(ctx, /* note *\/ query)`'s comment for its SQL.
 */

import type { ASTNode } from '../types.js';

/** Children of an argument list that are not arguments. */
const NOT_AN_ARGUMENT = new Set(['(', ')', ',', 'comment']);

/**
 * The arguments in an argument list node (TypeScript and Lua `arguments`, Go
 * `argument_list`).
 *
 * @param list The argument list, or nothing.
 * @returns Its arguments in order; empty for no list.
 */
export function listedArguments(list: ASTNode | null | undefined): ASTNode[] {
  return (list?.children ?? []).filter((c) => !NOT_AN_ARGUMENT.has(c.type));
}

/** The part of a tree-sitter node {@link rawListedArguments} reads. */
interface RawNode<N> {
  readonly type: string;
  readonly namedChildren: readonly (N | null)[];
}

/**
 * {@link listedArguments} for a raw tree-sitter argument list, whose named
 * children already leave the punctuation out.
 *
 * @param list The raw argument list, or nothing.
 * @returns Its arguments in order; empty for no list.
 */
export function rawListedArguments<N extends RawNode<N>>(list: N | null | undefined): N[] {
  return (list?.namedChildren ?? []).filter((c): c is N => c !== null && c.type !== 'comment');
}
