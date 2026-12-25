/**
 * What a language supplies to the fact pipeline, declared in the language's own
 * folder (`src/languages/<language>/facts.ts`).
 *
 * A declaration lists the formats the language parses and, per fact kind it
 * supplies, how: an empty entry takes the kind's shared reader (one that asks
 * the language adapter) and the kind's default completeness oracle; a `read`
 * replaces the reader with the language's own; a `count` states an upper bound
 * on the units its reader emits for a file; `none` says why no count bounds it.
 *
 * `src/phase/producers.ts` assembles the producer table from these
 * declarations, and the set of formats supplying each fact kind is derived from
 * them, so adding a language is a declaration here plus its adapter — no table
 * elsewhere lists the language's facts again.
 */

import type { Format } from '../facts/format.js';
import type { ReaderFile } from './readerFile.js';

/** How one language supplies one fact kind. */
export interface FactSupply {
  /** The language's own reader, in place of the kind's shared one. */
  readonly read?: (file: ReaderFile) => unknown;
  /** An upper bound on the units the reader emits for one file. */
  readonly count?: (file: ReaderFile) => number;
  /**
   * How the emitted units are measured against `count` when that is not the
   * kind's default: `declarations` counts a class plus each method on it.
   */
  readonly measure?: 'declarations';
  /** Why no count bounds this reader's output, in place of the kind's default. */
  readonly none?: string;
}

/** The fact kinds a language supplies, for the formats it parses. */
export interface LanguageFacts {
  readonly formats: readonly Format[];
  readonly supplies: { readonly [kind: string]: FactSupply };
}

/**
 * Tag each entity a reader returns with the package its language's layout puts
 * the file in (`metadata.cluster`).
 *
 * @param read - The language's entity reader.
 * @param packageOf - The package a file path belongs to.
 * @returns A reader returning the same entities, tagged.
 */
export function inCluster<E extends { readonly metadata?: object }>(
  read: (file: ReaderFile) => readonly E[],
  packageOf: (file: string) => string,
): (file: ReaderFile) => E[] {
  return (file) => {
    const cluster = packageOf(file.file);
    return read(file).map((e) => ({ ...e, metadata: { ...(e.metadata ?? {}), cluster } }));
  };
}
