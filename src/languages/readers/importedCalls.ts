/**
 * The calls a file makes to bindings imported from other modules (TS/JS named
 * and default imports of relative modules; Go package selectors). The
 * deprecated-call producer resolves each to its declaration's note. Each
 * language reads its own syntax; this picks the reader by language.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { ImportedCall } from '../../facts/calls.js';
import { vocabularyOf } from '../vocabulary.js';

export type { ImportedCall } from '../../facts/calls.js';


/**
 * Every call (and TS `new`) of a binding imported from another module.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The calls, in source order.
 */
export function findImportedCalls(root: ASTNode, source: string, adapter: LanguageAdapter): ImportedCall[] {
  return vocabularyOf(adapter, 'importedCalls')(root, source);
}
