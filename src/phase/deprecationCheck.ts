/**
 * Deprecated imported calls across languages: each call's note is read by its
 * own language's reader from the language-support registry.
 */

import path from 'node:path';
import { perLanguageId } from './languageSupport.js';
import type { ImportedCall } from '../facts/calls.js';

/**
 * Resolves imported calls to the deprecation notes of their declarations,
 * through each calling language's own reader.
 */
export class DeprecationResolver {
  private readonly notesFor = perLanguageId((support) => support.deprecations());

  /**
   * The deprecation note of the declaration an imported call resolves to.
   * @param file - The calling file's absolute path.
   * @param call - The imported call.
   * @param language - The calling file's language.
   * @returns The note (possibly empty), or null when the declaration is not deprecated.
   */
  noteFor(file: string, call: ImportedCall, language: string): string | null {
    return this.notesFor(language).noteFor(file, call);
  }
}

/**
 * The imported calls whose declarations are marked deprecated, each with its
 * note. The declaring modules are read here, in the producer layer, so the
 * deprecated-call rule judges plain data.
 * @param calls - The imported-call facts of every file.
 * @param projectRoot - The audited project's root; fact paths resolve against it.
 * @returns The deprecated calls, in fact order.
 */
export function deprecatedCallNotes<C extends ImportedCall & { file: string; language: string }>(
  calls: readonly C[],
  projectRoot: string,
): Array<C & { note: string }> {
  const resolver = new DeprecationResolver();
  const out: Array<C & { note: string }> = [];
  for (const c of calls) {
    const note = resolver.noteFor(path.resolve(projectRoot, c.file), c, c.language);
    if (note !== null) out.push({ ...c, note });
  }
  return out;
}
