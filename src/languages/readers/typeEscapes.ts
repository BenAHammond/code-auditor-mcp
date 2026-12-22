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
import type { ASTNode } from '../types.js';
import { goTypeEscapes } from '../go/typeEscapes.js';
import { tsTypeEscapes } from '../typescript/typeEscapes.js';

/** One type escape in a file. */
export interface TypeEscape {
  line: number;
  column: number;
  /** The construct as written, e.g. `as any`, `as unknown as Order`, `!`. */
  construct: string;
  /** Why the construct escapes the type checker. */
  missing: string;
}

/** Each language's reader; a language with none of its own is read as TypeScript (it matches nothing). */
const READERS: Readonly<Record<string, (root: ASTNode, source: string) => TypeEscape[]>> = {
  go: goTypeEscapes,
};

/**
 * Every type escape in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The escapes, in source order.
 */
export function findTypeEscapes(root: ASTNode, source: string, language: string): TypeEscape[] {
  return (READERS[language] ?? tsTypeEscapes)(root, source).sort((a, b) => a.line - b.line || a.column - b.column);
}
