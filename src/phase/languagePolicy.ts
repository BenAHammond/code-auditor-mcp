/**
 * A file's judging policy, from its language's entry in
 * src/languages/policies.ts. Rules ask here instead of testing a file's
 * extension.
 */

import { DEFAULT_LANGUAGE_POLICY, LANGUAGE_POLICIES, type LanguagePolicy } from '../languages/policies.js';
import { getLanguageFromPath } from '../utils/fileDiscovery.js';

/**
 * The judging policy for a file's language.
 *
 * @param file - The file.
 * @returns Its language's policy, or the default for a language the table does not list.
 */
export function policyFor(file: string): LanguagePolicy {
  return LANGUAGE_POLICIES[getLanguageFromPath(file)] ?? DEFAULT_LANGUAGE_POLICY;
}

/**
 * Whether a file's repeated literals and blocks are grouped across files.
 *
 * @param file - The file.
 * @returns True when its language groups duplicates across the run.
 */
export function groupsDuplicatesAcrossFiles(file: string): boolean {
  return policyFor(file).duplicateScope === 'corpus';
}
