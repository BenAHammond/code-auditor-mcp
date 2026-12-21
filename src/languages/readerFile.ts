/**
 * What a language reader receives for one parsed file: its path, its text and
 * its syntax tree. Readers take this structural type rather than the phase
 * model's own file type, so the language layer does not depend on the phase
 * model.
 */

import type { AST, LanguageAdapter } from './types.js';
import type { Format } from '../facts/format.js';

/** One parsed file as a reader sees it. */
export interface ReaderFile {
  readonly file: string;
  /** The format the file was parsed as (`typescript`, `tsx`, `go`, `lua`, …). */
  readonly format: Format;
  readonly source: string;
  readonly ast: AST;
  readonly adapter: LanguageAdapter;
}
