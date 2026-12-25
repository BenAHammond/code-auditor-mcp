/**
 * The `package-imports` reader: each language's own reader of the module
 * specifiers a file imports, chosen by the file's adapter. A language with no
 * reader here yields none (its files get no package-imports facts).
 */

import type { ASTNode, LanguageAdapter } from '../types.js';
import type { PackageImport } from '../../facts/imports.js';
import { vocabularyOf } from '../vocabulary.js';

/** Reads the module specifiers one file imports. */
export type PackageImportReader = (root: ASTNode, source: string) => PackageImport[];


/**
 * Every module specifier one parsed file imports.
 *
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's adapter name.
 * @returns The specifiers, in source order; none for a language without a reader.
 */
export function findPackageImports(root: ASTNode, source: string, adapter: LanguageAdapter): PackageImport[] {
  return vocabularyOf(adapter, 'packageImports')(root, source);
}
