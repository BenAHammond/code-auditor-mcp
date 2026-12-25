/**
 * Where languages are judged differently on purpose: a rule asks for its file's
 * policy (src/phase/languagePolicy.ts) instead of testing the file's extension.
 * Each language states its own policy in its directory (go/policy.ts,
 * lua/policy.ts) and registers it on its LanguageSupport entry; a language
 * that states none takes DEFAULT_LANGUAGE_POLICY.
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
