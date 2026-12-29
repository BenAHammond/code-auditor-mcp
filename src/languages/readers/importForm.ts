/**
 * Spec 68 §3.2 — the per-file `import-form` producer.
 *
 * Projects `parseFileImports` (conventionMiner.ts) onto the serializable
 * `ImportFormFact`: the module source plus the classified import form, and the
 * 1-based line the `conventions/import-form` finding anchors to. The producer
 * reads raw source text, not the AST `imports` fact, because it classifies
 * forms the AST extractor does not (`default`-plus-`named`, `require`
 * destructuring, `side-effect`), with the tree masking comments and template text.
 */

import type { ReaderFile } from '../readerFile.js';
import type { ImportFormFact } from '../../facts/imports.js';
import { maskNonCode, parseFileImports } from './importStatements.js';

/**
 * One file's imports as `ImportFormFact[]` (form + source + anchor line).
 *
 * @param file - The parsed file whose imports are classified.
 * @returns The file's imports with their classified form and anchor line.
 */
export function extractImportForm(file: Pick<ReaderFile, 'file' | 'source' | 'ast' | 'adapter'>): ImportFormFact[] {
  return parseFileImports(maskNonCode(file.source, file.ast, file.adapter)).map((imp) => ({
    file: file.file,
    source: imp.source,
    form: imp.form,
    line: imp.line,
  }));
}
