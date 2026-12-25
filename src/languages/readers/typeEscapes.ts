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
import type { ASTNode, LanguageAdapter } from '../types.js';
import { vocabularyOf } from '../vocabulary.js';

/** One type escape in a file. */
export interface TypeEscape {
  line: number;
  column: number;
  /** The construct as written, e.g. `as any`, `as unknown as Order`, `!`. */
  construct: string;
  /** Why the construct escapes the type checker. */
  missing: string;
}


/**
 * Every type escape in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param adapter - The file's language adapter.
 * @returns The escapes, in source order.
 */
export function findTypeEscapes(root: ASTNode, source: string, adapter: LanguageAdapter): TypeEscape[] {
  return vocabularyOf(adapter, 'typeEscapes')(root, source).sort((a, b) => a.line - b.line || a.column - b.column);
}
