/**
 * The remedy wording for a finding's file, from its language's idioms
 * (src/languages/idioms.ts). Rules ask here instead of testing a file's
 * extension, so a new language supplies its wording without touching a rule.
 */

import type { LanguageIdioms } from '../languages/idioms.js';
import { idiomsForLanguage } from './languageSupport.js';
import { getLanguageFromPath } from '../utils/fileDiscovery.js';

/**
 * Wording for files no language adapter reads (a committed `.env` file): the
 * secrets remedy names a process environment read.
 */
const NO_LANGUAGE: LanguageIdioms = { envRead: idiomsForLanguage('typescript')?.envRead };

/**
 * One idiom for a file's language, failing loudly when the language has none
 * (a rule reached a language it never declared wording for).
 *
 * @param file - The finding's file.
 * @param idiom - The idiom wanted.
 * @returns The idiom.
 */
export function idiomFor<K extends keyof LanguageIdioms>(file: string, idiom: K): NonNullable<LanguageIdioms[K]> {
  const language = getLanguageFromPath(file);
  const idioms = idiomsForLanguage(language) ?? NO_LANGUAGE;
  const found = idioms[idiom];
  if (found === undefined) throw new Error(`No '${idiom}' idiom for ${language} (${file})`);
  return found as NonNullable<LanguageIdioms[K]>;
}

/**
 * One idiom for a file's language, or undefined when the language has none:
 * for idioms that only some languages have (a set of self-documenting method
 * names), where absence is an answer rather than a gap.
 *
 * @param file - The file the rule is judging.
 * @param idiom - The idiom wanted.
 * @returns The idiom, or undefined.
 */
export function optionalIdiomFor<K extends keyof LanguageIdioms>(file: string, idiom: K): LanguageIdioms[K] | undefined {
  return (idiomsForLanguage(getLanguageFromPath(file)) ?? NO_LANGUAGE)[idiom];
}
