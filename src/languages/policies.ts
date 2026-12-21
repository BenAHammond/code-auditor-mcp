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
  /**
   * How the language's database receivers are resolved: through bindings
   * shared across a package (`package-scoped`), or a file's own bindings and
   * its receiver activity (`file-scoped`). The provenance facts are keyed by
   * the same two values.
   */
  readonly receiverModel: 'file-scoped' | 'package-scoped';
}

/** The policy of a language the table does not list. */
export const DEFAULT_LANGUAGE_POLICY: LanguagePolicy = { duplicateScope: 'file', receiverModel: 'file-scoped' };

/** The languages whose policy differs from the default. */
export const LANGUAGE_POLICIES: Readonly<Record<string, LanguagePolicy>> = {
  lua: { duplicateScope: 'corpus', receiverModel: 'file-scoped' },
  go: { duplicateScope: 'file', receiverModel: 'package-scoped' },
};

/**
 * The policy of a language, by its language id.
 *
 * @param language - The language id (an adapter name or a format).
 * @returns Its policy, or the default for a language the table does not list.
 */
export function policyForLanguage(language: string): LanguagePolicy {
  return LANGUAGE_POLICIES[language] ?? DEFAULT_LANGUAGE_POLICY;
}

/**
 * Whether a language resolves database receivers through package-wide bindings.
 *
 * @param language - The language id.
 * @returns True for the package-scoped receiver model.
 */
export function resolvesReceiversByPackage(language: string): boolean {
  return policyForLanguage(language).receiverModel === 'package-scoped';
}
