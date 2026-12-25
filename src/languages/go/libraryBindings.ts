/** Go library bindings: every imported package's name. */
import type { AST, LanguageAdapter } from '../types.js';

/**
 * The names a Go file binds to imported packages.
 *
 * @param _file - Unused: a Go import names its package directly.
 * @param ast - The file's parse.
 * @param adapter - The file's adapter.
 * @returns Every imported package name.
 */
export function goLibraryBindings(_file: string, ast: AST, adapter: LanguageAdapter): ReadonlySet<string> {
  return new Set(adapter.extractImports(ast).flatMap((imp) => imp.specifiers.map((s) => s.name)));
}
