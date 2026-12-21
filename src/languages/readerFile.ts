/**
 * What a language reader receives for one parsed file: its path, its text and
 * its syntax tree. Readers take this structural type rather than the phase
 * model's own file type, so the language layer does not depend on the phase
 * model.
 */

import type { AST, LanguageAdapter } from './types.js';

/** One parsed file as a reader sees it. */
export interface ReaderFile {
  readonly file: string;
  readonly source: string;
  readonly ast: AST;
  readonly adapter: LanguageAdapter;
}
