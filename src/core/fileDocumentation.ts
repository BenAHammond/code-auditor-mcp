/**
 * File and package documentation, judged over `file-header` facts: every
 * documentation unit a language defines (a file, or a package) needs at least
 * one of its files to carry a header that documents it. Pure function over
 * plain facts; no language names (see specs/layered-facts.md).
 */

import type { FileHeaderFact } from '../facts/documentation.js';
import { DISMISS_WITH_REASON } from './remedies.js';
import { pushTo } from './collections.js';

/** One undocumented unit, anchored at a file's first line. */
export interface UndocumentedUnit {
  readonly file: string;
  readonly message: string;
  /** What to add, and how to clear the finding when the name says it all. */
  readonly suggestion: string;
  /** The unit that located the finding (the file, or the package directory). */
  readonly symbol: string;
}

/** The way out for a unit whose name already tells a reader everything. */
const DISMISS = `If its name already tells a reader everything they need, ${DISMISS_WITH_REASON}`;

/**
 * Every documentation unit with no documenting header.
 *
 * @param facts - The (already path-filtered) header facts.
 * @param explicit - The project's `fileHeaders` choice, or undefined to follow
 *   each language's convention (`expectedByDefault`).
 * @returns One entry per undocumented unit, at its first file by path.
 */
export function undocumentedUnits(facts: readonly FileHeaderFact[], explicit: boolean | undefined): UndocumentedUnit[] {
  const units = new Map<string, FileHeaderFact[]>();
  for (const fact of facts) {
    if (!fact.inUnit || !(explicit ?? fact.expectedByDefault)) continue;
    const key = `${fact.unitKind}\0${fact.unit}`;
    pushTo(units, key, fact);
  }
  const out: UndocumentedUnit[] = [];
  for (const files of units.values()) {
    if (files.some((f) => f.documentsUnit)) continue;
    const anchor = [...files].sort((a, b) => a.file.localeCompare(b.file))[0];
    out.push({
      file: anchor.file,
      message: anchor.unitKind === 'package'
        ? `${anchor.unitLabel ?? `Package '${anchor.unitName}'`} has no package comment (${anchor.remedy ?? ''}) in any of its files`
        : 'File lacks a leading documentation comment',
      suggestion: anchor.unitKind === 'package'
        ? `Add ${anchor.remedy ?? 'a package comment'}, in one of its files: say what the package is for and what a caller must know. ${DISMISS}`
        : `Add a comment at the top of the file saying what it is for: \`/** <what this module provides and when to use it>. */\`. ${DISMISS}`,
      symbol: anchor.unit,
    });
  }
  return out;
}
