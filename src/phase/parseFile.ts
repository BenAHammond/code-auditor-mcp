/**
 * Parse one already-read file into the phase model's `ParsedFile`: the AST and
 * adapter for a language with a grammar, or the bare text for a text-only
 * format (SQL, markup). Every phase producer starts from it.
 */

import { formatFor, formatTraits } from './formats.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import type { Dialect } from '../facts/sql.js';
import type { ParsedFile } from './types.js';
import type { VendorSurfaces } from '../languages/dataAccess/vendorSets.js';

/** A file to parse, with its source already read. */
export type InputFile = { readonly path: string; readonly content: string };


/**
 * Parse one file into a `ParsedFile`. Uses `adapter.parse()` (not the sync
 * bridge) so the adapter's source map is populated — `extractFunctions` /
 * `extractClasses` read the real source through it. Returns `null` when no
 * adapter resolves the path or the parse fails; the caller records the drop.
 *
 * @param input - The file to parse (path + already-read content).
 * @param projectRoot - The optional project root threaded into the parsed file.
 * @param sqlDialect - The corpus's named SQL dialect (null means cannot-fire for
 *   the SQL-reading producers: `ddl-declarations` and `data-access-calls`).
 * @param vendorSurfaces - The resolved vendor surfaces, threaded onto the parsed
 *   file so the data-access producers know which driver methods resolved.
 * @returns The parsed file, or `null` when no adapter resolves or the parse fails.
 */
export async function parseOne(
  input: InputFile,
  projectRoot?: string,
  sqlDialect?: Dialect | null,
  vendorSurfaces?: VendorSurfaces,
): Promise<ParsedFile | null> {
  // `.sql` and markup (`.astro`/`.vue`/`.svelte`/`.html`) are the text-only
  // formats: no grammar, no adapter, no AST. Their sole producers
  // (ddl-declarations, style-declarations) read `.source`/`.file`, so return a
  // ParsedFile with neither `ast` nor `adapter`.
  const format = formatFor(input.path);
  const sqlDialectSpread = sqlDialect === undefined ? {} : { sqlDialect };
  const vendorSpread = vendorSurfaces ? { vendorSurfaces } : {};
  if (formatTraits(format).textOnly) {
    return { file: input.path, format, source: input.content, ...(projectRoot ? { projectRoot } : {}), ...sqlDialectSpread, ...vendorSpread };
  }
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(input.path);
  if (!adapter) return null;
  try {
    const ast = await adapter.parse(input.path, input.content);
    return {
      file: input.path,
      format: formatFor(input.path),
      source: input.content,
      ast,
      adapter,
      ...(projectRoot ? { projectRoot } : {}),
      ...sqlDialectSpread,
      ...vendorSpread,
    };
  } catch {
    return null;
  }
}
