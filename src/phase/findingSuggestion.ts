/**
 * The fix text a phase finding carries into its violation.
 */
import type { Finding } from './types.js';

/**
 * What the agent should do about a finding: the rule's own suggestion, else
 * its resolution's one-sentence summary; undefined when it has neither.
 * @param finding - The phase finding.
 * @returns The suggestion, or undefined.
 */
export function findingSuggestion(finding: Pick<Finding, 'suggestion' | 'resolution'>): string | undefined {
  return finding.suggestion?.trim() || finding.resolution?.summary?.trim() || undefined;
}
