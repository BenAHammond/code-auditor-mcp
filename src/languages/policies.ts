/**
 * Where languages are judged differently on purpose, as data keyed by language
 * id: a rule asks for its file's policy (src/phase/languagePolicy.ts) instead
 * of testing the file's extension, so the difference is stated once, here.
 * A language absent from the table takes DEFAULT_LANGUAGE_POLICY.
 */

/** One language's judging policy. */
export interface LanguagePolicy {
  /**
   * The scope repeated string literals and code blocks are grouped in for
   * `dry/duplicate-string-literal` and `dry/duplicate`: within one file, or
   * across every file of the language in the run.
   */
  readonly duplicateScope: 'file' | 'corpus';
}

/** The policy of a language the table does not list. */
export const DEFAULT_LANGUAGE_POLICY: LanguagePolicy = { duplicateScope: 'file' };

/** The languages whose policy differs from the default. */
export const LANGUAGE_POLICIES: Readonly<Record<string, LanguagePolicy>> = {
  lua: { duplicateScope: 'corpus' },
};
