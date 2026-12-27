/**
 * Shared symbol extractor for fingerprint construction.
 *
 * One canonical source — used by baseline matching, tasks.from_audit dedupe,
 * and SARIF partial fingerprints. If these surfaces drift, the same violation
 * fingerprints differently across surfaces, silently breaking baseline
 * matching and task deduplication.
 *
 * One finding identity: the symbol is a single field, `symbol`, populated by
 * the rule that located the finding.
 */

import type { Violation } from './types.js';

/**
 * Extract the canonical symbol from a violation record — the single `symbol`
 * field, or `''` when the finding is not symbol-anchored (a file-level or
 * corpus-level finding whose identity is the file/rule itself).
 */
export function extractSymbol(violation: Violation): string {
  return violation.symbol ?? '';
}
